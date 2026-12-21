import {
	createExecutionContext,
	createMessageBatch,
	getQueueResult,
	introspectWorkflow,
	waitOnExecutionContext,
	type QueueResult,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkMessage } from '../src/process-link';
import {
	allLoggedLines,
	expectOnlySiteverify,
	failedPoint,
	fakeMetrics,
	type FakeMetrics,
	getLink,
	handler,
	insertLink,
	loggedLines,
	makeTestEnv,
	mockOutsideStepsOk,
	mockSiteverify,
	setLinkStatus,
	spyOnConsole,
	updateFailingDb,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Builds a batch from the `stash-links` queue with one message per body, each delivered `attempts` times so far. */
function makeBatch(bodies: LinkMessage[], prefix: string, attempts = 1): MessageBatch<LinkMessage> {
	return createMessageBatch<LinkMessage>(
		'stash-links',
		bodies.map((body, i) => ({ id: `${prefix}-${i}`, timestamp: new Date(), attempts, body })),
	);
}

/** The result type of `createBatch` (object form). */
type BatchResult = WorkflowBatchCreateResult;

/** A fake Workflow binding with only `createBatch` (no `create` or `get`), answering with `result` or rejecting. */
function fakeWorkflow(result: BatchResult | Error) {
	const createBatch = vi.fn((_options: { instances: { id?: string; params?: LinkMessage & { slot?: number } }[] }) =>
		result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
	);
	return { binding: { createBatch } as unknown as Env['PROCESS_LINK'], createBatch };
}

/** A test env whose `PROCESS_LINK` is the given fake. */
function envWith(binding: Env['PROCESS_LINK']): Env {
	return { ...makeTestEnv().env, PROCESS_LINK: binding };
}

/** Two messages for the fake-binding tests. */
const twoMessages: LinkMessage[] = [
	{ linkId: 'fake-a', url: 'https://example.com/fake-a' },
	{ linkId: 'fake-b', url: 'https://example.com/fake-b' },
];

/** Runs the queue handler on a batch and returns what it acked and retried. */
async function runQueue(batch: MessageBatch<LinkMessage>, testEnv: Env): Promise<QueueResult> {
	const ctx = createExecutionContext();
	await handler.queue(batch, testEnv, ctx);
	return getQueueResult(batch, ctx);
}

describe('queue consumer', () => {
	it('starts one Workflow instance with id = linkId and acks the message', async () => {
		const fetchSpy = mockSiteverify(true);
		const message = { linkId: 'queue-start-1', url: 'https://example.com/queue-start' };
		await insertLink(message.linkId, message.url);
		await using introspector = await introspectWorkflow(env.PROCESS_LINK);
		await introspector.modifyAll(async (m) => {
			await mockOutsideStepsOk(m, 'Queue start');
		});

		const batch = makeBatch([message], 'start');
		const result = await runQueue(batch, makeTestEnv().env);

		expect(result.explicitAcks).toEqual(['start-0']);
		expect(result.retryMessages).toEqual([]);
		expect(result.retryBatch.retry).toBe(false);

		const instances = await introspector.get();
		expect(instances).toHaveLength(1);
		await instances[0].waitForStatus('complete');
		const status = await env.PROCESS_LINK.get(message.linkId).then((instance) => instance.status());
		expect(status.status).toBe('complete');
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('treats a repeated delivery as harmless: both acked, none retried, still one instance', async () => {
		const fetchSpy = mockSiteverify(true);
		const message = { linkId: 'queue-repeat-1', url: 'https://example.com/queue-repeat' };
		await insertLink(message.linkId, message.url);
		await using introspector = await introspectWorkflow(env.PROCESS_LINK);
		await introspector.modifyAll(async (m) => {
			await mockOutsideStepsOk(m, 'Queue repeat');
		});
		const testEnv = makeTestEnv().env;

		const first = await runQueue(makeBatch([message], 'repeat-a'), testEnv);
		const instances = await introspector.get();
		expect(instances).toHaveLength(1);
		await instances[0].waitForStatus('complete');

		const second = await runQueue(makeBatch([message], 'repeat-b'), testEnv);

		expect(first.explicitAcks).toEqual(['repeat-a-0']);
		expect(second.explicitAcks).toEqual(['repeat-b-0']);
		expect(first.retryMessages).toEqual([]);
		expect(second.retryMessages).toEqual([]);
		expect(second.retryBatch.retry).toBe(false);
		expect(await introspector.get()).toHaveLength(1);
		expect((await env.PROCESS_LINK.get(message.linkId)).id).toBe(message.linkId);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('starts two instances for a batch of two messages and acks both', async () => {
		const fetchSpy = mockSiteverify(true);
		const messages = [
			{ linkId: 'queue-two-1', url: 'https://example.com/queue-two-1' },
			{ linkId: 'queue-two-2', url: 'https://example.com/queue-two-2' },
		];
		for (const m of messages) await insertLink(m.linkId, m.url);
		await using introspector = await introspectWorkflow(env.PROCESS_LINK);
		await introspector.modifyAll(async (m) => {
			await mockOutsideStepsOk(m, 'Queue two');
		});

		const result = await runQueue(makeBatch(messages, 'two'), makeTestEnv().env);

		expect(result.explicitAcks).toEqual(['two-0', 'two-1']);
		expect(result.retryMessages).toEqual([]);
		expect(result.retryBatch.retry).toBe(false);
		const instances = await introspector.get();
		expect(instances).toHaveLength(2);
		for (const instance of instances) await instance.waitForStatus('complete');
		for (const m of messages) expect((await env.PROCESS_LINK.get(m.linkId)).id).toBe(m.linkId);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('starts the whole batch with one createBatch call (no create, no get) and acks every message', async () => {
		const fetchSpy = mockSiteverify(true);
		const fake = fakeWorkflow({ created: [], errors: [] });

		const result = await runQueue(makeBatch(twoMessages, 'one-call'), envWith(fake.binding));

		expect(fake.createBatch).toHaveBeenCalledTimes(1);
		expect(fake.createBatch).toHaveBeenCalledWith({
			instances: [
				{ id: 'fake-a', params: { linkId: 'fake-a', url: 'https://example.com/fake-a', slot: 0 } },
				{ id: 'fake-b', params: { linkId: 'fake-b', url: 'https://example.com/fake-b', slot: 1 } },
			],
		});
		expect(result.explicitAcks).toEqual(['one-call-0', 'one-call-1']);
		expect(result.retryMessages).toEqual([]);
		expect(result.retryBatch.retry).toBe(false);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('staggers a batch for Browser Run: params get slot 0, 1, 2 in message order (#29)', async () => {
		const fetchSpy = mockSiteverify(true);
		const fake = fakeWorkflow({ created: [], errors: [] });
		const messages: LinkMessage[] = [
			{ linkId: 'slot-a', url: 'https://example.com/slot-a' },
			{ linkId: 'slot-b', url: 'https://example.com/slot-b' },
			{ linkId: 'slot-c', url: 'https://example.com/slot-c' },
		];

		const result = await runQueue(makeBatch(messages, 'slots'), envWith(fake.binding));

		expect(fake.createBatch).toHaveBeenCalledTimes(1);
		expect(fake.createBatch).toHaveBeenCalledWith({
			instances: [
				{ id: 'slot-a', params: { linkId: 'slot-a', url: 'https://example.com/slot-a', slot: 0 } },
				{ id: 'slot-b', params: { linkId: 'slot-b', url: 'https://example.com/slot-b', slot: 1 } },
				{ id: 'slot-c', params: { linkId: 'slot-c', url: 'https://example.com/slot-c', slot: 2 } },
			],
		});
		expect(result.explicitAcks).toEqual(['slots-0', 'slots-1', 'slots-2']);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('retries only the message whose createBatch entry has an unexpected error code, acks the other, and logs an error', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const fake = fakeWorkflow({ created: [], errors: [{ index: 0, id: 'fake-a', code: 10001, message: 'internal error' }] });

		const batch = makeBatch(twoMessages, 'odd-code', 2);
		const retry = vi.spyOn(batch.messages[0], 'retry');

		const result = await runQueue(batch, envWith(fake.binding));

		expect(retry).toHaveBeenCalledWith({ delaySeconds: 60 });
		expect(result.retryMessages).toEqual([{ msgId: 'odd-code-0' }]);
		expect(result.explicitAcks).toEqual(['odd-code-1']);
		expect(result.retryBatch.retry).toBe(false);
		const errors = loggedLines(spies.error);
		expect(errors.length).toBeGreaterThan(0);
		expect(errors.every((line) => line.level === 'error')).toBe(true);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('treats error codes 10405 (exists) and 10415 (earlier in the batch) as already started: both acked, none retried', async () => {
		const fetchSpy = mockSiteverify(true);
		const fake = fakeWorkflow({
			created: [],
			errors: [
				{ index: 0, id: 'fake-a', code: 10405, message: 'instance already exists' },
				{ index: 1, id: 'fake-b', code: 10415, message: 'duplicate id in batch' },
			],
		});

		const result = await runQueue(makeBatch(twoMessages, 'dupes'), envWith(fake.binding));

		expect(result.explicitAcks).toEqual(['dupes-0', 'dupes-1']);
		expect(result.retryMessages).toEqual([]);
		expect(result.retryBatch.retry).toBe(false);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it.each([
		[1, 30],
		[2, 60],
		[5, 300],
	])(
		'retries the whole batch when createBatch throws (attempts %i → delay %i s), acks nothing, and logs workflow_batch_failed',
		async (attempts, delaySeconds) => {
			const fetchSpy = mockSiteverify(true);
			const spies = spyOnConsole();
			const fake = fakeWorkflow(new Error('workflows unavailable'));
			const batch = makeBatch(twoMessages, `thrown-${attempts}`, attempts);
			const retryAll = vi.spyOn(batch, 'retryAll');
			const acks = batch.messages.map((m) => vi.spyOn(m, 'ack'));
			const retries = batch.messages.map((m) => vi.spyOn(m, 'retry'));
			const ctx = createExecutionContext();

			await expect(handler.queue(batch, envWith(fake.binding), ctx)).resolves.toBeUndefined();

			const result = await getQueueResult(batch, ctx);
			expect(fake.createBatch).toHaveBeenCalledTimes(1);
			expect(result.explicitAcks).toEqual([]);
			expect(result.retryBatch.retry).toBe(true);
			expect(retryAll).toHaveBeenCalledTimes(1);
			expect(retryAll).toHaveBeenCalledWith({ delaySeconds });
			// Batch-level retryAll and per-message ack()/retry() are never both used in one run.
			for (const spy of [...acks, ...retries]) expect(spy).not.toHaveBeenCalled();
			const events = [...loggedLines(spies.error), ...loggedLines(spies.warn), ...loggedLines(spies.log)].map((l) => l.event);
			expect(events).toContain('workflow_batch_failed');
			expectOnlySiteverify(fetchSpy, 0);
		},
	);
});

/** The delivery count of the last delivery with `max_retries: 3` (attempts start at 1, so 3 retries = 4th delivery). */
const LAST_DELIVERY = 4;

/** Two `queued` rows with ids unique to `prefix`, inserted in D1, and their messages. */
async function insertQueuedPair(prefix: string): Promise<LinkMessage[]> {
	const messages = [
		{ linkId: `${prefix}-a`, url: `https://example.com/${prefix}-a` },
		{ linkId: `${prefix}-b`, url: `https://example.com/${prefix}-b` },
	];
	for (const m of messages) await insertLink(m.linkId, m.url);
	return messages;
}

/** A fake `createBatch` result with an unexpected error code (10001) for the first message only. */
function oddCodeFor(linkId: string): BatchResult {
	return { created: [], errors: [{ index: 0, id: linkId, code: 10001, message: 'internal error' }] };
}

describe('queue consumer: last delivery (dead letter)', () => {
	it('marks a queued row failed (delivery_failed) on the last delivery, still retries the message, and logs link_dead_lettered', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const messages = await insertQueuedPair('dlq-last');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));

		const result = await runQueue(makeBatch(messages, 'dlq-last', LAST_DELIVERY), envWith(fake.binding));

		expect(result.retryMessages).toEqual([{ msgId: 'dlq-last-0' }]);
		expect(result.explicitAcks).toEqual(['dlq-last-1']);
		expect(result.retryBatch.retry).toBe(false);
		const row = await getLink(messages[0].linkId);
		expect(row?.status).toBe('failed');
		expect(row?.error).toMatch(/^delivery_failed/);
		expect((await getLink(messages[1].linkId))?.status).toBe('queued');
		const dead = allLoggedLines(spies).filter((line) => line.event === 'link_dead_lettered');
		expect(dead).toHaveLength(1);
		expect(dead[0].linkId).toBe(messages[0].linkId);
		expect(dead[0].attempts).toBe(LAST_DELIVERY);
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('does not mark the row on an earlier delivery (attempts 3): message retried, row still queued, no link_dead_lettered', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const messages = await insertQueuedPair('dlq-early');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));

		const result = await runQueue(makeBatch(messages, 'dlq-early', LAST_DELIVERY - 1), envWith(fake.binding));

		expect(result.retryMessages).toEqual([{ msgId: 'dlq-early-0' }]);
		const row = await getLink(messages[0].linkId);
		expect(row?.status).toBe('queued');
		expect(row?.error).toBeNull();
		expect(allLoggedLines(spies).map((line) => line.event)).not.toContain('link_dead_lettered');
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('marks every queued row failed when createBatch throws on the last delivery, and retries the whole batch only', async () => {
		const fetchSpy = mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair('dlq-thrown');
		const fake = fakeWorkflow(new Error('workflows unavailable'));
		const batch = makeBatch(messages, 'dlq-thrown', LAST_DELIVERY);
		const perMessage = batch.messages.flatMap((m) => [vi.spyOn(m, 'ack'), vi.spyOn(m, 'retry')]);

		const result = await runQueue(batch, envWith(fake.binding));

		expect(result.retryBatch.retry).toBe(true);
		expect(result.explicitAcks).toEqual([]);
		expect(result.retryMessages).toEqual([]);
		for (const spy of perMessage) expect(spy).not.toHaveBeenCalled();
		for (const m of messages) {
			const row = await getLink(m.linkId);
			expect(row?.status).toBe('failed');
			expect(row?.error).toMatch(/^delivery_failed/);
		}
		expectOnlySiteverify(fetchSpy, 0);
	});

	it.each(['processing', 'done'] as const)('leaves a row that is already %s as it was on the last failed delivery', async (status) => {
		const fetchSpy = mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair(`dlq-${status}`);
		await setLinkStatus(messages[0].linkId, status);
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));

		const result = await runQueue(makeBatch(messages, `dlq-${status}`, LAST_DELIVERY), envWith(fake.binding));

		expect(result.retryMessages).toEqual([{ msgId: `dlq-${status}-0` }]);
		const row = await getLink(messages[0].linkId);
		expect(row?.status).toBe(status);
		expect(row?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('still retries the message when D1 fails while marking the row, and logs mark_failed_error', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const messages = await insertQueuedPair('dlq-d1-error');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));
		const testEnv: Env = { ...envWith(fake.binding), DB: updateFailingDb() };
		const batch = makeBatch(messages, 'dlq-d1-error', LAST_DELIVERY);
		const ctx = createExecutionContext();

		await expect(handler.queue(batch, testEnv, ctx)).resolves.toBeUndefined();

		const result = await getQueueResult(batch, ctx);
		expect(result.retryMessages).toEqual([{ msgId: 'dlq-d1-error-0' }]);
		expect(result.explicitAcks).toEqual(['dlq-d1-error-1']);
		expect((await getLink(messages[0].linkId))?.status).toBe('queued');
		const markErrors = allLoggedLines(spies).filter((line) => line.event === 'mark_failed_error');
		expect(markErrors.length).toBeGreaterThan(0);
		expect(markErrors[0].linkId).toBe(messages[0].linkId);
		expectOnlySiteverify(fetchSpy, 0);
	});
});

/** Runs the queue handler with a real ExecutionContext whose `waitUntil` is spied on, and waits for its background work. */
async function runQueueWithCtx(batch: MessageBatch<LinkMessage>, testEnv: Env) {
	const ctx = createExecutionContext();
	const waitUntil = vi.spyOn(ctx, 'waitUntil');
	await handler.queue(batch, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return { result: await getQueueResult(batch, ctx), waitUntil };
}

/** A test env with the given fake Workflow and a fake `METRICS` dataset (#10). */
function envWithMetrics(binding: Env['PROCESS_LINK'], metrics: FakeMetrics): Env {
	// Cast: METRICS is added to `Env` by `wrangler types` once the binding exists (#10).
	return { ...envWith(binding), METRICS: metrics.dataset } as unknown as Env;
}

describe('queue consumer: a link that fails on its last delivery writes one data point (#10)', () => {
	it('writes one point failed / delivery_failed / the link id / queue, all times 0, through ctx.waitUntil; none for the acked message', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair('metrics-dlq-last');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));
		const metrics = fakeMetrics();

		const { result, waitUntil } = await runQueueWithCtx(
			makeBatch(messages, 'metrics-dlq-last', LAST_DELIVERY),
			envWithMetrics(fake.binding, metrics),
		);

		expect(result.retryMessages).toEqual([{ msgId: 'metrics-dlq-last-0' }]);
		expect(waitUntil).toHaveBeenCalled();
		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(1);
		expect(metrics.writeDataPoint).toHaveBeenCalledWith(failedPoint(messages[0].linkId, 'delivery_failed', 'queue'));
	});

	it('writes one point per queued row when createBatch throws on the last delivery', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair('metrics-dlq-thrown');
		const fake = fakeWorkflow(new Error('workflows unavailable'));
		const metrics = fakeMetrics();

		await runQueueWithCtx(makeBatch(messages, 'metrics-dlq-thrown', LAST_DELIVERY), envWithMetrics(fake.binding, metrics));

		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(2);
		for (const m of messages) expect(metrics.writeDataPoint).toHaveBeenCalledWith(failedPoint(m.linkId, 'delivery_failed', 'queue'));
	});

	it('writes no point on an earlier delivery (attempts 3)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair('metrics-dlq-early');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));
		const metrics = fakeMetrics();

		await runQueueWithCtx(makeBatch(messages, 'metrics-dlq-early', LAST_DELIVERY - 1), envWithMetrics(fake.binding, metrics));

		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it.each(['processing', 'done'] as const)('writes no point for a row a Workflow already moved to %s', async (status) => {
		mockSiteverify(true);
		spyOnConsole();
		const messages = await insertQueuedPair(`metrics-dlq-${status}`);
		await setLinkStatus(messages[0].linkId, status);
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));
		const metrics = fakeMetrics();

		await runQueueWithCtx(makeBatch(messages, `metrics-dlq-${status}`, LAST_DELIVERY), envWithMetrics(fake.binding, metrics));

		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it('writes no point for a successful start (the Workflow records its own)', async () => {
		mockSiteverify(true);
		const fake = fakeWorkflow({ created: [], errors: [] });
		const metrics = fakeMetrics();

		const { result } = await runQueueWithCtx(makeBatch(twoMessages, 'metrics-ok', LAST_DELIVERY), envWithMetrics(fake.binding, metrics));

		expect(result.explicitAcks).toEqual(['metrics-ok-0', 'metrics-ok-1']);
		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it('still retries the message and logs metrics_failed when writeDataPoint throws', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const messages = await insertQueuedPair('metrics-dlq-throws');
		const fake = fakeWorkflow(oddCodeFor(messages[0].linkId));
		const metrics = fakeMetrics(new Error('analytics engine unavailable'));

		const { result } = await runQueueWithCtx(
			makeBatch(messages, 'metrics-dlq-throws', LAST_DELIVERY),
			envWithMetrics(fake.binding, metrics),
		);

		expect(result.retryMessages).toEqual([{ msgId: 'metrics-dlq-throws-0' }]);
		expect((await getLink(messages[0].linkId))?.status).toBe('failed');
		expect(allLoggedLines(spies).some((line) => line.event === 'metrics_failed')).toBe(true);
	});
});

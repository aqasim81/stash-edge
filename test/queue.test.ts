import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow, type QueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkMessage } from '../src/process-link';
import { expectOnlySiteverify, handler, insertLink, loggedLines, makeTestEnv, mockSiteverify, spyOnConsole } from './helpers';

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
	const createBatch = vi.fn((_options: { instances: { id?: string; params?: LinkMessage }[] }) =>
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
			await m.mockStepResult({ name: 'fetch title' }, 'Queue start');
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
			await m.mockStepResult({ name: 'fetch title' }, 'Queue repeat');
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
			await m.mockStepResult({ name: 'fetch title' }, 'Queue two');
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
				{ id: 'fake-a', params: { linkId: 'fake-a', url: 'https://example.com/fake-a' } },
				{ id: 'fake-b', params: { linkId: 'fake-b', url: 'https://example.com/fake-b' } },
			],
		});
		expect(result.explicitAcks).toEqual(['one-call-0', 'one-call-1']);
		expect(result.retryMessages).toEqual([]);
		expect(result.retryBatch.retry).toBe(false);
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

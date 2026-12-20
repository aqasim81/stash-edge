import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow, type QueueResult } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkMessage } from '../src/process-link';
import { expectOnlySiteverify, handler, insertLink, makeTestEnv, mockSiteverify } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Builds a batch from the `stash-links` queue with one message per body. */
function makeBatch(bodies: LinkMessage[], prefix: string): MessageBatch<LinkMessage> {
	return createMessageBatch<LinkMessage>(
		'stash-links',
		bodies.map((body, i) => ({ id: `${prefix}-${i}`, timestamp: new Date(), attempts: 1, body })),
	);
}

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

	it('does not ack a message when the Workflow cannot be created or found, so the batch is retried', async () => {
		const fetchSpy = mockSiteverify(true);
		const fakeWorkflow = {
			create: vi.fn(() => Promise.reject(new Error('workflows unavailable'))),
			get: vi.fn(() => Promise.reject(new Error('instance not found'))),
		};
		const testEnv: Env = { ...makeTestEnv().env, PROCESS_LINK: fakeWorkflow as unknown as Env['PROCESS_LINK'] };
		const batch = makeBatch([{ linkId: 'queue-retry-1', url: 'https://example.com/queue-retry' }], 'retry');
		const ctx = createExecutionContext();

		await expect(handler.queue(batch, testEnv, ctx)).rejects.toThrow('workflows unavailable');

		const result = await getQueueResult(batch, ctx);
		expect(result.explicitAcks).toEqual([]);
		expect(fakeWorkflow.create).toHaveBeenCalledTimes(1);
		expect(fakeWorkflow.get).toHaveBeenCalledWith('queue-retry-1');
		expectOnlySiteverify(fetchSpy, 0);
	});
});

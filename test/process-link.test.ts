import { introspectWorkflowInstance } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allLoggedLines, expectOnlySiteverify, getLink, insertLink, mockSiteverify, spyOnConsole } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('ProcessLink Workflow', () => {
	it('marks the link done with the fetched title', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-done-1';
		const url = 'https://example.com/workflow-done';
		await insertLink(id, url);
		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.mockStepResult({ name: 'fetch title' }, 'T');
		});

		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		await instance.waitForStatus('complete');

		const link = await getLink(id);
		expect(link?.status).toBe('done');
		expect(link?.title).toBe('T');
		expect(link?.error).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('marks the link failed with an error when fetching the title fails, and still completes', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-failed-1';
		const url = 'https://example.com/workflow-failed';
		await insertLink(id, url);
		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableRetryDelays();
			await m.mockStepError({ name: 'fetch title' }, new Error('page unreachable'));
		});

		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		// run() catches the error and runs 'mark failed', so the instance ends complete, not errored.
		await instance.waitForStatus('complete');

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toEqual(expect.any(String));
		expect(link?.error).not.toBe('');
		expect(link?.title).toBeNull();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('logs link_failed with the linkId when a link fails', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const id = 'workflow-failed-log-1';
		const url = 'https://example.com/workflow-failed-log';
		await insertLink(id, url);
		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableRetryDelays();
			await m.mockStepError({ name: 'fetch title' }, new Error('page unreachable'));
		});

		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		await instance.waitForStatus('complete');

		const failed = allLoggedLines(spies).filter((line) => line.event === 'link_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(id);
		expect(failed[0].error).toEqual(expect.any(String));
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('still marks the link failed when the mark failed step fails once (its own retries), and completes', async () => {
		const fetchSpy = mockSiteverify(true);
		const id = 'workflow-mark-failed-retry-1';
		const url = 'https://example.com/workflow-mark-failed-retry';
		await insertLink(id, url);
		await using instance = await introspectWorkflowInstance(env.PROCESS_LINK, id);
		await instance.modify(async (m) => {
			await m.disableRetryDelays();
			await m.mockStepError({ name: 'fetch title' }, new Error('page unreachable'));
			await m.mockStepError({ name: 'mark failed' }, new Error('D1 temporarily unavailable'), 1);
		});

		await env.PROCESS_LINK.create({ id, params: { linkId: id, url } });
		await instance.waitForStatus('complete');

		const link = await getLink(id);
		expect(link?.status).toBe('failed');
		expect(link?.error).toEqual(expect.any(String));
		expect(link?.error).not.toBe('');
		expectOnlySiteverify(fetchSpy, 0);
	});
});

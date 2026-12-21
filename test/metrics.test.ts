import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { errorCode } from '../src/error-code';
import { linkMetricsPoint, recordLater, timed, writeLinkMetrics } from '../src/metrics';
import { allLoggedLines, fakeMetrics, spyOnConsole } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** What `linkMetricsPoint` takes (#10). */
type Metrics = Parameters<typeof linkMetricsPoint>[0];

/** A finished link with every step time set (the AI latency is left to the builder: summary + embed). */
const DONE = {
	linkId: 'metrics-done-1',
	status: 'done',
	reason: '',
	source: 'workflow',
	total: 12_345,
	read: 100,
	screenshot: 200,
	summary: 300,
	embed: 40,
	index: 5,
} as Metrics;

/** A fake ExecutionContext whose `waitUntil` collects the promises it is given. */
function fakeCtx(): { ctx: ExecutionContext; waitUntil: Mock<(promise: Promise<unknown>) => void>; settled: () => Promise<unknown[]> } {
	const promises: Promise<unknown>[] = [];
	const waitUntil = vi.fn((promise: Promise<unknown>): void => {
		promises.push(promise);
	});
	const ctx = { waitUntil, passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;
	return { ctx, waitUntil, settled: () => Promise.all(promises) };
}

describe('linkMetricsPoint: one data point per link that ends (#10)', () => {
	it('puts index link, blobs [status, reason, linkId, source] and doubles [total, read, screenshot, summary, embed, index, ai] in that order', () => {
		expect(linkMetricsPoint(DONE)).toEqual({
			indexes: ['link'],
			blobs: ['done', '', 'metrics-done-1', 'workflow'],
			doubles: [12_345, 100, 200, 300, 40, 5, 340],
		});
	});

	it('sets the AI latency (double7) to summary + embed', () => {
		const point = linkMetricsPoint({ ...DONE, summary: 1_000, embed: 234 });
		expect(point.doubles?.[6]).toBe(1_234);
	});

	it("writes '' as the reason of a done link", () => {
		expect(linkMetricsPoint(DONE).blobs?.[1]).toBe('');
	});

	it('writes the failure reason code and status failed for a failed link', () => {
		const point = linkMetricsPoint({
			...DONE,
			linkId: 'metrics-failed-1',
			status: 'failed',
			reason: 'http_404',
			summary: 0,
			embed: 0,
			index: 0,
		});
		expect(point.blobs).toEqual(['failed', 'http_404', 'metrics-failed-1', 'workflow']);
		expect(point.doubles).toEqual([12_345, 100, 200, 0, 0, 0, 0]);
	});

	it('counts every time that is not given as 0 (a link that failed before any Workflow)', () => {
		const point = linkMetricsPoint({ linkId: 'metrics-save-1', status: 'failed', reason: 'queue_send_failed', source: 'save' });
		expect(point).toEqual({
			indexes: ['link'],
			blobs: ['failed', 'queue_send_failed', 'metrics-save-1', 'save'],
			doubles: [0, 0, 0, 0, 0, 0, 0],
		});
	});

	it('stays within the Analytics Engine limits: 1 index, at most 20 blobs and 20 doubles, all doubles numbers', () => {
		const point = linkMetricsPoint(DONE);
		expect(point.indexes).toHaveLength(1);
		expect(point.blobs?.length).toBeLessThanOrEqual(20);
		expect(point.doubles?.length).toBeLessThanOrEqual(20);
		for (const d of point.doubles ?? []) expect(typeof d).toBe('number');
	});
});

describe('writeLinkMetrics: writes the point, never throws (#10)', () => {
	it('calls writeDataPoint once with the point of the link', () => {
		const metrics = fakeMetrics();

		writeLinkMetrics(metrics.dataset, DONE);

		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(1);
		expect(metrics.writeDataPoint).toHaveBeenCalledWith(linkMetricsPoint(DONE));
	});

	it('logs metrics_failed with the linkId and does not throw when writeDataPoint throws', () => {
		const spies = spyOnConsole();
		const metrics = fakeMetrics(new Error('analytics engine unavailable'));

		expect(() => writeLinkMetrics(metrics.dataset, DONE)).not.toThrow();

		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(1);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'metrics_failed');
		expect(failed).toHaveLength(1);
		expect(failed[0].linkId).toBe(DONE.linkId);
	});

	it('logs metrics_failed and does not throw when the dataset binding is missing', () => {
		const spies = spyOnConsole();

		expect(() => writeLinkMetrics(undefined as unknown as AnalyticsEngineDataset, DONE)).not.toThrow();

		expect(allLoggedLines(spies).some((line) => line.event === 'metrics_failed')).toBe(true);
	});
});

describe('recordLater: request and queue handlers write inside ctx.waitUntil() (#10)', () => {
	it('hands one promise to ctx.waitUntil that writes the point once', async () => {
		const metrics = fakeMetrics();
		const { ctx, waitUntil, settled } = fakeCtx();
		const m = { linkId: 'metrics-later-1', status: 'failed', reason: 'queue_send_failed', source: 'save' } as Metrics;

		recordLater(ctx, metrics.dataset, m);
		await settled();

		expect(waitUntil).toHaveBeenCalledTimes(1);
		expect(waitUntil.mock.calls[0][0]).toBeInstanceOf(Promise);
		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(1);
		expect(metrics.writeDataPoint).toHaveBeenCalledWith(linkMetricsPoint(m));
	});

	it('does not throw, and its promise does not reject, when writeDataPoint throws; metrics_failed is logged', async () => {
		const spies = spyOnConsole();
		const metrics = fakeMetrics(new Error('analytics engine unavailable'));
		const { ctx, settled } = fakeCtx();

		expect(() => recordLater(ctx, metrics.dataset, DONE)).not.toThrow();
		await expect(settled()).resolves.toBeDefined();

		expect(allLoggedLines(spies).some((line) => line.event === 'metrics_failed')).toBe(true);
	});
});

describe('timed: adds the elapsed ms to a step result (#10)', () => {
	it('returns the result of fn with ms, a number >= 0, and keeps the other fields', async () => {
		const result = await timed(() => Promise.resolve({ title: 'T', text: 'page text', finalUrl: 'https://example.com/' }));

		expect(result).toEqual({ title: 'T', text: 'page text', finalUrl: 'https://example.com/', ms: result.ms });
		expect(typeof result.ms).toBe('number');
		expect(result.ms).toBeGreaterThanOrEqual(0);
	});

	it('keeps a null field (a summary step that came back empty)', async () => {
		const result = await timed(() => Promise.resolve({ summary: null as string | null }));

		expect(result.summary).toBeNull();
		expect(result.ms).toBeGreaterThanOrEqual(0);
	});

	it('rejects with the error of fn, so the step still retries', async () => {
		const error = new Error('browser_run_503: service unavailable');

		await expect(timed(() => Promise.reject(error))).rejects.toBe(error);
	});
});

describe('errorCode in src/error-code.ts (moved from src/mcp.ts, #10)', () => {
	it.each([
		[null, null],
		['queue_send_failed: boom', 'queue_send_failed'],
		['queue_send_failed', 'queue_send_failed'],
		['delivery_failed: 10001 x', 'delivery_failed'],
		['blocked_address: 10.0.0.1 resolves to 10.0.0.1', 'blocked_address'],
		['dns_unavailable: timeout', 'dns_unavailable'],
		['too_many_redirects: 6', 'too_many_redirects'],
		['HTTP 404', 'http_404'],
		['boom', 'processing_failed'],
		['AiError: 3040: Capacity temporarily exceeded', 'processing_failed'],
		['Queue_send_failed: x', 'processing_failed'],
		[`${'a_'.repeat(25)}x: too long`, 'processing_failed'],
		['', 'processing_failed'],
	] as [string | null, string | null][])('maps %j to %j', (raw, code) => {
		expect(errorCode(raw)).toBe(code);
	});

	it('is the same function src/mcp.ts exports (re-exported, behaviour unchanged)', async () => {
		const mcp = await import('../src/mcp');
		expect(mcp.errorCode).toBe(errorCode);
	});
});

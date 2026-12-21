import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
	IncomingRequest,
	allLoggedLines,
	callFetch,
	consoleText,
	fakeLimiter,
	makeTestEnv,
	spyOnConsole,
	type FakeLimiter,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** The account id and API token the tests give as Worker secrets; neither may appear in a log line. */
const ACCOUNT_ID = 'acct-stats-test-0a1b2c';
const API_TOKEN = 'tok-stats-do-not-log-9e8d7c';

/** The Analytics Engine SQL API endpoint of the test account. */
const SQL_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`;

/** What `GET /api/stats` answers with 200 (#10). */
type Stats = {
	window: string;
	counts: { done: number; failed: number; total: number };
	medianMs: { total: number; readPage: number; screenshot: number; summary: number; embed: number; index: number; ai: number } | null;
};

/** The stats test env: a fake `STATS_LIMITER`, the two secrets and the dataset name (overridable). */
type StatsSetup = {
	allow?: boolean;
	secrets?: Partial<Record<'STATS_ACCOUNT_ID' | 'STATS_API_TOKEN', string | undefined>>;
	dataset?: string;
};

/** Builds a test env for `/api/stats`; returns it with its limiter fake. */
function statsEnv(setup: StatsSetup = {}): { env: Env; limiter: FakeLimiter } {
	const limiter = fakeLimiter(setup.allow ?? true);
	const secrets = { STATS_ACCOUNT_ID: ACCOUNT_ID, STATS_API_TOKEN: API_TOKEN, ...setup.secrets };
	// Cast: STATS_LIMITER, METRICS_DATASET and the secrets are added to `Env` by `wrangler types` (#10).
	const testEnv = {
		...makeTestEnv().env,
		STATS_LIMITER: limiter.limiter,
		METRICS_DATASET: setup.dataset ?? 'stash_metrics',
		...secrets,
	} as unknown as Env;
	return { env: testEnv, limiter };
}

/** Sends `GET /api/stats` (or another method) from the given IP through the worker. */
function getStats(testEnv: Env, method = 'GET', ip = '198.51.100.20', query = ''): Promise<Response> {
	return callFetch(new IncomingRequest(`https://stash.test/api/stats${query}`, { method, headers: { 'cf-connecting-ip': ip } }), testEnv);
}

/** One request the fake SQL API received. */
type SqlCall = { url: string; method: string; authorization: string | null; body: string };

/** One row of the fake answer, by meaning; the fake names each column with the alias the code's SQL uses. */
type FakeRow = { status: string; count: number | string; medians?: (number | string)[] };

/** How the fake SQL API answers: rows, an HTTP status with a body, or a rejection. */
type SqlAnswer = { rows: FakeRow[] } | { status: number; body: unknown } | { reject: Error };

/** Column aliases as in the plan, used when the SQL does not name a column with `AS`. */
const DEFAULT_ALIASES = {
	status: 'status',
	count: 'count',
	medians: ['total_ms', 'read_ms', 'screenshot_ms', 'summary_ms', 'embed_ms', 'index_ms', 'ai_ms'],
};

/**
 * Reads the aliases of the code's SQL: `blob1 AS x`, `SUM(_sample_interval) AS y` and
 * `quantileExactWeighted(0.5)(doubleN, _sample_interval) AS z`, so the fake answer uses the code's column names.
 */
function aliasesOf(sql: string): typeof DEFAULT_ALIASES {
	const status = /\bblob1\s+AS\s+(\w+)/i.exec(sql)?.[1] ?? DEFAULT_ALIASES.status;
	const count = /SUM\s*\(\s*_sample_interval\s*\)\s+AS\s+(\w+)/i.exec(sql)?.[1] ?? DEFAULT_ALIASES.count;
	const medians = DEFAULT_ALIASES.medians.map(
		(fallback, i) =>
			new RegExp(
				`quantileExactWeighted\\s*\\(\\s*0\\.5\\s*\\)\\s*\\(\\s*double${i + 1}\\s*,\\s*_sample_interval\\s*\\)\\s+AS\\s+(\\w+)`,
				'i',
			).exec(sql)?.[1] ?? fallback,
	);
	return { status, count, medians };
}

/** Builds the SQL API's JSON body (`{ meta, data, rows }`) for the rows, with the code's aliases. */
function sqlBody(sql: string, rows: FakeRow[]): unknown {
	const a = aliasesOf(sql);
	const data = rows.map((row) => {
		const out: Record<string, unknown> = { [a.status]: row.status, [a.count]: row.count };
		(row.medians ?? []).forEach((value, i) => {
			out[a.medians[i]] = value;
		});
		return out;
	});
	return { meta: [], data, rows: data.length };
}

/** Returns the URL of a fetch input. */
function inputUrl(input: RequestInfo | URL): string {
	if (typeof input === 'string') return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/** Replaces global fetch with a fake Analytics Engine SQL API; every other URL rejects, so no test reaches the network. */
function mockSqlApi(answer: SqlAnswer): { spy: MockInstance<typeof fetch>; calls: SqlCall[] } {
	const calls: SqlCall[] = [];
	const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = inputUrl(input);
		if (!url.startsWith('https://api.cloudflare.com/')) throw new Error(`Unexpected outside call in a test: ${url}`);
		const request = new Request(input, init);
		const body = await request.text();
		calls.push({ url: request.url, method: request.method, authorization: request.headers.get('authorization'), body });
		if ('reject' in answer) throw answer.reject;
		if ('rows' in answer) return Response.json(sqlBody(body, answer.rows));
		return Response.json(answer.body, { status: answer.status });
	});
	return { spy, calls };
}

/** A `done` row (string numbers, as the API can send them) and a `failed` row. */
const DONE_ROW: FakeRow = { status: 'done', count: '12', medians: ['45000', '1500', '2500', '3000', '400', '50', '3400'] };
const FAILED_ROW: FakeRow = { status: 'failed', count: '3', medians: ['9000', '0', '0', '0', '0', '0', '0'] };

describe('GET /api/stats: counts and median times of the last 24 hours via the Analytics Engine SQL API (#10)', () => {
	it('sends one POST to /accounts/<id>/analytics_engine/sql with Authorization: Bearer <token>', async () => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [DONE_ROW, FAILED_ROW] });

		const res = await getStats(statsEnv().env);

		expect(res.status).toBe(200);
		expect(sql.calls).toHaveLength(1);
		expect(sql.calls[0].url).toBe(SQL_URL);
		expect(sql.calls[0].method).toBe('POST');
		expect(sql.calls[0].authorization).toBe(`Bearer ${API_TOKEN}`);
	});

	it('queries the dataset of the last day with weighted counts and weighted medians', async () => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [DONE_ROW, FAILED_ROW] });

		await getStats(statsEnv().env);

		const body = sql.calls[0]?.body ?? '';
		expect(body).toMatch(/FROM\s+stash_metrics\b/);
		expect(body).toContain("INTERVAL '1' DAY");
		expect(body).toContain('SUM(_sample_interval)');
		expect(body).toContain('quantileExactWeighted(0.5)');
		expect(body).toMatch(/GROUP BY/i);
		for (let n = 1; n <= 7; n++) expect(body, `double${n}`).toMatch(new RegExp(`\\bdouble${n}\\b`));
	});

	it('uses the dataset named in METRICS_DATASET (staging: stash_metrics_staging)', async () => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [] });

		await getStats(statsEnv({ dataset: 'stash_metrics_staging' }).env);

		expect(sql.calls[0]?.body ?? '').toMatch(/FROM\s+stash_metrics_staging\b/);
	});

	it('puts no request input into the SQL', async () => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [] });

		await getStats(statsEnv().env, 'GET', '198.51.100.20', "?dataset=x';DROP&window=7d");

		expect(sql.calls).toHaveLength(1);
		expect(sql.calls[0].body).not.toContain('DROP');
		expect(sql.calls[0].body).not.toContain('7d');
	});

	it('answers 200 with integer counts, their total and the medians of the done row, with cache-control private, max-age=60', async () => {
		spyOnConsole();
		mockSqlApi({ rows: [DONE_ROW, FAILED_ROW] });

		const res = await getStats(statsEnv().env);

		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, max-age=60');
		expect(await res.json<Stats>()).toEqual({
			window: '24h',
			counts: { done: 12, failed: 3, total: 15 },
			medianMs: { total: 45000, readPage: 1500, screenshot: 2500, summary: 3000, embed: 400, index: 50, ai: 3400 },
		});
	});

	it('rounds the weighted counts to integers', async () => {
		spyOnConsole();
		mockSqlApi({
			rows: [
				{ ...DONE_ROW, count: '11.9999999' },
				{ ...FAILED_ROW, count: 3.0000001 },
			],
		});

		const stats = await (await getStats(statsEnv().env)).json<Stats>();

		expect(stats.counts).toEqual({ done: 12, failed: 3, total: 15 });
	});

	it('answers medianMs null when there is no done row', async () => {
		spyOnConsole();
		mockSqlApi({ rows: [FAILED_ROW] });

		const res = await getStats(statsEnv().env);

		expect(res.status).toBe(200);
		expect(await res.json<Stats>()).toEqual({ window: '24h', counts: { done: 0, failed: 3, total: 3 }, medianMs: null });
	});

	it('answers counts 0 and medianMs null for an empty data array', async () => {
		spyOnConsole();
		mockSqlApi({ rows: [] });

		const res = await getStats(statsEnv().env);

		expect(res.status).toBe(200);
		expect(await res.json<Stats>()).toEqual({ window: '24h', counts: { done: 0, failed: 0, total: 0 }, medianMs: null });
	});
});

describe('GET /api/stats: fails closed and never leaks the secrets (#10)', () => {
	it.each([
		['STATS_ACCOUNT_ID is missing', { secrets: { STATS_ACCOUNT_ID: undefined } }],
		['STATS_API_TOKEN is missing', { secrets: { STATS_API_TOKEN: undefined } }],
		['both secrets are missing', { secrets: { STATS_ACCOUNT_ID: undefined, STATS_API_TOKEN: undefined } }],
		['METRICS_DATASET is not a plain name', { dataset: 'stash_metrics; DROP TABLE x --' }],
		['METRICS_DATASET is empty', { dataset: '' }],
	] as [string, StatsSetup][])('answers 503 stats_not_configured without any outside call when %s', async (_label, setup) => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [DONE_ROW] });

		const res = await getStats(statsEnv(setup).env);

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'stats_not_configured' });
		expect(sql.spy).not.toHaveBeenCalled();
	});

	it.each([
		['the API answers 500', { status: 500, body: { success: false, errors: [{ code: 1000, message: 'internal' }] } }],
		[
			'the API answers 403 (token without the permission)',
			{ status: 403, body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } },
		],
		['the body has no data array', { status: 200, body: { meta: [], rows: 0 } }],
		['data is not an array', { status: 200, body: { data: 'oops' } }],
		['the request times out', { reject: new DOMException('The operation was aborted due to timeout', 'TimeoutError') }],
		['the network fails', { reject: new TypeError('Network connection lost.') }],
	] as [string, SqlAnswer][])(
		'answers 503 stats_unavailable and logs stats_failed without the token or account id when %s',
		async (_label, answer) => {
			const spies = spyOnConsole();
			const sql = mockSqlApi(answer);

			const res = await getStats(statsEnv().env);

			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ error: 'stats_unavailable' });
			expect(sql.calls).toHaveLength(1);
			expect(allLoggedLines(spies).some((line) => line.event === 'stats_failed')).toBe(true);
			for (const line of consoleText(spies)) {
				expect(line).not.toContain(API_TOKEN);
				expect(line).not.toContain(ACCOUNT_ID);
			}
		},
	);

	it('logs the HTTP status of a failed answer in stats_failed', async () => {
		const spies = spyOnConsole();
		mockSqlApi({ status: 500, body: {} });

		await getStats(statsEnv().env);

		const failed = allLoggedLines(spies).filter((line) => line.event === 'stats_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(JSON.stringify(failed[0])).toContain('500');
	});

	it('never writes the token or the account id to any console call on success either', async () => {
		const spies = spyOnConsole();
		mockSqlApi({ rows: [DONE_ROW, FAILED_ROW] });

		await getStats(statsEnv().env);

		for (const line of consoleText(spies)) {
			expect(line).not.toContain(API_TOKEN);
			expect(line).not.toContain(ACCOUNT_ID);
		}
	});
});

describe('GET /api/stats: rate limit and routing (#10)', () => {
	it('answers 429 too_many_requests when STATS_LIMITER refuses, keyed on cf-connecting-ip, without any outside call', async () => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [DONE_ROW] });
		const { env: testEnv, limiter } = statsEnv({ allow: false });

		const res = await getStats(testEnv, 'GET', '203.0.113.44');

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
		expect(limiter.limit).toHaveBeenCalledWith({ key: '203.0.113.44' });
		expect(sql.spy).not.toHaveBeenCalled();
	});

	it('checks the limiter once per request', async () => {
		spyOnConsole();
		mockSqlApi({ rows: [] });
		const { env: testEnv, limiter } = statsEnv();

		await getStats(testEnv, 'GET', '203.0.113.45');

		expect(limiter.limit).toHaveBeenCalledTimes(1);
		expect(limiter.limit).toHaveBeenCalledWith({ key: '203.0.113.45' });
	});

	it.each(['POST', 'PUT', 'DELETE'])('answers 404 to %s /api/stats without any outside call', async (method) => {
		spyOnConsole();
		const sql = mockSqlApi({ rows: [DONE_ROW] });

		const res = await getStats(statsEnv().env, method);

		expect(res.status).toBe(404);
		expect(sql.spy).not.toHaveBeenCalled();
	});
});

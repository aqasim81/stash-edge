import { json } from './http';
import { log } from './log';

/** The Worker env of `/api/stats`: the account id and a read-only Account Analytics token, Worker secrets that may not be set yet. */
export type StatsEnv = Env & { STATS_ACCOUNT_ID?: string; STATS_API_TOKEN?: string };

/** What `GET /api/stats` answers: link counts and the median step times (ms) of `done` links in the last 24 hours. */
type Stats = {
	window: '24h';
	counts: { done: number; failed: number; total: number };
	medianMs: { total: number; readPage: number; screenshot: number; summary: number; embed: number; index: number; ai: number } | null;
};

/** One row of the SQL answer (numbers can come back as strings). */
type StatsRow = Record<string, unknown>;

/** A dataset name that can go into the SQL text as is. */
const DATASET_NAME = /^[a-z0-9_]+$/;

/** How long the SQL API may take. */
const SQL_TIMEOUT_MS = 10_000;

/** The median columns: the answer's key and the data point's double (order in `src/metrics.ts`). */
const MEDIANS = [
	['total', 'double1'],
	['readPage', 'double2'],
	['screenshot', 'double3'],
	['summary', 'double4'],
	['embed', 'double5'],
	['index', 'double6'],
	['ai', 'double7'],
] as const;

/** The SQL alias of a median column; `<key>_ms`, so no alias is a function name or keyword (`index`). */
function medianAlias(key: string): string {
	return `${key}_ms`;
}

/**
 * The SQL of the last day, grouped by final status: weighted counts (`SUM(_sample_interval)`) and weighted medians.
 * Only the checked dataset name goes into the text; nothing from the request does. Aliases avoid SQL keywords and
 * function names (`count`, `index`).
 */
function statsSql(dataset: string): string {
	const medians = MEDIANS.map(([key, column]) => `quantileExactWeighted(0.5)(${column}, _sample_interval) AS ${medianAlias(key)}`).join(
		', ',
	);
	return (
		`SELECT blob1 AS status, SUM(_sample_interval) AS link_count, ${medians} ` +
		`FROM ${dataset} WHERE timestamp > NOW() - INTERVAL '1' DAY GROUP BY status FORMAT JSON`
	);
}

/** The rounded weighted count of one status row; 0 for a missing row or a count that is not a number. */
function rowCount(row: StatsRow | undefined): number {
	return Math.round(Number(row?.link_count ?? 0)) || 0;
}

/** Builds the answer from the SQL rows: rounded counts per status and the medians of the `done` row (or `null`). */
function toStats(rows: StatsRow[]): Stats {
	const doneRow = rows.find((r) => r.status === 'done');
	const done = rowCount(doneRow);
	const failed = rowCount(rows.find((r) => r.status === 'failed'));
	const medianMs = doneRow
		? (Object.fromEntries(MEDIANS.map(([key]) => [key, Number(doneRow[medianAlias(key)]) || 0])) as NonNullable<Stats['medianMs']>)
		: null;
	return { window: '24h', counts: { done, failed, total: done + failed }, medianMs };
}

/**
 * Runs the stats SQL with the Analytics Engine SQL API. Returns the rows, or `null` (logged as `stats_failed` with the
 * HTTP status or error message only, never the token or account id) for a failed answer, a timeout or a bad body.
 */
async function queryStats(accountId: string, token: string, dataset: string): Promise<StatsRow[] | null> {
	try {
		const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
			method: 'POST',
			headers: { authorization: `Bearer ${token}` },
			body: statsSql(dataset),
			signal: AbortSignal.timeout(SQL_TIMEOUT_MS),
		});
		if (!res.ok) {
			log('error', 'stats_failed', { status: res.status });
			return null;
		}
		const body = await res.json<{ data?: unknown }>();
		if (!Array.isArray(body.data)) {
			log('error', 'stats_failed', { status: res.status, error: 'no_data' });
			return null;
		}
		return body.data as StatsRow[];
	} catch (e) {
		log('error', 'stats_failed', { error: (e as Error).name });
		return null;
	}
}

/**
 * `GET /api/stats` (#10): rate limited per IP; 503 `stats_not_configured` without the secrets or a plain dataset
 * name; then one SQL API call, 503 `stats_unavailable` when it fails, or 200 with the counts and medians.
 */
export async function handleStats(request: Request, env: StatsEnv): Promise<Response> {
	const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
	const { success } = await env.STATS_LIMITER.limit({ key: ip });
	if (!success) {
		log('warn', 'rate_limited', { route: 'stats' });
		return json({ error: 'too_many_requests' }, 429);
	}
	const { STATS_ACCOUNT_ID: accountId, STATS_API_TOKEN: token, METRICS_DATASET: dataset } = env;
	if (!accountId || !token || !DATASET_NAME.test(dataset)) return json({ error: 'stats_not_configured' }, 503);

	const rows = await queryStats(accountId, token, dataset);
	if (rows === null) return json({ error: 'stats_unavailable' }, 503);
	return json(toStats(rows), 200, { 'cache-control': 'private, max-age=60' });
}

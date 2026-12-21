// Pure helpers for the k6 scripts in this folder (#13, PRD 6.10). No k6 imports, so Vitest can test them.
// No `URL` either: k6's runtime is not Node, so the target is checked with plain regular expressions.

/** @typedef {{ values: Record<string, number> }} Metric */
/** @typedef {{ metrics: Record<string, Metric | undefined> }} Summary */
/** @typedef {{ accepted: number, limited: number, other: number, serverErrors: number, firstLimitedAt: number | null }} SaveCounts */

/** `https://<host>` with at most a trailing `/`: no path, port, query, fragment or credentials. */
const BARE_ORIGIN = /^https:\/\/([a-z0-9.-]+)\/?$/;
/** Host of a pull request preview of the staging Worker (Workers Previews alias `pr-<n>`), on our account only. */
const PREVIEW_HOST = /^pr-\d+-stash-edge-staging\.aqasim81\.workers\.dev$/;
/** Host of the staging Worker itself, on our account only; only with `ALLOW_TARGET=staging`. */
const STAGING_HOST = /^stash-edge-staging\.aqasim81\.workers\.dev$/;
/** What to pass, shown in every refusal. */
const USAGE = 'pass -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev (a pull request preview)';
/** Highest share of failed requests (status other than 200 and 429) a `read.js` row may have; as the k6 threshold. */
const MAX_ERROR_RATE = 0.01;
/** Highest share of searches answered 429: with a warm cache almost none should reach SEARCH_LIMITER. */
const MAX_LIMITED_SHARE = 0.1;

/** Plain-word queries that match the sample links of docs/CHECKLIST.md; 3 stay under SEARCH_LIMITER's 10 a minute. */
export const SEARCH_QUERIES = Object.freeze(['cloudflare workers', 'storage', 'workflows']);

/**
 * The base URL to load-test, without a trailing slash. Refuses anything but our own preview (PRD 6.10).
 * @param {Record<string, string | undefined>} env k6's `__ENV`: `BASE_URL`, optional `ALLOW_TARGET`.
 * @returns {string}
 */
export function targetUrl(env) {
	const raw = env.BASE_URL;
	if (!raw) throw new Error(`BASE_URL is missing: ${USAGE}`);
	const host = BARE_ORIGIN.exec(raw.toLowerCase())?.[1];
	if (!host) throw new Error(`BASE_URL must be a bare https origin (no path, port, query or credentials): ${USAGE}`);
	const staging = env.ALLOW_TARGET === 'staging' && STAGING_HOST.test(host);
	if (!PREVIEW_HOST.test(host) && !staging) {
		throw new Error(`BASE_URL ${host} is not our preview (staging needs -e ALLOW_TARGET=staging): ${USAGE}`);
	}
	return `https://${host}`;
}

/**
 * The search request for one query.
 * @param {string} base Base URL from `targetUrl`.
 * @param {string} query Plain-word query.
 * @returns {string}
 */
export function searchUrl(base, query) {
	return `${base}/api/search?q=${encodeURIComponent(query)}`;
}

/**
 * Whether a status is a server error: 5xx, or 0 (no response: network error or timeout).
 * @param {number} status HTTP status from k6.
 * @returns {boolean}
 */
export function isServerError(status) {
	return status === 0 || (status >= 500 && status <= 599);
}

/**
 * One value from a k6 summary metric, or `undefined` when the metric or value is missing.
 * @param {Summary} data k6 summary.
 * @param {string} key Metric key, for example `http_reqs{name:links}`.
 * @param {string} value Value name, for example `count`.
 * @returns {number | undefined}
 */
function metricValue(data, key, value) {
	return data.metrics[key]?.values[value];
}

/**
 * The `read.js` table rows: requests, p95, error rate and 5xx per endpoint, judged against the targets.
 * @param {Summary} data k6 summary from `handleSummary`.
 * @returns {string} Markdown rows, one per endpoint.
 */
export function readReport(data) {
	return ['links', 'search'].map((name) => readRow(data, name)).join('\n') + '\n';
}

/**
 * A share as a percentage with two decimals.
 * @param {number} share Between 0 and 1.
 * @returns {string}
 */
function percent(share) {
	return `${(share * 100).toFixed(2)}%`;
}

/**
 * One `read.js` row. Every row needs an error rate under 1% and no 5xx; `links` also p95 < 300 ms; `search` (no
 * latency target) also at most 10% of searches answered 429. Missing data fails the row: 0 requests, or no
 * `http_reqs`, `http_req_failed` or `server_errors` metric (still shown as 0). A missing `limited` counts as 0.
 * @param {Summary} data k6 summary.
 * @param {string} name Endpoint tag: `links` or `search`.
 * @returns {string}
 */
function readRow(data, name) {
	const requests = metricValue(data, `http_reqs{name:${name}}`, 'count') ?? 0;
	const p95 = metricValue(data, `http_req_duration{name:${name}}`, 'p(95)');
	const failedRate = metricValue(data, `http_req_failed{name:${name}}`, 'rate');
	const errorCount = metricValue(data, `server_errors{name:${name}}`, 'count');
	const hasData = requests > 0 && failedRate !== undefined && errorCount !== undefined;
	const rate = failedRate ?? 0;
	const serverErrors = errorCount ?? 0;
	const limitedShare = requests > 0 ? (metricValue(data, `limited{name:${name}}`, 'count') ?? 0) / requests : 0;
	const isLinks = name === 'links';
	const endpointOk = isLinks ? p95 !== undefined && p95 < 300 : limitedShare <= MAX_LIMITED_SHARE;
	const passed = hasData && endpointOk && rate < MAX_ERROR_RATE && serverErrors === 0;
	const target = isLinks ? 'p95 < 300 ms, errors < 1%, no 5xx' : 'errors < 1%, 429 ≤ 10%, no 5xx (p95 reported)';
	const p95Text = p95 === undefined ? 'n/a' : `${Math.round(p95)} ms`;
	const cells = [`GET /api/${name}`, requests, p95Text, percent(rate), percent(limitedShare), serverErrors, target];
	return `| ${cells.join(' | ')} | ${passed ? 'pass' : 'fail'} |`;
}

/**
 * The `save.js` counters from a k6 summary; a missing counter is 0, a missing first 429 is `null`.
 * @param {Summary} data k6 summary from `handleSummary`.
 * @returns {SaveCounts}
 */
export function saveCounts(data) {
	return {
		accepted: metricValue(data, 'accepted', 'count') ?? 0,
		limited: metricValue(data, 'limited', 'count') ?? 0,
		other: metricValue(data, 'other', 'count') ?? 0,
		serverErrors: metricValue(data, 'server_errors', 'count') ?? 0,
		firstLimitedAt: metricValue(data, 'first_limited_at', 'min') ?? null,
	};
}

/**
 * Whether the limiter showed: some saves accepted, then 429s, and no 5xx. Overshoot past 20 is allowed (the
 * Rate Limiting binding counts approximately, per location).
 * @param {SaveCounts} counts From `saveCounts`.
 * @returns {SaveCounts & { passed: boolean }}
 */
export function saveRunResult(counts) {
	const passed = counts.limited >= 1 && counts.firstLimitedAt !== null && counts.serverErrors === 0 && counts.accepted >= 1;
	return { ...counts, passed };
}

/**
 * The `save.js` table row: accepted, limited, other, first 429 at, 5xx, result.
 * @param {Summary} data k6 summary from `handleSummary`.
 * @returns {string}
 */
export function saveReport(data) {
	const r = saveRunResult(saveCounts(data));
	const cells = [r.accepted, r.limited, r.other, r.firstLimitedAt ?? 'none', r.serverErrors, r.passed ? 'pass' : 'fail'];
	return `| ${cells.join(' | ')} |\n`;
}

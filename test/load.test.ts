/**
 * Load testing with k6 (#13, PRD 6.10): the pure helpers in `load/lib.js`, plus text checks on the k6 scripts
 * `load/read.js`, `load/save.js` and the report `docs/load-report.md` (k6 modules cannot run in the Workers pool).
 *
 * Shapes these tests fix (the implementation follows them):
 *
 * - `targetUrl(env: Record<string, string | undefined>)` -> `string`: `env.BASE_URL` without a trailing `/`. Throws
 *   (the message names `BASE_URL`) when it is missing, not `https:`, has a path, or its host is not a pull request
 *   preview `pr-<n>-stash-edge-staging.<subdomain>.workers.dev`. `stash-edge-staging.<subdomain>.workers.dev` passes
 *   only with `env.ALLOW_TARGET === 'staging'`; production, localhost and other hosts are always refused.
 * - `SEARCH_QUERIES`: 3 plain-word queries (`cloudflare workers`, `storage`, `workflows`).
 * - `searchUrl(base, query)` -> `${base}/api/search?q=${encodeURIComponent(query)}`.
 * - `isServerError(status)` -> true for 500..599 and 0 (no response).
 * - `readReport(data)` -> Markdown rows, one per endpoint (`links`, `search`), from the k6 summary keys
 *   `http_reqs{name:<n>}` (`values.count`), `http_req_duration{name:<n>}` (`values['p(95)']`),
 *   `http_req_failed{name:<n>}` (`values.rate`), `server_errors{name:<n>}` (`values.count`), with a result column:
 *   `links` passes when p95 < 300 and 5xx = 0, `search` when 5xx = 0. Missing data (0 requests, or a missing
 *   `http_reqs`, `http_req_failed` or `server_errors` metric) makes the row fail (#52); missing values still display
 *   as 0 / 0.00%; a missing `limited` stays 0. Missing p95 = "n/a" (then `links` fails).
 * - `saveCounts(data)` -> `{ accepted, limited, other, serverErrors: number; firstLimitedAt: number | null }` from the
 *   counters `accepted`, `limited`, `other`, `server_errors` (`values.count`, missing = 0) and the Trend
 *   `first_limited_at` (`values.min`, missing = `null`).
 * - `saveRunResult(counts)` -> the counts plus `passed`: limited >= 1, `firstLimitedAt` not `null`, no 5xx and
 *   accepted >= 1 (an overshoot past 20 is allowed).
 * - `saveReport(data)` -> the Markdown row of the `save.js` table (accepted, limited, other, first 429 at, 5xx, result).
 */
import { describe, expect, it } from 'vitest';
import * as loadLib from '../load/lib.js';
import readScript from '../load/read.js?raw';
import saveScript from '../load/save.js?raw';
import loadReport from '../docs/load-report.md?raw';

/** One k6 summary metric as `handleSummary(data)` gets it. */
type Metric = { values: Record<string, number> };
/** The part of the k6 summary `data` the helpers read. */
type Summary = { metrics: Record<string, Metric> };
/** What `saveCounts` reads from a `save.js` summary. */
type SaveCounts = { accepted: number; limited: number; other: number; serverErrors: number; firstLimitedAt: number | null };

/** The planned `load/lib.js` API, typed here so this file lints the same before and after the module exists. */
type LoadLib = {
	targetUrl: (env: Record<string, string | undefined>) => string;
	SEARCH_QUERIES: readonly string[];
	searchUrl: (base: string, query: string) => string;
	isServerError: (status: number) => boolean;
	readReport: (data: Summary) => string;
	saveCounts: (data: Summary) => SaveCounts;
	saveRunResult: (counts: SaveCounts) => SaveCounts & { passed: boolean };
	saveReport: (data: Summary) => string;
};
const { targetUrl, SEARCH_QUERIES, searchUrl, isServerError, readReport, saveCounts, saveRunResult, saveReport } =
	loadLib as unknown as LoadLib;

const PREVIEW = 'https://pr-12-stash-edge-staging.aqasim81.workers.dev';
const STAGING = 'https://stash-edge-staging.aqasim81.workers.dev';

/** A quoted string literal in either quote style, as a regex source. */
function q(text: string): string {
	const escaped = text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
	return `['"]${escaped}['"]`;
}

/** The script's text without line comments, so a comment never satisfies a check. */
function code(text: string): string {
	return text
		.split('\n')
		.filter((line) => !line.trimStart().startsWith('//'))
		.join('\n');
}

/** A fake `read.js` summary for one endpoint (`links` or `search`). */
function endpointMetrics(
	name: string,
	{ count, p95, rate, serverErrors }: { count: number; p95?: number; rate: number; serverErrors: number },
): Record<string, Metric> {
	const metrics: Record<string, Metric> = {
		[`http_reqs{name:${name}}`]: { values: { count } },
		[`http_req_failed{name:${name}}`]: { values: { rate } },
		[`server_errors{name:${name}}`]: { values: { count: serverErrors } },
	};
	if (p95 !== undefined) metrics[`http_req_duration{name:${name}}`] = { values: { 'p(95)': p95 } };
	return metrics;
}

/** A fake `read.js` summary with a healthy `search` endpoint and the given `links` numbers. */
function readSummary(
	links: { count: number; p95?: number; rate: number; serverErrors: number },
	search = { count: 3000, p95: 120, rate: 0, serverErrors: 0 },
): Summary {
	return { metrics: { ...endpointMetrics('links', links), ...endpointMetrics('search', search) } };
}

/** A healthy `read.js` summary: both endpoints with traffic, fast, no errors (no `limited` metric). */
function healthyRead(): Summary {
	return readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 });
}

/** The summary without one metric key, so a test shows that this one missing metric fails the row. */
function withoutMetric(data: Summary, key: string): Summary {
	expect(data.metrics[key]).toBeDefined();
	const metrics = { ...data.metrics };
	delete metrics[key];
	return { metrics };
}

/** The Markdown table row for an endpoint: the `|` line naming it (and not the other endpoint). */
function row(report: string, name: 'links' | 'search'): string {
	const other = name === 'links' ? 'search' : 'links';
	const line = report.split('\n').find((l) => l.trim().startsWith('|') && new RegExp(`\\b${name}\\b`).test(l) && !l.includes(other));
	return line ?? '';
}

/** Whether a row's result says pass (and not fail). */
function passes(line: string): boolean {
	return /\bpass/i.test(line) && !/\bfail/i.test(line);
}

/** Whether a row's result says fail (and not pass). */
function fails(line: string): boolean {
	return /\bfail/i.test(line) && !/\bpass/i.test(line);
}

/** A fake `save.js` summary with the given counters; `firstLimitedAt` undefined leaves the Trend out. */
function saveSummary(c: { accepted?: number; limited?: number; other?: number; serverErrors?: number; firstLimitedAt?: number }): Summary {
	const metrics: Record<string, Metric> = {};
	if (c.accepted !== undefined) metrics.accepted = { values: { count: c.accepted } };
	if (c.limited !== undefined) metrics.limited = { values: { count: c.limited } };
	if (c.other !== undefined) metrics.other = { values: { count: c.other } };
	if (c.serverErrors !== undefined) metrics.server_errors = { values: { count: c.serverErrors } };
	if (c.firstLimitedAt !== undefined) metrics.first_limited_at = { values: { min: c.firstLimitedAt, max: c.firstLimitedAt } };
	return { metrics };
}

/** The data row of a `saveReport` result: the `|` line with a pass/fail result (a header may mention 429). */
function saveRow(report: string): string {
	return report.split('\n').find((l) => l.trim().startsWith('|') && /\b(?:pass|fail)/i.test(l)) ?? '';
}

describe('targetUrl: only our own preview (PRD 6.10)', () => {
	it('accepts a pull request preview URL', () => {
		expect(targetUrl({ BASE_URL: PREVIEW })).toBe(PREVIEW);
	});

	it('strips a trailing slash', () => {
		expect(targetUrl({ BASE_URL: `${PREVIEW}/` })).toBe(PREVIEW);
	});

	it('refuses a missing BASE_URL with a message that names BASE_URL', () => {
		expect(() => targetUrl({})).toThrow(/BASE_URL/);
		expect(() => targetUrl({ BASE_URL: '' })).toThrow(/BASE_URL/);
	});

	it('refuses http:', () => {
		expect(() => targetUrl({ BASE_URL: 'http://pr-12-stash-edge-staging.aqasim81.workers.dev' })).toThrow();
	});

	it('refuses a URL with a path', () => {
		expect(() => targetUrl({ BASE_URL: `${PREVIEW}/api` })).toThrow();
	});

	it('refuses production, even with ALLOW_TARGET=staging', () => {
		const production = 'https://stash-edge.aqasim81.workers.dev';
		expect(() => targetUrl({ BASE_URL: production })).toThrow();
		expect(() => targetUrl({ BASE_URL: production, ALLOW_TARGET: 'staging' })).toThrow();
	});

	it('refuses localhost', () => {
		expect(() => targetUrl({ BASE_URL: 'https://localhost:8787' })).toThrow();
		expect(() => targetUrl({ BASE_URL: 'https://localhost:8787', ALLOW_TARGET: 'staging' })).toThrow();
	});

	it('refuses another domain, also one that only starts like a preview host', () => {
		expect(() => targetUrl({ BASE_URL: 'https://example.com' })).toThrow();
		expect(() => targetUrl({ BASE_URL: `${PREVIEW}.evil.example` })).toThrow();
		expect(() => targetUrl({ BASE_URL: 'https://pr-12-stash-edge-staging.example.com' })).toThrow();
	});

	it('refuses a preview or staging host on another account’s workers.dev subdomain', () => {
		expect(() => targetUrl({ BASE_URL: 'https://pr-12-stash-edge-staging.someoneelse.workers.dev' })).toThrow();
		expect(() => targetUrl({ BASE_URL: 'https://stash-edge-staging.someoneelse.workers.dev', ALLOW_TARGET: 'staging' })).toThrow();
	});

	it('accepts staging only with ALLOW_TARGET=staging', () => {
		expect(() => targetUrl({ BASE_URL: STAGING })).toThrow();
		expect(() => targetUrl({ BASE_URL: STAGING, ALLOW_TARGET: 'yes' })).toThrow();
		expect(targetUrl({ BASE_URL: STAGING, ALLOW_TARGET: 'staging' })).toBe(STAGING);
	});
});

describe('searchUrl and SEARCH_QUERIES: queries reach the API intact', () => {
	it('encodes the query', () => {
		expect(searchUrl('https://x', 'cloudflare workers')).toBe('https://x/api/search?q=cloudflare%20workers');
	});

	it('has 3 queries, under SEARCH_LIMITER’s 10 a minute', () => {
		expect(SEARCH_QUERIES).toHaveLength(3);
		expect([...SEARCH_QUERIES].sort()).toEqual(['cloudflare workers', 'storage', 'workflows']);
	});
});

describe('isServerError: 5xx are counted, not hidden by expected statuses', () => {
	it.each([500, 503, 599, 0])('%i is a server error', (status) => {
		expect(isServerError(status)).toBe(true);
	});

	it.each([200, 429, 403])('%i is not a server error', (status) => {
		expect(isServerError(status)).toBe(false);
	});
});

describe('readReport: p95, error rate and 5xx against the targets', () => {
	it('links passes with p95 250 ms, rate 0 and no 5xx', () => {
		const report = readReport(readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 }));
		const links = row(report, 'links');
		expect(links).not.toBe('');
		expect(links).toMatch(/250/);
		expect(links).toMatch(/3000|3,000/);
		expect(passes(links)).toBe(true);
	});

	it('links fails with p95 320 ms', () => {
		const links = row(readReport(readSummary({ count: 3000, p95: 320, rate: 0, serverErrors: 0 })), 'links');
		expect(links).toMatch(/320/);
		expect(fails(links)).toBe(true);
	});

	it('links fails with one 5xx even under 300 ms', () => {
		const links = row(readReport(readSummary({ count: 3000, p95: 250, rate: 0.0003, serverErrors: 1 })), 'links');
		expect(fails(links)).toBe(true);
	});

	it('search fails with one 5xx; links still passes', () => {
		const report = readReport(
			readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 }, { count: 3000, p95: 120, rate: 0.0003, serverErrors: 1 }),
		);
		expect(fails(row(report, 'search'))).toBe(true);
		expect(passes(row(report, 'links'))).toBe(true);
	});

	it('search has no latency target: a slow search with no 5xx passes, and its p95 is shown', () => {
		const report = readReport(
			readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 }, { count: 3000, p95: 900, rate: 0, serverErrors: 0 }),
		);
		const search = row(report, 'search');
		expect(search).toMatch(/900/);
		expect(passes(search)).toBe(true);
	});

	it('links fails when every response failed fast without a 5xx (for example 403 behind Access)', () => {
		const links = row(readReport(readSummary({ count: 3000, p95: 40, rate: 1, serverErrors: 0 })), 'links');
		expect(links).toMatch(/100\.00%/);
		expect(fails(links)).toBe(true);
	});

	it('search fails with an error rate of 1% or more', () => {
		const report = readReport(
			readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 }, { count: 3000, p95: 120, rate: 0.01, serverErrors: 0 }),
		);
		expect(fails(row(report, 'search'))).toBe(true);
	});

	it('search shows the share of 429s and fails when more than 10% were limited', () => {
		const data = readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 });
		data.metrics['limited{name:search}'] = { values: { count: 2700 } };
		const search = row(readReport(data), 'search');
		expect(search).toMatch(/90\.00%/);
		expect(fails(search)).toBe(true);
	});

	it('search passes with a few 429s', () => {
		const data = readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 });
		data.metrics['limited{name:search}'] = { values: { count: 30 } };
		expect(passes(row(readReport(data), 'search'))).toBe(true);
	});

	it('a missing links p95 shows "n/a" and fails', () => {
		const links = row(readReport(readSummary({ count: 3000, rate: 0, serverErrors: 0 })), 'links');
		expect(links).toMatch(/n\/a/i);
		expect(fails(links)).toBe(true);
	});

	it('missing counts and rates make the row fail and do not throw', () => {
		const data: Summary = { metrics: { 'http_req_duration{name:links}': { values: { 'p(95)': 250 } } } };
		const report = readReport(data);
		expect(fails(row(report, 'links'))).toBe(true);
		expect(row(report, 'search')).not.toBe('');
	});

	it('links fails with 0 requests', () => {
		const links = row(readReport(readSummary({ count: 0, p95: 250, rate: 0, serverErrors: 0 })), 'links');
		expect(links).not.toBe('');
		expect(fails(links)).toBe(true);
	});

	it('links fails without http_req_failed (rest healthy), still shown as 0.00%', () => {
		const links = row(readReport(withoutMetric(healthyRead(), 'http_req_failed{name:links}')), 'links');
		expect(links).toMatch(/0\.00%/);
		expect(fails(links)).toBe(true);
	});

	it('links fails without server_errors (rest healthy)', () => {
		const links = row(readReport(withoutMetric(healthyRead(), 'server_errors{name:links}')), 'links');
		expect(fails(links)).toBe(true);
	});

	it('search fails with 0 requests; links still passes', () => {
		const report = readReport(
			readSummary({ count: 3000, p95: 250, rate: 0, serverErrors: 0 }, { count: 0, p95: 120, rate: 0, serverErrors: 0 }),
		);
		expect(fails(row(report, 'search'))).toBe(true);
		expect(passes(row(report, 'links'))).toBe(true);
	});

	it('links fails without http_reqs (rest healthy), still shown as 0 requests', () => {
		const links = row(readReport(withoutMetric(healthyRead(), 'http_reqs{name:links}')), 'links');
		expect(links).toMatch(/\|\s*0\s*\|/);
		expect(fails(links)).toBe(true);
	});

	it('a missing limited metric stays 0: the healthy summary (no limited) passes on both rows', () => {
		const report = readReport(healthyRead());
		expect(passes(row(report, 'links'))).toBe(true);
		expect(passes(row(report, 'search'))).toBe(true);
	});
});

describe('saveRunResult: the limiter answers 429 after about 20 saves', () => {
	const base = { accepted: 20, limited: 20, other: 0, serverErrors: 0, firstLimitedAt: 21 };

	it('20 accepted, 20 limited, first 429 at 21 passes', () => {
		expect(saveRunResult(base)).toEqual({ ...base, passed: true });
	});

	it('23 accepted, first 429 at 24 passes (overshoot allowed)', () => {
		const counts = { ...base, accepted: 23, limited: 17, firstLimitedAt: 24 };
		expect(saveRunResult(counts).passed).toBe(true);
	});

	it('no 429 does not pass', () => {
		expect(saveRunResult({ ...base, accepted: 40, limited: 0, firstLimitedAt: null }).passed).toBe(false);
	});

	it('one 5xx does not pass', () => {
		expect(saveRunResult({ ...base, limited: 19, serverErrors: 1 }).passed).toBe(false);
	});

	it('0 accepted does not pass', () => {
		expect(saveRunResult({ ...base, accepted: 0, limited: 40, firstLimitedAt: 1 }).passed).toBe(false);
	});
});

describe('saveCounts and saveReport', () => {
	it('reads the counters and the first_limited_at Trend', () => {
		const data = saveSummary({ accepted: 20, limited: 19, other: 1, serverErrors: 0, firstLimitedAt: 21 });
		expect(saveCounts(data)).toEqual({ accepted: 20, limited: 19, other: 1, serverErrors: 0, firstLimitedAt: 21 });
	});

	it('without first_limited_at and limited: firstLimitedAt null, limited 0, and the report says fail', () => {
		const data = saveSummary({ accepted: 40, other: 0, serverErrors: 0 });
		const counts = saveCounts(data);
		expect(counts.firstLimitedAt).toBeNull();
		expect(counts.limited).toBe(0);
		expect(fails(saveRow(saveReport(data)))).toBe(true);
	});

	it('an empty summary counts 0 everywhere', () => {
		expect(saveCounts({ metrics: {} })).toEqual({
			accepted: 0,
			limited: 0,
			other: 0,
			serverErrors: 0,
			firstLimitedAt: null,
		});
	});

	it('the report row shows the first 429 position and pass', () => {
		const line = saveRow(saveReport(saveSummary({ accepted: 23, limited: 17, other: 0, serverErrors: 0, firstLimitedAt: 24 })));
		expect(line).toMatch(/\b24\b/);
		expect(line).toMatch(/\b23\b/);
		expect(line).toMatch(/\b17\b/);
		expect(passes(line)).toBe(true);
	});

	it('the report row says fail with a 5xx', () => {
		const line = saveRow(saveReport(saveSummary({ accepted: 20, limited: 19, other: 0, serverErrors: 1, firstLimitedAt: 21 })));
		expect(line).toMatch(/\b21\b/);
		expect(fails(line)).toBe(true);
	});
});

describe('load/read.js: 50 virtual users for 2 minutes on GET /api/links and GET /api/search', () => {
	const read = code(readScript);

	it('has a stage of 2 minutes at 50 virtual users', () => {
		const stage = new RegExp(
			`\\{\\s*(?:duration:\\s*${q('2m')}\\s*,\\s*target:\\s*50|target:\\s*50\\s*,\\s*duration:\\s*${q('2m')})\\s*,?\\s*\\}`,
		);
		expect(read).toMatch(/stages\s*:/);
		expect(read).toMatch(stage);
	});

	it('requests /api/links tagged links and searchUrl tagged search', () => {
		expect(read).toMatch(/\/api\/links/);
		expect(read).toMatch(new RegExp(`tags:\\s*\\{\\s*name:\\s*${q('links')}\\s*,?\\s*\\}`));
		expect(read).toMatch(/searchUrl\(/);
		expect(read).toMatch(new RegExp(`tags:\\s*\\{\\s*name:\\s*${q('search')}\\s*,?\\s*\\}`));
	});

	it('imports its helpers from ./lib.js', () => {
		expect(read).toMatch(new RegExp(`from\\s*${q('./lib.js')}`));
	});

	it('sets the links p95 target as a threshold', () => {
		expect(read).toMatch(new RegExp(`${q('http_req_duration{name:links}')}\\s*:\\s*\\[\\s*${q('p(95)<300')}\\s*,?\\s*\\]`));
	});

	it.each([
		'http_req_duration{name:search}',
		'http_reqs{name:links}',
		'http_reqs{name:search}',
		'http_req_failed{name:links}',
		'http_req_failed{name:search}',
		'server_errors{name:links}',
		'server_errors{name:search}',
		'limited{name:links}',
		'limited{name:search}',
	])('names the sub-metric %s in a threshold, so readReport sees it', (key) => {
		expect(read).toMatch(new RegExp(`${q(key)}\\s*:\\s*\\[`));
	});

	it('treats 200 and 429 as expected statuses', () => {
		expect(read).toMatch(/expectedStatuses\(\s*200\s*,\s*429\s*\)/);
	});

	it('counts server errors with isServerError', () => {
		expect(read).toMatch(/isServerError\(/);
		expect(read).toMatch(new RegExp(`Counter\\(\\s*${q('server_errors')}`));
	});

	it('calls targetUrl(__ENV) to refuse any target but our preview', () => {
		expect(read).toMatch(/targetUrl\(\s*__ENV\s*\)/);
	});

	it('writes its rows to /tmp/stash-load-read.md with readReport', () => {
		expect(read).toMatch(/handleSummary/);
		expect(read).toMatch(new RegExp(`${q('/tmp/stash-load-read.md')}\\s*:\\s*readReport\\(`));
	});
});

describe('load/save.js: 429 after 20 saves a minute, with Turnstile test keys', () => {
	const save = code(saveScript);

	it('calls targetUrl(__ENV) to refuse any target but our preview', () => {
		expect(save).toMatch(/targetUrl\(\s*__ENV\s*\)/);
	});

	it('sends the Turnstile test token', () => {
		expect(save).toMatch(new RegExp(q('XXXX.DUMMY.TOKEN.XXXX')));
	});

	it('runs 40 iterations on one virtual user', () => {
		expect(save).toMatch(new RegExp(`executor:\\s*${q('shared-iterations')}`));
		expect(save).toMatch(/\bvus:\s*1\b/);
		expect(save).toMatch(/\biterations:\s*40\b/);
	});

	it('posts the same URL every time to /api/links', () => {
		expect(save).toMatch(/\/api\/links/);
		expect(save).toMatch(/http\.post\(/);
		expect(save).toMatch(new RegExp(`url:\\s*${q('https://example.com/')}`));
		// One `url:` field, a fixed literal: no per-iteration URL (PRD 12: at most one link and Workflow on staging).
		expect(save.match(/\burl:/g)).toHaveLength(1);
	});

	it('has the threshold limited count>0 and server_errors count==0', () => {
		expect(save).toMatch(new RegExp(`\\blimited:\\s*\\[\\s*${q('count>0')}\\s*,?\\s*\\]`));
		expect(save).toMatch(new RegExp(`\\bserver_errors:\\s*\\[\\s*${q('count==0')}\\s*,?\\s*\\]`));
	});

	it('records the first 429 position in the Trend first_limited_at', () => {
		expect(save).toMatch(new RegExp(`new\\s+Trend\\(\\s*${q('first_limited_at')}`));
	});

	it('treats 200, 201 and 429 as expected statuses', () => {
		expect(save).toMatch(/expectedStatuses\(\s*200\s*,\s*201\s*,\s*429\s*\)/);
	});

	it('writes its row to /tmp/stash-load-save.md with saveReport', () => {
		expect(save).toMatch(new RegExp(`${q('/tmp/stash-load-save.md')}\\s*:\\s*saveReport\\(`));
	});
});

describe('docs/load-report.md: p95 latency and error rate against the targets', () => {
	it('names p95, error rate, 5xx and the 300 ms target', () => {
		expect(loadReport).toMatch(/p95/);
		expect(loadReport).toMatch(/error rate/i);
		expect(loadReport).toMatch(/300\s*ms/);
		expect(loadReport).toMatch(/5xx/);
	});

	it('says it is not run yet', () => {
		expect(loadReport).toMatch(/not run yet/i);
	});

	it('has GET /api/links and GET /api/search table rows', () => {
		expect(loadReport).toMatch(/^\|.*GET \/api\/links.*\|\s*$/m);
		expect(loadReport).toMatch(/^\|.*GET \/api\/search.*\|\s*$/m);
	});

	it('has a save.js table with the first 429 position', () => {
		expect(loadReport).toMatch(/save\.js/);
		expect(loadReport).toMatch(/^\|.*first 429.*\|\s*$/im);
	});

	it('has the two k6 run commands', () => {
		expect(loadReport).toMatch(/k6 run[^\n]*BASE_URL[^\n]*load\/read\.js/);
		expect(loadReport).toMatch(/k6 run[^\n]*BASE_URL[^\n]*load\/save\.js/);
	});

	it('has a Notes section', () => {
		expect(loadReport).toMatch(/^#+\s*Notes/m);
	});
});

/**
 * The number of cells in a Markdown table line: trim, drop the leading and trailing `|`, split on `|`. No cell in the
 * load report tables contains a `|`, so a plain split is exact.
 */
function cellCount(line: string): number {
	return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').length;
}

/** The first cell of a Markdown table line, trimmed. */
function firstCell(line: string): string {
	return line.trim().replace(/^\|/, '').split('|')[0].trim();
}

/** The header line in `markdown` of the table whose first cell is `first` (`Endpoint` or `Accepted`). */
function tableHeader(markdown: string, first: string): string {
	const line = markdown.split('\n').find((l) => l.trim().startsWith('|') && firstCell(l) === first);
	if (!line) throw new Error(`no table header starting with ${first} in docs/load-report.md`);
	return line;
}

/** The data rows of that table: the `|` lines after the header and its `---` separator, up to the first other line. */
function tableRows(markdown: string, first: string): string[] {
	const lines = markdown.split('\n');
	const start = lines.indexOf(tableHeader(markdown, first)) + 2;
	const rows: string[] = [];
	for (const line of lines.slice(start)) {
		if (!line.trim().startsWith('|')) break;
		rows.push(line);
	}
	return rows;
}

/** The non-empty lines of a report string. */
function reportLines(report: string): string[] {
	return report.split('\n').filter((l) => l.trim() !== '');
}

describe('report rows match docs/load-report.md', () => {
	const readColumns = cellCount(tableHeader(loadReport, 'Endpoint'));
	const saveColumns = cellCount(tableHeader(loadReport, 'Accepted'));

	it('the doc has 8 read.js columns and 6 save.js columns', () => {
		expect(readColumns).toBe(8);
		expect(saveColumns).toBe(6);
	});

	it('every readReport line (healthy summary) has the Endpoint header cell count', () => {
		const lines = reportLines(readReport(healthyRead()));
		expect(lines).toHaveLength(2);
		for (const line of lines) expect(cellCount(line)).toBe(readColumns);
	});

	it('every readReport line (empty summary) has the Endpoint header cell count', () => {
		const lines = reportLines(readReport({ metrics: {} }));
		expect(lines).toHaveLength(2);
		for (const line of lines) expect(cellCount(line)).toBe(readColumns);
	});

	it('the saveReport row (passing summary) has the Accepted header cell count', () => {
		const data = saveSummary({ accepted: 20, limited: 20, other: 0, serverErrors: 0, firstLimitedAt: 21 });
		const lines = reportLines(saveReport(data));
		expect(lines).toHaveLength(1);
		expect(cellCount(lines[0])).toBe(saveColumns);
	});

	it('the saveReport row (empty summary) has the Accepted header cell count', () => {
		const lines = reportLines(saveReport({ metrics: {} }));
		expect(lines).toHaveLength(1);
		expect(cellCount(lines[0])).toBe(saveColumns);
	});

	it.each(['Endpoint', 'Accepted'])('the doc’s own rows under the %s header have its cell count', (first) => {
		const columns = cellCount(tableHeader(loadReport, first));
		const rows = tableRows(loadReport, first);
		expect(rows.length).toBeGreaterThan(0);
		for (const line of rows) expect(cellCount(line)).toBe(columns);
	});
});

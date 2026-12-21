/* global __ENV, __ITER */
// k6 read load (#13, PRD 6.10): 50 virtual users for 2 minutes on GET /api/links and GET /api/search.
// Run: k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/read.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.0.2/index.js';
import { SEARCH_QUERIES, isServerError, readReport, searchUrl, targetUrl } from './lib.js';

/** Base URL; a bad target throws here, so k6 stops before any request. */
const base = targetUrl(__ENV);

// 429 comes from SEARCH_LIMITER on a cache miss: expected, counted in `limited`, not a failure.
http.setResponseCallback(http.expectedStatuses(200, 429));

const serverErrors = new Counter('server_errors');
const limited = new Counter('limited');

// Every sub-metric readReport reads is named in a threshold, so it reaches the summary data.
export const options = {
	stages: [
		{ duration: '30s', target: 50 },
		{ duration: '2m', target: 50 },
		{ duration: '15s', target: 0 },
	],
	thresholds: {
		'http_req_duration{name:links}': ['p(95)<300'],
		'http_req_duration{name:search}': ['max>=0'],
		'http_reqs{name:links}': ['count>=0'],
		'http_reqs{name:search}': ['count>=0'],
		http_req_failed: ['rate<0.01'],
		'http_req_failed{name:links}': ['rate<0.01'],
		'http_req_failed{name:search}': ['rate<0.01'],
		server_errors: ['count==0'],
		'server_errors{name:links}': ['count==0'],
		'server_errors{name:search}': ['count==0'],
		'limited{name:links}': ['count>=0'],
		'limited{name:search}': ['count>=0'],
	},
};

/** Warms the search cache with one request per query (untagged, so it stays out of the endpoint rows). */
export function setup() {
	for (const query of SEARCH_QUERIES) {
		const res = http.get(searchUrl(base, query));
		const results = res.status === 200 ? res.json('results') : null;
		if (!Array.isArray(results) || results.length === 0) {
			exec.test.abort(
				`search "${query}" answered ${res.status} without results. Save the sample links on the preview first and wait until they are done.`,
			);
		}
	}
}

/**
 * Counts one response: a check for 200/429, and 0 or 1 in each counter so both always have samples.
 * @param {import('k6/http').RefinedResponse<'text'>} res The response.
 * @param {string} name Endpoint tag.
 */
function record(res, name) {
	check(res, { 'status is 200 or 429': (r) => r.status === 200 || r.status === 429 });
	serverErrors.add(isServerError(res.status) ? 1 : 0, { name });
	limited.add(res.status === 429 ? 1 : 0, { name });
}

/** One virtual user iteration: the link list, then one search. */
export default function () {
	record(http.get(`${base}/api/links`, { tags: { name: 'links' } }), 'links');
	const query = SEARCH_QUERIES[__ITER % SEARCH_QUERIES.length];
	record(http.get(searchUrl(base, query), { tags: { name: 'search' } }), 'search');
	sleep(1);
}

/** Prints k6's summary and writes the report rows to /tmp for docs/load-report.md. */
export function handleSummary(data) {
	return {
		stdout: textSummary(data, { indent: ' ', enableColors: true }),
		'/tmp/stash-load-read.md': readReport(data),
	};
}

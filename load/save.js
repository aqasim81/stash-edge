/* global __ENV */
// k6 save limit (#13, PRD 6.10): 40 saves from one virtual user show POST /api/links answering 429 after about 20.
// Run: k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.<subdomain>.workers.dev load/save.js
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.0.2/index.js';
import { isServerError, saveReport, targetUrl } from './lib.js';

/** Base URL; a bad target throws here, so k6 stops before any request. */
const base = targetUrl(__ENV);

/** Always the same link with the Turnstile test token, so staging processes at most one link (PRD 12). */
const body = JSON.stringify({ url: 'https://example.com/', token: 'XXXX.DUMMY.TOKEN.XXXX' });

// The pass rule rests on the counters below; the expected 429s stay out of http_req_failed.
http.setResponseCallback(http.expectedStatuses(200, 201, 429));

const accepted = new Counter('accepted');
const limited = new Counter('limited');
const other = new Counter('other');
const serverErrors = new Counter('server_errors');
const firstLimitedAt = new Trend('first_limited_at');

export const options = {
	scenarios: {
		save: { executor: 'shared-iterations', vus: 1, iterations: 40, maxDuration: '1m' },
	},
	thresholds: {
		limited: ['count>0'],
		server_errors: ['count==0'],
	},
};

/** Saves sent so far by this (single) virtual user, so it follows the send order. */
let sent = 0;
/** Whether the first 429 has been recorded. */
let seenLimit = false;

/** One save: counts the answer, and records the position of the first 429 once. */
export default function () {
	const res = http.post(`${base}/api/links`, body, { headers: { 'Content-Type': 'application/json' } });
	sent += 1;
	if (res.status === 403) {
		exec.test.abort('save answered 403: the preview is not on the Turnstile test secret.');
	}
	check(res, { 'status is 200, 201 or 429': (r) => r.status === 200 || r.status === 201 || r.status === 429 });
	const isAccepted = res.status === 200 || res.status === 201;
	const isLimited = res.status === 429;
	const isServer = isServerError(res.status);
	accepted.add(isAccepted ? 1 : 0);
	limited.add(isLimited ? 1 : 0);
	serverErrors.add(isServer ? 1 : 0);
	other.add(!isAccepted && !isLimited && !isServer ? 1 : 0);
	if (isLimited && !seenLimit) {
		seenLimit = true;
		firstLimitedAt.add(sent);
	}
}

/** Prints k6's summary and writes the report row to /tmp for docs/load-report.md. */
export function handleSummary(data) {
	return {
		stdout: textSummary(data, { indent: ' ', enableColors: true }),
		'/tmp/stash-load-save.md': saveReport(data),
	};
}

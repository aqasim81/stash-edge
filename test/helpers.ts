import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, vi, type MockInstance } from 'vitest';
import worker from '../src/index';
import type { LinkMessage } from '../src/process-link';

/** The Turnstile endpoint, the only outside URL a test may fetch. */
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** The worker's handlers, typed as the runtime calls them (request or batch, env, ctx). */
export const handler: Required<Pick<ExportedHandler<Env, LinkMessage>, 'fetch' | 'queue'>> = worker;

/** A request type that matches what the runtime passes to `fetch`. */
export const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

/** A row of the `links` table. */
export type Link = {
	id: string;
	url: string;
	status: 'queued' | 'processing' | 'done' | 'failed';
	title: string | null;
	summary: string | null;
	screenshot_key: string | null;
	error: string | null;
	created_at: string;
};

export type SendMock = MockInstance<(message: LinkMessage) => Promise<void>>;
export type LimitMock = MockInstance<(options: RateLimitOptions) => Promise<RateLimitOutcome>>;

/** A test env with a fake queue producer and a fake rate limiter, plus the mocks to inspect them. */
export type TestEnv = { env: Env; send: SendMock; limit: LimitMock };

/** Builds a test env: the real D1 and Workflow, a fake queue, and a limiter that allows (or refuses) every call. */
export function makeTestEnv(allow = true): TestEnv {
	const send = vi.fn<(message: LinkMessage) => Promise<void>>(() => Promise.resolve());
	const limit = vi.fn<(options: RateLimitOptions) => Promise<RateLimitOutcome>>(() => Promise.resolve({ success: allow }));
	const testEnv: Env = {
		...env,
		LINKS_QUEUE: { send } as unknown as Queue,
		SAVE_LIMITER: { limit },
	};
	return { env: testEnv, send, limit };
}

/** Builds a test env whose rate limiter refuses every call. */
export function makeRefusingTestEnv(): TestEnv {
	return makeTestEnv(false);
}

/** Returns the URL of a fetch input. */
function inputUrl(input: RequestInfo | URL): string {
	if (typeof input === 'string') return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/**
 * How the fake siteverify answers: `pass` / `fail` are JSON `{ success }`; `network_error` rejects the fetch;
 * `not_json` is a 200 `text/html` page "oops"; `server_error` is a 500 with JSON `{}`; `timeout` rejects the fetch
 * the way `AbortSignal.timeout()` does (a `TimeoutError` DOMException).
 */
export type SiteverifyMode = 'pass' | 'fail' | 'network_error' | 'not_json' | 'server_error' | 'timeout';

/** A fake page for the fetch spy: status (default 200), headers and body (default empty). */
export type FakePage = { status?: number; headers?: HeadersInit; body?: BodyInit | null };

/** Builds the siteverify reply for a mode. */
function siteverifyReply(mode: SiteverifyMode): Promise<Response> {
	switch (mode) {
		case 'pass':
			return Promise.resolve(Response.json({ success: true }));
		case 'fail':
			return Promise.resolve(Response.json({ success: false }));
		case 'network_error':
			return Promise.reject(new TypeError('Network connection lost.'));
		case 'not_json':
			return Promise.resolve(new Response('oops', { status: 200, headers: { 'content-type': 'text/html' } }));
		case 'server_error':
			return Promise.resolve(Response.json({}, { status: 500 }));
		case 'timeout':
			return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
	}
}

/** Returns the URL in a normal form (`http://a.b` and `http://a.b/` match), or the input if it does not parse. */
function normalUrl(url: string): string {
	try {
		return new URL(url).href;
	} catch {
		return url;
	}
}

/**
 * Replaces global fetch: siteverify answers as `mode`, each URL in `pages` answers with its fake page,
 * and any other URL throws, so no test reaches the network.
 */
export function mockFetch(mode: SiteverifyMode = 'pass', pages: Record<string, FakePage> = {}): MockInstance<typeof fetch> {
	const byUrl = new Map(Object.entries(pages).map(([url, page]) => [normalUrl(url), page]));
	return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
		const url = inputUrl(input);
		if (url === SITEVERIFY_URL) return siteverifyReply(mode);
		const page = byUrl.get(normalUrl(url));
		if (page) return Promise.resolve(new Response(page.body ?? null, { status: page.status ?? 200, headers: page.headers }));
		return Promise.reject(new Error(`Unexpected outside call in a test: ${url}`));
	});
}

/** Replaces global fetch: siteverify answers `{ success }`; any other URL throws, so no test reaches the network. */
export function mockSiteverify(success = true): MockInstance<typeof fetch> {
	return mockFetch(success ? 'pass' : 'fail');
}

/** The console methods a test watches; each is silenced so test output stays clean. */
export type ConsoleSpies = Record<'log' | 'info' | 'warn' | 'error' | 'debug', MockInstance<(...args: unknown[]) => void>>;

/** Spies on every console method (silenced), so a test can read what the code logged. */
export function spyOnConsole(): ConsoleSpies {
	const silence = (): void => undefined;
	return {
		log: vi.spyOn(console, 'log').mockImplementation(silence),
		info: vi.spyOn(console, 'info').mockImplementation(silence),
		warn: vi.spyOn(console, 'warn').mockImplementation(silence),
		error: vi.spyOn(console, 'error').mockImplementation(silence),
		debug: vi.spyOn(console, 'debug').mockImplementation(silence),
	};
}

/** Every console call as one text line (its arguments, objects as JSON), for "no secret in the logs" checks. */
export function consoleText(spies: ConsoleSpies): string[] {
	return Object.values(spies).flatMap((spy) =>
		spy.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')),
	);
}

/** A structured log line as written by `log()`. */
export type LogLine = { level: string; event: string; [field: string]: unknown };

/** True for a parsed value with string `level` and `event`. */
function isLogLine(value: unknown): value is LogLine {
	if (!value || typeof value !== 'object') return false;
	const { level, event } = value as Record<string, unknown>;
	return typeof level === 'string' && typeof event === 'string';
}

/** The structured log lines (first argument parses as JSON with `level` and `event`) written to one console method. */
export function loggedLines(spy: MockInstance<(...args: unknown[]) => void>): LogLine[] {
	return spy.mock.calls.flatMap(([first]) => {
		if (typeof first !== 'string') return [];
		try {
			const parsed: unknown = JSON.parse(first);
			if (isLogLine(parsed)) return [parsed];
		} catch {
			// Not a structured line.
		}
		return [];
	});
}

/** All structured log lines written to any console method. */
export function allLoggedLines(spies: ConsoleSpies): LogLine[] {
	return Object.values(spies).flatMap((spy) => loggedLines(spy));
}

/** The event names of all structured log lines. */
export function loggedEvents(spies: ConsoleSpies): string[] {
	return allLoggedLines(spies).map((line) => line.event);
}

/** The URLs the fetch spy was called with. */
export function fetchedUrls(spy: MockInstance<typeof fetch>): string[] {
	return spy.mock.calls.map(([input]) => inputUrl(input));
}

/** The `redirect` option of each fetch call (from the init, or from a Request input). */
export function fetchedRedirectModes(spy: MockInstance<typeof fetch>): (string | undefined)[] {
	return spy.mock.calls.map(([input, init]) => init?.redirect ?? (input instanceof Request ? input.redirect : undefined));
}

/** Asserts that the only outside calls were to siteverify, `times` times. */
export function expectOnlySiteverify(spy: MockInstance<typeof fetch>, times: number): void {
	expect(fetchedUrls(spy)).toEqual(Array<string>(times).fill(SITEVERIFY_URL));
}

/** Calls the worker's fetch handler directly and waits for its background work. */
export async function callFetch(request: Request<unknown, IncomingRequestCfProperties>, testEnv: Env): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await handler.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** Sends `POST /api/links` with a JSON body (or a raw string) from the given IP. */
export function postLink(testEnv: Env, body: unknown, ip = '198.51.100.1'): Promise<Response> {
	const request = new IncomingRequest('https://stash.test/api/links', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return callFetch(request, testEnv);
}

/** Counts the rows in `links`. */
export async function countLinks(): Promise<number> {
	const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM links').first<{ n: number }>();
	return row?.n ?? 0;
}

/** Reads one link row by id. */
export function getLink(id: string): Promise<Link | null> {
	return env.DB.prepare('SELECT * FROM links WHERE id = ?').bind(id).first<Link>();
}

/** Inserts a `queued` link row. */
export async function insertLink(id: string, url: string, createdAt = new Date().toISOString()): Promise<void> {
	await env.DB.prepare("INSERT INTO links (id, url, status, created_at) VALUES (?, ?, 'queued', ?)").bind(id, url, createdAt).run();
}

/** Sets the status of a link row (for tests that need a row in another state than `queued`). */
export async function setLinkStatus(id: string, status: Link['status']): Promise<void> {
	await env.DB.prepare('UPDATE links SET status = ? WHERE id = ?').bind(status, id).run();
}

/**
 * A D1 binding around the real local D1 whose `prepare` throws for every `UPDATE` statement; all other statements
 * (and `batch`, `exec`, ...) go to the real database. Simulates a D1 error while a row is marked `failed`.
 */
export function updateFailingDb(): D1Database {
	const real = env.DB;
	return {
		prepare: (sql: string) => {
			if (/^\s*UPDATE/i.test(sql)) throw new Error('D1_ERROR: update refused by test');
			return real.prepare(sql);
		},
		batch: real.batch.bind(real),
		exec: real.exec.bind(real),
		withSession: real.withSession.bind(real),
	} as unknown as D1Database;
}

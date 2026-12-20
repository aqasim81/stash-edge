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

/** Replaces global fetch: siteverify answers `{ success }`; any other URL throws, so no test reaches the network. */
export function mockSiteverify(success = true): MockInstance<typeof fetch> {
	return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
		const url = inputUrl(input);
		if (url === SITEVERIFY_URL) return Promise.resolve(Response.json({ success }));
		return Promise.reject(new Error(`Unexpected outside call in a test: ${url}`));
	});
}

/** The URLs the fetch spy was called with. */
export function fetchedUrls(spy: MockInstance<typeof fetch>): string[] {
	return spy.mock.calls.map(([input]) => inputUrl(input));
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

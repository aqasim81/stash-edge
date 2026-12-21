import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, vi, type Mock, type MockInstance } from 'vitest';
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

/**
 * A test env with a fake queue producer, a fake save limiter (`limit`), a fake Vectorize index (`index`, #35) and
 * always-allow `SEARCH_LIMITER` and `REINDEX_LIMITER` fakes (#35), plus the mocks to inspect them.
 */
export type TestEnv = {
	env: Env;
	send: SendMock;
	limit: LimitMock;
	index: FakeIndex;
	searchLimiter: FakeLimiter;
	reindexLimiter: FakeLimiter;
};

/**
 * Builds a test env: the real D1 and Workflow, a fake queue, a save limiter that allows (or refuses) every call, a
 * fake `SEARCH_INDEX` (the real one is remote only) and search and reindex limiters that allow every call (the pool's
 * simulated limiters would refuse after a few calls and break unrelated cases).
 */
export function makeTestEnv(allow = true): TestEnv {
	const send = vi.fn<(message: LinkMessage) => Promise<void>>(() => Promise.resolve());
	const limit = vi.fn<(options: RateLimitOptions) => Promise<RateLimitOutcome>>(() => Promise.resolve({ success: allow }));
	const index = fakeIndex();
	const searchLimiter = fakeLimiter(true);
	const reindexLimiter = fakeLimiter(true);
	// Cast: SEARCH_LIMITER and REINDEX_LIMITER are added to `Env` by `wrangler types` once the bindings exist (#35).
	const testEnv = {
		...env,
		LINKS_QUEUE: { send } as unknown as Queue,
		SAVE_LIMITER: { limit },
		SEARCH_INDEX: index.index,
		SEARCH_LIMITER: searchLimiter.limiter,
		REINDEX_LIMITER: reindexLimiter.limiter,
	} as unknown as Env;
	return { env: testEnv, send, limit, index, searchLimiter, reindexLimiter };
}

/** A fake rate limiter binding and its `limit` mock. */
export type FakeLimiter = { limiter: RateLimit; limit: Mock<(options: RateLimitOptions) => Promise<RateLimitOutcome>> };

/** A fake rate limiter: `limit` answers `{ success: allow }`, or rejects for `'throw'`. */
export function fakeLimiter(allow: boolean | 'throw' = true): FakeLimiter {
	const limit: FakeLimiter['limit'] = vi.fn(() =>
		allow === 'throw' ? Promise.reject(new Error('rate limiter unavailable in test')) : Promise.resolve({ success: allow }),
	);
	return { limiter: { limit }, limit };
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

/** A fresh UUID, so tests that share one R2 bucket (storage is isolated per file, not per test) never collide. */
export function uniqueId(): string {
	return crypto.randomUUID();
}

/** An object read back from R2: its bytes, its text and its stored content type. */
export type StoredObject = { bytes: Uint8Array; text: string; contentType: string | undefined };

/** Reads an R2 object (the body is always consumed), or null if there is none. */
export async function readStored(bucket: R2Bucket, key: string): Promise<StoredObject | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const bytes = new Uint8Array(await object.arrayBuffer());
	return { bytes, text: new TextDecoder().decode(bytes), contentType: object.httpMetadata?.contentType };
}

/** Lists every key in an R2 bucket that starts with `prefix`. */
export async function listKeys(bucket: R2Bucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return keys;
}

/** Deletes an R2 object (no error if it does not exist). */
export async function deleteObject(bucket: R2Bucket, key: string): Promise<void> {
	await bucket.delete(key);
}

/** The Browser Run quick actions the app uses. */
export type QuickActionName = 'screenshot' | 'markdown';

/**
 * One scripted answer of the fake Browser Run:
 * - `{ image }`: a 200 with the bytes (content type `image/jpeg` unless `contentType` is given);
 * - `{ markdown, meta? }`: a 200 JSON `{ success: true, result: markdown, meta }`;
 * - `{ json, status? }`: any JSON body (default status 200);
 * - `{ text, status?, contentType? }`: a body that is not JSON (default status 200, `text/html`);
 * - `{ status, errors? }`: an error JSON `{ success: false, errors }` with that status;
 * - `{ throws }`: `quickAction` rejects with this error.
 */
export type BrowserAnswer =
	| { image: Uint8Array; contentType?: string }
	| { markdown: string; meta?: Record<string, unknown> }
	| { json: unknown; status?: number }
	| { text: string; status?: number; contentType?: string }
	| { status: number; errors?: { code: number; message: string }[] }
	| { throws: Error };

/** The fake `quickAction`: a mock that records each call's action and options. */
export type QuickActionMock = Mock<(action: string, options: Record<string, unknown>) => Promise<Response>>;

/** The header Browser Run uses to report the browser time used. */
const BROWSER_MS_HEADER = { 'x-browser-ms-used': '1234' };

/** Builds a fresh Response for one scripted answer. */
function browserResponse(answer: Exclude<BrowserAnswer, { throws: Error }>): Response {
	if ('image' in answer) {
		return new Response(answer.image, {
			status: 200,
			headers: { 'content-type': answer.contentType ?? 'image/jpeg', ...BROWSER_MS_HEADER },
		});
	}
	if ('markdown' in answer) {
		const body: Record<string, unknown> = { success: true, result: answer.markdown };
		if (answer.meta) body.meta = answer.meta;
		return Response.json(body, { status: 200, headers: BROWSER_MS_HEADER });
	}
	if ('json' in answer) return Response.json(answer.json, { status: answer.status ?? 200, headers: BROWSER_MS_HEADER });
	if ('text' in answer) {
		return new Response(answer.text, {
			status: answer.status ?? 200,
			headers: { 'content-type': answer.contentType ?? 'text/html', ...BROWSER_MS_HEADER },
		});
	}
	const errors = answer.errors ?? [{ code: 2000, message: `failed with ${answer.status}` }];
	return Response.json({ success: false, errors }, { status: answer.status, headers: BROWSER_MS_HEADER });
}

/**
 * A fake Browser Run binding. Each action answers from its script: one answer for every call, or a list answered in
 * order (the last one repeats). An action without a script rejects, so a test never reaches a real browser.
 */
export function fakeBrowser(script: Partial<Record<QuickActionName, BrowserAnswer | BrowserAnswer[]>>): {
	browser: BrowserRun;
	quickAction: QuickActionMock;
} {
	const calls: Record<string, number> = {};
	const quickAction: QuickActionMock = vi.fn((action: string) => {
		const entry = script[action as QuickActionName];
		if (!entry) return Promise.reject(new Error(`Unexpected quick action in a test: ${action}`));
		const list = Array.isArray(entry) ? entry : [entry];
		const n = calls[action] ?? 0;
		calls[action] = n + 1;
		const answer = list[Math.min(n, list.length - 1)];
		if ('throws' in answer) return Promise.reject(answer.throws);
		return Promise.resolve(browserResponse(answer));
	});
	return { browser: { quickAction } as unknown as BrowserRun, quickAction };
}

/** The fake `toMarkdown` (single-document form). */
export type ToMarkdownMock = Mock<(doc: MarkdownDocument) => Promise<ConversionResponse>>;

/** One scripted answer of the fake `ai.run`: `{ answer }` resolves with that model output; `{ throws }` rejects. */
export type AiRunAnswer = { answer: unknown } | { throws: Error };

/** The fake `ai.run`: records each call's model, inputs and options (the gateway options live in the third argument). */
export type RunMock = Mock<(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>>;

/**
 * What the fake Workers AI answers: `{ markdown }` / `{ error }` script `toMarkdown` (the page fallback of #4);
 * `{ run }` scripts `ai.run`: one answer for every call, or a list answered in order (the last one repeats).
 * The method without a script rejects, so a test never reaches the real Workers AI.
 */
export type FakeAiScript = { markdown: string } | { error: string } | { run: AiRunAnswer | AiRunAnswer[] };

/** A fake Workers AI binding: `toMarkdown` and `run` answer from the script (see `FakeAiScript`). */
export function fakeAi(script: FakeAiScript): { ai: Ai; toMarkdown: ToMarkdownMock; run: RunMock } {
	const toMarkdown: ToMarkdownMock = vi.fn((doc: MarkdownDocument) => {
		if ('run' in script) return Promise.reject(new Error('Unexpected toMarkdown call in a test'));
		const base = { id: 'conv-1', name: doc.name, mimeType: doc.blob.type };
		if ('error' in script) return Promise.resolve({ ...base, format: 'error' as const, error: script.error });
		return Promise.resolve({ ...base, format: 'markdown' as const, tokens: 10, data: script.markdown });
	});
	let calls = 0;
	const run: RunMock = vi.fn(() => {
		if (!('run' in script)) return Promise.reject(new Error('Unexpected Workers AI run in a test'));
		const list = Array.isArray(script.run) ? script.run : [script.run];
		const answer = list[Math.min(calls, list.length - 1)];
		calls++;
		if ('throws' in answer) return Promise.reject(answer.throws);
		return Promise.resolve(answer.answer);
	});
	return { ai: { toMarkdown, run } as unknown as Ai, toMarkdown, run };
}

/** The part of a Workflow instance modifier these helpers use. */
type StepMocker = {
	mockStepResult(step: { name: string }, result: unknown): Promise<void>;
	disableSleeps(steps?: { name: string; index?: number }[]): Promise<void>;
};

/** The ProcessLink sleeps (Browser Run pacing), disabled by name only, never all sleeps. */
export const PACING_SLEEPS = [{ name: 'pace browser run' }, { name: 'wait for browser slot' }];

/** The length of an embedding of `@cf/baai/bge-base-en-v1.5` (#6). */
export const VECTOR_LENGTH = 768;

/** A fake embedding: `VECTOR_LENGTH` numbers, all `value`. */
export function fakeVector(value = 0.01, length = VECTOR_LENGTH): number[] {
	return Array<number>(length).fill(value);
}

/** The Workflow steps that notify the owner's StashAgent of a status change (#8). */
export const NOTIFY_STEPS = ['notify processing', 'notify done', 'notify failed'] as const;

/** What `mockOutsideStepsOk` mocks besides the outside services: `notify: false` lets the notify steps reach the real agent (#8). */
export type OutsideStepsOptions = { notify?: boolean };

/**
 * Mocks the ProcessLink steps that call outside services (DNS over HTTPS, Browser Run, the site, Workers AI,
 * Vectorize) with successes, so a test that starts real Workflow instances never reaches DoH, the local Chrome,
 * Workers AI or Vectorize. The fallback steps are mocked too, in case they run. The summary steps (#5) return
 * `{ summary: 'A summary.' }`; `embed` (#6) returns `{ vector }` and `index` returns `{ indexed: <linkId> }` (both
 * objects, so the mock is always used); `remove vector` (#35) returns `{ removed: <linkId> }`; `embed (title only)`
 * (#8) returns `{ vector }`; the notify steps (#8) return `{ notified: true }` unless `options.notify` is false. The two
 * pacing sleeps are disabled by name.
 */
export async function mockOutsideStepsOk(
	m: StepMocker,
	title: string,
	key = 'screenshots/test.jpg',
	linkId = 'test-link',
	options: OutsideStepsOptions = {},
): Promise<void> {
	const finalUrl = 'https://example.com/';
	await m.disableSleeps(PACING_SLEEPS);
	// The DNS steps return the host they checked; Miniflare uses a mocked result only when it is truthy.
	await m.mockStepResult({ name: 'check address' }, 'example.com');
	await m.mockStepResult({ name: 'check final address' }, 'example.com');
	await m.mockStepResult({ name: 'screenshot' }, key);
	await m.mockStepResult({ name: 'read page' }, { title, text: 'page text', finalUrl });
	await m.mockStepResult({ name: 'fetch page (fallback)' }, { key: 'pages/test.html', finalUrl });
	await m.mockStepResult({ name: 'convert page (fallback)' }, { title, text: 'page text' });
	// The summary steps return an object, never a bare null, so the mock is always used (#5).
	await m.mockStepResult({ name: 'summarise' }, { summary: 'A summary.' });
	await m.mockStepResult({ name: 'summarise (fallback)' }, { summary: 'A summary.' });
	// The search index steps (#6): Workers AI embedding and Vectorize upsert.
	await m.mockStepResult({ name: 'embed' }, { vector: fakeVector() });
	await m.mockStepResult({ name: 'index' }, { indexed: linkId });
	// The vector removal on the failure path (#35).
	await m.mockStepResult({ name: 'remove vector' }, { removed: linkId });
	// The title-only embedding after a Guardrails block (#8).
	await m.mockStepResult({ name: 'embed (title only)' }, { vector: fakeVector() });
	// The live updates (#8): the owner's StashAgent is a real local Durable Object; mocked unless a case needs a broadcast.
	if (options.notify !== false) {
		for (const name of NOTIFY_STEPS) await m.mockStepResult({ name }, { notified: true });
	}
}

/** A frame received on the live socket: parsed JSON, or the raw data when it is not JSON. */
export type Frame = Record<string, unknown>;

/** A WebSocket opened through `GET /api/live`, with every frame it received (#8). */
export type LiveSocket = {
	ws: WebSocket;
	/** Every frame received so far, in order. */
	frames: Frame[];
	/** Resolves with the first frame (already received or still to come) that matches; rejects after `ms`. */
	next(match: (frame: Frame) => boolean, ms?: number): Promise<Frame>;
	/** Waits `ms` and returns the frames that match (to check that nothing was sent). */
	settle(match: (frame: Frame) => boolean, ms?: number): Promise<Frame[]>;
	close(): void;
};

/** Parses one WebSocket message: JSON objects as they are, anything else as `{ raw }`. */
function parseFrame(data: unknown): Frame {
	if (typeof data !== 'string') return { raw: data };
	try {
		const parsed: unknown = JSON.parse(data);
		return parsed && typeof parsed === 'object' ? (parsed as Frame) : { raw: parsed };
	} catch {
		return { raw: data };
	}
}

/** Wraps an accepted WebSocket so a test can wait for frames, ignoring the frames the SDK sends on connect. */
export function liveSocket(ws: WebSocket): LiveSocket {
	const frames: Frame[] = [];
	const waiters = new Set<() => void>();
	ws.addEventListener('message', (event) => {
		frames.push(parseFrame(event.data));
		for (const wake of [...waiters]) wake();
	});
	const next = (match: (frame: Frame) => boolean, ms = 5000): Promise<Frame> =>
		new Promise<Frame>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const check = (): void => {
				const found = frames.find(match);
				if (!found) return;
				waiters.delete(check);
				clearTimeout(timer);
				resolve(found);
			};
			timer = setTimeout(() => {
				waiters.delete(check);
				reject(new Error(`no matching frame within ${ms} ms; received: ${JSON.stringify(frames).slice(0, 2000)}`));
			}, ms);
			waiters.add(check);
			check();
		});
	const settle = async (match: (frame: Frame) => boolean, ms = 300): Promise<Frame[]> => {
		await new Promise((resolve) => setTimeout(resolve, ms));
		return frames.filter(match);
	};
	const close = (): void => {
		try {
			ws.close(1000, 'test done');
		} catch {
			// Already closed.
		}
	};
	return { ws, frames, next, settle, close };
}

/** Sends `GET /api/live` through the worker (with `Upgrade: websocket` unless `headers` says otherwise). */
export function liveRequest(testEnv: Env, headers: Record<string, string> = { Upgrade: 'websocket' }, method = 'GET'): Promise<Response> {
	const request = new IncomingRequest('https://stash.test/api/live', { method, headers });
	return Promise.resolve(handler.fetch(request, testEnv, createExecutionContext()));
}

/**
 * Opens the owner's live socket through `GET /api/live` (the worker picks the agent), accepts it and returns it.
 * Throws when the worker does not answer 101 with a WebSocket.
 */
export async function openLive(testEnv: Env = env, extraHeaders: Record<string, string> = {}): Promise<LiveSocket> {
	const res = await liveRequest(testEnv, { Upgrade: 'websocket', ...extraHeaders });
	const ws = res.webSocket;
	if (res.status !== 101 || !ws) throw new Error(`GET /api/live answered ${res.status} without a WebSocket`);
	ws.accept();
	return liveSocket(ws);
}

/** Matches the status frame `{ type: 'link_status', linkId, status }` the agent broadcasts (#8). */
export function isLinkStatus(linkId: string, status?: string): (frame: Frame) => boolean {
	return (frame) => frame.type === 'link_status' && frame.linkId === linkId && (status === undefined || frame.status === status);
}

/** A fake Workers KV namespace backed by a Map, with mocks to inspect `get` and `put`. */
export type FakeKv = {
	kv: KVNamespace;
	store: Map<string, string>;
	get: Mock<(key: string, type?: unknown) => Promise<unknown>>;
	put: Mock<(key: string, value: unknown, options?: Record<string, unknown>) => Promise<void>>;
};

/**
 * A fake KV namespace: `put` stores the value (as a string) in `store`, `get(key, 'json')` parses it, `get(key)`
 * gives the string; a missing key gives `null`, as in KV.
 */
export function fakeKv(): FakeKv {
	const store = new Map<string, string>();
	const get: FakeKv['get'] = vi.fn((key: string, type?: unknown) => {
		const value = store.get(key);
		if (value === undefined) return Promise.resolve(null);
		const wantsJson = type === 'json' || (typeof type === 'object' && type !== null && (type as { type?: unknown }).type === 'json');
		return Promise.resolve(wantsJson ? (JSON.parse(value) as unknown) : value);
	});
	const put: FakeKv['put'] = vi.fn((key: string, value: unknown) => {
		store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
		return Promise.resolve();
	});
	return { kv: { get, put } as unknown as KVNamespace, store, get, put };
}

/** One match of the fake Vectorize `query`. */
export type FakeMatch = { id: string; score: number };

/** The fake Vectorize methods that can be given an error. */
export type FakeIndexMethod = 'query' | 'upsert' | 'getByIds' | 'deleteByIds';

/**
 * The fake Vectorize index: `query`, `upsert`, `getByIds` and `deleteByIds` mocks (and `insert`, which the app must
 * never call), and `stored`, the ids that have a vector.
 */
export type FakeIndex = {
	index: Vectorize;
	stored: Set<string>;
	query: Mock<(vector: number[], options?: Record<string, unknown>) => Promise<unknown>>;
	upsert: Mock<(vectors: { id: string; values: number[] }[]) => Promise<unknown>>;
	insert: Mock<(vectors: unknown[]) => Promise<unknown>>;
	getByIds: Mock<(ids: string[]) => Promise<{ id: string; values: number[] }[]>>;
	deleteByIds: Mock<(ids: string[]) => Promise<unknown>>;
};

/** What a fake index starts with: the `query` matches, the ids already stored, and an error per method. */
export type FakeIndexSetup = { matches?: FakeMatch[]; stored?: Iterable<string>; errors?: Partial<Record<FakeIndexMethod, Error>> };

/**
 * A fake Vectorize index that keeps a `Set` of stored ids: `upsert` adds the ids, `deleteByIds` removes them (both
 * answer `{ mutationId }`), `getByIds` returns `{ id, values }` for the stored ids only, `query` answers
 * `{ count, matches }` with at most `topK` of the matches. A method given an error in `errors` rejects with it on
 * every call.
 */
export function fakeIndex(setup: FakeIndexSetup = {}): FakeIndex {
	const matches = setup.matches ?? [];
	const errors = setup.errors ?? {};
	const stored = new Set(setup.stored ?? []);
	const fail = (method: FakeIndexMethod): Promise<never> | null => {
		const error = errors[method];
		return error ? Promise.reject(error) : null;
	};
	// Like Vectorize, `query` answers at most `topK` matches (in the order given, which tests write best first).
	const query: FakeIndex['query'] = vi.fn((_vector: number[], options?: Record<string, unknown>) => {
		const failed = fail('query');
		if (failed) return failed;
		const topK = typeof options?.topK === 'number' ? options.topK : matches.length;
		const answer = matches.slice(0, topK).map((m) => ({ ...m }));
		return Promise.resolve({ count: answer.length, matches: answer });
	});
	const upsert: FakeIndex['upsert'] = vi.fn((vectors: { id: string; values: number[] }[]) => {
		const failed = fail('upsert');
		if (failed) return failed;
		for (const v of vectors) stored.add(v.id);
		return Promise.resolve({ mutationId: 'mutation-1' });
	});
	const getByIds: FakeIndex['getByIds'] = vi.fn(
		(ids: string[]) => fail('getByIds') ?? Promise.resolve(ids.filter((id) => stored.has(id)).map((id) => ({ id, values: fakeVector() }))),
	);
	const deleteByIds: FakeIndex['deleteByIds'] = vi.fn((ids: string[]) => {
		const failed = fail('deleteByIds');
		if (failed) return failed;
		for (const id of ids) stored.delete(id);
		return Promise.resolve({ mutationId: 'mutation-delete-1' });
	});
	const insert: FakeIndex['insert'] = vi.fn(() => Promise.reject(new Error('insert must not be used: upsert keeps one vector per link')));
	const index = { query, upsert, insert, getByIds, deleteByIds } as unknown as Vectorize;
	return { index, stored, query, upsert, insert, getByIds, deleteByIds };
}

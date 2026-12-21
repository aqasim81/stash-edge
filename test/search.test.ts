import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import * as searchModule from '../src/search';
import { CACHE_TTL_SECONDS, cacheKey, MAX_QUERY_CHARS, normaliseQuery, TOP_K, type SearchResult } from '../src/search';
import {
	allLoggedLines,
	callFetch,
	consoleText,
	fakeAi,
	fakeIndex,
	fakeKv,
	fakeLimiter,
	fakeVector,
	handler,
	IncomingRequest,
	mockFetch,
	spyOnConsole,
	uniqueId,
	type FakeIndex,
	type FakeKv,
	type FakeLimiter,
	type FakeMatch,
	type RunMock,
} from './helpers';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/**
 * The exports the plan for #35 adds to `src/search.ts`, typed here so this file compiles before they exist:
 * `QUERY_TOP_K` (Vectorize is asked for 20), `SEARCH_TIMEOUT_MS` (10 s) and `searchLinks` with a timeout.
 */
type PlannedSearch = {
	QUERY_TOP_K: number;
	SEARCH_TIMEOUT_MS: number;
	searchLinks: (env: Env, query: string, timeoutMs?: number) => Promise<SearchResult[]>;
};

/** `src/search.ts` with the exports of #35. */
const planned = searchModule as unknown as typeof searchModule & PlannedSearch;

/** One search result as `GET /api/search` returns it. */
type Result = {
	id: string;
	url: string;
	title: string | null;
	summary: string | null;
	status: string;
	screenshot_key: string | null;
	created_at: string;
	score: number;
};

/** The body of a 200 search answer. */
type SearchBody = { query: string; results: Result[] };

/** A test env for search: fake AI, Vectorize and KV, the real local D1 (unless `db` is given), gateway `stash`. */
type SearchEnv = { env: Env; run: RunMock; index: FakeIndex; cache: FakeKv; limiter: FakeLimiter };

/**
 * What `searchEnv` fakes: the Vectorize matches (or a query error), the embedding answer, the D1 binding, the KV
 * namespace and the search limiter.
 */
type SearchSetup = { matches?: FakeMatch[]; queryError?: Error; aiError?: Error; db?: D1Database; cache?: FakeKv; limiter?: FakeLimiter };

/**
 * Builds a test env with fake `AI`, `SEARCH_INDEX` and `CACHE` bindings (the real ones are remote only) and a
 * `SEARCH_LIMITER` that allows every call unless the case gives its own (#35: the pool's simulated limiter would
 * refuse the 11th miss a minute and break unrelated cases).
 */
function searchEnv(setup: SearchSetup = {}): SearchEnv {
	const answer = setup.aiError ? { throws: setup.aiError } : { answer: { shape: [1, 768], data: [fakeVector(0.2)], pooling: 'cls' } };
	const { ai, run } = fakeAi({ run: answer });
	const index = fakeIndex({ matches: setup.matches, errors: setup.queryError ? { query: setup.queryError } : {} });
	const cache = setup.cache ?? fakeKv();
	const limiter = setup.limiter ?? fakeLimiter(true);
	const testEnv = {
		...env,
		AI: ai,
		AI_GATEWAY: 'stash',
		SEARCH_INDEX: index.index,
		CACHE: cache.kv,
		SEARCH_LIMITER: limiter.limiter,
		DB: setup.db ?? env.DB,
	} as unknown as Env;
	return { env: testEnv, run, index, cache, limiter };
}

/** A `GET /api/search` request; `q` undefined leaves the parameter out; `ip` sets `cf-connecting-ip`. */
function searchRequest(q?: string, method = 'GET', ip?: string) {
	const url = new URL('https://stash.test/api/search');
	if (q !== undefined) url.searchParams.set('q', q);
	const headers: Record<string, string> = ip ? { 'cf-connecting-ip': ip } : {};
	return new IncomingRequest(url.href, { method, headers });
}

/** Sends `GET /api/search?q=` through the worker (from `ip`, if given) and waits for its background work. */
function search(testEnv: Env, q?: string, ip?: string): Promise<Response> {
	return callFetch(searchRequest(q, 'GET', ip), testEnv);
}

/** Inserts a link row with the given status, title and summary. */
async function insertRow(id: string, fields: { status?: string; title?: string | null; summary?: string | null } = {}): Promise<string> {
	const url = `https://example.com/search/${id}`;
	await env.DB.prepare('INSERT INTO links (id, url, status, title, summary, screenshot_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
		.bind(
			id,
			url,
			fields.status ?? 'done',
			fields.title ?? `Title ${id}`,
			fields.summary ?? `Summary ${id}`,
			`screenshots/${id}.jpg`,
			new Date().toISOString(),
		)
		.run();
	return url;
}

/** A D1 binding around the real local D1 whose `prepare` is a spy. */
function spiedDb(): { db: D1Database; prepare: ReturnType<typeof vi.fn> } {
	const real = env.DB;
	const prepare = vi.fn((sql: string) => real.prepare(sql));
	const db = { prepare, batch: real.batch.bind(real), exec: real.exec.bind(real), withSession: real.withSession.bind(real) };
	return { db: db as unknown as D1Database, prepare };
}

/** A D1 binding whose `prepare` throws for every statement. */
function failingDb(): D1Database {
	return {
		prepare: () => {
			throw new Error('D1_ERROR: database unavailable in test');
		},
	} as unknown as D1Database;
}

/** SHA-256 of a string, as lower-case hex. */
async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The `inputs.text` of the `n`th `ai.run` call. */
function embeddedText(run: RunMock, n = 0): unknown {
	return (run.mock.calls[n][1] as { text?: unknown }).text;
}

describe('search constants and helpers (#6)', () => {
	it('MAX_QUERY_CHARS 200, TOP_K 5, CACHE_TTL_SECONDS 300 (5 minutes)', () => {
		expect(MAX_QUERY_CHARS).toBe(200);
		expect(TOP_K).toBe(5);
		expect(CACHE_TTL_SECONDS).toBe(300);
	});

	it('normaliseQuery trims, collapses whitespace and lower-cases', () => {
		expect(normaliseQuery('  Storage   PRICES\t\n')).toBe('storage prices');
	});

	it.each([
		['null', null],
		['empty', ''],
		['whitespace only', '   \t '],
		['201 characters', 'a'.repeat(201)],
	])('normaliseQuery gives null for a %s query', (_label, raw) => {
		expect(normaliseQuery(raw)).toBeNull();
	});

	it('normaliseQuery accepts 200 characters', () => {
		expect(normaliseQuery('a'.repeat(200))).toBe('a'.repeat(200));
	});

	it('cacheKey is search:v1: + SHA-256 hex of the normalised query', async () => {
		expect(await cacheKey('pricing')).toBe(`search:v1:${await sha256Hex('pricing')}`);
	});

	it('cacheKey is the same for Pricing and pricing', async () => {
		expect(await cacheKey('Pricing')).toBe(await cacheKey('pricing'));
	});

	it('cacheKey is at most 512 bytes and holds no query text', async () => {
		const key = await cacheKey('z'.repeat(200));

		expect(new TextEncoder().encode(key).length).toBeLessThanOrEqual(512);
		expect(key).toMatch(/^search:v1:[0-9a-f]{64}$/);
	});
});

describe('GET /api/search?q=: up to 5 links with score, best first', () => {
	it('returns three done links ordered by score (0.9, 0.8, 0.7) with their title, summary and score', async () => {
		const fetchSpy = mockFetch();
		spyOnConsole();
		const [a, b, c] = [uniqueId(), uniqueId(), uniqueId()];
		const urlA = await insertRow(a, { title: 'R2 pricing', summary: 'Storage prices.' });
		await insertRow(b, { title: 'Workers AI', summary: 'Models at the edge.' });
		await insertRow(c, { title: 'Vectorize', summary: 'Vector search.' });
		const t = searchEnv({
			matches: [
				{ id: a, score: 0.9 },
				{ id: b, score: 0.7 },
				{ id: c, score: 0.8 },
			],
		});

		const res = await search(t.env, 'storage prices');

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('application/json');
		const body = await res.json<SearchBody>();
		expect(body.results.map((r) => r.id)).toEqual([a, c, b]);
		expect(body.results.map((r) => r.score)).toEqual([0.9, 0.8, 0.7]);
		expect(body.results[0]).toEqual(
			expect.objectContaining({ id: a, url: urlA, title: 'R2 pricing', summary: 'Storage prices.', status: 'done', score: 0.9 }),
		);
		expect(body.results[2]).toEqual(expect.objectContaining({ title: 'Workers AI', summary: 'Models at the edge.' }));
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('echoes the normalised query and embeds the lower-case query through gateway stash with kind search', async () => {
		spyOnConsole();
		const t = searchEnv();

		const res = await search(t.env, '  Edge   CACHING ');

		expect(res.status).toBe(200);
		expect((await res.json<SearchBody>()).query).toBe('edge caching');
		expect(t.run).toHaveBeenCalledTimes(1);
		const [model, inputs, options] = t.run.mock.calls[0];
		expect(model).toBe('@cf/baai/bge-base-en-v1.5');
		expect(inputs).toEqual({ text: ['edge caching'], pooling: 'cls' });
		const gateway = (options as { gateway: { id: string; metadata?: Record<string, unknown> } }).gateway;
		expect(gateway.id).toBe('stash');
		expect(gateway.metadata?.kind).toBe('search');
	});

	it('asks Vectorize with the query vector and topK 20 (QUERY_TOP_K, #35: over-fetch, then cut to TOP_K)', async () => {
		spyOnConsole();
		const t = searchEnv();

		await search(t.env, 'anything');

		expect(t.index.query).toHaveBeenCalledTimes(1);
		const [vector, options] = t.index.query.mock.calls[0];
		expect(vector).toEqual(fakeVector(0.2));
		expect(options).toEqual(expect.objectContaining({ topK: 20 }));
	});

	it('drops a match whose row is failed or missing', async () => {
		spyOnConsole();
		const [done, failed, missing] = [uniqueId(), uniqueId(), uniqueId()];
		await insertRow(done);
		await insertRow(failed, { status: 'failed' });
		const t = searchEnv({
			matches: [
				{ id: failed, score: 0.95 },
				{ id: missing, score: 0.9 },
				{ id: done, score: 0.6 },
			],
		});

		const body = await (await search(t.env, 'dropped rows')).json<SearchBody>();

		expect(body.results.map((r) => r.id)).toEqual([done]);
	});

	it('gives results [] and runs no D1 query when Vectorize has no matches', async () => {
		spyOnConsole();
		const { db, prepare } = spiedDb();
		const t = searchEnv({ matches: [], db });

		const res = await search(t.env, 'nothing matches');

		expect(res.status).toBe(200);
		expect(await res.json<SearchBody>()).toEqual({ query: 'nothing matches', results: [] });
		expect(prepare).not.toHaveBeenCalled();
	});

	it('reads the rows with one bound D1 query (the ids are not in the SQL text)', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const { db, prepare } = spiedDb();
		const t = searchEnv({ matches: [{ id, score: 0.5 }], db });

		await search(t.env, 'bound parameters');

		expect(prepare).toHaveBeenCalledTimes(1);
		expect(String(prepare.mock.calls[0][0])).not.toContain(id);
	});

	it('logs search with cache miss and the number of results', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.5 }] });

		await search(t.env, 'log line');

		const lines = allLoggedLines(spies).filter((line) => line.event === 'search');
		expect(lines).toHaveLength(1);
		expect(lines[0].cache).toBe('miss');
		expect(lines[0].results).toBe(1);
	});

	it('answers POST /api/search with 404', async () => {
		spyOnConsole();
		const t = searchEnv();

		const res = await callFetch(searchRequest('post', 'POST'), t.env);

		expect(res.status).toBe(404);
		expect(t.run).not.toHaveBeenCalled();
	});
});

describe('GET /api/search: 400 bad_query', () => {
	it.each([
		['a missing q', undefined],
		['an empty q', ''],
		['a whitespace-only q', '    '],
		['a q of 201 characters', 'a'.repeat(201)],
	])('answers 400 { error: bad_query } for %s without calling AI, Vectorize or KV', async (_label, q) => {
		spyOnConsole();
		const t = searchEnv();

		const res = await search(t.env, q);

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'bad_query' });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.query).not.toHaveBeenCalled();
		expect(t.cache.get).not.toHaveBeenCalled();
		expect(t.cache.put).not.toHaveBeenCalled();
	});

	it('accepts a q of 200 characters', async () => {
		spyOnConsole();
		const t = searchEnv();

		expect((await search(t.env, 'a'.repeat(200))).status).toBe(200);
	});
});

describe('GET /api/search: 503 search_unavailable when a service fails', () => {
	it.each([
		['the embedding fails', () => searchEnv({ aiError: new Error('AiGatewayError: 2003: Rate limited') })],
		['Vectorize fails', () => searchEnv({ queryError: new Error('VECTOR_QUERY_ERROR: unavailable') })],
		['D1 fails', () => searchEnv({ matches: [{ id: uniqueId(), score: 0.5 }], db: failingDb() })],
	])('answers 503 { error: search_unavailable } and logs search_failed when %s', async (_label, make) => {
		const spies = spyOnConsole();
		const t = make();

		const res = await search(t.env, 'failing search');

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'search_unavailable' });
		const failed = allLoggedLines(spies).filter((line) => line.event === 'search_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].error).toEqual(expect.any(String));
		expect(t.cache.put).not.toHaveBeenCalled();
	});
});

describe('GET /api/search: a Guardrails block of the query embedding (#8)', () => {
	it('answers 503 { error: search_unavailable } and logs search_failed with the 2016 error, without the query', async () => {
		const spies = spyOnConsole();
		const query = `blocked-query-${uniqueId()}`;
		const t = searchEnv({ aiError: new Error('AiGatewayError: 2016: Prompt blocked due to security configurations') });

		const res = await search(t.env, query);

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'search_unavailable' });
		const failed = allLoggedLines(spies).filter((line) => line.event === 'search_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].error).toEqual(expect.stringContaining('2016'));
		expect(t.index.query).not.toHaveBeenCalled();
		expect(t.cache.put).not.toHaveBeenCalled();
		expect(consoleText(spies).join('\n')).not.toContain(query);
	});
});

describe('GET /api/search: the query text is user data and never logged', () => {
	it('logs no query text on a miss, a hit or a failure', async () => {
		const spies = spyOnConsole();
		const secret = `zebra-${uniqueId()}`;
		const ok = searchEnv();

		await search(ok.env, secret);
		await search(ok.env, secret);
		await search(searchEnv({ aiError: new Error('AiGatewayError: 2003: Rate limited') }).env, secret);

		const text = consoleText(spies).join('\n');
		expect(text).not.toContain(secret);
		expect(text).not.toContain(secret.toLowerCase());
	});
});

describe('GET /api/search: the same query within 5 minutes is answered from KV', () => {
	it('a first call is a miss and puts { query, results } under search:v1:<sha-256> with expirationTtl 300', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id, { title: 'Cached page' });
		const t = searchEnv({ matches: [{ id, score: 0.77 }] });

		const res = await search(t.env, 'Pricing');

		expect(res.status).toBe(200);
		expect(res.headers.get('x-stash-cache')).toBe('miss');
		const body = await res.json<SearchBody>();
		expect(t.cache.put).toHaveBeenCalledTimes(1);
		const [key, value, options] = t.cache.put.mock.calls[0];
		expect(key).toBe(`search:v1:${await sha256Hex('pricing')}`);
		expect(typeof value).toBe('string');
		expect(JSON.parse(value as string)).toEqual(body);
		expect(body.query).toBe('pricing');
		expect(options).toEqual(expect.objectContaining({ expirationTtl: 300 }));
	});

	it('a second call with the same query (other case, extra spaces) is a hit with the same body and calls neither ai.run nor query', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.66 }] });

		const first = await search(t.env, 'storage prices');
		const firstBody = await first.json<SearchBody>();
		const second = await search(t.env, '  Storage   PRICES ');

		expect(first.headers.get('x-stash-cache')).toBe('miss');
		expect(second.status).toBe(200);
		expect(second.headers.get('x-stash-cache')).toBe('hit');
		const secondBody = await second.json<SearchBody>();
		expect(secondBody).toEqual(firstBody);
		expect(secondBody.query).toBe('storage prices');
		expect(t.run).toHaveBeenCalledTimes(1);
		expect(embeddedText(t.run)).toEqual(['storage prices']);
		expect(t.index.query).toHaveBeenCalledTimes(1);
		expect(t.cache.put).toHaveBeenCalledTimes(1);
		const caches = allLoggedLines(spies)
			.filter((line) => line.event === 'search')
			.map((line) => line.cache);
		expect(caches).toEqual(['miss', 'hit']);
	});

	it('answers a cached entry from KV without calling AI, Vectorize or D1', async () => {
		spyOnConsole();
		const cache = fakeKv();
		const cached: SearchBody = { query: 'from kv', results: [] };
		cache.store.set(`search:v1:${await sha256Hex('from kv')}`, JSON.stringify(cached));
		const { db, prepare } = spiedDb();
		const t = searchEnv({ cache, db, matches: [{ id: uniqueId(), score: 0.9 }] });

		const res = await search(t.env, 'From KV');

		expect(res.status).toBe(200);
		expect(res.headers.get('x-stash-cache')).toBe('hit');
		expect(await res.json()).toEqual(cached);
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.query).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	});

	it('writes the cache inside ctx.waitUntil(): the response resolves while the put never settles', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.5 }] });
		t.cache.put.mockImplementation(() => new Promise<void>(() => undefined));
		const waited: Promise<unknown>[] = [];
		const waitUntil = vi.fn((promise: Promise<unknown>) => {
			waited.push(promise);
		});
		const ctx = { waitUntil, passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;

		const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the response waited for the KV put')), 2000));
		const res = await Promise.race([handler.fetch(searchRequest('wait until'), t.env, ctx), timeout]);

		expect(res.status).toBe(200);
		expect(res.headers.get('x-stash-cache')).toBe('miss');
		expect(t.cache.put).toHaveBeenCalledTimes(1);
		expect(waitUntil).toHaveBeenCalled();
		// The recorded promise is the cache write: it has not settled, because the put never does.
		const outcomes: Promise<string>[] = waited.map((p) =>
			p.then(
				() => 'settled',
				() => 'settled',
			),
		);
		const settled = await Promise.race([...outcomes, new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 50))]);
		expect(settled).toBe('pending');
	});

	it('treats a failing KV get as a miss (200) and logs search_cache_read_failed', async () => {
		const spies = spyOnConsole();
		const t = searchEnv();
		t.cache.get.mockImplementation(() => Promise.reject(new Error('KV GET failed: 500')));

		const res = await search(t.env, 'kv get fails');

		expect(res.status).toBe(200);
		expect(res.headers.get('x-stash-cache')).toBe('miss');
		expect(t.run).toHaveBeenCalledTimes(1);
		expect(allLoggedLines(spies).some((line) => line.event === 'search_cache_read_failed')).toBe(true);
	});

	it('still answers 200 when the KV put rejects, and logs search_cache_write_failed', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.5 }] });
		t.cache.put.mockImplementation(() => Promise.reject(new Error('KV PUT failed: 429 Too Many Requests')));

		const res = await search(t.env, 'kv put fails');

		expect(res.status).toBe(200);
		const body = await res.json<SearchBody>();
		expect(body.results.map((result) => result.id)).toEqual([id]);
		expect(allLoggedLines(spies).some((line) => line.event === 'search_cache_write_failed')).toBe(true);
	});

	it('does not cache an answer without results, so a link indexed later shows up on the next search', async () => {
		spyOnConsole();
		const t = searchEnv();

		const first = await search(t.env, 'nothing yet');
		const second = await search(t.env, 'nothing yet');

		expect(first.headers.get('x-stash-cache')).toBe('miss');
		expect(second.headers.get('x-stash-cache')).toBe('miss');
		expect(t.cache.put).not.toHaveBeenCalled();
		expect(t.run).toHaveBeenCalledTimes(2);
	});
});

/** The IP a rate-limit case searches from. */
const SEARCH_IP = '203.0.113.7';

describe('GET /api/search: uncached searches are rate limited per IP (#35)', () => {
	it('a miss calls SEARCH_LIMITER.limit once with { key: <cf-connecting-ip> }', async () => {
		spyOnConsole();
		const t = searchEnv();

		const res = await search(t.env, 'limited miss', SEARCH_IP);

		expect(res.status).toBe(200);
		expect(t.limiter.limit).toHaveBeenCalledTimes(1);
		expect(t.limiter.limit).toHaveBeenCalledWith({ key: SEARCH_IP });
	});

	it('a miss without cf-connecting-ip is limited under the key unknown', async () => {
		spyOnConsole();
		const t = searchEnv();

		await search(t.env, 'no ip header');

		expect(t.limiter.limit).toHaveBeenCalledTimes(1);
		expect(t.limiter.limit).toHaveBeenCalledWith({ key: 'unknown' });
	});

	it('answers 429 { error: too_many_requests } when the limiter refuses, without calling ai.run, query or KV put', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.9 }], limiter: fakeLimiter(false) });

		const res = await search(t.env, 'refused search', SEARCH_IP);

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.query).not.toHaveBeenCalled();
		expect(t.cache.put).not.toHaveBeenCalled();
	});

	it('logs search_rate_limited on a refusal, without the IP or the query text', async () => {
		const spies = spyOnConsole();
		const secret = `quokka-${uniqueId()}`;
		const t = searchEnv({ limiter: fakeLimiter(false) });

		await search(t.env, secret, SEARCH_IP);

		expect(allLoggedLines(spies).some((line) => line.event === 'search_rate_limited')).toBe(true);
		const text = consoleText(spies).join('\n');
		expect(text).not.toContain(SEARCH_IP);
		expect(text).not.toContain(secret);
	});

	it('answers a cached query 200 hit without calling limit, also with a limiter that refuses', async () => {
		spyOnConsole();
		const cache = fakeKv();
		const cached: SearchBody = { query: 'cached and limited', results: [] };
		cache.store.set(`search:v1:${await sha256Hex('cached and limited')}`, JSON.stringify(cached));
		const t = searchEnv({ cache, limiter: fakeLimiter(false) });

		const res = await search(t.env, 'Cached and limited', SEARCH_IP);

		expect(res.status).toBe(200);
		expect(res.headers.get('x-stash-cache')).toBe('hit');
		expect(await res.json()).toEqual(cached);
		expect(t.limiter.limit).not.toHaveBeenCalled();
	});

	it('never calls limit for a bad_query', async () => {
		spyOnConsole();
		const t = searchEnv();

		const res = await search(t.env, '   ', SEARCH_IP);

		expect(res.status).toBe(400);
		expect(t.limiter.limit).not.toHaveBeenCalled();
	});

	it('goes on with the search (200) when limit throws, and logs search_limiter_failed', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchEnv({ matches: [{ id, score: 0.8 }], limiter: fakeLimiter('throw') });

		const res = await search(t.env, 'limiter throws', SEARCH_IP);

		expect(res.status).toBe(200);
		expect((await res.json<SearchBody>()).results.map((r) => r.id)).toEqual([id]);
		expect(t.limiter.limit).toHaveBeenCalledTimes(1);
		expect(allLoggedLines(spies).some((line) => line.event === 'search_limiter_failed')).toBe(true);
	});
});

describe('GET /api/search: over-fetch, so orphans do not shrink results (#35)', () => {
	it('QUERY_TOP_K is 20 and TOP_K stays 5', () => {
		expect(planned.QUERY_TOP_K).toBe(20);
		expect(TOP_K).toBe(5);
	});

	it('gives 5 results, best first, from 7 matches whose 2nd is an orphan (no row) and 4th is failed', async () => {
		spyOnConsole();
		const ids = Array.from({ length: 7 }, () => uniqueId());
		for (const [i, id] of ids.entries()) {
			if (i === 1) continue; // the orphan: a vector without a row
			await insertRow(id, { status: i === 3 ? 'failed' : 'done' });
		}
		const t = searchEnv({ matches: ids.map((id, i) => ({ id, score: 0.9 - i * 0.1 })) });

		const res = await search(t.env, 'orphan among the top five');

		expect(res.status).toBe(200);
		const body = await res.json<SearchBody>();
		expect(body.results.map((r) => r.id)).toEqual([ids[0], ids[2], ids[4], ids[5], ids[6]]);
		expect(body.results.map((r) => r.status)).toEqual(Array<string>(5).fill('done'));
	});

	it('cuts 20 done matches to 5 results, the 5 best', async () => {
		spyOnConsole();
		const ids = Array.from({ length: 20 }, () => uniqueId());
		for (const id of ids) await insertRow(id);
		const t = searchEnv({ matches: ids.map((id, i) => ({ id, score: 0.99 - i * 0.01 })) });

		const body = await (await search(t.env, 'twenty done matches')).json<SearchBody>();

		expect(body.results.map((r) => r.id)).toEqual(ids.slice(0, 5));
	});
});

/** What a promise settled with, recorded without awaiting it: `pending` until it settles. */
type Outcome = { state: 'pending' } | { state: 'resolved'; value: unknown } | { state: 'rejected'; error: unknown };

/** Watches a promise, so a test can check whether it settled while it moves the fake clock. */
function watch(promise: Promise<unknown>): { outcome: Outcome } {
	const box: { outcome: Outcome } = { outcome: { state: 'pending' } };
	promise.then(
		(value: unknown) => {
			box.outcome = { state: 'resolved', value };
		},
		(error: unknown) => {
			box.outcome = { state: 'rejected', error };
		},
	);
	return box;
}

/** A promise that never settles: a hanging Workers AI or Vectorize call. */
function never(): Promise<never> {
	return new Promise<never>(() => undefined);
}

describe('searchLinks: 10 s timeout on the embed call and the Vectorize query (#35)', () => {
	it('SEARCH_TIMEOUT_MS is 10_000', () => {
		expect(planned.SEARCH_TIMEOUT_MS).toBe(10_000);
	});

	it('rejects with search_timeout when ai.run never settles, at 10 s and not at 9 s', async () => {
		spyOnConsole();
		vi.useFakeTimers();
		const t = searchEnv();
		t.run.mockImplementation(() => never());

		const box = watch(planned.searchLinks(t.env, 'hanging embed'));
		await vi.advanceTimersByTimeAsync(9_000);
		expect(box.outcome.state).toBe('pending');
		await vi.advanceTimersByTimeAsync(1_000);

		expect(box.outcome.state).toBe('rejected');
		expect(box.outcome.state === 'rejected' && (box.outcome.error as Error).message).toBe('search_timeout');
		expect(t.index.query).not.toHaveBeenCalled();
	});

	it('rejects with search_timeout when the Vectorize query never settles, at 10 s and not at 9 s', async () => {
		spyOnConsole();
		vi.useFakeTimers();
		const t = searchEnv();
		t.index.query.mockImplementation(() => never());

		const box = watch(planned.searchLinks(t.env, 'hanging query'));
		await vi.waitFor(() => expect(t.index.query).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(9_000);
		expect(box.outcome.state).toBe('pending');
		await vi.advanceTimersByTimeAsync(1_000);

		expect(box.outcome.state).toBe('rejected');
		expect(box.outcome.state === 'rejected' && (box.outcome.error as Error).message).toBe('search_timeout');
	});

	it('leaves no timer behind after a normal search', async () => {
		spyOnConsole();
		vi.useFakeTimers();
		const t = searchEnv();

		await planned.searchLinks(t.env, 'quick search');

		expect(vi.getTimerCount()).toBe(0);
	});

	it('answers GET /api/search 503 search_unavailable and logs search_failed with search_timeout when ai.run hangs', async () => {
		const spies = spyOnConsole();
		vi.useFakeTimers();
		const t = searchEnv();
		t.run.mockImplementation(() => never());
		const ctx = createExecutionContext();

		const box = watch(Promise.resolve(handler.fetch(searchRequest('hanging request'), t.env, ctx)));
		// handleSearch hashes the query and reads KV before the timer exists: move the clock once ai.run was reached.
		await vi.waitFor(() => expect(t.run).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.waitFor(() => expect(box.outcome.state).not.toBe('pending'));

		expect(box.outcome.state).toBe('resolved');
		const res = (box.outcome as { value: Response }).value;
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'search_unavailable' });
		await waitOnExecutionContext(ctx);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'search_failed');
		expect(failed.map((line) => line.error)).toContain('search_timeout');
		expect(t.cache.put).not.toHaveBeenCalled();
	});
});

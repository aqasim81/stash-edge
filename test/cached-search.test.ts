import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as searchModule from '../src/search';
import type { SearchAnswer } from '../src/search';
import { fakeAi, fakeIndex, fakeKv, fakeLimiter, fakeVector, spyOnConsole, uniqueId, type FakeLimiter } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** What `cachedSearch` gives: the answer and where it came from, or `limited` when the limiter refused a miss. */
type CachedSearchResult = { answer: SearchAnswer; cache: 'hit' | 'miss' } | 'limited';

/** The export the plan for #9 adds to `src/search.ts`, typed here so this file compiles before it exists. */
type PlannedSearch = {
	cachedSearch: (env: Env, ctx: ExecutionContext, query: string, limiterKey: string) => Promise<CachedSearchResult>;
};

/** `src/search.ts` with the export of #9. */
const planned = searchModule as unknown as typeof searchModule & PlannedSearch;

/** A search env: fake AI (or one that throws), Vectorize with `matches`, a fake KV and a fake search limiter. */
function searchEnv(setup: { matches?: { id: string; score: number }[]; aiError?: Error; limiter?: FakeLimiter } = {}) {
	const { ai, run } = fakeAi({
		run: setup.aiError ? { throws: setup.aiError } : { answer: { shape: [1, 768], data: [fakeVector(0.3)], pooling: 'cls' } },
	});
	const index = fakeIndex({ matches: setup.matches });
	const cache = fakeKv();
	const limiter = setup.limiter ?? fakeLimiter(true);
	const testEnv = {
		...env,
		AI: ai,
		AI_GATEWAY: 'stash',
		SEARCH_INDEX: index.index,
		CACHE: cache.kv,
		SEARCH_LIMITER: limiter.limiter,
	} as unknown as Env;
	return { env: testEnv, run, cache, limiter };
}

/** Inserts a `done` link row. */
async function insertDone(id: string): Promise<void> {
	await env.DB.prepare("INSERT INTO links (id, url, status, title, summary, created_at) VALUES (?, ?, 'done', ?, ?, ?)")
		.bind(id, `https://example.com/cached/${id}`, `Title ${id}`, `Summary ${id}`, new Date().toISOString())
		.run();
}

/** Runs `cachedSearch` with a fresh ctx and waits for its background work (the KV write). */
async function run(testEnv: Env, query: string, key: string): Promise<CachedSearchResult> {
	const ctx = createExecutionContext();
	const result = await planned.cachedSearch(testEnv, ctx, query, key);
	await waitOnExecutionContext(ctx);
	return result;
}

describe('cachedSearch (#9): the cache-then-limit-then-search part shared by GET /api/search and search_links', () => {
	it('is exported from src/search.ts', () => {
		expect(typeof planned.cachedSearch).toBe('function');
	});

	it('a miss calls the limiter with the given key and returns { answer, cache: miss }', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertDone(id);
		const t = searchEnv({ matches: [{ id, score: 0.8 }] });

		const result = await run(t.env, 'cached search miss', 'mcp:owner');

		expect(result).not.toBe('limited');
		const { answer, cache } = result as Exclude<CachedSearchResult, 'limited'>;
		expect(cache).toBe('miss');
		expect(answer.query).toBe('cached search miss');
		expect(answer.results.map((r) => r.id)).toEqual([id]);
		expect(t.limiter.limit).toHaveBeenCalledWith({ key: 'mcp:owner' });
	});

	it('the same query again is a hit from KV: no second embed, no second limiter call', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertDone(id);
		const t = searchEnv({ matches: [{ id, score: 0.8 }] });

		await run(t.env, 'cached search hit', 'k');
		const second = await run(t.env, 'Cached  SEARCH hit', 'k');

		expect(second).not.toBe('limited');
		expect((second as Exclude<CachedSearchResult, 'limited'>).cache).toBe('hit');
		expect(t.run).toHaveBeenCalledTimes(1);
		expect(t.limiter.limit).toHaveBeenCalledTimes(1);
	});

	it('returns limited when the limiter refuses a miss, without embedding', async () => {
		spyOnConsole();
		const t = searchEnv({ limiter: fakeLimiter(false) });

		const result = await run(t.env, 'cached search limited', 'mcp:owner');

		expect(result).toBe('limited');
		expect(t.run).not.toHaveBeenCalled();
	});

	it('throws when the search fails, and writes nothing to KV', async () => {
		spyOnConsole();
		const t = searchEnv({ aiError: new Error('AiGatewayError: 2003: Rate limited') });

		await expect(run(t.env, 'cached search fails', 'k')).rejects.toThrow();
		// The rejection comes from the embed, not from a missing function.
		expect(t.run).toHaveBeenCalledTimes(1);
		expect(t.cache.put).not.toHaveBeenCalled();
	});
});

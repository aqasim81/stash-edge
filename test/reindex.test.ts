import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	allLoggedLines,
	callFetch,
	consoleText,
	fakeAi,
	fakeIndex,
	fakeKv,
	fakeLimiter,
	fakeVector,
	IncomingRequest,
	mockFetch,
	spyOnConsole,
	uniqueId,
	type AiRunAnswer,
	type FakeIndex,
	type FakeIndexSetup,
	type FakeLimiter,
	type RunMock,
} from './helpers';

/**
 * `POST /api/reindex` (#35): embeds the `done` links that have no vector, 10 a call, with the real local D1 and R2
 * and fake `AI`, `SEARCH_INDEX` and limiters (Workers AI and Vectorize are remote only).
 */

afterEach(() => {
	vi.restoreAllMocks();
});

// Storage is isolated per test file, not per test: every case starts from an empty `links` table, because the
// route reads every `done` link.
beforeEach(async () => {
	await env.DB.prepare('DELETE FROM links').run();
});

/** The counts `POST /api/reindex` answers. */
type ReindexBody = { checked: number; reindexed: number; failed: number; remaining: number };

/** A test env for the reindex route and its mocks. */
type ReindexEnv = { env: Env; run: RunMock; index: FakeIndex; limiter: FakeLimiter };

/** What `reindexEnv` fakes: the embedding answers, the index (stored ids, errors, query matches), the limiter, D1. */
type ReindexSetup = FakeIndexSetup & { run?: AiRunAnswer | AiRunAnswer[]; limiter?: FakeLimiter; db?: D1Database };

/** The vector the fake model answers. */
const VECTOR = fakeVector(0.3);

/** A bge-style embedding answer for `VECTOR`. */
const EMBEDDING: AiRunAnswer = { answer: { shape: [1, 768], data: [VECTOR], pooling: 'cls' } };

/** Builds a test env with fake `AI` (gateway `stash`), `SEARCH_INDEX`, `REINDEX_LIMITER`, `SEARCH_LIMITER` and `CACHE`. */
function reindexEnv(setup: ReindexSetup = {}): ReindexEnv {
	const { ai, run } = fakeAi({ run: setup.run ?? EMBEDDING });
	const index = fakeIndex({ matches: setup.matches, stored: setup.stored, errors: setup.errors });
	const limiter = setup.limiter ?? fakeLimiter(true);
	const testEnv = {
		...env,
		AI: ai,
		AI_GATEWAY: 'stash',
		SEARCH_INDEX: index.index,
		REINDEX_LIMITER: limiter.limiter,
		SEARCH_LIMITER: fakeLimiter(true).limiter,
		CACHE: fakeKv().kv,
		DB: setup.db ?? env.DB,
	} as unknown as Env;
	return { env: testEnv, run, index, limiter };
}

/** Sends `POST /api/reindex` (or another method) from `ip` (none: no `cf-connecting-ip`) and waits for background work. */
function reindex(testEnv: Env, ip: string | null = '198.51.100.20', method = 'POST'): Promise<Response> {
	const headers: Record<string, string> = ip ? { 'cf-connecting-ip': ip } : {};
	return callFetch(new IncomingRequest('https://stash.test/api/reindex', { method, headers }), testEnv);
}

/** A row to insert: status (default `done`), title and summary (`null` allowed). */
type Row = { status?: string; title?: string | null; summary?: string | null };

/** Inserts link rows in order (each `created_at` one second after the last) and returns their ids and URLs. */
async function insertRows(rows: Row[]): Promise<{ id: string; url: string }[]> {
	const base = Date.parse('2026-01-01T00:00:00.000Z');
	const out: { id: string; url: string }[] = [];
	for (const [i, row] of rows.entries()) {
		const id = uniqueId();
		const url = `https://example.com/reindex/${id}`;
		const title = row.title === undefined ? `Title ${i}` : row.title;
		const summary = row.summary === undefined ? `Summary ${i}.` : row.summary;
		await env.DB.prepare('INSERT INTO links (id, url, status, title, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)')
			.bind(id, url, row.status ?? 'done', title, summary, new Date(base + i * 1000).toISOString())
			.run();
		out.push({ id, url });
	}
	return out;
}

/** `n` `done` rows with a title and a summary. */
function doneRows(n: number): Row[] {
	return Array.from({ length: n }, () => ({}));
}

/** The gateway metadata of each `ai.run` call. */
function embedMetadata(run: RunMock): Record<string, unknown>[] {
	return run.mock.calls.map(([, , options]) => (options as { gateway: { metadata: Record<string, unknown> } }).gateway.metadata);
}

/** The `linkId` of each embedding, in call order. */
function embeddedIds(run: RunMock): unknown[] {
	return embedMetadata(run).map((m) => m.linkId);
}

/** The text of the `n`th embedding. */
function embeddedText(run: RunMock, n = 0): string {
	return (run.mock.calls[n][1] as { text: string[] }).text[0];
}

/** The ids of every vector upserted, in call order. */
function upsertedIds(index: FakeIndex): string[] {
	return index.upsert.mock.calls.flatMap(([vectors]) => vectors.map((v) => v.id));
}

describe('POST /api/reindex: embeds the done links that have no vector', () => {
	it('of two done links, one already in the index, embeds and upserts only the other; 200 with the counts', async () => {
		const fetchSpy = mockFetch();
		spyOnConsole();
		const [indexed, missing] = await insertRows(doneRows(2));
		const t = reindexEnv({ stored: [indexed.id] });

		const res = await reindex(t.env);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('application/json');
		expect(await res.json<ReindexBody>()).toEqual({ checked: 2, reindexed: 1, failed: 0, remaining: 0 });
		expect(t.run).toHaveBeenCalledTimes(1);
		const [model, inputs, options] = t.run.mock.calls[0];
		expect(model).toBe('@cf/baai/bge-base-en-v1.5');
		expect(inputs).toEqual({ text: ['Title 1\n\nSummary 1.'], pooling: 'cls' });
		const gateway = (options as { gateway: { id: string; metadata: Record<string, unknown> } }).gateway;
		expect(gateway.id).toBe('stash');
		expect(gateway.metadata).toEqual({ linkId: missing.id, kind: 'reindex' });
		expect(t.index.upsert).toHaveBeenCalledTimes(1);
		expect(t.index.upsert.mock.calls[0][0]).toEqual([{ id: missing.id, values: VECTOR }]);
		expect(t.index.insert).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('never embeds a queued, processing or failed link', async () => {
		spyOnConsole();
		await insertRows([{ status: 'queued' }, { status: 'processing' }, { status: 'failed' }]);
		const t = reindexEnv();

		const res = await reindex(t.env);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ checked: 0, reindexed: 0, failed: 0, remaining: 0 });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.upsert).not.toHaveBeenCalled();
	});

	it('embeds a link with a null summary with the start of its pages/<id>.md from R2', async () => {
		spyOnConsole();
		const [link] = await insertRows([{ title: 'Paged', summary: null }]);
		await env.SCREENSHOTS.put(`pages/${link.id}.md`, 'The page starts with these words. And goes on.');
		const t = reindexEnv();

		await reindex(t.env);

		expect(t.run).toHaveBeenCalledTimes(1);
		expect(embeddedText(t.run)).toBe('Paged\n\nThe page starts with these words. And goes on.');
	});

	it('embeds a link with a null summary and no page in R2 with its URL', async () => {
		spyOnConsole();
		const [link] = await insertRows([{ title: 'No page', summary: null }]);
		const t = reindexEnv();

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 1, reindexed: 1, failed: 0, remaining: 0 });
		const text = embeddedText(t.run);
		expect(text.startsWith('No page\n\n')).toBe(true);
		expect(text).toContain(link.url);
	});

	it('embeds the page without its frontmatter and leading whitespace, as the Workflow does', async () => {
		spyOnConsole();
		const [link] = await insertRows([{ title: 'Front', summary: null }]);
		const frontmatter = `---\ntitle: Front\nurl: https://example.com/${'long/'.repeat(200)}\n---\n`;
		await env.SCREENSHOTS.put(`pages/${link.id}.md`, `${frontmatter}\n\n  The body starts here.`);
		const t = reindexEnv();

		await reindex(t.env);

		expect(embeddedText(t.run)).toBe('Front\n\nThe body starts here.');
	});

	it('keeps the emoji after 1500 bytes of a page whole: the text has no U+FFFD or lone surrogate', async () => {
		spyOnConsole();
		const [link] = await insertRows([{ title: 'T', summary: null }]);
		// 1298 ASCII bytes, then 4-byte emoji: a 1500-byte range would cut the 51st in half.
		const page = 'abc '.repeat(324) + 'xy' + '😀'.repeat(60);
		await env.SCREENSHOTS.put(`pages/${link.id}.md`, page);
		const t = reindexEnv();

		await reindex(t.env);

		const text = embeddedText(t.run);
		expect(text).not.toContain('\uFFFD');
		expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)).toBe(false);
		// The end of the excerpt survived the token budget, so the check above is about the cut character.
		expect(text).toContain('xy😀');
		expect(text.endsWith('😀')).toBe(true);
	});
});

describe('POST /api/reindex: 10 links a call, safe to repeat', () => {
	it('of 12 missing embeds 10 (oldest first), answers { checked: 12, reindexed: 10, failed: 0, remaining: 2 }; a second call embeds the last 2', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(12));
		const ids = links.map((l) => l.id);
		const t = reindexEnv();

		const first = await reindex(t.env);

		expect(first.status).toBe(200);
		expect(await first.json()).toEqual({ checked: 12, reindexed: 10, failed: 0, remaining: 2 });
		expect(embeddedIds(t.run)).toEqual(ids.slice(0, 10));
		expect(upsertedIds(t.index)).toEqual(ids.slice(0, 10));

		t.run.mockClear();
		t.index.upsert.mockClear();
		const second = await reindex(t.env);

		expect(await second.json()).toEqual({ checked: 12, reindexed: 2, failed: 0, remaining: 0 });
		expect(embeddedIds(t.run)).toEqual(ids.slice(10));
		expect(upsertedIds(t.index)).toEqual(ids.slice(10));
	});

	it('stops reading after the first page of 100 when it holds more than 10 missing links; remaining stays above 0', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(150));
		const t = reindexEnv();

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 100, reindexed: 10, failed: 0, remaining: 90 });
		expect(t.index.getByIds).toHaveBeenCalledTimes(5);
		expect(embeddedIds(t.run)).toEqual(links.slice(0, 10).map((l) => l.id));
	});

	it('reads a second page when the first holds no missing link: of 105, embeds the last 5', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(105));
		const ids = links.map((l) => l.id);
		const t = reindexEnv({ stored: ids.slice(0, 100) });

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 105, reindexed: 5, failed: 0, remaining: 0 });
		expect(t.index.getByIds).toHaveBeenCalledTimes(6);
		expect(embeddedIds(t.run)).toEqual(ids.slice(100));
	});

	it('reads on when the first page holds exactly 10 missing links, so remaining counts the ones on page 2', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(103));
		const ids = links.map((l) => l.id);
		const t = reindexEnv({ stored: ids.slice(10, 100) });

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 103, reindexed: 10, failed: 0, remaining: 3 });
		expect(embeddedIds(t.run)).toEqual(ids.slice(0, 10));
	});

	it('embeds nothing once every done link has a vector (a call costs only reads)', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(3));
		const t = reindexEnv({ stored: links.map((l) => l.id) });

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 3, reindexed: 0, failed: 0, remaining: 0 });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.upsert).not.toHaveBeenCalled();
	});

	it('asks getByIds in chunks of at most 20: twice for 25 done links', async () => {
		spyOnConsole();
		const links = await insertRows(doneRows(25));
		const ids = links.map((l) => l.id);
		const t = reindexEnv({ stored: ids });

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 25, reindexed: 0, failed: 0, remaining: 0 });
		expect(t.index.getByIds).toHaveBeenCalledTimes(2);
		const chunks = t.index.getByIds.mock.calls.map(([chunk]) => chunk);
		for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(20);
		expect(chunks.flat().sort()).toEqual([...ids].sort());
	});

	it('logs reindex with the counts and no page text', async () => {
		const spies = spyOnConsole();
		await insertRows([{ title: 'Secret title words', summary: 'Secret summary words.' }]);
		const t = reindexEnv();

		await reindex(t.env);

		const lines = allLoggedLines(spies).filter((line) => line.event === 'reindex');
		expect(lines).toHaveLength(1);
		expect(lines[0]).toEqual(expect.objectContaining({ checked: 1, reindexed: 1, failed: 0, remaining: 0 }));
		expect(consoleText(spies).join('\n')).not.toContain('Secret summary words');
	});
});

describe('POST /api/reindex: a failing link is logged, counted and skipped', () => {
	it('a permanent embed error on the first missing link: the second is still embedded and upserted; { reindexed: 1, failed: 1, remaining: 1 }', async () => {
		const spies = spyOnConsole();
		const [bad, good] = await insertRows(doneRows(2));
		const t = reindexEnv({
			run: [{ throws: new Error('AiGatewayError: 5028: @cf/baai/bge-base-en-v1.5 was deprecated on 2026-11-05') }, EMBEDDING],
		});

		const res = await reindex(t.env);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ checked: 2, reindexed: 1, failed: 1, remaining: 1 });
		expect(embeddedIds(t.run)).toEqual([bad.id, good.id]);
		expect(upsertedIds(t.index)).toEqual([good.id]);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'reindex_link_failed');
		expect(failed).toHaveLength(1);
		expect(failed[0].linkId).toBe(bad.id);
		expect(failed[0].error).toEqual(expect.stringContaining('5028'));
	});

	it('an upsert error on the first missing link is counted the same way; the second is upserted', async () => {
		const spies = spyOnConsole();
		const [bad, good] = await insertRows(doneRows(2));
		const t = reindexEnv();
		// Only the first upsert fails; later calls use the fake's own implementation (which stores the id).
		t.index.upsert.mockImplementationOnce(() => Promise.reject(new Error('VECTOR_UPSERT_ERROR: unavailable')));

		const res = await reindex(t.env);

		expect(await res.json()).toEqual({ checked: 2, reindexed: 1, failed: 1, remaining: 1 });
		expect(t.index.stored.has(bad.id)).toBe(false);
		expect(t.index.stored.has(good.id)).toBe(true);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'reindex_link_failed');
		expect(failed.map((line) => line.linkId)).toEqual([bad.id]);
	});
});

describe('POST /api/reindex: 503 reindex_unavailable when the reads fail', () => {
	it('answers 503 { error: reindex_unavailable } and logs reindex_failed when getByIds throws; nothing is embedded', async () => {
		const spies = spyOnConsole();
		await insertRows(doneRows(2));
		const t = reindexEnv({ errors: { getByIds: new Error('VECTOR_GET_ERROR: unavailable') } });

		const res = await reindex(t.env);

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'reindex_unavailable' });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.upsert).not.toHaveBeenCalled();
		const failed = allLoggedLines(spies).filter((line) => line.event === 'reindex_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].error).toEqual(expect.stringContaining('VECTOR_GET_ERROR'));
	});

	it('answers 503 reindex_unavailable when the D1 read throws', async () => {
		spyOnConsole();
		const db = {
			prepare: () => {
				throw new Error('D1_ERROR: database unavailable in test');
			},
		} as unknown as D1Database;
		const t = reindexEnv({ db });

		const res = await reindex(t.env);

		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'reindex_unavailable' });
		expect(t.run).not.toHaveBeenCalled();
	});
});

describe('POST /api/reindex: its own rate limiter, REINDEX_LIMITER', () => {
	it('calls REINDEX_LIMITER.limit with { key: <cf-connecting-ip> }', async () => {
		spyOnConsole();
		const t = reindexEnv();

		await reindex(t.env, '203.0.113.50');

		expect(t.limiter.limit).toHaveBeenCalledTimes(1);
		expect(t.limiter.limit).toHaveBeenCalledWith({ key: '203.0.113.50' });
	});

	it('uses the key unknown without cf-connecting-ip', async () => {
		spyOnConsole();
		const t = reindexEnv();

		await reindex(t.env, null);

		expect(t.limiter.limit).toHaveBeenCalledWith({ key: 'unknown' });
	});

	it('answers 429 { error: too_many_requests } when the limiter refuses; nothing is read or embedded', async () => {
		spyOnConsole();
		await insertRows(doneRows(2));
		const t = reindexEnv({ limiter: fakeLimiter(false) });

		const res = await reindex(t.env, '203.0.113.51');

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
		expect(t.limiter.limit).toHaveBeenCalledWith({ key: '203.0.113.51' });
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.getByIds).not.toHaveBeenCalled();
		expect(t.index.upsert).not.toHaveBeenCalled();
	});

	it('answers GET /api/reindex with 404 and embeds nothing', async () => {
		spyOnConsole();
		await insertRows(doneRows(1));
		const t = reindexEnv();

		const res = await reindex(t.env, '198.51.100.20', 'GET');

		expect(res.status).toBe(404);
		expect(t.run).not.toHaveBeenCalled();
		expect(t.index.upsert).not.toHaveBeenCalled();
	});
});

describe('POST /api/reindex: a re-indexed link shows in search', () => {
	it('after a reindex call, GET /api/search with a query that matches the upserted id returns that done link', async () => {
		spyOnConsole();
		const [link] = await insertRows([{ title: 'Old link before #6', summary: 'Saved before search existed.' }]);
		const t = reindexEnv({ matches: [{ id: link.id, score: 0.91 }] });

		expect((await reindex(t.env)).status).toBe(200);
		expect(upsertedIds(t.index)).toEqual([link.id]);

		const res = await callFetch(new IncomingRequest('https://stash.test/api/search?q=old%20link'), t.env);

		expect(res.status).toBe(200);
		const body = await res.json<{ results: { id: string; status: string; title: string | null }[] }>();
		expect(body.results).toHaveLength(1);
		expect(body.results[0]).toEqual(expect.objectContaining({ id: link.id, status: 'done', title: 'Old link before #6' }));
	});
});

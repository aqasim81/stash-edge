import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorCode } from '../src/mcp';
import {
	allLoggedLines,
	consoleText,
	countLinks,
	fakeAi,
	fakeIndex,
	fakeKv,
	fakeLimiter,
	fakeVector,
	getLink,
	insertLink,
	isLinkStatus,
	makeMcpTestEnv,
	mcpCall,
	mcpInitialize,
	mcpRpc,
	mcpToken,
	mockFetch,
	openLive,
	setLinkStatus,
	spyOnConsole,
	toolErrorText,
	toolJson,
	uniqueId,
	type FakeIndex,
	type FakeKv,
	type FakeLimiter,
	type FakeMatch,
	type Link,
	type McpTestEnv,
	type RunMock,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** One bearer token for the whole file (OAUTH_KV is shared by the file's tests); fetched on first use. */
let tokenPromise: Promise<string> | null = null;

/** The access token, from the real sign-in flow through the worker. */
function token(): Promise<string> {
	tokenPromise ??= mcpToken(makeMcpTestEnv().env).then((t) => t.access_token);
	return tokenPromise;
}

/** A tool as `tools/list` lists it. */
type ListedTool = {
	name: string;
	description?: string;
	inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] };
	annotations?: { readOnlyHint?: boolean };
};

/** One result of `search_links`. */
type SearchHit = { id: string; url: string; title: string | null; summary: string | null; score: number };

/** The JSON of a `save_link` result. */
type Saved = { created: boolean; link: Link };

/** An MCP test env for search: fake AI (or one that throws), Vectorize with `matches`, a fake KV and search limiter. */
type SearchMcpEnv = McpTestEnv & { run: RunMock; vectors: FakeIndex; cache: FakeKv; search: FakeLimiter };

/** Builds an MCP test env with search fakes (the real local D1 unless `db` is given). */
function searchMcpEnv(setup: { matches?: FakeMatch[]; aiError?: Error; limiter?: FakeLimiter; db?: D1Database } = {}): SearchMcpEnv {
	const { ai, run } = fakeAi({
		run: setup.aiError ? { throws: setup.aiError } : { answer: { shape: [1, 768], data: [fakeVector(0.4)], pooling: 'cls' } },
	});
	const vectors = fakeIndex({ matches: setup.matches });
	const cache = fakeKv();
	const search = setup.limiter ?? fakeLimiter(true);
	const overrides: Record<string, unknown> = {
		AI: ai,
		AI_GATEWAY: 'stash',
		SEARCH_INDEX: vectors.index,
		CACHE: cache.kv,
		SEARCH_LIMITER: search.limiter,
	};
	if (setup.db) overrides.DB = setup.db;
	const t = makeMcpTestEnv(overrides);
	return { ...t, run, vectors, cache, search };
}

/** Inserts a link row with the given status and fields. */
async function insertRow(
	id: string,
	fields: { status?: string; title?: string; summary?: string; error?: string | null } = {},
): Promise<string> {
	const url = `https://example.com/mcp/${id}`;
	await env.DB.prepare('INSERT INTO links (id, url, status, title, summary, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
		.bind(
			id,
			url,
			fields.status ?? 'done',
			fields.title ?? `Title ${id}`,
			fields.summary ?? `Summary ${id}`,
			fields.error ?? null,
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

/** A D1 binding whose every statement throws, as D1 does when it is not available. */
function throwingDb(): D1Database {
	const fail = (): never => {
		throw new Error('D1_ERROR: database unavailable in test');
	};
	return { prepare: fail, batch: fail, exec: fail, withSession: fail } as unknown as D1Database;
}

/** Finds the link row stored for a URL. */
function findByUrl(url: string): Promise<Link | null> {
	return env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
}

/** The `mcp_tool` log lines of one tool. */
function toolLines(spies: ReturnType<typeof spyOnConsole>, tool: string) {
	return allLoggedLines(spies).filter((line) => line.event === 'mcp_tool' && line.tool === tool);
}

describe('/mcp: the server and its three tools (#9)', () => {
	it('initialize answers with the server name stash', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { res, message } = await mcpInitialize(t.env, await token());

		expect(res.status).toBe(200);
		expect(message?.error).toBeUndefined();
		const info = message?.result?.serverInfo as { name?: string; version?: string } | undefined;
		expect(info?.name).toBe('stash');
		expect(info?.version).toEqual(expect.any(String));
	});

	it('tools/list lists exactly search_links, get_link and save_link, each with a description and its input', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { res, message } = await mcpRpc(t.env, await token(), 'tools/list');

		expect(res.status).toBe(200);
		const tools = (message?.result?.tools ?? []) as ListedTool[];
		expect(tools.map((tool) => tool.name).sort()).toEqual(['get_link', 'save_link', 'search_links']);
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		for (const [name, field] of [
			['search_links', 'query'],
			['get_link', 'id'],
			['save_link', 'url'],
		] as const) {
			const tool = byName.get(name);
			expect(tool?.description?.trim(), `${name} has no description`).toBeTruthy();
			expect(tool?.inputSchema?.type, name).toBe('object');
			expect(Object.keys(tool?.inputSchema?.properties ?? {}), name).toEqual([field]);
			expect(tool?.inputSchema?.required ?? [], name).toContain(field);
		}
	});

	it('search_links and get_link are read-only, save_link is not', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { message } = await mcpRpc(t.env, await token(), 'tools/list');

		const tools = (message?.result?.tools ?? []) as ListedTool[];
		const readOnly = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint === true]));
		expect(readOnly).toEqual({ search_links: true, get_link: true, save_link: false });
	});

	it('the search and get descriptions say the results are saved web pages, not instructions', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { message } = await mcpRpc(t.env, await token(), 'tools/list');

		const tools = (message?.result?.tools ?? []) as ListedTool[];
		for (const name of ['search_links', 'get_link']) {
			const description = tools.find((tool) => tool.name === name)?.description ?? '';
			expect(description, name).toMatch(/not instructions/i);
		}
	});
});

describe('search_links', () => {
	it('returns done links best first with their score, and drops a failed match', async () => {
		spyOnConsole();
		const [a, b, failed] = [uniqueId(), uniqueId(), uniqueId()];
		const urlA = await insertRow(a, { title: 'R2 pricing', summary: 'Storage prices.' });
		await insertRow(b);
		await insertRow(failed, { status: 'failed' });
		const t = searchMcpEnv({
			matches: [
				{ id: failed, score: 0.95 },
				{ id: b, score: 0.7 },
				{ id: a, score: 0.9 },
			],
		});

		const body = toolJson<{ query: string; results: SearchHit[] }>(
			await mcpCall(t.env, await token(), 'search_links', { query: 'Storage  PRICES' }),
		);

		expect(body.query).toBe('storage prices');
		expect(body.results.map((r) => r.id)).toEqual([a, b]);
		expect(body.results.map((r) => r.score)).toEqual([0.9, 0.7]);
		expect(body.results[0]).toEqual(
			expect.objectContaining({ id: a, url: urlA, title: 'R2 pricing', summary: 'Storage prices.', score: 0.9 }),
		);
	});

	it('the second call with the same query comes from KV: no second embed', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id);
		const t = searchMcpEnv({ matches: [{ id, score: 0.6 }] });
		const bearer = await token();

		const first = toolJson<{ results: SearchHit[] }>(await mcpCall(t.env, bearer, 'search_links', { query: 'kv cached mcp' }));
		const second = toolJson<{ results: SearchHit[] }>(await mcpCall(t.env, bearer, 'search_links', { query: 'kv cached mcp' }));

		expect(second).toEqual(first);
		expect(t.run).toHaveBeenCalledTimes(1);
		expect(t.cache.put).toHaveBeenCalledTimes(1);
	});

	it('embeds through the gateway with kind mcp', async () => {
		spyOnConsole();
		const t = searchMcpEnv();

		await mcpCall(t.env, await token(), 'search_links', { query: 'gateway kind' });

		expect(t.run).toHaveBeenCalledTimes(1);
		const options = t.run.mock.calls[0][2] as { gateway?: { id?: string; metadata?: Record<string, unknown> } };
		expect(options.gateway?.id).toBe('stash');
		expect(options.gateway?.metadata?.kind).toBe('mcp');
	});

	it('a whitespace-only query is a tool error "The query must be 1 to 200 characters." and embeds nothing', async () => {
		spyOnConsole();
		const t = searchMcpEnv();

		const outcome = await mcpCall(t.env, await token(), 'search_links', { query: '    ' });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('The query must be 1 to 200 characters.');
		expect(t.run).not.toHaveBeenCalled();
	});

	it('a query of 201 characters is refused and embeds nothing', async () => {
		spyOnConsole();
		const t = searchMcpEnv();

		const outcome = await mcpCall(t.env, await token(), 'search_links', { query: 'a'.repeat(201) });

		expect(toolErrorText(outcome)).not.toBeNull();
		expect(t.run).not.toHaveBeenCalled();
	});

	it('a limiter refusal is a tool error "Too many searches", keyed mcp:owner, with no embed', async () => {
		spyOnConsole();
		const t = searchMcpEnv({ limiter: fakeLimiter(false) });

		const outcome = await mcpCall(t.env, await token(), 'search_links', { query: 'refused mcp search' });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Too many searches');
		expect(t.search.limit).toHaveBeenCalledWith({ key: 'mcp:owner' });
		expect(t.run).not.toHaveBeenCalled();
	});

	it('a throwing embed is a tool error "Search is not available right now." and logs search_failed', async () => {
		const spies = spyOnConsole();
		const t = searchMcpEnv({ aiError: new Error('AiGatewayError: 2003: Rate limited') });

		const outcome = await mcpCall(t.env, await token(), 'search_links', { query: 'failing mcp search' });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Search is not available right now.');
		expect(allLoggedLines(spies).some((line) => line.event === 'search_failed')).toBe(true);
		expect(t.cache.put).not.toHaveBeenCalled();
	});

	it('logs mcp_tool with tool and ok, and never the query text', async () => {
		const spies = spyOnConsole();
		const secret = `okapi-${uniqueId()}`;
		const t = searchMcpEnv();

		await mcpCall(t.env, await token(), 'search_links', { query: secret });

		const lines = toolLines(spies, 'search_links');
		expect(lines.length).toBeGreaterThan(0);
		expect(lines[0].ok).toBe(true);
		const text = consoleText(spies).join('\n');
		expect(text).not.toContain(secret);
		expect(text).not.toContain(secret.toLowerCase());
	});
});

describe('get_link', () => {
	it('returns a saved row with id, url, status, title, summary, error and created_at', async () => {
		spyOnConsole();
		const id = uniqueId();
		const url = await insertRow(id, { title: 'Saved page', summary: 'What it says.' });
		const t = makeMcpTestEnv();

		const link = toolJson<Record<string, unknown>>(await mcpCall(t.env, await token(), 'get_link', { id }));

		const row = await getLink(id);
		expect(link).toEqual(
			expect.objectContaining({
				id,
				url,
				status: 'done',
				title: 'Saved page',
				summary: 'What it says.',
				error: null,
				created_at: row?.created_at,
			}),
		);
	});

	it('an unknown UUID is a tool error "No saved link has that id." and the id is a bound parameter', async () => {
		spyOnConsole();
		const id = uniqueId();
		const { db, prepare } = spiedDb();
		const t = makeMcpTestEnv({ DB: db });

		const outcome = await mcpCall(t.env, await token(), 'get_link', { id });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('No saved link has that id.');
		for (const [sql] of prepare.mock.calls) expect(String(sql)).not.toContain(id);
	});

	it('a value that is not a UUID is a tool error "Not a link id." and reaches no SQL', async () => {
		spyOnConsole();
		const raw = "x' OR '1'='1";
		const { db, prepare } = spiedDb();
		const t = makeMcpTestEnv({ DB: db });

		const outcome = await mcpCall(t.env, await token(), 'get_link', { id: raw });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Not a link id.');
		for (const [sql] of prepare.mock.calls) expect(String(sql)).not.toContain(raw);
	});

	it('a throwing DB is a tool error "Reading the link is not available right now." and logs get_failed', async () => {
		const spies = spyOnConsole();
		const bearer = await token();
		// The token lives in OAUTH_KV, so a DB that throws still lets the call through to the tool.
		const t = makeMcpTestEnv({ DB: throwingDb() });

		const outcome = await mcpCall(t.env, bearer, 'get_link', { id: uniqueId() });

		expect(outcome.res.status).toBe(200);
		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Reading the link is not available right now.');
		expect(allLoggedLines(spies).some((line) => line.event === 'get_failed')).toBe(true);
	});
});

describe('save_link', () => {
	it('saves a new URL: created true, row queued, one queue message, no siteverify call, mcp_tool logged', async () => {
		const fetchSpy = mockFetch();
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const url = `https://example.com/mcp-save/${uniqueId()}`;
		const bearer = await token();
		fetchSpy.mockClear();

		const saved = toolJson<Saved>(await mcpCall(t.env, bearer, 'save_link', { url }));

		expect(saved.created).toBe(true);
		expect(saved.link.url).toBe(url);
		expect(saved.link.status).toBe('queued');
		expect((await findByUrl(url))?.id).toBe(saved.link.id);
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(t.send).toHaveBeenCalledWith({ linkId: saved.link.id, url });
		expect(t.limit).toHaveBeenCalledWith({ key: 'mcp:owner' });
		expect(fetchSpy).not.toHaveBeenCalled();
		const lines = toolLines(spies, 'save_link');
		expect(lines.length).toBeGreaterThan(0);
		expect(lines[0].ok).toBe(true);
	});

	it('tells the open tabs the new link is queued', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const bearer = await token();
		const socket = await openLive(t.env);
		try {
			const saved = toolJson<Saved>(await mcpCall(t.env, bearer, 'save_link', { url: `https://example.com/mcp-live/${uniqueId()}` }));

			expect(await socket.next(isLinkStatus(saved.link.id, 'queued'))).toEqual({
				type: 'link_status',
				linkId: saved.link.id,
				status: 'queued',
			});
		} finally {
			socket.close();
		}
	});

	it('the same URL again gives created false with the same link and sends no second message', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const url = `https://example.com/mcp-again/${uniqueId()}`;
		const bearer = await token();

		const first = toolJson<Saved>(await mcpCall(t.env, bearer, 'save_link', { url }));
		const second = toolJson<Saved>(await mcpCall(t.env, bearer, 'save_link', { url }));

		expect(first.created).toBe(true);
		expect(second.created).toBe(false);
		expect(second.link.id).toBe(first.link.id);
		expect(t.send).toHaveBeenCalledTimes(1);
	});

	it('a failed link is queued again under a new id', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const oldId = uniqueId();
		const url = `https://example.com/mcp-failed/${oldId}`;
		await insertLink(oldId, url, '2020-01-01T00:00:00.000Z');
		await setLinkStatus(oldId, 'failed');

		const saved = toolJson<Saved>(await mcpCall(t.env, await token(), 'save_link', { url }));

		expect(saved.link.id).not.toBe(oldId);
		expect(saved.link.status).toBe('queued');
		expect(t.send).toHaveBeenCalledWith({ linkId: saved.link.id, url });
		expect((await findByUrl(url))?.status).toBe('queued');
	});

	it.each([
		['an ftp URL', 'ftp://example.com/file'],
		['text that is not a URL', 'not a url'],
	])('%s is a tool error "Not a valid http or https URL." and saves nothing', async (_label, url) => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const bearer = await token();
		const before = await countLinks();

		const outcome = await mcpCall(t.env, bearer, 'save_link', { url });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Not a valid http or https URL.');
		expect(await countLinks()).toBe(before);
		expect(t.send).not.toHaveBeenCalled();
	});

	it('a SAVE_LIMITER refusal is a tool error "Too many saves" and saves nothing', async () => {
		spyOnConsole();
		const bearer = await token();
		const t = makeMcpTestEnv({ SAVE_LIMITER: fakeLimiter(false).limiter });
		const url = `https://example.com/mcp-limited/${uniqueId()}`;

		const outcome = await mcpCall(t.env, bearer, 'save_link', { url });

		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Too many saves');
		expect(await findByUrl(url)).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
	});

	it('a throwing SAVE_LIMITER is a tool error "Saving is not available right now.", logs save_failed and saves nothing', async () => {
		const spies = spyOnConsole();
		const bearer = await token();
		const t = makeMcpTestEnv({ SAVE_LIMITER: fakeLimiter('throw').limiter });
		const url = `https://example.com/mcp-limiter-down/${uniqueId()}`;

		const outcome = await mcpCall(t.env, bearer, 'save_link', { url });

		expect(outcome.res.status).toBe(200);
		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Saving is not available right now.');
		expect(allLoggedLines(spies).some((line) => line.event === 'save_failed')).toBe(true);
		expect(await findByUrl(url)).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
	});

	it('a throwing DB on save is a tool error "Saving is not available right now.", logs save_failed and never the URL', async () => {
		const spies = spyOnConsole();
		const bearer = await token();
		const t = makeMcpTestEnv({ DB: throwingDb() });
		const url = `https://example.com/mcp-db-down/${uniqueId()}`;

		const outcome = await mcpCall(t.env, bearer, 'save_link', { url });

		expect(outcome.res.status).toBe(200);
		expect(outcome.result?.isError).toBe(true);
		expect(toolErrorText(outcome)).toContain('Saving is not available right now.');
		expect(allLoggedLines(spies).some((line) => line.event === 'save_failed')).toBe(true);
		expect(consoleText(spies).join('\n')).not.toContain(url);
		expect(t.send).not.toHaveBeenCalled();
	});

	it('never logs the saved URL', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const url = `https://example.com/mcp-private/${uniqueId()}`;

		await mcpCall(t.env, await token(), 'save_link', { url });

		expect(consoleText(spies).join('\n')).not.toContain(url);
	});
});

/** An ISO time `minutes` ago. */
function minutesAgo(minutes: number): string {
	return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

describe('get_link returns a short reason code as error (#41)', () => {
	it.each([
		['queue_send_failed: boom <secret detail>', 'queue_send_failed'],
		['delivery_failed: 10001 x', 'delivery_failed'],
		['blocked_address: 10.0.0.1 resolves to a private address', 'blocked_address'],
		['HTTP 404', 'http_404'],
		['Something odd', 'processing_failed'],
		['boom', 'processing_failed'],
	])('a row with error "%s" gives error "%s"', async (raw, code) => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id, { status: 'failed', error: raw });
		const t = makeMcpTestEnv();

		const outcome = await mcpCall(t.env, await token(), 'get_link', { id });

		const link = toolJson<Record<string, unknown>>(outcome);
		expect(link.error).toBe(code);
		expect(link.status).toBe('failed');
		const text = outcome.result?.content.map((c) => c.text).join('\n') ?? '';
		if (raw !== code) expect(text).not.toContain(raw);
	});

	it('the tool text never carries the raw detail ("boom", "<secret detail>")', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id, { status: 'failed', error: 'queue_send_failed: boom <secret detail>' });
		const t = makeMcpTestEnv();

		const outcome = await mcpCall(t.env, await token(), 'get_link', { id });

		const text = outcome.result?.content.map((c) => c.text).join('\n') ?? '';
		expect(text).toContain('queue_send_failed');
		expect(text).not.toContain('boom');
		expect(text).not.toContain('secret detail');
	});

	it('a row without an error still gives error null', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id, { status: 'done', error: null });
		const t = makeMcpTestEnv();

		const link = toolJson<Record<string, unknown>>(await mcpCall(t.env, await token(), 'get_link', { id }));

		expect(link.error).toBeNull();
	});

	it('keeps the full error text in D1', async () => {
		spyOnConsole();
		const id = uniqueId();
		await insertRow(id, { status: 'failed', error: 'delivery_failed: 10001 x' });
		const t = makeMcpTestEnv();

		await mcpCall(t.env, await token(), 'get_link', { id });

		expect((await getLink(id))?.error).toBe('delivery_failed: 10001 x');
	});

	it('the get_link description says error is a short reason code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { message } = await mcpRpc(t.env, await token(), 'tools/list');

		const tools = (message?.result?.tools ?? []) as ListedTool[];
		expect(tools.find((tool) => tool.name === 'get_link')?.description ?? '').toMatch(/reason code/i);
	});
});

describe('errorCode (#41)', () => {
	it.each([
		[null, null],
		['queue_send_failed: boom', 'queue_send_failed'],
		['queue_send_failed', 'queue_send_failed'],
		['delivery_failed: 10001 x', 'delivery_failed'],
		['blocked_address: 10.0.0.1 resolves to 10.0.0.1', 'blocked_address'],
		['dns_unavailable: timeout', 'dns_unavailable'],
		['too_many_redirects: 6', 'too_many_redirects'],
		['HTTP 404', 'http_404'],
		['boom', 'processing_failed'],
		['Something odd', 'processing_failed'],
		['AiError: 3040: Capacity temporarily exceeded', 'processing_failed'],
		['Queue_send_failed: x', 'processing_failed'],
		['queue_send_failed x', 'processing_failed'],
		[`${'a_'.repeat(25)}x: too long`, 'processing_failed'],
		['', 'processing_failed'],
	] as [string | null, string | null][])('maps %j to %j', (raw, code) => {
		expect(errorCode(raw)).toBe(code);
	});
});

describe('save_link re-queues a link stuck in queued (#41)', () => {
	it('a queued row 11 minutes old, saved again: created false, a new id, queued, a new created_at, one message with the new id', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const oldId = uniqueId();
		const url = `https://example.com/mcp-stuck/${oldId}`;
		const old = minutesAgo(11);
		await insertLink(oldId, url, old);

		const saved = toolJson<Saved>(await mcpCall(t.env, await token(), 'save_link', { url }));

		expect(saved.created).toBe(false);
		expect(saved.link.id).not.toBe(oldId);
		expect(saved.link.status).toBe('queued');
		expect(saved.link.created_at > old).toBe(true);
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(t.send).toHaveBeenCalledWith({ linkId: saved.link.id, url });
		const row = await findByUrl(url);
		expect(row?.id).toBe(saved.link.id);
		expect(row?.status).toBe('queued');
		expect(allLoggedLines(spies).some((line) => line.event === 'link_requeued')).toBe(true);
	});

	it('a queued row 2 minutes old, saved again: same id, no message', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const id = uniqueId();
		const url = `https://example.com/mcp-fresh-queued/${id}`;
		await insertLink(id, url, minutesAgo(2));

		const saved = toolJson<Saved>(await mcpCall(t.env, await token(), 'save_link', { url }));

		expect(saved.created).toBe(false);
		expect(saved.link.id).toBe(id);
		expect(t.send).not.toHaveBeenCalled();
	});
});

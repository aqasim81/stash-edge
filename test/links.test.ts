import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SITEVERIFY_TIMEOUT_MS } from '../src/turnstile';
import {
	IncomingRequest,
	SITEVERIFY_URL,
	allLoggedLines,
	fetchedUrls,
	insertLink,
	isLinkStatus,
	openLive,
	updateFailingDb,
	type Link,
	callFetch,
	type SiteverifyMode,
	consoleText,
	countLinks,
	expectOnlySiteverify,
	failedPoint,
	fakeMetrics,
	handler,
	loggedEvents,
	makeRefusingTestEnv,
	makeTestEnv,
	mockFetch,
	mockSiteverify,
	postLink,
	spyOnConsole,
} from './helpers';

/** A token value that must never show up in a log line. */
const SECRET_TOKEN = 'tok-do-not-log-7f3a9c';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Returns the link row stored for a URL, if any. */
function findByUrl(url: string): Promise<Link | null> {
	return env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
}

describe('POST /api/links', () => {
	it('returns 201 with the queued link for a new URL and sends one queue message', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();

		const res = await postLink(t.env, { url: '  https://example.com/new-201#top ', token: 'ok' });

		expect(res.status).toBe(201);
		const { link } = await res.json<{ link: Link }>();
		expect(link.status).toBe('queued');
		expect(link.url).toBe('https://example.com/new-201');
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(t.send).toHaveBeenCalledWith({ linkId: link.id, url: 'https://example.com/new-201' });
		expect((await findByUrl('https://example.com/new-201'))?.id).toBe(link.id);
		expectOnlySiteverify(fetchSpy, 1);
	});

	it('returns 200 with the same link for an existing URL, also with another #fragment, and sends nothing new', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();

		const first = await postLink(t.env, { url: 'https://example.com/again', token: 'ok' });
		expect(first.status).toBe(201);
		const { link } = await first.json<{ link: Link }>();

		const second = await postLink(t.env, { url: 'https://example.com/again', token: 'ok' });
		expect(second.status).toBe(200);
		expect((await second.json<{ link: Link }>()).link.id).toBe(link.id);

		const third = await postLink(t.env, { url: 'https://example.com/again#other-part', token: 'ok' });
		expect(third.status).toBe(200);
		expect((await third.json<{ link: Link }>()).link.id).toBe(link.id);

		expect(t.send).toHaveBeenCalledTimes(1);
		expectOnlySiteverify(fetchSpy, 3);
	});

	it.each([
		['an ftp URL', { url: 'ftp://x', token: 'ok' }],
		['a missing url', { token: 'ok' }],
	])('returns 400 bad_url for %s with a valid token, and writes and sends nothing', async (_name, body) => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();
		const before = await countLinks();

		const res = await postLink(t.env, body);

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: 'bad_url' });
		expect(await countLinks()).toBe(before);
		expect(t.send).not.toHaveBeenCalled();
		expectOnlySiteverify(fetchSpy, 1);
	});

	it('returns 403 bot_check_failed when siteverify says no, and writes nothing', async () => {
		const fetchSpy = mockSiteverify(false);
		const t = makeTestEnv();

		const res = await postLink(t.env, { url: 'https://example.com/bot-403', token: 'bad' });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bot_check_failed' });
		expect(await findByUrl('https://example.com/bot-403')).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
		expectOnlySiteverify(fetchSpy, 1);
	});

	it('returns 403 for a missing token without calling siteverify', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();

		const res = await postLink(t.env, { url: 'https://example.com/no-token-403' });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bot_check_failed' });
		expect(await findByUrl('https://example.com/no-token-403')).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it('returns 403 for a body that is not JSON, because the token is checked before the URL', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();
		const before = await countLinks();

		const res = await postLink(t.env, 'this is { not json');

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bot_check_failed' });
		expect(await countLinks()).toBe(before);
		expect(t.send).not.toHaveBeenCalled();
		expectOnlySiteverify(fetchSpy, 0);
	});

	it.each([
		['the siteverify fetch fails (network error)', 'network_error'],
		['siteverify answers text/html "oops" (not JSON)', 'not_json'],
		['siteverify answers 500 with JSON {}', 'server_error'],
	] as [string, SiteverifyMode][])('returns 403 bot_check_failed, not 500, when %s, and writes nothing', async (_name, mode) => {
		const fetchSpy = mockFetch(mode);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		const url = `https://example.com/siteverify-${mode}`;

		const res = await postLink(t.env, { url, token: SECRET_TOKEN });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bot_check_failed' });
		expect(await findByUrl(url)).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
		for (const line of consoleText(spies)) {
			expect(line).not.toContain('test-secret');
			expect(line).not.toContain(SECRET_TOKEN);
		}
		expectOnlySiteverify(fetchSpy, 1);
	});

	it.each([
		['the siteverify fetch fails (network error)', 'network_error'],
		['siteverify answers text/html "oops" (not JSON)', 'not_json'],
	] as [string, SiteverifyMode][])('logs siteverify_error when %s', async (_name, mode) => {
		mockFetch(mode);
		const spies = spyOnConsole();

		await postLink(makeTestEnv().env, { url: `https://example.com/siteverify-log-${mode}`, token: SECRET_TOKEN });

		expect(loggedEvents(spies)).toContain('siteverify_error');
	});

	it('logs link_saved for a new link', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();

		const res = await postLink(makeTestEnv().env, { url: 'https://example.com/logged-save', token: SECRET_TOKEN });

		expect(res.status).toBe(201);
		expect(loggedEvents(spies)).toContain('link_saved');
	});

	it('never writes the Turnstile secret or the token to any console call', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();

		await postLink(t.env, { url: 'https://example.com/no-secrets', token: SECRET_TOKEN });
		await postLink(t.env, { url: 'https://example.com/no-secrets', token: SECRET_TOKEN });

		const lines = consoleText(spies);
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(line).not.toContain('test-secret');
			expect(line).not.toContain(SECRET_TOKEN);
		}
		expectOnlySiteverify(fetchSpy, 2);
	});

	it('marks the new link failed with the reason when the queue send fails, and still answers 201', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const url = 'https://example.com/queue-send-fails';

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(201);
		const { link } = await res.json<{ link: Link }>();
		expect(link.status).toBe('failed');
		expect(link.error).toContain('queue down');
		const row = await findByUrl(url);
		expect(row?.id).toBe(link.id);
		expect(row?.status).toBe('failed');
		expect(row?.error).toContain('queue down');
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(loggedEvents(spies)).toContain('queue_send_failed');
		expectOnlySiteverify(fetchSpy, 1);
	});

	it('returns 429 too_many_requests when the limiter refuses, keyed on cf-connecting-ip', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeRefusingTestEnv();

		const res = await postLink(t.env, { url: 'https://example.com/limited-429', token: 'ok' }, '203.0.113.9');

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
		expect(t.limit).toHaveBeenCalledWith({ key: '203.0.113.9' });
		expect(await findByUrl('https://example.com/limited-429')).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
		expectOnlySiteverify(fetchSpy, 0);
	});
});

/** Counts the rows stored for a URL. */
async function countByUrl(url: string): Promise<number> {
	const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM links WHERE url = ?').bind(url).first<{ n: number }>();
	return row?.n ?? 0;
}

describe('POST /api/links: re-saving a failed link', () => {
	it('queues a failed link again under a new id: 200, queued, error null, one row, link_requeued logged', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const url = 'https://example.com/requeue-failed';

		const first = await postLink(t.env, { url, token: 'ok' });
		expect(first.status).toBe(201);
		const { link: failed } = await first.json<{ link: Link }>();
		expect(failed.status).toBe('failed');

		const second = await postLink(t.env, { url, token: 'ok' });

		expect(second.status).toBe(200);
		const { link } = await second.json<{ link: Link }>();
		expect(link.status).toBe('queued');
		expect(link.error).toBeNull();
		expect(link.url).toBe(url);
		expect(link.id).not.toBe(failed.id);
		expect(t.send).toHaveBeenCalledTimes(2);
		expect(t.send).toHaveBeenLastCalledWith({ linkId: link.id, url });
		expect(await countByUrl(url)).toBe(1);
		const row = await findByUrl(url);
		expect(row?.id).toBe(link.id);
		expect(row?.status).toBe('queued');
		const requeued = allLoggedLines(spies).filter((line) => line.event === 'link_requeued');
		expect(requeued).toHaveLength(1);
		expect(requeued[0].linkId).toBe(link.id);
		expectOnlySiteverify(fetchSpy, 2);
	});

	it('does not re-queue a done link: 200, unchanged, nothing sent', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();
		const url = 'https://example.com/requeue-done';
		await insertLink('requeue-done-1', url, '2020-01-01T00:00:00.000Z');
		await env.DB.prepare("UPDATE links SET status = 'done', title = 'Done page' WHERE id = ?").bind('requeue-done-1').run();
		const before = await findByUrl(url);

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(200);
		const { link } = await res.json<{ link: Link }>();
		expect(link).toEqual(before);
		expect(link.id).toBe('requeue-done-1');
		expect(link.status).toBe('done');
		expect(t.send).not.toHaveBeenCalled();
		expect(await findByUrl(url)).toEqual(before);
		expectOnlySiteverify(fetchSpy, 1);
	});

	it("removes the old id's vector: deleteByIds([old id]) once, and answers 200 with the new id (#35)", async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const url = 'https://example.com/requeue-remove-vector';

		const first = await postLink(t.env, { url, token: 'ok' });
		const { link: failed } = await first.json<{ link: Link }>();
		expect(failed.status).toBe('failed');
		t.index.stored.add(failed.id);

		const second = await postLink(t.env, { url, token: 'ok' });

		expect(second.status).toBe(200);
		const { link } = await second.json<{ link: Link }>();
		expect(link.id).not.toBe(failed.id);
		expect(link.status).toBe('queued');
		expect(t.index.deleteByIds).toHaveBeenCalledTimes(1);
		expect(t.index.deleteByIds).toHaveBeenCalledWith([failed.id]);
		expect(t.index.stored.has(failed.id)).toBe(false);
	});

	it('still answers 200 with the new id when deleteByIds rejects, and logs vector_not_removed (#35)', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		t.index.deleteByIds.mockImplementation(() => Promise.reject(new Error('VECTOR_DELETE_ERROR: unavailable')));
		const url = 'https://example.com/requeue-remove-vector-fails';

		const first = await postLink(t.env, { url, token: 'ok' });
		const { link: failed } = await first.json<{ link: Link }>();

		const second = await postLink(t.env, { url, token: 'ok' });

		expect(second.status).toBe(200);
		const { link } = await second.json<{ link: Link }>();
		expect(link.id).not.toBe(failed.id);
		expect(link.status).toBe('queued');
		expect(t.index.deleteByIds).toHaveBeenCalledWith([failed.id]);
		expect(allLoggedLines(spies).some((line) => line.event === 'vector_not_removed')).toBe(true);
	});

	it('removes the old vector inside ctx.waitUntil(): the answer does not wait for deleteByIds (#35)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const url = 'https://example.com/requeue-remove-vector-wait-until';
		const first = await postLink(t.env, { url, token: 'ok' });
		const { link: failed } = await first.json<{ link: Link }>();
		t.index.deleteByIds.mockImplementation(() => new Promise<never>(() => undefined));
		const waitUntil = vi.fn((_promise: Promise<unknown>) => undefined);
		const ctx = { waitUntil, passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;
		const request = new IncomingRequest('https://stash.test/api/links', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
			body: JSON.stringify({ url, token: 'ok' }),
		});

		let timer: ReturnType<typeof setTimeout> | null = null;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error('the answer waited for deleteByIds')), 2000);
		});
		const res = await Promise.race([handler.fetch(request, t.env, ctx), timeout]).finally(() => clearTimeout(timer));

		expect(res.status).toBe(200);
		expect(t.index.deleteByIds).toHaveBeenCalledWith([failed.id]);
		expect(waitUntil).toHaveBeenCalled();
	});

	it('removes no vector for a new link or a re-saved done link (#35)', async () => {
		mockSiteverify(true);
		const t = makeTestEnv();
		const url = 'https://example.com/requeue-done-no-vector-removal';
		await insertLink('requeue-done-vector-1', url, '2020-01-01T00:00:00.000Z');
		await env.DB.prepare("UPDATE links SET status = 'done' WHERE id = ?").bind('requeue-done-vector-1').run();

		expect((await postLink(t.env, { url: 'https://example.com/new-no-vector-removal', token: 'ok' })).status).toBe(201);
		expect((await postLink(t.env, { url, token: 'ok' })).status).toBe(200);

		expect(t.index.deleteByIds).not.toHaveBeenCalled();
	});

	it('answers 201 with the queued link, not 500, when the queue send fails and marking the row failed fails too', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const testEnv: Env = { ...t.env, DB: updateFailingDb() };
		const url = 'https://example.com/mark-failed-error';

		const res = await postLink(testEnv, { url, token: 'ok' });

		expect(res.status).toBe(201);
		const { link } = await res.json<{ link: Link }>();
		expect(link.status).toBe('queued');
		expect((await findByUrl(url))?.status).toBe('queued');
		const events = loggedEvents(spies);
		expect(events).toContain('mark_failed_error');
		expect(events).toContain('queue_send_failed');
		expectOnlySiteverify(fetchSpy, 1);
	});
});

/**
 * A `STASH_AGENT` namespace whose every method throws, so the save handler's notify rejects (#8). `then` stays
 * undefined, so the namespace is never mistaken for a promise.
 */
function brokenAgentNamespace(): DurableObjectNamespace {
	return new Proxy(
		{},
		{
			get: (_target, prop) =>
				typeof prop === 'string' && prop !== 'then'
					? () => {
							throw new Error('agent unavailable in test');
						}
					: undefined,
		},
	) as DurableObjectNamespace;
}

describe('POST /api/links: tells the open tabs a new link is queued (#8)', () => {
	it('calls ctx.waitUntil with a notify for queued, and a socket open through GET /api/live receives it', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		const socket = await openLive(t.env);
		try {
			const ctx = createExecutionContext();
			const waitUntil = vi.spyOn(ctx, 'waitUntil');
			const request = new IncomingRequest('https://stash.test/api/links', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
				body: JSON.stringify({ url: 'https://example.com/live-queued', token: 'ok' }),
			});

			const res = await handler.fetch(request, t.env, ctx);
			await waitOnExecutionContext(ctx);

			expect(res.status).toBe(201);
			const { link } = await res.json<{ link: Link }>();
			expect(waitUntil).toHaveBeenCalled();
			expect(await socket.next(isLinkStatus(link.id, 'queued'))).toEqual({ type: 'link_status', linkId: link.id, status: 'queued' });
		} finally {
			socket.close();
		}
	});

	it('still answers 201 and logs notify_failed with the linkId when the notify rejects', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		// Cast: STASH_AGENT is added to `Env` by `wrangler types` once the binding exists (#8).
		const testEnv = { ...t.env, STASH_AGENT: brokenAgentNamespace() } as unknown as Env;

		const res = await postLink(testEnv, { url: 'https://example.com/live-notify-fails', token: 'ok' });

		expect(res.status).toBe(201);
		const { link } = await res.json<{ link: Link }>();
		expect(link.status).toBe('queued');
		expect(t.send).toHaveBeenCalledTimes(1);
		const failed = allLoggedLines(spies).filter((line) => line.event === 'notify_failed');
		expect(failed.length).toBeGreaterThan(0);
		expect(failed[0].linkId).toBe(link.id);
		expect(failed[0].status).toBe('queued');
	});

	it('does not notify for an existing done link saved again (nothing was queued)', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		const url = 'https://example.com/live-done-again';
		await insertLink('live-done-again-1', url, '2020-01-01T00:00:00.000Z');
		await env.DB.prepare("UPDATE links SET status = 'done' WHERE id = ?").bind('live-done-again-1').run();
		const testEnv = { ...t.env, STASH_AGENT: brokenAgentNamespace() } as unknown as Env;

		const res = await postLink(testEnv, { url, token: 'ok' });

		expect(res.status).toBe(200);
		expect(allLoggedLines(spies).some((line) => line.event === 'notify_failed')).toBe(false);
	});
});

describe('siteverify timeout', () => {
	it('is 5 seconds', () => {
		expect(SITEVERIFY_TIMEOUT_MS).toBe(5000);
	});

	it('passes AbortSignal.timeout(5000) as the signal of the siteverify fetch', async () => {
		const fetchSpy = mockSiteverify(true);
		const timeout = vi.spyOn(AbortSignal, 'timeout');

		const res = await postLink(makeTestEnv().env, { url: 'https://example.com/siteverify-signal', token: 'ok' });

		expect(res.status).toBe(201);
		expect(timeout).toHaveBeenCalledWith(5000);
		const call = fetchSpy.mock.calls[fetchedUrls(fetchSpy).indexOf(SITEVERIFY_URL)];
		expect(call).toBeDefined();
		expect(call?.[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it('answers 403 bot_check_failed when siteverify times out, writes nothing, and logs siteverify_error', async () => {
		const fetchSpy = mockFetch('timeout');
		const spies = spyOnConsole();
		const t = makeTestEnv();
		const url = 'https://example.com/siteverify-timeout';

		const res = await postLink(t.env, { url, token: SECRET_TOKEN });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bot_check_failed' });
		expect(await findByUrl(url)).toBeNull();
		expect(t.send).not.toHaveBeenCalled();
		expect(loggedEvents(spies)).toContain('siteverify_error');
		for (const line of consoleText(spies)) {
			expect(line).not.toContain('test-secret');
			expect(line).not.toContain(SECRET_TOKEN);
		}
		expectOnlySiteverify(fetchSpy, 1);
	});
});

describe('GET /api/links', () => {
	it('returns at most 50 links, newest first', async () => {
		const fetchSpy = mockSiteverify(true);
		const t = makeTestEnv();
		// Timestamps in 2099, so rows saved by other tests in this file cannot get into the newest 50.
		const seeded = Array.from({ length: 55 }, (_, i) => ({
			id: `newest-${String(i).padStart(2, '0')}`,
			url: `https://example.com/newest/${i}`,
			createdAt: `2099-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
		}));
		await env.DB.batch(
			seeded.map((row) =>
				env.DB.prepare("INSERT INTO links (id, url, status, created_at) VALUES (?, ?, 'queued', ?)").bind(row.id, row.url, row.createdAt),
			),
		);

		const res = await callFetch(new IncomingRequest('https://stash.test/api/links'), t.env);

		expect(res.status).toBe(200);
		const { links } = await res.json<{ links: Link[] }>();
		expect(links).toHaveLength(50);
		const expectedIds = seeded
			.slice(5)
			.reverse()
			.map((row) => row.id);
		expect(links.map((link) => link.id)).toEqual(expectedIds);
		expectOnlySiteverify(fetchSpy, 0);
	});
});

/** An ISO time `minutes` ago. */
function minutesAgo(minutes: number): string {
	return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

describe('POST /api/links: re-saving a link stuck in queued (#41)', () => {
	it('a queued row 11 minutes old: 200, a new id, queued, a new created_at, one message with the new id, link_requeued logged', async () => {
		const fetchSpy = mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		const oldId = crypto.randomUUID();
		const url = `https://example.com/requeue-stuck/${oldId}`;
		const old = minutesAgo(11);
		await insertLink(oldId, url, old);

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(200);
		const { link } = await res.json<{ link: Link }>();
		expect(link.id).not.toBe(oldId);
		expect(link.status).toBe('queued');
		expect(link.created_at > old).toBe(true);
		expect(t.send).toHaveBeenCalledTimes(1);
		expect(t.send).toHaveBeenCalledWith({ linkId: link.id, url });
		expect(await countByUrl(url)).toBe(1);
		const row = await findByUrl(url);
		expect(row?.id).toBe(link.id);
		expect(row?.status).toBe('queued');
		const requeued = allLoggedLines(spies).filter((line) => line.event === 'link_requeued');
		expect(requeued).toHaveLength(1);
		expect(requeued[0].linkId).toBe(link.id);
		expect(Object.values(requeued[0]), 'link_requeued does not name the old status queued').toContain('queued');
		expectOnlySiteverify(fetchSpy, 1);
	});

	it("removes the stuck row's old id from the index too (harmless when it has no vector)", async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		const oldId = crypto.randomUUID();
		const url = `https://example.com/requeue-stuck-vector/${oldId}`;
		await insertLink(oldId, url, minutesAgo(30));

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(200);
		expect(t.index.deleteByIds).toHaveBeenCalledWith([oldId]);
	});

	it('a queued row 2 minutes old: 200, same id, unchanged, nothing sent', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		const id = crypto.randomUUID();
		const url = `https://example.com/requeue-fresh/${id}`;
		await insertLink(id, url, minutesAgo(2));
		const before = await findByUrl(url);

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(200);
		expect((await res.json<{ link: Link }>()).link).toEqual(before);
		expect(await findByUrl(url)).toEqual(before);
		expect(t.send).not.toHaveBeenCalled();
	});

	it.each([
		['processing', 11],
		['processing', 60 * 24 * 365],
		['done', 11],
		['done', 2],
	] as [Link['status'], number][])('a %s row %i minutes old: 200, unchanged, nothing sent', async (status, minutes) => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		const id = crypto.randomUUID();
		const url = `https://example.com/requeue-${status}-${minutes}/${id}`;
		await insertLink(id, url, minutesAgo(minutes));
		await env.DB.prepare('UPDATE links SET status = ? WHERE id = ?').bind(status, id).run();
		const before = await findByUrl(url);

		const res = await postLink(t.env, { url, token: 'ok' });

		expect(res.status).toBe(200);
		expect((await res.json<{ link: Link }>()).link).toEqual(before);
		expect(await findByUrl(url)).toEqual(before);
		expect(t.send).not.toHaveBeenCalled();
		expect(t.index.deleteByIds).not.toHaveBeenCalled();
	});
});

/** Sends `POST /api/links` with a real ExecutionContext whose `waitUntil` is spied on, and waits for its background work. */
async function postLinkWithCtx(
	testEnv: Env,
	url: string,
): Promise<{ res: Response; waitUntil: MockInstance<ExecutionContext['waitUntil']> }> {
	const ctx = createExecutionContext();
	const waitUntil = vi.spyOn(ctx, 'waitUntil');
	const request = new IncomingRequest('https://stash.test/api/links', {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
		body: JSON.stringify({ url, token: 'ok' }),
	});
	const res = await handler.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return { res, waitUntil };
}

describe('POST /api/links: a link that fails before any Workflow writes one data point (#10)', () => {
	it('writes one point failed / queue_send_failed / the link id / save, all times 0, through ctx.waitUntil when the queue send fails', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const metrics = fakeMetrics();
		// Cast: METRICS is added to `Env` by `wrangler types` once the binding exists (#10).
		const testEnv = { ...t.env, METRICS: metrics.dataset } as unknown as Env;

		const { res, waitUntil } = await postLinkWithCtx(testEnv, 'https://example.com/metrics-queue-send-fails');

		expect(res.status).toBe(201);
		const { link } = await res.json<{ link: Link }>();
		expect(link.status).toBe('failed');
		expect(waitUntil).toHaveBeenCalled();
		expect(metrics.writeDataPoint).toHaveBeenCalledTimes(1);
		expect(metrics.writeDataPoint).toHaveBeenCalledWith(failedPoint(link.id, 'queue_send_failed', 'save'));
	});

	it('writes no point for a successful save', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const metrics = fakeMetrics();
		const testEnv = { ...makeTestEnv().env, METRICS: metrics.dataset } as unknown as Env;

		const { res } = await postLinkWithCtx(testEnv, 'https://example.com/metrics-save-ok');

		expect(res.status).toBe(201);
		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it('writes no point for an existing done link saved again', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const metrics = fakeMetrics();
		const testEnv = { ...makeTestEnv().env, METRICS: metrics.dataset } as unknown as Env;
		const url = 'https://example.com/metrics-done-again';
		await insertLink('metrics-done-again-1', url, '2020-01-01T00:00:00.000Z');
		await env.DB.prepare("UPDATE links SET status = 'done' WHERE id = ?").bind('metrics-done-again-1').run();

		const { res } = await postLinkWithCtx(testEnv, url);

		expect(res.status).toBe(200);
		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it('writes no point when the queue send fails and marking the row failed fails too (the row did not change)', async () => {
		mockSiteverify(true);
		spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const metrics = fakeMetrics();
		const testEnv = { ...t.env, DB: updateFailingDb(), METRICS: metrics.dataset } as unknown as Env;

		const { res } = await postLinkWithCtx(testEnv, 'https://example.com/metrics-mark-failed-error');

		expect(res.status).toBe(201);
		expect(metrics.writeDataPoint).not.toHaveBeenCalled();
	});

	it('still answers 201 and logs metrics_failed when writeDataPoint throws', async () => {
		mockSiteverify(true);
		const spies = spyOnConsole();
		const t = makeTestEnv();
		t.send.mockRejectedValueOnce(new Error('queue down'));
		const metrics = fakeMetrics(new Error('analytics engine unavailable'));
		const testEnv = { ...t.env, METRICS: metrics.dataset } as unknown as Env;

		const { res } = await postLinkWithCtx(testEnv, 'https://example.com/metrics-write-throws');

		expect(res.status).toBe(201);
		expect((await res.json<{ link: Link }>()).link.status).toBe('failed');
		expect(allLoggedLines(spies).some((line) => line.event === 'metrics_failed')).toBe(true);
	});
});

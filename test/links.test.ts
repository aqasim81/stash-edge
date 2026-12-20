import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	IncomingRequest,
	type Link,
	callFetch,
	countLinks,
	expectOnlySiteverify,
	makeRefusingTestEnv,
	makeTestEnv,
	mockSiteverify,
	postLink,
} from './helpers';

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

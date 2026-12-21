import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncomingRequest, callFetch, insertLink, makeTestEnv, mockFetch, setLinkStatus, uniqueId } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** A few bytes that start like a JPEG file. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);

/** Stores a screenshot for `id` in the local R2 bucket, as the screenshot step does (no link row). */
async function putScreenshot(id: string, bytes: Uint8Array = JPEG): Promise<void> {
	await env.SCREENSHOTS.put(`screenshots/${id}.jpg`, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
}

/** Stores a screenshot for `id` and a `done` link row that points to it, as `mark done` leaves them. */
async function putDoneLink(id: string): Promise<void> {
	await putScreenshot(id);
	await insertLink(id, `https://example.com/${id}`);
	await env.DB.prepare("UPDATE links SET status = 'done', screenshot_key = ? WHERE id = ?").bind(`screenshots/${id}.jpg`, id).run();
}

/**
 * A test env whose SCREENSHOTS binding is the real local bucket, with `get` and `head` recorded, so a test can see
 * whether the route reached R2 at all.
 */
function envWithBucketSpy(): { testEnv: Env; get: ReturnType<typeof vi.fn>; head: ReturnType<typeof vi.fn> } {
	const real = env.SCREENSHOTS;
	const get = vi.fn((key: string, options?: R2GetOptions) => real.get(key, options));
	const head = vi.fn((key: string) => real.head(key));
	const bucket = { ...real, get, head, put: real.put.bind(real), list: real.list.bind(real), delete: real.delete.bind(real) };
	return { testEnv: { ...makeTestEnv().env, SCREENSHOTS: bucket }, get, head };
}

/** Sends a request to the worker for a path under https://stash.test. */
function request(testEnv: Env, path: string, method = 'GET'): Promise<Response> {
	return callFetch(new IncomingRequest(`https://stash.test${path}`, { method }), testEnv);
}

describe('GET /api/screenshots/:id', () => {
	it('serves the stored image with 200, image/jpeg, an etag, private caching, nosniff and the same bytes', async () => {
		const fetchSpy = mockFetch();
		const id = uniqueId();
		await putDoneLink(id);

		const res = await request(makeTestEnv().env, `/api/screenshots/${id}`);

		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('image/jpeg');
		expect(res.headers.get('etag')).toBeTruthy();
		expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(JPEG));
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('gives 404 { error: not_found } for a UUID without a screenshot', async () => {
		const fetchSpy = mockFetch();

		const res = await request(makeTestEnv().env, `/api/screenshots/${uniqueId()}`);

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found' });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it.each([
		['no link row', async (id: string) => putScreenshot(id)],
		[
			'a failed link row (screenshot_key NULL)',
			async (id: string) => {
				await putScreenshot(id);
				await insertLink(id, `https://example.com/${id}`);
				await setLinkStatus(id, 'failed');
			},
		],
	])('gives 404 for a stored screenshot with %s', async (_label, setUp) => {
		const id = uniqueId();
		await setUp(id);

		const res = await request(makeTestEnv().env, `/api/screenshots/${id}`);

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found' });
	});

	it('gives 404 for an id that is not a UUID, without reaching R2, even when such a key exists', async () => {
		await env.SCREENSHOTS.put('screenshots/not-a-uuid.jpg', JPEG, { httpMetadata: { contentType: 'image/jpeg' } });
		const { testEnv, get, head } = envWithBucketSpy();

		const res = await request(testEnv, '/api/screenshots/not-a-uuid');

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found' });
		expect(get).not.toHaveBeenCalled();
		expect(head).not.toHaveBeenCalled();
	});

	it.each([
		['an encoded ../', (id: string) => `/api/screenshots/..%2F${id}`],
		['an encoded slash', (id: string) => `/api/screenshots/${id}%2Fx`],
		['a .jpg suffix', (id: string) => `/api/screenshots/${id}.jpg`],
		['a path below the id', (id: string) => `/api/screenshots/${id}/x`],
		['the path ../x', () => `/api/screenshots/..%2Fx`],
	])('gives 404 for %s, without reaching R2', async (_label, path) => {
		const id = uniqueId();
		await putScreenshot(id);
		const { testEnv, get, head } = envWithBucketSpy();

		const res = await request(testEnv, path(id));

		expect(res.status).toBe(404);
		await res.body?.cancel();
		expect(get).not.toHaveBeenCalled();
		expect(head).not.toHaveBeenCalled();
	});

	it('gives 404 for POST /api/screenshots/<uuid>', async () => {
		const id = uniqueId();
		await putScreenshot(id);

		const res = await request(makeTestEnv().env, `/api/screenshots/${id}`, 'POST');

		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found' });
	});
});

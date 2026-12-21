import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PAGE_BYTES, assertFetchable, extractTitle, fetchPage, isBlockedHost } from '../src/fetch-page';
import { type FakePage, fetchedRedirectModes, fetchedUrls, mockFetch } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Fetches a page (SSRF-checked, at most 512 KB) and returns its `<title>`, as the fallback page step does. */
async function titleOf(url: string): Promise<string | null> {
	return extractTitle((await fetchPage(url)).html);
}

/** Waits for a promise that must reject and returns what it rejected with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (e) {
		return e as Error;
	}
	throw new Error('expected the promise to reject');
}

/** A fake page that redirects to `location`. */
function redirectTo(location: string, status = 302): FakePage {
	return { status, headers: { location } };
}

/** A small HTML page with a `<title>`. */
function htmlPage(title: string): FakePage {
	return { headers: { 'content-type': 'text/html' }, body: `<html><head><title>${title}</title></head><body>hi</body></html>` };
}

const ONE_MB = 1024 * 1024;
const CHUNK = 64 * 1024;

/** What a streamed test page saw: how often `pull` ran and whether the reader cancelled it. */
type StreamStats = { pulls: number; cancelled: boolean };

/**
 * A 1 MB HTML body streamed in 64 KB chunks of `a`, with `<title>` + `title` + `</title>` at byte `titleAt`.
 * Each chunk is made in `pull()` and the queue holds none ahead (`highWaterMark: 0`), so a chunk is handed out only when read.
 */
function bigPage(titleAt: number, title: string): { page: FakePage; stats: StreamStats } {
	const tag = new TextEncoder().encode(`<title>${title}</title>`);
	const stats: StreamStats = { pulls: 0, cancelled: false };
	let offset = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				stats.pulls++;
				if (offset >= ONE_MB) {
					controller.close();
					return;
				}
				const chunk = new Uint8Array(CHUNK).fill(0x61);
				for (let i = 0; i < tag.length; i++) {
					const pos = titleAt + i - offset;
					if (pos >= 0 && pos < CHUNK) chunk[pos] = tag[i];
				}
				offset += CHUNK;
				controller.enqueue(chunk);
			},
			cancel() {
				stats.cancelled = true;
			},
		},
		new CountQueuingStrategy({ highWaterMark: 0 }),
	);
	return { page: { headers: { 'content-type': 'text/html' }, body }, stats };
}

describe('isBlockedHost()', () => {
	it.each([
		'localhost',
		'a.localhost',
		'localhost.',
		'127.0.0.1',
		'10.1.2.3',
		'172.16.0.1',
		'192.168.1.1',
		'169.254.169.254',
		'100.64.0.1',
		'0.0.0.0',
		'198.18.0.1',
		'224.0.0.1',
		'255.255.255.255',
		'[::1]',
		'[fe80::1]',
		'[fd00::1]',
		'[::ffff:7f00:1]',
		'[::ffff:a9fe:a9fe]',
		'[64:ff9b::a00:1]',
		'[2002:7f00:1::1]',
		'[2001:0:4136:e378::1]',
		'[2001:db8::1]',
		'[fec0::1]',
		'[64:ff9b:1::a00:1]',
		'[::ffff:0:7f00:1]',
		'192.0.0.1',
		'192.0.2.1',
		'198.51.100.1',
		'203.0.113.1',
	])('blocks %s', (hostname) => {
		expect(isBlockedHost(hostname)).toBe(true);
	});

	it.each([
		'example.com',
		'8.8.8.8',
		'172.32.0.1',
		'[2606:4700::1111]',
		'[2001:4860:4860::8888]',
		'[64:ff9b::808:808]',
		'[::ffff:808:808]',
		'192.0.3.1',
		'203.0.114.1',
	])('allows %s', (hostname) => {
		expect(isBlockedHost(hostname)).toBe(false);
	});
});

describe('isBlockedHost() documented limit: names are not resolved', () => {
	it.each(['internal.example.com', '127.0.0.1.nip.io'])(
		'allows the DNS name %s (even one that resolves to a private address)',
		(hostname) => {
			expect(isBlockedHost(hostname)).toBe(false);
		},
	);

	it('fetches https://127.0.0.1.nip.io/ once and returns its title (the deployed runtime, not this check, refuses it)', async () => {
		const fetchSpy = mockFetch('pass', { 'https://127.0.0.1.nip.io/': htmlPage('Nip') });

		expect(await titleOf('https://127.0.0.1.nip.io/')).toBe('Nip');
		expect(fetchedUrls(fetchSpy)).toEqual(['https://127.0.0.1.nip.io/']);
	});
});

describe('fetchPage() + extractTitle() SSRF protection', () => {
	it.each([
		'http://2130706433/',
		'http://[::ffff:127.0.0.1]/',
		'http://127.0.0.1/',
		'http://localhost/',
		'http://169.254.169.254/latest/meta-data/',
	])('refuses %s with a NonRetryableError, without any fetch', async (url) => {
		const fetchSpy = mockFetch();

		const error = await rejection(titleOf(url));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('refuses a redirect to the metadata address after exactly one fetch', async () => {
		const fetchSpy = mockFetch('pass', { 'https://example.com/redir-meta': redirectTo('http://169.254.169.254/') });

		const error = await rejection(titleOf('https://example.com/redir-meta'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/redir-meta']);
	});

	it('follows redirects itself (redirect: manual), so the runtime never follows one unchecked', async () => {
		const fetchSpy = mockFetch('pass', {
			'https://example.com/manual/start': redirectTo('https://example.com/manual/end'),
			'https://example.com/manual/end': htmlPage('Manual'),
		});

		expect(await titleOf('https://example.com/manual/start')).toBe('Manual');
		expect(fetchedRedirectModes(fetchSpy)).toEqual(['manual', 'manual']);
	});

	it('refuses a redirect to an ftp: URL without fetching it', async () => {
		const fetchSpy = mockFetch('pass', { 'https://example.com/redir-ftp': redirectTo('ftp://example.com/file.txt', 301) });

		await rejection(titleOf('https://example.com/redir-ftp'));

		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/redir-ftp']);
	});

	it('refuses a malformed redirect Location with bad_redirect after exactly one fetch', async () => {
		const fetchSpy = mockFetch('pass', { 'https://example.com/redir-bad': redirectTo('http://[') });

		const error = await rejection(titleOf('https://example.com/redir-bad'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('bad_redirect');
		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/redir-bad']);
	});

	it('stops after 5 redirects: a 6th redirect fails with too_many_redirects', async () => {
		const pages: Record<string, FakePage> = {};
		for (let i = 0; i < 7; i++) pages[`https://example.com/hop/${i}`] = redirectTo(`https://example.com/hop/${i + 1}`);
		const fetchSpy = mockFetch('pass', pages);

		const error = await rejection(titleOf('https://example.com/hop/0'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('too_many_redirects');
		expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(6);
	});

	it('follows 5 redirects and returns the title of the page at the end', async () => {
		const pages: Record<string, FakePage> = { 'https://example.com/five/5': htmlPage('Five hops') };
		for (let i = 0; i < 5; i++) pages[`https://example.com/five/${i}`] = redirectTo(`https://example.com/five/${i + 1}`);
		const fetchSpy = mockFetch('pass', pages);

		expect(await titleOf('https://example.com/five/0')).toBe('Five hops');
		expect(fetchSpy).toHaveBeenCalledTimes(6);
	});

	it('follows a relative redirect to a public page and returns its title', async () => {
		const fetchSpy = mockFetch('pass', {
			'https://example.com/rel/start': redirectTo('/rel/end'),
			'https://example.com/rel/end': htmlPage('Relative'),
		});

		expect(await titleOf('https://example.com/rel/start')).toBe('Relative');
		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/rel/start', 'https://example.com/rel/end']);
	});
});

describe('fetchPage() status codes', () => {
	it('throws a NonRetryableError for a 4xx page', async () => {
		mockFetch('pass', { 'https://example.com/gone': { status: 404, body: 'not found' } });

		const error = await rejection(titleOf('https://example.com/gone'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('404');
	});

	it('throws a normal (retryable) Error for a 5xx page', async () => {
		mockFetch('pass', { 'https://example.com/down': { status: 503, body: 'down' } });

		const error = await rejection(titleOf('https://example.com/down'));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('503');
	});
});

describe('page size cap', () => {
	it('is 512 KB', () => {
		expect(MAX_PAGE_BYTES).toBe(512 * 1024);
	});

	it('reads at most 512 KB: a <title> after byte 600 000 of a 1 MB page is not found, and the body is cancelled', async () => {
		const { page, stats } = bigPage(600_000, 'Too far');
		mockFetch('pass', { 'https://example.com/big-far': page });

		expect(await titleOf('https://example.com/big-far')).toBeNull();
		expect(stats.pulls).toBeLessThanOrEqual(9);
		expect(stats.cancelled).toBe(true);
	});

	it('returns a <title> from the first 1 KB of a 1 MB page', async () => {
		const { page } = bigPage(100, 'Near the top');
		mockFetch('pass', { 'https://example.com/big-near': page });

		expect(await titleOf('https://example.com/big-near')).toBe('Near the top');
	});

	it('fetchPage returns no more than MAX_PAGE_BYTES of text from a 1 MB page', async () => {
		const { page, stats } = bigPage(100, 'Near the top');
		mockFetch('pass', { 'https://example.com/big-text': page });

		const { html: text } = await fetchPage('https://example.com/big-text');

		expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(MAX_PAGE_BYTES);
		expect(text).toContain('<title>Near the top</title>');
		expect(stats.cancelled).toBe(true);
	});

	it('fetchPage returns the whole text of a small page as html, and its URL as finalUrl', async () => {
		mockFetch('pass', { 'https://example.com/small': htmlPage('Small') });

		expect(await fetchPage('https://example.com/small')).toEqual({
			html: '<html><head><title>Small</title></head><body>hi</body></html>',
			finalUrl: 'https://example.com/small',
		});
	});
});

describe('fetchPage() finalUrl: the last hop after redirects', () => {
	it('returns the URL of the page at the end of a redirect', async () => {
		mockFetch('pass', {
			'https://example.com/final/start': redirectTo('https://example.org/final/end'),
			'https://example.org/final/end': htmlPage('End'),
		});

		const page = await fetchPage('https://example.com/final/start');

		expect(page.finalUrl).toBe('https://example.org/final/end');
		expect(extractTitle(page.html)).toBe('End');
	});

	it('resolves a relative redirect into an absolute finalUrl', async () => {
		mockFetch('pass', {
			'https://example.com/final-rel/start': redirectTo('/final-rel/end'),
			'https://example.com/final-rel/end': htmlPage('Relative end'),
		});

		expect((await fetchPage('https://example.com/final-rel/start')).finalUrl).toBe('https://example.com/final-rel/end');
	});

	it('returns the fifth hop after 5 redirects', async () => {
		const pages: Record<string, FakePage> = { 'https://example.com/final-five/5': htmlPage('Five') };
		for (let i = 0; i < 5; i++) pages[`https://example.com/final-five/${i}`] = redirectTo(`https://example.com/final-five/${i + 1}`);
		mockFetch('pass', pages);

		expect((await fetchPage('https://example.com/final-five/0')).finalUrl).toBe('https://example.com/final-five/5');
	});
});

describe('extractTitle()', () => {
	it('returns the <title> text', () => {
		expect(extractTitle('<html><head><title>Hello</title></head></html>')).toBe('Hello');
	});

	it('gives null for a page without a <title>', () => {
		expect(extractTitle('<html><head></head><body><h1>No title</h1></body></html>')).toBeNull();
		expect(extractTitle('')).toBeNull();
	});

	it('trims whitespace around the title', () => {
		expect(extractTitle('<title>\n   Spaced out \t</title>')).toBe('Spaced out');
	});

	it('cuts a title longer than 200 characters to 200', () => {
		expect(extractTitle(`<title>${'x'.repeat(300)}</title>`)).toBe('x'.repeat(200));
	});

	it('reads a <title> with attributes and in upper case', () => {
		expect(extractTitle('<TITLE lang="en">Upper</TITLE>')).toBe('Upper');
	});
});

describe('assertFetchable()', () => {
	it('accepts a public https URL', () => {
		expect(() => assertFetchable(new URL('https://example.com/page'))).not.toThrow();
	});

	it.each(['http://127.0.0.1/', 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/'])(
		'refuses %s with NonRetryableError blocked_address',
		(url) => {
			let error: unknown;
			try {
				assertFetchable(new URL(url));
			} catch (e) {
				error = e;
			}
			expect(error).toBeInstanceOf(NonRetryableError);
			expect((error as Error).message).toContain('blocked_address');
		},
	);

	it.each(['ftp://example.com/file', 'file:///etc/passwd', 'javascript:alert(1)'])(
		'refuses %s with NonRetryableError blocked_protocol',
		(url) => {
			let error: unknown;
			try {
				assertFetchable(new URL(url));
			} catch (e) {
				error = e;
			}
			expect(error).toBeInstanceOf(NonRetryableError);
			expect((error as Error).message).toContain('blocked_protocol');
		},
	);
});

describe('fetchPage(url, checkHost): every hop is checked before it is fetched (#48)', () => {
	/** A `checkHost` that records each hostname with the number of fetches made so far, after a short await. */
	function recordingCheck(fetchSpy: ReturnType<typeof mockFetch>, refuse?: string) {
		const seen: [hostname: string, fetchesBefore: number][] = [];
		const checkHost = vi.fn(async (hostname: string) => {
			await new Promise((r) => setTimeout(r, 5));
			seen.push([hostname, fetchSpy.mock.calls.length]);
			if (hostname === refuse) throw new NonRetryableError(`blocked_address: ${hostname} resolves to 127.0.0.1`);
		});
		return { seen, checkHost };
	}

	it('calls checkHost with the start host and the redirect host, each before (and awaited before) that hop is fetched', async () => {
		const fetchSpy = mockFetch('pass', {
			'https://start.example/go': redirectTo('https://target.example/page'),
			'https://target.example/page': htmlPage('Target'),
		});
		const { seen, checkHost } = recordingCheck(fetchSpy);

		const { html, finalUrl } = await fetchPage('https://start.example/go', checkHost);

		expect(extractTitle(html)).toBe('Target');
		expect(finalUrl).toBe('https://target.example/page');
		expect(seen).toEqual([
			['start.example', 0],
			['target.example', 1],
		]);
		expect(fetchedUrls(fetchSpy)).toEqual(['https://start.example/go', 'https://target.example/page']);
	});

	it('a checkHost that throws for the start host stops it with that error and no fetch', async () => {
		const fetchSpy = mockFetch('pass', { 'https://127.0.0.1.nip.io/': htmlPage('Nip') });
		const { checkHost } = recordingCheck(fetchSpy, '127.0.0.1.nip.io');

		const error = await rejection(fetchPage('https://127.0.0.1.nip.io/', checkHost));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toBe('blocked_address: 127.0.0.1.nip.io resolves to 127.0.0.1');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('a checkHost that throws for the redirect host stops it after the first fetch, before the second', async () => {
		const fetchSpy = mockFetch('pass', {
			'https://start.example/go': redirectTo('https://internal.example/admin'),
			'https://internal.example/admin': htmlPage('Admin'),
		});
		const { seen, checkHost } = recordingCheck(fetchSpy, 'internal.example');

		const error = await rejection(fetchPage('https://start.example/go', checkHost));

		expect(error.message).toContain('blocked_address: internal.example');
		expect(seen.map(([host]) => host)).toEqual(['start.example', 'internal.example']);
		expect(fetchedUrls(fetchSpy)).toEqual(['https://start.example/go']);
	});

	it('runs assertFetchable first: a private IP literal is refused without calling checkHost', async () => {
		const fetchSpy = mockFetch();
		const { checkHost } = recordingCheck(fetchSpy);

		const error = await rejection(fetchPage('http://127.0.0.1/', checkHost));

		expect(error.message).toContain('blocked_address');
		expect(checkHost).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('without checkHost the fetch calls are as before: one per hop, nothing else', async () => {
		const fetchSpy = mockFetch('pass', {
			'https://start.example/go': redirectTo('https://target.example/page'),
			'https://target.example/page': htmlPage('Target'),
		});

		expect(extractTitle((await fetchPage('https://start.example/go')).html)).toBe('Target');
		expect(fetchedUrls(fetchSpy)).toEqual(['https://start.example/go', 'https://target.example/page']);
	});
});

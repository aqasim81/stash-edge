import { env } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserRunError, pageKey, pageText, readPage, screenshotKey, takeScreenshot } from '../src/browser-run';
import { allLoggedLines, fakeBrowser, listKeys, mockFetch, readStored, spyOnConsole, uniqueId } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Waits for a promise that must reject and returns what it rejected with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (e) {
		return e as Error;
	}
	throw new Error('expected the promise to reject');
}

/** A few bytes that start like a JPEG file. */
function jpegBytes(fill = 1): Uint8Array {
	const bytes = new Uint8Array(64).fill(fill);
	bytes.set([0xff, 0xd8, 0xff, 0xe0]);
	return bytes;
}

/** The R2 bucket the tests write to (Miniflare's local R2). */
const bucket = (): R2Bucket => env.SCREENSHOTS;

describe('screenshotKey() and pageKey()', () => {
	it('gives screenshots/<id>.jpg and pages/<id>.md', () => {
		expect(screenshotKey('abc')).toBe('screenshots/abc.jpg');
		expect(pageKey('abc')).toBe('pages/abc.md');
	});
});

describe('takeScreenshot()', () => {
	it('calls the screenshot quick action with the URL and a JPEG screenshot option', async () => {
		const fetchSpy = mockFetch();
		const id = uniqueId();
		const { browser, quickAction } = fakeBrowser({ screenshot: { image: jpegBytes() } });

		await takeScreenshot(browser, bucket(), id, 'https://example.com/shot');

		expect(quickAction).toHaveBeenCalledTimes(1);
		const [action, options] = quickAction.mock.calls[0];
		expect(action).toBe('screenshot');
		expect(options.url).toBe('https://example.com/shot');
		expect(options.screenshotOptions).toEqual(expect.objectContaining({ type: 'jpeg' }));
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('sends the URL it is given (the checked final URL of read page) as url, not another one', async () => {
		const id = uniqueId();
		const { browser, quickAction } = fakeBrowser({ screenshot: { image: jpegBytes() } });

		await takeScreenshot(browser, bucket(), id, 'https://example.org/final');

		expect(quickAction).toHaveBeenCalledTimes(1);
		expect(quickAction.mock.calls[0][1].url).toBe('https://example.org/final');
	});

	it('stores the bytes at screenshots/<id>.jpg as image/jpeg and returns exactly that key', async () => {
		const id = uniqueId();
		const bytes = jpegBytes(7);
		const { browser } = fakeBrowser({ screenshot: { image: bytes } });

		const key = await takeScreenshot(browser, bucket(), id, 'https://example.com/stored');

		expect(typeof key).toBe('string');
		expect(key).toBe(`screenshots/${id}.jpg`);
		const stored = await readStored(bucket(), `screenshots/${id}.jpg`);
		expect(stored).not.toBeNull();
		expect(stored?.contentType).toBe('image/jpeg');
		expect(Array.from(stored?.bytes ?? [])).toEqual(Array.from(bytes));
	});

	it('is safe to repeat: a second call overwrites the same key, leaving one object', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ screenshot: [{ image: jpegBytes(1) }, { image: jpegBytes(2) }] });

		const first = await takeScreenshot(browser, bucket(), id, 'https://example.com/again');
		const second = await takeScreenshot(browser, bucket(), id, 'https://example.com/again');

		expect(second).toBe(first);
		expect(await listKeys(bucket(), `screenshots/${id}`)).toEqual([`screenshots/${id}.jpg`]);
		const stored = await readStored(bucket(), first);
		expect(Array.from(stored?.bytes ?? [])).toEqual(Array.from(jpegBytes(2)));
	});

	it('logs screenshot_saved with the linkId and the size', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		const { browser } = fakeBrowser({ screenshot: { image: jpegBytes() } });

		await takeScreenshot(browser, bucket(), id, 'https://example.com/logged');

		const saved = allLoggedLines(spies).filter((line) => line.event === 'screenshot_saved');
		expect(saved).toHaveLength(1);
		expect(saved[0].linkId).toBe(id);
		expect(saved[0].bytes).toBe(64);
	});

	it('throws for a 200 answer that is image/png, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ screenshot: { image: jpegBytes(), contentType: 'image/png' } });

		const error = await rejection(takeScreenshot(browser, bucket(), id, 'https://example.com/png'));

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toContain('browser_run_bad_content_type');
		expect(await listKeys(bucket(), `screenshots/${id}`)).toEqual([]);
	});

	it('throws a retryable browser_run_429 error for a rate limited answer, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ screenshot: { status: 429, errors: [{ code: 2001, message: 'Rate limit exceeded' }] } });

		const error = await rejection(takeScreenshot(browser, bucket(), id, 'https://example.com/limited'));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_429')).toBe(true);
		expect(await listKeys(bucket(), `screenshots/${id}`)).toEqual([]);
	});

	it('throws a NonRetryableError browser_run_422 when the site cannot be rendered', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ screenshot: { status: 422, errors: [{ code: 2003, message: 'Navigation timeout' }] } });

		const error = await rejection(takeScreenshot(browser, bucket(), id, 'https://example.com/slow'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_422')).toBe(true);
	});

	it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'ftp://example.com/file'])(
		'refuses %s with a NonRetryableError and never calls quickAction',
		async (url) => {
			const id = uniqueId();
			const { browser, quickAction } = fakeBrowser({ screenshot: { image: jpegBytes() } });

			const error = await rejection(takeScreenshot(browser, bucket(), id, url));

			expect(error).toBeInstanceOf(NonRetryableError);
			expect(error.message).toMatch(/blocked_(address|protocol)/);
			expect(quickAction).not.toHaveBeenCalled();
			expect(await listKeys(bucket(), `screenshots/${id}`)).toEqual([]);
		},
	);
});

describe('readPage()', () => {
	it('calls the markdown quick action with the URL', async () => {
		const fetchSpy = mockFetch();
		const id = uniqueId();
		const { browser, quickAction } = fakeBrowser({
			markdown: { markdown: '# Hello\n\nworld', meta: { status: 200, finalUrl: 'https://example.com/md' } },
		});

		await readPage(browser, bucket(), id, 'https://example.com/md');

		expect(quickAction).toHaveBeenCalledTimes(1);
		const [action, options] = quickAction.mock.calls[0];
		expect(action).toBe('markdown');
		expect(options).toEqual(expect.objectContaining({ url: 'https://example.com/md' }));
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('stores the full Markdown at pages/<id>.md as text/markdown and returns the title from meta.title', async () => {
		const id = uniqueId();
		const markdown = '---\ntitle: Front title\n---\n\n# Heading\n\nBody text.';
		const { browser } = fakeBrowser({
			markdown: { markdown, meta: { status: 200, title: 'Meta title', finalUrl: 'https://example.com/full' } },
		});

		const result = await readPage(browser, bucket(), id, 'https://example.com/full');

		const stored = await readStored(bucket(), `pages/${id}.md`);
		expect(stored?.text).toBe(markdown);
		expect(stored?.contentType).toMatch(/^text\/markdown/);
		expect(result.title).toBe('Meta title');
		expect(result.text).toContain('Body text.');
	});

	it('takes the title from the frontmatter when meta has none', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: '---\ntitle: Front title\n---\n\n# Heading\n\nBody.', meta: { finalUrl: 'https://example.com/front' } },
		});

		expect((await readPage(browser, bucket(), id, 'https://example.com/front')).title).toBe('Front title');
	});

	it('takes the title from the first # heading when there is no meta.title and no frontmatter', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: {
				markdown: 'Intro line\n\n# The heading\n\n## Second\n\nBody.',
				meta: { status: 200, finalUrl: 'https://example.com/heading' },
			},
		});

		expect((await readPage(browser, bucket(), id, 'https://example.com/heading')).title).toBe('The heading');
	});

	it('gives a null title when the page has none', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: 'Just some text.', meta: { status: 200, finalUrl: 'https://example.com/untitled' } },
		});

		expect((await readPage(browser, bucket(), id, 'https://example.com/untitled')).title).toBeNull();
	});

	it('returns text without the frontmatter, at most 8000 characters for a 200 000-character page, and stores it all', async () => {
		const id = uniqueId();
		const markdown = `---\ntitle: Long page\n---\n\n${'a'.repeat(200_000)}`;
		const { browser } = fakeBrowser({ markdown: { markdown, meta: { status: 200, finalUrl: 'https://example.com/long' } } });

		const result = await readPage(browser, bucket(), id, 'https://example.com/long');

		expect(result.text).not.toContain('title: Long page');
		expect(result.text.startsWith('---')).toBe(false);
		expect(result.text.length).toBeLessThanOrEqual(8000);
		expect(result.text.length).toBeGreaterThan(0);
		expect(JSON.stringify(result).length).toBeLessThan(16 * 1024);
		expect((await readStored(bucket(), `pages/${id}.md`))?.text).toBe(markdown);
	});

	it('cuts a title to 200 characters', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: 'Body.', meta: { status: 200, title: 'T'.repeat(500), finalUrl: 'https://example.com/long-title' } },
		});

		expect((await readPage(browser, bucket(), id, 'https://example.com/long-title')).title).toBe('T'.repeat(200));
	});

	it('is safe to repeat: a second call writes the same key, leaving one object', async () => {
		const id = uniqueId();
		const meta = { finalUrl: 'https://example.com/repeat' };
		const { browser } = fakeBrowser({
			markdown: [
				{ markdown: 'first', meta },
				{ markdown: 'second', meta },
			],
		});

		await readPage(browser, bucket(), id, 'https://example.com/repeat');
		await readPage(browser, bucket(), id, 'https://example.com/repeat');

		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([`pages/${id}.md`]);
		expect((await readStored(bucket(), `pages/${id}.md`))?.text).toBe('second');
	});

	it('logs page_saved with the linkId', async () => {
		const spies = spyOnConsole();
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { markdown: '# Logged\n\ntext', meta: { finalUrl: 'https://example.com/page-log' } } });

		await readPage(browser, bucket(), id, 'https://example.com/page-log');

		const saved = allLoggedLines(spies).filter((line) => line.event === 'page_saved');
		expect(saved).toHaveLength(1);
		expect(saved[0].linkId).toBe(id);
	});

	it.each([403, 404])('throws NonRetryableError("HTTP %i") when the site answered %i, and stores nothing', async (status) => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: '# Forbidden', meta: { status, title: 'Error page', finalUrl: 'https://example.com/no' } },
		});

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/no'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toBe(`HTTP ${status}`);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('throws a plain (retryable) Error "HTTP 502" when the site answered 502, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { markdown: 'Bad gateway', meta: { status: 502, finalUrl: 'https://example.com/502' } } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/502'));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message).toBe('HTTP 502');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it.each([
		['success: false', { json: { success: false, errors: [{ code: 2012, message: 'conversion failed' }] } }],
		['no string result', { json: { success: true, result: 42 } }],
		['a body that is not JSON', { text: '<html>oops</html>' }],
	] as const)('throws NonRetryableError browser_run_bad_reply for a 200 with %s, and stores nothing', async (_label, answer) => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: answer });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/bad-reply'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_bad_reply')).toBe(true);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('throws NonRetryableError browser_run_422 when Browser Run cannot convert the page', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { status: 422, errors: [{ code: 2012, message: 'HTML to Markdown failed' }] } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/422'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_422')).toBe(true);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('throws a retryable browser_run_503 error when Browser Run is unavailable', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { status: 503 } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/503'));

		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_503')).toBe(true);
	});

	it('refuses a page whose redirects ended on a blocked host (meta.finalUrl), and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { markdown: '# Internal', meta: { status: 200, finalUrl: 'http://127.0.0.1/admin' } } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/redirects'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toMatch(/blocked_address/);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it.each(['screenshot', 'markdown'] as const)(
		'turns an exception from the binding (%s) into a retryable browser_run_unavailable error',
		async (action) => {
			const id = uniqueId();
			const { browser } = fakeBrowser({ [action]: { throws: new Error('Network connection lost.') } });
			const url = 'https://example.com/lost';

			const run = action === 'screenshot' ? takeScreenshot(browser, bucket(), id, url) : readPage(browser, bucket(), id, url);
			const error = await rejection(run);

			expect(error).not.toBeInstanceOf(NonRetryableError);
			expect(error.message).toBe('browser_run_unavailable: Network connection lost.');
		},
	);

	it('returns finalUrl from meta.finalUrl (the page after its redirects)', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: '# Moved\n\nbody', meta: { status: 200, finalUrl: 'https://example.org/final' } },
		});

		const result = await readPage(browser, bucket(), id, 'https://example.com/start');

		expect(result.finalUrl).toBe('https://example.org/final');
		expect(result.title).toBe('Moved');
		expect(result.text).toContain('body');
	});

	it.each([
		['meta without finalUrl', { markdown: '# No final', meta: { status: 200, title: 'No final' } }],
		['no meta at all', { markdown: '# No meta' }],
	] as const)(
		'throws NonRetryableError "browser_run_bad_reply: no finalUrl" for a reply with %s, and stores nothing',
		async (_label, answer) => {
			const id = uniqueId();
			const { browser } = fakeBrowser({ markdown: answer });

			const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/no-final-url'));

			expect(error).toBeInstanceOf(NonRetryableError);
			expect(error.message).toBe('browser_run_bad_reply: no finalUrl');
			expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
		},
	);

	it('refuses a page whose redirectChain went through http://10.0.0.1/ even though finalUrl is public, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: {
				markdown: '# Laundered',
				meta: {
					status: 200,
					finalUrl: 'https://example.com/landing',
					redirectChain: [
						{ url: 'https://example.com/hop', status: 302 },
						{ url: 'http://10.0.0.1/', status: 302 },
						{ url: 'https://example.com/landing', status: 200 },
					],
				},
			},
		});

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/hop'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toMatch(/blocked_address/);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('accepts a redirectChain of public hops', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: {
				markdown: '# Public hops',
				meta: {
					status: 200,
					finalUrl: 'https://example.org/end',
					redirectChain: [
						{ url: 'https://example.com/start', status: 301 },
						{ url: 'https://example.org/end', status: 200 },
					],
				},
			},
		});

		const result = await readPage(browser, bucket(), id, 'https://example.com/start');

		expect(result.finalUrl).toBe('https://example.org/end');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([`pages/${id}.md`]);
	});

	it('accepts a page whose redirects ended on a public URL (meta.finalUrl)', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: '# Final page\n\nbody', meta: { status: 200, finalUrl: 'https://example.com/final' } },
		});

		const result = await readPage(browser, bucket(), id, 'https://example.com/redirects-public');

		expect(result.title).toBe('Final page');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([`pages/${id}.md`]);
	});

	it('throws NonRetryableError browser_run_bad_reply when meta.finalUrl is not a URL, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { markdown: '# Hi', meta: { status: 200, finalUrl: 'not a url' } } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/bad-final-url'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_bad_reply')).toBe(true);
		expect(await readStored(bucket(), `pages/${id}.md`)).toBeNull();
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it.each([
		['redirectChain: null', null],
		['redirectChain an object, not an array', { url: 'https://example.com/hop' }],
		['a null hop', [{ url: 'https://example.com/hop' }, null]],
		['a hop whose url is a number', [{ url: 42 }]],
	] as const)('throws NonRetryableError browser_run_bad_reply for a reply with %s, and stores nothing', async (_label, redirectChain) => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: { markdown: '# Odd chain', meta: { status: 200, finalUrl: 'https://example.com/odd-chain', redirectChain } },
		});

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/odd-chain'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_bad_reply')).toBe(true);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('skips a redirectChain hop without url and succeeds with a public finalUrl', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({
			markdown: {
				markdown: '# Hop without url',
				meta: {
					status: 200,
					finalUrl: 'https://example.org/end',
					redirectChain: [{ status: 301 }, { url: 'https://example.org/end', status: 200 }],
				},
			},
		});

		const result = await readPage(browser, bucket(), id, 'https://example.com/hop-without-url');

		expect(result.finalUrl).toBe('https://example.org/end');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([`pages/${id}.md`]);
	});

	it('throws NonRetryableError "browser_run_bad_reply: no finalUrl" when meta.finalUrl is not a string, and stores nothing', async () => {
		const id = uniqueId();
		const { browser } = fakeBrowser({ markdown: { markdown: '# Number', meta: { status: 200, finalUrl: 42 } } });

		const error = await rejection(readPage(browser, bucket(), id, 'https://example.com/number-final-url'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toBe('browser_run_bad_reply: no finalUrl');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it.each(['http://127.0.0.1/', 'http://localhost/', 'ftp://example.com/file'])(
		'refuses %s with a NonRetryableError and never calls quickAction',
		async (url) => {
			const id = uniqueId();
			const { browser, quickAction } = fakeBrowser({ markdown: { markdown: '# x' } });

			const error = await rejection(readPage(browser, bucket(), id, url));

			expect(error).toBeInstanceOf(NonRetryableError);
			expect(error.message).toMatch(/blocked_(address|protocol)/);
			expect(quickAction).not.toHaveBeenCalled();
			expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
		},
	);
});

describe('pageText()', () => {
	it('prefers the meta title over the frontmatter and the heading', () => {
		expect(pageText('---\ntitle: Front\n---\n\n# Heading\n\nbody', 'Meta').title).toBe('Meta');
	});

	it('uses the frontmatter title, then the first # heading, then null', () => {
		expect(pageText('---\ntitle: Front\n---\n\n# Heading\n\nbody', null).title).toBe('Front');
		expect(pageText('# Heading\n\nbody', undefined).title).toBe('Heading');
		expect(pageText('no title here', null).title).toBeNull();
	});

	it('trims the title and gives null for an empty one', () => {
		expect(pageText('body', '   Spaced   ').title).toBe('Spaced');
		expect(pageText('body', '   ').title).toBeNull();
	});

	it('drops the frontmatter from the text and keeps the rest', () => {
		const { text } = pageText('---\ntitle: Front\nurl: https://example.com/\n---\n\n# Heading\n\nbody text', null);

		expect(text).not.toContain('title: Front');
		expect(text).not.toContain('url: https://example.com/');
		expect(text).toContain('# Heading');
		expect(text).toContain('body text');
	});

	it('cuts the text to 8000 characters', () => {
		expect(pageText('b'.repeat(20_000), null).text.length).toBeLessThanOrEqual(8000);
		expect(pageText('short', null).text).toContain('short');
	});
});

describe('browserRunError()', () => {
	it.each([429, 503, 500])('gives a plain (retryable) Error with prefix browser_run_%i', async (status) => {
		const error = await browserRunError(Response.json({ success: false, errors: [{ code: 2001, message: 'busy' }] }, { status }));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith(`browser_run_${status}`)).toBe(true);
	});

	it.each([400, 422, 404])('gives a NonRetryableError with prefix browser_run_%i', async (status) => {
		const error = await browserRunError(Response.json({ success: false, errors: [{ code: 2012, message: 'nope' }] }, { status }));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith(`browser_run_${status}`)).toBe(true);
	});

	it('puts the first error message into the message', async () => {
		const error = await browserRunError(
			Response.json(
				{
					success: false,
					errors: [
						{ code: 2001, message: 'Rate limit exceeded' },
						{ code: 9, message: 'second' },
					],
				},
				{ status: 429 },
			),
		);

		expect(error.message).toBe('browser_run_429: Rate limit exceeded');
	});

	it('still gives a message for an error body that is not JSON', async () => {
		const error = await browserRunError(
			new Response('<html>Internal error</html>', { status: 500, headers: { 'content-type': 'text/html' } }),
		);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('browser_run_500')).toBe(true);
	});
});

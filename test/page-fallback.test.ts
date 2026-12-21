import { env } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertPage, fetchPageHtml } from '../src/page-fallback';
import { fakeAi, fetchedUrls, listKeys, mockFetch, readStored, uniqueId } from './helpers';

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

/** The R2 bucket the tests write to (Miniflare's local R2). */
const bucket = (): R2Bucket => env.SCREENSHOTS;

/** A small HTML page with a `<title>`. */
function html(title: string): string {
	return `<html><head><title>${title}</title></head><body><h1>Hello</h1><p>World</p></body></html>`;
}

describe('fetchPageHtml()', () => {
	it('stores the page HTML at pages/<id>.html as text/html and returns that key and the finalUrl', async () => {
		const id = uniqueId();
		const page = html('Fallback page');
		const fetchSpy = mockFetch('pass', { 'https://example.com/fallback': { headers: { 'content-type': 'text/html' }, body: page } });

		const result = await fetchPageHtml(bucket(), id, 'https://example.com/fallback');

		expect(result).toEqual({ key: `pages/${id}.html`, finalUrl: 'https://example.com/fallback' });
		const stored = await readStored(bucket(), `pages/${id}.html`);
		expect(stored?.text).toBe(page);
		expect(stored?.contentType).toMatch(/^text\/html/);
		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/fallback']);
	});

	it('is safe to repeat: the same key, one object', async () => {
		const id = uniqueId();
		mockFetch('pass', { 'https://example.com/fallback-again': { body: html('Again') } });

		const first = await fetchPageHtml(bucket(), id, 'https://example.com/fallback-again');
		const second = await fetchPageHtml(bucket(), id, 'https://example.com/fallback-again');

		expect(second).toEqual(first);
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([`pages/${id}.html`]);
	});

	it('returns the last hop after redirects as finalUrl', async () => {
		const id = uniqueId();
		mockFetch('pass', {
			'https://example.com/fallback-moved': { status: 301, headers: { location: 'https://example.org/fallback-landing' } },
			'https://example.org/fallback-landing': { headers: { 'content-type': 'text/html' }, body: html('Landing') },
		});

		const result = await fetchPageHtml(bucket(), id, 'https://example.com/fallback-moved');

		expect(result).toEqual({ key: `pages/${id}.html`, finalUrl: 'https://example.org/fallback-landing' });
		expect((await readStored(bucket(), `pages/${id}.html`))?.text).toBe(html('Landing'));
	});

	it('throws a NonRetryableError for a 404 page and stores nothing', async () => {
		const id = uniqueId();
		mockFetch('pass', { 'https://example.com/fallback-gone': { status: 404, body: 'not found' } });

		const error = await rejection(fetchPageHtml(bucket(), id, 'https://example.com/fallback-gone'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('404');
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});

	it('refuses a private address before any fetch', async () => {
		const id = uniqueId();
		const fetchSpy = mockFetch();

		const error = await rejection(fetchPageHtml(bucket(), id, 'http://127.0.0.1/'));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message).toContain('blocked_address');
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(await listKeys(bucket(), `pages/${id}`)).toEqual([]);
	});
});

describe('convertPage()', () => {
	it('calls toMarkdown with a text/html blob of the stored HTML', async () => {
		const fetchSpy = mockFetch();
		const id = uniqueId();
		const page = html('Converted');
		await bucket().put(`pages/${id}.html`, page, { httpMetadata: { contentType: 'text/html; charset=utf-8' } });
		const { ai, toMarkdown } = fakeAi({ markdown: '# Hello\n\nWorld' });

		await convertPage(ai, bucket(), id, `pages/${id}.html`);

		expect(toMarkdown).toHaveBeenCalledTimes(1);
		const [doc] = toMarkdown.mock.calls[0];
		expect(doc.blob.type).toMatch(/^text\/html/);
		expect(await doc.blob.text()).toBe(page);
		expect(typeof doc.name).toBe('string');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('stores the Markdown at pages/<id>.md and returns the <title> as title and the text', async () => {
		const id = uniqueId();
		await bucket().put(`pages/${id}.html`, html('  Page title  '));
		const markdown = '# Hello\n\nWorld of fallback text.';
		const { ai } = fakeAi({ markdown });

		const result = await convertPage(ai, bucket(), id, `pages/${id}.html`);

		expect(result.title).toBe('Page title');
		expect(result.text).toContain('World of fallback text.');
		const stored = await readStored(bucket(), `pages/${id}.md`);
		expect(stored?.text).toBe(markdown);
		expect(stored?.contentType).toMatch(/^text\/markdown/);
	});

	it('returns at most 8000 characters of text for a long page, well under 16 KB in all', async () => {
		const id = uniqueId();
		await bucket().put(`pages/${id}.html`, html('Long'));
		const { ai } = fakeAi({ markdown: 'x'.repeat(100_000) });

		const result = await convertPage(ai, bucket(), id, `pages/${id}.html`);

		expect(result.text.length).toBeLessThanOrEqual(8000);
		expect(JSON.stringify(result).length).toBeLessThan(16 * 1024);
		expect((await readStored(bucket(), `pages/${id}.md`))?.text.length).toBe(100_000);
	});

	it('throws NonRetryableError to_markdown_failed for format: error, and stores no Markdown', async () => {
		const id = uniqueId();
		await bucket().put(`pages/${id}.html`, html('Broken'));
		const { ai } = fakeAi({ error: 'unsupported document' });

		const error = await rejection(convertPage(ai, bucket(), id, `pages/${id}.html`));

		expect(error).toBeInstanceOf(NonRetryableError);
		expect(error.message.startsWith('to_markdown_failed')).toBe(true);
		expect(error.message).toContain('unsupported document');
		expect(await readStored(bucket(), `pages/${id}.md`)).toBeNull();
	});

	it('throws a retryable Error when the HTML object is missing, without calling toMarkdown', async () => {
		const id = uniqueId();
		const { ai, toMarkdown } = fakeAi({ markdown: '# never' });

		const error = await rejection(convertPage(ai, bucket(), id, `pages/${id}.html`));

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(NonRetryableError);
		expect(toMarkdown).not.toHaveBeenCalled();
		expect(await readStored(bucket(), `pages/${id}.md`)).toBeNull();
	});
});

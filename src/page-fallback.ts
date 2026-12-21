import { NonRetryableError } from 'cloudflare:workflows';
import { pageText, savePage, type PageText } from './browser-run';
import { extractTitle, fetchPage } from './fetch-page';

/** The R2 key of a link's page HTML, kept for the fallback conversion. */
export const htmlKey = (linkId: string): string => `pages/${linkId}.html`;

/**
 * Fallback step 1: fetches the page (SSRF check on every hop, at most 512 KB, 4xx not retried), saves the HTML at
 * `pages/<id>.html` and returns that key and the URL of the last hop. The HTML goes through R2, not step state, to
 * stay under the 1 MiB limit.
 */
export async function fetchPageHtml(bucket: R2Bucket, linkId: string, url: string): Promise<{ key: string; finalUrl: string }> {
	const { html, finalUrl } = await fetchPage(url);
	const key = htmlKey(linkId);
	await bucket.put(key, html, { httpMetadata: { contentType: 'text/html; charset=utf-8' } });
	return { key, finalUrl };
}

/**
 * Fallback step 2: reads the saved HTML, converts it with Workers AI `toMarkdown()`, saves the Markdown at
 * `pages/<id>.md` and returns the title (from `<title>`) and excerpt. A missing HTML object throws a plain Error (the
 * step retries); a conversion error throws a NonRetryableError.
 */
export async function convertPage(ai: Ai, bucket: R2Bucket, linkId: string, key: string): Promise<PageText> {
	const object = await bucket.get(key);
	if (!object) throw new Error(`page_html_missing: ${key}`);
	const html = await object.text();

	const converted = await ai.toMarkdown({ name: 'page.html', blob: new Blob([html], { type: 'text/html' }) });
	if (converted.format === 'error') throw new NonRetryableError(`to_markdown_failed: ${converted.error}`);

	await savePage(bucket, linkId, converted.data);
	return pageText(converted.data, extractTitle(html));
}

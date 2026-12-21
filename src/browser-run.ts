import { NonRetryableError } from 'cloudflare:workflows';
import { assertFetchable, cleanTitle } from './fetch-page';
import { log } from './log';

/** The title and a short excerpt of a page, as a Workflow step returns them (a few KB at most). */
export type PageText = { title: string | null; text: string };

/** The most characters of page Markdown a step returns; the full page stays in R2. */
export const MAX_TEXT_CHARS = 8000;

/** Navigation options for both quick actions: wait for `load`, at most 30 s. */
const GOTO_OPTIONS = { waitUntil: 'load', timeout: 30000 } as const;

/** The R2 key of a link's screenshot. */
export const screenshotKey = (linkId: string): string => `screenshots/${linkId}.jpg`;

/** The R2 key of a link's page Markdown. */
export const pageKey = (linkId: string): string => `pages/${linkId}.md`;

/** Saves a link's page Markdown at `pages/<id>.md`. */
export async function savePage(bucket: R2Bucket, linkId: string, markdown: string): Promise<void> {
	await bucket.put(pageKey(linkId), markdown, { httpMetadata: { contentType: 'text/markdown; charset=utf-8' } });
}

/**
 * Takes a 1280x800 JPEG screenshot of the page with Browser Run, saves it at `screenshots/<id>.jpg` and returns that
 * key. A blocked URL or an answer that is not a JPEG throws a NonRetryableError; Browser Run errors throw
 * `browserRunError`.
 */
export async function takeScreenshot(browser: BrowserRun, bucket: R2Bucket, linkId: string, url: string): Promise<string> {
	assertFetchable(new URL(url));
	const res = await callBrowserRun(() =>
		browser.quickAction('screenshot', {
			url,
			viewport: { width: 1280, height: 800 },
			gotoOptions: GOTO_OPTIONS,
			screenshotOptions: { type: 'jpeg', quality: 70 },
		}),
	);
	if (!res.ok) throw await browserRunError(res);
	const type = res.headers.get('content-type') ?? '';
	if (!type.startsWith('image/jpeg')) {
		await res.body?.cancel();
		throw new NonRetryableError(`browser_run_bad_content_type: ${type}`);
	}

	const image = await res.arrayBuffer();
	const key = screenshotKey(linkId);
	await bucket.put(key, image, { httpMetadata: { contentType: 'image/jpeg' } });
	log('info', 'screenshot_saved', { linkId, bytes: image.byteLength, browserMs: browserMs(res) });
	return key;
}

/** A page's title and excerpt, and the URL that served it after any redirects (checked). */
export type PageRead = PageText & { finalUrl: string };

/** The JSON a successful `markdown` quick action returns (`meta` may be missing). */
type MarkdownReply = {
	success?: boolean;
	result?: unknown;
	meta?: { status?: number; title?: string; finalUrl?: unknown; redirectChain?: unknown };
};

/**
 * The hop URLs of `meta.redirectChain` (a hop without `url` is skipped); a chain or hop of another shape throws
 * NonRetryableError `browser_run_bad_reply`, so the fallback runs.
 */
function redirectHops(redirectChain: unknown): string[] {
	if (redirectChain === undefined) return [];
	if (!Array.isArray(redirectChain)) throw new NonRetryableError('browser_run_bad_reply: bad redirectChain');
	return redirectChain.flatMap((hop: unknown) => {
		if (typeof hop !== 'object' || hop === null) throw new NonRetryableError('browser_run_bad_reply: bad redirectChain');
		const hopUrl = (hop as { url?: unknown }).url;
		if (hopUrl === undefined) return [];
		if (typeof hopUrl !== 'string') throw new NonRetryableError('browser_run_bad_reply: bad redirectChain');
		return [hopUrl];
	});
}

/**
 * Reads the page as Markdown with Browser Run, saves the full Markdown at `pages/<id>.md` and returns its title,
 * excerpt and final URL. A site answer of 4xx throws NonRetryableError `HTTP <status>`, 5xx a plain Error (the step
 * retries). A reply Browser Run could not make, or one without `meta.finalUrl`, throws an error whose message starts
 * with `browser_run_`, so the fallback runs. A final URL or redirect hop on a blocked host throws `blocked_address`.
 */
export async function readPage(browser: BrowserRun, bucket: R2Bucket, linkId: string, url: string): Promise<PageRead> {
	assertFetchable(new URL(url));
	const res = await callBrowserRun(() => browser.quickAction('markdown', { url, gotoOptions: GOTO_OPTIONS }));
	if (!res.ok) throw await browserRunError(res);

	const reply = await res.json<MarkdownReply>().catch(() => null);
	if (!reply) throw new NonRetryableError('browser_run_bad_reply: not JSON');
	if (reply.success === false) throw new NonRetryableError('browser_run_bad_reply: success false');
	if (typeof reply.result !== 'string') throw new NonRetryableError('browser_run_bad_reply: no result');

	// The browser follows redirects itself; refuse a page that went through or ended on a blocked host (the local
	// Chrome of `wrangler dev` can reach localhost). The screenshot then opens this final URL again; any new redirect
	// it follows there is not checked (the screenshot reply has no `meta`).
	const { finalUrl, redirectChain, status, title } = reply.meta ?? {};
	if (typeof finalUrl !== 'string' || !finalUrl) throw new NonRetryableError('browser_run_bad_reply: no finalUrl');
	for (const hopUrl of redirectHops(redirectChain)) assertFetchable(parseReplyUrl(hopUrl));
	assertFetchable(parseReplyUrl(finalUrl));

	if (typeof status === 'number' && status >= 400) {
		if (status < 500) throw new NonRetryableError(`HTTP ${status}`);
		throw new Error(`HTTP ${status}`);
	}

	await savePage(bucket, linkId, reply.result);
	log('info', 'page_saved', { linkId, chars: reply.result.length });
	return { ...pageText(reply.result, title), finalUrl };
}

/**
 * Runs a quick action. An exception from the binding itself (for example a lost connection) becomes a retryable
 * `browser_run_unavailable` error, so the step retries and the page step can still fall back.
 */
async function callBrowserRun(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		throw new Error(`browser_run_unavailable: ${(e as Error).message}`, { cause: e });
	}
}

/** Parses a URL from the reply's `meta`; a malformed one throws NonRetryableError `browser_run_bad_reply`, so the fallback runs. */
function parseReplyUrl(url: string): URL {
	try {
		return new URL(url);
	} catch {
		throw new NonRetryableError('browser_run_bad_reply: bad url in meta');
	}
}

/** Splits Markdown into its YAML frontmatter (without the `---` lines, or '') and the rest. */
function splitFrontmatter(markdown: string): { frontmatter: string; body: string } {
	const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
	if (!match) return { frontmatter: '', body: markdown };
	return { frontmatter: match[1], body: markdown.slice(match[0].length) };
}

/**
 * The title and excerpt of a page's Markdown. Title: `metaTitle`, else the frontmatter `title:`, else the first `# `
 * heading (trimmed, at most 200 characters, null if empty). Text: the Markdown without its frontmatter, at most
 * MAX_TEXT_CHARS characters.
 */
export function pageText(markdown: string, metaTitle?: string | null): PageText {
	const { frontmatter, body } = splitFrontmatter(markdown);
	const frontmatterTitle = frontmatter.match(/^title:[ \t]*(.*)$/m)?.[1].replace(/^(["'])(.*)\1$/, '$2');
	const heading = body.match(/^# (.*)$/m)?.[1];
	return {
		title: cleanTitle(metaTitle) ?? cleanTitle(frontmatterTitle) ?? cleanTitle(heading),
		text: body.trimStart().slice(0, MAX_TEXT_CHARS),
	};
}

/** Browser time a quick action used, from `X-Browser-Ms-Used`, or null. */
function browserMs(res: Response): number | null {
	const value = Number(res.headers.get('x-browser-ms-used'));
	return res.headers.has('x-browser-ms-used') && Number.isFinite(value) ? value : null;
}

/**
 * The error for a failed quick action, `browser_run_<status>: <first error message>`. 429 and 5xx give a plain Error
 * (the step retries); other statuses give a NonRetryableError, because retrying spends browser time on an answer that
 * will not change.
 */
export async function browserRunError(res: Response): Promise<Error> {
	const body = await res.json<{ errors?: { message?: string }[] }>().catch(() => null);
	const detail = body?.errors?.[0]?.message || res.statusText || 'unknown error';
	const message = `browser_run_${res.status}: ${detail}`;
	return res.status === 429 || res.status >= 500 ? new Error(message) : new NonRetryableError(message);
}

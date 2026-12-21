import { describe, expect, it } from 'vitest';
import appText from '../public/app.js?raw';
import indexHtml from '../public/index.html?raw';
import { readReply } from '../public/reply.js';
import { readSearch, searchView } from '../public/search-view.js';

/** Reads a search reply as the page does: `readReply`, then `readSearch` for the search error messages. */
async function readSearchReply(res: Response) {
	return readSearch(await readReply(res));
}

/** A search result as `GET /api/search` returns it. */
function result(fields: Partial<Record<string, unknown>>) {
	return {
		id: 'r1',
		url: 'https://example.com/page',
		status: 'done',
		title: null,
		summary: null,
		screenshot_key: null,
		created_at: '2026-12-21T00:00:00.000Z',
		score: 0.5,
		...fields,
	};
}

describe('searchView() (one search result, #6)', () => {
	it('shows the title as text, the summary, the score as 0.83 and the URL as href', () => {
		const view = searchView(
			result({ title: 'R2 pricing', summary: 'Storage prices.', score: 0.8251, url: 'https://developers.cloudflare.com/r2/pricing/' }),
		);

		expect(view.text).toBe('R2 pricing');
		expect(view.summary).toBe('Storage prices.');
		expect(view.scoreText).toBe('0.83');
		expect(view.href).toBe('https://developers.cloudflare.com/r2/pricing/');
	});

	it('shows the URL as text when there is no title, and summary null when there is none', () => {
		const view = searchView(result({}));

		expect(view.text).toBe('https://example.com/page');
		expect(view.summary).toBeNull();
	});

	it('gives two decimals for the score', () => {
		expect(searchView(result({ score: 0.9 })).scoreText).toBe('0.90');
		expect(searchView(result({ score: 0.123 })).scoreText).toBe('0.12');
	});

	it('gives href for an http: URL', () => {
		expect(searchView(result({ url: 'http://example.com/plain' })).href).toBe('http://example.com/plain');
	});

	it('gives href null for a javascript: URL', () => {
		expect(searchView(result({ url: 'javascript:alert(1)' })).href).toBeNull();
	});

	it('gives href null for a URL that does not parse', () => {
		expect(searchView(result({ url: 'not a url' })).href).toBeNull();
	});

	it('keeps markup in a title and a summary as the same plain string (app.js sets it with textContent)', () => {
		const markup = '<img src=x onerror=alert(1)>';
		const view = searchView(result({ title: markup, summary: markup }));

		expect(view.text).toBe(markup);
		expect(view.summary).toBe(markup);
	});
});

describe('readSearch(readReply(res)): messages for the search errors (#6)', () => {
	it('maps bad_query to "Type what you are looking for."', async () => {
		const reply = await readSearchReply(Response.json({ error: 'bad_query' }, { status: 400 }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toBe('Type what you are looking for.');
	});

	it('maps search_unavailable to "Search is not available right now."', async () => {
		const reply = await readSearchReply(Response.json({ error: 'search_unavailable' }, { status: 503 }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toBe('Search is not available right now.');
	});

	it('maps too_many_requests to "Too many searches. Wait a minute and try again." (#35)', async () => {
		const reply = await readSearchReply(Response.json({ error: 'too_many_requests' }, { status: 429 }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toBe('Too many searches. Wait a minute and try again.');
	});

	it('keeps the readReply message for another error and for a reply that is not JSON', async () => {
		expect((await readSearchReply(Response.json({ error: 'not_found' }, { status: 404 }))).message).toBe('Error: not_found');
		expect((await readSearchReply(new Response('<html>502</html>', { status: 502 }))).message).toBe(
			'Unexpected reply from the server (HTTP 502)',
		);
	});

	it('returns the data of a 200 search reply', async () => {
		const body = { query: 'pricing', results: [] };
		const reply = await readSearchReply(Response.json(body));

		expect(reply.ok).toBe(true);
		expect(reply.data).toEqual(body);
	});
});

describe('public/app.js reads search replies through readSearch (#6)', () => {
	it('calls readSearch', () => {
		expect(appText).toMatch(/\breadSearch\(/);
	});
});

describe('public/app.js: the search form (#6)', () => {
	it('uses no innerHTML, outerHTML or insertAdjacentHTML', () => {
		expect(appText).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
	});

	it('fetches /api/search?q= with an encodeURIComponent query', () => {
		expect(appText).toContain('/api/search?q=');
		expect(appText).toMatch(/\/api\/search\?q=[^\n]*encodeURIComponent\(/);
	});

	it('uses searchView from search-view.js', () => {
		expect(appText).toMatch(/import\s*\{[^}]*\bsearchView\b[^}]*\}\s*from\s*['"]\.\/search-view\.js['"]/);
	});

	it('shows "No matches." for an empty result list', () => {
		expect(appText).toContain('No matches.');
	});

	it('listens for the submit of the search form', () => {
		expect(appText).toMatch(/\$\(\s*['"]search['"]\s*\)\.addEventListener\(\s*['"]submit['"]/);
	});
});

describe('public/index.html: the search box (#6)', () => {
	it('has a form with id="search"', () => {
		expect(indexHtml).toMatch(/<form[^>]*\bid="search"/);
	});

	it('has an input id="q" of type="search" with maxlength="200" and aria-label="Search"', () => {
		const input = /<input[^>]*\bid="q"[^>]*>/.exec(indexHtml)?.[0] ?? '';

		expect(input, 'no <input id="q">').not.toBe('');
		expect(input).toContain('type="search"');
		expect(input).toContain('maxlength="200"');
		expect(input).toContain('aria-label="Search"');
	});

	it('the search input sits inside the search form', () => {
		const form = /<form[^>]*\bid="search"[^>]*>([\s\S]*?)<\/form>/.exec(indexHtml)?.[1] ?? '';

		expect(form).toMatch(/<input[^>]*\bid="q"/);
	});

	it('has a <ul id="results"> and keeps the <ul id="links">', () => {
		expect(indexHtml).toMatch(/<ul[^>]*\bid="results"/);
		expect(indexHtml).toMatch(/<ul[^>]*\bid="links"/);
	});
});

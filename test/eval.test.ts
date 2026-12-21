/**
 * Summary evaluation (#7, PRD 6.8): the pure parts of `npm run eval` in `src/eval.ts`, offline with fakes.
 *
 * Shapes these tests fix (the implementation follows them):
 *
 * - `parseSampleUrls(markdown)` -> `{ url: string; title: string }[]`: the `<url> <title>` lines under `# Sample URLs`
 *   (up to the next `# ` heading); lines that do not start with `http://` or `https://` are ignored.
 * - `titleKeywords(title)` -> `string[]`: lower-case words of 3+ letters or digits, stop words and title boilerplate
 *   (`docs`, `overview`, `home`, `page`, `github`, `wikipedia`, ...) dropped.
 * - `sentenceCount(text)` -> `number`: 0 for empty or whitespace text.
 * - `checkSummary(summary: string | null, title: string)` -> `SummaryCheck`:
 *   `{ notEmpty, maxThreeSentences, sharesKeyword, pass: boolean; sentences: number; keyword: string | null;
 *   note?: string }`. `keyword` is the title keyword that matched (or `null`); `note` is `'no keyword in title'` when
 *   the title has no keyword. An empty summary fails all three checks.
 * - `evaluateSamples(samples, { readPage(url) -> Promise<{ title, text }>, summarise(model, linkId, page) ->
 *   Promise<string | null> })` -> `Promise<EvalResult[]>`, one result per sample in order, one sample at a time:
 *   - evaluated: `{ url, title, status: 'evaluated', summary: string | null, model: string | null, error?: string,
 *     check: SummaryCheck }`; `title` is the page title, or the checklist title when the page has none; `model` is the
 *     model that answered (`null` when both failed); `error` is the error text when both failed with an error.
 *   - unreadable: `{ url, title, status: 'unreadable', reason: string }` (title from the checklist).
 *   linkId is `eval-<n>`, n the 1-based position of the sample in the list (the fallback call reuses it).
 * - `passRates(results)` -> `{ evaluated, unreadable: number; notEmpty, maxThreeSentences, sharesKeyword, all: number
 *   (fractions 0..1 over evaluated samples only); meetsTarget: boolean }` (all >= `TARGET_PASS_RATE`, 0.9).
 * - `evalReport(results, { date: Date, gateway: string })` -> Markdown string.
 * - `escapeCell(text)` -> text safe in a Markdown table cell (`\` -> `\\` first, then `|` -> `\|`, `[` -> `\[`,
 *   `]` -> `\]`, `<` -> `&lt;`, `>` -> `&gt;`, newlines -> spaces).
 * - `assertGateway(id)` throws `no_ai_gateway` for an empty id.
 * - `readSamplePage(ai, url)` -> `Promise<{ title, text }>`: `fetchPage`, `ai.toMarkdown()`, `pageText()`.
 */
import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageText } from '../src/browser-run';
import {
	TARGET_PASS_RATE,
	assertGateway,
	checkSummary,
	escapeCell,
	evalReport,
	evaluateSamples,
	parseSampleUrls,
	passRates,
	readSamplePage,
	sentenceCount,
	titleKeywords,
} from '../src/eval';
import { FALLBACK_MODEL, SUMMARY_MODEL } from '../src/summary';
import checklist from '../docs/CHECKLIST.md?raw';
import { fakeAi, fetchedUrls, mockFetch } from './helpers';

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

/** The fake `summarise` dependency of `evaluateSamples`. */
type SummariseFake = (model: string, linkId: string, page: PageText) => Promise<string | null>;

/** The fake `readPage` dependency of `evaluateSamples`. */
type ReadPageFake = (url: string) => Promise<PageText>;

/** The check of a summary, as `checkSummary` returns it. */
type Check = {
	notEmpty: boolean;
	maxThreeSentences: boolean;
	sharesKeyword: boolean;
	sentences: number;
	keyword: string | null;
	pass: boolean;
	note?: string;
};

/** An evaluated result built by hand for `passRates` and `evalReport`. */
function evaluated(n: number, check: Partial<Check> = {}, summary: string | null = `Summary ${n} about widgets.`) {
	const full: Check = {
		notEmpty: true,
		maxThreeSentences: true,
		sharesKeyword: true,
		sentences: 1,
		keyword: 'widgets',
		...check,
		pass: false,
	};
	full.pass = check.pass ?? (full.notEmpty && full.maxThreeSentences && full.sharesKeyword);
	return {
		url: `https://example.com/page-${n}`,
		title: `Widgets page ${n}`,
		status: 'evaluated' as const,
		summary,
		model: SUMMARY_MODEL as string | null,
		check: full,
	};
}

/** An unreadable result built by hand. */
function unreadable(n: number, reason: string) {
	return { url: `https://example.com/gone-${n}`, title: `Gone ${n}`, status: 'unreadable' as const, reason };
}

/** Nine passing samples, one that fails only the keyword check, and one unreadable page. */
function nineOfTen() {
	const results = [];
	for (let n = 1; n <= 9; n++) results.push(evaluated(n));
	results.push(evaluated(10, { sharesKeyword: false, keyword: null }));
	return [...results, unreadable(11, 'HTTP 404')];
}

describe('T1 parseSampleUrls(): the sample URLs of docs/CHECKLIST.md', () => {
	it('reads 12 samples from the real checklist, the first one the Workers docs', () => {
		const samples = parseSampleUrls(checklist);
		expect(samples).toHaveLength(12);
		expect(samples[0]).toEqual({ url: 'https://developers.cloudflare.com/workers/', title: 'Overview · Cloudflare Workers docs' });
		expect(samples[11]).toEqual({ url: 'https://example.com/', title: 'Example Domain' });
	});

	it('keeps a title that holds spaces and a pipe character as one title', () => {
		const samples = parseSampleUrls(checklist);
		expect(samples).toContainEqual({ url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript', title: 'JavaScript | MDN' });
	});

	it('ignores lines outside # Sample URLs and lines that are not http(s) URLs', () => {
		const markdown = [
			'# Intro',
			'',
			'https://before.example/ Before the section',
			'',
			'# Sample URLs',
			'',
			'https://a.example/ Page A',
			'ftp://files.example/ Not http',
			'- a list item, not a URL',
			'javascript:alert(1) Not http either',
			'http://b.example/path Page B',
			'',
			'# Other',
			'',
			'https://after.example/ After the section',
		].join('\n');

		expect(parseSampleUrls(markdown)).toEqual([
			{ url: 'https://a.example/', title: 'Page A' },
			{ url: 'http://b.example/path', title: 'Page B' },
		]);
	});

	it('gives no samples when there is no # Sample URLs section', () => {
		expect(parseSampleUrls('# Notes\n\nhttps://a.example/ Page A\n')).toEqual([]);
	});
});

describe('T2 evaluateSamples(): every sample through the summary step, main model then fallback', () => {
	const page = (title: string | null): PageText => ({ title, text: `Text of ${title ?? 'a page'}.` });

	it('calls summarise with SUMMARY_MODEL and linkId eval-1, eval-2 in order, and checks each summary', async () => {
		const readPage = vi.fn<ReadPageFake>((url) => Promise.resolve(page(url.includes('one') ? 'Widgets catalogue' : 'Gadget shop')));
		const summarise = vi.fn<SummariseFake>((_model, linkId) =>
			Promise.resolve(linkId === 'eval-1' ? 'A catalogue of widgets.' : 'A shop that sells gadgets.'),
		);

		const results = await evaluateSamples(
			[
				{ url: 'https://one.example/', title: 'One' },
				{ url: 'https://two.example/', title: 'Two' },
			],
			{ readPage, summarise },
		);

		expect(summarise.mock.calls.map(([model, linkId]) => [model, linkId])).toEqual([
			[SUMMARY_MODEL, 'eval-1'],
			[SUMMARY_MODEL, 'eval-2'],
		]);
		expect(summarise.mock.calls[0][2]).toEqual(page('Widgets catalogue'));
		expect(results).toHaveLength(2);
		expect(results[0]).toMatchObject({
			url: 'https://one.example/',
			title: 'Widgets catalogue',
			status: 'evaluated',
			summary: 'A catalogue of widgets.',
			model: SUMMARY_MODEL,
			check: { notEmpty: true, maxThreeSentences: true, sharesKeyword: true, sentences: 1, pass: true },
		});
		expect(results[1]).toMatchObject({ url: 'https://two.example/', title: 'Gadget shop', model: SUMMARY_MODEL, check: { pass: true } });
	});

	it('runs one sample at a time: the second page is read only after the first summary resolves', async () => {
		const events: string[] = [];
		const readPage = vi.fn<ReadPageFake>(async (url) => {
			events.push(`read ${url}`);
			await new Promise((r) => setTimeout(r, 5));
			return page('Widgets');
		});
		const summarise = vi.fn<SummariseFake>(async (_model, linkId) => {
			events.push(`start ${linkId}`);
			await new Promise((r) => setTimeout(r, 10));
			events.push(`end ${linkId}`);
			return 'About widgets.';
		});

		await evaluateSamples(
			[
				{ url: 'https://one.example/', title: 'One' },
				{ url: 'https://two.example/', title: 'Two' },
			],
			{ readPage, summarise },
		);

		expect(events).toEqual([
			'read https://one.example/',
			'start eval-1',
			'end eval-1',
			'read https://two.example/',
			'start eval-2',
			'end eval-2',
		]);
	});

	it('on a thrown error from the main model calls FALLBACK_MODEL with the same linkId and records that model', async () => {
		const summarise = vi.fn<SummariseFake>((model) =>
			model === SUMMARY_MODEL ? Promise.reject(new Error('5007: model busy')) : Promise.resolve('Widgets for everyone.'),
		);

		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page('Widgets')),
			summarise,
		});

		expect(summarise.mock.calls.map(([model, linkId]) => [model, linkId])).toEqual([
			[SUMMARY_MODEL, 'eval-1'],
			[FALLBACK_MODEL, 'eval-1'],
		]);
		expect(result).toMatchObject({ status: 'evaluated', summary: 'Widgets for everyone.', model: FALLBACK_MODEL, check: { pass: true } });
	});

	it('on a null (empty) answer from the main model calls FALLBACK_MODEL and records that model', async () => {
		const summarise = vi.fn<SummariseFake>((model) => Promise.resolve(model === SUMMARY_MODEL ? null : 'Widgets for everyone.'));

		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page('Widgets')),
			summarise,
		});

		expect(summarise.mock.calls.map(([model]) => model)).toEqual([SUMMARY_MODEL, FALLBACK_MODEL]);
		expect(result).toMatchObject({ summary: 'Widgets for everyone.', model: FALLBACK_MODEL });
	});

	it('when both models fail gives summary null, model null, the error text and a failed check', async () => {
		const summarise = vi.fn<SummariseFake>((model) =>
			Promise.reject(new Error(model === SUMMARY_MODEL ? 'main model down' : 'fallback model down')),
		);

		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page('Widgets')),
			summarise,
		});

		expect(summarise).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({ status: 'evaluated', summary: null, model: null, check: { notEmpty: false, pass: false } });
		expect((result as { error?: string }).error).toMatch(/model down/);
	});

	it('when both models answer empty gives summary null and a failed check', async () => {
		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page('Widgets')),
			summarise: () => Promise.resolve(null),
		});

		expect(result).toMatchObject({ status: 'evaluated', summary: null, model: null, check: { notEmpty: false, pass: false } });
	});

	it('a page that cannot be read is unreadable with its reason, and summarise is not called for it', async () => {
		const readPage = vi.fn<ReadPageFake>((url) =>
			url.includes('gone') ? Promise.reject(new NonRetryableError('HTTP 404')) : Promise.resolve(page('Widgets')),
		);
		const summarise = vi.fn<SummariseFake>(() => Promise.resolve('About widgets.'));

		const results = await evaluateSamples(
			[
				{ url: 'https://gone.example/', title: 'Gone page' },
				{ url: 'https://one.example/', title: 'One' },
			],
			{ readPage, summarise },
		);

		expect(results[0]).toMatchObject({ url: 'https://gone.example/', title: 'Gone page', status: 'unreadable' });
		expect(Object.keys(results[0]).sort()).toEqual(['reason', 'status', 'title', 'url']);
		expect((results[0] as { reason: string }).reason).toContain('HTTP 404');
		expect(summarise).toHaveBeenCalledTimes(1);
		expect(summarise.mock.calls[0][1]).toBe('eval-2');
		expect(results[1]).toMatchObject({ url: 'https://one.example/', status: 'evaluated' });
	});

	it('checks against the checklist title when the page has no title', async () => {
		const [result] = await evaluateSamples([{ url: 'https://example.com/', title: 'Example Domain' }], {
			readPage: () => Promise.resolve(page(null)),
			summarise: () => Promise.resolve('This domain is for use in examples.'),
		});

		expect(result).toMatchObject({ title: 'Example Domain', check: { sharesKeyword: true, pass: true } });
	});
});

describe('T2 assertGateway(): stops the run at once without a gateway', () => {
	it("throws no_ai_gateway for ''", () => {
		expect(() => assertGateway('')).toThrow(/no_ai_gateway/);
	});

	it("does not throw for 'stash-staging'", () => {
		expect(() => assertGateway('stash-staging')).not.toThrow();
	});
});

describe('T3 readSamplePage(): fetch, toMarkdown and pageText, without R2', () => {
	const sampleHtml = '<html><head><title>Sample widgets page</title></head><body><h1>Widgets</h1><p>All about widgets.</p></body></html>';

	it('returns the <title> and the Markdown excerpt', async () => {
		const fetchSpy = mockFetch('pass', { 'https://example.com/sample': { headers: { 'content-type': 'text/html' }, body: sampleHtml } });
		const { ai, toMarkdown } = fakeAi({ markdown: '# Widgets\n\nAll about widgets.' });

		const result = await readSamplePage(ai, 'https://example.com/sample');

		expect(result).toEqual({ title: 'Sample widgets page', text: '# Widgets\n\nAll about widgets.' });
		expect(fetchedUrls(fetchSpy)).toEqual(['https://example.com/sample']);
		expect(toMarkdown).toHaveBeenCalledTimes(1);
		const doc = toMarkdown.mock.calls[0][0];
		expect(doc.blob.type).toMatch(/^text\/html/);
		expect(await doc.blob.text()).toBe(sampleHtml);
	});

	it('cuts the excerpt to at most 8000 characters', async () => {
		mockFetch('pass', { 'https://example.com/long': { headers: { 'content-type': 'text/html' }, body: sampleHtml } });
		const { ai } = fakeAi({ markdown: 'w'.repeat(9000) });

		const result = await readSamplePage(ai, 'https://example.com/long');

		expect(result.text.length).toBeLessThanOrEqual(8000);
		expect(result.text).toBe('w'.repeat(8000));
	});

	it('throws to_markdown_failed: <error> when the conversion returns format error', async () => {
		mockFetch('pass', { 'https://example.com/broken': { headers: { 'content-type': 'text/html' }, body: sampleHtml } });
		const { ai } = fakeAi({ error: 'conversion broke' });

		const error = await rejection(readSamplePage(ai, 'https://example.com/broken'));

		expect(error.message).toContain('to_markdown_failed: conversion broke');
	});

	it('refuses a private address (blocked_address) without a fetch or a conversion', async () => {
		const fetchSpy = mockFetch();
		const { ai, toMarkdown } = fakeAi({ markdown: 'never' });

		const error = await rejection(readSamplePage(ai, 'http://127.0.0.1/'));

		expect(error.message).toContain('blocked_address');
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(toMarkdown).not.toHaveBeenCalled();
	});
});

describe('T4 sentenceCount()', () => {
	it.each([
		['', 0],
		['   ', 0],
		['One sentence without end punctuation', 1],
		['One. Two. Three.', 3],
		['One. Two! Three? Four.', 4],
		['Version 3.5 is out.', 1],
		['Use e.g.foo here.', 1],
		['It goes on…', 1],
		['First part… Second part.', 1],
		['Workers… run code. It scales. It is cheap.', 3],
	])('%j has %i sentences', (text, count) => {
		expect(sentenceCount(text)).toBe(count);
	});
});

describe('T4 titleKeywords()', () => {
	it('gives cloudflare and workers for "Overview · Cloudflare Workers docs" (boilerplate dropped)', () => {
		expect([...new Set(titleKeywords('Overview · Cloudflare Workers docs'))].sort()).toEqual(['cloudflare', 'workers']);
	});

	it('drops stop words and title boilerplate: "The Home Page" has no keyword', () => {
		expect(titleKeywords('The Home Page')).toEqual([]);
	});

	it('lower-cases and drops words shorter than 3 characters', () => {
		const keywords = titleKeywords('Go to the Widgets Shop');
		expect(keywords).toContain('widgets');
		expect(keywords).toContain('shop');
		expect(keywords).not.toContain('go');
		expect(keywords).not.toContain('to');
	});
});

describe('T4 checkSummary(): not empty, at most three sentences, shares a keyword with the title', () => {
	const title = 'Overview · Cloudflare Workers docs';

	it.each([null, '', '   '])('%j fails all three checks', (summary) => {
		expect(checkSummary(summary, title)).toMatchObject({
			notEmpty: false,
			maxThreeSentences: false,
			sharesKeyword: false,
			sentences: 0,
			keyword: null,
			pass: false,
		});
	});

	it('three sentences that name the title pass', () => {
		expect(checkSummary('Cloudflare runs your code. It scales on its own. It is fast.', title)).toMatchObject({
			notEmpty: true,
			maxThreeSentences: true,
			sharesKeyword: true,
			sentences: 3,
			keyword: 'cloudflare',
			pass: true,
		});
	});

	it('four sentences fail the sentence check and the sample', () => {
		const check = checkSummary('Cloudflare runs code. It scales. It is fast. It is cheap.', title);
		expect(check).toMatchObject({ notEmpty: true, maxThreeSentences: false, sharesKeyword: true, sentences: 4, pass: false });
	});

	it('matches case-insensitively, and worker matches Workers', () => {
		expect(checkSummary('A WORKER runs at the edge.', title)).toMatchObject({ sharesKeyword: true, keyword: 'workers', pass: true });
	});

	it('a summary with no title keyword fails', () => {
		expect(checkSummary('Something entirely unrelated.', title)).toMatchObject({ sharesKeyword: false, keyword: null, pass: false });
	});

	it('a title of stop words only fails with the note "no keyword in title"', () => {
		const check = checkSummary('The home page of the site.', 'The Home Page');
		expect(check).toMatchObject({ notEmpty: true, sharesKeyword: false, keyword: null, pass: false, note: 'no keyword in title' });
	});

	it('Example Domain matches "This domain is for use in examples."', () => {
		const check = checkSummary('This domain is for use in examples.', 'Example Domain');
		expect(check).toMatchObject({ notEmpty: true, maxThreeSentences: true, sharesKeyword: true, sentences: 1, pass: true });
		expect(['example', 'domain']).toContain(check.keyword);
		expect(check.note).toBeUndefined();
	});
});

describe('T5 passRates(): rates over evaluated samples only, against the 90% target', () => {
	it('TARGET_PASS_RATE is 0.9', () => {
		expect(TARGET_PASS_RATE).toBe(0.9);
	});

	it('9 of 10 passing gives 90% for all checks and meets the target; the unreadable page is left out', () => {
		const rates = passRates(nineOfTen());
		expect(rates.evaluated).toBe(10);
		expect(rates.unreadable).toBe(1);
		expect(rates.notEmpty).toBeCloseTo(1);
		expect(rates.maxThreeSentences).toBeCloseTo(1);
		expect(rates.sharesKeyword).toBeCloseTo(0.9);
		expect(rates.all).toBeCloseTo(0.9);
		expect(rates.meetsTarget).toBe(true);
	});

	it('8 of 10 passing gives 80% and is below the target', () => {
		const results = [];
		for (let n = 1; n <= 8; n++) results.push(evaluated(n));
		results.push(evaluated(9, { maxThreeSentences: false, sentences: 4 }));
		results.push(evaluated(10, { notEmpty: false, maxThreeSentences: false, sharesKeyword: false, sentences: 0, keyword: null }, null));

		const rates = passRates(results);
		expect(rates.evaluated).toBe(10);
		expect(rates.unreadable).toBe(0);
		expect(rates.notEmpty).toBeCloseTo(0.9);
		expect(rates.maxThreeSentences).toBeCloseTo(0.8);
		expect(rates.sharesKeyword).toBeCloseTo(0.9);
		expect(rates.all).toBeCloseTo(0.8);
		expect(rates.meetsTarget).toBe(false);
	});

	it('zero evaluated samples gives 0% and is below the target', () => {
		const rates = passRates([unreadable(1, 'HTTP 500'), unreadable(2, 'blocked_address: 127.0.0.1')]);
		expect(rates).toEqual({ evaluated: 0, unreadable: 2, notEmpty: 0, maxThreeSentences: 0, sharesKeyword: 0, all: 0, meetsTarget: false });
	});

	it('an empty list gives 0% and is below the target', () => {
		expect(passRates([])).toMatchObject({ evaluated: 0, unreadable: 0, all: 0, meetsTarget: false });
	});
});

describe('T5 evalReport(): the Markdown of docs/eval-report.md', () => {
	const meta = { date: new Date('2026-12-21T10:30:00Z'), gateway: 'stash-staging' };

	it('names the date, the gateway and both models', () => {
		const report = evalReport(nineOfTen(), meta);
		expect(report).toContain('2026-12-21');
		expect(report).toContain('stash-staging');
		expect(report).toContain(SUMMARY_MODEL);
		expect(report).toContain(FALLBACK_MODEL);
	});

	it('holds each rate as a whole percent, the target line and "meets the target" at 9 of 10', () => {
		const report = evalReport(nineOfTen(), meta);
		expect(report).toMatch(/^Target: 90%/m);
		expect(report).toContain('100%');
		expect(report).toContain('90%');
		expect(report).toContain('Result: meets the target');
		expect(report).not.toContain('Result: below the target');
		expect(report).not.toMatch(/\b90\.0+%/);
	});

	it('says "below the target" at 8 of 10', () => {
		const results = [];
		for (let n = 1; n <= 8; n++) results.push(evaluated(n));
		results.push(evaluated(9, { sharesKeyword: false, keyword: null }), evaluated(10, { sharesKeyword: false, keyword: null }));
		const report = evalReport(results, meta);
		expect(report).toContain('80%');
		expect(report).toContain('Result: below the target');
		expect(report).not.toContain('Result: meets the target');
	});

	it('with zero evaluated samples shows 0% and "below the target"', () => {
		const report = evalReport([unreadable(1, 'HTTP 500')], meta);
		expect(report).toContain('0%');
		expect(report).toContain('Result: below the target');
	});

	it('has one row per sample with its URL and the model that answered', () => {
		const results = [evaluated(1), { ...evaluated(2), model: FALLBACK_MODEL }];
		const lines: string[] = evalReport(results, meta).split('\n');
		const report = lines.join('\n');
		const row1 = lines.find((line) => line.includes('https://example.com/page-1'));
		const row2 = lines.find((line) => line.includes('https://example.com/page-2'));
		expect(row1).toContain(SUMMARY_MODEL);
		expect(row2).toContain(FALLBACK_MODEL);
		expect(report).toContain('Summary 1 about widgets.');
	});

	it('lists each unreadable page with its reason', () => {
		const report = evalReport([evaluated(1), unreadable(2, 'to_markdown_failed: bad blob'), unreadable(3, 'HTTP 404')], meta);
		expect(report).toContain('https://example.com/gone-2');
		expect(report).toContain('to_markdown_failed: bad blob');
		expect(report).toContain('https://example.com/gone-3');
		expect(report).toContain('HTTP 404');
	});

	it('notes that AI Gateway caches identical requests, so a re-run within a day may show cached answers', () => {
		expect(evalReport(nineOfTen(), meta)).toMatch(/cache/i);
	});

	it('escapes page-derived text: a pipe, markup and a newline in a summary or title never come out raw', () => {
		const hostile = { ...evaluated(1, {}, 'Widgets | more <img src=x onerror=alert(1)>\nnext line.'), title: 'JavaScript | MDN' };
		const report = evalReport([hostile], meta);
		expect(report).not.toContain('<img');
		expect(report).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(report).toContain('Widgets \\| more');
		expect(report).toContain('JavaScript \\| MDN');
		expect(report).not.toContain('alert(1)>\nnext');
	});
});

describe('T5 escapeCell()', () => {
	it('puts a backslash before a pipe, turns < and > into entities and newlines into spaces', () => {
		expect(escapeCell('a | b <img src=x onerror=alert(1)>\nnext')).toBe('a \\| b &lt;img src=x onerror=alert(1)&gt; next');
	});

	it('escapes a backslash first, then [ and ], so a page cannot inject a link or image or cancel the pipe escape', () => {
		expect(escapeCell('a\\|b ![x](http://e) [y]')).toBe('a\\\\\\|b !\\[x\\](http://e) \\[y\\]');
	});

	it('leaves plain text unchanged', () => {
		expect(escapeCell('Plain text, nothing to escape.')).toBe('Plain text, nothing to escape.');
	});
});

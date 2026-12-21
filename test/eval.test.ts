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
 *
 * Changed by #48 (follow-ups from #7):
 *
 * - `summarise` (the `evaluateSamples` dependency) returns `Promise<{ answer: string | null; summary: string | null }>`
 *   (`summaryAnswer` in `src/summary.ts`); the fallback rule is unchanged (next model when `summary` is `null`).
 * - `checkSummary(summary, title, answer?)` adds `answerSentences` (sentences of `answerText(answer)`, 0 without one),
 *   `answerMaxThreeSentences` (`1 <= answerSentences <= 3`) and `cut` (true when the app's three-sentence cut,
 *   `firstSentences`, dropped text from the answer; the 600-character cut alone does not count); `pass` unchanged.
 * - `passRates` adds `answerMaxThreeSentences` (a rate over evaluated samples) and `cut` (a count).
 * - `evalReport` adds the row `| Model answer at most three sentences (before the cut; not in "All checks") | n% |`, the
 *   line `Answers cut to three sentences: <cut> of <evaluated>.` and an `Answer sentences` column after `Sentences`.
 * - `noAutolink(text)`: U+200B inside `://`, `www.` (any case) and around `@`; `escapePageText(text)` =
 *   `noAutolink(escapeCell(text with & as &amp;))`, used for title, keyword, summary, error and reason; the URL keeps
 *   `escapeCell` only.
 * - `readSamplePage` resolves every hop's host with DoH (`assertPublicHost`) before it fetches that hop.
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
import * as evalModule from '../src/eval';
import { cleanSummary, FALLBACK_MODEL, SUMMARY_MODEL } from '../src/summary';
import checklist from '../docs/CHECKLIST.md?raw';
import prettierrc from '../.prettierrc?raw';
import { type FakePage, fakeAi, fetchedUrls, mockFetch } from './helpers';

/** The escapes #48 adds to `src/eval.ts`, typed here so this file loads and lints before they exist. */
type PlannedEval = { noAutolink: (text: string) => string; escapePageText: (text: string) => string };
const { noAutolink, escapePageText } = evalModule as unknown as typeof evalModule & PlannedEval;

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

/** What the summary step gives for one model: the model's raw answer and the cleaned summary (#48). */
type SummaryAnswer = { answer: string | null; summary: string | null };

/** The fake `summarise` dependency of `evaluateSamples`. */
type SummariseFake = (model: string, linkId: string, page: PageText) => Promise<SummaryAnswer>;

/** A model answer that the clean step keeps as it is (`null`: no answer at all). */
const said = (text: string | null): SummaryAnswer => ({ answer: text, summary: text });

/** The fake `readPage` dependency of `evaluateSamples`. */
type ReadPageFake = (url: string) => Promise<PageText>;

/** The check of a summary, as `checkSummary` returns it. */
type Check = {
	notEmpty: boolean;
	maxThreeSentences: boolean;
	sharesKeyword: boolean;
	sentences: number;
	answerSentences: number;
	answerMaxThreeSentences: boolean;
	cut: boolean;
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
		answerSentences: 1,
		answerMaxThreeSentences: true,
		cut: false,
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
			Promise.resolve(said(linkId === 'eval-1' ? 'A catalogue of widgets.' : 'A shop that sells gadgets.')),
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
			return said('About widgets.');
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
			model === SUMMARY_MODEL ? Promise.reject(new Error('5007: model busy')) : Promise.resolve(said('Widgets for everyone.')),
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
		const summarise = vi.fn<SummariseFake>((model) =>
			Promise.resolve(model === SUMMARY_MODEL ? { answer: '<think>no answer', summary: null } : said('Widgets for everyone.')),
		);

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
			summarise: () => Promise.resolve(said(null)),
		});

		expect(result).toMatchObject({ status: 'evaluated', summary: null, model: null, check: { notEmpty: false, pass: false } });
	});

	it('a page that cannot be read is unreadable with its reason, and summarise is not called for it', async () => {
		const readPage = vi.fn<ReadPageFake>((url) =>
			url.includes('gone') ? Promise.reject(new NonRetryableError('HTTP 404')) : Promise.resolve(page('Widgets')),
		);
		const summarise = vi.fn<SummariseFake>(() => Promise.resolve(said('About widgets.')));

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
			summarise: () => Promise.resolve(said('This domain is for use in examples.')),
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

/** The exact DoH JSON URL `assertPublicHost` fetches for a host and record type (as in `test/resolve-host.test.ts`). */
function dohUrl(host: string, type: 'A' | 'AAAA'): string {
	return `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`;
}

/** Both DoH URLs of one host, A then AAAA, in the order they are fetched. */
const dohUrls = (host: string): string[] => [dohUrl(host, 'A'), dohUrl(host, 'AAAA')];

/** A DoH JSON reply: Status 0 with one A answer (or none). */
function dnsReply(address?: string): FakePage {
	const body = address === undefined ? { Status: 0 } : { Status: 0, Answer: [{ name: 'x', type: 1, TTL: 300, data: address }] };
	return { headers: { 'content-type': 'application/dns-json' }, body: JSON.stringify(body) };
}

/** Fake DoH pages for one host whose only address is `address` (A record, no AAAA). */
function resolvesTo(host: string, address: string): Record<string, FakePage> {
	return { [dohUrl(host, 'A')]: dnsReply(address), [dohUrl(host, 'AAAA')]: dnsReply() };
}

/** A public address for the fake DoH answers. */
const PUBLIC_IP = '104.16.132.229';

describe('T3 readSamplePage(): fetch, toMarkdown and pageText, without R2', () => {
	const sampleHtml = '<html><head><title>Sample widgets page</title></head><body><h1>Widgets</h1><p>All about widgets.</p></body></html>';
	const htmlPage: FakePage = { headers: { 'content-type': 'text/html' }, body: sampleHtml };

	it('returns the <title> and the Markdown excerpt; the host is resolved with DoH (A, then AAAA) before the page fetch', async () => {
		const fetchSpy = mockFetch('pass', { ...resolvesTo('example.com', PUBLIC_IP), 'https://example.com/sample': htmlPage });
		const { ai, toMarkdown } = fakeAi({ markdown: '# Widgets\n\nAll about widgets.' });

		const result = await readSamplePage(ai, 'https://example.com/sample');

		expect(result).toEqual({ title: 'Sample widgets page', text: '# Widgets\n\nAll about widgets.' });
		expect(fetchedUrls(fetchSpy)).toEqual([...dohUrls('example.com'), 'https://example.com/sample']);
		expect(toMarkdown).toHaveBeenCalledTimes(1);
		const doc = toMarkdown.mock.calls[0][0];
		expect(doc.blob.type).toMatch(/^text\/html/);
		expect(await doc.blob.text()).toBe(sampleHtml);
	});

	it('cuts the excerpt to at most 8000 characters', async () => {
		mockFetch('pass', { ...resolvesTo('example.com', PUBLIC_IP), 'https://example.com/long': htmlPage });
		const { ai } = fakeAi({ markdown: 'w'.repeat(9000) });

		const result = await readSamplePage(ai, 'https://example.com/long');

		expect(result.text.length).toBeLessThanOrEqual(8000);
		expect(result.text).toBe('w'.repeat(8000));
	});

	it('throws to_markdown_failed: <error> when the conversion returns format error', async () => {
		mockFetch('pass', { ...resolvesTo('example.com', PUBLIC_IP), 'https://example.com/broken': htmlPage });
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

	it('refuses a name whose A record is 127.0.0.1 with blocked_address: <host> resolves to 127.0.0.1, without a page fetch or toMarkdown (#48)', async () => {
		const host = '127.0.0.1.nip.io';
		const fetchSpy = mockFetch('pass', { ...resolvesTo(host, '127.0.0.1'), [`https://${host}/`]: htmlPage });
		const { ai, toMarkdown } = fakeAi({ markdown: 'never' });

		const error = await rejection(readSamplePage(ai, `https://${host}/`));

		expect(error.message).toContain(`blocked_address: ${host} resolves to 127.0.0.1`);
		expect(fetchedUrls(fetchSpy)).toEqual(dohUrls(host));
		expect(toMarkdown).not.toHaveBeenCalled();
	});

	it('refuses a redirect to a name that resolves to a private address before the second page fetch (#48)', async () => {
		const fetchSpy = mockFetch('pass', {
			...resolvesTo('example.com', PUBLIC_IP),
			...resolvesTo('internal.example', '10.0.0.5'),
			'https://example.com/redirect': { status: 302, headers: { location: 'https://internal.example/admin' } },
			'https://internal.example/admin': htmlPage,
		});
		const { ai, toMarkdown } = fakeAi({ markdown: 'never' });

		const error = await rejection(readSamplePage(ai, 'https://example.com/redirect'));

		expect(error.message).toContain('blocked_address: internal.example resolves to 10.0.0.5');
		expect(fetchedUrls(fetchSpy)).toEqual([...dohUrls('example.com'), 'https://example.com/redirect', ...dohUrls('internal.example')]);
		expect(toMarkdown).not.toHaveBeenCalled();
	});

	it('throws dns_unavailable without a page fetch when DoH answers HTTP 500 (#48)', async () => {
		const fetchSpy = mockFetch('pass', {
			[dohUrl('example.com', 'A')]: { status: 500, body: 'oops' },
			[dohUrl('example.com', 'AAAA')]: { status: 500, body: 'oops' },
			'https://example.com/sample': htmlPage,
		});
		const { ai, toMarkdown } = fakeAi({ markdown: 'never' });

		const error = await rejection(readSamplePage(ai, 'https://example.com/sample'));

		expect(error.message).toContain('dns_unavailable');
		expect(fetchedUrls(fetchSpy)).not.toContain('https://example.com/sample');
		expect(toMarkdown).not.toHaveBeenCalled();
	});

	it('evaluateSamples records a refused name and a DoH failure as unreadable with their reasons (#48)', async () => {
		mockFetch('pass', {
			...resolvesTo('127.0.0.1.nip.io', '127.0.0.1'),
			[dohUrl('dns-down.example', 'A')]: { status: 500, body: 'oops' },
			[dohUrl('dns-down.example', 'AAAA')]: { status: 500, body: 'oops' },
		});
		const { ai } = fakeAi({ markdown: 'never' });
		const summarise = vi.fn<SummariseFake>(() => Promise.resolve(said('never')));

		const results = await evaluateSamples(
			[
				{ url: 'https://127.0.0.1.nip.io/', title: 'Loopback' },
				{ url: 'https://dns-down.example/', title: 'DNS down' },
			],
			{ readPage: (url) => readSamplePage(ai, url), summarise },
		);

		expect(results[0]).toMatchObject({ url: 'https://127.0.0.1.nip.io/', status: 'unreadable' });
		expect((results[0] as { reason: string }).reason).toContain('blocked_address: 127.0.0.1.nip.io resolves to 127.0.0.1');
		expect(results[1]).toMatchObject({ url: 'https://dns-down.example/', status: 'unreadable' });
		expect((results[1] as { reason: string }).reason).toContain('dns_unavailable');
		expect(summarise).not.toHaveBeenCalled();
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
		expect(rates).toEqual({
			evaluated: 0,
			unreadable: 2,
			notEmpty: 0,
			maxThreeSentences: 0,
			sharesKeyword: 0,
			answerMaxThreeSentences: 0,
			cut: 0,
			all: 0,
			meetsTarget: false,
		});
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

describe('#48 checkSummary(summary, title, answer): the model answer before the cut', () => {
	const title = 'Overview · Cloudflare Workers docs';
	const answer = 'Cloudflare runs your code. It scales on its own. It is fast. It is cheap. It is everywhere.';
	const summary = 'Cloudflare runs your code. It scales on its own. It is fast.';

	it('a five-sentence answer cut to three: summary checks pass, the answer check fails and cut is true', () => {
		expect(checkSummary(summary, title, answer)).toMatchObject({
			notEmpty: true,
			sentences: 3,
			maxThreeSentences: true,
			sharesKeyword: true,
			answerSentences: 5,
			answerMaxThreeSentences: false,
			cut: true,
			pass: true,
		});
	});

	it('counts the answer without <think> blocks and Markdown markers', () => {
		// The four <think> sentences are dropped; `## Summary` joins the next line ("Summary Cloudflare runs…"), so 3.
		const raw = `<think>Step one. Step two. Step three. Step four.</think>\n## Summary\n- ${summary}`;
		expect(checkSummary(summary, title, raw)).toMatchObject({ answerSentences: 3, answerMaxThreeSentences: true, cut: false });
	});

	it('an answer of three sentences or fewer passes the answer check and is not cut', () => {
		expect(checkSummary(summary, title, summary)).toMatchObject({
			sentences: 3,
			answerSentences: 3,
			answerMaxThreeSentences: true,
			cut: false,
		});
	});

	it('pass comes from the summary checks only: a summary without a title keyword fails even with a short answer', () => {
		expect(checkSummary('Something unrelated.', title, 'Something unrelated.')).toMatchObject({
			answerMaxThreeSentences: true,
			cut: false,
			pass: false,
		});
	});

	it.each([undefined, null, '', '   '])('no answer (%j) gives answerSentences 0, answerMaxThreeSentences false, cut false', (none) => {
		expect(checkSummary(null, title, none)).toMatchObject({
			answerSentences: 0,
			answerMaxThreeSentences: false,
			cut: false,
			pass: false,
		});
	});

	it('a three-sentence answer shortened only by the 600-character cut is not cut', () => {
		const long = `Cloudflare runs your code ${'and scales it '.repeat(28)}today. It is ${'very '.repeat(60)}fast. It is cheap.`;
		const shortened = cleanSummary(long);
		expect(shortened?.endsWith('…')).toBe(true);
		const check = checkSummary(shortened, title, long);
		expect(check.sentences).toBeLessThan(3);
		expect(check).toMatchObject({ answerSentences: 3, answerMaxThreeSentences: true, cut: false });
	});

	it('three long sentences and a trailing fragment without end punctuation (stopped at max_tokens) are not cut', () => {
		// sentenceCount counts the fragment (4), but firstSentences finds only 3 ends and keeps it all; only the
		// 600-character cut shortens it, which lowers the summary's sentence count.
		const long = `Cloudflare runs your code ${'and scales it '.repeat(28)}today. It is ${'very '.repeat(60)}fast. It is cheap. And then the model stopped at`;
		expect(long.length).toBeGreaterThan(600);
		const shortened = cleanSummary(long);
		expect(shortened?.endsWith('…')).toBe(true);
		const check = checkSummary(shortened, title, long);
		expect(check.sentences).toBeLessThan(4);
		expect(check).toMatchObject({ answerSentences: 4, answerMaxThreeSentences: false, cut: false });
	});

	it('"A. B. C. D" (summary the same) counts 4 in both and is not cut', () => {
		expect(checkSummary('A. B. C. D', title, 'A. B. C. D')).toMatchObject({
			sentences: 4,
			maxThreeSentences: false,
			answerSentences: 4,
			answerMaxThreeSentences: false,
			cut: false,
		});
	});
});

describe('#48 evaluateSamples(): keeps the answer of the model that answered', () => {
	const page: PageText = { title: 'Widgets catalogue', text: 'All about widgets.' };
	const longAnswer = 'Widgets are small. They are cheap. They are useful. They are blue. They are round.';
	const cutSummary = 'Widgets are small. They are cheap. They are useful.';

	it('checks the main model answer: five sentences cut to three', async () => {
		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page),
			summarise: () => Promise.resolve({ answer: longAnswer, summary: cutSummary }),
		});

		expect(result).toMatchObject({
			status: 'evaluated',
			summary: cutSummary,
			model: SUMMARY_MODEL,
			check: { sentences: 3, answerSentences: 5, answerMaxThreeSentences: false, cut: true, pass: true },
		});
	});

	it('after a fallback, checks the fallback model answer, not the empty main answer', async () => {
		const summarise = vi.fn<SummariseFake>((model) =>
			Promise.resolve(
				model === SUMMARY_MODEL
					? { answer: '<think>One. Two. Three. Four. Five. Six.', summary: null }
					: { answer: longAnswer, summary: cutSummary },
			),
		);

		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page),
			summarise,
		});

		expect(result).toMatchObject({ model: FALLBACK_MODEL, check: { answerSentences: 5, cut: true } });
	});

	it('after a thrown error from the main model, checks the fallback answer', async () => {
		const summarise = vi.fn<SummariseFake>((model) =>
			model === SUMMARY_MODEL ? Promise.reject(new Error('5007: model busy')) : Promise.resolve(said('Widgets are small. They are cheap.')),
		);

		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page),
			summarise,
		});

		expect(result).toMatchObject({ model: FALLBACK_MODEL, check: { answerSentences: 2, answerMaxThreeSentences: true, cut: false } });
	});

	it('when both models fail, the answer check fails and nothing counts as cut', async () => {
		const [result] = await evaluateSamples([{ url: 'https://one.example/', title: 'One' }], {
			readPage: () => Promise.resolve(page),
			summarise: () => Promise.reject(new Error('model down')),
		});

		expect(result).toMatchObject({ summary: null, model: null, check: { answerSentences: 0, answerMaxThreeSentences: false, cut: false } });
	});
});

/** Seven clean samples, two whose answers were cut, one where both models failed, and one unreadable page. */
function withCuts() {
	const results = [];
	for (let n = 1; n <= 7; n++) results.push(evaluated(n));
	results.push(evaluated(8, { sentences: 3, answerSentences: 5, answerMaxThreeSentences: false, cut: true }));
	results.push(evaluated(9, { sentences: 3, answerSentences: 4, answerMaxThreeSentences: false, cut: true }));
	results.push(
		evaluated(
			10,
			{
				notEmpty: false,
				maxThreeSentences: false,
				sharesKeyword: false,
				sentences: 0,
				answerSentences: 0,
				answerMaxThreeSentences: false,
				keyword: null,
			},
			null,
		),
	);
	return [...results, unreadable(11, 'HTTP 404')];
}

describe('#48 passRates(): the answer rate and the cut count', () => {
	it('gives answerMaxThreeSentences over evaluated samples only (both-failed counts as a fail) and cut as a count', () => {
		const rates = passRates(withCuts());
		expect(rates.evaluated).toBe(10);
		expect(rates.unreadable).toBe(1);
		expect(rates.answerMaxThreeSentences).toBeCloseTo(0.7);
		expect(rates.cut).toBe(2);
	});

	it('leaves all and meetsTarget on the summary checks: cut answers still pass', () => {
		const rates = passRates(withCuts());
		expect(rates.maxThreeSentences).toBeCloseTo(0.9);
		expect(rates.all).toBeCloseTo(0.9);
		expect(rates.meetsTarget).toBe(true);
	});
});

describe('#48 evalReport(): the answer row, the cut line and the Answer sentences column', () => {
	const meta = { date: new Date('2026-12-21T10:30:00Z'), gateway: 'stash-staging' };

	it('has the answer row as a whole percent, marked as not in "All checks"', () => {
		const lines = evalReport(withCuts(), meta).split('\n');
		expect(lines).toContain('| Model answer at most three sentences (before the cut; not in "All checks") | 70% |');
		expect(lines).toContain('| All checks | 90% |');
	});

	it('says "Answers cut to three sentences: 2 of 10."', () => {
		expect(evalReport(withCuts(), meta).split('\n')).toContain('Answers cut to three sentences: 2 of 10.');
	});

	it('has an Answer sentences column right after Sentences, with each sample value', () => {
		const lines = evalReport(withCuts(), meta).split('\n');
		expect(lines).toContain('| URL | Title | Model | Sentences | Answer sentences | Keyword | Result | Summary |');
		const row8 = lines.find((line) => line.startsWith('| https://example.com/page-8 |'));
		expect(row8).toContain(`| ${SUMMARY_MODEL} | 3 | 5 | widgets | pass |`);
		const row1 = lines.find((line) => line.startsWith('| https://example.com/page-1 |'));
		expect(row1).toContain(`| ${SUMMARY_MODEL} | 1 | 1 | widgets | pass |`);
	});
});

/** U+200B, the zero-width space that breaks a GFM autolink trigger. */
const ZWSP = '\u200B';

describe('#48 noAutolink(): no GFM autolink trigger left in page text', () => {
	it.each([
		['https://evil.example', `https:${ZWSP}//evil.example`],
		['http://evil.example/a', `http:${ZWSP}//evil.example/a`],
		['ftp://files.example', `ftp:${ZWSP}//files.example`],
		['www.evil.example', `www${ZWSP}.evil.example`],
		['WWW.Evil.Example', `WWW${ZWSP}.Evil.Example`],
		['user@evil.example', `user${ZWSP}@${ZWSP}evil.example`],
		['mailto:a@b.example', `mailto:a${ZWSP}@${ZWSP}b.example`],
		['@name', `${ZWSP}@${ZWSP}name`],
		['see https://www.evil.example now', `see https:${ZWSP}//www${ZWSP}.evil.example now`],
	])('%j becomes %j', (text, expected) => {
		expect(noAutolink(text)).toBe(expected);
	});

	it.each(['Plain text, nothing to change.', 'Version 3.5: the www is gone.', 'a: b // c'])('leaves %j unchanged', (text) => {
		expect(noAutolink(text)).toBe(text);
	});
});

describe('#48 escapePageText(): & first, then escapeCell, then noAutolink', () => {
	it.each([
		['a&#64;evil.example', 'a&amp;#64;evil.example'],
		['&#64;name', '&amp;#64;name'],
		['&commat;name', '&amp;commat;name'],
		['https&#58;//evil.example', 'https&amp;#58;//evil.example'],
		['Tom & Jerry', 'Tom &amp; Jerry'],
	])('%j becomes %j (an entity never decodes to a trigger)', (text, expected) => {
		expect(escapePageText(text)).toBe(expected);
	});

	it('keeps the escapeCell escapes: pipe, brackets, < and >, newline (no double-escaped &lt;)', () => {
		expect(escapePageText('a | b [x](y) <img>\nnext')).toBe('a \\| b \\[x\\](y) &lt;img&gt; next');
	});

	it('breaks every trigger after escaping', () => {
		expect(escapePageText('Go to https://www.evil.example or a@evil.example | now')).toBe(
			`Go to https:${ZWSP}//www${ZWSP}.evil.example or a${ZWSP}@${ZWSP}evil.example \\| now`,
		);
	});
});

/** The cells of a Markdown table row (split on unescaped ` | `). */
function cells(line: string): string[] {
	return line
		.replace(/^\| /, '')
		.replace(/ \|$/, '')
		.split(/(?<!\\) \| /);
}

/** The cells of the samples-table row whose URL cell is `url`, keyed by the header names. */
function rowCells(report: string, url: string): Record<string, string> {
	const lines = report.split('\n');
	const header = cells(lines.find((line) => line.startsWith('| URL |')) ?? '');
	const row = cells(lines.find((line) => line.startsWith(`| ${url} |`)) ?? '');
	return Object.fromEntries(header.map((name, i) => [name, row[i] ?? '']));
}

/** The part of the unreadable-pages line of `url` after the URL itself: `(title): reason`. */
function unreadableText(report: string, url: string): string {
	const line = report.split('\n').find((l) => l.startsWith(`- ${url} `)) ?? '';
	return line.slice(`- ${url} `.length);
}

/** Fails when a text still holds a GFM autolink trigger: `://`, `www.` (any case) or an `@` without U+200B around it. */
function expectNoTrigger(text: string): void {
	expect(text).not.toContain('://');
	expect(text).not.toMatch(/www\./i);
	expect(text).not.toMatch(new RegExp(`@(?!${ZWSP})`));
	expect(text).not.toMatch(new RegExp(`(?<!${ZWSP})@`));
}

describe('#48 evalReport(): no live links from page-derived text', () => {
	const meta = { date: new Date('2026-12-21T10:30:00Z'), gateway: 'stash-staging' };
	const hostile = 'Visit https://evil.example, www.evil.example or mail a@evil.example';
	const sampleUrl = 'https://www.example.com/page-1';
	const failedUrl = 'https://www.example.com/page-2';
	const goneUrl = 'https://www.example.com/gone';

	/** A report with hostile text in a title, keyword, summary, error, unreadable title and reason. */
	function hostileReport(): string {
		const ok = { ...evaluated(1, { keyword: 'www.evil.example' }, `Summary. ${hostile}.`), url: sampleUrl, title: `Title ${hostile}` };
		const failed = {
			...evaluated(2, { notEmpty: false, maxThreeSentences: false, sharesKeyword: false, sentences: 0, keyword: null }, null),
			url: failedUrl,
			model: null,
			error: `upstream said ${hostile}`,
		};
		const gone = { url: goneUrl, title: `Gone ${hostile}`, status: 'unreadable' as const, reason: `HTTP 404 at ${hostile}` };
		return evalReport([ok, failed, gone], meta);
	}

	it('the title, keyword and summary cells hold no ://, www. or bare @', () => {
		const row = rowCells(hostileReport(), sampleUrl);
		expect(row.Title).toContain('evil');
		expect(row.Summary).toContain('evil');
		for (const name of ['Title', 'Keyword', 'Summary']) expectNoTrigger(row[name]);
	});

	it('the "(no summary: <error>)" cell holds no trigger', () => {
		const row = rowCells(hostileReport(), failedUrl);
		expect(row.Summary).toContain('no summary');
		expect(row.Summary).toContain('evil');
		expectNoTrigger(row.Summary);
	});

	it('the unreadable page title and reason hold no trigger', () => {
		const text = unreadableText(hostileReport(), goneUrl);
		expect(text).toContain('Gone');
		expect(text).toContain('HTTP 404');
		expectNoTrigger(text);
	});

	it('the URL column and the unreadable URL keep the sample URL as is', () => {
		const report = hostileReport();
		expect(rowCells(report, sampleUrl).URL).toBe(sampleUrl);
		expect(report.split('\n').some((line) => line.startsWith(`- ${goneUrl} (`))).toBe(true);
	});

	it('entities in a title, summary and reason show as typed (&amp;#64;, &amp;commat;) and never decode to @', () => {
		const ok = { ...evaluated(1, {}, 'Write to &#64;name or &commat;name.'), url: sampleUrl, title: 'Mail a&#64;evil.example' };
		const gone = { url: goneUrl, title: 'Gone', status: 'unreadable' as const, reason: 'blocked for &commat;name' };
		const report = evalReport([ok, gone], meta);
		const row = rowCells(report, sampleUrl);
		const reason = unreadableText(report, goneUrl);

		expect(row.Title).toContain('a&amp;#64;evil.example');
		expect(row.Summary).toContain('&amp;#64;name');
		expect(row.Summary).toContain('&amp;commat;name');
		expect(reason).toContain('&amp;commat;name');
		for (const text of [row.Title, row.Summary, reason]) {
			expect(text).not.toMatch(/&#64;|&commat;/);
			expectNoTrigger(text);
		}
	});

	it('still escapes a pipe, brackets, < and a newline in page text', () => {
		const ok = { ...evaluated(1, {}, 'A | b [x](y) <img src=x>\nnext.'), url: sampleUrl, title: 'JavaScript | MDN' };
		const report = evalReport([ok], meta);
		expect(report).toContain('A \\| b \\[x\\](y) &lt;img src=x&gt; next.');
		expect(report).toContain('JavaScript \\| MDN');
		expect(report).not.toContain('<img');
	});
});

describe('#48 the report formatted with Prettier (as eval/summary.eval.ts does) keeps every U+200B and &amp;', () => {
	it('prettier/standalone with the markdown parser and the repo config keeps them all', async () => {
		const { format } = await import('prettier/standalone');
		const markdown = await import('prettier/plugins/markdown');
		const options = JSON.parse(prettierrc) as Record<string, unknown>;
		const ok = {
			...evaluated(1, {}, 'See https://evil.example and www.evil.example, mail a@evil.example or &#64;name & co.'),
			title: 'Docs @ www.example.org',
		};
		const report = evalReport([ok, unreadable(2, 'HTTP 404 at https://evil.example &commat;x')], {
			date: new Date('2026-12-21T10:30:00Z'),
			gateway: 'stash-staging',
		});

		const formatted = await format(report, { ...options, parser: 'markdown', plugins: [markdown] });

		const count = (text: string, part: string): number => text.split(part).length - 1;
		expect(count(report, ZWSP)).toBeGreaterThanOrEqual(8);
		expect(count(formatted, ZWSP)).toBe(count(report, ZWSP));
		expect(count(report, '&amp;')).toBeGreaterThanOrEqual(3);
		expect(count(formatted, '&amp;')).toBe(count(report, '&amp;'));
	});
});

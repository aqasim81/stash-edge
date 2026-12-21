import { pageText, type PageText } from './browser-run';
import { extractTitle, fetchPage } from './fetch-page';
import { assertPublicHost } from './resolve-host';
import { answerText, FALLBACK_MODEL, MAX_SENTENCES, SUMMARY_MODEL, type SummaryModel } from './summary';

/** The share of summaries that must pass all checks (PRD 6.8). */
export const TARGET_PASS_RATE = 0.9;

/** A sample page from `docs/CHECKLIST.md`: its URL and its expected title. */
export type Sample = { url: string; title: string };

/**
 * The checks of one summary; `keyword` is the title keyword that matched, `note` explains a title without keywords.
 * `answerSentences`, `answerMaxThreeSentences` and `cut` check the model's answer before `cleanSummary` cuts it; they
 * are reported but not part of `pass`.
 */
export type SummaryCheck = {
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

/** A sample that was read and summarised (or both models failed). */
export type EvaluatedResult = Sample & {
	status: 'evaluated';
	summary: string | null;
	model: string | null;
	error?: string;
	check: SummaryCheck;
};

/** A sample whose page could not be read; it is left out of the rates. */
export type UnreadableResult = Sample & { status: 'unreadable'; reason: string };

/** The result of one sample. */
export type EvalResult = EvaluatedResult | UnreadableResult;

/** A model's raw answer and the summary the app keeps from it (`summaryAnswer` in `src/summary.ts`). */
export type ModelAnswer = { answer: string | null; summary: string | null };

/** What `evaluateSamples` needs: a page reader and the summary step for one model. */
export type EvalDeps = {
	readPage: (url: string) => Promise<PageText>;
	summarise: (model: SummaryModel, linkId: string, page: PageText) => Promise<ModelAnswer>;
};

/**
 * Pass rates (0..1) over evaluated samples only, and whether all checks together meet the target.
 * `answerMaxThreeSentences` is report-only (not in `all`); `cut` is a count of answers cut to three sentences.
 */
export type PassRates = {
	evaluated: number;
	unreadable: number;
	notEmpty: number;
	maxThreeSentences: number;
	sharesKeyword: number;
	answerMaxThreeSentences: number;
	cut: number;
	all: number;
	meetsTarget: boolean;
};

/** Title words that say nothing about the page: English filler and title boilerplate. */
const STOP_WORDS = new Set([
	'the',
	'and',
	'for',
	'with',
	'from',
	'that',
	'this',
	'your',
	'you',
	'are',
	'its',
	'our',
	'about',
	'into',
	'docs',
	'documentation',
	'overview',
	'home',
	'page',
	'github',
	'wikipedia',
	'welcome',
	'official',
	'site',
	'website',
]);

/** The `<url> <title>` lines under `# Sample URLs` (up to the next `# ` heading); other lines are ignored. */
export function parseSampleUrls(markdown: string): Sample[] {
	const samples: Sample[] = [];
	let inSection = false;
	for (const line of markdown.split('\n')) {
		if (line.startsWith('# ')) {
			inSection = line.trim() === '# Sample URLs';
			continue;
		}
		const match = /^(https?:\/\/\S+)\s+(.+)$/.exec(line.trim());
		if (inSection && match) samples.push({ url: match[1], title: match[2].trim() });
	}
	return samples;
}

/** The lower-case words of a text, split on anything that is not a Unicode letter or digit. */
function words(text: string): string[] {
	return text
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word !== '');
}

/** A word without one trailing `s`, so `worker` matches `workers`. */
const stem = (word: string): string => (word.endsWith('s') ? word.slice(0, -1) : word);

/** The title's keywords: lower-case words of at least 3 characters, stop words and boilerplate dropped. */
export function titleKeywords(title: string): string[] {
	return [...new Set(words(title).filter((word) => word.length >= 3 && !STOP_WORDS.has(word)))];
}

/**
 * Sentences in a text: parts split after `.`, `!` or `?` followed by whitespace (the sentence end `cleanSummary` uses,
 * so `…` mid-text does not fail a summary the app keeps); 0 for empty text.
 */
export function sentenceCount(text: string): number {
	return text
		.trim()
		.split(/(?<=[.!?])\s+/)
		.filter((part) => part !== '').length;
}

/**
 * The answer checks: sentences in the model's answer without reasoning and Markdown markers (0 for none), at most
 * three of them (no answer fails), and `cut` when the three-sentence cut dropped sentences (more than three in the
 * answer and more than in the summary; the 600-character cut alone does not count).
 */
function checkAnswer(
	answer: string | null | undefined,
	sentences: number,
): Pick<SummaryCheck, 'answerSentences' | 'answerMaxThreeSentences' | 'cut'> {
	const answerSentences = answer ? sentenceCount(answerText(answer)) : 0;
	return {
		answerSentences,
		answerMaxThreeSentences: answerSentences >= 1 && answerSentences <= MAX_SENTENCES,
		cut: answerSentences > MAX_SENTENCES && answerSentences > sentences,
	};
}

/**
 * Checks a summary: not empty, at most three sentences, shares a keyword with the title; `pass` needs all three.
 * The model's `answer` before the cut is checked as well, for the report only (`checkAnswer`).
 */
export function checkSummary(summary: string | null, title: string, answer?: string | null): SummaryCheck {
	const keywords = titleKeywords(title);
	const note = keywords.length === 0 ? { note: 'no keyword in title' } : {};
	const text = summary?.trim() ?? '';
	if (text === '') {
		const empty = { notEmpty: false, maxThreeSentences: false, sharesKeyword: false, sentences: 0, keyword: null, pass: false };
		return { ...empty, ...checkAnswer(answer, 0), ...note };
	}
	const sentences = sentenceCount(text);
	const summaryStems = new Set(words(text).map(stem));
	const keyword = keywords.find((word) => summaryStems.has(stem(word))) ?? null;
	// PRD 6.8's "three": the app's limit, pinned to 3 by test/summary.test.ts; the count above is the eval's own.
	const maxThreeSentences = sentences <= MAX_SENTENCES;
	const sharesKeyword = keyword !== null;
	const pass = maxThreeSentences && sharesKeyword;
	return { notEmpty: true, maxThreeSentences, sharesKeyword, sentences, ...checkAnswer(answer, sentences), keyword, pass, ...note };
}

/**
 * Page-derived text safe in a Markdown table cell: a backslash before `\`, `|`, `[` and `]` (no cell break, link or
 * image), `<` and `>` as entities, newlines as spaces.
 */
export function escapeCell(text: string): string {
	return text
		.replaceAll('\\', '\\\\')
		.replaceAll('|', '\\|')
		.replaceAll('[', '\\[')
		.replaceAll(']', '\\]')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replace(/\r?\n/g, ' ');
}

/** U+200B, the zero-width space that breaks a GFM autolink trigger without a visible change. */
const ZWSP = '\u200B';

/**
 * Breaks every GFM autolink trigger with U+200B (cmark-gfm's `autolink.c`): `://` (any scheme), `www.` (any case) and
 * `@` (emails, `mailto:`/`xmpp:` links and github.com's `@name` mentions). A backslash would not stop the `@` trigger.
 */
export function noAutolink(text: string): string {
	return text
		.replaceAll('://', `:${ZWSP}//`)
		.replace(/(www)\./gi, `$1${ZWSP}.`)
		.replaceAll('@', `${ZWSP}@${ZWSP}`);
}

/**
 * Page-derived text for the report (title, keyword, summary, error, reason): `&` as `&amp;` first, so no entity
 * decodes to a trigger (`&#64;`), then `escapeCell`, then `noAutolink`, so it renders as text without live links.
 */
export function escapePageText(text: string): string {
	return noAutolink(escapeCell(text.replaceAll('&', '&amp;')));
}

/** Stops the run at once with `no_ai_gateway` when no gateway is set, instead of reporting 0% for every sample. */
export function assertGateway(id: string | undefined): asserts id is string {
	if (!id) throw new Error('no_ai_gateway');
}

/**
 * Reads a sample page like the Workflow's fallback path (`convertPage` in `src/page-fallback.ts`), without R2: the
 * eval keeps nothing. `fetchPage` (SSRF check on every hop, 512 KB cap), `toMarkdown()`, then `pageText()`. A
 * conversion error throws `to_markdown_failed: <error>`, the same text as `convertPage`.
 *
 * Every hop's host is resolved with DoH (`assertPublicHost`) before it is fetched, since Node, unlike a deployed
 * Worker, reaches private addresses: such a name throws `blocked_address: <host> resolves to <address>`. Limit: time
 * of check only; Node looks the name up again for the fetch (DNS rebinding).
 */
export async function readSamplePage(ai: Ai, url: string): Promise<PageText> {
	const { html } = await fetchPage(url, assertPublicHost);
	const converted = await ai.toMarkdown({ name: 'page.html', blob: new Blob([html], { type: 'text/html' }) });
	if (converted.format === 'error') throw new Error(`to_markdown_failed: ${converted.error}`);
	return pageText(converted.data, extractTitle(html));
}

/** The message of a thrown value. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Summarises one page like the Workflow: the main model, then the fallback on an error or an empty summary. Keeps the
 * answer of the model whose summary is used; none when both failed.
 */
async function summariseWithFallback(
	summarise: EvalDeps['summarise'],
	linkId: string,
	page: PageText,
): Promise<ModelAnswer & { model: string | null; error?: string }> {
	let error: string | undefined;
	for (const model of [SUMMARY_MODEL, FALLBACK_MODEL] as const) {
		try {
			const { answer, summary } = await summarise(model, linkId, page);
			if (summary !== null) return { answer, summary, model };
		} catch (e) {
			error = messageOf(e);
		}
	}
	const none = { answer: null, summary: null, model: null };
	return error === undefined ? none : { ...none, error };
}

/** Reads, summarises and checks one sample; a page that cannot be read gives an `unreadable` result. */
async function evaluateSample(sample: Sample, linkId: string, deps: EvalDeps): Promise<EvalResult> {
	let page: PageText;
	try {
		page = await deps.readPage(sample.url);
	} catch (e) {
		return { ...sample, status: 'unreadable', reason: messageOf(e) };
	}
	const title = page.title ?? sample.title;
	const { answer, ...result } = await summariseWithFallback(deps.summarise, linkId, page);
	return { url: sample.url, title, status: 'evaluated', ...result, check: checkSummary(result.summary, title, answer) };
}

/** Evaluates the samples one at a time (no burst against the gateway's rate limit), linkId `eval-<n>`. */
export async function evaluateSamples(samples: Sample[], deps: EvalDeps): Promise<EvalResult[]> {
	const results: EvalResult[] = [];
	for (const [index, sample] of samples.entries()) {
		results.push(await evaluateSample(sample, `eval-${index + 1}`, deps));
	}
	return results;
}

/** The share of evaluated results for which `passes` holds; 0 when none was evaluated. */
function rate(results: EvaluatedResult[], passes: (check: SummaryCheck) => boolean): number {
	return results.length === 0 ? 0 : results.filter((result) => passes(result.check)).length / results.length;
}

/** The results whose page was read and summarised. */
function evaluatedOnly(results: EvalResult[]): EvaluatedResult[] {
	return results.filter((result): result is EvaluatedResult => result.status === 'evaluated');
}

/** Pass rates per check and for all checks, over evaluated samples only. */
export function passRates(results: EvalResult[]): PassRates {
	const evaluated = evaluatedOnly(results);
	const all = rate(evaluated, (check) => check.pass);
	return {
		evaluated: evaluated.length,
		unreadable: results.length - evaluated.length,
		notEmpty: rate(evaluated, (check) => check.notEmpty),
		maxThreeSentences: rate(evaluated, (check) => check.maxThreeSentences),
		sharesKeyword: rate(evaluated, (check) => check.sharesKeyword),
		answerMaxThreeSentences: rate(evaluated, (check) => check.answerMaxThreeSentences),
		cut: evaluated.filter((result) => result.check.cut).length,
		all,
		meetsTarget: evaluated.length > 0 && all >= TARGET_PASS_RATE - 1e-9,
	};
}

/** A rate as a whole percent. */
const percent = (value: number): string => `${Math.round(value * 100)}%`;

/** The table row of one evaluated sample; page-derived text is escaped and holds no live link (the URL keeps its link). */
function sampleRow(result: EvaluatedResult): string {
	const { check } = result;
	const summary = result.summary ?? (result.error ? `(no summary: ${result.error})` : '(no summary)');
	return `| ${[
		escapeCell(result.url),
		escapePageText(result.title),
		result.model ?? 'none',
		String(check.sentences),
		String(check.answerSentences),
		escapePageText(check.keyword ?? check.note ?? 'none'),
		check.pass ? 'pass' : 'fail',
		escapePageText(summary),
	].join(' | ')} |`;
}

/** The Markdown of `docs/eval-report.md`: run details, rates against the target, every sample and unreadable page. */
export function evalReport(results: EvalResult[], meta: { date: Date; gateway: string }): string {
	const rates = passRates(results);
	const evaluated = evaluatedOnly(results);
	const unreadable = results.filter((result): result is UnreadableResult => result.status === 'unreadable');
	return [
		'# Summary evaluation',
		'',
		`Run: ${meta.date.toISOString().slice(0, 16).replace('T', ' ')} UTC. AI Gateway: \`${escapeCell(meta.gateway)}\`.`,
		`Main model: \`${SUMMARY_MODEL}\`; fallback model: \`${FALLBACK_MODEL}\`.`,
		`Samples evaluated: ${rates.evaluated}; unreadable: ${rates.unreadable}.`,
		'',
		'## Pass rates',
		'',
		'| Check | Pass rate |',
		'| --- | --- |',
		`| Not empty | ${percent(rates.notEmpty)} |`,
		`| At most three sentences | ${percent(rates.maxThreeSentences)} |`,
		`| Shares a title keyword | ${percent(rates.sharesKeyword)} |`,
		`| All checks | ${percent(rates.all)} |`,
		`| Model answer at most three sentences (before the cut; not in "All checks") | ${percent(rates.answerMaxThreeSentences)} |`,
		'',
		`Answers cut to three sentences: ${rates.cut} of ${rates.evaluated}.`,
		'',
		`Target: ${percent(TARGET_PASS_RATE)} of summaries pass all checks`,
		'',
		`Result: ${rates.meetsTarget ? 'meets the target' : 'below the target'}`,
		'',
		'## Samples',
		'',
		'| URL | Title | Model | Sentences | Answer sentences | Keyword | Result | Summary |',
		'| --- | --- | --- | --- | --- | --- | --- | --- |',
		...evaluated.map(sampleRow),
		'',
		'## Unreadable pages',
		'',
		...(unreadable.length === 0
			? ['None.']
			: unreadable.map((result) => `- ${escapeCell(result.url)} (${escapePageText(result.title)}): ${escapePageText(result.reason)}`)),
		'',
		'## Notes',
		'',
		'AI Gateway caches identical requests for a day, so a re-run within a day may show cached answers.',
		'The app keeps at most three sentences of an answer (`cleanSummary`), so "At most three sentences" checks the',
		"app's limit; the model-answer row and the `Answer sentences` column check the model itself. The answer is the",
		'model\'s text without `<think>` blocks and Markdown markers, not byte for byte; "cut" counts only the',
		'three-sentence cut, not the 600-character cut. A sample without an answer counts as a fail in the answer row.',
		'To run it again: `npx wrangler login`, then `npm run eval`.',
		'',
	].join('\n');
}

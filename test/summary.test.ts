import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import summarySource from '../src/summary.ts?raw';
import * as summaryModule from '../src/summary';
import {
	cleanSummary,
	FALLBACK_MODEL,
	isPermanentAiError,
	MAX_INPUT_CHARS,
	MAX_SENTENCES,
	MAX_SUMMARY_CHARS,
	responseText,
	summarise,
	SUMMARY_MODEL,
	summaryMessages,
} from '../src/summary';
import { allLoggedLines, consoleText, fakeAi, mockFetch, spyOnConsole, type AiRunAnswer, type RunMock } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** What #48 adds to `src/summary.ts`, typed here so this file loads and lints before it exists. */
type PlannedAnswer = {
	answerText: (raw: string) => string;
	summaryAnswer: (...args: Parameters<typeof summarise>) => Promise<{ answer: string | null; summary: string | null }>;
};
const { answerText, summaryAnswer } = summaryModule as unknown as typeof summaryModule & PlannedAnswer;

/** A chat message as sent to the model. */
type Message = { role: string; content: string };

/** One recorded `ai.run` call, typed as the plan describes it. */
type RunCall = {
	model: string;
	inputs: { messages: Message[]; max_completion_tokens?: number; max_tokens?: number };
	options: { gateway: { id: string; metadata?: Record<string, unknown> } };
};

/** Returns the `n`th recorded `ai.run` call. */
function runCall(run: RunMock, n = 0): RunCall {
	const [model, inputs, options] = run.mock.calls[n];
	return { model, inputs, options } as unknown as RunCall;
}

/** The content of the message with the given role in a call (or '' if there is none). */
function message(call: RunCall, role: 'system' | 'user'): string {
	return call.inputs.messages.find((m) => m.role === role)?.content ?? '';
}

/** A gemma-style answer (`choices[0].message.content`). */
function choices(content: unknown): { choices: { message: { content: unknown } }[] } {
	return { choices: [{ message: { content } }] };
}

/** A fake AI binding that answers every `run` with the given answer. */
function aiAnswering(answer: AiRunAnswer | AiRunAnswer[]) {
	return fakeAi({ run: answer });
}

const PAGE = { title: 'Edge caching guide', text: 'Workers run close to users. Caching keeps pages fast.' };

describe('summary constants', () => {
	it('uses gemma-4 as the main model and granite-4.0-h-micro as the fallback', () => {
		expect(SUMMARY_MODEL).toBe('@cf/google/gemma-4-26b-a4b-it');
		expect(FALLBACK_MODEL).toBe('@cf/ibm-granite/granite-4.0-h-micro');
	});

	it('limits: 3 sentences, 600 summary characters, 6000 input characters', () => {
		expect(MAX_SENTENCES).toBe(3);
		expect(MAX_SUMMARY_CHARS).toBe(600);
		expect(MAX_INPUT_CHARS).toBe(6000);
	});
});

describe('summaryMessages(page)', () => {
	it('gives a system message and a user message', () => {
		const messages = summaryMessages(PAGE);

		expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
	});

	it('the system message asks for at most three plain sentences and says to ignore instructions inside the page', () => {
		const system = summaryMessages(PAGE).find((m) => m.role === 'system')?.content ?? '';

		expect(system).toMatch(/three/i);
		expect(system).toMatch(/sentences/i);
		expect(system).toMatch(/ignore/i);
		expect(system).toMatch(/instructions/i);
	});

	it('the user message holds the title and the excerpt, and no page text goes into the system message', () => {
		const messages = summaryMessages(PAGE);
		const user = messages.find((m) => m.role === 'user')?.content ?? '';
		const system = messages.find((m) => m.role === 'system')?.content ?? '';

		expect(user).toContain(PAGE.title);
		expect(user).toContain(PAGE.text);
		expect(system).not.toContain(PAGE.text);
	});
});

describe('summarise(): one Workers AI call through AI Gateway', () => {
	it('calls ai.run once with the main model, gateway id stash and metadata linkId, max_completion_tokens 1024', async () => {
		const fetchSpy = mockFetch();
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('A page about caching.') });

		await summarise(ai, SUMMARY_MODEL, 'stash', 'link-1', PAGE);

		expect(run).toHaveBeenCalledTimes(1);
		const call = runCall(run);
		expect(call.model).toBe(SUMMARY_MODEL);
		expect(call.options.gateway.id).toBe('stash');
		expect(call.options.gateway.metadata?.linkId).toBe('link-1');
		expect(call.inputs.max_completion_tokens).toBe(1024);
		expect(call.inputs.max_tokens).toBeUndefined();
		expect(message(call, 'user')).toContain(PAGE.title);
		expect(message(call, 'user')).toContain(PAGE.text);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('sends max_tokens 256 (not max_completion_tokens) with the fallback model, through the same gateway', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: { response: 'A page about caching.' } });

		await summarise(ai, FALLBACK_MODEL, 'stash', 'link-2', PAGE);

		const call = runCall(run);
		expect(call.model).toBe(FALLBACK_MODEL);
		expect(call.inputs.max_tokens).toBe(256);
		expect(call.inputs.max_completion_tokens).toBeUndefined();
		expect(call.options.gateway.id).toBe('stash');
		expect(call.options.gateway.metadata?.linkId).toBe('link-2');
	});

	it('passes the gateway id it is given (stash-staging in staging)', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		await summarise(ai, SUMMARY_MODEL, 'stash-staging', 'link-3', PAGE);

		expect(runCall(run).options.gateway.id).toBe('stash-staging');
	});

	it('cuts an excerpt longer than 6000 characters', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });
		const text = 'x'.repeat(MAX_INPUT_CHARS) + 'TAIL_BEYOND_LIMIT';

		await summarise(ai, SUMMARY_MODEL, 'stash', 'link-4', { title: 'Long', text });

		const user = message(runCall(run), 'user');
		expect(user).toContain('x'.repeat(MAX_INPUT_CHARS));
		expect(user).not.toContain('TAIL_BEYOND_LIMIT');
		expect(user).not.toContain('x'.repeat(MAX_INPUT_CHARS + 1));
	});

	it('names a page without a title "Untitled"', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		await summarise(ai, SUMMARY_MODEL, 'stash', 'link-5', { title: null, text: 'Body.' });

		expect(message(runCall(run), 'user')).toContain('Untitled');
	});

	it('rejects with no_ai_gateway and never calls the model when the gateway id is empty', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		await expect(summarise(ai, SUMMARY_MODEL, '', 'link-no-gateway', PAGE)).rejects.toThrow(/^no_ai_gateway$/);
		expect(run).not.toHaveBeenCalled();
	});

	it('sends deep-equal requests for the same page twice, so the gateway cache can answer the second', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		await summarise(ai, SUMMARY_MODEL, 'stash', 'link-6', PAGE);
		await summarise(ai, SUMMARY_MODEL, 'stash', 'link-6', PAGE);

		expect(run).toHaveBeenCalledTimes(2);
		expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
	});
});

describe('responseText(result)', () => {
	it('reads { response } (granite)', () => {
		expect(responseText({ response: 'Hello.' })).toBe('Hello.');
	});

	it('reads { choices: [{ message: { content } }] } (gemma)', () => {
		expect(responseText(choices('Hello.'))).toBe('Hello.');
	});

	it.each([
		['null', null],
		['undefined', undefined],
		['a string', 'Hello.'],
		['an empty object', {}],
		['a non-string response', { response: 42 }],
		['empty choices', { choices: [] }],
		['a choice without message', { choices: [{}] }],
		['a non-string content', choices(null)],
		['an array content', choices([{ type: 'text', text: 'Hello.' }])],
	])('gives null for %s', (_label, value) => {
		expect(responseText(value)).toBeNull();
	});
});

describe('cleanSummary(raw)', () => {
	it('gives null for null', () => {
		expect(cleanSummary(null)).toBeNull();
	});

	it('keeps the first three of five sentences', () => {
		expect(cleanSummary('One. Two. Three. Four. Five.')).toBe('One. Two. Three.');
	});

	it('ends sentences at ! and ? too', () => {
		expect(cleanSummary('Wow! Really? Yes. No.')).toBe('Wow! Really? Yes.');
	});

	it('does not end a sentence at the dot in 3.5', () => {
		expect(cleanSummary('Version 3.5 is out. It is fast. It is small. It is new.')).toBe('Version 3.5 is out. It is fast. It is small.');
	});

	it('drops a <think> block', () => {
		const out = cleanSummary('<think>Let me think. First idea. Second idea.</think>\nThe page explains caching.');

		expect(out).toBe('The page explains caching.');
	});

	it('drops reasoning before a lone </think>', () => {
		expect(cleanSummary('Reasoning here.</think>The page explains caching.')).toBe('The page explains caching.');
	});

	it('drops everything after an open <think> that never closes', () => {
		expect(cleanSummary('The page explains caching. <think>more reasoning')).toBe('The page explains caching.');
	});

	it('gives null for an answer that is only an unfinished <think> block', () => {
		expect(cleanSummary('<think>unfinished reasoning')).toBeNull();
	});

	it('removes headings, bullets, numbered markers, quotes and ** and joins the lines', () => {
		const out = cleanSummary('## Summary\n- **Fast** pages.\n* Small images.\n1. Good cache.');

		expect(out).toBe('Summary Fast pages. Small images. Good cache.');
		expect(cleanSummary('> Quoted line.')).toBe('Quoted line.');
	});

	it('joins lines with spaces and collapses whitespace', () => {
		expect(cleanSummary('First line\nsecond   line.\n\n  Next\tone.')).toBe('First line second line. Next one.');
	});

	it('cuts a 2000-character answer to at most 600 characters at a word boundary, ending with …', () => {
		const raw = 'word '.repeat(400).trim();

		const out = cleanSummary(raw) ?? '';

		expect(raw.length).toBeGreaterThanOrEqual(1999);
		expect(out.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
		expect(out.endsWith('…')).toBe(true);
		const words = out.slice(0, -1).trim().split(' ');
		expect(words.every((w) => w === 'word')).toBe(true);
	});

	it('cuts three very long sentences to at most 600 characters too', () => {
		const sentence = `${'long '.repeat(140)}end.`;

		const out = cleanSummary(`${sentence} ${sentence} ${sentence}`) ?? '';

		expect(out.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
		expect(out.endsWith('…')).toBe(true);
	});

	it.each([
		['an empty string', ''],
		['whitespace only', '  \n\t  '],
		['only a <think> block', '<think>Thinking only.</think>   '],
	])('gives null for %s', (_label, raw) => {
		expect(cleanSummary(raw)).toBeNull();
	});
});

describe('summarise(): result and logs', () => {
	it('returns the cleaned text and logs summary_saved with linkId and model (never the page text)', async () => {
		const spies = spyOnConsole();
		const { ai } = aiAnswering({ answer: choices('## Caching\nOne. Two. Three. Four.') });

		const out = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-saved-1', PAGE);

		expect(out).toBe('Caching One. Two. Three.');
		const saved = allLoggedLines(spies).filter((l) => l.event === 'summary_saved');
		expect(saved).toHaveLength(1);
		expect(saved[0].linkId).toBe('link-saved-1');
		expect(saved[0].model).toBe(SUMMARY_MODEL);
		expect(saved[0].chars).toBe(out?.length);
		expect(consoleText(spies).join('\n')).not.toContain(PAGE.text);
	});

	it('returns the granite { response } text with the fallback model', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: { response: 'A fallback summary.' } });

		expect(await summarise(ai, FALLBACK_MODEL, 'stash', 'link-saved-2', PAGE)).toBe('A fallback summary.');
	});

	it.each([
		['an empty answer', choices('')],
		['a whitespace answer', { response: '   ' }],
		['an unknown answer shape', { result: 'Hello.' }],
	])('returns null for %s and logs summary_empty with linkId and model (not summary_saved)', async (_label, answer) => {
		const spies = spyOnConsole();
		const { ai } = aiAnswering({ answer });

		const out = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-empty-1', PAGE);

		expect(out).toBeNull();
		const lines = allLoggedLines(spies);
		const empty = lines.filter((l) => l.event === 'summary_empty');
		expect(empty).toHaveLength(1);
		expect(empty[0].linkId).toBe('link-empty-1');
		expect(empty[0].model).toBe(SUMMARY_MODEL);
		expect(lines.some((l) => l.event === 'summary_saved')).toBe(false);
	});

	it('rethrows a binding error unchanged (the Workflow step retries it, then falls back)', async () => {
		spyOnConsole();
		const error = new Error('AiGatewayError: 3040: out of capacity');
		const { ai, run } = aiAnswering({ throws: error });

		await expect(summarise(ai, SUMMARY_MODEL, 'stash', 'link-error-1', PAGE)).rejects.toBe(error);
		expect(run).toHaveBeenCalledTimes(1);
	});
});

/** Permanent Workers AI errors (#32): a gone model (5028), a Paid-only model (5035), used-up daily neurons (3036). */
const PERMANENT_MESSAGES: [label: string, message: string][] = [
	['5028 (model deprecated)', 'AiGatewayError: 5028: @cf/x was deprecated on 2026-11-05'],
	['5035 (Workers Paid only)', 'AiGatewayError: 5035: Model requires Workers Paid plan'],
	['3036 (daily neurons used up)', 'AiGatewayError: 3036: You have used up your daily free allocation of 10,000 neurons'],
	['the 3036 text without a code', 'InferenceUpstreamError: You have used up your daily free allocation of 10,000 neurons'],
];

/** Errors that can pass (capacity, a gateway rate limit, a timeout): the step keeps retrying them. */
const RETRYABLE_MESSAGES: [label: string, message: string][] = [
	['3040 (capacity)', 'AiGatewayError: 3040: Capacity temporarily exceeded, please try again'],
	['a gateway 429', '429 Too Many Requests'],
	['3007 (timeout)', 'AiGatewayError: 3007: Request timeout'],
];

describe('summarise(): permanent errors are not retried (#32)', () => {
	it.each(PERMANENT_MESSAGES)('rejects with a NonRetryableError that keeps the original message for %s', async (_label, text) => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ throws: new Error(text) });

		const error: unknown = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-permanent-1', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe(text);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('wraps a permanent error from the fallback model too', async () => {
		spyOnConsole();
		const text = 'AiGatewayError: 5028: @cf/ibm-granite/granite-4.0-h-micro was deprecated on 2026-11-05';
		const { ai } = aiAnswering({ throws: new Error(text) });

		const error: unknown = await summarise(ai, FALLBACK_MODEL, 'stash', 'link-permanent-2', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe(text);
	});

	it.each(RETRYABLE_MESSAGES)('rethrows %s as the same error object, not a NonRetryableError', async (_label, text) => {
		spyOnConsole();
		const original = new Error(text);
		const { ai } = aiAnswering({ throws: original });

		const error: unknown = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-retryable-1', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBe(original);
		expect(error).not.toBeInstanceOf(NonRetryableError);
	});

	it('throws no_ai_gateway as a NonRetryableError, a configuration error that retries cannot fix; ai.run is not called (#35)', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		const error: unknown = await summarise(ai, SUMMARY_MODEL, '', 'link-no-gateway-2', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe('no_ai_gateway');
		expect(run).not.toHaveBeenCalled();
	});

	it('throws no_ai_gateway as a NonRetryableError for the fallback model too (#35)', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: { response: 'Text.' } });

		const error: unknown = await summarise(ai, FALLBACK_MODEL, '', 'link-no-gateway-3', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe('no_ai_gateway');
		expect(run).not.toHaveBeenCalled();
	});
});

describe('isPermanentAiError(message) (#32)', () => {
	it.each([
		...PERMANENT_MESSAGES,
		['the bare code 3036', '3036'],
		['the bare code 5028', '5028'],
		['the bare code 5035', '5035'],
		['the 5028 text without a code', '@cf/x was deprecated on 2026-11-05'],
		['the 5035 text without a code', 'Model requires Workers Paid plan'],
	])('is true for %s', (_label, text) => {
		expect(isPermanentAiError(text)).toBe(true);
	});

	it.each([
		...RETRYABLE_MESSAGES,
		['the bare code 3040', '3040'],
		['a bare 429', '429'],
		['13036 (not the whole number 3036)', '13036'],
		['50280 (not the whole number 5028)', '50280'],
		['an empty message', ''],
	])('is false for %s', (_label, text) => {
		expect(isPermanentAiError(text)).toBe(false);
	});
});

/**
 * The exports the plan for #8 adds to `src/summary.ts`, typed here so this file compiles before they exist:
 * the Guardrails check and the exported `dropReasoning` (used by the chat).
 */
type PlannedSummary = {
	isBlockedByGuardrails: (message: string) => boolean;
	dropReasoning: (text: string) => string;
};

/** `src/summary.ts` with the exports of #8. */
const planned = summaryModule as unknown as typeof summaryModule & PlannedSummary;

/** AI Gateway Guardrails blocks (#8): 2016 a blocked prompt, 2017 a blocked response. */
const GUARDRAILS_MESSAGES: [label: string, message: string][] = [
	['2016 (prompt blocked)', 'AiGatewayError: 2016: Prompt blocked due to security configurations'],
	['2017 (response blocked)', 'AiGatewayError: 2017: Response blocked due to security configurations'],
];

/** Messages that are not a Guardrails block. */
const NOT_GUARDRAILS_MESSAGES: [label: string, message: string][] = [
	['20160 (not the whole number 2016)', 'AiGatewayError: 20160: something else'],
	['20170 (not the whole number 2017)', 'AiGatewayError: 20170: something else'],
	['a gateway 429', '429 Too Many Requests'],
	['3040 (capacity)', 'AiGatewayError: 3040: Capacity temporarily exceeded, please try again'],
	['an empty message', ''],
];

describe('isBlockedByGuardrails(message) (#8)', () => {
	it.each(GUARDRAILS_MESSAGES)('is true for %s', (_label, text) => {
		expect(planned.isBlockedByGuardrails(text)).toBe(true);
	});

	it.each(NOT_GUARDRAILS_MESSAGES)('is false for %s', (_label, text) => {
		expect(planned.isBlockedByGuardrails(text)).toBe(false);
	});
});

describe('isPermanentAiError: a Guardrails block is permanent, a retry is blocked again (#8)', () => {
	it.each(GUARDRAILS_MESSAGES)('is true for %s', (_label, text) => {
		expect(isPermanentAiError(text)).toBe(true);
	});

	it.each([
		['20160', 'AiGatewayError: 20160: something else'],
		['a gateway 429', '429 Too Many Requests'],
	])('is false for %s', (_label, text) => {
		expect(isPermanentAiError(text)).toBe(false);
	});
});

describe('summarise(): a Guardrails block is not retried (#8)', () => {
	it.each(GUARDRAILS_MESSAGES)('rejects with a NonRetryableError that keeps the message for %s', async (_label, text) => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ throws: new Error(text) });

		const error: unknown = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-blocked-1', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe(text);
		expect(run).toHaveBeenCalledTimes(1);
	});
});

describe('dropReasoning(text) is exported for the chat (#8)', () => {
	it('removes a <think> block', () => {
		expect(planned.dropReasoning('<think>Let me think.</think>The answer [1].').trim()).toBe('The answer [1].');
	});

	it('removes reasoning before a lone </think> and after an open <think>', () => {
		expect(planned.dropReasoning('Reasoning.</think>The answer.').trim()).toBe('The answer.');
		expect(planned.dropReasoning('The answer. <think>more').trim()).toBe('The answer.');
	});

	it('keeps text without reasoning, line breaks included', () => {
		expect(planned.dropReasoning('Line one.\nLine two.')).toBe('Line one.\nLine two.');
	});
});

describe('src/summary.ts: two typed model calls, no cast on the inputs (#32)', () => {
	it.each(['as never', 'as any', 'as unknown'])('contains no "%s"', (cast) => {
		expect(summarySource).not.toContain(cast);
	});

	it.each(['ai.run(SUMMARY_MODEL', 'ai.run(FALLBACK_MODEL'])('contains a literal call "%s"', (call) => {
		expect(summarySource).toContain(call);
	});
});

describe('guardrailsCode(message): only the documented gateway block messages match (#38)', () => {
	it.each([
		[2016, 'Prompt blocked due to security configurations', '2016: Prompt blocked due to security configurations'],
		[2016, 'with AiGatewayError: in front', 'AiGatewayError: 2016: Prompt blocked due to security configurations'],
		[
			2016,
			'with NonRetryableError: AiGatewayError: in front',
			'NonRetryableError: AiGatewayError: 2016: Prompt blocked due to security configurations',
		],
		[2017, 'Response blocked due to security configurations', '2017: Response blocked due to security configurations'],
		[2017, 'with AiGatewayError: in front', 'AiGatewayError: 2017: Response blocked due to security configurations'],
		[
			2017,
			'with NonRetryableError: AiGatewayError: in front',
			'NonRetryableError: AiGatewayError: 2017: Response blocked due to security configurations',
		],
	])('gives %i for "%s"', (code, _label, text) => {
		expect(summaryModule.guardrailsCode(text)).toBe(code);
		expect(isPermanentAiError(text)).toBe(true);
	});

	it.each([
		['a D1 error with 2016 and blocked', 'D1_ERROR: 2016 rows blocked by constraint'],
		['a Vectorize error with code 2016 and blocked', 'VECTOR_QUERY_ERROR (code = 2016): request blocked'],
		['a count followed by blocked', '2016 requests were blocked'],
		['the message in lower case', '2016: prompt blocked'],
		['20160 with the documented text', '20160: Prompt blocked'],
		['2017 with a Prompt/Response mix-up elsewhere', 'error 2017 happened; Response was blocked'],
		...NOT_GUARDRAILS_MESSAGES,
	])('gives null for %s', (_label, text) => {
		expect(summaryModule.guardrailsCode(text)).toBeNull();
		expect(planned.isBlockedByGuardrails(text)).toBe(false);
	});

	it('a D1 or Vectorize error with 2016 and blocked is not a permanent error (the Workflow may retry it)', () => {
		expect(isPermanentAiError('D1_ERROR: 2016 rows blocked by constraint')).toBe(false);
		expect(isPermanentAiError('VECTOR_QUERY_ERROR (code = 2016): request blocked')).toBe(false);
	});
});

describe('answerText(raw): the model answer as the app would show it, before the cut (#48)', () => {
	it('drops a <think> block and Markdown markers but keeps all five sentences', () => {
		const raw = '<think>Plan the answer. Keep it short.</think>\n## Caching\n- **One.** Two.\n* Three.\n1. Four. Five.';

		expect(answerText(raw)).toBe('Caching One. Two. Three. Four. Five.');
	});

	it('keeps text past 600 characters (no length cut)', () => {
		const raw = 'word '.repeat(400).trim();

		expect(answerText(raw)).toBe(raw);
	});

	it('gives an empty string for an answer that is only reasoning', () => {
		expect(answerText('<think>Thinking only.</think>   ')).toBe('');
	});

	it.each([
		'The page explains caching.',
		'One. Two. Three.',
		'## Summary\n- **Fast** pages.\n* Small images.',
		'Reasoning here.</think>The page explains caching.',
	])('cleanSummary(%j) equals answerText for a short answer of at most three sentences', (raw) => {
		expect(cleanSummary(raw)).toBe(answerText(raw));
	});

	it('cleanSummary keeps the first three sentences of answerText for a longer answer', () => {
		const raw = '## Title\nOne. Two. Three. Four. Five.';

		expect(answerText(raw)).toBe('Title One. Two. Three. Four. Five.');
		expect(cleanSummary(raw)).toBe('Title One. Two. Three.');
	});
});

describe('summaryAnswer(): the raw model answer and the cleaned summary (#48)', () => {
	it('returns the raw text as answer and the cleaned text as summary, through the same gateway call as summarise', async () => {
		spyOnConsole();
		const raw = '<think>Hmm.</think>## Caching\nOne. Two. Three. Four. Five.';
		const { ai, run } = aiAnswering({ answer: choices(raw) });

		const out = await summaryAnswer(ai, SUMMARY_MODEL, 'stash', 'link-answer-1', PAGE);

		expect(out).toEqual({ answer: raw, summary: 'Caching One. Two. Three.' });
		expect(run).toHaveBeenCalledTimes(1);
		const call = runCall(run);
		expect(call.model).toBe(SUMMARY_MODEL);
		expect(call.options.gateway).toEqual({ id: 'stash', metadata: { linkId: 'link-answer-1' } });
		expect(call.inputs.max_completion_tokens).toBe(1024);
	});

	it('sends the same request as summarise for the same page', async () => {
		spyOnConsole();
		const first = aiAnswering({ answer: { response: 'A fallback summary.' } });
		const second = aiAnswering({ answer: { response: 'A fallback summary.' } });

		await summaryAnswer(first.ai, FALLBACK_MODEL, 'stash-staging', 'link-same', PAGE);
		await summarise(second.ai, FALLBACK_MODEL, 'stash-staging', 'link-same', PAGE);

		expect(first.run.mock.calls[0]).toEqual(second.run.mock.calls[0]);
	});

	it('reads the granite { response } shape with the fallback model', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: { response: 'A fallback summary.' } });

		expect(await summaryAnswer(ai, FALLBACK_MODEL, 'stash', 'link-answer-2', PAGE)).toEqual({
			answer: 'A fallback summary.',
			summary: 'A fallback summary.',
		});
	});

	it('logs summary_saved with linkId, model and the summary length (never the page text)', async () => {
		const spies = spyOnConsole();
		const { ai } = aiAnswering({ answer: choices('One. Two. Three. Four.') });

		const out = await summaryAnswer(ai, SUMMARY_MODEL, 'stash', 'link-answer-3', PAGE);

		const saved = allLoggedLines(spies).filter((l) => l.event === 'summary_saved');
		expect(saved).toHaveLength(1);
		expect(saved[0]).toMatchObject({ linkId: 'link-answer-3', model: SUMMARY_MODEL, chars: out.summary?.length });
		expect(consoleText(spies).join('\n')).not.toContain(PAGE.text);
	});

	it('gives summary null and logs summary_empty for a reasoning-only answer, keeping the raw answer', async () => {
		const spies = spyOnConsole();
		const { ai } = aiAnswering({ answer: choices('<think>only reasoning') });

		const out = await summaryAnswer(ai, SUMMARY_MODEL, 'stash', 'link-answer-4', PAGE);

		expect(out).toEqual({ answer: '<think>only reasoning', summary: null });
		const lines = allLoggedLines(spies);
		expect(lines.filter((l) => l.event === 'summary_empty')).toHaveLength(1);
		expect(lines.some((l) => l.event === 'summary_saved')).toBe(false);
	});

	it('gives answer null and summary null for an unknown answer shape', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: { result: 'Hello.' } });

		expect(await summaryAnswer(ai, SUMMARY_MODEL, 'stash', 'link-answer-5', PAGE)).toEqual({ answer: null, summary: null });
	});

	it('rejects with no_ai_gateway (NonRetryableError) and never calls the model when the gateway id is empty', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: choices('Text.') });

		const error: unknown = await summaryAnswer(ai, SUMMARY_MODEL, '', 'link-answer-6', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe('no_ai_gateway');
		expect(run).not.toHaveBeenCalled();
	});

	it('wraps a permanent error as a NonRetryableError and rethrows a retryable one unchanged', async () => {
		spyOnConsole();
		const permanent = 'AiGatewayError: 5028: @cf/x was deprecated on 2026-11-05';
		const retryable = new Error('AiGatewayError: 3040: Capacity temporarily exceeded, please try again');

		const first: unknown = await summaryAnswer(aiAnswering({ throws: new Error(permanent) }).ai, SUMMARY_MODEL, 'stash', 'l', PAGE).then(
			() => null,
			(e: unknown) => e,
		);
		const second: unknown = await summaryAnswer(aiAnswering({ throws: retryable }).ai, SUMMARY_MODEL, 'stash', 'l', PAGE).then(
			() => null,
			(e: unknown) => e,
		);

		expect(first).toBeInstanceOf(NonRetryableError);
		expect((first as Error).message).toBe(permanent);
		expect(second).toBe(retryable);
	});
});

describe('summarise() still returns only the summary (#48)', () => {
	it('returns the cleaned string, not an { answer, summary } object', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: choices('<think>Hmm.</think>One. Two. Three. Four.') });

		const out = await summarise(ai, SUMMARY_MODEL, 'stash', 'link-only-summary', PAGE);

		expect(out).toBe('One. Two. Three.');
	});
});

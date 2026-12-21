import { NonRetryableError } from 'cloudflare:workflows';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as searchIndexModule from '../src/search-index';
import {
	embed,
	EMBEDDING_DIMENSIONS,
	EMBEDDING_MODEL,
	EMBEDDING_POOLING,
	embeddingText,
	indexLink,
	MAX_EMBED_CHARS,
	type SearchIndex,
} from '../src/search-index';
import { allLoggedLines, fakeAi, fakeIndex, fakeVector, mockFetch, spyOnConsole, type AiRunAnswer, type RunMock } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * The exports the plan for #35 adds to `src/search-index.ts`, typed here so this file compiles before they exist:
 * the token budget, the token estimate and the vector removal.
 */
type PlannedSearchIndex = {
	MAX_EMBED_TOKENS: number;
	estimateTokens: (text: string) => number;
	removeVector: (index: SearchIndex, linkId: string) => Promise<{ removed: string }>;
};

/** `src/search-index.ts` with the exports of #35. */
const planned = searchIndexModule as unknown as typeof searchIndexModule & PlannedSearchIndex;

/** `n` CJK characters (a dense non-Latin page: one token per character). */
function cjk(n: number): string {
	const chars = '東京都日本語文章検索要約';
	return Array.from({ length: n }, (_, i) => chars[i % chars.length]).join('');
}

/** True when the text has a UTF-16 surrogate without its pair (a character cut in half). */
function hasLoneSurrogate(text: string): boolean {
	return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/** One recorded `ai.run` call of an embedding, typed as the plan describes it. */
type EmbedCall = {
	model: string;
	inputs: { text: string[]; pooling?: string };
	options: { gateway: { id: string; metadata?: Record<string, unknown> } };
};

/** Returns the `n`th recorded `ai.run` call. */
function embedCall(run: RunMock, n = 0): EmbedCall {
	const [model, inputs, options] = run.mock.calls[n];
	return { model, inputs, options } as unknown as EmbedCall;
}

/** A bge-style embedding answer: `{ shape, data, pooling }`. */
function embedding(data: number[][]): { shape: number[]; data: number[][]; pooling: string } {
	return { shape: [data.length, data[0]?.length ?? 0], data, pooling: 'cls' };
}

/** A fake AI binding that answers every `run` with the given answer. */
function aiAnswering(answer: AiRunAnswer | AiRunAnswer[]) {
	return fakeAi({ run: answer });
}

/** Calls `embed` and returns what it rejected with (fails the test if it resolved). */
async function embedError(...args: Parameters<typeof embed>): Promise<unknown> {
	try {
		await embed(...args);
	} catch (error) {
		return error;
	}
	throw new Error('embed resolved, expected a rejection');
}

describe('search index constants (#6)', () => {
	it('embeds with @cf/baai/bge-base-en-v1.5: 768 dimensions, cls pooling', () => {
		expect(EMBEDDING_MODEL).toBe('@cf/baai/bge-base-en-v1.5');
		expect(EMBEDDING_DIMENSIONS).toBe(768);
		expect(EMBEDDING_POOLING).toBe('cls');
	});

	it('cuts the embedding input to 1500 characters', () => {
		expect(MAX_EMBED_CHARS).toBe(1500);
	});
});

describe('embeddingText(title, summary, excerpt): the input of a link embedding is title + summary', () => {
	it('joins the title and the summary with a blank line', () => {
		expect(embeddingText('Edge caching guide', 'Workers cache pages close to users.', 'page excerpt')).toBe(
			'Edge caching guide\n\nWorkers cache pages close to users.',
		);
	});

	it('does not use the excerpt when there is a summary', () => {
		expect(embeddingText('Title', 'Summary.', 'secret excerpt words')).not.toContain('secret excerpt words');
	});

	it('uses Untitled for a null title', () => {
		expect(embeddingText(null, 'A summary.', 'excerpt')).toBe('Untitled\n\nA summary.');
	});

	it('uses the start of the excerpt when the summary is null, so the link is still findable', () => {
		const text = embeddingText('Title', null, 'The page excerpt starts here.');

		expect(text.startsWith('Title\n\n')).toBe(true);
		expect(text).toContain('The page excerpt starts here.');
	});

	it('cuts the text to MAX_EMBED_CHARS (1500) for a long summary, keeping the title first', () => {
		const text = embeddingText('Title', 'word '.repeat(2000), 'excerpt');

		expect(text.length).toBeLessThanOrEqual(1500);
		expect(text.length).toBeGreaterThan(1000);
		expect(text.startsWith('Title\n\nword')).toBe(true);
	});

	it('cuts the text to 1500 characters for a long excerpt (no summary)', () => {
		const text = embeddingText('Title', null, 'x'.repeat(10_000));

		expect(text.length).toBeLessThanOrEqual(1500);
		expect(text.length).toBeGreaterThan(1000);
		expect(text.startsWith('Title\n\nx')).toBe(true);
	});
});

describe('embed(ai, gatewayId, text, metadata): one Workers AI call through AI Gateway', () => {
	it('calls ai.run once with the model, { text: [text], pooling: cls }, gateway id stash and the metadata', async () => {
		const fetchSpy = mockFetch();
		spyOnConsole();
		const vector = fakeVector(0.25);
		const { ai, run } = aiAnswering({ answer: embedding([vector]) });

		await embed(ai, 'stash', 'Title\n\nSummary.', { linkId: 'link-1', kind: 'link' });

		expect(run).toHaveBeenCalledTimes(1);
		const call = embedCall(run);
		expect(call.model).toBe('@cf/baai/bge-base-en-v1.5');
		expect(call.inputs).toEqual({ text: ['Title\n\nSummary.'], pooling: 'cls' });
		expect(call.options.gateway.id).toBe('stash');
		expect(call.options.gateway.metadata).toEqual({ linkId: 'link-1', kind: 'link' });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('returns data[0], the 768 numbers of the vector', async () => {
		spyOnConsole();
		const vector = fakeVector(0.5);
		const { ai } = aiAnswering({ answer: embedding([vector]) });

		const result = await embed(ai, 'stash', 'text', { kind: 'search' });

		expect(result).toEqual(vector);
		expect(result).toHaveLength(768);
	});

	it('rejects with no_ai_gateway and never calls the model when the gateway id is empty', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: embedding([fakeVector()]) });

		await expect(embed(ai, '', 'text', { kind: 'search' })).rejects.toThrow(/^no_ai_gateway$/);
		expect(run).not.toHaveBeenCalled();
	});

	it('rejects with embedding_empty when the answer has no data[0]', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: { shape: [0, 0], data: [], pooling: 'cls' } });

		await expect(embed(ai, 'stash', 'text', { kind: 'search' })).rejects.toThrow(/embedding_empty/);
	});

	it('rejects with embedding_empty for an answer without data', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: {} });

		await expect(embed(ai, 'stash', 'text', { kind: 'search' })).rejects.toThrow(/embedding_empty/);
	});

	it('rejects with embedding_dimensions: 767 for a vector that is not 768 long, as a NonRetryableError', async () => {
		spyOnConsole();
		const { ai } = aiAnswering({ answer: embedding([fakeVector(0.1, 767)]) });

		const error = await embedError(ai, 'stash', 'text', { kind: 'search' });

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toMatch(/embedding_dimensions: 767/);
	});

	it('turns a permanent Workers AI error (3036) into a NonRetryableError with the same message', async () => {
		spyOnConsole();
		const text = 'AiGatewayError: 3036: You have used up your daily free allocation of 10,000 neurons';
		const { ai } = aiAnswering({ throws: new Error(text) });

		const error = await embedError(ai, 'stash', 'text', { linkId: 'link-3036', kind: 'link' });

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toContain(text);
	});

	it.each([
		['2016 (prompt blocked)', 'AiGatewayError: 2016: Prompt blocked due to security configurations'],
		['2017 (response blocked)', 'AiGatewayError: 2017: Response blocked due to security configurations'],
	])('turns a Guardrails block %s into a NonRetryableError with the same message (#8)', async (_label, text) => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ throws: new Error(text) });

		const error = await embedError(ai, 'stash', 'text', { linkId: 'link-blocked', kind: 'link' });

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toContain(text);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('rethrows another error as the same error object, not a NonRetryableError (the step retries it)', async () => {
		spyOnConsole();
		const original = new Error('AiGatewayError: 2003: Rate limited');
		const { ai } = aiAnswering({ throws: original });

		const error = await embedError(ai, 'stash', 'text', { linkId: 'link-429', kind: 'link' });

		expect(error).toBe(original);
		expect(error).not.toBeInstanceOf(NonRetryableError);
	});
});

describe('indexLink(index, linkId, vector): upsert with the link id as vector id', () => {
	it('calls upsert once with [{ id: linkId, values }] and never insert', async () => {
		spyOnConsole();
		const { index, upsert, insert } = fakeIndex();
		const vector = fakeVector(0.3);

		await indexLink(index, 'link-index-1', vector);

		expect(upsert).toHaveBeenCalledTimes(1);
		expect(upsert.mock.calls[0][0]).toEqual([{ id: 'link-index-1', values: vector }]);
		expect(insert).not.toHaveBeenCalled();
	});

	it('returns { indexed: linkId }', async () => {
		spyOnConsole();
		const { index } = fakeIndex();

		expect(await indexLink(index, 'link-index-2', fakeVector())).toEqual({ indexed: 'link-index-2' });
	});

	it('upserts the same id again on a retry or replay, so a link keeps one vector', async () => {
		spyOnConsole();
		const { index, upsert } = fakeIndex();

		await indexLink(index, 'link-index-3', fakeVector(0.1));
		await indexLink(index, 'link-index-3', fakeVector(0.2));

		expect(upsert.mock.calls.map(([vectors]) => vectors.map((v) => v.id))).toEqual([['link-index-3'], ['link-index-3']]);
	});

	it('logs link_indexed with the linkId and the mutationId', async () => {
		const spies = spyOnConsole();
		const { index } = fakeIndex();

		await indexLink(index, 'link-index-4', fakeVector());

		const lines = allLoggedLines(spies).filter((line) => line.event === 'link_indexed');
		expect(lines).toHaveLength(1);
		expect(lines[0].linkId).toBe('link-index-4');
		expect(lines[0].mutationId).toBe('mutation-1');
	});

	it('rejects when upsert fails (the step retries it)', async () => {
		spyOnConsole();
		const { index, upsert } = fakeIndex();
		upsert.mockImplementation(() => Promise.reject(new Error('VECTOR_UPSERT_ERROR: unavailable')));

		await expect(indexLink(index, 'link-index-5', fakeVector())).rejects.toThrow('VECTOR_UPSERT_ERROR');
	});
});

describe('embed: no_ai_gateway is not retried (#35)', () => {
	it('rejects with a NonRetryableError whose message is no_ai_gateway when the gateway id is empty; ai.run is not called', async () => {
		spyOnConsole();
		const { ai, run } = aiAnswering({ answer: embedding([fakeVector()]) });

		const error = await embedError(ai, '', 'text', { linkId: 'link-no-gateway', kind: 'link' });

		expect(error).toBeInstanceOf(NonRetryableError);
		expect((error as Error).message).toBe('no_ai_gateway');
		expect(run).not.toHaveBeenCalled();
	});
});

describe('removeVector(index, linkId): removes an orphan vector (#35)', () => {
	it('calls deleteByIds([linkId]) once and returns { removed: linkId }', async () => {
		spyOnConsole();
		const fake = fakeIndex({ stored: ['link-remove-1', 'link-keep-1'] });

		const result = await planned.removeVector(fake.index, 'link-remove-1');

		expect(result).toEqual({ removed: 'link-remove-1' });
		expect(fake.deleteByIds).toHaveBeenCalledTimes(1);
		expect(fake.deleteByIds).toHaveBeenCalledWith(['link-remove-1']);
		expect([...fake.stored]).toEqual(['link-keep-1']);
	});

	it('logs vector_removed with the linkId and the mutationId', async () => {
		const spies = spyOnConsole();
		const fake = fakeIndex({ stored: ['link-remove-2'] });

		await planned.removeVector(fake.index, 'link-remove-2');

		const lines = allLoggedLines(spies).filter((line) => line.event === 'vector_removed');
		expect(lines).toHaveLength(1);
		expect(lines[0].linkId).toBe('link-remove-2');
		expect(lines[0].mutationId).toBe('mutation-delete-1');
	});

	it('rejects when deleteByIds fails (the step retries it)', async () => {
		spyOnConsole();
		const fake = fakeIndex({ errors: { deleteByIds: new Error('VECTOR_DELETE_ERROR: unavailable') } });

		await expect(planned.removeVector(fake.index, 'link-remove-3')).rejects.toThrow('VECTOR_DELETE_ERROR');
	});
});

describe('the embedding text fits the token budget of bge-base (512 tokens) (#35)', () => {
	it('MAX_EMBED_TOKENS is 500', () => {
		expect(planned.MAX_EMBED_TOKENS).toBe(500);
	});

	it('estimateTokens counts each CJK character as 1 and hello as 2', () => {
		expect(planned.estimateTokens('東京都')).toBe(3);
		expect(planned.estimateTokens(cjk(1500))).toBe(1500);
		expect(planned.estimateTokens('hello')).toBe(2);
	});

	it('estimateTokens counts each digit as 1, so a hex hash is not under-counted', () => {
		expect(planned.estimateTokens('3f9a2b7c')).toBe(8);
		expect(planned.estimateTokens('2026')).toBe(4);
	});

	it('embeddingText of a title and 1500 CJK characters stays within 500 estimated tokens, title first', () => {
		const text = embeddingText('タイトル', null, cjk(1500));

		expect(planned.estimateTokens(text)).toBeLessThanOrEqual(500);
		expect(text.length).toBeGreaterThan(400);
		expect(text.startsWith('タイトル\n\n')).toBe(true);
	});

	it('keeps an English title and a 600-character summary unchanged', () => {
		const summary = 'Workers cache pages close to users, so a second visit is fast and cheap. '.repeat(10).slice(0, 600);
		expect(summary).toHaveLength(600);

		expect(embeddingText('Edge caching guide', summary, 'excerpt')).toBe(`Edge caching guide\n\n${summary}`);
	});

	it('never cuts a text of emoji inside a surrogate pair', () => {
		const text = embeddingText('T', null, '😀'.repeat(1000));

		expect(hasLoneSurrogate(text)).toBe(false);
		expect(planned.estimateTokens(text)).toBeLessThanOrEqual(500);
		expect(text.startsWith('T\n\n😀')).toBe(true);
	});

	it('embed resolves to the vector for embeddingText(タイトル, 1500 CJK characters) with a model that rejects input over 512 characters', async () => {
		spyOnConsole();
		const vector = fakeVector(0.4);
		const { ai, run } = aiAnswering({ answer: embedding([vector]) });
		run.mockImplementation((_model, inputs) => {
			const [input] = (inputs as { text: string[] }).text;
			if (input.length > 512) return Promise.reject(new Error('AiError: 5006: input too long (over 512 tokens)'));
			return Promise.resolve(embedding([vector]));
		});

		const text = embeddingText('タイトル', null, cjk(1500));

		await expect(embed(ai, 'stash', text, { linkId: 'link-cjk', kind: 'link' })).resolves.toEqual(vector);
		expect(run).toHaveBeenCalledTimes(1);
	});
});

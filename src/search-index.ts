import { NonRetryableError } from 'cloudflare:workflows';
import { log } from './log';
import { isPermanentAiError } from './summary';

/** Embedding model for links and queries: current, typed in `AiModelList`, 768 dimensions. */
export const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';

/** Length of every vector; must equal the Vectorize index's `dimensions` (it cannot change after creation). */
export const EMBEDDING_DIMENSIONS = 768;

/** Pooling for links and queries alike: `cls` and `mean` vectors are not comparable. */
export const EMBEDDING_POOLING = 'cls';

/**
 * The Vectorize binding: `wrangler types` declares `VectorizeIndex` (V1 result shapes), while a V2 index is
 * `Vectorize` and answers `upsert` with `{ mutationId }`. Either is accepted.
 */
export type SearchIndex = Vectorize | VectorizeIndex;

/** The embedding input is cut to this many characters (the model reads at most 512 tokens). */
export const MAX_EMBED_CHARS = 1500;

/** The embedding input is also cut to this many estimated tokens (the model reads 512, minus `[CLS]`, `[SEP]`, a margin). */
export const MAX_EMBED_TOKENS = 500;

/**
 * An upper bound on the model's WordPiece token count: every non-ASCII character counts 1 (a CJK character is its own
 * token), every ASCII punctuation mark 1, every digit 1, whitespace 0, and each run of ASCII letters
 * `ceil(length / 3)`. Digits count one each because WordPiece splits hashes, ids and hex into very short pieces.
 */
export function estimateTokens(text: string): number {
	let tokens = 0;
	for (const run of text.match(/[A-Za-z]+|[^\sA-Za-z]/gu) ?? []) {
		tokens += /^[A-Za-z]/.test(run) ? Math.ceil(run.length / 3) : 1;
	}
	return tokens;
}

/** The first `length` UTF-16 units of `text`, one shorter when that would cut a surrogate pair in half. */
function prefix(text: string, length: number): string {
	const code = text.charCodeAt(length - 1);
	const cut = length < text.length && code >= 0xd800 && code <= 0xdbff ? length - 1 : length;
	return text.slice(0, cut);
}

/** The longest prefix of `text` whose `estimateTokens` is at most `MAX_EMBED_TOKENS` (a binary search over the length). */
function fitTokens(text: string): string {
	if (estimateTokens(text) <= MAX_EMBED_TOKENS) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (estimateTokens(text.slice(0, mid)) <= MAX_EMBED_TOKENS) low = mid;
		else high = mid - 1;
	}
	return prefix(text, low);
}

/**
 * The text embedded for a link: its title (or `Untitled`) and its summary, joined by a blank line. Without a summary,
 * the start of the page excerpt instead, so the link stays findable. Cut to `MAX_EMBED_CHARS`, then to
 * `MAX_EMBED_TOKENS` estimated tokens, never inside a surrogate pair.
 */
export function embeddingText(title: string | null, summary: string | null, excerpt: string): string {
	return fitTokens(prefix(`${title ?? 'Untitled'}\n\n${summary ?? excerpt}`, MAX_EMBED_CHARS));
}

/**
 * Embeds one text through AI Gateway `gatewayId` (with `metadata`) and returns its vector. Throws `no_ai_gateway` (a
 * `NonRetryableError`) without calling the model when `gatewayId` is empty, `embedding_empty` for an answer without a
 * vector and `embedding_dimensions: <n>` for a vector of the wrong length (a `NonRetryableError`: a retry gives the
 * same length). A permanent Workers AI error (`isPermanentAiError`) is thrown as a `NonRetryableError` with the same
 * message; any other error unchanged.
 */
export async function embed(ai: Ai, gatewayId: string, text: string, metadata: Record<string, string>): Promise<number[]> {
	if (!gatewayId) throw new NonRetryableError('no_ai_gateway');
	let result: Ai_Cf_Baai_Bge_Base_En_V1_5_Output;
	try {
		result = await ai.run(EMBEDDING_MODEL, { text: [text], pooling: EMBEDDING_POOLING }, { gateway: { id: gatewayId, metadata } });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (isPermanentAiError(message)) throw new NonRetryableError(message);
		throw error;
	}
	const vector = result && 'data' in result ? result.data?.[0] : undefined;
	if (!vector) throw new Error('embedding_empty');
	if (vector.length !== EMBEDDING_DIMENSIONS) throw new NonRetryableError(`embedding_dimensions: ${vector.length}`);
	return vector;
}

/**
 * Upserts the link's vector under the link id, so a retry or a replay overwrites it instead of adding a second one.
 * Logs `link_indexed`; returns `{ indexed: linkId }`.
 */
export async function indexLink(index: SearchIndex, linkId: string, vector: number[]): Promise<{ indexed: string }> {
	const mutation = await index.upsert([{ id: linkId, values: vector }]);
	const mutationId = 'mutationId' in mutation ? mutation.mutationId : null;
	log('info', 'link_indexed', { linkId, mutationId });
	return { indexed: linkId };
}

/**
 * Removes the link's vector (one `deleteByIds([linkId])`), so a failed or re-saved link leaves no orphan in the index.
 * Logs `vector_removed`; returns `{ removed: linkId }`.
 */
export async function removeVector(index: SearchIndex, linkId: string): Promise<{ removed: string }> {
	const mutation = await index.deleteByIds([linkId]);
	const mutationId = 'mutationId' in mutation ? mutation.mutationId : null;
	log('info', 'vector_removed', { linkId, mutationId });
	return { removed: linkId };
}

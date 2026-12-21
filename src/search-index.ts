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

/**
 * The text embedded for a link: its title (or `Untitled`) and its summary, joined by a blank line. Without a summary,
 * the start of the page excerpt instead, so the link stays findable. Cut to `MAX_EMBED_CHARS`.
 */
export function embeddingText(title: string | null, summary: string | null, excerpt: string): string {
	return `${title ?? 'Untitled'}\n\n${summary ?? excerpt}`.slice(0, MAX_EMBED_CHARS);
}

/**
 * Embeds one text through AI Gateway `gatewayId` (with `metadata`) and returns its vector. Throws `no_ai_gateway`
 * without calling the model when `gatewayId` is empty, `embedding_empty` for an answer without a vector and
 * `embedding_dimensions: <n>` for a vector of the wrong length (a `NonRetryableError`: a retry gives the same
 * length). A permanent Workers AI error (`isPermanentAiError`) is thrown as a `NonRetryableError` with the same
 * message; any other error unchanged.
 */
export async function embed(ai: Ai, gatewayId: string, text: string, metadata: Record<string, string>): Promise<number[]> {
	if (!gatewayId) throw new Error('no_ai_gateway');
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

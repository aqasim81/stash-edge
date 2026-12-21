import { pageKey } from './browser-run';
import { json } from './http';
import { log } from './log';
import { embed, embeddingText, indexLink, MAX_EMBED_CHARS, type SearchIndex } from './search-index';

/** Links embedded per call: one call stays well under the gateway's 30 requests a minute. */
export const REINDEX_BATCH = 10;

/** Ids per `getByIds` call (no per-call limit is documented; 20 is a safe size). */
export const GET_BY_IDS_CHUNK = 20;

/** A `done` link as the re-index reads it. */
type ReindexRow = { id: string; url: string; title: string | null; summary: string | null };

/** The counts a re-index call answers and logs. */
export type ReindexCounts = { checked: number; reindexed: number; failed: number; remaining: number };

/** The ids that have no vector in the index, in input order; `getByIds` is asked in chunks of `GET_BY_IDS_CHUNK`. */
export async function missingVectorIds(index: SearchIndex, ids: string[]): Promise<string[]> {
	const stored = new Set<string>();
	for (let i = 0; i < ids.length; i += GET_BY_IDS_CHUNK) {
		const vectors = await index.getByIds(ids.slice(i, i + GET_BY_IDS_CHUNK));
		for (const vector of vectors) stored.add(vector.id);
	}
	return ids.filter((id) => !stored.has(id));
}

/**
 * The start of the link's page Markdown from R2 (the first `MAX_EMBED_CHARS` bytes), or `null` when there is none. A
 * character the byte range cut in half is dropped (the streaming decoder holds back an incomplete sequence).
 */
async function pageStart(bucket: R2Bucket, linkId: string): Promise<string | null> {
	const object = await bucket.get(pageKey(linkId), { range: { offset: 0, length: MAX_EMBED_CHARS } });
	if (!object) return null;
	return new TextDecoder().decode(await object.arrayBuffer(), { stream: true });
}

/**
 * The text embedded for a `done` link, as the Workflow builds it: title and summary; without a summary, the start of
 * its page from R2, or its URL when the page is gone.
 */
export async function reindexText(bucket: R2Bucket, row: ReindexRow): Promise<string> {
	const excerpt = row.summary === null ? ((await pageStart(bucket, row.id)) ?? row.url) : '';
	return embeddingText(row.title, row.summary, excerpt);
}

/**
 * Embeds and upserts one link; returns `true` when it is indexed. A failure is logged (`reindex_link_failed`, no page
 * text) and returns `false`, so one bad link never stops the others.
 */
async function reindexLink(env: Env, row: ReindexRow): Promise<boolean> {
	try {
		const text = await reindexText(env.SCREENSHOTS, row);
		const vector = await embed(env.AI, env.AI_GATEWAY, text, { linkId: row.id, kind: 'reindex' });
		await indexLink(env.SEARCH_INDEX, row.id, vector);
		return true;
	} catch (e) {
		log('warn', 'reindex_link_failed', { linkId: row.id, error: (e as Error).message });
		return false;
	}
}

/**
 * Finds the `done` links (oldest first, bound SQL, no user input) that have no vector and embeds and upserts the first
 * `REINDEX_BATCH` of them, one by one. Logs `reindex` with the counts and returns them; `remaining` includes the
 * failed ones. A failing D1 read or `getByIds` call is thrown.
 */
export async function reindexLinks(env: Env): Promise<ReindexCounts> {
	const { results } = await env.DB.prepare(
		"SELECT id, url, title, summary FROM links WHERE status = 'done' ORDER BY created_at",
	).all<ReindexRow>();
	const missing = new Set(
		await missingVectorIds(
			env.SEARCH_INDEX,
			results.map((row) => row.id),
		),
	);
	const batch = results.filter((row) => missing.has(row.id)).slice(0, REINDEX_BATCH);

	let reindexed = 0;
	for (const row of batch) if (await reindexLink(env, row)) reindexed++;

	const counts = { checked: results.length, reindexed, failed: batch.length - reindexed, remaining: missing.size - reindexed };
	log('info', 'reindex', counts);
	return counts;
}

/**
 * `POST /api/reindex`: 429 `too_many_requests` when `REINDEX_LIMITER` refuses the IP (`unknown` without one); else
 * re-indexes up to `REINDEX_BATCH` links and answers 200 with the counts, or 503 `reindex_unavailable` when the reads
 * fail. Safe to repeat: a link that has a vector is skipped.
 */
export async function handleReindex(request: Request, env: Env): Promise<Response> {
	const ip = request.headers.get('cf-connecting-ip');
	const { success } = await env.REINDEX_LIMITER.limit({ key: ip ?? 'unknown' });
	if (!success) {
		log('warn', 'reindex_rate_limited');
		return json({ error: 'too_many_requests' }, 429);
	}
	try {
		return json(await reindexLinks(env));
	} catch (e) {
		log('error', 'reindex_failed', { error: (e as Error).message });
		return json({ error: 'reindex_unavailable' }, 503);
	}
}

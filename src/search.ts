import { badRequest, json } from './http';
import { log } from './log';
import { embed } from './search-index';

/** A query is at most this many characters after trimming. */
export const MAX_QUERY_CHARS = 200;

/** Search returns at most this many links. */
export const TOP_K = 5;

/** A search answer stays in KV this long (KV's minimum `expirationTtl` is 60). */
export const CACHE_TTL_SECONDS = 300;

/** One search result: the link's fields and its similarity score (higher is closer). */
export type SearchResult = {
	id: string;
	url: string;
	title: string | null;
	summary: string | null;
	status: string;
	screenshot_key: string | null;
	created_at: string;
	score: number;
};

/** The body of a search answer. */
export type SearchAnswer = { query: string; results: SearchResult[] };

/** A link row as search reads it. */
type SearchRow = Omit<SearchResult, 'score'>;

/**
 * The query as it is embedded, hashed and echoed: trimmed, whitespace collapsed, lower-case. `null` for a missing,
 * empty or too long query.
 */
export function normaliseQuery(raw: string | null | undefined): string | null {
	if (typeof raw !== 'string') return null;
	const query = raw.trim().replace(/\s+/g, ' ').toLowerCase();
	if (query === '' || query.length > MAX_QUERY_CHARS) return null;
	return query;
}

/**
 * The KV key of a query: `search:v1:` + the SHA-256 in hex of its normalised form (short, no raw text in key
 * listings), so case and spacing never split the cache.
 */
export async function cacheKey(query: string): Promise<string> {
	const normalised = normaliseQuery(query) ?? query;
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalised));
	const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
	return `search:v1:${hex}`;
}

/**
 * Embeds the query, asks Vectorize for the `TOP_K` nearest links and reads their `done` rows from D1 (bound
 * parameters only). Returns them best first with their `score`; a match without a `done` row is dropped.
 */
export async function searchLinks(env: Env, query: string): Promise<SearchResult[]> {
	const vector = await embed(env.AI, env.AI_GATEWAY, query, { kind: 'search' });
	const { matches } = await env.SEARCH_INDEX.query(vector, { topK: TOP_K, returnValues: false, returnMetadata: 'none' });
	if (matches.length === 0) return [];

	const ids = matches.map((match) => match.id);
	const placeholders = ids.map(() => '?').join(', ');
	const { results } = await env.DB.prepare(
		`SELECT id, url, title, summary, status, screenshot_key, created_at FROM links WHERE status = 'done' AND id IN (${placeholders})`,
	)
		.bind(...ids)
		.all<SearchRow>();
	const rows = new Map(results.map((row) => [row.id, row]));

	return [...matches]
		.sort((a, b) => b.score - a.score)
		.flatMap((match) => {
			const row = rows.get(match.id);
			return row ? [{ ...row, score: match.score }] : [];
		});
}

/** Reads a cached answer; a failing KV read is logged and counts as a miss. */
async function readCache(cache: KVNamespace, key: string): Promise<SearchAnswer | null> {
	try {
		return await cache.get<SearchAnswer>(key, 'json');
	} catch (e) {
		log('warn', 'search_cache_read_failed', { error: (e as Error).message });
		return null;
	}
}

/** Writes an answer to KV for `CACHE_TTL_SECONDS`; a failed write is only logged. */
async function writeCache(cache: KVNamespace, key: string, answer: SearchAnswer): Promise<void> {
	try {
		await cache.put(key, JSON.stringify(answer), { expirationTtl: CACHE_TTL_SECONDS });
	} catch (e) {
		log('warn', 'search_cache_write_failed', { error: (e as Error).message });
	}
}

/**
 * `GET /api/search?q=`: 400 `bad_query` for a missing, empty or too long query; a cached answer from KV
 * (`x-stash-cache: hit`); else a fresh search (`x-stash-cache: miss`) whose answer is written to KV inside
 * `ctx.waitUntil()`. An answer without results is not cached, so a link indexed a minute later shows up on the next
 * search. Anything the search throws answers 503 `search_unavailable`. The query text is never logged.
 */
export async function handleSearch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const query = normaliseQuery(new URL(request.url).searchParams.get('q'));
	if (query === null) return badRequest('bad_query');

	const key = await cacheKey(query);
	const cached = await readCache(env.CACHE, key);
	if (cached) {
		log('info', 'search', { cache: 'hit', results: cached.results.length });
		return json(cached, 200, { 'x-stash-cache': 'hit' });
	}

	let results: SearchResult[];
	try {
		results = await searchLinks(env, query);
	} catch (e) {
		log('error', 'search_failed', { error: (e as Error).message });
		return json({ error: 'search_unavailable' }, 503);
	}

	const answer: SearchAnswer = { query, results };
	if (results.length > 0) ctx.waitUntil(writeCache(env.CACHE, key, answer));
	log('info', 'search', { cache: 'miss', results: results.length });
	return json(answer, 200, { 'x-stash-cache': 'miss' });
}

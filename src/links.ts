import { markQueuedLinkFailed } from './link-status';
import { log } from './log';
import { notifyLater } from './live';
import { recordLater } from './metrics';
import { removeVector, type SearchIndex } from './search-index';
import type { LinkMessage } from './process-link';

/** A row of the `links` table. */
export type Link = {
	id: string;
	url: string;
	status: 'queued' | 'processing' | 'done' | 'failed';
	title: string | null;
	summary: string | null;
	screenshot_key: string | null;
	error: string | null;
	created_at: string;
};

/**
 * Saves a normalised URL, shared by `POST /api/links` and the MCP tool `save_link`: inserts and queues a new link
 * (`created: true`), or returns the existing one (`created: false`); an existing `failed` or stuck `queued` one is
 * queued again first.
 */
export async function saveLink(env: Env, ctx: ExecutionContext, url: string): Promise<{ link: Link | null; created: boolean }> {
	const id = crypto.randomUUID();
	const { meta } = await env.DB.prepare(
		"INSERT INTO links (id, url, status, created_at) VALUES (?, ?, 'queued', ?) ON CONFLICT(url) DO NOTHING",
	)
		.bind(id, url, new Date().toISOString())
		.run();

	// A new row, or a `failed` or stuck `queued` one saved again, is queued; any other existing row is returned as it is.
	if (meta.changes) await queueLink(env, ctx, id, url);
	else await requeueStaleLink(env, ctx, url);

	const link = await env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
	return { link, created: meta.changes > 0 };
}

/**
 * A `queued` row older than this is stuck: a message is delivered at most 4 times within about 4 minutes, and a
 * started Workflow moves the row to `processing` first.
 */
export const STALE_QUEUED_MS = 10 * 60 * 1000;

/** The rows `requeueStaleLink` queues again: `failed`, or `queued` since before the cutoff (ISO text sorts as time). */
const STALE = "(status = 'failed' OR (status = 'queued' AND created_at < ?))";

/**
 * Queues a `failed` link, or one stuck in `queued` for over `STALE_QUEUED_MS`, again under a new id (a Workflow
 * instance id stays taken after the instance ends), with its old results cleared and a new `created_at`. The old id's
 * vector is removed inside `ctx.waitUntil()`, so the answer is not slowed. A link in any other state is not touched.
 */
async function requeueStaleLink(env: Env, ctx: ExecutionContext, url: string): Promise<void> {
	const now = Date.now();
	const cutoff = new Date(now - STALE_QUEUED_MS).toISOString();
	const old = await env.DB.prepare(`SELECT id, status FROM links WHERE url = ? AND ${STALE}`)
		.bind(url, cutoff)
		.first<{ id: string; status: Link['status'] }>();
	if (!old) return;
	const id = crypto.randomUUID();
	const { meta } = await env.DB.prepare(
		`UPDATE links SET id = ?, status = 'queued', error = NULL, title = NULL, summary = NULL, screenshot_key = NULL, created_at = ? WHERE url = ? AND ${STALE}`,
	)
		.bind(id, new Date(now).toISOString(), url, cutoff)
		.run();
	if (!meta.changes) return;
	ctx.waitUntil(removeOldVector(env.SEARCH_INDEX, old.id));
	log('info', 'link_requeued', { linkId: id, oldStatus: old.status });
	await queueLink(env, ctx, id, url);
}

/** Removes a re-saved link's old vector; a failure is only logged (`vector_not_removed`), never thrown. */
async function removeOldVector(index: SearchIndex, linkId: string): Promise<void> {
	try {
		await removeVector(index, linkId);
	} catch (e) {
		log('warn', 'vector_not_removed', { linkId, error: (e as Error).message });
	}
}

/**
 * Sends a link to the queue; if the send fails, the row is marked `failed` with the reason, so it does not stay
 * `queued`, and its one `failed` data point is written inside `ctx.waitUntil()` (#10). Never throws: if the mark fails
 * too, the row stays `queued` and `mark_failed_error` is logged. A queued link is announced to the open tabs
 * (`queued`) inside `ctx.waitUntil()`.
 */
async function queueLink(env: Env, ctx: ExecutionContext, linkId: string, url: string): Promise<void> {
	try {
		await env.LINKS_QUEUE.send({ linkId, url } satisfies LinkMessage);
		log('info', 'link_saved', { linkId });
		notifyLater(ctx, env, linkId, 'queued');
	} catch (e) {
		const error = `queue_send_failed: ${(e as Error).message}`;
		if (await markQueuedLinkFailed(env.DB, linkId, error)) {
			recordLater(ctx, env.METRICS, { linkId, status: 'failed', reason: 'queue_send_failed', source: 'save' });
		}
		log('error', 'queue_send_failed', { linkId, error });
	}
}

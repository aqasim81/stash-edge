import { screenshotKey } from './browser-run';
import { json, notFound, badRequest } from './http';
import { markQueuedLinkFailed, QUEUE_MAX_RETRIES } from './link-status';
import { log } from './log';
import { handleLive, notifyLater } from './live';
import { handleReindex } from './reindex';
import { handleSearch } from './search';
import { removeVector, type SearchIndex } from './search-index';
import { verifyTurnstile } from './turnstile';
import { normaliseUrl } from './url';
import type { LinkMessage } from './process-link';

export { ProcessLink } from './process-link';
export { StashAgent } from './agent';

/** A row of the `links` table. */
type Link = {
	id: string;
	url: string;
	status: 'queued' | 'processing' | 'done' | 'failed';
	title: string | null;
	summary: string | null;
	screenshot_key: string | null;
	error: string | null;
	created_at: string;
};

/** Worker entry point: the `/api/links` routes and the `stash-links` queue consumer. */
export default {
	/**
	 * Routes `GET` and `POST /api/links`, `GET /api/search`, `POST /api/reindex`, `GET /api/screenshots/:id` and
	 * `GET /api/live` (the owner's agent socket); anything else is a 404. The SDK's agent router is not used, so no
	 * client can open an agent by name.
	 */
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;

		if (method === 'GET' && pathname === '/api/live') return handleLive(request, env);
		if (method === 'GET' && pathname === '/api/links') return listLinks(env);
		if (method === 'POST' && pathname === '/api/links') return addLink(request, env, ctx);
		if (method === 'GET' && pathname === '/api/search') return handleSearch(request, env, ctx);
		if (method === 'POST' && pathname === '/api/reindex') return handleReindex(request, env);
		if (method === 'GET' && pathname.startsWith(SCREENSHOTS_PATH)) return serveScreenshot(env, pathname.slice(SCREENSHOTS_PATH.length));
		return notFound();
	},
	/**
	 * Starts one `ProcessLink` Workflow per message (id = linkId, params with its batch position as `slot`) with a
	 * single `createBatch` call. A message whose
	 * instance exists already is acked; one with another error is retried with a backoff.
	 * If the call throws, the whole batch is retried with a backoff. A message that fails on its last delivery first
	 * marks its `queued` row `failed`, then is retried, so it still lands in the dead letter queue.
	 */
	async queue(batch, env): Promise<void> {
		// Each message's index in the batch is its Browser Run slot, so the Workflows start their quick actions paced.
		const instances = batch.messages.map(({ body: { linkId, url } }, slot) => ({ id: linkId, params: { linkId, url, slot } }));
		let errors: WorkflowBatchCreateResult['errors'];
		try {
			({ errors } = await env.PROCESS_LINK.createBatch({ instances }));
		} catch (e) {
			const error = (e as Error).message;
			const delaySeconds = retryDelaySeconds(Math.max(...batch.messages.map((m) => m.attempts)));
			log('error', 'workflow_batch_failed', { error, messages: batch.messages.length, delaySeconds });
			for (const message of batch.messages) await markIfLastDelivery(env, message, error);
			batch.retryAll({ delaySeconds });
			return;
		}

		const failed = new Map(errors.filter((err) => !ALREADY_STARTED.has(err.code)).map((err) => [err.index, err]));
		for (const [i, message] of batch.messages.entries()) {
			const err = failed.get(i);
			if (err) {
				const delaySeconds = retryDelaySeconds(message.attempts);
				log('error', 'workflow_create_failed', { linkId: message.body.linkId, code: err.code, error: err.message, delaySeconds });
				await markIfLastDelivery(env, message, `${err.code} ${err.message}`);
				message.retry({ delaySeconds });
			} else {
				message.ack();
			}
		}
	},
} satisfies ExportedHandler<Env, LinkMessage>;

/** `createBatch` error codes for an instance that already exists (10405) or appears earlier in the batch (10415). */
const ALREADY_STARTED = new Set([10405, 10415]);

/**
 * On a message's last delivery (`attempts > QUEUE_MAX_RETRIES`), marks its `queued` row `failed` with the reason,
 * because the retry that follows sends it to the dead letter queue. Earlier deliveries do nothing. Never throws.
 */
async function markIfLastDelivery(env: Env, message: Message<LinkMessage>, reason: string): Promise<void> {
	if (message.attempts <= QUEUE_MAX_RETRIES) return;
	const { linkId } = message.body;
	await markQueuedLinkFailed(env.DB, linkId, `delivery_failed: ${reason}`);
	log('error', 'link_dead_lettered', { linkId, attempts: message.attempts });
}

/** Delay before a failed batch or message is delivered again: 30 s × 2^(attempts − 1), at most 300 s. */
function retryDelaySeconds(attempts: number): number {
	return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 300);
}

/**
 * Saves a link: rate limit, Turnstile, URL check, then insert and queue it (201), or return the existing one (200);
 * an existing `failed` one is queued again first.
 */
async function addLink(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const ip = request.headers.get('cf-connecting-ip');
	const { success } = await env.SAVE_LIMITER.limit({ key: ip ?? 'unknown' });
	if (!success) {
		log('warn', 'rate_limited');
		return json({ error: 'too_many_requests' }, 429);
	}

	const body = await request.json<{ url?: unknown; token?: unknown }>().catch(() => null);
	if (!(await verifyTurnstile(body?.token, env.TURNSTILE_SECRET, ip))) {
		log('warn', 'bot_check_failed');
		return json({ error: 'bot_check_failed' }, 403);
	}

	const url = normaliseUrl(body?.url);
	if (!url) return badRequest('bad_url');

	const id = crypto.randomUUID();
	const { meta } = await env.DB.prepare(
		"INSERT INTO links (id, url, status, created_at) VALUES (?, ?, 'queued', ?) ON CONFLICT(url) DO NOTHING",
	)
		.bind(id, url, new Date().toISOString())
		.run();

	// A new row, or a `failed` one saved again, is queued; any other existing row is returned as it is.
	if (meta.changes) await queueLink(env, ctx, id, url);
	else await requeueFailedLink(env, ctx, url);

	const link = await env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
	return json({ link }, meta.changes ? 201 : 200);
}

/**
 * Queues a `failed` link again under a new id (a Workflow instance id stays taken after the instance ends), with its
 * old results cleared and a new `created_at`. The old id's vector is removed inside `ctx.waitUntil()`, so the answer
 * is not slowed. A link in any other status is not touched.
 */
async function requeueFailedLink(env: Env, ctx: ExecutionContext, url: string): Promise<void> {
	const old = await env.DB.prepare("SELECT id FROM links WHERE url = ? AND status = 'failed'").bind(url).first<{ id: string }>();
	const id = crypto.randomUUID();
	const { meta } = await env.DB.prepare(
		"UPDATE links SET id = ?, status = 'queued', error = NULL, title = NULL, summary = NULL, screenshot_key = NULL, created_at = ? WHERE url = ? AND status = 'failed'",
	)
		.bind(id, new Date().toISOString(), url)
		.run();
	if (!meta.changes) return;
	if (old) ctx.waitUntil(removeOldVector(env.SEARCH_INDEX, old.id));
	log('info', 'link_requeued', { linkId: id });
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
 * `queued`. Never throws: if the mark fails too, the row stays `queued` and `mark_failed_error` is logged. A queued
 * link is announced to the open tabs (`queued`) inside `ctx.waitUntil()`.
 */
async function queueLink(env: Env, ctx: ExecutionContext, linkId: string, url: string): Promise<void> {
	try {
		await env.LINKS_QUEUE.send({ linkId, url } satisfies LinkMessage);
		log('info', 'link_saved', { linkId });
		notifyLater(ctx, env, linkId, 'queued');
	} catch (e) {
		const error = `queue_send_failed: ${(e as Error).message}`;
		await markQueuedLinkFailed(env.DB, linkId, error);
		log('error', 'queue_send_failed', { linkId, error });
	}
}

/** Path prefix of `GET /api/screenshots/:id`. */
const SCREENSHOTS_PATH = '/api/screenshots/';

/** A link id: a UUID, as `crypto.randomUUID()` makes them. */
const LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Serves a link's screenshot from the private R2 bucket. Only a UUID is turned into the fixed key, so no raw path
 * reaches R2, and only for a link row that points to it (`done`), so the image of a link that failed (for example
 * after a redirect to a blocked host) is never served. Anything else gives 404.
 */
async function serveScreenshot(env: Env, id: string): Promise<Response> {
	if (!LINK_ID.test(id)) return notFound();
	const key = screenshotKey(id);
	const row = await env.DB.prepare('SELECT 1 FROM links WHERE id = ? AND screenshot_key = ?').bind(id, key).first();
	if (!row) return notFound();
	const object = await env.SCREENSHOTS.get(key);
	if (!object) return notFound();

	const headers = new Headers();
	object.writeHttpMetadata(headers);
	headers.set('etag', object.httpEtag);
	headers.set('cache-control', 'private, max-age=3600');
	headers.set('x-content-type-options', 'nosniff');
	return new Response(object.body, { headers });
}

/** Returns the 50 newest links, newest first. */
async function listLinks(env: Env): Promise<Response> {
	const { results } = await env.DB.prepare('SELECT * FROM links ORDER BY created_at DESC LIMIT 50').all<Link>();
	return json({ links: results });
}

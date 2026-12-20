import { json, notFound, badRequest } from './http';
import { log } from './log';
import { verifyTurnstile } from './turnstile';
import { normaliseUrl } from './url';
import type { LinkMessage } from './process-link';

export { ProcessLink } from './process-link';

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
	/** Routes `GET` and `POST /api/links`; anything else is a 404. */
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;

		if (method === 'GET' && pathname === '/api/links') return listLinks(env);
		if (method === 'POST' && pathname === '/api/links') return addLink(request, env);
		return notFound();
	},
	/**
	 * Starts one `ProcessLink` Workflow per message (id = linkId) with a single `createBatch` call. A message whose
	 * instance exists already is acked; one with another error is retried with a backoff.
	 * If the call throws, the whole batch is retried with a backoff.
	 */
	async queue(batch, env): Promise<void> {
		const instances = batch.messages.map(({ body: { linkId, url } }) => ({ id: linkId, params: { linkId, url } }));
		let errors: WorkflowBatchCreateResult['errors'];
		try {
			({ errors } = await env.PROCESS_LINK.createBatch({ instances }));
		} catch (e) {
			const delaySeconds = retryDelaySeconds(Math.max(...batch.messages.map((m) => m.attempts)));
			log('error', 'workflow_batch_failed', { error: (e as Error).message, messages: batch.messages.length, delaySeconds });
			batch.retryAll({ delaySeconds });
			return;
		}

		const failed = new Map(errors.filter((err) => !ALREADY_STARTED.has(err.code)).map((err) => [err.index, err]));
		batch.messages.forEach((message, i) => {
			const err = failed.get(i);
			if (err) {
				const delaySeconds = retryDelaySeconds(message.attempts);
				log('error', 'workflow_create_failed', { linkId: message.body.linkId, code: err.code, error: err.message, delaySeconds });
				message.retry({ delaySeconds });
			} else {
				message.ack();
			}
		});
	},
} satisfies ExportedHandler<Env, LinkMessage>;

/** `createBatch` error codes for an instance that already exists (10405) or appears earlier in the batch (10415). */
const ALREADY_STARTED = new Set([10405, 10415]);

/** Delay before a failed batch or message is delivered again: 30 s × 2^(attempts − 1), at most 300 s. */
function retryDelaySeconds(attempts: number): number {
	return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 300);
}

/** Saves a link: rate limit, Turnstile, URL check, then insert and queue it (201), or return the existing one (200). */
async function addLink(request: Request, env: Env): Promise<Response> {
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

	// Only a new row is queued.
	if (meta.changes) await queueLink(env, id, url);

	const link = await env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
	return json({ link }, meta.changes ? 201 : 200);
}

/** Sends a new link to the queue; if the send fails, the row is marked `failed` with the reason, so it does not stay `queued`. */
async function queueLink(env: Env, linkId: string, url: string): Promise<void> {
	try {
		await env.LINKS_QUEUE.send({ linkId, url } satisfies LinkMessage);
		log('info', 'link_saved', { linkId });
	} catch (e) {
		const error = `queue_send_failed: ${(e as Error).message}`;
		await env.DB.prepare("UPDATE links SET status = 'failed', error = ? WHERE id = ?").bind(error, linkId).run();
		log('error', 'queue_send_failed', { linkId, error });
	}
}

/** Returns the 50 newest links, newest first. */
async function listLinks(env: Env): Promise<Response> {
	const { results } = await env.DB.prepare('SELECT * FROM links ORDER BY created_at DESC LIMIT 50').all<Link>();
	return json({ links: results });
}

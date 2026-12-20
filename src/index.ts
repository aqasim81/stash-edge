import { json, notFound, badRequest } from './http';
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
	/** Starts one `ProcessLink` Workflow per message (id = linkId) and acks it; a real failure rethrows so the batch is retried. */
	async queue(batch, env): Promise<void> {
		for (const message of batch.messages) {
			const { linkId, url } = message.body;
			try {
				await env.PROCESS_LINK.create({ id: linkId, params: { linkId, url } });
			} catch (e) {
				// A repeated delivery: the instance already exists, so there is nothing to do.
				// get() throws if it really does not exist, and then the message is retried.
				await env.PROCESS_LINK.get(linkId).catch(() => {
					throw e;
				});
			}
			message.ack();
		}
	},
} satisfies ExportedHandler<Env, LinkMessage>;

/** Saves a link: rate limit, Turnstile, URL check, then insert and queue it (201), or return the existing one (200). */
async function addLink(request: Request, env: Env): Promise<Response> {
	const ip = request.headers.get('cf-connecting-ip');
	const { success } = await env.SAVE_LIMITER.limit({ key: ip ?? 'unknown' });
	if (!success) return json({ error: 'too_many_requests' }, 429);

	const body = await request.json<{ url?: unknown; token?: unknown }>().catch(() => null);
	if (!(await verifyTurnstile(body?.token, env.TURNSTILE_SECRET, ip))) return json({ error: 'bot_check_failed' }, 403);

	const url = normaliseUrl(body?.url);
	if (!url) return badRequest('bad_url');

	const id = crypto.randomUUID();
	const { meta } = await env.DB.prepare(
		"INSERT INTO links (id, url, status, created_at) VALUES (?, ?, 'queued', ?) ON CONFLICT(url) DO NOTHING",
	)
		.bind(id, url, new Date().toISOString())
		.run();

	// Only a new row is queued.
	if (meta.changes) await env.LINKS_QUEUE.send({ linkId: id, url } satisfies LinkMessage);

	const link = await env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
	return json({ link }, meta.changes ? 201 : 200);
}

/** Returns the 50 newest links, newest first. */
async function listLinks(env: Env): Promise<Response> {
	const { results } = await env.DB.prepare('SELECT * FROM links ORDER BY created_at DESC LIMIT 50').all<Link>();
	return json({ links: results });
}

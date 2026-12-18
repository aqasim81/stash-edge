import { json, notFound, badRequest } from './http';
import { verifyTurnstile } from './turnstile';
import type { LinkMessage } from './process-link';

export { ProcessLink } from './process-link';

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

// Worker entry point
export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method;

		if (method === 'GET' && pathname === '/api/links') return listLinks(env);
		if (method === 'POST' && pathname === '/api/links') return addLink(request, env);
		return notFound();
	},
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

function normaliseUrl(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		url.hash = '';
		return url.toString();
	} catch {
		return null;
	}
}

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

	//Add to queue
	if (meta.changes) await env.LINKS_QUEUE.send({ linkId: id, url } satisfies LinkMessage);

	const link = await env.DB.prepare('SELECT * FROM links WHERE url = ?').bind(url).first<Link>();
	return json({ link }, meta.changes ? 201 : 200);
}

async function listLinks(env: Env): Promise<Response> {
	const { results } = await env.DB.prepare('SELECT * FROM links ORDER BY created_at DESC LIMIT 50').all<Link>();
	return json({ links: results });
}

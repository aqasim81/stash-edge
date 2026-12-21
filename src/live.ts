import { getAgentByName } from 'agents';
import { ownerAgent, type LinkStatus, type StashAgent } from './agent';
import { json } from './http';
import { log } from './log';
import { OWNER } from './owner';

/**
 * `GET /api/live`: the page's WebSocket to the owner's agent (live statuses and the chat). Without `Upgrade:
 * websocket` 426 `websocket_required`; an `Origin` of another host (port included) 403 `bad_origin`, so another site's
 * page cannot open the owner's socket. The server picks the agent; a client cannot choose another name.
 */
export async function handleLive(request: Request, env: Env): Promise<Response> {
	if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'websocket_required' }, 426);
	if (!sameOrigin(request)) {
		log('warn', 'live_bad_origin');
		return json({ error: 'bad_origin' }, 403);
	}
	return (await ownerAgent(env)).fetch(request);
}

/** True without an `Origin` header, or when its host (and port) equals the request's. */
function sameOrigin(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (origin === null) return true;
	try {
		return new URL(origin).host === new URL(request.url).host;
	} catch {
		return false;
	}
}

/** Tells the owner's agent that a link has a new status (RPC); throws when the agent cannot be reached. */
export async function notifyOwner(
	namespace: DurableObjectNamespace<StashAgent>,
	linkId: string,
	status: LinkStatus,
): Promise<{ notified: boolean }> {
	return (await getAgentByName(namespace, OWNER)).notify(linkId, status);
}

/** Notifies the owner's agent inside `ctx.waitUntil()`; a failure is only logged (`notify_failed`). */
export function notifyLater(ctx: ExecutionContext, env: Env, linkId: string, status: LinkStatus): void {
	ctx.waitUntil(
		notifyOwner(env.STASH_AGENT, linkId, status).then(
			() => undefined,
			(e: unknown) => log('warn', 'notify_failed', { linkId, status, error: e instanceof Error ? e.message : String(e) }),
		),
	);
}

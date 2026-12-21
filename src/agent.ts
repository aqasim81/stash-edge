import { AIChatAgent } from '@cloudflare/ai-chat';
import { getAgentByName, type Connection, type WSMessage } from 'agents';
import { answerChat } from './chat';
import { log } from './log';

/** The one owner's agent name (PRD 4: one user). Only `ownerAgent` and `notifyOwner` use it to pick the agent. */
export const OWNER = 'owner';

/** A frame from a socket longer than this is dropped before the SDK stores anything. */
export const MAX_FRAME_CHARS = 4096;

/** The statuses a link can have; `notify` broadcasts only these. */
const STATUSES = new Set(['queued', 'processing', 'done', 'failed']);

/** A link id: a UUID, as `crypto.randomUUID()` makes them. */
const LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A link status the agent broadcasts. */
export type LinkStatus = 'queued' | 'processing' | 'done' | 'failed';

/**
 * One chat agent per owner (Agents SDK, a SQLite Durable Object). It holds the page's hibernatable WebSockets: the
 * Workflow calls `notify` over RPC and every open tab gets the link's new status; the same socket carries the "Ask
 * your stash" chat, whose messages the SDK keeps in SQLite. No lasting state lives in class fields (hibernation);
 * `passedIds` only bridges a gap while a turn is in flight.
 */
// The SDK's default env type `Cloudflare.Env` (equal to `Env`; the test project adds its own bindings to it).
export class StashAgent extends AIChatAgent {
	/**
	 * No identity frame on connect. `hibernate` does nothing in agents 0.37 (it always accepts WebSockets as
	 * hibernatable); it stays only as documentation, so do not rely on it.
	 */
	static options = { hibernate: true, sendIdentityOnConnect: false };

	/** The conversation kept in SQLite: the newest 50 messages. */
	maxPersistedMessages = 50;

	/**
	 * Question ids this instance has already passed to the SDK. The SDK awaits before it queues a turn, and a running
	 * turn stores its question only later, so in that gap an id is neither stored nor queued. In memory only: the
	 * object hibernates only when no turn is in flight, so losing the set is harmless.
	 */
	private readonly passedIds = new Set<string>();

	/**
	 * Wraps the SDK's message handler (installed by the base constructor, which handles chat frames before any
	 * override) so a frame longer than `MAX_FRAME_CHARS`, or any frame other than a chat request with one user question,
	 * is refused before the SDK saves it. The SDK also accepts `clear` and `messages` frames and stored assistant
	 * messages from any tab; `/api/live` has no auth until Access, so those must not reach it. A question whose id is
	 * already stored, still queued (`_queuedMessageIds()`, a waiting turn's question) or already passed on
	 * (`passedIds`) is refused too, so a tab cannot overwrite a stored or queued turn.
	 */
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		const handle = this.onMessage.bind(this);
		this.onMessage = (connection: Connection, message: WSMessage) => {
			if (tooLarge(message)) return refuseFrame(connection, message);
			const knownIds = new Set([...this.messages.map((m) => m.id), ...this._queuedMessageIds(), ...this.passedIds]);
			const id = questionId(message, knownIds);
			if (id === null) return refuseOther(connection);
			this.passedIds.add(id);
			return handle(connection, message);
		};
	}

	/**
	 * Sends `{ type: 'link_status', linkId, status }` to every open socket. An id that is not a UUID or an unknown status
	 * is ignored (`{ notified: false }`). Nothing is stored.
	 */
	notify(linkId: string, status: LinkStatus): { notified: boolean } {
		if (!LINK_ID.test(linkId) || !STATUSES.has(status)) return { notified: false };
		this.broadcast(JSON.stringify({ type: 'link_status', linkId, status }));
		return { notified: true };
	}

	/** Answers the last question from the saved links (`answerChat`) as one plain-text reply (not streamed). */
	async onChatMessage(): Promise<Response> {
		return new Response(await answerChat(this.env, OWNER, this.messages), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
	}

	/** Sends a new tab the stored conversation (history on load and reconnect); the SDK sends it only mid-turn. */
	onConnect(connection: Connection): void {
		connection.send(this.conversationFrame());
	}

	/** After each answer, every tab gets the whole stored conversation, the asking tab included. */
	protected onChatResponse(): void {
		this.broadcast(this.conversationFrame());
	}

	/** The SDK's messages frame (`cf_agent_chat_messages`) with the stored conversation. */
	private conversationFrame(): string {
		return JSON.stringify({ type: 'cf_agent_chat_messages', messages: this.messages });
	}
}

/** A socket frame's length: characters for a text frame, bytes for a binary frame. */
function frameLength(message: WSMessage): number {
	return typeof message === 'string' ? message.length : message.byteLength;
}

/** Whether a socket frame is longer than `MAX_FRAME_CHARS` (bytes count for a binary frame). */
function tooLarge(message: WSMessage): boolean {
	return frameLength(message) > MAX_FRAME_CHARS;
}

/** Answers a too large frame with `{ type: 'chat_error', error: 'too_large' }` and logs its length, never its text. */
function refuseFrame(connection: Connection, message: WSMessage): void {
	log('warn', 'chat_frame_too_large', { length: frameLength(message) });
	connection.send(JSON.stringify({ type: 'chat_error', error: 'too_large' }));
}

/** Parses JSON; `null` when it is not valid JSON. */
function parseJson(text: unknown): unknown {
	if (typeof text !== 'string') return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** Whether a UI message is a new user message (a string id not in `knownIds`) made only of text parts. */
function isNewUserText(message: unknown, knownIds: Set<string>): boolean {
	const m = message as { id?: unknown; role?: unknown; parts?: unknown } | null;
	if (typeof m?.id !== 'string' || knownIds.has(m.id)) return false;
	if (m.role !== 'user' || !Array.isArray(m.parts)) return false;
	return m.parts.every((part: { type?: unknown; text?: unknown } | null) => part?.type === 'text' && typeof part.text === 'string');
}

/**
 * The question's id when a socket frame is what the page sends, else `null`: a `cf_agent_use_chat_request` whose body
 * holds exactly one user text message with a new id (not in `knownIds`), sent with `trigger: 'submit-message'` (the
 * page sends only the new question; the agent keeps the conversation).
 */
function questionId(message: WSMessage, knownIds: Set<string>): string | null {
	const frame = parseJson(message) as { type?: unknown; init?: { body?: unknown } } | null;
	if (frame?.type !== 'cf_agent_use_chat_request') return null;
	const body = parseJson(frame.init?.body) as { messages?: { id: string }[]; trigger?: unknown } | null;
	if (body?.trigger !== 'submit-message' || !Array.isArray(body.messages) || body.messages.length !== 1) return null;
	return isNewUserText(body.messages[0], knownIds) ? body.messages[0].id : null;
}

/** Answers any other frame with `{ type: 'chat_error', error: 'refused' }` and logs `chat_frame_refused` (no text). */
function refuseOther(connection: Connection): void {
	log('warn', 'chat_frame_refused');
	connection.send(JSON.stringify({ type: 'chat_error', error: 'refused' }));
}

/** The owner's agent stub (started). The only place, with `notifyOwner`, that picks an agent name. */
export function ownerAgent(env: Env): Promise<DurableObjectStub<StashAgent>> {
	return getAgentByName(env.STASH_AGENT, OWNER);
}

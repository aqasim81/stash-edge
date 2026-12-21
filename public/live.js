/** The statuses a link can have; a `link_status` frame with another status is ignored. */
const STATUSES = new Set(['queued', 'processing', 'done', 'failed']);

/** The frame types of the chat on the same socket (the Agents SDK's chat frames and the agent's `chat_error`). */
const CHAT_TYPES = new Set(['cf_agent_chat_messages', 'cf_agent_use_chat_response', 'chat_error']);

/** The first reconnect waits this long; each next one twice as long. */
const FIRST_DELAY_MS = 1000;

/** A reconnect never waits longer than this. */
const MAX_DELAY_MS = 30_000;

/**
 * The page's live socket URL: `wss:` for an `https:` page, `ws:` for `http:`, same host (and port), path `/api/live`.
 * @param {{ protocol: string, host: string }} location
 * @returns {string}
 */
export function liveUrl(location) {
	const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${scheme}//${location.host}/api/live`;
}

/**
 * What a socket message means to the page: `{ kind: 'status', linkId, status }` for a link status, `{ kind: 'chat',
 * frame }` for a chat frame, `null` for anything else (bad JSON, the SDK's other frames, a bad status).
 * @param {unknown} data
 * @returns {{ kind: 'status', linkId: string, status: string } | { kind: 'chat', frame: any } | null}
 */
export function readLiveMessage(data) {
	let frame;
	try {
		frame = JSON.parse(String(data));
	} catch {
		return null;
	}
	if (!frame || typeof frame !== 'object') return null;
	if (frame.type === 'link_status') {
		const { linkId, status } = frame;
		return typeof linkId === 'string' && STATUSES.has(status) ? { kind: 'status', linkId, status } : null;
	}
	return CHAT_TYPES.has(frame.type) ? { kind: 'chat', frame } : null;
}

/**
 * How long to wait before reconnect attempt `attempt` (from 0): 1 s doubling, at most 30 s.
 * @param {number} attempt
 * @returns {number}
 */
export function reconnectDelay(attempt) {
	return Math.min(FIRST_DELAY_MS * 2 ** Math.max(attempt, 0), MAX_DELAY_MS);
}

/**
 * The chat frames of `@cloudflare/ai-chat` (0.13), read from its installed types: a request is
 * `{ type: 'cf_agent_use_chat_request', id, init: { method: 'POST', body } }` with the body
 * `{ messages, trigger: 'submit-message' }` as JSON; the agent answers with `cf_agent_use_chat_response` frames whose
 * `body` is a UI chunk (`text-delta`), then sends the whole conversation as `cf_agent_chat_messages` (also to a tab that
 * connects). No DOM here; `app.js` shows the texts with `textContent` only.
 */

/** Texts for the agent's own `chat_error` frames. */
const CHAT_ERRORS = { too_large: 'That message is too long.', refused: 'That message was not accepted.' };

/**
 * The SDK's chat request frame for UI messages (the page sends only the new question; the agent keeps the
 * conversation). The caller sends it as JSON.
 * @param {string} id
 * @param {Array<{ id: string, role: string, parts: Array<{ type: string, text?: string }> }>} messages
 * @returns {{ type: string, id: string, init: { method: string, body: string } }}
 */
export function chatRequestFrame(id, messages) {
	return { type: 'cf_agent_use_chat_request', id, init: { method: 'POST', body: JSON.stringify({ messages, trigger: 'submit-message' }) } };
}

/**
 * Whether the page may send a question now (one question at a time): the trimmed text when it may; else the message
 * to show (`null` for an empty question, which shows nothing). Checked in order: empty, not connected, reply pending.
 * @param {string} text
 * @param {{ connected: boolean, pending: boolean }} state
 * @returns {{ ok: true, text: string } | { ok: false, message: string | null }}
 */
export function checkQuestion(text, { connected, pending }) {
	const question = text.trim();
	if (!question) return { ok: false, message: null };
	if (!connected) return { ok: false, message: 'Not connected. Try again in a moment.' };
	if (pending) return { ok: false, message: 'Wait for the answer, then ask again.' };
	return { ok: true, text: question };
}

/**
 * The joined text parts of a UI message.
 * @param {any} message
 * @returns {string}
 */
function messageText(message) {
	const parts = Array.isArray(message?.parts) ? message.parts : [];
	return parts
		.filter((part) => part?.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text)
		.join('');
}

/**
 * What the conversation shows for a chat frame: each message's role and text for a messages frame, the streamed text
 * of a response frame, a readable error for `chat_error`; `[]` for anything else.
 * @param {any} frame
 * @returns {Array<{ role: string, text: string }>}
 */
export function chatTexts(frame) {
	if (frame?.type === 'cf_agent_chat_messages') {
		const messages = Array.isArray(frame.messages) ? frame.messages : [];
		return messages.map((message) => ({ role: String(message.role), text: messageText(message) }));
	}
	if (frame?.type === 'cf_agent_use_chat_response') {
		const delta = responseDelta(frame.body);
		return delta ? [{ role: 'assistant', text: delta }] : [];
	}
	if (frame?.type === 'chat_error') {
		return [{ role: 'error', text: CHAT_ERRORS[frame.error] ?? 'Chat is not available right now.' }];
	}
	return [];
}

/**
 * The text of a response frame's `text-delta` chunk; `''` for any other body.
 * @param {unknown} body
 * @returns {string}
 */
function responseDelta(body) {
	if (typeof body !== 'string' || body === '') return '';
	try {
		const chunk = JSON.parse(body);
		return chunk?.type === 'text-delta' && typeof chunk.delta === 'string' ? chunk.delta : '';
	} catch {
		return '';
	}
}

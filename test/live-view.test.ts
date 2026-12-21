import { describe, expect, it } from 'vitest';
import appText from '../public/app.js?raw';
import indexHtml from '../public/index.html?raw';
import * as chatView from '../public/chat-view.js';
import { chatRequestFrame, chatTexts } from '../public/chat-view.js';
import { liveUrl, readLiveMessage, reconnectDelay } from '../public/live.js';

/** A user chat message as the AI SDK's `UIMessage` holds it. */
function userMessage(id: string, text: string) {
	return { id, role: 'user' as const, parts: [{ type: 'text' as const, text }] };
}

describe('liveUrl(location): the socket URL of the page (#8)', () => {
	it('gives wss://<host>/api/live for an https: page', () => {
		expect(liveUrl(new URL('https://stash.example/some/page?x=1'))).toBe('wss://stash.example/api/live');
	});

	it('gives ws://<host>/api/live for an http: page, keeping the port', () => {
		expect(liveUrl(new URL('http://localhost:8787/'))).toBe('ws://localhost:8787/api/live');
	});
});

describe('readLiveMessage(data): what a socket message means to the page (#8)', () => {
	it.each(['queued', 'processing', 'done', 'failed'])('reads a link_status frame with status %s', (status) => {
		const data = JSON.stringify({ type: 'link_status', linkId: '6f1c2f1e-1d2b-4b4a-9a7e-1c2d3e4f5a6b', status });

		expect(readLiveMessage(data)).toEqual({ kind: 'status', linkId: '6f1c2f1e-1d2b-4b4a-9a7e-1c2d3e4f5a6b', status });
	});

	it('gives null for a status outside the four', () => {
		expect(readLiveMessage(JSON.stringify({ type: 'link_status', linkId: 'a', status: 'deleted' }))).toBeNull();
	});

	it('gives null for a link_status frame without a string linkId', () => {
		expect(readLiveMessage(JSON.stringify({ type: 'link_status', linkId: 42, status: 'done' }))).toBeNull();
	});

	it.each([
		['bad JSON', '{not json'],
		['a JSON string', JSON.stringify('link_status')],
		['JSON null', 'null'],
		['an SDK state frame', JSON.stringify({ type: 'cf_agent_state', state: {} })],
		['an SDK identity frame', JSON.stringify({ type: 'cf_agent_identity', name: 'owner', agent: 'stash-agent' })],
		['an unknown type', JSON.stringify({ type: 'something_else' })],
	])('gives null for %s', (_label, data) => {
		expect(readLiveMessage(data)).toBeNull();
	});

	it.each([
		['the messages frame', { type: 'cf_agent_chat_messages', messages: [] }],
		['a chat response frame', { type: 'cf_agent_use_chat_response', id: 'r1', body: '', done: true }],
		['a chat_error frame', { type: 'chat_error', error: 'too_large' }],
	])('gives kind chat for %s', (_label, frame) => {
		expect(readLiveMessage(JSON.stringify(frame))).toMatchObject({ kind: 'chat' });
	});
});

describe('reconnectDelay(attempt): 1 s doubling, at most 30 s (#8)', () => {
	it('gives 1000, 2000, 4000, 8000, 16000 ms for attempts 0 to 4', () => {
		expect([0, 1, 2, 3, 4].map((attempt) => reconnectDelay(attempt))).toEqual([1000, 2000, 4000, 8000, 16000]);
	});

	it('caps at 30000 ms', () => {
		expect(reconnectDelay(5)).toBe(30_000);
		expect(reconnectDelay(10)).toBe(30_000);
		expect(reconnectDelay(100)).toBe(30_000);
	});
});

describe("chatRequestFrame(id, messages): the SDK's chat request frame (#8)", () => {
	it('builds { type: cf_agent_use_chat_request, id, init: { method: POST, body } } with the messages and trigger submit-message', () => {
		const messages = [userMessage('u1', 'What did I save about caching?')];

		const frame = chatRequestFrame('req-1', messages);

		expect(frame.type).toBe('cf_agent_use_chat_request');
		expect(frame.id).toBe('req-1');
		expect(frame.init.method).toBe('POST');
		expect(typeof frame.init.body).toBe('string');
		expect(JSON.parse(frame.init.body)).toEqual({ messages, trigger: 'submit-message' });
	});

	it('serialises to JSON the agent can read (the integration test in agent.test.ts sends it to the real agent)', () => {
		const frame = chatRequestFrame('req-2', [userMessage('u2', 'Hi')]);

		expect(JSON.parse(JSON.stringify(frame))).toEqual(frame);
	});
});

describe('chatTexts(frame): the conversation the page shows (#8)', () => {
	it('gives role and text of each message in a messages frame (history on connect and the sync after an answer)', () => {
		const frame = {
			type: 'cf_agent_chat_messages',
			messages: [
				userMessage('u1', 'What did I save about caching?'),
				{ id: 'a1', role: 'assistant', parts: [{ type: 'step-start' }, { type: 'text', text: 'Caching keeps pages fast [1].' }] },
			],
		};

		expect(chatTexts(frame)).toEqual([
			{ role: 'user', text: 'What did I save about caching?' },
			{ role: 'assistant', text: 'Caching keeps pages fast [1].' },
		]);
	});

	it('gives [] for a messages frame without messages', () => {
		expect(chatTexts({ type: 'cf_agent_chat_messages', messages: [] })).toEqual([]);
	});

	it('keeps markup in a message as the same plain string (app.js sets it with textContent)', () => {
		const markup = '<img src=x onerror=alert(1)>';

		expect(chatTexts({ type: 'cf_agent_chat_messages', messages: [userMessage('u1', markup)] })).toEqual([{ role: 'user', text: markup }]);
	});

	it('gives the assistant text of a response frame with a text-delta chunk', () => {
		const frame = {
			type: 'cf_agent_use_chat_response',
			id: 'req-1',
			body: JSON.stringify({ type: 'text-delta', id: 't1', delta: 'Caching keeps' }),
			done: false,
		};

		expect(chatTexts(frame)).toEqual([{ role: 'assistant', text: 'Caching keeps' }]);
	});

	it('maps chat_error too_large to "That message is too long."', () => {
		const texts = chatTexts({ type: 'chat_error', error: 'too_large' });

		expect(texts).toHaveLength(1);
		expect(texts[0].text).toBe('That message is too long.');
	});

	it('maps chat_error refused to "That message was not accepted."', () => {
		expect(chatTexts({ type: 'chat_error', error: 'refused' })).toEqual([{ role: 'error', text: 'That message was not accepted.' }]);
	});

	it.each([
		['an unknown frame', { type: 'cf_agent_state', state: {} }],
		['a final response frame without a body', { type: 'cf_agent_use_chat_response', id: 'req-1', body: '', done: true }],
	])('gives [] for %s', (_label, frame) => {
		expect(chatTexts(frame)).toEqual([]);
	});
});

describe('public/app.js: live updates and the chat (#8)', () => {
	it('imports liveUrl, readLiveMessage and reconnectDelay from live.js', () => {
		expect(appText).toMatch(/import\s*\{[^}]*\bliveUrl\b[^}]*\}\s*from\s*['"]\.\/live\.js['"]/);
		expect(appText).toMatch(/import\s*\{[^}]*\breadLiveMessage\b[^}]*\}\s*from\s*['"]\.\/live\.js['"]/);
		expect(appText).toMatch(/import\s*\{[^}]*\breconnectDelay\b[^}]*\}\s*from\s*['"]\.\/live\.js['"]/);
	});

	it('opens the socket with new WebSocket(liveUrl(...))', () => {
		expect(appText).toMatch(/new WebSocket\(\s*liveUrl\(/);
	});

	it('reloads the list on a status message: it checks kind status and calls loadLinks once more (debounced 300 ms)', () => {
		expect(appText).toMatch(/['"]status['"]/);
		// loadLinks: its definition, the save handler, the first load, and the live reload.
		expect((appText.match(/\bloadLinks\b/g) ?? []).length).toBeGreaterThanOrEqual(4);
		expect(appText).toMatch(/\b300\b/);
	});

	it('reconnects with reconnectDelay(...)', () => {
		expect(appText).toMatch(/\breconnectDelay\(/);
	});

	it('sends the question as chatRequestFrame(...) and shows the conversation with chatTexts(...)', () => {
		expect(appText).toMatch(/import\s*\{[^}]*\bchatRequestFrame\b[^}]*\}\s*from\s*['"]\.\/chat-view\.js['"]/);
		expect(appText).toMatch(/\bchatRequestFrame\(/);
		expect(appText).toMatch(/\bchatTexts\(/);
	});

	it('listens for the submit of the chat form', () => {
		expect(appText).toMatch(/\$\(\s*['"]chat['"]\s*\)\.addEventListener\(\s*['"]submit['"]/);
	});

	it('uses no innerHTML, outerHTML or insertAdjacentHTML', () => {
		expect(appText).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
	});
});

describe('public/index.html: the chat and the live indicator (#8)', () => {
	it('has a form id="chat" with an input id="question" maxlength="500" inside', () => {
		const form = /<form[^>]*\bid="chat"[^>]*>([\s\S]*?)<\/form>/.exec(indexHtml)?.[1] ?? '';
		const input = /<input[^>]*\bid="question"[^>]*>/.exec(indexHtml)?.[0] ?? '';

		expect(form, 'no <form id="chat">').not.toBe('');
		expect(form).toMatch(/<input[^>]*\bid="question"/);
		expect(input).toContain('maxlength="500"');
	});

	it('has an <ol id="conversation">', () => {
		expect(indexHtml).toMatch(/<ol[^>]*\bid="conversation"/);
	});

	it('has a <span id="live"> indicator', () => {
		expect(indexHtml).toMatch(/<span[^>]*\bid="live"/);
	});

	it('keeps the save form, the search box and the list', () => {
		expect(indexHtml).toMatch(/<form[^>]*\bid="save"/);
		expect(indexHtml).toMatch(/<form[^>]*\bid="search"/);
		expect(indexHtml).toMatch(/<ul[^>]*\bid="links"/);
	});
});

/** The result of `checkQuestion`: the trimmed question, or a message to show (`null`: show nothing). */
type QuestionCheck = { ok: true; text: string } | { ok: false; message: string | null };

/** `public/chat-view.js` with the export the plan for #38 adds, typed here so this file compiles before it exists. */
const plannedChatView = chatView as unknown as typeof chatView & {
	checkQuestion: (text: string, state: { connected: boolean; pending: boolean }) => QuestionCheck;
};

describe('checkQuestion(text, { connected, pending }): the page asks one question at a time (#38)', () => {
	const NOT_CONNECTED = 'Not connected. Try again in a moment.';
	const WAIT = 'Wait for the answer, then ask again.';

	it('is exported from public/chat-view.js', () => {
		expect(typeof plannedChatView.checkQuestion).toBe('function');
	});

	it('gives { ok: true, text } with the trimmed question when connected and no reply is pending', () => {
		expect(plannedChatView.checkQuestion('  hi  ', { connected: true, pending: false })).toEqual({ ok: true, text: 'hi' });
	});

	it.each([
		['an empty question', ''],
		['a question of only spaces', '   '],
	])('gives { ok: false, message: null } for %s, also when not connected or a reply is pending', (_label, text) => {
		for (const state of [
			{ connected: true, pending: false },
			{ connected: false, pending: false },
			{ connected: true, pending: true },
			{ connected: false, pending: true },
		]) {
			expect(plannedChatView.checkQuestion(text, state)).toEqual({ ok: false, message: null });
		}
	});

	it('gives "Not connected. Try again in a moment." when not connected', () => {
		expect(plannedChatView.checkQuestion('hi', { connected: false, pending: false })).toEqual({ ok: false, message: NOT_CONNECTED });
	});

	it('gives "Wait for the answer, then ask again." when a reply is pending', () => {
		expect(plannedChatView.checkQuestion('hi', { connected: true, pending: true })).toEqual({ ok: false, message: WAIT });
	});

	it('gives the "Not connected" message when not connected and a reply is pending', () => {
		expect(plannedChatView.checkQuestion('hi', { connected: false, pending: true })).toEqual({ ok: false, message: NOT_CONNECTED });
	});
});

describe('public/app.js: askQuestion uses checkQuestion from chat-view.js (#38)', () => {
	it('imports checkQuestion from ./chat-view.js', () => {
		expect(appText).toMatch(/import\s*\{[^}]*\bcheckQuestion\b[^}]*\}\s*from\s*['"]\.\/chat-view\.js['"]/);
	});

	it('calls checkQuestion( inside askQuestion', () => {
		const start = appText.indexOf('function askQuestion');
		expect(start, 'no function askQuestion in app.js').toBeGreaterThan(-1);
		const rest = appText.slice(start);
		const next = rest.slice(1).search(/\n(?:async\s+)?function\s|\n\$\(/);
		const body = next === -1 ? rest : rest.slice(0, next + 1);
		expect(body).toMatch(/\bcheckQuestion\(/);
	});

	it.each(['Not connected. Try again in a moment.', 'Wait for the answer, then ask again.'])(
		'no longer holds the text "%s" itself',
		(text) => {
			expect(appText).not.toContain(text);
		},
	);
});

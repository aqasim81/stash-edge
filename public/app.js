import { readBotToken, resetBotCheck } from './bot-check.js';
import { chatRequestFrame, chatTexts } from './chat-view.js';
import { linkView } from './link-view.js';
import { liveUrl, readLiveMessage, reconnectDelay } from './live.js';
import { readReply } from './reply.js';
import { readSearch, searchView } from './search-view.js';

/** Shortcut for document.getElementById. */
const $ = (id) => document.getElementById(id);

/** Shows a short status line under the form (as text, never HTML). */
function showStatus(text) {
	$('status').textContent = text;
}

/** One list item: the link's text line and, when it has them, its summary and screenshot (text and properties, never HTML). */
function linkItem(link) {
	const view = linkView(link);
	const li = document.createElement('li');
	const text = document.createElement('div');
	text.textContent = view.text;
	li.append(text);
	if (view.summary) {
		const summary = document.createElement('p');
		summary.className = 'summary';
		summary.textContent = view.summary;
		li.append(summary);
	}
	if (view.imageUrl) {
		const img = document.createElement('img');
		img.loading = 'lazy';
		img.width = 320;
		img.src = view.imageUrl;
		img.alt = view.imageAlt;
		li.append(img);
	}
	return li;
}

/** Loads the saved links and shows them as a list; a failed load shows an error. */
async function loadLinks() {
	try {
		const reply = await readReply(await fetch('/api/links'));
		if (!reply.ok) return showStatus(reply.message);
		$('links').replaceChildren(...reply.data.links.map(linkItem));
	} catch {
		showStatus('Could not reach the server.');
	}
}

/** Sends the URL to the API, shows the result, then reloads the list; without a loaded bot check it sends nothing. */
async function saveLink(event) {
	event.preventDefault();
	const bot = readBotToken(globalThis.turnstile);
	if (!bot.ok) return showStatus(bot.message);
	try {
		const res = await fetch('/api/links', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ url: $('url').value, token: bot.token }),
		});
		const reply = await readReply(res);
		showStatus(reply.ok ? 'Saved.' : reply.message);
	} catch {
		showStatus('Could not reach the server.');
	} finally {
		resetBotCheck(globalThis.turnstile);
	}
	await loadLinks();
}

/** One search result: a link (only for http/https URLs) or plain text, its score and its summary, never HTML. */
function resultItem(result) {
	const view = searchView(result);
	const li = document.createElement('li');
	const name = document.createElement(view.href ? 'a' : 'span');
	name.textContent = view.text;
	if (view.href) {
		name.href = view.href;
		name.rel = 'noopener noreferrer';
	}
	const score = document.createElement('span');
	score.className = 'score';
	score.textContent = ` ${view.scoreText}`;
	li.append(name, score);
	if (view.summary) {
		const summary = document.createElement('p');
		summary.className = 'summary';
		summary.textContent = view.summary;
		li.append(summary);
	}
	return li;
}

/** Shows one line of text in the result list (an empty result or an error). */
function showResultsText(text) {
	const li = document.createElement('li');
	li.className = 'muted';
	li.textContent = text;
	$('results').replaceChildren(li);
}

/** Searches the saved links by meaning and shows the results, best first; "No matches." for an empty list. */
async function searchLinks(event) {
	event.preventDefault();
	try {
		const res = await fetch(`/api/search?q=${encodeURIComponent($('q').value)}`);
		const reply = readSearch(await readReply(res));
		if (!reply.ok) return showResultsText(reply.message);
		const { results } = reply.data;
		if (results.length === 0) return showResultsText('No matches.');
		$('results').replaceChildren(...results.map(resultItem));
	} catch {
		showResultsText('Could not reach the server.');
	}
}

/** The live socket to the owner's agent; replaced on each reconnect. */
let socket = null;

/** Failed connects in a row, for `reconnectDelay`. */
let attempt = 0;

/** The timer of the debounced list reload. */
let reloadTimer = null;

/** The list item that collects the streamed reply to the question asked last, until the conversation is synced. */
let pendingReply = null;

/** Reloads the list 300 ms after the last status message, so a burst of statuses loads it once. */
function reloadSoon() {
	clearTimeout(reloadTimer);
	reloadTimer = setTimeout(loadLinks, 300);
}

/** One line of the conversation (as text, never HTML); the role is its class. */
function chatItem({ role, text }) {
	const li = document.createElement('li');
	li.className = role;
	li.textContent = text;
	return li;
}

/**
 * Shows a chat frame: a messages frame replaces the conversation (history on connect, the sync after an answer), a
 * response frame adds its text to the pending reply, a `chat_error` drops the empty pending reply and adds its message.
 */
function showChat(frame) {
	const texts = chatTexts(frame);
	if (frame.type === 'cf_agent_chat_messages') {
		pendingReply = null;
		$('conversation').replaceChildren(...texts.map(chatItem));
		return;
	}
	if (frame.type === 'chat_error') {
		pendingReply?.remove();
		pendingReply = null;
	}
	for (const item of texts) {
		if (item.role === 'assistant' && pendingReply) pendingReply.textContent += item.text;
		else $('conversation').append(chatItem(item));
	}
}

/** Handles one socket message: a link status reloads the list, a chat frame updates the conversation. */
function onLiveMessage(event) {
	const message = readLiveMessage(event.data);
	if (message?.kind === 'status') reloadSoon();
	else if (message?.kind === 'chat') showChat(message.frame);
}

/** Opens the live socket; when it closes, it reconnects after `reconnectDelay` (1 s doubling, at most 30 s). */
function connectLive() {
	const ws = new WebSocket(liveUrl(location));
	socket = ws;
	ws.addEventListener('open', () => {
		attempt = 0;
		$('live').textContent = 'live';
	});
	ws.addEventListener('message', onLiveMessage);
	ws.addEventListener('close', () => {
		$('live').textContent = 'reconnecting…';
		setTimeout(connectLive, reconnectDelay(attempt++));
	});
}

/**
 * Sends the question as the SDK's chat request frame (only the new message: the agent keeps the conversation) and
 * shows it with an empty reply line that the streamed answer fills.
 */
function askQuestion(event) {
	event.preventDefault();
	const text = $('question').value.trim();
	if (!text) return;
	if (socket?.readyState !== WebSocket.OPEN) {
		$('conversation').append(chatItem({ role: 'error', text: 'Not connected. Try again in a moment.' }));
		return;
	}
	if (pendingReply) {
		$('conversation').append(chatItem({ role: 'error', text: 'Wait for the answer, then ask again.' }));
		return;
	}
	const message = { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] };
	socket.send(JSON.stringify(chatRequestFrame(crypto.randomUUID(), [message])));
	pendingReply = chatItem({ role: 'assistant', text: '' });
	$('conversation').append(chatItem({ role: 'user', text }), pendingReply);
	$('question').value = '';
}

$('save').addEventListener('submit', saveLink);
$('search').addEventListener('submit', searchLinks);
$('chat').addEventListener('submit', askQuestion);
loadLinks();
connectLive();

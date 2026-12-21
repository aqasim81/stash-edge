import { readBotToken, resetBotCheck } from './bot-check.js';
import { linkView } from './link-view.js';
import { readReply } from './reply.js';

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

$('save').addEventListener('submit', saveLink);
loadLinks();

import { readBotToken, resetBotCheck } from './bot-check.js';
import { linkView } from './link-view.js';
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

$('save').addEventListener('submit', saveLink);
$('search').addEventListener('submit', searchLinks);
loadLinks();

import { readReply } from './reply.js';

/** Shortcut for document.getElementById. */
const $ = (id) => document.getElementById(id);

/** Shows a short status line under the form (as text, never HTML). */
function showStatus(text) {
	$('status').textContent = text;
}

/** Loads the saved links and shows them as a list; a failed load shows an error. */
async function loadLinks() {
	try {
		const reply = await readReply(await fetch('/api/links'));
		if (!reply.ok) return showStatus(reply.message);
		$('links').replaceChildren(
			...reply.data.links.map((l) => {
				const li = document.createElement('li');
				li.textContent = `${l.title ?? l.url} (${l.status})`;
				return li;
			}),
		);
	} catch {
		showStatus('Could not reach the server.');
	}
}

/** Sends the URL to the API, shows the result, then reloads the list. */
async function saveLink(event) {
	event.preventDefault();
	try {
		const res = await fetch('/api/links', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ url: $('url').value, token: turnstile.getResponse() }),
		});
		const reply = await readReply(res);
		showStatus(reply.ok ? 'Saved.' : reply.message);
	} catch {
		showStatus('Could not reach the server.');
	} finally {
		turnstile.reset();
	}
	await loadLinks();
}

$('save').addEventListener('submit', saveLink);
loadLinks();

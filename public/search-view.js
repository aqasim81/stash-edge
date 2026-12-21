/** Messages for the search error codes; any other reply keeps the message `readReply` gave. */
const SEARCH_MESSAGES = {
	bad_query: 'Type what you are looking for.',
	search_unavailable: 'Search is not available right now.',
	too_many_requests: 'Too many searches. Wait a minute and try again.',
};

/**
 * What the result list shows for one search result: the title (or URL) as text, the summary, the score with two
 * decimals and the link's URL as `href` only for `http:` and `https:` URLs. No DOM here; `app.js` sets these as
 * `textContent` and properties, never as HTML.
 * @param {{ url: string, title: string | null, summary?: string | null, score: number }} result
 * @returns {{ text: string, summary: string | null, scoreText: string, href: string | null }}
 */
export function searchView(result) {
	return {
		text: result.title ?? result.url,
		summary: result.summary || null,
		scoreText: Number(result.score).toFixed(2),
		href: webUrl(result.url),
	};
}

/** The URL when it is an `http:` or `https:` URL, else `null` (so no `javascript:` link is ever made). */
function webUrl(url) {
	try {
		const { protocol } = new URL(url);
		return protocol === 'http:' || protocol === 'https:' ? url : null;
	} catch {
		return null;
	}
}

/**
 * A search reply from `readReply` with a readable message for `bad_query` and `search_unavailable`.
 * @param {{ ok: boolean, data: any, message: string }} reply
 * @returns {{ ok: boolean, data: any, message: string }}
 */
export function readSearch(reply) {
	const message = SEARCH_MESSAGES[reply.data?.error];
	return !reply.ok && message ? { ...reply, message } : reply;
}

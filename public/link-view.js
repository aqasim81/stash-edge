/**
 * What the list shows for one link: a text line, its AI summary when it has one, and the screenshot URL and alt text
 * when it has a screenshot. No DOM here; `app.js` sets these as `textContent` and properties, never as HTML.
 * @param {{ id: string, url: string, title: string | null, status: string, summary?: string | null, screenshot_key?: string | null }} link
 * @returns {{ text: string, summary: string | null, imageUrl: string | null, imageAlt: string }}
 */
export function linkView(link) {
	const name = link.title ?? link.url;
	return {
		text: `${name} (${link.status})`,
		summary: link.summary || null,
		imageUrl: link.screenshot_key ? `/api/screenshots/${encodeURIComponent(link.id)}` : null,
		imageAlt: `Screenshot of ${name}`,
	};
}

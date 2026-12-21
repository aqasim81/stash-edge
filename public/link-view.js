/**
 * What the list shows for one link: a text line, and the screenshot URL and alt text when it has a screenshot.
 * No DOM here; `app.js` sets these as `textContent` and properties, never as HTML.
 * @param {{ id: string, url: string, title: string | null, status: string, screenshot_key?: string | null }} link
 * @returns {{ text: string, imageUrl: string | null, imageAlt: string }}
 */
export function linkView(link) {
	const name = link.title ?? link.url;
	return {
		text: `${name} (${link.status})`,
		imageUrl: link.screenshot_key ? `/api/screenshots/${encodeURIComponent(link.id)}` : null,
		imageAlt: `Screenshot of ${name}`,
	};
}

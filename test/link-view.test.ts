import { describe, expect, it } from 'vitest';
import { linkView } from '../public/link-view.js';

/** A link as `GET /api/links` returns it. */
function link(fields: Partial<Record<string, unknown>>) {
	return {
		id: 'l1',
		url: 'https://example.com/page',
		status: 'done',
		title: null,
		summary: null,
		screenshot_key: null,
		error: null,
		created_at: '2026-12-21T00:00:00.000Z',
		...fields,
	};
}

describe('linkView() (list item)', () => {
	it('shows "Title (done)" and the screenshot URL for a link with a screenshot', () => {
		const view = linkView(link({ id: 'abc-1', title: 'Title', screenshot_key: 'screenshots/abc-1.jpg' }));

		expect(view.text).toBe('Title (done)');
		expect(view.imageUrl).toBe('/api/screenshots/abc-1');
	});

	it('shows the URL as text and no image for a link without a title or screenshot', () => {
		const view = linkView(link({ status: 'queued' }));

		expect(view.text).toBe('https://example.com/page (queued)');
		expect(view.imageUrl).toBeNull();
	});

	it('URL-encodes an id with special characters', () => {
		const view = linkView(link({ id: 'a/b c?d#e', screenshot_key: 'screenshots/x.jpg' }));

		expect(view.imageUrl).toBe(`/api/screenshots/${encodeURIComponent('a/b c?d#e')}`);
		expect(view.imageUrl).toBe('/api/screenshots/a%2Fb%20c%3Fd%23e');
	});

	it('names the title in imageAlt, or the URL when there is no title', () => {
		expect(linkView(link({ title: 'My page', screenshot_key: 'screenshots/l1.jpg' })).imageAlt).toBe('Screenshot of My page');
		expect(linkView(link({ screenshot_key: 'screenshots/l1.jpg' })).imageAlt).toBe('Screenshot of https://example.com/page');
	});

	it('keeps page text as plain text (markup is not interpreted here; app.js sets it with textContent)', () => {
		expect(linkView(link({ title: '<img src=x onerror=alert(1)>' })).text).toBe('<img src=x onerror=alert(1)> (done)');
	});
});

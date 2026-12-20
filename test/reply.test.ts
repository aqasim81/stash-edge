import { describe, expect, it } from 'vitest';
import { readReply } from '../public/reply.js';

describe('readReply() (save form)', () => {
	it('gives an error message with the status for a reply that is not JSON, instead of throwing', async () => {
		const reply = await readReply(new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toContain('502');
		expect(reply.message).toBe('Unexpected reply from the server (HTTP 502)');
	});

	it('gives an error for a 200 reply that is not JSON', async () => {
		const reply = await readReply(new Response('not json', { status: 200 }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toBe('Unexpected reply from the server (HTTP 200)');
	});

	it('shows the API error code for a JSON error reply', async () => {
		const reply = await readReply(Response.json({ error: 'bad_url' }, { status: 400 }));

		expect(reply.ok).toBe(false);
		expect(reply.message).toBe('Error: bad_url');
	});

	it('returns the data for a JSON 201 reply', async () => {
		const link = { id: 'l1', url: 'https://example.com/', status: 'queued' };
		const reply = await readReply(Response.json({ link }, { status: 201 }));

		expect(reply.ok).toBe(true);
		expect(reply.data).toEqual({ link });
	});
});

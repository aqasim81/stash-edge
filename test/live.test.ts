import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveRequest, liveSocket, spyOnConsole } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** Accepts and closes the WebSocket of a 101 answer, so no socket stays open after a case. */
function closeSocket(res: Response): void {
	const ws = res.webSocket;
	if (!ws) return;
	ws.accept();
	liveSocket(ws).close();
}

describe('GET /api/live: the page opens the owner live socket (#8)', () => {
	it('answers 426 { error: websocket_required } without Upgrade: websocket', async () => {
		spyOnConsole();

		const res = await liveRequest(env, {});

		expect(res.status).toBe(426);
		expect(await res.json()).toEqual({ error: 'websocket_required' });
		expect(res.webSocket).toBeNull();
	});

	it('answers 403 { error: bad_origin } for an Origin of another host (another site cannot open the socket)', async () => {
		spyOnConsole();

		const res = await liveRequest(env, { Upgrade: 'websocket', Origin: 'https://evil.example' });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bad_origin' });
		expect(res.webSocket).toBeNull();
	});

	it('answers 403 bad_origin for an Origin with the same host name but another port', async () => {
		spyOnConsole();

		const res = await liveRequest(env, { Upgrade: 'websocket', Origin: 'https://stash.test:8443' });

		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: 'bad_origin' });
	});

	it('answers 101 with a WebSocket for an Origin of the same host', async () => {
		spyOnConsole();

		const res = await liveRequest(env, { Upgrade: 'websocket', Origin: 'https://stash.test' });

		expect(res.status).toBe(101);
		expect(res.webSocket).not.toBeNull();
		closeSocket(res);
	});

	it('answers 101 with a WebSocket without an Origin header', async () => {
		spyOnConsole();

		const res = await liveRequest(env);

		expect(res.status).toBe(101);
		expect(res.webSocket).not.toBeNull();
		closeSocket(res);
	});

	it('answers POST /api/live with 404', async () => {
		spyOnConsole();

		const res = await liveRequest(env, { Upgrade: 'websocket' }, 'POST');

		expect(res.status).toBe(404);
		expect(res.webSocket).toBeNull();
	});
});

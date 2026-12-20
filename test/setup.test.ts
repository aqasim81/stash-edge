import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('test setup', () => {
	it('uses the test Turnstile secret, not the local secrets file', () => {
		expect(env.TURNSTILE_SECRET).toBe('test-secret');
	});

	it('has the links table from the migrations', async () => {
		const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'links'").first<{ name: string }>();
		expect(row?.name).toBe('links');
	});
});

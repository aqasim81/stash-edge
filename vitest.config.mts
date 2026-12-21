import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			wrangler: { configPath: './wrangler.jsonc' },
			// Workers AI is remote only; tests pass fakes, so CI (no credentials) and a logged-in session behave alike.
			remoteBindings: false,
			miniflare: {
				// Tests never depend on the local secrets file, so they run the same locally and in CI.
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations('./migrations'),
					TURNSTILE_SECRET: 'test-secret',
					MCP_OWNER_PASSWORD: 'stash-test-owner-password-4d81c2',
				},
			},
		})),
	],
	test: {
		setupFiles: ['./test/apply-migrations.ts'],
	},
});

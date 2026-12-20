import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			wrangler: { configPath: './wrangler.jsonc' },
			miniflare: {
				// Tests never depend on the local secrets file, so they run the same locally and in CI.
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations('./migrations'),
					TURNSTILE_SECRET: 'test-secret',
				},
			},
		})),
	],
	test: {
		setupFiles: ['./test/apply-migrations.ts'],
	},
});

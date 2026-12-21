// `npm run eval` (#7): the summary evaluation in Node, not the Workers pool (it writes docs/eval-report.md on the host).
// The default `vitest.config.mts` and CI never pick it up.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const evalDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
	root: resolve(evalDir, '..'),
	resolve: {
		// Node cannot load the workerd module; the imported code needs only NonRetryableError.
		alias: { 'cloudflare:workflows': resolve(evalDir, 'workflows-stub.ts') },
	},
	test: {
		include: ['eval/*.eval.ts'],
		environment: 'node',
		testTimeout: 10 * 60 * 1000,
	},
});

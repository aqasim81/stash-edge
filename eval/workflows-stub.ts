/**
 * Node stand-in for the workerd module `cloudflare:workflows` in `npm run eval`: `src/summary.ts`, `src/fetch-page.ts`
 * and `src/browser-run.ts` import only `NonRetryableError` from it.
 */
export class NonRetryableError extends Error {
	/** Same name as the runtime's class, so error texts read the same. */
	override name = 'NonRetryableError';
}

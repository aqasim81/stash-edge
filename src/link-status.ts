import { log } from './log';

/**
 * Retries of a `stash-links` message before it goes to the dead letter queue. Must equal `max_retries` of the
 * `stash-links` consumer in `wrangler.jsonc` (a config test checks it). Attempts start at 1, so the delivery with
 * `attempts > QUEUE_MAX_RETRIES` is the last one.
 */
export const QUEUE_MAX_RETRIES = 3;

/**
 * Marks a link `failed` with the reason, only while it is still `queued` (a row a Workflow already moved on is not
 * touched). Never throws: a D1 error is logged as `mark_failed_error` and gives `false`. Returns whether a row changed.
 */
export async function markQueuedLinkFailed(db: D1Database, linkId: string, error: string): Promise<boolean> {
	try {
		const { meta } = await db
			.prepare("UPDATE links SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'")
			.bind(error, linkId)
			.run();
		return meta.changes > 0;
	} catch (e) {
		log('error', 'mark_failed_error', { linkId, error: (e as Error).message });
		return false;
	}
}

import { pageKey, screenshotKey } from './browser-run';
import { htmlKey } from './page-fallback';

/** Deletes a link's screenshot, page Markdown and fallback HTML from R2 in one call; missing keys are fine. */
export async function removeLinkObjects(bucket: R2Bucket, linkId: string): Promise<void> {
	await bucket.delete([screenshotKey(linkId), pageKey(linkId), htmlKey(linkId)]);
}

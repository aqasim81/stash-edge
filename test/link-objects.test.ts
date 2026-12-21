import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeLinkObjects } from '../src/link-objects';
import { readStored, uniqueId } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** The R2 bucket the tests write to (Miniflare's local R2). */
const bucket = (): R2Bucket => env.SCREENSHOTS;

/** The three R2 keys a link can own: screenshot, page Markdown and fallback HTML. */
function linkKeys(id: string): string[] {
	return [`screenshots/${id}.jpg`, `pages/${id}.md`, `pages/${id}.html`];
}

/** Puts all three objects of a link into the bucket. */
async function putLinkObjects(id: string): Promise<void> {
	for (const key of linkKeys(id)) await bucket().put(key, `object ${key}`);
}

describe('removeLinkObjects()', () => {
	it('deletes screenshots/<id>.jpg, pages/<id>.md and pages/<id>.html', async () => {
		const id = uniqueId();
		await putLinkObjects(id);

		await removeLinkObjects(bucket(), id);

		for (const key of linkKeys(id)) expect(await bucket().get(key), key).toBeNull();
	});

	it("leaves another link's objects in place", async () => {
		const id = uniqueId();
		const other = uniqueId();
		await putLinkObjects(id);
		await putLinkObjects(other);

		await removeLinkObjects(bucket(), id);

		for (const key of linkKeys(other)) expect((await readStored(bucket(), key))?.text, key).toBe(`object ${key}`);
	});

	it('does not throw when some or all of the objects are missing (safe to repeat)', async () => {
		const id = uniqueId();
		await bucket().put(`pages/${id}.md`, 'only the page');

		await expect(removeLinkObjects(bucket(), id)).resolves.toBeUndefined();
		await expect(removeLinkObjects(bucket(), id)).resolves.toBeUndefined();
		await expect(removeLinkObjects(bucket(), uniqueId())).resolves.toBeUndefined();
		expect(await bucket().get(`pages/${id}.md`)).toBeNull();
	});

	it('deletes the three keys in one bucket.delete call', async () => {
		const id = uniqueId();
		const remove = vi.fn((_keys: string | string[]) => Promise.resolve());
		const fake = { delete: remove } as unknown as R2Bucket;

		await removeLinkObjects(fake, id);

		expect(remove).toHaveBeenCalledTimes(1);
		const [keys] = remove.mock.calls[0];
		expect(Array.isArray(keys)).toBe(true);
		expect([...(keys as string[])].sort()).toEqual([...linkKeys(id)].sort());
	});
});

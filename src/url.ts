/** Returns the URL without its #fragment if it is a valid http(s) URL, otherwise null. */
export function normaliseUrl(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		url.hash = '';
		return url.toString();
	} catch {
		return null;
	}
}

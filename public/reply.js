/**
 * Reads an API reply without throwing: the body is read as text and parsed as JSON. A reply that is not JSON (for
 * example an HTML error page) gives `ok: false` and a message with the HTTP status.
 * @param {Response} res
 * @returns {Promise<{ ok: boolean, data: any, message: string }>}
 */
export async function readReply(res) {
	const text = await res.text();
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return { ok: false, data: null, message: `Unexpected reply from the server (HTTP ${res.status})` };
	}
	if (!res.ok) return { ok: false, data, message: `Error: ${data?.error ?? `HTTP ${res.status}`}` };
	return { ok: true, data, message: '' };
}

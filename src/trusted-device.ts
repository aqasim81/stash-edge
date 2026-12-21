import { log } from './log';

/** The cookie that names a browser the owner signed in from. `__Host-`: Secure, `Path=/`, no `Domain`. */
const DEVICE_COOKIE = '__Host-stash-device';

/** How long a device stays trusted: 90 days, in seconds (the cookie's `Max-Age` and the KV key's TTL). */
const DEVICE_TTL_SECONDS = 90 * 24 * 60 * 60;

/** A device id: 32 random bytes as 64 lowercase hex characters. */
const DEVICE_ID = /^[0-9a-f]{64}$/;

/** Lowercase hex of bytes. */
function hex(bytes: ArrayBuffer | Uint8Array): string {
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The KV key of a trusted device: `device:` and the SHA-256 hex of `<id>:<password>`. KV holds neither the id nor the
 * password, and a new password makes every old key unreachable (every device is signed out).
 */
async function deviceKey(id: string, password: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${id}:${password}`));
	return `device:${hex(digest)}`;
}

/** The device id in the request's `Cookie` header, or null when it is missing or not 64 lowercase hex. */
function deviceId(request: Request): string | null {
	for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
		const [name, ...rest] = pair.trim().split('=');
		if (name === DEVICE_COOKIE) {
			const value = rest.join('=');
			return DEVICE_ID.test(value) ? value : null;
		}
	}
	return null;
}

/**
 * Trusts this browser after a successful sign-in: stores a new random device id's key in `kv` for 90 days and returns
 * the `Set-Cookie` value that gives the browser the id. Throws when the KV write fails.
 */
export async function trustDevice(kv: KVNamespace, password: string): Promise<string> {
	const id = hex(crypto.getRandomValues(new Uint8Array(32)));
	await kv.put(await deviceKey(id, password), '1', { expirationTtl: DEVICE_TTL_SECONDS });
	return `${DEVICE_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_TTL_SECONDS}`;
}

/**
 * True when the request's device cookie names a device trusted under `password`. A missing or malformed cookie is
 * false without a KV call; a KV error is logged (`device_check_failed`, no id) and is false. Never throws.
 */
export async function isTrustedDevice(request: Request, kv: KVNamespace, password: string): Promise<boolean> {
	const id = deviceId(request);
	if (!id) return false;
	try {
		return (await kv.get(await deviceKey(id, password))) !== null;
	} catch (e) {
		log('warn', 'device_check_failed', { error: (e as Error).message });
		return false;
	}
}

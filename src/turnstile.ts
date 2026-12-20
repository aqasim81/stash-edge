import { log } from './log';

/** The Turnstile siteverify endpoint. */
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** How long the siteverify call may take before it counts as a failed check. */
export const SITEVERIFY_TIMEOUT_MS = 5000;

/**
 * Checks a Turnstile token with siteverify; a missing or empty token fails without a call. A network error, a reply
 * that is not JSON or no reply within `SITEVERIFY_TIMEOUT_MS` also fails (logged as `siteverify_error`, without the
 * token or the secret).
 */
export async function verifyTurnstile(token: unknown, secret: string, ip: string | null): Promise<boolean> {
	if (typeof token !== 'string' || !token) return false;

	const form = new FormData();
	form.append('secret', secret);
	form.append('response', token);
	if (ip) form.append('remoteip', ip);

	try {
		const res = await fetch(SITEVERIFY_URL, {
			method: 'POST',
			body: form,
			signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
		});
		const result = await res.json<{ success?: unknown }>();
		return result.success === true;
	} catch (e) {
		log('error', 'siteverify_error', { error: (e as Error).message });
		return false;
	}
}

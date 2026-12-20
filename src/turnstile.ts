/** Checks a Turnstile token with siteverify; a missing or empty token fails without a call. */
export async function verifyTurnstile(token: unknown, secret: string, ip: string | null): Promise<boolean> {
	if (typeof token !== 'string' || !token) return false;

	const form = new FormData();
	form.append('secret', secret);
	form.append('response', token);
	if (ip) form.append('remoteip', ip);

	const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
	const result = await res.json<{ success: boolean }>();
	return result.success === true;
}

import {
	AuthorizationError,
	type ApprovedConsent,
	type AuthRequest,
	type ConsentDescription,
	type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import { json, notFound } from './http';
import { log } from './log';
import { OWNER } from './owner';
import { isTrustedDevice, trustDevice } from './trusted-device';

/**
 * The env the sign-in page sees: the Worker's bindings, the OAuth helpers `OAuthProvider` adds, and the owner password
 * (a Worker secret that may not be set yet, so optional).
 */
export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers; MCP_OWNER_PASSWORD?: string };

/** The scope a token needs on `/mcp`. */
export const STASH_SCOPE = 'stash';

/** The scope that asks for a refresh token. */
export const OFFLINE_SCOPE = 'offline_access';

/** The headers of every sign-in page (merged over the ones `beginConsent` returns). No `form-action`: see the plan. */
const PAGE_HEADERS: Record<string, string> = {
	'content-type': 'text/html; charset=utf-8',
	'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
	'x-frame-options': 'DENY',
	'cache-control': 'no-store',
	'referrer-policy': 'no-referrer',
};

/** The `defaultHandler` of `OAuthProvider`: only `/authorize` (the owner's sign-in page); anything else 404. */
export const authorizeHandler = {
	/** Routes `GET` and `POST /authorize`. */
	async fetch(request: Request, env: AuthEnv): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname !== '/authorize') return notFound();
		if (request.method === 'GET') return showSignIn(request, env);
		if (request.method === 'POST') return signIn(request, env);
		return notFound();
	},
};

/**
 * `GET /authorize`: checks the request (`parseAuthRequest`), starts a consent transaction and shows the sign-in page
 * with its handle and the transaction's cookie. An error the library says is safe to redirect goes back to the
 * client; anything else (an unknown client or redirect URI) is a 400 and never a redirect.
 */
async function showSignIn(request: Request, env: AuthEnv): Promise<Response> {
	const parsed = await parseRequest(request, env);
	if (parsed instanceof Response) return parsed;
	const { handle, headers } = await env.OAUTH_PROVIDER.beginConsent(parsed);
	const description = await env.OAUTH_PROVIDER.describeConsent(parsed);
	return page(signInPage(description, handle), 200, headers);
}

/**
 * `POST /authorize`: 503 without an owner password; 429 when `LOGIN_LIMITER` refuses (`loginAllowed`); "Deny" sends
 * the client `access_denied`. "Allow" first approves the consent (handle and cookie must match, else 400
 * `bad_consent`, and the password is not compared); then a wrong password shows the form again (401) with a new
 * consent, and the right one redirects with a code. The password is never logged.
 */
async function signIn(request: Request, env: AuthEnv): Promise<Response> {
	const password = env.MCP_OWNER_PASSWORD;
	if (!password) {
		log('error', 'login_not_configured');
		return json({ error: 'login_not_configured' }, 503);
	}
	if (!(await loginAllowed(request, env, password))) {
		log('warn', 'login_rate_limited');
		return page(messagePage('Too many tries. Wait a minute.'), 429);
	}

	const form = await request.formData().catch(() => null);
	const handle = field(form, 'handle');
	if (field(form, 'action') === 'deny') return deny(request, env, handle);

	const consent = await env.OAUTH_PROVIDER.approveConsent(request, handle).catch(badConsent);
	if (consent instanceof Response) return consent;
	if (!(await passwordMatches(field(form, 'password'), password))) return retry(env, consent);
	return allow(env, consent, password);
}

/**
 * True when `LOGIN_LIMITER` allows a try from this IP and, unless the browser is a trusted device, for the one owner
 * (`login:owner`, shared by all IPs). The limiter counts per Cloudflare location, so the shared key caps tries per
 * location, not worldwide; a trusted device is not locked out by strangers who use it up.
 */
async function loginAllowed(request: Request, env: AuthEnv, password: string): Promise<boolean> {
	const ip = await env.LOGIN_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' });
	if (!ip.success) return false;
	if (await isTrustedDevice(request, env.OAUTH_KV, password)) return true;
	const owner = await env.LOGIN_LIMITER.limit({ key: `login:${OWNER}` });
	return owner.success;
}

/**
 * A wrong password after an approved consent: starts a new consent for the same request and shows the form again
 * (401) with its handle, clearing the used consent cookie and setting the new one. When the new consent cannot be
 * stored, a 401 page asks the owner to start the sign-in again.
 */
async function retry(env: AuthEnv, consent: ApprovedConsent): Promise<Response> {
	log('warn', 'login_failed');
	const started = await env.OAUTH_PROVIDER.beginConsent(consent.request).catch((e: Error) => {
		log('error', 'consent_restart_failed', { error: e.message });
		return null;
	});
	if (!started) return page(messagePage('Wrong password. Start the sign-in again.'), 401, consent.headers);
	const { handle, headers } = started;
	const description = await env.OAUTH_PROVIDER.describeConsent(consent.request);
	for (const cookie of consent.headers.getSetCookie()) headers.append('set-cookie', cookie);
	return page(signInPage(description, handle, 'Wrong password.'), 401, headers);
}

/**
 * "Allow" with an approved consent and the right password: redirects to the client with a code for the owner, with
 * only the granted scopes, and trusts this browser (`__Host-stash-device`; without it when the KV write fails).
 */
async function allow(env: AuthEnv, consent: ApprovedConsent, password: string): Promise<Response> {
	const { request: approved, headers } = consent;
	const scope = grantedScopes(approved.scope);
	const client = await env.OAUTH_PROVIDER.lookupClient(approved.clientId);
	const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
		request: { ...approved, scope },
		userId: OWNER,
		metadata: { label: client?.clientName ?? approved.clientId },
		scope,
		props: { owner: OWNER },
	});
	log('info', 'login_ok');
	try {
		headers.append('set-cookie', await trustDevice(env.OAUTH_KV, password));
	} catch (e) {
		log('warn', 'device_trust_failed', { error: (e as Error).message });
	}
	headers.set('location', redirectTo);
	return new Response(null, { status: 302, headers });
}

/** "Deny": consumes the handle and redirects to the client with `access_denied`; a bad handle or cookie is a 400. */
async function deny(request: Request, env: AuthEnv, handle: string): Promise<Response> {
	const consent = await env.OAUTH_PROVIDER.denyConsent(request, handle).catch(badConsent);
	if (consent instanceof Response) return consent;
	log('info', 'login_denied');
	return new Response(null, { status: 302, headers: consent.headers });
}

/**
 * Parses the authorization request in the URL. An `AuthorizationError` with a safe redirect goes back to the client;
 * any other failure is a 400 `bad_authorize_request` page, never a redirect to an unchecked URI.
 */
async function parseRequest(request: Request, env: AuthEnv): Promise<AuthRequest | Response> {
	try {
		return await env.OAUTH_PROVIDER.parseAuthRequest(request);
	} catch (e) {
		if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
		log('warn', 'bad_authorize_request', { error: e instanceof AuthorizationError ? e.code : 'unknown' });
		return json({ error: 'bad_authorize_request' }, 400);
	}
}

/** 400 `bad_consent` for a missing, unbound, expired or used consent handle; anything else is thrown again. */
function badConsent(e: unknown): Response {
	if (!(e instanceof AuthorizationError)) throw e;
	log('warn', 'bad_consent', { error: e.code });
	return json({ error: 'bad_consent' }, 400);
}

/** A form field as a string (`''` when missing). */
function field(form: FormData | null, name: string): string {
	const value = form?.get(name);
	return typeof value === 'string' ? value : '';
}

/** The scopes a token gets: always `stash`, plus `offline_access` when the client asked for it; nothing else. */
export function grantedScopes(requested: string[]): string[] {
	return requested.includes(OFFLINE_SCOPE) ? [STASH_SCOPE, OFFLINE_SCOPE] : [STASH_SCOPE];
}

/** SHA-256 of a string. */
async function sha256(text: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
}

/** True when `given` is the password; compares SHA-256 digests in constant time, so timing reveals nothing. */
export async function passwordMatches(given: string, expected: string): Promise<boolean> {
	const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
	return crypto.subtle.timingSafeEqual(a, b);
}

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** An HTML response with the page headers, merged over `extra` (the consent cookie from `beginConsent`). */
function page(html: string, status: number, extra?: Headers): Response {
	const headers = new Headers(extra);
	for (const [name, value] of Object.entries(PAGE_HEADERS)) headers.set(name, value);
	return new Response(html, { status, headers });
}

/** The page frame: a small, self-contained HTML document. */
function layout(body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stash sign-in</title><style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}input,button{font:inherit;padding:.4rem .6rem}p.error{color:#b00020}</style></head><body>${body}</body></html>`;
}

/** A page with one message. */
function messagePage(message: string): string {
	return layout(`<h1>Stash</h1><p>${escapeHtml(message)}</p>`);
}

/**
 * The sign-in form: who asks (client name, the host the token goes to, a warning for a local app), the owner
 * password and "Allow" / "Deny". It posts back to the same URL, so the query string is kept. Every client string is
 * escaped.
 */
function signInPage(description: ConsentDescription, handle: string, error?: string): string {
	const loopback = description.redirectIsLoopback ? '<p>The sign-in goes to an app on this computer.</p>' : '';
	return layout(
		`<h1>Connect to your stash</h1>` +
			`<p><strong>${escapeHtml(description.clientName)}</strong> wants to search, read and save links in your stash.</p>` +
			`<p>The access goes to <strong>${escapeHtml(description.redirectHost)}</strong> (${escapeHtml(description.redirectUri)}).</p>` +
			loopback +
			(error ? `<p class="error">${escapeHtml(error)}</p>` : '') +
			`<form method="post">` +
			`<input type="hidden" name="handle" value="${escapeHtml(handle)}">` +
			`<p><label>Owner password <input type="password" name="password" autocomplete="current-password" autofocus></label></p>` +
			`<p><button type="submit" name="action" value="allow">Allow</button> <button type="submit" name="action" value="deny">Deny</button></p>` +
			`</form>`,
	);
}

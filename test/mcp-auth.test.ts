import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isKnownHost } from '../src/oauth';
import {
	allLoggedLines,
	callPath,
	consentCookie,
	consoleText,
	CONSENT_HANDLE_FIELD,
	exchangeCode,
	fakeLimiter,
	hiddenField,
	listKvKeys,
	makeMcpTestEnv,
	MCP_CALLBACK,
	MCP_ORIGIN,
	MCP_TEST_PASSWORD,
	mcpInitialize,
	mcpRpc,
	mcpToken,
	OTHER_ORIGIN,
	pkcePair,
	refreshAt,
	registerClient,
	spyOnConsole,
	startConsent,
	submitConsent,
	type ConsentStart,
	type TokenBody,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** The protected resource metadata path of `/mcp` (RFC 9728). */
const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';

/** A wrong owner password that must never show up in a log line. */
const WRONG_PASSWORD = 'wrong-password-never-logged-91af';

/** The query parameters of a redirect's `Location`, or null without one. */
function locationParams(res: Response): URLSearchParams | null {
	const location = res.headers.get('location');
	return location ? new URL(location).searchParams : null;
}

/** Registers a client and opens its sign-in page; returns the page and the PKCE verifier. */
async function openSignIn(
	testEnv: Env,
	opts: { state?: string; scope?: string | null; name?: string } = {},
): Promise<ConsentStart & { clientId: string; verifier: string }> {
	const clientId = await registerClient(testEnv, { name: opts.name });
	const { verifier, challenge } = await pkcePair();
	const start = await startConsent(testEnv, { clientId, challenge, state: opts.state, scope: opts.scope });
	return { ...start, clientId, verifier };
}

/** An env without `MCP_OWNER_PASSWORD`: the secret is not set yet. */
function envWithoutPassword(testEnv: Env): Env {
	const copy = { ...testEnv } as Record<string, unknown>;
	delete copy.MCP_OWNER_PASSWORD;
	return copy as unknown as Env;
}

describe('test setup (#9)', () => {
	it('the pool env carries MCP_OWNER_PASSWORD = MCP_TEST_PASSWORD (vitest.config.mts miniflare.bindings)', () => {
		expect((env as unknown as { MCP_OWNER_PASSWORD?: string }).MCP_OWNER_PASSWORD).toBe(MCP_TEST_PASSWORD);
	});

	it('the pool env has the OAUTH_KV namespace', () => {
		expect((env as unknown as { OAUTH_KV?: unknown }).OAUTH_KV).toBeDefined();
	});
});

describe('POST /mcp is protected: 401 with a WWW-Authenticate that names the resource metadata', () => {
	it.each([
		['without a token', null],
		['with a bad token', 'not-a-real-token'],
	])('answers 401 %s', async (_label, token) => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const { res } = await mcpRpc(t.env, token, 'tools/list');

		expect(res.status).toBe(401);
		const challenge = res.headers.get('www-authenticate') ?? '';
		expect(challenge).toMatch(/^Bearer/i);
		expect(challenge).toContain('resource_metadata=');
		expect(challenge).toContain(`${MCP_ORIGIN}${RESOURCE_METADATA_PATH}`);
	});

	it('answers 401 for a token issued for another resource (another host)', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const other = await mcpToken(t.env, { origin: OTHER_ORIGIN });
		// The token works on its own host.
		expect((await mcpRpc(t.env, other.access_token, 'tools/list', {}, OTHER_ORIGIN)).res.status).toBe(200);

		const { res } = await mcpRpc(t.env, other.access_token, 'tools/list', {}, MCP_ORIGIN);

		expect(res.status).toBe(401);
		expect(res.headers.get('www-authenticate') ?? '').toContain('resource_metadata=');
	});

	it('answers 403 for a valid token without the scope stash', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		// Signed in with stash and offline_access, then the token endpoint is asked for offline_access only.
		const token = await mcpToken(t.env, { scope: 'stash offline_access', tokenScope: 'offline_access' });
		expect(token.scope ?? '').not.toContain('stash');

		const { res } = await mcpRpc(t.env, token.access_token, 'tools/list');

		expect(res.status).toBe(403);
	});
});

describe('OAuth discovery metadata', () => {
	it.each([MCP_ORIGIN, OTHER_ORIGIN])(
		'GET %s/.well-known/oauth-protected-resource/mcp names that origin + /mcp and that origin',
		async (origin) => {
			const t = makeMcpTestEnv();

			const res = await callPath(t.env, RESOURCE_METADATA_PATH, {}, origin);

			expect(res.status).toBe(200);
			const body = await res.json<{ resource: string; authorization_servers: string[] }>();
			expect(body.resource).toBe(`${origin}/mcp`);
			expect(body.authorization_servers).toEqual([origin]);
		},
	);

	it('GET /.well-known/oauth-authorization-server names /authorize, /oauth/token, /oauth/register, S256 and the scopes', async () => {
		const t = makeMcpTestEnv();

		const res = await callPath(t.env, '/.well-known/oauth-authorization-server');

		expect(res.status).toBe(200);
		const body = await res.json<Record<string, unknown>>();
		expect(body.authorization_endpoint).toBe(`${MCP_ORIGIN}/authorize`);
		expect(body.token_endpoint).toBe(`${MCP_ORIGIN}/oauth/token`);
		expect(body.registration_endpoint).toBe(`${MCP_ORIGIN}/oauth/register`);
		expect(body.code_challenge_methods_supported).toContain('S256');
		expect(body.scopes_supported).toEqual(expect.arrayContaining(['stash', 'offline_access']));
	});
});

describe('GET /authorize: the sign-in page', () => {
	it('answers 200 HTML with the consent handle, a __Host- cookie, a password field and Allow / Deny', async () => {
		const t = makeMcpTestEnv();

		const page = await openSignIn(t.env);

		expect(page.res.status).toBe(200);
		expect(page.res.headers.get('content-type')).toContain('text/html');
		expect(page.handle, 'no hidden handle field').toEqual(expect.any(String));
		expect(page.handle).not.toBe('');
		expect(page.cookie, 'no __Host- consent cookie').toMatch(/^__Host-/);
		expect(page.html).toMatch(/<input\b[^>]*type=["']password["'][^>]*>/i);
		expect(page.html).toMatch(/name=["']password["']/i);
		expect(page.html).toMatch(/value=["']allow["']/i);
		expect(page.html).toMatch(/value=["']deny["']/i);
	});

	it('shows a client named <script>x</script> as text, HTML-escaped', async () => {
		const t = makeMcpTestEnv();

		const page = await openSignIn(t.env, { name: '<script>x</script>' });

		expect(page.res.status).toBe(200);
		expect(page.html).not.toContain('<script>x</script>');
		expect(page.html).toMatch(/(&lt;|&#60;|&#x3c;)script(&gt;|&#62;|&#x3e;)x/i);
	});

	it('shows the redirect URI host the token goes to', async () => {
		const t = makeMcpTestEnv();

		const page = await openSignIn(t.env);

		expect(page.html).toContain(new URL(MCP_CALLBACK).hostname);
	});

	it('sends x-frame-options DENY, a CSP with frame-ancestors none and no form-action, cache-control no-store, referrer-policy no-referrer', async () => {
		const t = makeMcpTestEnv();

		const { res } = await openSignIn(t.env);

		expect(res.headers.get('x-frame-options')).toBe('DENY');
		const csp = res.headers.get('content-security-policy') ?? '';
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).not.toContain('form-action');
		expect(res.headers.get('cache-control')).toContain('no-store');
		expect(res.headers.get('referrer-policy')).toBe('no-referrer');
	});

	it('answers 400 and no redirect for an unknown client', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const { challenge } = await pkcePair();

		const { res } = await startConsent(t.env, { clientId: 'unknown-client-id', challenge });

		expect(res.status).toBe(400);
		expect(res.headers.get('location')).toBeNull();
	});

	it('answers 400 and no redirect for a redirect URI the client did not register', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const clientId = await registerClient(t.env);
		const { challenge } = await pkcePair();

		const { res } = await startConsent(t.env, { clientId, challenge, redirectUri: 'https://evil.example/steal' });

		expect(res.status).toBe(400);
		expect(res.headers.get('location')).toBeNull();
	});
});

describe('POST /authorize: the owner signs in', () => {
	it('the right password answers 302 to the redirect URI with a code and the same state, and logs login_ok', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env, { state: 'state-right-password' });

		const res = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(302);
		const location = res.headers.get('location') ?? '';
		expect(location.startsWith(MCP_CALLBACK)).toBe(true);
		const params = new URL(location).searchParams;
		expect(params.get('code')).toEqual(expect.any(String));
		expect(params.get('state')).toBe('state-right-password');
		expect(allLoggedLines(spies).some((line) => line.event === 'login_ok')).toBe(true);
	});

	it('the right password without the consent cookie answers 400 bad_consent and no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: null });

		expect(res.status).toBe(400);
		expect(await res.text()).toContain('bad_consent');
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('the right password with a wrong handle answers 400 and no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);

		const res = await submitConsent(t.env, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: 'not-the-handle',
			cookie: page.cookie,
		});

		expect(res.status).toBe(400);
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('a wrong password answers 401 with the form again and "Wrong password.", logs login_failed, never the password, no code', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(401);
		expect(res.headers.get('location')).toBeNull();
		const html = await res.text();
		expect(html).toContain('Wrong password.');
		expect(html).toMatch(/name=["']password["']/i);
		expect(allLoggedLines(spies).some((line) => line.event === 'login_failed')).toBe(true);
		const logs = consoleText(spies).join('\n');
		expect(logs).not.toContain(WRONG_PASSWORD);
		expect(logs).not.toContain(MCP_TEST_PASSWORD);
	});

	it('a wrong password does not end the sign-in: the right one with the handle and cookie of the 401 page then answers 302 with a code (#41)', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env, { state: 'state-retry' });

		const wrong = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });
		expect(wrong.status).toBe(401);
		// Consent is approved before the password (#41), so the 401 page carries a new handle and a new consent cookie.
		const handle = hiddenField(await wrong.text(), CONSENT_HANDLE_FIELD);
		const cookie = consentCookie(wrong);
		expect(handle, 'the 401 page has no handle').toEqual(expect.any(String));
		expect(cookie, 'the 401 page sets no new consent cookie').toEqual(expect.any(String));
		const right = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle, cookie });

		expect(right.status).toBe(302);
		expect(locationParams(right)?.get('code')).toEqual(expect.any(String));
		expect(locationParams(right)?.get('state')).toBe('state-retry');
	});

	it('answers 429 when LOGIN_LIMITER refuses, keyed on cf-connecting-ip, with no code', async () => {
		spyOnConsole();
		const loginLimiter = fakeLimiter(false);
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);
		const refusing: Env = { ...t.env, LOGIN_LIMITER: loginLimiter.limiter };

		const res = await submitConsent(refusing, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: page.cookie,
			ip: '203.0.113.50',
		});

		expect(res.status).toBe(429);
		expect(loginLimiter.limit).toHaveBeenCalledWith({ key: '203.0.113.50' });
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('asks LOGIN_LIMITER for the IP key and for the owner key login:owner', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);

		const res = await submitConsent(t.env, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: page.cookie,
			ip: '203.0.113.51',
		});

		expect(res.status).toBe(302);
		expect(t.loginLimiter.limit).toHaveBeenCalledWith({ key: '203.0.113.51' });
		expect(t.loginLimiter.limit).toHaveBeenCalledWith({ key: 'login:owner' });
	});

	it('answers 429 with no code when LOGIN_LIMITER allows the IP but refuses login:owner (many IPs cannot guess faster)', async () => {
		const spies = spyOnConsole();
		const loginLimiter = fakeLimiter(true);
		loginLimiter.limit.mockImplementation(({ key }) => Promise.resolve({ success: key !== 'login:owner' }));
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);
		const refusing: Env = { ...t.env, LOGIN_LIMITER: loginLimiter.limiter };

		const res = await submitConsent(refusing, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: page.cookie,
			ip: '203.0.113.52',
		});

		expect(res.status).toBe(429);
		expect(loginLimiter.limit).toHaveBeenCalledWith({ key: '203.0.113.52' });
		expect(loginLimiter.limit).toHaveBeenCalledWith({ key: 'login:owner' });
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
		expect(allLoggedLines(spies).some((line) => line.event === 'login_rate_limited')).toBe(true);
	});

	it('answers 503 login_not_configured without MCP_OWNER_PASSWORD, with no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);

		const res = await submitConsent(envWithoutPassword(t.env), {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: page.cookie,
		});

		expect(res.status).toBe(503);
		expect(await res.text()).toContain('login_not_configured');
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('"Deny" answers 302 to the redirect URI with error=access_denied and the state, no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env, { state: 'state-deny' });

		const res = await submitConsent(t.env, { query: page.query, handle: page.handle, cookie: page.cookie, action: 'deny' });

		expect(res.status).toBe(302);
		expect((res.headers.get('location') ?? '').startsWith(MCP_CALLBACK)).toBe(true);
		const params = locationParams(res);
		expect(params?.get('error')).toBe('access_denied');
		expect(params?.get('state')).toBe('state-deny');
		expect(params?.get('code') ?? null).toBeNull();
	});
});

/** Signs in on a fresh sign-in page and returns the code with the client and the verifier. */
async function signedInCode(testEnv: Env, scope?: string | null): Promise<{ code: string; clientId: string; verifier: string }> {
	const page = await openSignIn(testEnv, { scope });
	const res = await submitConsent(testEnv, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });
	const code = locationParams(res)?.get('code');
	if (res.status !== 302 || !code) throw new Error(`sign-in answered ${res.status} without a code`);
	return { code, clientId: page.clientId, verifier: page.verifier };
}

describe('POST /oauth/token: the code becomes a token for /mcp', () => {
	it('the code with the right PKCE verifier gives a bearer token that works on /mcp', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const { code, clientId, verifier } = await signedInCode(t.env);

		const res = await exchangeCode(t.env, { code, clientId, verifier });

		expect(res.status).toBe(200);
		const token = await res.json<{ access_token: string; token_type: string; scope: string }>();
		expect(token.access_token).toEqual(expect.any(String));
		expect(token.token_type.toLowerCase()).toBe('bearer');
		expect(token.scope.split(' ')).toContain('stash');
		const init = await mcpInitialize(t.env, token.access_token);
		expect(init.res.status).toBe(200);
		expect(init.message?.error).toBeUndefined();
	});

	it('the code with a wrong verifier gives an error and no token', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const { code, clientId } = await signedInCode(t.env);
		const { verifier: wrongVerifier } = await pkcePair();

		const res = await exchangeCode(t.env, { code, clientId, verifier: wrongVerifier });

		expect(res.status).toBeGreaterThanOrEqual(400);
		const body = await res.json<{ error?: string; access_token?: string }>();
		expect(body.error).toBe('invalid_grant');
		expect(body.access_token).toBeUndefined();
	});

	it('a client that asks for no scope still gets a token that works on /mcp', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const token = await mcpToken(t.env, { scope: null });

		const { res, message } = await mcpRpc(t.env, token.access_token, 'tools/list');
		expect(res.status).toBe(200);
		expect(message?.error).toBeUndefined();
	});

	it('with scope offline_access the token reply has a refresh token', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const token = await mcpToken(t.env, { scope: 'stash offline_access' });

		expect(token.refresh_token).toEqual(expect.any(String));
	});

	it('the whole sign-in never logs the password or the token', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();

		const token = await mcpToken(t.env);
		await mcpRpc(t.env, token.access_token, 'tools/list');

		const logs = consoleText(spies).join('\n');
		expect(logs).not.toContain(MCP_TEST_PASSWORD);
		expect(logs).not.toContain(token.access_token);
	});
});

describe('the app routes need no token', () => {
	it('GET /api/links answers 200 without an Authorization header', async () => {
		const t = makeMcpTestEnv();

		const res = await callPath(t.env, '/api/links');

		expect(res.status).toBe(200);
		expect(Array.isArray((await res.json<{ links?: unknown }>()).links)).toBe(true);
	});
});

/** The OAuth limiter of the pool env (the simulated Rate Limiting binding), once `wrangler.jsonc` declares it (#41). */
function realOauthLimiter(): RateLimit | undefined {
	return (env as unknown as { OAUTH_LIMITER?: RateLimit }).OAUTH_LIMITER;
}

/** A random IP from the benchmarking range 198.18.0.0/15, so the real-limiter case has its own bucket. */
function uniqueIp(): string {
	const byte = (): number => Math.floor(Math.random() * 250) + 1;
	return `198.18.${byte()}.${byte()}`;
}

/** A refusing `OAUTH_LIMITER` fake in an MCP test env (everything else as `makeMcpTestEnv`). */
function refusingOauthEnv(): { testEnv: Env; limit: ReturnType<typeof fakeLimiter>['limit'] } {
	const refusing = fakeLimiter(false);
	const t = makeMcpTestEnv({ OAUTH_LIMITER: refusing.limiter });
	return { testEnv: t.env, limit: refusing.limit };
}

describe('GET /authorize and POST /oauth/register are limited per IP by OAUTH_LIMITER (#41)', () => {
	it('GET /authorize answers 429 too_many_requests with retry-after 60, no Set-Cookie and no consent written when OAUTH_LIMITER refuses', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const clientId = await registerClient(t.env);
		const { challenge } = await pkcePair();
		const { testEnv } = refusingOauthEnv();
		const before = await listKvKeys(env.OAUTH_KV);

		const { res } = await startConsent(testEnv, { clientId, challenge });

		expect(res.status).toBe(429);
		expect(res.headers.get('retry-after')).toBe('60');
		expect(res.headers.getSetCookie()).toEqual([]);
		expect(await listKvKeys(env.OAUTH_KV)).toEqual(before);
	});

	it('GET /authorize answers JSON { error: "too_many_requests" } when refused', async () => {
		spyOnConsole();
		const { testEnv } = refusingOauthEnv();

		const res = await callPath(testEnv, '/authorize?client_id=x', { headers: { 'cf-connecting-ip': '203.0.113.60' } });

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
	});

	it('POST /oauth/register answers 429 and stores no client when OAUTH_LIMITER refuses', async () => {
		spyOnConsole();
		const { testEnv } = refusingOauthEnv();
		const before = await listKvKeys(env.OAUTH_KV);

		const res = await callPath(testEnv, '/oauth/register', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.61' },
			body: JSON.stringify({
				client_name: 'Refused client',
				redirect_uris: [MCP_CALLBACK],
				token_endpoint_auth_method: 'none',
				grant_types: ['authorization_code', 'refresh_token'],
				response_types: ['code'],
			}),
		});

		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: 'too_many_requests' });
		expect(await listKvKeys(env.OAUTH_KV)).toEqual(before);
	});

	it('logs oauth_rate_limited with the path, never the IP or the query', async () => {
		const spies = spyOnConsole();
		const { testEnv } = refusingOauthEnv();
		const ip = '203.0.113.62';
		const secretQuery = 'client_id=query-secret-7c1e';

		await callPath(testEnv, `/authorize?${secretQuery}`, { headers: { 'cf-connecting-ip': ip } });

		const lines = allLoggedLines(spies).filter((line) => line.event === 'oauth_rate_limited');
		expect(lines.length).toBe(1);
		expect(JSON.stringify(lines[0])).toContain('/authorize');
		const logs = consoleText(spies).join('\n');
		expect(logs).not.toContain(ip);
		expect(logs).not.toContain('query-secret-7c1e');
	});

	it('asks OAUTH_LIMITER for the key oauth:<cf-connecting-ip> on GET /authorize and POST /oauth/register', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		await callPath(t.env, '/authorize?client_id=x', { headers: { 'cf-connecting-ip': '203.0.113.63' } });
		await callPath(t.env, '/oauth/register', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.64' },
			body: JSON.stringify({ client_name: 'Keyed client', redirect_uris: [MCP_CALLBACK], token_endpoint_auth_method: 'none' }),
		});

		expect(t.oauthLimiter.limit).toHaveBeenCalledWith({ key: 'oauth:203.0.113.63' });
		expect(t.oauthLimiter.limit).toHaveBeenCalledWith({ key: 'oauth:203.0.113.64' });
	});

	it('POST /authorize, POST /oauth/token and /.well-known/ metadata do not call OAUTH_LIMITER', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env);
		t.oauthLimiter.limit.mockClear();

		const signIn = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });
		const code = locationParams(signIn)?.get('code');
		expect(code).toEqual(expect.any(String));
		const token = await exchangeCode(t.env, { code: code ?? '', clientId: page.clientId, verifier: page.verifier });
		expect(token.status).toBe(200);
		await callPath(t.env, RESOURCE_METADATA_PATH);
		await callPath(t.env, '/.well-known/oauth-authorization-server');

		expect(t.oauthLimiter.limit).not.toHaveBeenCalled();
	});

	it('the pool env has the OAUTH_LIMITER binding (wrangler.jsonc)', () => {
		expect(realOauthLimiter()).toBeDefined();
	});

	it('with the real (simulated) limiter, one IP gets a 429 within 25 GET /authorize calls; another IP still gets 200', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const clientId = await registerClient(t.env);
		const { challenge } = await pkcePair();
		const limiter = realOauthLimiter();
		expect(limiter, 'no OAUTH_LIMITER binding in the pool env').toBeDefined();
		const real = { ...t.env, OAUTH_LIMITER: limiter } as unknown as Env;
		const query = new URLSearchParams({
			response_type: 'code',
			client_id: clientId,
			redirect_uri: MCP_CALLBACK,
			code_challenge: challenge,
			code_challenge_method: 'S256',
			scope: 'stash',
		}).toString();
		const ip = uniqueIp();

		const statuses: number[] = [];
		for (let i = 0; i < 25 && !statuses.includes(429); i++) {
			const res = await callPath(real, `/authorize?${query}`, { headers: { 'cf-connecting-ip': ip } });
			await res.body?.cancel();
			statuses.push(res.status);
		}

		expect(statuses, `statuses: ${statuses.join(', ')}`).toContain(429);
		let other = uniqueIp();
		while (other === ip) other = uniqueIp();
		const res = await callPath(real, `/authorize?${query}`, { headers: { 'cf-connecting-ip': other } });
		expect(res.status).toBe(200);
	});
});

describe('a token issued without a resource parameter is bound to its own origin (#41)', () => {
	/** Signs in on `origin` without `resource` in /authorize and /oauth/token; returns the token reply and the client. */
	async function tokenWithoutResource(testEnv: Env, origin: string, scope = 'stash'): Promise<TokenBody & { clientId: string }> {
		const clientId = await registerClient(testEnv, { origin });
		const { verifier, challenge } = await pkcePair();
		const page = await startConsent(testEnv, { clientId, challenge, scope, origin, resource: false });
		expect(page.query).not.toContain('resource=');
		expect(page.res.status).toBe(200);
		const signIn = await submitConsent(testEnv, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: page.cookie,
			origin,
		});
		const code = locationParams(signIn)?.get('code');
		if (signIn.status !== 302 || !code) throw new Error(`sign-in answered ${signIn.status} without a code`);
		const res = await exchangeCode(testEnv, { code, clientId, verifier, origin });
		if (res.status !== 200) throw new Error(`POST /oauth/token answered ${res.status}: ${await res.text()}`);
		return { ...(await res.json<TokenBody>()), clientId };
	}

	it('works on its own /mcp (200 tools/list) and gets 401 with WWW-Authenticate on the other origin', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const token = await tokenWithoutResource(t.env, MCP_ORIGIN);

		const own = await mcpRpc(t.env, token.access_token, 'tools/list', {}, MCP_ORIGIN);
		expect(own.res.status).toBe(200);
		expect(own.message?.error).toBeUndefined();

		const other = await mcpRpc(t.env, token.access_token, 'tools/list', {}, OTHER_ORIGIN);
		expect(other.res.status).toBe(401);
		expect(other.res.headers.get('www-authenticate') ?? '').toMatch(/^Bearer/i);
	});

	it("a refresh token from one origin, sent to the other origin's /oauth/token, gives no token that works on the other /mcp", async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const token = await tokenWithoutResource(t.env, MCP_ORIGIN, 'stash offline_access');
		expect(token.refresh_token).toEqual(expect.any(String));

		const res = await refreshAt(t.env, { refreshToken: token.refresh_token ?? '', clientId: token.clientId, origin: OTHER_ORIGIN });

		if (res.status !== 200) {
			expect(res.status).toBeGreaterThanOrEqual(400);
			return;
		}
		const refreshed = await res.json<TokenBody>();
		if (!refreshed.access_token) return;
		const other = await mcpRpc(t.env, refreshed.access_token, 'tools/list', {}, OTHER_ORIGIN);
		expect(other.res.status).toBe(401);
	});
});

describe('only known hosts get an OAuth provider (#41)', () => {
	const UNKNOWN = 'https://evil.example';

	it.each([
		['GET /.well-known/oauth-protected-resource/mcp', RESOURCE_METADATA_PATH, {}],
		['POST /mcp', '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
		['GET /authorize', '/authorize?response_type=code&client_id=x', {}],
		['GET /.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server', {}],
	] as [string, string, RequestInit][])('%s on an unknown host answers 404 with no Set-Cookie', async (_label, path, init) => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const res = await callPath(t.env, path, init, UNKNOWN);

		expect(res.status).toBe(404);
		expect(res.headers.getSetCookie()).toEqual([]);
	});

	it('GET /authorize with a real client on an unknown host answers 404, sets no cookie and writes no consent', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const clientId = await registerClient(t.env);
		const { challenge } = await pkcePair();
		const before = await listKvKeys(env.OAUTH_KV);

		const { res } = await startConsent(t.env, { clientId, challenge, origin: UNKNOWN });

		expect(res.status).toBe(404);
		expect(res.headers.getSetCookie()).toEqual([]);
		expect(await listKvKeys(env.OAUTH_KV)).toEqual(before);
	});

	it.each([MCP_ORIGIN, OTHER_ORIGIN, 'http://localhost:8787', 'http://127.0.0.1:8787'])(
		'serves the protected resource metadata on %s',
		async (origin) => {
			const t = makeMcpTestEnv();

			const res = await callPath(t.env, RESOURCE_METADATA_PATH, {}, origin);

			expect(res.status).toBe(200);
			expect((await res.json<{ resource: string }>()).resource).toBe(`${origin}/mcp`);
		},
	);

	it('a sign-in page opens on http://localhost:8787', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const origin = 'http://localhost:8787';
		const clientId = await registerClient(t.env, { origin });
		const { challenge } = await pkcePair();

		const { res } = await startConsent(t.env, { clientId, challenge, origin });

		expect(res.status).toBe(200);
	});
});

describe('isKnownHost (#41)', () => {
	it.each([
		'stash-edge.aqasim81.workers.dev',
		'pr-12-stash-edge-staging.aqasim81.workers.dev',
		'stash-edge.stash-test.workers.dev',
		'localhost',
		'127.0.0.1',
		'[::1]',
	])('is true for %s', (host) => {
		expect(isKnownHost(host)).toBe(true);
	});

	it.each(['example.com', 'evil.example', 'workers.dev.evil.com', 'evilworkers.dev', 'stash.test', ''])('is false for "%s"', (host) => {
		expect(isKnownHost(host)).toBe(false);
	});

	it('matches what URL.hostname gives for [::1]', () => {
		expect(isKnownHost(new URL('http://[::1]:8787/').hostname)).toBe(true);
	});
});

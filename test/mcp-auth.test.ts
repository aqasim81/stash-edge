import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	allLoggedLines,
	callPath,
	consoleText,
	exchangeCode,
	fakeLimiter,
	makeMcpTestEnv,
	MCP_CALLBACK,
	MCP_ORIGIN,
	MCP_TEST_PASSWORD,
	mcpInitialize,
	mcpRpc,
	mcpToken,
	pkcePair,
	registerClient,
	spyOnConsole,
	startConsent,
	submitConsent,
	type ConsentStart,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

/** A second host: the worker must name each request's own origin as the OAuth resource. */
const OTHER_ORIGIN = 'https://other-host.test';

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

	it('a wrong password does not use up the request: the right one with the same handle and cookie then answers 302 with a code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignIn(t.env, { state: 'state-retry' });

		const wrong = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });
		expect(wrong.status).toBe(401);
		const right = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });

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

import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grantedScopes, passwordMatches } from '../src/authorize';
import {
	allLoggedLines,
	consentCookie,
	CONSENT_COOKIE_PREFIX,
	CONSENT_HANDLE_FIELD,
	consoleText,
	DEVICE_COOKIE,
	deviceCookie,
	deviceKey,
	deviceSetCookie,
	fakeKv,
	fakeLimiter,
	hiddenField,
	isClearingCookie,
	listKvKeys,
	makeMcpTestEnv,
	MCP_TEST_PASSWORD,
	openSignInPage,
	spyOnConsole,
	submitConsent,
} from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('grantedScopes (#9): always stash, plus offline_access when asked, nothing else', () => {
	it('gives [stash] for no requested scope', () => {
		expect(grantedScopes([])).toEqual(['stash']);
	});

	it('gives [stash] for [stash]', () => {
		expect(grantedScopes(['stash'])).toEqual(['stash']);
	});

	it('gives [stash, offline_access] for [offline_access, other] (other is dropped)', () => {
		expect(grantedScopes(['offline_access', 'other'])).toEqual(['stash', 'offline_access']);
	});

	it('never repeats stash', () => {
		expect(grantedScopes(['stash', 'stash', 'offline_access'])).toEqual(['stash', 'offline_access']);
	});
});

describe('passwordMatches (#9): constant-time compare of SHA-256 digests', () => {
	it('is true for equal passwords', async () => {
		expect(await passwordMatches('correct horse battery staple', 'correct horse battery staple')).toBe(true);
	});

	it('is false for different passwords of the same length', async () => {
		expect(await passwordMatches('correct horse battery stapla', 'correct horse battery staple')).toBe(false);
	});

	it('is false for different lengths (a prefix of the password)', async () => {
		expect(await passwordMatches('correct horse', 'correct horse battery staple')).toBe(false);
	});

	it('is false for an empty password', async () => {
		expect(await passwordMatches('', 'correct horse battery staple')).toBe(false);
	});
});

/** A wrong owner password that must never show up in a log line (#41). */
const WRONG_PASSWORD = 'wrong-password-never-logged-41b7';

/** The query parameters of a redirect's `Location`, or null without one. */
function locationParams(res: Response): URLSearchParams | null {
	const location = res.headers.get('location');
	return location ? new URL(location).searchParams : null;
}

/** The planned module of the trusted-device list (#41), loaded per case so this file runs before it exists. */
function trustedDevice(): Promise<typeof import('../src/trusted-device')> {
	return import('../src/trusted-device');
}

/** The name of a cookie in a `name=value` pair or a `Set-Cookie` value. */
function cookieName(cookie: string): string {
	return cookie.split('=')[0];
}

/** A `LOGIN_LIMITER` fake that refuses only the given keys. */
function limiterRefusing(...keys: string[]): ReturnType<typeof fakeLimiter> {
	const limiter = fakeLimiter(true);
	limiter.limit.mockImplementation(({ key }) => Promise.resolve({ success: !keys.includes(key) }));
	return limiter;
}

/**
 * `OAUTH_KV` around the real local namespace: `put` of a `device:` key rejects when `failDevicePut` is set; `get` is a
 * spy (to check which keys are read). Everything else goes to the real namespace.
 */
function wrappedOauthKv(opts: { failDevicePut?: boolean; failTransactionPut?: boolean } = {}): {
	kv: KVNamespace;
	get: ReturnType<typeof vi.fn>;
	put: ReturnType<typeof vi.fn>;
} {
	const real = env.OAUTH_KV;
	const get = vi.fn((...args: Parameters<KVNamespace['get']>) => (real.get as (...a: unknown[]) => Promise<unknown>)(...args));
	const put = vi.fn((key: string, value: string, options?: KVNamespacePutOptions) => {
		if (opts.failDevicePut && key.startsWith('device:')) return Promise.reject(new Error('KV put failed in test'));
		if (opts.failTransactionPut && key.startsWith('transaction:')) return Promise.reject(new Error('KV put limit exceeded in test'));
		return real.put(key, value, options);
	});
	const kv = {
		get,
		put,
		getWithMetadata: real.getWithMetadata.bind(real),
		delete: real.delete.bind(real),
		list: real.list.bind(real),
	} as unknown as KVNamespace;
	return { kv, get, put };
}

/** The keys a KV `get` spy was asked for. */
function keysRead(get: ReturnType<typeof vi.fn>): string[] {
	return get.mock.calls.map(([key]) => String(key));
}

/** Signs in once with the right password and returns the `name=value` of the device cookie the 302 sets. */
async function trustedCookie(testEnv: Env): Promise<string> {
	const page = await openSignInPage(testEnv);
	const res = await submitConsent(testEnv, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });
	expect(res.status).toBe(302);
	const cookie = deviceCookie(res);
	if (!cookie) throw new Error('the sign-in set no __Host-stash-device cookie');
	return cookie;
}

describe('POST /authorize: the consent is checked before the password (#41)', () => {
	it('the right password without the consent cookie answers 400 bad_consent and no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: null });

		expect(res.status).toBe(400);
		expect(await res.text()).toContain('bad_consent');
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('a wrong password without the consent cookie answers 400 (not 401) and does not log login_failed', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: null });

		expect(res.status).toBe(400);
		expect(allLoggedLines(spies).some((line) => line.event === 'login_failed')).toBe(false);
		expect(consoleText(spies).join('\n')).not.toContain(WRONG_PASSWORD);
	});

	it('a wrong handle with a wrong password answers 400 (not 401) and does not log login_failed', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: 'not-the-handle', cookie: page.cookie });

		expect(res.status).toBe(400);
		expect(allLoggedLines(spies).some((line) => line.event === 'login_failed')).toBe(false);
	});

	it('a wrong password with a valid consent answers 401 with the form, a new handle, a new consent cookie and the old one cleared', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const oldName = cookieName(page.cookie ?? '');

		const res = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(401);
		const html = await res.text();
		expect(html).toContain('Wrong password.');
		const handle = hiddenField(html, CONSENT_HANDLE_FIELD);
		expect(handle).toEqual(expect.any(String));
		expect(handle).not.toBe(page.handle);
		const setCookies = res.headers.getSetCookie();
		const cleared = setCookies.filter((c) => c.startsWith(`${oldName}=`) && isClearingCookie(c));
		expect(cleared, `old consent cookie not cleared: ${setCookies.join(' | ')}`).toHaveLength(1);
		const fresh = consentCookie(res);
		expect(fresh, 'no new consent cookie').toEqual(expect.any(String));
		expect(fresh).not.toBe(page.cookie);
		expect(fresh?.startsWith(CONSENT_COOKIE_PREFIX)).toBe(true);
		expect(allLoggedLines(spies).some((line) => line.event === 'login_failed')).toBe(true);
		expect(deviceSetCookie(res)).toBeNull();
	});

	it('a wrong password when the new consent cannot be stored answers 401 "start again", clears the old cookie and logs consent_restart_failed', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const oldName = cookieName(page.cookie ?? '');
		const { kv } = wrappedOauthKv({ failTransactionPut: true });
		// OAuthProvider caches its helpers (bound to the KV of that call) on the env as OAUTH_PROVIDER; drop them so this
		// request builds new ones over the failing KV.
		const { OAUTH_PROVIDER: _cached, ...rest } = t.env as Env & { OAUTH_PROVIDER?: unknown };
		const failing = { ...rest, OAUTH_KV: kv };

		const res = await submitConsent(failing, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(401);
		expect(res.headers.get('content-type')).toContain('text/html');
		const html = await res.text();
		expect(html).toContain('Wrong password. Start the sign-in again.');
		expect(hiddenField(html, CONSENT_HANDLE_FIELD)).toBeNull();
		const setCookies = res.headers.getSetCookie();
		const cleared = setCookies.filter((c) => c.startsWith(`${oldName}=`) && isClearingCookie(c));
		expect(cleared, `old consent cookie not cleared: ${setCookies.join(' | ')}`).toHaveLength(1);
		expect(consentCookie(res)).toBeNull();
		expect(deviceSetCookie(res)).toBeNull();
		const events = allLoggedLines(spies).map((line) => line.event);
		expect(events).toContain('login_failed');
		expect(events).toContain('consent_restart_failed');
		expect(consoleText(spies).join('\n')).not.toContain(WRONG_PASSWORD);
		expect(consoleText(spies).join('\n')).not.toContain(MCP_TEST_PASSWORD);
	});

	it('after a wrong password, the right one with the new handle and cookie answers 302 with a code; the old handle answers 400', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env, { state: 'state-new-handle' });
		const wrong = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });
		expect(wrong.status).toBe(401);
		const handle = hiddenField(await wrong.text(), CONSENT_HANDLE_FIELD);
		const cookie = consentCookie(wrong);

		const old = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });
		expect(old.status).toBe(400);
		expect(locationParams(old)?.get('code') ?? null).toBeNull();

		const right = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle, cookie });
		expect(right.status).toBe(302);
		expect(locationParams(right)?.get('code')).toEqual(expect.any(String));
		expect(locationParams(right)?.get('state')).toBe('state-new-handle');
	});
});

describe('POST /authorize: a successful sign-in trusts the browser (#41)', () => {
	it('the 302 has two Set-Cookie headers: the consent-clearing one and __Host-stash-device (Secure, HttpOnly, Path=/, SameSite=Lax, 90 days)', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);

		const res = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(302);
		const setCookies = res.headers.getSetCookie();
		expect(setCookies, setCookies.join(' | ')).toHaveLength(2);
		expect(setCookies.some((c) => c.startsWith(`${cookieName(page.cookie ?? '')}=`) && isClearingCookie(c))).toBe(true);
		const device = deviceSetCookie(res) ?? '';
		expect(device).toMatch(new RegExp(`^${DEVICE_COOKIE}=[0-9a-f]{64};`));
		expect(device).toMatch(/;\s*Secure(;|$)/);
		expect(device).toMatch(/;\s*HttpOnly(;|$)/);
		expect(device).toMatch(/;\s*Path=\/(;|$)/);
		expect(device).toMatch(/;\s*SameSite=Lax(;|$)/);
		expect(device).toMatch(/;\s*Max-Age=7776000(;|$)/);
	});

	it('stores device:<SHA-256 of id:password> in OAUTH_KV, holding neither the id nor the password', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();

		const cookie = await trustedCookie(t.env);

		const id = cookie.slice(DEVICE_COOKIE.length + 1);
		const key = await deviceKey(id, MCP_TEST_PASSWORD);
		const value = await env.OAUTH_KV.get(key);
		expect(value, `no KV key ${key}`).not.toBeNull();
		expect(value).not.toContain(id);
		expect(value).not.toContain(MCP_TEST_PASSWORD);
		for (const k of await listKvKeys(env.OAUTH_KV, 'device:')) {
			expect(k).not.toContain(id);
			expect(k).not.toContain(MCP_TEST_PASSWORD);
		}
	});

	it('a wrong password, a deny and a 400 set no device cookie', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const wrong = await submitConsent(t.env, { query: page.query, password: WRONG_PASSWORD, handle: page.handle, cookie: page.cookie });
		const bad = await submitConsent(t.env, { query: page.query, password: MCP_TEST_PASSWORD, handle: 'not-the-handle', cookie: null });
		const other = await openSignInPage(t.env);
		const deny = await submitConsent(t.env, { query: other.query, handle: other.handle, cookie: other.cookie, action: 'deny' });

		expect(wrong.status).toBe(401);
		expect(bad.status).toBe(400);
		expect(deny.status).toBe(302);
		for (const res of [wrong, bad, deny]) expect(deviceSetCookie(res)).toBeNull();
	});

	it('when the device KV write fails, the sign-in is still a 302 with a code, without the device cookie, and logs device_trust_failed', async () => {
		const spies = spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const { kv } = wrappedOauthKv({ failDevicePut: true });
		const failing = { ...t.env, OAUTH_KV: kv };

		const res = await submitConsent(failing, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(302);
		expect(locationParams(res)?.get('code')).toEqual(expect.any(String));
		expect(deviceSetCookie(res)).toBeNull();
		expect(allLoggedLines(spies).some((line) => line.event === 'device_trust_failed')).toBe(true);
	});
});

describe('POST /authorize: a trusted browser signs in while login:owner is used up (#41)', () => {
	it('with a valid __Host-stash-device cookie answers 302 with a code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const device = await trustedCookie(t.env);
		const page = await openSignInPage(t.env, { state: 'state-trusted' });
		const limiter = limiterRefusing('login:owner');
		const limited = { ...t.env, LOGIN_LIMITER: limiter.limiter };

		const res = await submitConsent(limited, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: `${page.cookie}; ${device}`,
			ip: '203.0.113.70',
		});

		expect(res.status).toBe(302);
		expect(locationParams(res)?.get('code')).toEqual(expect.any(String));
		expect(locationParams(res)?.get('state')).toBe('state-trusted');
		expect(limiter.limit).toHaveBeenCalledWith({ key: '203.0.113.70' });
	});

	it('without the device cookie answers 429 with no code', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const limited = { ...t.env, LOGIN_LIMITER: limiterRefusing('login:owner').limiter };

		const res = await submitConsent(limited, { query: page.query, password: MCP_TEST_PASSWORD, handle: page.handle, cookie: page.cookie });

		expect(res.status).toBe(429);
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});

	it('with a 64-hex device id that was never trusted answers 429', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const limited = { ...t.env, LOGIN_LIMITER: limiterRefusing('login:owner').limiter };
		const id = 'ab'.repeat(32);

		const res = await submitConsent(limited, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: `${page.cookie}; ${DEVICE_COOKIE}=${id}`,
		});

		expect(res.status).toBe(429);
	});

	it('with a device trusted under another password (the password was changed) answers 429', async () => {
		spyOnConsole();
		const { trustDevice } = await trustedDevice();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const limited = { ...t.env, LOGIN_LIMITER: limiterRefusing('login:owner').limiter };
		const setCookie = await trustDevice(env.OAUTH_KV, 'the-old-owner-password');
		const device = setCookie.split(';')[0];

		const res = await submitConsent(limited, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: `${page.cookie}; ${device}`,
		});

		expect(res.status).toBe(429);
	});

	it('with a malformed device cookie answers 429 and reads no device key from KV', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const page = await openSignInPage(t.env);
		const { kv, get } = wrappedOauthKv();
		const limited = { ...t.env, LOGIN_LIMITER: limiterRefusing('login:owner').limiter, OAUTH_KV: kv };

		const res = await submitConsent(limited, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: `${page.cookie}; ${DEVICE_COOKIE}=not-hex-${'z'.repeat(60)}`,
		});

		expect(res.status).toBe(429);
		expect(keysRead(get).filter((key) => key.startsWith('device:'))).toEqual([]);
	});

	it('a trusted device is still refused (429) when LOGIN_LIMITER refuses its IP', async () => {
		spyOnConsole();
		const t = makeMcpTestEnv();
		const device = await trustedCookie(t.env);
		const page = await openSignInPage(t.env);
		const limited = { ...t.env, LOGIN_LIMITER: limiterRefusing('203.0.113.71').limiter };

		const res = await submitConsent(limited, {
			query: page.query,
			password: MCP_TEST_PASSWORD,
			handle: page.handle,
			cookie: `${page.cookie}; ${device}`,
			ip: '203.0.113.71',
		});

		expect(res.status).toBe(429);
		expect(locationParams(res)?.get('code') ?? null).toBeNull();
	});
});

describe('trustDevice and isTrustedDevice (#41)', () => {
	/** A request that sends `cookie` as its Cookie header (none when null). */
	function withCookie(cookie: string | null): Request {
		return new Request('https://stash-edge.stash-test.workers.dev/authorize', cookie ? { headers: { cookie } } : {});
	}

	it('trustDevice writes device:<SHA-256 hex of "<id>:<password>"> = 1 with a 90-day TTL and returns the Set-Cookie value', async () => {
		const { trustDevice } = await trustedDevice();
		const kv = fakeKv();

		const setCookie = await trustDevice(kv.kv, 'pw-one');

		expect(setCookie).toMatch(new RegExp(`^${DEVICE_COOKIE}=[0-9a-f]{64}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=7776000$`));
		const id = setCookie.split(';')[0].slice(DEVICE_COOKIE.length + 1);
		expect(kv.put).toHaveBeenCalledTimes(1);
		expect(kv.put).toHaveBeenCalledWith(await deviceKey(id, 'pw-one'), '1', expect.objectContaining({ expirationTtl: 7776000 }));
	});

	it('makes a new random id each time', async () => {
		const { trustDevice } = await trustedDevice();
		const kv = fakeKv();

		const a = await trustDevice(kv.kv, 'pw');
		const b = await trustDevice(kv.kv, 'pw');

		expect(a.split(';')[0]).not.toBe(b.split(';')[0]);
	});

	it('round trip: the cookie trustDevice made is trusted with the same password', async () => {
		const { trustDevice, isTrustedDevice } = await trustedDevice();
		const kv = fakeKv();
		const cookie = (await trustDevice(kv.kv, 'pw-round')).split(';')[0];

		expect(await isTrustedDevice(withCookie(`other=1; ${cookie}; more=2`), kv.kv, 'pw-round')).toBe(true);
	});

	it('is false with another password', async () => {
		const { trustDevice, isTrustedDevice } = await trustedDevice();
		const kv = fakeKv();
		const cookie = (await trustDevice(kv.kv, 'pw-before')).split(';')[0];

		expect(await isTrustedDevice(withCookie(cookie), kv.kv, 'pw-after')).toBe(false);
	});

	it('is false without a cookie, and makes no KV call', async () => {
		const { isTrustedDevice } = await trustedDevice();
		const kv = fakeKv();

		expect(await isTrustedDevice(withCookie(null), kv.kv, 'pw')).toBe(false);
		expect(await isTrustedDevice(withCookie('other=1'), kv.kv, 'pw')).toBe(false);
		expect(kv.get).not.toHaveBeenCalled();
	});

	it.each(['abc', 'AB'.repeat(32), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(62)}zz`, ''])(
		'is false for the malformed value "%s" without a KV call',
		async (value) => {
			const { isTrustedDevice } = await trustedDevice();
			const kv = fakeKv();

			expect(await isTrustedDevice(withCookie(`${DEVICE_COOKIE}=${value}`), kv.kv, 'pw')).toBe(false);
			expect(kv.get).not.toHaveBeenCalled();
		},
	);

	it('is false when KV get throws, logs device_check_failed without the id, and never throws', async () => {
		const spies = spyOnConsole();
		const { isTrustedDevice } = await trustedDevice();
		const kv = fakeKv();
		kv.get.mockRejectedValue(new Error('KV unavailable in test'));
		const id = 'cd'.repeat(32);

		const trusted = await isTrustedDevice(withCookie(`${DEVICE_COOKIE}=${id}`), kv.kv, 'pw-secret-41');

		expect(trusted).toBe(false);
		expect(allLoggedLines(spies).some((line) => line.event === 'device_check_failed')).toBe(true);
		const logs = consoleText(spies).join('\n');
		expect(logs).not.toContain(id);
		expect(logs).not.toContain('pw-secret-41');
	});
});

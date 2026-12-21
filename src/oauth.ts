import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { authorizeHandler, OFFLINE_SCOPE, STASH_SCOPE } from './authorize';
import { json, notFound } from './http';
import { log } from './log';
import { mcpApiHandler } from './mcp';

/** The MCP endpoint; also the OAuth resource's path. */
export const MCP_PATH = '/mcp';

/**
 * One provider per origin (production, staging, each preview), because the OAuth resource is the exact public `/mcp`
 * URL. The map holds only the provider's configuration, no request or user data, and a Worker serves few hosts.
 */
const providers = new Map<string, OAuthProvider<Env>>();

/**
 * The Workers OAuth Provider for `origin`: `/mcp` needs a bearer token with the `stash` scope (`mcpApiHandler`);
 * `/authorize` is the owner's sign-in page; the provider serves `/oauth/token`, `/oauth/register` (DCR) and the
 * `/.well-known/` metadata. Tokens live in `OAUTH_KV`; the default lifetimes stay (access 1 hour, refresh 30 days).
 */
export function oauthProvider(origin: string): OAuthProvider<Env> {
	const cached = providers.get(origin);
	if (cached) return cached;
	const provider = new OAuthProvider<Env>({
		apiRoute: MCP_PATH,
		apiHandler: mcpApiHandler,
		// Cast: the handler reads `env.OAUTH_PROVIDER` and the optional secret, which the provider adds to `Env`.
		defaultHandler: authorizeHandler as unknown as ExportedHandler<Env>,
		authorizeEndpoint: '/authorize',
		tokenEndpoint: '/oauth/token',
		clientRegistrationEndpoint: '/oauth/register',
		scopesSupported: [STASH_SCOPE, OFFLINE_SCOPE],
		requiredScopes: [STASH_SCOPE],
		resourceMetadata: { resource: origin + MCP_PATH, authorization_servers: [origin], resource_name: 'Stash' },
	});
	providers.set(origin, provider);
	return provider;
}

/**
 * True for the hosts that get an OAuth provider: loopback for local dev (`[::1]` with brackets, as `URL.hostname`
 * gives it) and `*.workers.dev` (production, staging and each `pr-<n>-…` preview; on `workers.dev` only the Worker's
 * own host names reach it). Milestone 12 adds its custom domain here.
 */
export function isKnownHost(hostname: string): boolean {
	return (
		hostname === 'localhost' ||
		hostname === '127.0.0.1' ||
		hostname === '[::1]' ||
		/^[a-z0-9-]+(\.[a-z0-9-]+)*\.workers\.dev$/.test(hostname)
	);
}

/** True for the requests `OAUTH_LIMITER` counts: each writes to `OAUTH_KV` (a consent or a client). */
function isLimitedOAuthRequest(method: string, pathname: string): boolean {
	return (method === 'GET' && pathname === '/authorize') || (method === 'POST' && pathname === '/oauth/register');
}

/**
 * Serves an OAuth path: an unknown host is a 404 before any provider is made; `GET /authorize` and
 * `POST /oauth/register` are limited to 10 a minute per IP (`OAUTH_LIMITER`, else 429 with `retry-after: 60`);
 * the rest goes to the provider for the request's origin.
 */
export async function handleOAuth(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	if (!isKnownHost(url.hostname)) return notFound();
	if (isLimitedOAuthRequest(request.method, url.pathname)) {
		const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
		const { success } = await env.OAUTH_LIMITER.limit({ key: `oauth:${ip}` });
		if (!success) {
			log('warn', 'oauth_rate_limited', { path: url.pathname });
			return json({ error: 'too_many_requests' }, 429, { 'retry-after': '60' });
		}
	}
	return oauthProvider(url.origin).fetch(request, env, ctx);
}

/** True for the paths the OAuth provider answers: `/mcp`, `/authorize`, `/oauth/*` and `/.well-known/oauth-*`. */
export function isOAuthPath(pathname: string): boolean {
	return (
		pathname === MCP_PATH ||
		pathname.startsWith(`${MCP_PATH}/`) ||
		pathname === '/authorize' ||
		pathname.startsWith('/oauth/') ||
		pathname.startsWith('/.well-known/oauth-')
	);
}

import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { authorizeHandler, OFFLINE_SCOPE, STASH_SCOPE } from './authorize';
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

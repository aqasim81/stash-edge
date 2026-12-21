# Plan: [14b] Stash as a remote MCP server (#9)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/9-mcp-server
Spec: PRD.md section 6.6b (remote MCP server), 8 (architecture: `MCP client ──► /mcp (Agents SDK)`), 10 (`/mcp`), 11
(security, privacy); depends on #8 (closed).

## Goal

`/mcp` is a remote MCP server (Agents SDK, Streamable HTTP) with three tools: `search_links(query)`, `get_link(id)` and
`save_link(url)`. Claude (Claude Code, Claude.ai custom connectors) or any MCP client can search, read and save links.
The endpoint is protected by the MCP server's own OAuth 2.1 (Cloudflare's Workers OAuth Provider in the same Worker):
a client gets a token only after the owner signs in on `/authorize` with the owner password. The README shows how to
connect.

## Docs brief

From the docs-researcher (December 2026), the installed `agents` 0.37.1 package and `npm view` (2026-12-21).

**MCP server (Agents SDK)**

- `McpAgent` (a Durable Object per session) is deprecated and gets no new features; the stateless
  `createMcpHandler(factory, options?)` from `agents/mcp/server` is the current way. No Durable Object class and no
  migration. It takes a factory that builds a fresh `McpServer` per request (no in-memory state between requests).
  [changelog agents 0.20 / MCP SDK v2](https://developers.cloudflare.com/changelog/post/2026-07-27-agents-sdk-v0.20.0-mcp-sdk-v2/),
  [handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
- The server class is `McpServer` from `@modelcontextprotocol/server`. `agents@0.37.1` names it an optional peer at
  exactly `2.4.0`; it is not installed yet (only `@modelcontextprotocol/client` and `core`). `@modelcontextprotocol/sdk`
  (v1) is only for the legacy path and is not installed. `@modelcontextprotocol/server@2.4.0` depends on `zod ^4.2`
  (installed) and `@modelcontextprotocol/core 2.4.0` (installed).
- Transport: Streamable HTTP only; SSE is deprecated and not served. One route serves MCP 2026-07-28 clients and older
  2025 clients (`legacy: "stateless"` default). No session id.
  [transport](https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/)
- Options: `route` (default `/mcp`), `corsOptions`, `allowedHostnames`, `allowedOriginHostnames`, `authContext`,
  `legacy`, `responseMode` (`auto | json | sse`), `onerror`. Old options (`enableJsonResponse`, `sessionIdGenerator`)
  throw a `TypeError` (installed `agents/dist/handler-stateless-*.js`). The handler is callable as
  `handler(request, env, ctx)` and has `.fetch(request, { authInfo, parsedBody })`. Do not default-export it.
- Tools: `server.registerTool(name, { description, inputSchema }, async (args) => ({ content: [{ type: 'text', text }] }))`.
  Whether `inputSchema` is a plain object of zod fields or `z.object(...)` differs between the docs; the build checks
  the installed 2.4.0 types. `isError: true` for a tool-level error is from the MCP spec.
  [tools](https://developers.cloudflare.com/agents/model-context-protocol/protocol/tools/)
- Worker size: the 3 MB gzip limit on Workers Free was removed on 2026-09-04; the limit is 64 MiB uncompressed on
  every plan. `agents/mcp/server` keeps `McpAgent` and v1 code out of the bundle.
  [changelog](https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/),
  [limits](https://developers.cloudflare.com/workers/platform/limits/#worker-size)

**Auth**

- `@cloudflare/workers-oauth-provider` 1.5.0 (npm, no dependencies). The recommended shape splits an authorization
  server Worker and a resource server Worker joined by a Service Binding; `OAuthProvider` "remains fully supported for
  one Worker that is both the authorization server and its only resource": requests under `apiRoute` reach `apiHandler`
  with `ctx.props` and `ctx.auth`; everything else goes to `defaultHandler`, which owns `/authorize` and reaches the
  helpers as `env.OAUTH_PROVIDER` (`parseAuthRequest`, `lookupClient`, `completeAuthorization`).
  [README](https://github.com/cloudflare/workers-oauth-provider),
  [consent page](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/consent-page.md),
  [authorization server reference](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md)
- It needs a KV namespace bound as `OAUTH_KV`. Tokens, codes and secrets are stored only as hashes; `props` are
  encrypted with a key only the token holder can unwrap. Client ID Metadata Documents (CIMD) also need the
  `global_fetch_strictly_public` compatibility flag; dynamic client registration (DCR) needs
  `clientRegistrationEndpoint`. PKCE is supported.
  [storage schema](https://github.com/cloudflare/workers-oauth-provider/blob/main/storage-schema.md)
- The resource side publishes RFC 9728 metadata (`/.well-known/oauth-protected-resource/mcp`), answers an
  unauthenticated request with a `401` whose `WWW-Authenticate` points at it, and accepts only tokens issued for its
  own resource; the authorization server publishes `/.well-known/oauth-authorization-server`. The library advertises
  `requiredScopes` but does not enforce them; the handler checks `ctx.auth.scope`. `resource` must be the exact public
  `/mcp` URL, so it differs between production, staging and each preview.
  [MCP discovery](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/mcp-discovery.md)
- The API handler gets `ctx.props` (what `completeAuthorization` stored) and `ctx.auth` (token, audience, scope,
  userId, clientId); inside the MCP server factory `getMcpAuthContext()` returns `{ props }`; the installed
  `createMcpHandler` reads both. [resource servers](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/resource-servers.md)
- `env.OAUTH_PROVIDER` helpers: `parseAuthRequest`, `lookupClient`, `completeAuthorization({ request, userId, metadata,
scope, props })` → `{ redirectTo }`, `revokeGrant`, `purgeExpiredData`. Because any client can register itself, the
  consent page should use the anti-forgery consent helpers `beginConsent`, `approveConsent`, `denyConsent`.
  [consent page](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/consent-page.md),
  [securing an MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/securing-mcp-server/)
- Lifetimes: access token 3600 s by default, refresh token 30 days, registered clients 90 days. Claude.ai gets refresh
  tokens only if `offline_access` is in `scopes_supported`. PKCE: S256 only. DCR is deprecated by MCP 2026-07-28 in
  favour of CIMD but still supported by the library and by Claude.ai. KV on Workers Free: 1,000 writes a day.
  [advanced configuration](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/advanced-configuration.md)
- Offline testing of the provider is not documented (only an end-to-end workerd test of the split example); local KV
  under Miniflare is expected to work. Tests use DCR (CIMD would fetch a URL from outside).
- Other options considered: Access for SaaS as the upstream identity provider (needs a Zero Trust org, an identity
  provider or one-time PIN, a SaaS app and six secrets; milestone 12 is not done)
  [secure MCP servers](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/);
  Access service tokens (documented only for MCP portals); a plain bearer token (not OAuth or Access, so not what the
  issue asks).
- Clients: Claude.ai custom connectors support OAuth (CIMD, DCR or a pre-registered client; callback
  `https://claude.ai/api/mcp/auth_callback`), an API key as `Authorization: Bearer`, or no sign-in
  ([Claude help](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp));
  Claude Code: `claude mcp add --transport http <name> <url>` and `/mcp` to sign in
  ([Claude Code MCP](https://code.claude.com/docs/en/mcp)); MCP Inspector: `npx @modelcontextprotocol/inspector`
  ([test a remote MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/test-remote-mcp-server/)).

**Testing**

- The stateless handler needs no session id; a POST to `/mcp` with `Accept: application/json, text/event-stream` and a
  JSON-RPC body (`initialize`, `tools/list`, `tools/call`) is enough. `responseMode: 'json'` gives plain JSON replies
  (how `auto` chooses is not documented), so tests read them without an SSE parser. Hostnames are checked only for
  `localhost` and `*.workers.dev` unless `allowedHostnames` is set; `Origin` only when present.

## Design

### Remote resources

| Resource                    | Kind   | Where                                    | How                                                                                                                                       |
| --------------------------- | ------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| KV namespace `stash-oauth`  | KV     | top level and `env.production`           | build, slice 1, Cloudflare MCP: GET `/accounts/${accountId}/storage/kv/namespaces` first; POST `{ title: 'stash-oauth' }` only if missing |
| `stash-oauth-staging`       | KV     | `env.staging` and `env.staging.previews` | same                                                                                                                                      |
| Secret `MCP_OWNER_PASSWORD` | secret | production, staging, staging previews    | (manual) slice 7: Ahmad, `npx wrangler secret put` (the runner cannot set secrets)                                                        |

Until the secret is set, `/authorize` answers 503 `login_not_configured`: no token can be issued (fails closed), and
the rest of the app is unchanged. Nothing else is remote; CI deploys the code.

### Dependencies

`npm install --ignore-scripts @modelcontextprotocol/server@2.4.0 @cloudflare/workers-oauth-provider@^1.5.0` (runtime
dependencies; the server version exactly as `agents` 0.37.1 pins its peer).

### Bindings in `wrangler.jsonc`

- `kv_namespaces`: add `{ "binding": "OAUTH_KV", "id": <stash-oauth id> }` at the top level and in production;
  `<stash-oauth-staging id>` in staging and staging previews (bindings are not inherited; previews never touch
  production data, the `PROD_VALUES` check covers the production id).
- `ratelimits`: `LOGIN_LIMITER` (`simple: { limit: 5, period: 60 }`), namespace `1009` at the top level and production,
  `1010` in staging and previews. Config only.
- `assets.run_worker_first`: add `/mcp`, `/authorize`, `/oauth/*` and `/.well-known/*`, so Static Assets never answer
  them.
- No new compatibility flag (DCR, not CIMD; see Decisions). `nodejs_compat` is already on.
- Secret `MCP_OWNER_PASSWORD` (not in `wrangler.jsonc`, no `secrets.required`: that would fail the CI deploy until
  Ahmad sets it, and would stop `wrangler types` picking up `TURNSTILE_SECRET` from the local secrets file). Its type
  is a hand-written `type AuthEnv = Env & { MCP_OWNER_PASSWORD?: string }` in `src/authorize.ts` (optional, the
  docs' pattern for a secret that may be missing); `authorizeHandler` reads it through that type. In tests it is a
  test value in `miniflare.bindings` in `vitest.config.mts` (like `TURNSTILE_SECRET`); the 503 case passes an env
  without it.
- Then `npx wrangler types` (rule 5).

### Request flow

```
MCP client ──POST /mcp (no token)──► 401 + WWW-Authenticate: resource_metadata=/.well-known/oauth-protected-resource/mcp
           ──GET /.well-known/oauth-authorization-server──► endpoints
           ──POST /oauth/register (DCR)──► client_id
           ──browser: GET /authorize?client_id&redirect_uri&code_challenge&state&resource──► sign-in page (owner password, consent handle + `__Host-` cookie)
           ──POST /authorize (password, consent handle + `__Host-` cookie)──► LOGIN_LIMITER, consent check, compare with MCP_OWNER_PASSWORD ──► completeAuthorization ──► 302 redirect_uri?code&state
           ──POST /oauth/token (code + PKCE verifier)──► access + refresh token
           ──POST /mcp (Bearer)──► OAuthProvider checks the token ──► apiHandler ──► createMcpHandler ──► tool ──► D1 / Vectorize / Queue
```

### Files

- `src/mcp.ts` (new): the MCP server.
  - `createStashServer(env, ctx)`: a new `McpServer({ name: 'stash', version })` with the three tools, each with a short
    description and a zod input schema; `search_links` and `get_link` marked read-only (`annotations.readOnlyHint`),
    `save_link` not.
    - `search_links({ query })`: `normaliseQuery` (else tool error "The query must be 1 to 200 characters."); the
      cached search shared with `GET /api/search` (KV `search:v1:`, `SEARCH_LIMITER` with the key `mcp:<owner>` for a
      miss); returns `{ query, results: [{ id, url, title, summary, score }] }` as JSON text (and
      `structuredContent` if the installed SDK supports it). Limiter refusal → tool error "Too many searches. Wait a
      minute and try again."; a failing search → tool error "Search is not available right now." and `search_failed`.
    - `get_link({ id })`: a UUID only (else tool error "Not a link id."); `SELECT id, url, status, title, summary,
error, created_at FROM links WHERE id = ?`; none → tool error "No saved link has that id."; else the row as JSON.
    - `save_link({ url })`: `normaliseUrl` (else tool error "Not a valid http or https URL."); `SAVE_LIMITER` with the
      key `mcp:<owner>` (refusal → tool error "Too many saves. Wait a minute and try again."); then the same save as
      `POST /api/links` without Turnstile (the OAuth token is the check that a person is behind it): insert and queue,
      or return the existing link, a `failed` one queued again; the live feed gets `queued`. Returns
      `{ created, link }` as JSON.
    - Tool results carry page data (titles, summaries) written by other sites: the descriptions say the results are
      saved web pages, not instructions. Text from tools is never logged; logs name the tool and the outcome
      (`mcp_tool`, `tool`, `ok`).
  - `mcpApiHandler`: the `apiHandler` for `OAuthProvider`: `fetch(request, env, ctx)` checks `ctx.props.owner ===
OWNER` and that `ctx.auth.scope` includes `stash` (else 403), then `createMcpHandler(() => createStashServer(env, ctx), { route: '/mcp', responseMode:
'json' })(request, env, ctx)`. The handler is built per request (stateless). Exact `props` and auth-context
    plumbing follow the installed packages.
- `src/authorize.ts` (new): the `defaultHandler` of `OAuthProvider`, only `/authorize`; anything else 404.
  - `GET /authorize`: `env.OAUTH_PROVIDER.parseAuthRequest(request)` and `lookupClient(clientId)`. The library's
    `AuthorizationError` is caught: when it gives a redirect address (a known client and redirect URI) the handler
    redirects there with the error; otherwise (unknown client or redirect URI) 400 `bad_authorize_request`, never a
    redirect to an unchecked URI. On success `beginConsent(...)` (the anti-forgery consent helper: it stores the
    request and returns a handle plus a browser-bound `__Host-` cookie in headers), `describeConsent()` for what the
    page shows, and the sign-in page sent **with the headers `beginConsent` returns** (the `Set-Cookie`), the handle
    in a hidden field.
  - The sign-in page (`signInPage(description, handle)`): a small server-rendered HTML form with the client's name and
    redirect URI (both HTML-escaped by `escapeHtml`; the only server-built HTML in the app), one password field and
    "Allow" / "Deny"; the form posts to `/authorize` with the original query string kept, so after a wrong password
    the handler can run `parseAuthRequest` and `describeConsent` again to show the form. Headers (merged with those from `beginConsent`):
    `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'` (no
    `form-action`: Chrome applies it to the redirect after the POST, which would block the 302 to
    `https://claude.ai/api/mcp/auth_callback` or Claude Code's local callback), `x-frame-options: DENY`,
    `cache-control: no-store`, `referrer-policy: no-referrer`. If `beginConsent` returns its own CSP, the build keeps
    the stricter of the two that still allows the redirect and records it.
  - `POST /authorize` order: no `MCP_OWNER_PASSWORD` → 503 `login_not_configured`; `LOGIN_LIMITER` per IP refuses →
    429 page "Too many tries. Wait a minute."; "Deny" → `denyConsent(request, handle)` and the 302 it gives
    (`error=access_denied` and `state`); a wrong password → 401 with the form again and "Wrong password."
    (`login_failed` logged, never the password) **before** `approveConsent`, so a wrong password does not use up the
    stored request (the same handle and cookie stay valid; if the library cannot reuse them, a new `beginConsent`);
    the right password → `approveConsent(request, handle)` (checks the handle against the cookie; a missing or wrong
    cookie or handle → 400 `bad_consent`, no code), then `completeAuthorization({ request: authRequest, userId:
OWNER, metadata: { label: client name }, scope: grantedScopes(authRequest.scope), props: { owner: OWNER } })` and
    302 to its `redirectTo` (`login_ok`). Exact helper signatures come from the installed package.
  - `grantedScopes(requested)`: always `stash`, plus `offline_access` when the client asked for it; any other scope is
    dropped. A client that sends no `scope` still gets a token that works on `/mcp`.
  - `passwordMatches(given, expected)`: SHA-256 of both, then `crypto.subtle.timingSafeEqual` (equal length), so the
    time does not depend on how much matches.
- `src/oauth.ts` (new): `oauthProvider(origin)` returns an `OAuthProvider` with `apiRoute: '/mcp'`, `apiHandler:
mcpApiHandler`, `defaultHandler: authorizeHandler`, `authorizeEndpoint: '/authorize'`, `tokenEndpoint:
'/oauth/token'`, `clientRegistrationEndpoint: '/oauth/register'`, `scopesSupported: ['stash', 'offline_access']`,
  `requiredScopes: ['stash']`, the default lifetimes (access 1 hour, refresh 30 days), and `resourceMetadata: {
resource: origin + '/mcp', authorization_servers: [origin] }`. The origin is the request's, so production, staging
  and each preview have their own exact resource URL (cached per origin in a module-level `Map`, one entry per host;
  it holds only the provider's config, no request or user data, so it is not shared state; a Worker serves one or
  two hosts).
  `isOAuthPath(pathname)`: `/mcp`, `/authorize`, `/oauth/*`, `/.well-known/oauth-*`.
- `src/index.ts`: the existing `fetch` sends `isOAuthPath` requests to `oauthProvider(origin).fetch(request, env, ctx)`;
  every other route stays as it is (not wrapped). The `queue` handler is unchanged.
  - `addLink` is split: the Turnstile and IP limiter part stays in `addLink`; insert, queue or re-queue and read the
    row move to `saveLink(env, ctx, url)` → `{ link, created }`, used by `POST /api/links` and `save_link`. Behaviour of
    `POST /api/links` unchanged (its tests stay green).
- `src/search.ts`: the cache-then-limit-then-search part of `handleSearch` moves to `cachedSearch(env, ctx, query,
limiterKey)` → `{ answer, cache: 'hit' | 'miss' } | 'limited'` (throws when the search fails), used by
  `GET /api/search` (key: IP) and `search_links` (key `mcp:owner`); `searchLinks`' `kind` gains `'mcp'` for the
  gateway logs. `GET /api/search` behaviour unchanged.
- `README.md`: a section `## Connect an MCP client`: what the tools do, the URL
  `https://stash-edge.aqasim81.workers.dev/mcp`, sign-in with the owner password, and short examples for Claude Code
  (`claude mcp add --transport http stash https://stash-edge.aqasim81.workers.dev/mcp`, then `/mcp` → Authenticate),
  Claude.ai (Settings → Connectors → Add custom connector, the URL, OAuth sign-in) and the MCP Inspector; an example
  prompt ("Search my stash for storage prices", "Save https://… to my stash"). The local section names
  `MCP_OWNER_PASSWORD` in `.dev.vars`.
- `PROGRESS.md`: decisions log, a section "14b. Remote MCP server", milestone status, a demo step, Commands for Ahmad.

### Decisions and the alternative considered (these go to the decisions log)

- **Stateless `createMcpHandler` (`agents/mcp/server`), no Durable Object:** `McpAgent` is deprecated; the tools need no
  session state (D1, Vectorize and the queue hold everything). PRD 8 lists `STASH_AGENT` next to "remote MCP server"
  under Agents SDK; the server is still the Agents SDK, only without a Durable Object. Alternative: `McpAgent` (a new
  class, a migration, deprecated).
- **The MCP server's own OAuth (Workers OAuth Provider, one Worker), owner password on `/authorize`:** the issue allows
  "Access in front, or the MCP server's own OAuth"; Access (milestone 12) is not set up, and Access for SaaS needs a
  Zero Trust org and six secrets. Claude.ai and Claude Code both sign in with OAuth. Alternatives: Access for SaaS as
  the upstream identity provider (milestone 12 can switch the sign-in step to it); a bearer token (not what the issue
  asks).
- **`OAuthProvider` (one Worker) instead of the split authorization and resource Workers:** one Worker, one deploy, no
  Service Binding; the library still supports it fully. Alternative: the recommended split (two Workers to deploy and
  preview).
- **Only the OAuth and MCP paths go through `OAuthProvider`; the app routes stay outside it:** existing routes and
  tests are not touched. Alternative: `OAuthProvider` as the whole `fetch` with the app as `defaultHandler`.
- **DCR, not CIMD:** CIMD needs the `global_fetch_strictly_public` flag for the whole Worker (it changes every
  outbound `fetch`, also the page fetch and siteverify); DCR works with Claude.ai and Claude Code. Alternative: CIMD
  too, with the flag.
- **`save_link` skips Turnstile; it has the OAuth token and `SAVE_LIMITER` keyed `mcp:owner`:** an MCP client cannot
  solve a Turnstile challenge. Alternative: none.
- **Tools reuse the app code** (`saveLink`, `cachedSearch`, `normaliseUrl`, `normaliseQuery`): MCP and the page answer
  the same. Alternative: separate SQL in the tools.
- **`LOGIN_LIMITER` 5 tries a minute per IP** on `POST /authorize`: slows password guessing. Alternative: no limiter.
  (Review: plus a shared `login:owner` key; see Auto-decision 16.)

## Tests (written first)

All offline. Workers AI, Vectorize, the queue producer and the limiters are fakes passed in the env as in the existing
tests; D1 and `OAUTH_KV` are the pool's local ones; `MCP_OWNER_PASSWORD` is a test value in `miniflare.bindings`. The
fetch spy still fails any outside call. A helper `mcpToken()` in `test/helpers.ts` runs the real flow through the
worker: `POST /oauth/register`, `GET /authorize` with a PKCE challenge (reads the hidden handle and the `Set-Cookie`
from `beginConsent`), `POST /authorize` with the password, the handle and that cookie sent back as `Cookie`, then
`POST /oauth/token`. Because the tests are written before the code, the test-writer reads the installed
`@cloudflare/workers-oauth-provider` consent helpers (cookie name, form field) first; the helper is the one place that
knows them.

| Acceptance criterion                                                       | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp` exposes `search_links`, `get_link`, `save_link` with the Agents SDK | `test/mcp.test.ts`: with a token, `initialize` answers with server name `stash`; `tools/list` lists exactly the three tools, each with a description and an input schema naming `query`, `id` and `url`; `search_links` and `get_link` are read-only. `src/mcp.ts` (`?raw`) imports `createMcpHandler` from `agents/mcp/server` and not `McpAgent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Protected (the MCP server's own OAuth)                                     | `test/mcp-auth.test.ts`: `POST /mcp` without a token, with a bad token, or with a token from another resource → 401 with `WWW-Authenticate` naming the resource metadata; `GET /.well-known/oauth-protected-resource/mcp` names the request's origin + `/mcp` and that origin as the authorization server (checked for two different hosts); `GET /.well-known/oauth-authorization-server` names `/authorize`, `/oauth/token`, `/oauth/register`, `S256` and the scopes `stash` and `offline_access`; a token with a scope other than `stash` → 403 on `/mcp`. `GET /authorize` with a registered client → 200 HTML form with the consent handle field and a `Set-Cookie` (`__Host-` cookie from `beginConsent`), the client name HTML-escaped (a client named `<script>x</script>` shows as text), `x-frame-options: DENY`, a CSP with `frame-ancestors 'none'` and without `form-action`, `cache-control: no-store`; an unknown client or an unregistered redirect URI → 400 and no redirect. `POST /authorize`: the right password without the consent cookie → 400 `bad_consent`, no `code`; with a wrong handle → 400, no `code`; a wrong password then the right one with the same handle and cookie → 302 with `code` (a wrong password does not use up the request); a wrong password → 401, the form, `login_failed` logged, the password not in the logs, no `code`; `LOGIN_LIMITER` refusal → 429; without `MCP_OWNER_PASSWORD` → 503 `login_not_configured`; "Deny" → 302 with `error=access_denied` and the `state`; the right password → 302 to the redirect URI with `code` and the same `state`; the code with the right PKCE verifier gives a token that works on `/mcp`; with a wrong verifier → error; the whole flow with no `scope` parameter gives a token that works on `/mcp`; with `scope=offline_access` the token reply has a refresh token. `grantedScopes`: `''` → `stash`; `offline_access other` → `stash offline_access`. `passwordMatches`: true for equal, false for different and different lengths. The other routes (`GET /api/links`) need no token |
| Tests for each tool                                                        | `test/mcp.test.ts`: `search_links`: `done` rows best first with `score`, a `failed` match dropped; the second call comes from KV (no second embed); a bad query → `isError` and no embed; limiter refusal → `isError` "Too many searches"; a throwing embed → `isError` "Search is not available right now." and `search_failed`; the embedding tagged `kind: 'mcp'`. `get_link`: a saved row with its fields; an unknown UUID and a non-UUID → `isError`, no SQL with the raw input in it (bound parameter). `save_link`: a new URL → `created: true`, row `queued`, one queue message, no siteverify call (fetch spy), the live notify for `queued`; the same URL again → `created: false`, no second message; a `failed` link → queued again under a new id; a bad URL (`ftp://`, `not a url`) → `isError`; limiter refusal → `isError`, nothing saved. No tool text is logged (`consoleText` has no query or URL). `test/links.test.ts` and `test/search.test.ts` stay green (behaviour unchanged after the split)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| README: how to connect Claude or another MCP client, with a short example  | `test/delivery-readme.test.ts`: a `## Connect an MCP client` section that names `/mcp`, `claude mcp add --transport http`, the three tools and an example prompt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Config                                                                     | `test/delivery-config.test.ts`: `OAUTH_KV` at the top level and production with the same id, in staging and previews with the staging id; the production `OAUTH_KV` id and `'1009'` are added to `PROD_VALUES`, so previews cannot hold them; `LOGIN_LIMITER` 1009 top level and production, 1010 staging and previews, 5 per 60 s; `run_worker_first` includes `/mcp`, `/authorize`, `/oauth/*`, `/.well-known/*`. `test/delivery-progress.test.ts`: the demo script has an MCP step (`/mcp`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Slices

- [x] 1. Remote KV namespaces through the Cloudflare MCP server: GET the account's namespaces; create `stash-oauth` and
      `stash-oauth-staging` only if missing; record the ids here and in PROGRESS.md (Commands for Ahmad, done).
      Done 2026-12-21: neither existed; created `stash-oauth` = `4ea263aac34347f9a89449e2a9e23535` and
      `stash-oauth-staging` = `dc2d952266fa474ea9579c771615ddf0`.
- [x] 2. Dependencies and config: `npm install --ignore-scripts @modelcontextprotocol/server@2.4.0
@cloudflare/workers-oauth-provider@^1.5.0`; `wrangler.jsonc` (`OAUTH_KV`, `LOGIN_LIMITER`, `run_worker_first`,
      previews); `MCP_OWNER_PASSWORD` in `vitest.config.mts` and the types; `npx wrangler types`;
      `test/delivery-config.test.ts` and `test/config.test.ts` green, the rest of the suite still green.
- [x] 3. `saveLink` out of `addLink`, `cachedSearch` out of `handleSearch`, `kind: 'mcp'`; `test/links.test.ts`,
      `test/search.test.ts` green.
- [x] 4. `src/authorize.ts`, `src/oauth.ts` and the routing in `src/index.ts` (with a stub `apiHandler`); read the
      installed `@cloudflare/workers-oauth-provider` types for the consent helpers first;
      `test/mcp-auth.test.ts` green except the cases that call tools.
- [x] 5. `src/mcp.ts`: the three tools and `mcpApiHandler`; `test/mcp.test.ts` and the rest of `test/mcp-auth.test.ts`
      green. Read the installed `@modelcontextprotocol/server` types for `registerTool` and the result shape first.
- [x] 6. README section, PROGRESS.md (decisions log, section "14b", milestone status, demo step);
      `test/delivery-readme.test.ts`, `test/delivery-progress.test.ts` green. `npm run check` and `npm test -- --run`
      green.
- [ ] 7. (manual) Secrets: `npx wrangler secret put MCP_OWNER_PASSWORD --env production`, the same with
      `--env staging`, and `npx wrangler preview base-config secret put MCP_OWNER_PASSWORD --env staging` (a long
      random password, for example from `openssl rand -base64 24`; keep it in a password manager). Locally:
      `MCP_OWNER_PASSWORD=...` in `.dev.vars`.
- [ ] 8. (manual) After the CI deploy: `claude mcp add --transport http stash https://stash-edge.aqasim81.workers.dev/mcp`,
      in Claude Code `/mcp` → stash → Authenticate, sign in with the password; ask "search my stash for …" (Claude
      calls `search_links`), "get that link" (`get_link`), "save https://developers.cloudflare.com/agents/ to my stash"
      (`save_link`; the page's list shows it go `queued` → `done`). Then Claude.ai → Settings → Connectors → Add custom
      connector with the same URL. A wrong password shows "Wrong password."; `curl -s -X POST
https://stash-edge.aqasim81.workers.dev/mcp` answers 401.

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                   | Done |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 14b (#9)  | KV namespaces `stash-oauth` and `stash-oauth-staging` (OAuth clients, grants and token hashes): checked or created by the 14b build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here). If the build notes one could not be created: dashboard → Storage & databases → KV → Create namespace with that name, then put the id in `wrangler.jsonc` (`OAUTH_KV`)    |      |
| 14b (#9)  | After the CI deploy: `npx wrangler secret put MCP_OWNER_PASSWORD --env production` and `npx wrangler secret put MCP_OWNER_PASSWORD --env staging`, and for previews `npx wrangler preview base-config secret put MCP_OWNER_PASSWORD --env staging` (a long random password, e.g. `openssl rand -base64 24`). Until then `/authorize` answers 503 and no MCP client can sign in                            |      |
| 14b (#9)  | Locally: add `MCP_OWNER_PASSWORD=<any test password>` to `.dev.vars`                                                                                                                                                                                                                                                                                                                                      |      |
| 14b (#9)  | After the secret is set: `claude mcp add --transport http stash https://stash-edge.aqasim81.workers.dev/mcp`; in Claude Code `/mcp` → stash → Authenticate, sign in; try the three tools (search, get, save; the saved link reaches `done` in the page). Claude.ai: Settings → Connectors → Add custom connector, the same URL. `curl -s -X POST https://stash-edge.aqasim81.workers.dev/mcp` answers 401 |      |

## Risks and open questions

- **One password guards the stash's MCP access** until Access (milestone 12): `LOGIN_LIMITER` slows guessing; the
  password is long and random; tokens expire after an hour (refresh tokens can be revoked by deleting the grant in
  KV by hand). Milestone 12 can replace the password with Access as the sign-in step.
- **Anyone can register an OAuth client (DCR)**: registration alone gives nothing; a token needs the password. The
  sign-in page shows the client's name and redirect URI so the owner sees who asks.
- **Prompt injection through tool results:** titles and summaries come from other sites and reach the client's model.
  The tool descriptions say so; the client decides what to do with them. Same exposure as the chat (#8).
- **Package versions:** `@modelcontextprotocol/server` must be exactly the version `agents` pins (2.4.0); an `agents`
  update must bump both. The inputSchema form and the result fields are read from the installed types.
- **`responseMode: 'json'`** for every client: if a client needs SSE, `auto` is the switch (one line), recorded then.
- **Previews:** a preview has its own host, so its OAuth resource is the preview URL (`oauthProvider(origin)`); it uses
  `stash-oauth-staging` and the preview password. Grants from staging and previews share one namespace; a token is
  bound to its resource URL, so a staging token does not work on a preview or the other way round.
- **Origin from the request:** the `Host` of a request to a Worker on `workers.dev` is the Worker's own host; the
  resource URL cannot be pointed elsewhere by a client. A test checks the metadata names the request's origin.
- **KV writes:** each registration, sign-in and token refresh writes to `OAUTH_KV` (Free: 1,000 writes a day); fine for
  one owner.
- **The `/.well-known/*` paths** go to the Worker; nothing in `public/` uses them.
- **Search through MCP** shares `SEARCH_LIMITER` (10 misses a minute) and the gateway's 30 calls a minute.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Protection: the MCP server's own OAuth, owner password on `/authorize`** (issue: "Access in front, or the MCP
   server's own OAuth"). Why: Access is milestone 12 and needs manual Zero Trust setup; OAuth works with Claude.ai and
   Claude Code. Alternative: Access for SaaS now (manual setup first), or a bearer token (outside the issue's wording).
2. **Stateless `createMcpHandler`, no `McpAgent` Durable Object.** Why: `McpAgent` is deprecated; no session state is
   needed. PRD 8's table still lists `STASH_AGENT` beside "remote MCP server"; no PRD text changes (the server is
   still Agents SDK). Alternative: `McpAgent`.
3. **DCR, not CIMD.** Why: no global `global_fetch_strictly_public` flag. Alternative: both.
4. **`save_link` without Turnstile**, limited by `SAVE_LIMITER` (`mcp:owner`). Why: an MCP client cannot solve a
   challenge; the token proves the owner.
5. **`LOGIN_LIMITER` (5 a minute per IP, namespaces 1009/1010).** Not in the issue; small.
6. **`responseMode: 'json'`.** Why: simpler for tests and clients; `auto` if a client needs SSE.
7. **Access token 1 hour, refresh tokens 30 days (library defaults), scopes `stash` and `offline_access`.** Why:
   Claude.ai gets refresh tokens only with `offline_access`.
8. **OAuth resource URL from the request's origin** (`oauthProvider(origin)`), not a var per environment. Why: each
   preview has its own host. Alternative: a var `MCP_RESOURCE` per environment (previews would not work).

Build (session 1, 2026-12-21):

9. **`saveLink` lives in a new module `src/links.ts`** (with `requeueFailedLink`, `queueLink` and the `Link` type),
   not in `src/index.ts`. Why: `src/mcp.ts` imports it, and importing from the Worker entry point would make a cycle
   (`index` → `oauth` → `mcp` → `index`). Alternative: keep it in `index.ts` and pass it in.
10. **`grantedScopes` takes and returns `string[]`** (the library's `AuthRequest.scope` and `completeAuthorization`'s
    `scope` are arrays), not a space-separated string. The granted scopes are applied after `approveConsent` (as the
    `scope` of `completeAuthorization` and of the request passed to it), not through `approveConsent`'s `scope`
    option. Why: one parse of the stored request. Alternative: `approveConsent(request, handle, { scope })`.
11. **The sign-in form has no `action` attribute**, so it posts to the same URL with the query string kept; after a
    wrong password the handler parses the query again (`parseAuthRequest`, `describeConsent`) and shows the form with
    the same handle (the cookie is still set). Field names: `password`, `handle` (the library docs' name), `action`
    (`allow` / `deny`).
12. **The page's CSP is ours** (`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'`): it is set over
    `beginConsent`'s `frame-ancestors 'none'` (stricter, and still no `form-action`), keeping its `Set-Cookie`,
    `Cache-Control: no-store` and `X-Frame-Options: DENY`.
13. **`LOGIN_LIMITER` errors are not caught**: a limiter that throws fails the sign-in (500) rather than letting a
    password try through. Alternative: fail open like `SEARCH_LIMITER`.
14. **Clients that send `mcp-protocol-version: 2025-*`** take the library's stateless legacy path, which answers as SSE
    whatever `responseMode` says (the test-writer's reading of the installed handler; not checked further); the tests
    read JSON or SSE. `responseMode: 'json'` applies to 2026 clients.
15. **`@modelcontextprotocol/server` pinned exactly at `2.4.0`** in `package.json` (npm wrote `^2.4.0`), as `agents`
    0.37.1 pins its peer.

Review (2026-12-21):

16. **`LOGIN_LIMITER` also checks one shared key `login:owner`** after the per-IP key, so many IPs that reach the same
    Cloudflare location cannot guess faster than 5 tries a minute together (the limiter counts per location, so it
    is not a worldwide cap). Trade-off: whoever uses up the shared tries locks the owner out of signing in for that
    minute; acceptable for one owner until Access (milestone 12). Alternative: per IP only (guessing grows with the
    number of IPs).
17. **`get_link` and `save_link` catch D1 and limiter failures** (log `get_failed` / `save_failed`, tool error), as
    `search_links` does. Alternative: let the MCP handler turn them into a JSON-RPC error.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. Consent cookie. The docs say `beginConsent()` returns headers that set a browser-bound `__Host-` cookie and block framing, and `approveConsent(request, handle)` checks the handle against that cookie. The flow, the sign-in page and `mcpToken()` only mention a hidden "consent token". Say that the page is sent with the headers from `beginConsent` (merged with the plan's own headers) and that `mcpToken()` and the `POST /authorize` tests send the `Set-Cookie` value back as `Cookie`. Add a case: right handle and password, but no cookie → 400, no `code`. Without this, test-written-first cases cannot pass.
2. CSP `form-action 'self'` breaks sign-in. Chrome applies `form-action` to the redirect after a form POST, so the 302 to `https://claude.ai/api/mcp/auth_callback` (or a loopback URI for Claude Code) is blocked, for both Allow and Deny. Use the framing and CSP headers that `beginConsent` returns, or leave out `form-action`. Change the CSP test to match.
3. Declaring `MCP_OWNER_PASSWORD`. Today `TURNSTILE_SECRET` is in `worker-configuration.d.ts` only because `wrangler types` reads the local secrets file, which sessions cannot read or edit. Do not use `secrets.required`. It would stop the type inference from that file (so `TURNSTILE_SECRET` must be listed too), and a deploy fails while a listed secret is missing, so the CI deploy fails before slice 7 is done. State the method: an optional `MCP_OWNER_PASSWORD?: string` in a hand-written interface that extends `Env` (the docs' "optional secrets" pattern), plus the `vitest.config.mts` binding.
4. Empty scope. If a client asks for no scope (common with DCR clients), `scope: authRequest.scope` gives a token without `stash`, and every `/mcp` call then gets 403. Define what is granted (for example `stash`, plus `offline_access` when asked), filtered to `scopesSupported`, and test the flow with no `scope` parameter.

Suggestions:

- Use `describeConsent()` for the page (client name, `redirectHost`, loopback hint) and catch `AuthorizationError`: redirect only when `error.redirectTo` is set, otherwise 400. The test "bad request → 400" should name an unknown client or redirect URI, because the library redirects for other errors.
- Add `'1009'` and the production `OAUTH_KV` id to `PROD_VALUES`. Today the plan names only the id.
- Check the password before `approveConsent`, so a wrong password does not use up the stored request. Then start the new form from `parseAuthRequest` on the kept query string.
- The `oauthProvider(origin)` Map is module-level state. That is fine, because it holds config only and workers.dev hosts are bounded. Add one line saying this, so the reviewer does not flag it as a "global object".
- The rest checks out: all four acceptance criteria are covered, nothing goes beyond the PRD, remote changes are limited to KV namespaces through the MCP server, the secrets are manual slices, and the slices are in a sensible order.

Changes made: (1) the page is sent with `beginConsent`'s headers; `mcpToken()` and the tests send the cookie back;
cases without the cookie and with a wrong handle → 400. (2) No `form-action` in the CSP; the test checks it is absent.
(3) `MCP_OWNER_PASSWORD?: string` in a hand-written `AuthEnv` type, no `secrets.required`, test binding in
`vitest.config.mts`. (4) `grantedScopes` (always `stash`, plus `offline_access` when asked) with a no-scope flow test.
All suggestions taken: `describeConsent`, `AuthorizationError` handling and the unknown-client/redirect test, both
production values in `PROD_VALUES`, the password checked before `approveConsent` (with a test), a line on the
per-origin `Map`.

### Plan re-review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

All four must-fix items are handled in the design, the tests and the slices:

1. Consent cookie: the page is sent with `beginConsent`'s headers; `mcpToken()` sends the cookie back; there are tests without the cookie and with a wrong handle.
2. CSP: there is no `form-action`, and a test checks that it is absent.
3. `MCP_OWNER_PASSWORD`: an optional field in the `AuthEnv` type, no `secrets.required`, and the test binding in `vitest.config.mts`.
4. Scope: `grantedScopes`, with a test of the whole flow without a `scope` parameter and a test for `offline_access`.

All the suggestions are in too.

Suggestions (no blockers; the build can settle them):

- The form now posts to `/authorize` with no query string. To show the form again after a wrong password, the handler needs the client details, but `approveConsent` has not run yet. Either keep the query string in the form action (`parseAuthRequest` and `describeConsent` again), or show a page that carries only the handle and records how. The "same handle works after a wrong password" test covers this.
- The request-flow diagram still says "consent token". Say "consent handle + `__Host-` cookie" so it matches the Files section.

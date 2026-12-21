# Plan: [fu9] Follow-ups from #9 (#41)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/41-followups-9
Spec: PRD.md section 6.7 / route table (`/mcp`, tools `search_links`, `get_link`, `save_link`); plan
`docs/plans/9-mcp-server.md` (Risks, Auto-decisions 8 and 16); pull request #40.

## Goal

Eight follow-ups found by the run of #9. After this issue: `GET /authorize` and `POST /oauth/register` are rate limited
per IP; a stranger who uses up the shared `login:owner` bucket no longer locks the owner out (a trusted-device cookie);
a token issued without a `resource` parameter is pinned by a test to its own origin; a link stuck in `queued` is queued
again when saved again; `get_link` returns a short reason code instead of the raw error text; only known hosts get an
OAuth provider; the sign-in form checks the consent before the password; and `OWNER` lives in `src/owner.ts`.

## Docs brief

From the docs-researcher, 2026-12-21, and the installed `@cloudflare/workers-oauth-provider` 1.5.0 sources.

**Rate Limiting binding** ([rate-limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/),
[previews resources](https://developers.cloudflare.com/workers/previews/resources/))

- `simple.period` is 10 or 60 s; `limit({ key })`; the key is any string (actor plus route is the suggested form).
- `namespace_id` is a positive integer as a string, unique per account; two bindings with the same id share counters.
  One binding has one limit and period, so a different limit needs its own binding.
- Counts are approximate and per Cloudflare location, never one worldwide limit (strict limits need a Durable Object).
- Allowed in the `previews` block; simulated locally by the vitest integration. Config only: the deploy creates it.

**KV write limits** ([limits](https://developers.cloudflare.com/kv/platform/limits/),
[pricing](https://developers.cloudflare.com/kv/platform/pricing/))

- Free: 1,000 writes a day (reset 00:00 UTC), further writes fail; Paid: 1 million a month included. 1 write per
  second per key on both. `beginConsent` writes one transaction per `GET /authorize`; DCR writes one client per
  `POST /oauth/register`; so about 1,000 such requests a day stop every sign-in and refresh on Free.

**WAF rate limiting** ([rules](https://developers.cloudflare.com/waf/rate-limiting-rules/),
[workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/))

- Free: 1 rule, by IP, 10 s period. WAF rules belong to a zone; a Worker on `workers.dev` is not in the account's
  zone, so they do not apply. On `workers.dev` the in-Worker limiter is the only option.

**Turnstile on a server-rendered form** ([client-side rendering](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/),
[CSP](https://developers.cloudflare.com/turnstile/reference/content-security-policy/),
[testing](https://developers.cloudflare.com/turnstile/troubleshooting/testing/))

- Implicit widget, `script-src` and `frame-src https://challenges.cloudflare.com`, field `cf-turnstile-response`,
  siteverify per POST. Test sitekey `1x00000000000000000000AA` always passes, which is what `public/index.html` uses
  until milestone 12.

**Workers OAuth Provider 1.5.0** ([authorization-server.md, Resources](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md);
installed `dist/oauth-provider.js`)

- With one resource, an authorization request without `resource` gets that sole resource
  (`resolveAuthorizationRequestResource` → `getDefaultAuthorizationResource`, lines 5249 and 3206); code and refresh
  requests without `resource` keep the grant's resource (`resolveTokenResource`, line 5322). Every access token has
  exactly one audience; `/mcp` refuses a token whose audience is not its own resource (`token_audience_unbound` /
  `audience_mismatch`, lines 4994 and 5014), also when both origins share `OAUTH_KV`.
- `defaultResource` exists only on the split `OAuthAuthorizationServer`; `completeAuthorization` has no resource option.
- No consent helper checks a transaction without consuming it: `approveConsent` and `denyConsent` both open and consume
  it (line 2570); the binding cookie's secret is sealed in the KV record, so only the library can check it.

**Workers Previews hostnames** ([custom domains](https://developers.cloudflare.com/workers/previews/custom-domains/),
[configuration](https://developers.cloudflare.com/workers/previews/configuration/))

- A preview's URL is `<preview-name>-<worker-name>.<subdomain>.workers.dev`; no env var or header tells a Worker its own
  preview host, so a "known hosts" list needs a pattern, not an exact list.

## Design

No remote resource to create (a rate limiting namespace is config only), no migration, no change to PRD.md.

- Bindings to add to `wrangler.jsonc`: `OAUTH_LIMITER` (Rate Limiting, 10 per 60 s): `namespace_id` `"1011"` at the
  top level and in `env.production`, `"1012"` in `env.staging` and `env.staging.previews`. Then `npx wrangler types`.
- Files to add: `src/owner.ts`, `src/trusted-device.ts`.
- Files to change: `src/oauth.ts`, `src/index.ts`, `src/authorize.ts`, `src/mcp.ts`, `src/agent.ts`, `src/live.ts`,
  `src/links.ts`, `wrangler.jsonc`, `worker-configuration.d.ts` (generated), `PROGRESS.md`.
- Tests: `test/mcp-auth.test.ts`, `test/authorize.test.ts`, `test/mcp.test.ts`, `test/links.test.ts`,
  `test/mcp-source.test.ts`, `test/delivery-config.test.ts`, `test/delivery-progress.test.ts`, `test/helpers.ts`.

### 1. `GET /authorize` and `POST /oauth/register` limited per IP (criterion 1)

- `src/oauth.ts`: `handleOAuth(request, env, ctx)` (new), called by `src/index.ts` instead of
  `oauthProvider(url.origin).fetch(...)`:
  1. an unknown host → 404 (Design 6);
  2. `GET /authorize` or `POST /oauth/register` → `env.OAUTH_LIMITER.limit({ key: 'oauth:' + (cf-connecting-ip ??
'unknown') })`; refused → 429 `{ "error": "too_many_requests" }` with `retry-after: 60`, logged `oauth_rate_limited`
     with the path (no IP, no query);
  3. else `oauthProvider(origin).fetch(request, env, ctx)`.
- Its own binding, not `LOGIN_LIMITER`: a few page loads must not use up the owner's password tries. 10 a minute per IP:
  a sign-in needs one registration and one or two page loads.
- `POST /oauth/token` and `POST /authorize` are not counted here (`POST /authorize` already has `LOGIN_LIMITER`; a
  token request without a valid code or refresh token writes nothing).
- A WAF rule is not used: the Worker runs on `workers.dev` (Docs brief); milestone 12 may add one on the custom domain.

### 2. The owner can sign in while `login:owner` is used up (criterion 2): a trusted-device cookie

- `src/trusted-device.ts`: a list of trusted devices in `OAUTH_KV` (no signature, so a copied cookie gives no offline
  password oracle; review must-fix 1):
  - `trustDevice(kv, password)`: makes a random device id (32 random bytes as 64 hex), writes the KV key
    `device:<SHA-256 hex of "<id>:<password>">` with value `1` and `expirationTtl` 7776000 (90 days), and returns the
    `Set-Cookie` value `__Host-stash-device=<id>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=7776000`. One KV
    write per successful sign-in.
  - `isTrustedDevice(request, kv, password)`: reads `__Host-stash-device` from the `Cookie` header; only a 64-hex value
    is looked up (`kv.get` of the same key), anything else is false without a KV call; a KV error is logged
    (`device_check_failed`, no id) and gives false; never throws.
  - Because the key hashes the id with the password, changing `MCP_OWNER_PASSWORD` signs every device out, and KV holds
    neither the id nor the password. Testing a password guess against a copied cookie needs a KV read, i.e. a request
    to the Worker, which `LOGIN_LIMITER` counts.
- `src/authorize.ts`:
  - `loginAllowed`: the per-IP key as today; then a trusted device skips the shared key; any other request also needs
    the shared `login:owner` key.
  - `allow` (right password, valid consent): appends a second `Set-Cookie` (from `trustDevice`) to the 302, next to the
    library's consent-clearing one, so the owner's browser is trusted from its first sign-in on. If the KV write fails,
    the sign-in still succeeds without the cookie (logged `device_trust_failed`).
- Effect: guessing stays capped (5 a minute per IP, and per location for all strangers together); a stranger who uses
  up `login:owner` locks out only browsers that never signed in. The owner's first sign-in on a new browser during such
  an attack still waits for the minute (Risks).
- Turnstile on the sign-in page is the alternative (Auto-decision 1): until milestone 12 the site uses the Turnstile
  test keys (`public/index.html`), which always pass, so it would protect nothing yet.

### 3. A token without `resource` is refused on another origin (criterion 3): pinned by a test

- The installed `@cloudflare/workers-oauth-provider` 1.5.0 already binds the audience at authorization:
  `resolveAuthorizationRequestResource(undefined)` returns the sole configured resource (`getDefaultAuthorizationResource`,
  `dist/oauth-provider.js` line 3206 and 5249), the token request inherits the grant's resource
  (`resolveTokenResource`, line 5322), and `/mcp` refuses a token whose stored audience is not exactly its own resource
  (`token_audience_unbound`, line 4994). Each origin has its own provider with `resource = origin + '/mcp'`.
- So no code change: a test runs the whole flow on origin A without `resource` in `/authorize` and `/oauth/token`, the
  token works on A's `/mcp` and gets 401 on B's `/mcp` (both origins share `OAUTH_KV`, as staging and previews do). If
  the test fails, the build records it under Build notes and in the pull request's Follow-ups (`defaultResource`
  exists only on the split `OAuthAuthorizationServer`, and `completeAuthorization` has no resource option).
- A second case pins refresh: a refresh token from origin A, used at B's `/oauth/token`, gives no token that works on
  B's `/mcp`.

### 4. A link stuck in `queued` is queued again when saved again (criterion 4)

- `src/links.ts`: `requeueFailedLink` becomes `requeueStaleLink(env, ctx, url)`: the same update, with the condition
  `status = 'failed' OR (status = 'queued' AND created_at < ?)`, the cutoff `now − STALE_QUEUED_MS` as an ISO string
  (bound parameter; `created_at` is an ISO string, so text order is time order). `STALE_QUEUED_MS = 10 * 60 * 1000`.
  The old id's vector is removed as today (a `queued` link has none; removing a missing id is harmless). Logged
  `link_requeued` with the old status.
- Why 10 minutes: a message is delivered at most 4 times with 30 + 60 + 120 s between (`max_retries` 3,
  `retryDelaySeconds`), and a started Workflow moves the row to `processing` first; a row still `queued` after 10
  minutes is stuck. If an old message is still on its way, its Workflow works on the old id, which no row has any more:
  its `mark processing` step changes no row, so it logs `link_gone` and ends there, with no screenshot, vector or
  update (code review fix).
- `saveLink`'s answer is unchanged: `created: false` (200), the row with its new id and `queued`.

### 5. `get_link` returns a short reason code (criterion 5)

- `src/mcp.ts`: `errorCode(error: string | null): string | null` (new, exported): `null` stays `null`; a text that
  starts with a snake_case code that has at least one underscore (`^[a-z][a-z0-9]*(?:_[a-z0-9]+)+`, at most 40
  characters, followed by `:` or the end) → that code (`queue_send_failed`, `delivery_failed`, `blocked_address`,
  `dns_unavailable`, `too_many_redirects`, …); `HTTP 404` → `http_404`; anything else (a plain word such as `boom`, a
  sentence, an SDK message) → `processing_failed`. `get_link` returns `error: errorCode(row.error)`; the key stays `error`, as the
  #9 criteria list it (Auto-decision 2). The raw text stays in D1 and on the owner's own page.
- The `get_link` description says `error` is a short reason code.

### 6. Only known hosts get a provider (criterion 6)

- `src/oauth.ts`: `isKnownHost(hostname)` (new, exported): `localhost`, `127.0.0.1`, `[::1]`, or a name that ends in
  `.workers.dev` (production, staging, `pr-<n>-…` previews); milestone 12 adds its custom domain to the list (a comment
  says so). `handleOAuth` answers 404 for any other host before a provider is made, so the `providers` map holds at most
  the Worker's own hosts.
- On `workers.dev` a request only reaches the Worker under its own host names, so the list cannot be filled by a
  client.
- Tests use `https://stash-edge.stash-test.workers.dev` (and a `pr-1-…` host as the other origin) instead of
  `https://stash.test` / `https://other-host.test` for the MCP paths (`MCP_ORIGIN` and `OTHER_ORIGIN`).

### 7. Consent before password (criterion 7)

- `src/authorize.ts` `signIn`, after the rate limit: "Deny" as today; "Allow":
  1. `approveConsent(request, handle)` first (the library's full check of handle and cookie; it consumes the
     transaction); a bad or missing handle or cookie → 400 `bad_consent`, the password is never compared;
  2. then the password; wrong → `beginConsent(consent.request)` starts a new transaction for the same request, and the
     form is shown again (401, "Wrong password.") with the new handle, the old cookie cleared and the new one set (both
     `Set-Cookie` headers appended); right → `completeAuthorization` as today.
- A wrong password still does not end the sign-in: the form carries on with the new handle. The #9 test "a wrong
  password then the right one with the same handle and cookie" changes to use the handle and cookie of the 401 page.
- The library has no helper that checks a consent without consuming it; checking only that a cookie with the right name
  is present is the alternative (Auto-decision 3).

### 8. `OWNER` in a shared constants module (criterion 8)

- `src/owner.ts`: `export const OWNER = 'owner';` with its doc comment. `src/agent.ts`, `src/live.ts`,
  `src/authorize.ts` and `src/mcp.ts` import it from `./owner`; `src/agent.ts` no longer defines it (no re-export).

### Decisions and the alternative considered (these go to the decisions log)

- **`OAUTH_LIMITER` (10 a minute per IP) on `GET /authorize` and `POST /oauth/register`** (fu9, #41). Alternatives:
  reuse `LOGIN_LIMITER` (page loads would use up password tries); a WAF rule (not on `workers.dev`).
- **Trusted-device cookie (a device list in `OAUTH_KV`) skips the shared `login:owner` bucket** (fu9, #41).
  Alternative: Turnstile on the sign-in page (test keys until milestone 12).
- **Consent is approved before the password; a wrong password starts a new consent** (fu9, #41). Alternative: only
  check that the consent cookie is present before the password.
- **`get_link` returns `error` as a reason code** (fu9, #41). Alternative: a new `reason` field and no `error`.
- **A `queued` link older than 10 minutes is queued again on save** (fu9, #41). Alternative: a cron that re-queues
  stuck rows (a new trigger).
- **Only loopback hosts and `*.workers.dev` get an OAuth provider** (fu9, #41). Alternative: a var with the
  exact hosts per environment (previews have one host each).

## Tests (written first)

All offline in the Workers pool; the fetch spy still fails any outside call. Limiters as in #9's tests: the MCP test env
in `test/helpers.ts` (lines 606-617) puts always-allow fake limiters in; it gets an always-allow `OAUTH_LIMITER` fake
too, so the existing sign-in flows never meet the simulated limiter (review must-fix 2). A case that needs a refusal
passes a refusing fake (or one that refuses only a given key). The one real-limiter case uses the base env and its own
unique `cf-connecting-ip`.

| Acceptance criterion                                  | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. `/authorize` and `/oauth/register` limited per IP  | `test/mcp-auth.test.ts`: with `OAUTH_LIMITER.limit` refusing, `GET /authorize?…` → 429 `too_many_requests`, no `Set-Cookie`, no consent written (no new `OAUTH_KV` key); `POST /oauth/register` → 429, no client stored; `oauth_rate_limited` logged without the IP. With the real (simulated) limiter, base env, a unique IP: repeated `GET /authorize` → a 429 within 25 calls (the window may reset once); then a different IP still gets 200. The limiter is called with `oauth:<ip>`; `POST /oauth/token`, `/.well-known/…` and `POST /authorize` do not call it. `test/delivery-config.test.ts`: `OAUTH_LIMITER` 1011 top level and production, 1012 staging and previews, 10 per 60 s; `'1011'` is in `PROD_VALUES`                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2. Owner signs in while `login:owner` is used up      | `test/authorize.test.ts`: `LOGIN_LIMITER.limit` refuses only the key `login:owner`: a sign-in with a valid `__Host-stash-device` cookie (from an earlier successful sign-in's `Set-Cookie`) → 302 with `code`; the same without the cookie → 429; with a cookie of 64 hex never trusted, one trusted under another password (password changed), or a malformed value → 429 (a malformed value makes no KV call). A successful sign-in's 302 has two `Set-Cookie` headers: the library's consent-clearing one and `__Host-stash-device` with `Secure`, `HttpOnly`, `Path=/`, `SameSite=Lax`, `Max-Age=7776000`; the `OAUTH_KV` key `device:<hash>` exists and holds neither the id nor the password; a wrong password, a deny or a 400 sets none. When the KV write fails, the sign-in is still a 302 with `code`, without the device cookie, `device_trust_failed` logged. The per-IP key is still checked for a trusted device (refused → 429). `trustDevice` / `isTrustedDevice` unit cases (round trip; another password false; no cookie false; KV `get` throwing → false, `device_check_failed` logged without the id) |
| 3. Token without `resource` refused on another origin | `test/mcp-auth.test.ts`: the whole flow on origin A with no `resource` in `/authorize` and `/oauth/token` (`authorizeQuery` / `exchangeCode` get an option to leave it out) → the token works on A's `/mcp` (200 `tools/list`) and gets 401 on B's `/mcp` with `WWW-Authenticate`; a refresh token from A (`scope=offline_access`) sent to B's `/oauth/token` gives no token that works on B's `/mcp` (an error reply, or a token that gets 401 there); the existing case with `resource` stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 4. Stuck `queued` row re-queued                       | `test/links.test.ts` (and `test/mcp.test.ts` for `save_link`): a `queued` row with `created_at` 11 minutes ago, saved again → 200, `created: false`, the row has a new id, `queued`, a new `created_at`, one queue message with the new id, `link_requeued` logged; a `queued` row 2 minutes old → no message, id unchanged; `processing` and `done` rows of any age → unchanged; the existing `failed` re-queue cases stay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 5. `get_link` returns a reason code                   | `test/mcp.test.ts`: a row with `error` `queue_send_failed: boom <secret detail>` → `error: 'queue_send_failed'`, the tool text does not contain `boom`; `delivery_failed: 10001 x` → `delivery_failed`; `HTTP 404` → `http_404`; `Something odd` and `boom` → `processing_failed`; `null` → `null`. `errorCode` unit cases incl. `blocked_address: 10.0.0.1 resolves to …` → `blocked_address`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 6. Only known hosts get a provider                    | `test/mcp-auth.test.ts`: `GET /.well-known/oauth-protected-resource/mcp`, `POST /mcp` and `GET /authorize` on `https://evil.example` → 404, no `Set-Cookie`; on the `workers.dev` test hosts and `http://localhost:8787` → served. `isKnownHost` unit cases: `stash-edge.aqasim81.workers.dev`, `pr-12-stash-edge-staging.aqasim81.workers.dev`, `localhost`, `127.0.0.1`, `[::1]` true; `example.com`, `workers.dev.evil.com`, `evilworkers.dev`, `` false                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 7. Consent checked before the password                | `test/authorize.test.ts`: the right password without the consent cookie → 400 `bad_consent`, no `code`; a **wrong** password without the cookie → 400 (not 401) and `login_failed` not logged; a wrong handle with a wrong password → 400; a wrong password with a valid consent → 401, the form with a new handle, a new consent `Set-Cookie` and the old one cleared; then the right password with the new handle and cookie → 302 with `code`; the old handle no longer works (400)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 8. `OWNER` in a shared module                         | `test/mcp-source.test.ts`: `src/owner.ts` exports `OWNER = 'owner'`; `src/authorize.ts`, `src/mcp.ts`, `src/live.ts` and `src/agent.ts` import `OWNER` from `./owner`; `src/authorize.ts` and `src/mcp.ts` do not import from `./agent`; `src/agent.ts` has no `export const OWNER`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| PROGRESS.md                                           | `test/delivery-progress.test.ts`: a decisions log line with `#41` and `trusted-device`; a `fu9 (#41)` row in Commands for Ahmad                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Slices

- [x] 1. `src/owner.ts` and the imports (criterion 8); `test/mcp-source.test.ts` green.
- [x] 2. `errorCode` and `get_link` (criterion 5); `test/mcp.test.ts` green.
- [x] 3. `requeueStaleLink` (criterion 4); `test/links.test.ts` and `test/mcp.test.ts` green.
- [x] 4. `OAUTH_LIMITER` in `wrangler.jsonc` (four places), `npx wrangler types`; `handleOAuth` with `isKnownHost` and the
      limiter, used by `src/index.ts`; test origins moved to `workers.dev` hosts (criteria 1, 6); the token-audience
      case (criterion 3); `test/mcp-auth.test.ts` and `test/delivery-config.test.ts` green.
- [x] 5. Consent before password (criterion 7); `test/authorize.test.ts` green.
- [x] 6. `src/trusted-device.ts` and `loginAllowed` / `allow` (criterion 2); `test/authorize.test.ts` green.
- [x] 7. PROGRESS.md: a `fu9 (#41)` paragraph in "14b. Remote MCP server", decisions log lines (Design), the Commands
      for Ahmad rows; `test/delivery-progress.test.ts` green. `npm run check` and `npm test -- --run` green.
- [ ] 8. (manual) After the CI deploy and with `MCP_OWNER_PASSWORD` set: sign in from Claude Code (`/mcp` →
      Authenticate); the browser keeps `__Host-stash-device`; call `/authorize` from one network 11 times in a minute →
      429 (the limit counts per Cloudflare location) (Commands for Ahmad).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Done |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| fu9 (#41) | No remote resource to create: `OAUTH_LIMITER` (1011 production, 1012 staging and previews) is created by the CI deploy from `wrangler.jsonc`; no migration                                                                                                                                                                                                                                                                                                                                                                              |      |
| fu9 (#41) | After the CI deploy (with `MCP_OWNER_PASSWORD` set, #9's rows): in Claude Code `/mcp` → stash → Authenticate; after the sign-in the browser has the cookie `__Host-stash-device` (dev tools → Application → Cookies). `for i in 1 2 3 4 5 6 7 8 9 10 11; do curl -s -o /dev/null -w '%{http_code}\n' 'https://stash-edge.aqasim81.workers.dev/authorize?client_id=x'; done` (run from one network: the limit counts per Cloudflare location) ends with `429`. Changing `MCP_OWNER_PASSWORD` signs every browser out of the trusted list |      |
| fu9 (#41) | Milestone 12 (custom domain): add the domain to `isKnownHost` in `src/oauth.ts`, else `/mcp` and `/authorize` answer 404 there                                                                                                                                                                                                                                                                                                                                                                                                          |      |

## Risks and open questions

- **A new browser during an attack:** the owner's first sign-in from a browser without `__Host-stash-device` still waits
  while strangers use up `login:owner` (a minute at a time). Signing in once from the usual browser avoids it.
- **The device cookie is a bearer of trust:** whoever copies it skips only the shared bucket, not the password or the
  per-IP limit. It is `HttpOnly`, `Secure`, `__Host-`, and carries no signature or hash of the password, so it gives no
  offline password check. Revoking one device without changing the password needs its KV key removed by hand.
- **KV for the device list:** one read per `POST /authorize` with a well-formed cookie and one write per successful
  sign-in (counted in the Free write quota; small for one owner).
- **Per-location counters:** Rate Limiting counts per Cloudflare location (Docs brief), so `OAUTH_LIMITER` caps one IP,
  not the daily `OAUTH_KV` write quota against many IPs. Many IPs can still use up the quota; a WAF rule on the custom
  domain (milestone 12) is the next step.
- **KV is eventually consistent:** in another location a device written a moment ago may not be found for up to about
  60 s; it then falls back to the shared bucket (harmless).
- **A wrong password now writes to KV** (a new consent transaction): at most 5 a minute per IP (`LOGIN_LIMITER`).
- **Library behaviour for criterion 3:** pinned by the test; a library update that changes the default resource breaks
  the test, not production silently.
- **Re-queueing a slow but live `queued` row:** if a message waits longer than 10 minutes (a queue outage) and the owner
  saves again, the old Workflow finds no row for its id at `mark processing`, logs `link_gone` and stops, so it writes
  no R2 object or vector for the old id (code review fix).
- **`errorCode` hides detail from MCP clients:** the owner reads the full text on the page or in the logs.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Criterion 2: a trusted-device cookie, not Turnstile.** Why: the site still runs on the Turnstile test keys (always
   pass) until milestone 12, so Turnstile would protect nothing now; the device list in `OAUTH_KV` needs no new secret
   and no outside call, keeps the shared cap against strangers, and (unlike an HMAC keyed with the password, review
   must-fix 1) gives a copied cookie no offline password check. Alternatives: Turnstile on the sign-in page and drop
   `login:owner` (worth adding at milestone 12 with real keys); a signed cookie with a random HMAC key stored in KV.
2. **Criterion 5: keep the key `error`, value a reason code.** Why: #9's criteria list `error` as a field of
   `get_link`, so clients keep the same shape; the code still says why. Alternative: a new `reason` field and drop
   `error`.
3. **Criterion 7: approve the consent first, start a new consent after a wrong password.** Why: the library has no
   check that does not consume the transaction; this uses its full check (handle and cookie) before the password, and
   the owner can still retry. Alternative: check only that a well-formed consent cookie for the handle is present
   (weaker: the binding is not checked until the right password).
4. **Criterion 3: no code change, a test pins the library's behaviour.** Why: 1.5.0 binds the audience at
   authorization to the sole resource and refuses others. Alternative: none in `OAuthProvider` (`defaultResource` is
   only on the split server); the split would be a larger change.
5. **Criterion 6: a host rule (`*.workers.dev`, `localhost`, `127.0.0.1`, `[::1]` with brackets, as `URL.hostname`
   gives it) in code.** Why: each preview has its own
   host, so an exact list per environment cannot name them; on `workers.dev` only the Worker's own hosts arrive.
   Alternative: a var per environment with exact hosts plus a preview pattern.
6. **Criterion 1: a new limiter `OAUTH_LIMITER`, 10 a minute.** Why: separate from the password tries. Alternative:
   `LOGIN_LIMITER` with a key prefix (same 5 a minute bucket config, shared counters per namespace).
7. **The issue says "stop with BLOCKED" for a product decision** (criteria 2 and 5); both choices are reversible code,
   do not change PRD.md or the scope, so the run follows CLAUDE.md's narrower rule and records them here.
8. **Ship review: `retry()` catches a failed `beginConsent`.** Why: the reviewer noted that after the reorder a wrong
   password writes a new consent to KV, and a failed write (Free KV quota) was an unhandled 500; it now logs
   `consent_restart_failed` and shows a 401 "Wrong password. Start the sign-in again." page that clears the used
   consent cookie, with a test. Alternative: leave the 500 (the owner reloads `/authorize` either way).

## Build notes

Build session 1 (2026-12-21): slices 1-7 done; slice 8 is manual (Ahmad).

- Criterion 3 needed no code: both new token-audience cases passed against the installed library 1.5.0 before any
  change, as the Design said.
- The test-writer found that the Agents SDK's MCP handler answers 403 on a `*.workers.dev` host when the `Host` header
  does not match the URL (DNS-rebinding guard). `callPath` in `test/helpers.ts` now sends `Host` from the origin, as a
  real request does; `src/` needs no change for it.
- `test/agent.test.ts` imported `OWNER` from `src/agent`; it now imports it from `src/owner` (the plan drops the
  re-export).
- `link_requeued` logs `oldStatus` (`failed` or `queued`) next to the new `linkId`.
- `errorCode` keeps a leading snake_case code only when it is at most 40 characters; `HTTP <3 digits>` becomes
  `http_<code>` (the plan names `HTTP 404`; other statuses follow the same rule).
- A wrong password with an approved consent: the 401 page carries the new consent's cookie and, appended, the used
  consent's clearing cookie from `approveConsent`.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

**Verdict: PLAN NOT OK**

All 8 criteria have a design, a test row and a slice. Checked against the installed library 1.5.0: one resource is the default audience (line 3086, 5249), the token inherits it (5322), and `/mcp` refuses another origin's audience (4994/5014), so Design 3 holds. Consent cookies are named per handle hash (`transactionCookieName`, line 2681), so "clear old + set new" in Design 7 does not collide. No remote resource is missing; no remote command is run by Claude.

Must-fix:

1. **Design 2: the device cookie lets someone guess the password offline.** `sig = HMAC(password, "stash-device:<id>")`, and `<id>` is in the cookie. Anyone who copies the cookie can guess the owner password offline at hash speed, with no limiter in the way. Do not key the HMAC with the raw password. Options: (a) an HMAC key of 32 random bytes kept in `OAUTH_KV` (for example `device-key`, written once), with the input `stash-device:<id>:<sha256(password)>` so a password change still signs devices out; or (b) a server-side list of devices in `OAUTH_KV` (`device:<sha256(id)>`, TTL 90 days, one write per successful sign-in). Record the choice as an Auto-decision and update Risks and the tests (for example "a cookie made with the right password but another key is refused").
2. **Tests: the always-allow limiter fake is missing.** The #9 tests do not use `vi.spyOn(env.X,'limit')`. They put always-allow fake limiter objects into the env (`test/helpers.ts` lines 606-617). The plan must say that the helpers' MCP env gets an always-allow `OAUTH_LIMITER` fake. Without it, the existing mcp-auth and authorize flows exceed 10 a minute from one IP (or from `unknown` on `/oauth/register`) against the simulated limiter, and the suite turns red. The "real limiter, 11th call" case must use its own unique IP and the base env. Because the window can reset during the test, assert "a 429 within 25 calls" rather than "exactly the 11th".

Suggestions:

- Design 3: also pin the refresh path. A refresh token from A used on B's `/oauth/token` with no `resource` should give no token that works on B's `/mcp`.
- Design 5: `errorCode` returns any lone lowercase word as it is (for example `boom`). Consider allowing only snake_case words that contain `_`, or a fixed list of known codes.
- Design 6: consider `[::1]` for local dev. Make the `index.ts` doc comment mention the 404 for unknown hosts.
- Design 2 test: check that the device cookie is appended next to the consent-clearing `Set-Cookie` on the 302 (two headers, via `getSetCookie()`), not set in its place.
- Slice 8 (manual): note that the count is per location, so the 11-call curl may need to run from a single network.

Changes after the review (Claude): must-fix 1: Design 2 now keeps a device list in `OAUTH_KV` (key `device:<SHA-256 of id:password>`, 90-day TTL; the cookie holds only a random id), so a copied cookie gives no offline password check and a password change still signs devices out; tests, Risks and Auto-decision 1 updated. Must-fix 2: the Tests intro says the MCP test env gets an always-allow `OAUTH_LIMITER` fake; the real-limiter case uses the base env, its own IP and "a 429 within 25 calls". Suggestions all taken: refresh-path case (Design 3, test row 3); `errorCode` needs an underscore (`boom` → `processing_failed`); `[::1]` is a known host; the two `Set-Cookie` headers on the 302 are tested; the manual check runs from one network. The `index.ts` doc comment names the 404 for unknown hosts (build).

### Plan review 2 (plan-reviewer, 2026-12-21)

**Verdict: PLAN OK**

Both must-fix items are resolved:

1. **No offline password check from a copied cookie.** The cookie now holds only a random id. `OAUTH_KV` stores `device:<SHA-256 of id:password>`, and only the Worker can compute that key from the real password. A copied cookie therefore cannot be used to test password guesses offline, and changing the password still signs every device out. A KV error gives false or skips the cookie, which is logged and never blocks sign-in, and the tests cover it.
2. **Limiter fakes are in place.** The MCP test env gets an always-allow `OAUTH_LIMITER` fake. The one real-limiter case uses the base env, its own IP and "a 429 within 25 calls".

All five suggestions were taken. I re-checked the rest of the plan and found no new problems. Every criterion still has a design, a test row and a slice, and the slice order keeps the tests green. No remote resource beyond config is needed, and Claude runs no remote command.

Suggestions (optional, for the build):

- Auto-decision 5 still lists only `localhost` and `127.0.0.1`; add `[::1]` to match Design 6. `new URL('http://[::1]/').hostname` is `[::1]`, brackets included, so compare against that form.
- KV is eventually consistent, so in another location a device written a moment ago may not be found for up to about 60 s. Harmless here (it falls back to the shared bucket); one line under Risks would cover it.

# Load test report (#13, PRD 6.10)

**Not run yet.** The scripts in `load/` ship with this issue; Ahmad runs them from his laptop against a pull request
preview and fills in the tables below.

## Targets

- `GET /api/links`: p95 under 300 ms at 50 virtual users.
- No 5xx on any endpoint (status 0, no response, counts as 5xx too).
- `POST /api/links`: answers 429 once the limiter's 20 saves a minute are used up. The Rate Limiting binding counts
  approximately and per location, so the first 429 may come a few saves after 21; the run passes when 429s come at all,
  some saves were accepted and there is no 5xx.

Target rule: only a pull request preview `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev` (staging bindings,
Turnstile test keys). The scripts refuse production, localhost, another account's subdomain and any other host; staging
itself needs
`-e ALLOW_TARGET=staging`.

## Commands

Before the run: `brew install k6`, open a pull request preview, save the first three sample links of
`docs/CHECKLIST.md` on it and wait until they are `done`.

```bash
k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/read.js
# a minute later:
k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/save.js
```

Each run writes its rows to `/tmp/stash-load-read.md` and `/tmp/stash-load-save.md`; paste them into the tables.

## read.js: 50 virtual users for 2 minutes

Error rate counts every status other than 200 and 429 (a 429 is `SEARCH_LIMITER` on a cache miss, expected). The
429 column is the share of requests the limiter refused; with a warm cache, search fails above 10%.

| Endpoint        | Requests | p95 | Error rate | 429 | 5xx | Target                                        | Result |
| --------------- | -------- | --- | ---------- | --- | --- | --------------------------------------------- | ------ |
| GET /api/links  |          |     |            |     |     | p95 < 300 ms, errors < 1%, no 5xx             |        |
| GET /api/search |          |     |            |     |     | errors < 1%, 429 ≤ 10%, no 5xx (p95 reported) |        |

## save.js: 40 saves from one virtual user

| Accepted | Limited (429) | Other | First 429 at | 5xx | Result |
| -------- | ------------- | ----- | ------------ | --- | ------ |
|          |               |       |              |     |        |

## Notes

- k6 version (the `k6-summary` jslib 0.0.2 import depends on it):
- Where the run came from (city, network):
- Links on staging at the time of the run:
- DDoS challenges or other unusual statuses:

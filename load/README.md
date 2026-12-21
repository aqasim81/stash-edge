# Load tests (k6)

Two [k6](https://grafana.com/docs/k6/latest/) scripts for PRD 6.10. Results go in `docs/load-report.md`.

- `read.js`: ramps to 50 virtual users, holds them for 2 minutes on `GET /api/links` and `GET /api/search`, and judges
  p95 (under 300 ms for `GET /api/links`), error rate (under 1%), 5xx (none) and, for search, the share of 429s
  (at most 10%). `setup()` warms the search cache with 3 queries and
  stops the run if the preview has no matching links.
- `save.js`: one virtual user sends 40 saves of `https://example.com/` with the Turnstile test token and shows
  `POST /api/links` answering 429 after about 20.
- `lib.js`: pure helpers (target check, report rows), tested by `test/load.test.ts`.

## Run

```bash
brew install k6
k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/read.js
k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/save.js
```

Save the first three sample links of `docs/CHECKLIST.md` on the preview first. The report rows are written to
`/tmp/stash-load-read.md` and `/tmp/stash-load-save.md`.

## Target rule

The scripts run only against a pull request preview, `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`
(staging bindings, Turnstile test keys). They refuse a missing URL, `http:`, a path, production, localhost, another
account's `workers.dev` subdomain and any other host. The staging Worker itself needs `-e ALLOW_TARGET=staging`.

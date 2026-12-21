# Summary evaluation

Not run yet. `npm run eval` overwrites this file with the results of a real run.

It sends every sample URL under `# Sample URLs` in [CHECKLIST.md](CHECKLIST.md) through the summary step (main model,
then the fallback model, through AI Gateway `stash-staging`) and checks each summary:

- not empty;
- at most three sentences;
- shares a keyword with the page title.

Target: 90% of summaries pass all checks

## How to run it

```bash
npx wrangler login
npm run eval
```

It calls Workers AI through a temporary remote session (about 500 neurons at most) and exits with an error when fewer
than 90% of the summaries pass all checks. AI Gateway caches identical requests for a day, so a re-run within a day may
show cached answers.

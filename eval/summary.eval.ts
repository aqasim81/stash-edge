/**
 * `npm run eval` (#7, PRD 6.8): sends every sample URL of `docs/CHECKLIST.md` through the real summary step (main
 * model, then the fallback, through AI Gateway), checks each summary and writes `docs/eval-report.md`. Calls Workers
 * AI through a remote proxy session (Wrangler login needed; about 500 neurons at most). Fails when under 90%.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { format, resolveConfig } from 'prettier';
import { expect, test } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { assertGateway, evalReport, evaluateSamples, parseSampleUrls, passRates, readSamplePage } from '../src/eval';
import { summaryAnswer } from '../src/summary';

/** The bindings of `eval/wrangler.jsonc`. */
type EvalEnv = { AI: Ai; AI_GATEWAY: string };

/** Paths from the project folder, the root of `eval/vitest.config.mts`. */
const CHECKLIST = 'docs/CHECKLIST.md';
const REPORT = 'docs/eval-report.md';

/** The report as Prettier formats it with the repo's config, so `prettier --check .` stays green. */
async function formatted(markdown: string): Promise<string> {
	const options = await resolveConfig(REPORT);
	return format(markdown, { ...options, parser: 'markdown' });
}

test('summaries of the sample URLs pass all checks at least 90% of the time', async () => {
	const { env, dispose } = await getPlatformProxy<EvalEnv>({ configPath: 'eval/wrangler.jsonc', persist: false });
	try {
		const gateway = env.AI_GATEWAY;
		assertGateway(gateway);
		const samples = parseSampleUrls(readFileSync(CHECKLIST, 'utf8'));
		const results = await evaluateSamples(samples, {
			readPage: (url) => readSamplePage(env.AI, url),
			summarise: (model, linkId, page) => summaryAnswer(env.AI, model, gateway, linkId, page),
		});
		writeFileSync(REPORT, await formatted(evalReport(results, { date: new Date(), gateway })));
		const rates = passRates(results);
		console.log(`docs/eval-report.md written: ${Math.round(rates.all * 100)}% pass all checks (${rates.evaluated} evaluated)`);
		expect(rates.meetsTarget, 'below the 90% target, see docs/eval-report.md').toBe(true);
	} finally {
		await dispose();
	}
});

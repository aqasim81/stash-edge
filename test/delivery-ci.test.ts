// The proposed workflow lives in docs/ci/ci.yml until Ahmad copies it to .github/workflows/ci.yml (plan #3, slice 6);
// then this import changes to '../.github/workflows/ci.yml?raw'.
import { describe, expect, it } from 'vitest';
import ciText from '../docs/ci/ci.yml?raw';

/** The workflow without full-line comments, so a comment never satisfies or breaks a check. */
const yaml = ciText
	.split('\n')
	.filter((line) => !line.trimStart().startsWith('#'))
	.join('\n');

/** Returns the top-level section `key:` (its line and every following line until the next top-level key). */
function topSection(text: string, key: string): string {
	const lines = text.split('\n');
	const start = lines.findIndex((l) => new RegExp(`^["']?${key}["']?:`).test(l));
	if (start === -1) return '';
	let end = start + 1;
	while (end < lines.length && !/^\S/.test(lines[end])) end++;
	return lines.slice(start, end).join('\n');
}

/** Cuts the `jobs:` section into blocks at its two-space-indented `<name>:` lines. */
function jobBlocks(text: string): Map<string, string> {
	const jobs = new Map<string, string>();
	let name: string | undefined;
	let body: string[] = [];
	for (const line of topSection(text, 'jobs').split('\n').slice(1)) {
		const header = /^ {2}([\w-]+):\s*$/.exec(line);
		if (header) {
			if (name) jobs.set(name, body.join('\n'));
			name = header[1];
			body = [line];
		} else if (name) body.push(line);
	}
	if (name) jobs.set(name, body.join('\n'));
	return jobs;
}

/** Returns the job's `if:` condition (the `if:` line at job level plus its more-indented continuation lines). */
function jobIf(block: string): string {
	const lines = block.split('\n');
	const start = lines.findIndex((l) => /^ {4}if:/.test(l));
	if (start === -1) return '';
	let end = start + 1;
	while (end < lines.length && (lines[end].trim() === '' || /^ {5,}/.test(lines[end]))) end++;
	return lines.slice(start, end).join('\n');
}

/** Returns the job's text before its `steps:` line (conditions, needs, environment, env). */
function jobHead(block: string): string {
	const index = block.search(/^ {4}steps:/m);
	return index === -1 ? block : block.slice(0, index);
}

/** Splits the job's `steps:` list into one text per step, at the `- ` lines of the steps' own indentation. */
function jobSteps(block: string): string[] {
	const index = block.search(/^ {4}steps:/m);
	if (index === -1) return [];
	const lines = block.slice(index).split('\n').slice(1);
	const first = lines.find((l) => /^\s*- /.test(l));
	if (!first) return [];
	const indent = first.length - first.trimStart().length;
	const steps: string[][] = [];
	for (const line of lines) {
		const lead = line.length - line.trimStart().length;
		if (lead === indent && line.trimStart().startsWith('- ')) steps.push([line]);
		else if (steps.length > 0) steps[steps.length - 1].push(line);
	}
	return steps.map((s) => s.join('\n'));
}

/** True if the job has `needs: check` (also `needs: [check]` or a list that holds check). */
function needsCheck(block: string): boolean {
	const head = jobHead(block);
	return /^ {4}needs:\s*\[?[^\n\]]*\bcheck\b/m.test(head) || /^ {4}needs:\s*\n\s+-\s*check\s*$/m.test(head);
}

/** True if the job runs in the GitHub Environment `name` (`environment: name` or `environment:\n  name: name`). */
function inEnvironment(block: string, name: string): boolean {
	return new RegExp(`^ {4}environment:\\s*(name:\\s*)?["']?${name}["']?\\s*$`, 'm').test(jobHead(block));
}

/** True if the condition only lets the job run on a push to main. */
function onlyOnPushToMain(condition: string): boolean {
	return /github\.event_name\s*==\s*["']push["']/.test(condition) && /github\.ref\s*==\s*["']refs\/heads\/main["']/.test(condition);
}

/** True if the condition holds the gate `vars.<name> == 'true'`. */
function hasGate(condition: string, name: string): boolean {
	return new RegExp(`vars\\.${name}\\s*==\\s*["']true["']`).test(condition);
}

/** True if the condition checks that the pull request comes from this repo (not a fork). */
function hasHeadRepoCheck(condition: string): boolean {
	return (
		/github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository/.test(condition) ||
		/github\.repository\s*==\s*github\.event\.pull_request\.head\.repo\.full_name/.test(condition) ||
		/github\.event\.pull_request\.head\.repo\.fork\s*==\s*false/.test(condition) ||
		/!\s*github\.event\.pull_request\.head\.repo\.fork/.test(condition)
	);
}

/** Returns the lines of the job that contain `needle`. */
function linesWith(block: string, needle: string): string[] {
	return block.split('\n').filter((l) => l.includes(needle));
}

const jobs = jobBlocks(yaml);

/** Returns the named job's block, failing the test if it is missing. */
function job(name: string): string {
	const block = jobs.get(name);
	expect(block, `job ${name} is missing`).toBeDefined();
	return block ?? '';
}

describe('docs/ci/ci.yml: triggers', () => {
	it('the pull_request trigger lists closed (and opened, synchronize, reopened)', () => {
		const on = topSection(yaml, 'on');
		expect(on).toMatch(/pull_request/);
		for (const type of ['opened', 'synchronize', 'reopened', 'closed']) expect(on).toMatch(new RegExp(`\\b${type}\\b`));
	});

	it('still runs on push to main', () => {
		const on = topSection(yaml, 'on');
		expect(on).toMatch(/push:/);
		expect(on).toMatch(/\bmain\b/);
	});
});

describe('docs/ci/ci.yml: the required check `check` survives the copy', () => {
	it('a job named check exists and has no needs:', () => {
		expect(jobHead(job('check'))).not.toMatch(/^ {4}needs:/m);
	});

	it("check's if: (if any) only excludes closed", () => {
		const condition = jobIf(job('check'));
		if (condition === '') return;
		expect(condition).toMatch(/closed/);
		for (const word of ['push', 'main', 'opened', 'synchronize']) expect(condition).not.toMatch(new RegExp(`\\b${word}\\b`));
	});

	it('check runs npm ci, npm run check and npx vitest run', () => {
		const block = job('check');
		expect(block).toMatch(/run:\s*npm ci\b/);
		expect(block).toMatch(/run:\s*npm run check\b/);
		expect(block).toMatch(/run:\s*npx vitest run\b/);
	});

	it('check uses no secrets', () => {
		expect(job('check')).not.toMatch(/secrets\./);
	});
});

describe('docs/ci/ci.yml: deploy deploys production', () => {
	it('deploy runs in Environment production, after check, only on push to main, with the DEPLOY_ENABLED gate', () => {
		const block = job('deploy');
		expect(inEnvironment(block, 'production')).toBe(true);
		expect(needsCheck(block)).toBe(true);
		const condition = jobIf(block);
		expect(onlyOnPushToMain(condition)).toBe(true);
		expect(hasGate(condition, 'DEPLOY_ENABLED')).toBe(true);
	});

	it('deploy applies migrations to my-stash with --remote --env production, then deploys with --env production', () => {
		const block = job('deploy');
		const migrations = linesWith(block, 'wrangler d1 migrations apply my-stash ');
		expect(migrations.length).toBe(1);
		expect(migrations[0]).toMatch(/--remote\b/);
		expect(migrations[0]).toMatch(/--env production\b/);
		const deploys = linesWith(block, 'wrangler deploy');
		expect(deploys.length).toBe(1);
		expect(deploys[0]).toMatch(/--env production\b/);
		expect(block.indexOf(migrations[0])).toBeLessThan(block.indexOf(deploys[0]));
	});

	it('deploy-staging runs in Environment staging, after check, only on push to main, with the STAGING_ENABLED gate', () => {
		const block = job('deploy-staging');
		expect(inEnvironment(block, 'staging')).toBe(true);
		expect(needsCheck(block)).toBe(true);
		const condition = jobIf(block);
		expect(onlyOnPushToMain(condition)).toBe(true);
		expect(hasGate(condition, 'STAGING_ENABLED')).toBe(true);
	});

	it('deploy-staging applies migrations to my-stash-staging and deploys, both with --env staging', () => {
		const block = job('deploy-staging');
		const migrations = linesWith(block, 'wrangler d1 migrations apply my-stash-staging');
		expect(migrations.length).toBe(1);
		expect(migrations[0]).toMatch(/--remote\b/);
		expect(migrations[0]).toMatch(/--env staging\b/);
		const deploys = linesWith(block, 'wrangler deploy');
		expect(deploys.length).toBe(1);
		expect(deploys[0]).toMatch(/--env staging\b/);
		expect(block).not.toMatch(/--env production\b/);
	});

	it('no job other than deploy names environment production', () => {
		expect(jobs.size).toBeGreaterThan(0);
		for (const [name, block] of jobs) {
			if (name === 'deploy') continue;
			expect(inEnvironment(block, 'production'), `job ${name} uses Environment production`).toBe(false);
		}
	});

	it('no wrangler deploy line lacks --env', () => {
		const deploys = linesWith(yaml, 'wrangler deploy');
		expect(deploys.length).toBeGreaterThan(0);
		for (const line of deploys) expect(line).toMatch(/--env \w+/);
	});

	it('every CLOUDFLARE_API_TOKEN sits under a step that runs npx wrangler, never npm ci', () => {
		expect(topSection(yaml, 'env')).not.toMatch(/CLOUDFLARE_API_TOKEN/);
		let found = 0;
		for (const [name, block] of jobs) {
			expect(jobHead(block), `job ${name} sets the token outside its steps`).not.toMatch(/CLOUDFLARE_API_TOKEN/);
			for (const step of jobSteps(block)) {
				if (!step.includes('CLOUDFLARE_API_TOKEN')) continue;
				found += linesWith(step, 'CLOUDFLARE_API_TOKEN').length;
				expect(step, `a step of ${name} has the token but runs no wrangler`).toMatch(/npx wrangler\b/);
				expect(step, `a step of ${name} has the token and runs npm ci`).not.toMatch(/npm ci\b/);
			}
		}
		expect(found).toBe(linesWith(yaml, 'CLOUDFLARE_API_TOKEN').length);
	});
});

describe('docs/ci/ci.yml: a preview per pull request, removed on close', () => {
	it('preview runs wrangler preview --env staging --name pr-<pull request number>', () => {
		const lines = linesWith(job('preview'), 'wrangler preview').filter((l) => !l.includes('preview delete'));
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(/--env staging\b/);
		expect(lines[0]).toMatch(/--name pr-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/);
	});

	it('preview needs check, runs in Environment preview, checks the head repo, has the STAGING_ENABLED gate and skips closed', () => {
		const block = job('preview');
		expect(needsCheck(block)).toBe(true);
		expect(inEnvironment(block, 'preview')).toBe(true);
		const condition = jobIf(block);
		expect(hasHeadRepoCheck(condition)).toBe(true);
		expect(hasGate(condition, 'STAGING_ENABLED')).toBe(true);
		expect(condition).toMatch(/github\.event\.action\s*!=\s*["']closed["']/);
	});

	it('preview-cleanup runs wrangler preview delete --env staging --name pr-<n> --skip-confirmation', () => {
		const lines = linesWith(job('preview-cleanup'), 'wrangler preview delete');
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(/--env staging\b/);
		expect(lines[0]).toMatch(/--name pr-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/);
		expect(lines[0]).toMatch(/--skip-confirmation\b/);
	});

	it('preview-cleanup runs only on closed, in Environment preview, with the STAGING_ENABLED gate', () => {
		const block = job('preview-cleanup');
		expect(inEnvironment(block, 'preview')).toBe(true);
		const condition = jobIf(block);
		expect(condition).toMatch(/github\.event\.action\s*==\s*["']closed["']/);
		expect(hasGate(condition, 'STAGING_ENABLED')).toBe(true);
	});
});

/** Returns the `preview-cleanup` step that runs `wrangler preview delete` ('' if there is none). */
function cleanupStep(): string {
	return jobSteps(job('preview-cleanup')).find((s) => s.includes('wrangler preview delete')) ?? '';
}

/** Returns the pattern of the step's `grep -qiE '<pattern>'` (or `-iqE`), or undefined if there is none. */
function notFoundPattern(step: string): string | undefined {
	return /grep\s+-(?:qiE|iqE)\s+'([^']+)'/.exec(step)?.[1];
}

/** Returns the index of the first line at or after `from` that matches `re`, or -1. */
function lineIndex(lines: string[], re: RegExp, from = 0): number {
	return lines.findIndex((l, i) => i >= from && re.test(l));
}

const grepLine = /grep\s+-(?:qiE|iqE)\s+'/;

describe('docs/ci/ci.yml: preview-cleanup treats "preview not found" as done (#26)', () => {
	const notFound = ['✘ [ERROR] Preview "pr-12" not found', 'The preview pr-12 does not exist', 'Could not find preview pr-12'];
	const otherErrors = [
		'Authentication error [code: 10000]',
		'A request to the Cloudflare API failed. Internal Server Error',
		'fetch failed',
		'Could not find a wrangler.json, wrangler.jsonc, or wrangler.toml file',
		'A request to the Cloudflare API (/accounts/abc/workers/scripts/stash-edge-staging/previews/pr-42) failed. Not Found [code: 10007]',
		'✘ [ERROR] Worker "stash-edge-staging" not found',
		'No environment found in configuration with name "staging"',
	];

	it('the delete step has a grep -qiE not-found pattern that matches the not-found wordings', () => {
		const pattern = notFoundPattern(cleanupStep());
		expect(pattern, "no grep -qiE '<pattern>' in the delete step").toBeDefined();
		const re = new RegExp(pattern ?? '(?!)', 'i');
		for (const text of notFound) expect(re.test(text), `pattern does not match: ${text}`).toBe(true);
	});

	it('the not-found pattern does not match other errors', () => {
		const pattern = notFoundPattern(cleanupStep());
		expect(pattern, "no grep -qiE '<pattern>' in the delete step").toBeDefined();
		const re = new RegExp(pattern ?? '(?!)', 'i');
		for (const text of otherErrors) expect(re.test(text), `pattern matches: ${text}`).toBe(false);
	});

	it('an else branch after the grep ends with exit 1', () => {
		const lines = cleanupStep().split('\n');
		const grep = lineIndex(lines, grepLine);
		expect(grep, 'no grep line').toBeGreaterThan(-1);
		const elseLine = lineIndex(lines, /^\s*else\s*$/, grep + 1);
		expect(elseLine, 'no else after the grep').toBeGreaterThan(grep);
		const exit = lineIndex(lines, /^\s*exit 1\s*$/, elseLine + 1);
		expect(exit, 'no exit 1 in the else branch').toBeGreaterThan(elseLine);
	});

	it('neither the step nor the job has continue-on-error', () => {
		expect(cleanupStep()).not.toBe('');
		expect(cleanupStep()).not.toMatch(/continue-on-error/);
		expect(job('preview-cleanup')).not.toMatch(/continue-on-error/);
	});

	it('no wrangler preview delete line ends in || true or || :', () => {
		const lines = linesWith(yaml, 'wrangler preview delete');
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expect(line).not.toMatch(/\|\|\s*(true|:)\s*$/);
	});

	it('the delete is checked inside if out=$(...); then', () => {
		const lines = linesWith(cleanupStep(), 'wrangler preview delete');
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(/if\s+\w+=\$\(npx wrangler preview delete/);
		expect(lines[0]).toMatch(/2>&1\)\s*;\s*then\s*$/);
	});

	it('a ::notice line follows the grep', () => {
		const lines = cleanupStep().split('\n');
		const grep = lineIndex(lines, grepLine);
		expect(grep, 'no grep line').toBeGreaterThan(-1);
		expect(lineIndex(lines, /::notice/, grep + 1), 'no ::notice after the grep').toBeGreaterThan(grep);
	});
});

describe('docs/ci/ci.yml: points to the staging reset (#26)', () => {
	it('one comment line names both Staging reset and PROGRESS.md', () => {
		const comments = ciText.split('\n').filter((l) => l.trimStart().startsWith('#'));
		expect(comments.some((l) => l.includes('Staging reset') && l.includes('PROGRESS.md'))).toBe(true);
	});
});

/**
 * T6 (#7): static checks on the `npm run eval` wiring. The eval runs in Node (its own Vitest config), never in the
 * default test run or CI, and writes a Prettier-formatted `docs/eval-report.md`.
 *
 * Files that this issue adds are read with `import.meta.glob` (eager, `?raw`), so a missing file fails its own case.
 */
import { describe, expect, it } from 'vitest';
import packageText from '../package.json?raw';
import vitestConfigText from '../vitest.config.mts?raw';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from './jsonc';

/** The new files of #7, by path relative to this file; a file not written yet is missing. */
const files = import.meta.glob<string>(
	[
		'../eval/wrangler.jsonc',
		'../eval/vitest.config.mts',
		'../eval/summary.eval.ts',
		'../eval/workflows-stub.ts',
		'../eval/tsconfig.json',
		'../docs/eval-report.md',
		// An existing file, so the sanity case below proves the glob reads files at all.
		'../docs/CHECKLIST.md',
	],
	{ query: '?raw', import: 'default', eager: true },
);

/** The text of a new file, or '' when it does not exist (the assertion names the file). */
function read(path: string): string {
	const text = files[path];
	expect(text, `${path.slice(3)} does not exist`).toEqual(expect.any(String));
	return text ?? '';
}

/** The parts of a wrangler config these tests read. */
type WranglerConfig = {
	name?: string;
	main?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	ai?: { binding?: string };
	vars?: Record<string, unknown>;
	env?: { staging?: { vars?: Record<string, unknown> } };
};

const mainConfig = parseJsonc<WranglerConfig>(wranglerText);

describe('import.meta.glob reads files (sanity check for the cases below)', () => {
	it('finds docs/CHECKLIST.md with its # Sample URLs section', () => {
		expect(read('../docs/CHECKLIST.md')).toContain('# Sample URLs');
	});
});

describe('package.json: npm run eval and npm run check', () => {
	const pkg = JSON.parse(packageText) as { scripts?: Record<string, string> };

	it('scripts.eval is vitest run --config eval/vitest.config.mts', () => {
		expect(pkg.scripts?.eval).toBe('vitest run --config eval/vitest.config.mts');
	});

	it('scripts.check type-checks the eval folder with tsc -p eval/tsconfig.json', () => {
		expect(pkg.scripts?.check).toContain('tsc -p eval/tsconfig.json');
	});

	it('scripts.check still runs the root tsc, the test tsc, eslint and prettier --check', () => {
		const check = pkg.scripts?.check ?? '';
		expect(check).toContain('tsc --noEmit');
		expect(check).toContain('tsc -p test/tsconfig.json');
		expect(check).toContain('eslint .');
		expect(check).toContain('prettier --check .');
	});
});

describe('eval/wrangler.jsonc: only the AI binding and the staging gateway', () => {
	/** Top-level keys allowed in the eval config: no other binding, no `main`, no environments. */
	const allowed = ['$schema', 'name', 'compatibility_date', 'compatibility_flags', 'ai', 'vars'];

	it('exists and has only the ai binding and vars (no other binding keys, no main)', () => {
		const config = parseJsonc<WranglerConfig>(read('../eval/wrangler.jsonc'));
		const extra = Object.keys(config).filter((key) => !allowed.includes(key));
		expect(extra, `unexpected keys: ${extra.join(', ')}`).toEqual([]);
		expect(config.main).toBeUndefined();
		expect(config.ai).toEqual({ binding: 'AI' });
	});

	it('is named stash-edge-eval and uses the compatibility date and flags of wrangler.jsonc', () => {
		const config = parseJsonc<WranglerConfig>(read('../eval/wrangler.jsonc'));
		expect(config.name).toBe('stash-edge-eval');
		expect(config.compatibility_date).toBe(mainConfig.compatibility_date);
		expect(config.compatibility_flags ?? []).toEqual(mainConfig.compatibility_flags ?? []);
	});

	it('sets only AI_GATEWAY, equal to env.staging.vars.AI_GATEWAY of wrangler.jsonc (stash-staging)', () => {
		const config = parseJsonc<WranglerConfig>(read('../eval/wrangler.jsonc'));
		expect(Object.keys(config.vars ?? {})).toEqual(['AI_GATEWAY']);
		expect(config.vars?.AI_GATEWAY).toBe(mainConfig.env?.staging?.vars?.AI_GATEWAY);
		expect(config.vars?.AI_GATEWAY).toBe('stash-staging');
	});
});

describe('eval/vitest.config.mts: a Node run of eval/*.eval.ts only', () => {
	it('includes only eval/*.eval.ts', () => {
		expect(read('../eval/vitest.config.mts')).toMatch(/include:\s*\[\s*['"]eval\/\*\.eval\.ts['"]\s*,?\s*\]/);
	});

	it('aliases cloudflare:workflows to the Node stub eval/workflows-stub.ts', () => {
		const text = read('../eval/vitest.config.mts');
		expect(text).toContain('cloudflare:workflows');
		expect(text).toContain('workflows-stub');
	});

	it('does not use the Workers pool (cloudflareTest), which cannot write host files', () => {
		expect(read('../eval/vitest.config.mts')).not.toContain('cloudflareTest');
	});

	it('eval/workflows-stub.ts exports the class NonRetryableError', () => {
		expect(read('../eval/workflows-stub.ts')).toMatch(/export\s+class\s+NonRetryableError\s+extends\s+Error/);
	});

	it('eval/tsconfig.json exists', () => {
		expect(read('../eval/tsconfig.json')).not.toBe('');
	});
});

describe('vitest.config.mts: the default test run and CI never pick up the eval', () => {
	it('does not mention eval/', () => {
		expect(vitestConfigText).not.toContain('eval/');
	});
});

describe('eval/summary.eval.ts: the runner', () => {
	it('opens the proxy with eval/wrangler.jsonc and disposes it', () => {
		const text = read('../eval/summary.eval.ts');
		expect(text).toContain('getPlatformProxy');
		expect(text).toContain('eval/wrangler.jsonc');
		expect(text).toMatch(/\.dispose\(\)|\bdispose\(\)/);
	});

	it('stops at once without a gateway (assertGateway)', () => {
		expect(read('../eval/summary.eval.ts')).toContain('assertGateway');
	});

	it("formats the report with Prettier's format and parser markdown, and writes docs/eval-report.md", () => {
		const text = read('../eval/summary.eval.ts');
		expect(text).toMatch(/\bformat\(/);
		expect(text).toMatch(/parser:\s*['"]markdown['"]/);
		expect(text).toContain('docs/eval-report.md');
	});
});

describe('docs/eval-report.md', () => {
	it('exists and has a line starting Target: 90%', () => {
		expect(read('../docs/eval-report.md')).toMatch(/^Target: 90%/m);
	});
});

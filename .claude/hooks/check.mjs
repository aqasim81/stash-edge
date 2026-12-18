// Stop hook: before Claude finishes a turn in which code changed, run types, lint, format and tests.
// If anything fails, exit 2 so Claude keeps working and fixes it. Runs once per stop (no loops).
import { execSync } from 'node:child_process';
import { readInput } from './read-input.mjs';

const input = await readInput();
if (input?.stop_hook_active) process.exit(0);

const changed = execSync('git status --porcelain -- src test migrations wrangler.jsonc public', { encoding: 'utf8' }).trim();
if (!changed) process.exit(0);

try {
	execSync('npm run check --silent', { stdio: 'pipe' });
	execSync('npx vitest run --passWithNoTests', { stdio: 'pipe' });
} catch (e) {
	const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.slice(-3000);
	console.error(`Quality gate failed. Fix this before finishing:\n${out}`);
	process.exit(2);
}

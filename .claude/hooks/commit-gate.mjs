// PreToolUse hook for Bash: code is committed only after the simplify and review steps of the ship stage.
// Commits that touch only tests, docs, plans or PROGRESS.md are allowed at any time.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readInput } from './read-input.mjs';

const input = await readInput();
const command = input?.tool_input?.command ?? '';
if (!/\bgit\s+commit\b/.test(command)) process.exit(0);

const block = (reason) => {
	console.error(`Commit gate: ${reason}`);
	process.exit(2);
};

if (/\bgit\s+add\b/.test(command)) block('stage and commit in separate commands, so the staged changes can be checked.');
if (/\bgit\s+commit\b.*\s-(a|am|-all)\b/.test(command)) block('do not use git commit -a; stage files first.');

const staged = execSync('git diff --cached --name-only', { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
const code = staged.filter((f) => /^(src\/|migrations\/|public\/|eval\/|load\/|wrangler\.jsonc$)/.test(f));
if (code.length === 0) process.exit(0);

const tree = execSync('git write-tree', { encoding: 'utf8' }).trim();
const marked = existsSync('.claude/state/reviewed-tree') ? readFileSync('.claude/state/reviewed-tree', 'utf8').trim() : '';
if (tree !== marked) {
	block(
		'code changes are committed only in the ship stage after simplify and review. Run the simplify skill and the ' +
			'reviewer subagent, then `node .claude/hooks/mark-reviewed.mjs`, then commit. (If you are in the build stage, ' +
			'do not commit code; commit only tests.)',
	);
}

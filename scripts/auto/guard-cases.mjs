// Runs every case in guard-cases.json through guard.mjs as hook JSON, as RUNNER_ISSUE=1, in a throwaway git repo on
// feat/1-safety-net (or on main for "blockOnMain"). Prints one line per case; exits with the number of failures.
/* global process, console -- a Node script; the ESLint config only declares Worker globals */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const guard = join(here, 'guard.mjs');
const cases = JSON.parse(readFileSync(join(here, 'guard-cases.json'), 'utf8'));

/** A throwaway repo whose HEAD is on the given branch. */
function repoOn(branch) {
	const dir = mkdtempSync(join(tmpdir(), 'runner-guard-'));
	execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
	return dir;
}

/** The guard's exit code for one command. */
function run(command, cwd, env = { RUNNER_ISSUE: '1', SHELL: '/bin/bash', CLAUDE_PROJECT_DIR: cwd }) {
	// A string is a Bash command; an object { tool, input } is a call to another tool. {{PROJECT}} is the repo folder.
	const fill = (text) => JSON.parse(JSON.stringify(text).replaceAll('{{PROJECT}}', cwd));
	const call = typeof command === 'string' ? { tool: 'Bash', input: { command } } : command;
	const input = JSON.stringify({ tool_name: call.tool, cwd, tool_input: fill(call.input) });
	const { PATH, HOME } = process.env;
	return spawnSync('node', [guard], { cwd, input, env: { PATH, HOME, ...env } }).status;
}

const onIssue = repoOn('feat/1-safety-net');
const onMain = repoOn('main');
const checks = [
	...cases.block.map((c) => [2, c, onIssue]),
	...cases.blockOnMain.map((c) => [2, c, onMain]),
	...cases.allow.map((c) => [0, c, onIssue]),
	...cases.blockTools.map((c) => [2, c, onIssue]),
	...cases.allowTools.map((c) => [0, c, onIssue]),
];
let failures = 0;
for (const [want, command, cwd] of checks) {
	const got = run(command, cwd);
	const label = (typeof command === 'string' ? command : `${command.tool} ${JSON.stringify(command.input)}`).replace(/\n/g, '⏎');
	if (got === want) console.log(`  ok    guard ${got} <- ${label}`);
	else {
		failures++;
		console.log(`  FAIL  guard ${got} (want ${want}) <- ${label}`);
	}
}
for (const [what, env] of [
	['without RUNNER_ISSUE', { SHELL: '/bin/bash' }],
	['under zsh', { RUNNER_ISSUE: '1', SHELL: '/bin/zsh' }],
]) {
	const got = run('git status', onIssue, env);
	if (got === 2) console.log(`  ok    guard 2 ${what}`);
	else {
		failures++;
		console.log(`  FAIL  guard ${got} ${what}`);
	}
}
process.exit(failures);

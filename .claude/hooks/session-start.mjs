// SessionStart hook: tells a fresh session where the work stands, so no session needs the previous conversation.
// Whatever this prints on stdout is added to Claude's context.
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const sh = (cmd) => {
	try {
		return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return '';
	}
};

const branch = sh('git branch --show-current');
const issue = branch.match(/^feat\/([\w+]+)-/)?.[1];
const lines = [`Branch: ${branch || '(none)'}`];

if (!issue) {
	lines.push('Not on an issue branch. Use /next-issue to find the next issue, then /plan-issue <n> in a new session.');
} else {
	lines.push(`Issue: #${issue}`);
	const plans = existsSync('docs/plans') ? readdirSync('docs/plans').filter((f) => f.startsWith(`${issue}-`)) : [];
	if (plans.length === 0) {
		lines.push('Plan: none yet. Next stage: /plan-issue ' + issue);
	} else {
		const file = `docs/plans/${plans[0]}`;
		const text = readFileSync(file, 'utf8');
		const status = text.match(/^Status:\s*(\w+)/m)?.[1] ?? 'unknown';
		const open = text.split('\n').filter((l) => /^- \[ \]/.test(l));
		const done = text.split('\n').filter((l) => /^- \[x\]/i.test(l)).length;
		lines.push(`Plan: ${file} (Status: ${status}; slices done ${done}, open ${open.length})`);
		if (open.length) lines.push('Open slices:', ...open.slice(0, 8));
		const next = status !== 'approved' ? `/plan-issue ${issue}` : open.length ? `/build-issue ${issue}` : `/ship-issue ${issue}`;
		lines.push(`Next stage: ${next}`);
	}
	const dirty = sh('git status --porcelain -- src migrations public wrangler.jsonc test');
	if (dirty) lines.push(`Uncommitted changes in code or tests: ${dirty.split('\n').length} files`);
}
console.log(['## Stash: where the work stands', ...lines].join('\n'));

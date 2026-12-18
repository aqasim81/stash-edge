// PreToolUse hook for Bash: blocks commands that change remote Cloudflare resources,
// push code, or touch secrets. Exit code 2 blocks the command and shows the reason to Claude.
import { readInput } from './read-input.mjs';

const rules = [
	[/wrangler\s+deploy/, 'Deploying is done by Ahmad. Print the command instead.'],
	[/wrangler\s+secret/, 'Secrets are set by Ahmad. Print the command instead.'],
	[/--remote\b/, 'Remote resources are changed by Ahmad. Print the command instead.'],
	[
		/wrangler\s+(d1|r2|kv|queues|vectorize|workflows)\b.*\b(create|delete)\b/,
		'Creating or deleting remote resources is done by Ahmad. Print the command instead.',
	],
	[/git\s+push\b(?!.*\bfeat\/)/, 'Only feature branches (feat/...) may be pushed: git push -u origin feat/<name>.'],
	[/git\s+push\b.*(--force|\s-f\b|\bmain\b)/, 'No force-push and no pushing to main. Ahmad merges pull requests.'],
	[/gh\s+pr\s+merge/, 'Merging is done by Ahmad after trying the preview URL.'],
	[/gh\s+(repo\s+(delete|edit)|issue\s+delete)/, 'Repository settings and deletes are done by Ahmad.'],
	[/\.dev\.vars(?!\.example)/, '.dev.vars holds secrets. Do not read or change it.'],
	[/rm\s+-rf?\s/, 'No recursive deletes. Ask Ahmad.'],
];

const input = await readInput();
const command = input?.tool_input?.command ?? '';
for (const [pattern, reason] of rules) {
	if (pattern.test(command)) {
		console.error(`Blocked by project hook: ${reason}`);
		process.exit(2);
	}
}

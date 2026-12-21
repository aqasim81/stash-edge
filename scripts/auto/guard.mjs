// PreToolUse hook used only in runner sessions (scripts/auto/runner-settings.json). For Bash it checks the command as
// below; for the file tools (Edit, Write, MultiEdit, NotebookEdit) it keeps writes inside the project or the temp
// folder and off protected paths; for Read, Grep and Glob it refuses paths and globs that reach secret files.
// MCP tools: only the docs servers and the Cloudflare MCP server. Of the Cloudflare tools, the read-only ones are
// allowed, and `execute` only as one literal request in a fixed form: GET on account paths, and POST/PUT/PATCH only
// on the resource paths plans create (D1 databases, queues, R2 buckets, KV namespaces, Vectorize indexes, AI
// Gateways); never DELETE (CLAUDE.md rule 8, automated runs). Every Cloudflare call is logged to RUNNER_AUDIT_LOG.
// It adds to .claude/hooks/guard-bash.mjs and commit-gate.mjs, which still run: a runner session must stay on the
// branch of its own issue (RUNNER_ISSUE), keep history, never merge, push elsewhere, skip hooks, change remote
// Cloudflare resources or touch the files that guard it. Hooks run in every permission mode, bypassPermissions included.
// Exit 2 blocks the call and shows the reason.
//
// Design: fail closed. Sessions run in bash (the runner sets SHELL=/bin/bash; the guard refuses any other shell),
// and one quote-aware scanner reads the command as bash would. Anything it cannot read statically is blocked:
// - $ expansion, command and process substitution, backticks, $'...', unquoted here-documents that expand;
//   the exceptions are a bare $? and "$(cat <<'EOF' ... EOF)", a literal message body;
// - globs and brace expansion in the command word, in arguments of git/gh/wrangler/npm/npx/shells, and in
//   redirection targets; `(` attached to a word; function definitions;
// - builtins that run strings or set variables: eval, exec, source, trap, alias, read, mapfile, printf -v, let,
//   hash, set -a, ...; environment variables outside a small allow-list.
// The command word must be a bare program name from PROGRAMS (no paths, so no other binary or script runs under a
// familiar name). The list is short on purpose: file work goes through Claude Code's Read, Grep, Edit and Write
// tools, and there is no cd, so every command runs from the project folder. git, gh, wrangler, npm and npx have their own allow-lists with exact option names. Words that may
// name files are normalised (//, /./, ..) and must not reach a protected path: .git, .claude, scripts/auto, .auto (the
// runner's state), .dev.vars, the guard copy, or the user's shell and git config; globs are matched part by part
// against them. Commands that only read (READ_ONLY) may read protected files, never .dev.vars. Redirections are
// parsed apart from the arguments, and their targets are checked like paths.
//
// Programs that write may only write inside the project or the temp folder: every path word and redirection target
// is resolved from the session's working folder. Options that make an allowed program run commands, read ignored
// files or reach outside (sort --compress-program, curl file:, git add -f, grep -r ., ...) are blocked.
//
// Out of scope: code the session writes and runs through the project's tools (tests via npm test, npm scripts) can
// do anything the user can. What catches them: sessions run a read-only copy of main's guard from outside the worktree, the runner hashes
// the protected files around every session, checks the branch and main after every stage, and requires branch
// protection on main (checked in preflight).
/* global process, console -- a Node script; the ESLint config only declares Worker globals */
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ISSUE = process.env.RUNNER_ISSUE ?? '';
const BRANCH_RE = new RegExp(`^feat/${ISSUE}-[\\w.+-]+$`);

/**
 * Programs a session may run, by bare name; anything else (or any path as the command word) is blocked. File work
 * (reading, searching, editing, creating, moving) goes through Claude Code's own Read, Grep, Edit and Write tools,
 * so programs that write files, run scripts or read directories on their own (sed, cp, find, diff, rg, cd, ...) are
 * not here.
 */
const PROGRAMS = new Set([
	// checked by their own rules
	'git',
	'gh',
	'npm',
	'npx',
	'wrangler',
	'node',
	'grep',
	'curl',
	'kill',
	'pkill',
	'rm',
	// read only, no options that write or recurse
	'echo',
	'printf',
	'cat',
	'head',
	'tail',
	'wc',
	'ls',
	'pwd',
	'date',
	'sleep',
	'true',
	'false',
	'test',
	'[',
	':',
	'basename',
	'dirname',
	'which',
	'lsof',
	'wait',
	// shell builtins with their own rules
	'export',
	'set',
]);
/** Programs that only read the files they are given: they may read protected files, never secrets. */
const READ_ONLY = new Set([
	'echo',
	'printf',
	'cat',
	'head',
	'tail',
	'wc',
	'ls',
	'pwd',
	'date',
	'sleep',
	'true',
	'false',
	'test',
	'[',
	':',
	'basename',
	'dirname',
	'which',
	'lsof',
	'wait',
	'grep',
]);
/** Files with secrets or tokens, which no program may name: .dev.vars and the user's credentials. */
const SECRET_RE = /\.dev\.vars|\.git-credentials|\.config\/gh(?![\w-])|\.ssh(?![\w-])|\.npmrc|\.netrc|\.wrangler\/config/;
/** Shell words that may come before a command in a segment. */
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time', 'nohup']);
/** Paths (relative to the repository) that sessions must not write, and that globs must not reach. */
const PROTECTED_PATHS = ['.git', '.github', '.mcp.json', '.claude', 'scripts/auto', '.auto', '.dev.vars'].map((p) => p.split('/'));
/** Secret paths, as glob targets: no program may glob its way to them. */
const SECRET_PATHS = ['.dev.vars', '.git-credentials', '.ssh', '.config/gh', '.npmrc', '.netrc', '.wrangler/config'].map((p) =>
	p.split('/'),
);
/** Protected text in a normalised word: anything that names these is blocked for programs that write. */
const PROTECTED_RE = [
	[/\.git(?![\w-])/, '.git (config, hooks, refs)'],
	[/\.claude(?![\w-])/, 'the Claude settings, hooks and commands'],
	[/\.github(?![\w-])/, 'the GitHub workflows (.github), which run with deploy secrets'],
	[/\.mcp\.json/, 'the MCP server list (.mcp.json), which every session loads'],
	[/scripts\/auto(?![\w-])/, 'the runner (scripts/auto)'],
	[/(^|[^\w-])\.auto(?![\w-])/, "the runner's state (.auto)"],
	[/runner-guard\./, "the runner's guard copy"],
	[
		/\.gitconfig|\.git-credentials|\.config\/(git|gh)(?![\w-])|\.ssh(?![\w-])|\.npmrc|\.netrc|\.(bash|zsh)(rc|env|_profile)|\.profile|\.zprofile|\.inputrc/,
		'shell, git or npm configuration',
	],
];
/** Environment variables a command may set; anything else (GIT_*, GH_*, PATH, NODE_OPTIONS, BASH_ENV...) is blocked. */
const ENV_ALLOWED = /^(CI|NODE_ENV|FORCE_COLOR|NO_COLOR|DEBUG|TZ|LANG|LC_[A-Z]+|TERM)$/;
/** `set` options allowed (errexit, nounset, xtrace, verbose, pipefail); -a (allexport) and the rest are blocked. */
const SET_LETTERS = /^[-+][euxv]*(o)?$/;
const SET_O_NAMES = new Set(['pipefail', 'errexit', 'nounset', 'xtrace', 'verbose']);

const GIT_ALLOWED = new Set([
	'status',
	'diff',
	'log',
	'show',
	'add',
	'rm',
	'mv',
	'restore',
	'commit',
	'push',
	'fetch',
	'switch',
	'checkout',
	'branch',
	'stash',
	'reset',
	'ls-files',
	'ls-remote',
	'rev-parse',
	'merge-base',
	'blame',
	'shortlog',
	'describe',
	'cat-file',
	'for-each-ref',
	'check-ignore',
	'write-tree',
	'rev-list',
	'show-ref',
]);
/** Long options that run programs, write elsewhere, skip hooks or rewrite; abbreviations of them are blocked too. */
const GIT_DANGEROUS = [
	'--upload-pack',
	'--receive-pack',
	'--exec',
	'--ext-diff',
	'--output',
	'--open-files-in-pager',
	'--no-verify',
	'--amend',
	'--force',
	'--force-with-lease',
	'--force-if-includes',
	'--mirror',
	'--hard',
	'--keep',
	'--merge',
	'--soft',
	'--patch',
	'--interactive',
	'--edit',
	'--no-index',
];
const PUSH_OPTS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--porcelain']);
/** git commit options; the ones in COMMIT_VALUE_OPTS take the next argument as their value. */
const COMMIT_OPTS = new Set(['-q', '--quiet', '-v', '--verbose', '--allow-empty', '-s', '--signoff', '--no-edit', '--']);
const COMMIT_VALUE_OPTS = new Set(['-m', '--message', '-F', '--file', '--cleanup']);
const GH_ALLOWED = new Set([
	'pr create',
	'pr edit',
	'pr view',
	'pr list',
	'pr status',
	'pr checks',
	'pr diff',
	'issue view',
	'issue list',
	'run list',
	'run view',
	'auth status',
]);
/** gh options that take a value (long name → short name), so their values are not read as positionals. */
const GH_VALUE_OPTS = new Map(
	Object.entries({
		'--title': '-t',
		'--body': '-b',
		'--body-file': '-F',
		'--base': '-B',
		'--head': '-H',
		'--label': '-l',
		'--assignee': '-a',
		'--reviewer': '-r',
		'--milestone': '-m',
		'--project': '-p',
		'--template': '-T',
		'--repo': '-R',
		'--add-label': '',
		'--remove-label': '',
		'--add-reviewer': '',
		'--remove-reviewer': '',
		'--add-assignee': '',
		'--remove-assignee': '',
		'--add-project': '',
		'--remove-project': '',
		'--json': '',
		'--jq': '-q',
		'--template-file': '',
		'--state': '-s',
		'--limit': '-L',
		'--search': '-S',
		'--author': '-A',
		'--hostname': '-h',
	}),
);
const GH_SHORT_VALUE = new Map([...GH_VALUE_OPTS].filter(([, s]) => s).map(([l, s]) => [s, l]));
const NPM_RUN_ALLOWED = new Set(['check', 'format', 'lint', 'test', 'dev', 'start', 'cf-typegen']);
const NPM_ALLOWED = new Set(['test', 't', 'ls', 'list', 'view', 'outdated', 'audit']);
const NPM_INSTALL = new Set(['install', 'i', 'ci', 'add']);
const NPX_ALLOWED = new Set(['vitest', 'prettier', 'eslint', 'tsc', 'wrangler']);
const NPX_OPTS = new Set(['-y', '--yes', '--no', '--no-install', '-q', '--quiet']);

class Blocked extends Error {}

// --- scanner ---------------------------------------------------------------------------------------------------------

/** The cat here-document form allowed inside $(...): "$(cat <<'EOF' ... EOF)", whose body bash never expands. */
const CAT_HEREDOC = /^\$\(\s*cat\s+<<-?\s*(['"])([A-Za-z_][\w-]*)\1[ \t]*\n/;
/** Characters that end an unquoted word. */
const WORD_END = /[\s;&|()<>]/;

/** Whether the unquoted characters of a word make bash expand it as a glob or a brace expression. */
function isGlob(unquoted) {
	return /[*?]/.test(unquoted) || /\[.*\]/.test(unquoted) || /\{.*(,|\.\.).*\}/.test(unquoted);
}

/**
 * Splits a command into segments (simple commands): { tokens: [{ text, glob }], redirects: [target] }, honouring
 * quotes, here-documents and redirections. Throws Blocked for anything whose value only the shell knows at run time.
 */
function scan(command) {
	const segments = [{ tokens: [], redirects: [] }];
	const current = () => segments[segments.length - 1];
	let token = '';
	let unquoted = '';
	let has = false;
	let quote = '';
	const pending = []; // here-documents whose bodies start at the next newline: { delim, quoted }
	const end = () => {
		if (has) current().tokens.push({ text: token, glob: isGlob(unquoted) });
		token = '';
		unquoted = '';
		has = false;
	};
	const split = () => {
		end();
		if (current().tokens.length || current().redirects.length) segments.push({ tokens: [], redirects: [] });
	};
	/** Consumes the bodies of pending here-documents, starting after the newline at index i; returns the new index. */
	const bodies = (i) => {
		let at = i + 1;
		while (pending.length) {
			const { delim, quoted } = pending.shift();
			const rest = command.slice(at).split('\n');
			const n = rest.findIndex((line) => line.replace(/^\t+/, '') === delim);
			if (n < 0) throw new Blocked(`here-document without its ${delim} line`);
			const body = rest.slice(0, n).join('\n');
			if (!quoted && /[$`]/.test(body))
				throw new Blocked(`an unquoted here-document with $ or backticks expands them; quote the delimiter: <<'${delim}'`);
			at += rest.slice(0, n + 1).join('\n').length + 1;
		}
		return at - 1;
	};
	/** Handles a $ at index i outside single quotes; returns the index of the last character consumed. */
	const dollar = (i) => {
		const next = command[i + 1];
		if (next === undefined || /[\s"]/.test(next)) {
			token += '$';
			has = true;
			return i;
		}
		if (next === '?') {
			token += '$?';
			has = true;
			return i + 1;
		}
		const m = command.slice(i).match(CAT_HEREDOC);
		if (m) {
			const lines = command.slice(i + m[0].length).split('\n');
			const n = lines.findIndex((line) => line.trim() === m[2]);
			if (n >= 0) {
				const after = i + m[0].length + lines.slice(0, n + 1).join('\n').length;
				const close = command.slice(after).match(/^\s*\)/);
				if (close) {
					token += '<message>';
					has = true;
					return after + close[0].length - 1;
				}
			}
		}
		throw new Blocked('$ expansion or command substitution: write values literally (long text: "$(cat <<\'EOF\' ... EOF)" or a file)');
	};
	/** Reads a redirection target word starting at index i (after blanks); returns [text, index of its last char]. */
	const target = (i) => {
		let j = i;
		while (command[j] === ' ' || command[j] === '\t') j++;
		let text = '';
		let raw = '';
		let q = '';
		for (; j < command.length; j++) {
			const c = command[j];
			if (q) {
				if (c === q) q = '';
				else if (q === '"' && /[$`\\]/.test(c)) throw new Blocked('a redirection target the guard cannot read');
				else text += c;
			} else if (c === "'" || c === '"') q = c;
			else if (WORD_END.test(c)) break;
			else if (/[$`\\]/.test(c)) throw new Blocked('a redirection target the guard cannot read');
			else {
				text += c;
				raw += c;
			}
		}
		if (q) throw new Blocked('unbalanced quotes');
		if (!text) throw new Blocked('a redirection without a target');
		if (isGlob(raw) || raw.startsWith('~')) throw new Blocked('a glob or ~ in a redirection target: name the file');
		return [text, j - 1];
	};

	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = '';
			else token += c;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = '';
			else if (c === '\\' && '$`"\\\n'.includes(command[i + 1] ?? '')) token += command[++i];
			else if (c === '`') throw new Blocked('backticks');
			else if (c === '$') i = dollar(i);
			else token += c;
			continue;
		}
		const next = command[i + 1];
		if (c === "'" || c === '"') {
			quote = c;
			has = true;
		} else if (c === '\\') {
			if (next === '\n') i++;
			else if (i + 1 < command.length) {
				token += command[++i];
				has = true;
			}
		} else if (c === '`') {
			throw new Blocked('backticks');
		} else if (c === '$') {
			i = dollar(i);
		} else if (c === '#' && !has) {
			while (i + 1 < command.length && command[i + 1] !== '\n') i++;
		} else if ((c === '<' || c === '>') && next === '(') {
			throw new Blocked('process substitution');
		} else if (c === '<' && next === '<' && command[i + 2] === '<') {
			// Here-string: its word is data for stdin, not a path.
			end();
			i = target(i + 3)[1];
		} else if (c === '<' && next === '<') {
			end();
			let j = i + 2;
			if (command[j] === '-') j++;
			while (command[j] === ' ' || command[j] === '\t') j++;
			const m = command.slice(j).match(/^(['"]?)([A-Za-z_][\w-]*)\1|^\\([A-Za-z_][\w-]*)/);
			if (!m) throw new Blocked('a here-document delimiter the guard cannot read');
			pending.push({ delim: m[2] ?? m[3], quoted: Boolean(m[1] || m[3]) });
			i = j + m[0].length - 1;
		} else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
			// A redirection: [n]> >> >| < <> >&n <&n &> &>>. A bare number right before it is the file descriptor.
			if (/^\d+$/.test(token) && token === unquoted) {
				token = '';
				unquoted = '';
				has = false;
			}
			end();
			let j = i + 1;
			if (c === '&') j++; // &>
			if (command[j] === '>' || command[j] === '|' || (c === '<' && command[j] === '>')) j++;
			if (command[j] === '&' && c !== '&') {
				const fd = command.slice(j + 1).match(/^(\d+|-)(?![^\s;&|()<>])/);
				if (fd) {
					i = j + fd[0].length;
					continue;
				}
				j++;
			}
			const [text, last] = target(j);
			current().redirects.push(text);
			i = last;
		} else if (c === '\n') {
			split();
			if (pending.length) i = bodies(i);
		} else if (c === ' ' || c === '\t') {
			end();
		} else if (c === '(' && has) {
			throw new Blocked('`(` attached to a word (function definitions, glob qualifiers)');
		} else if (';&|()'.includes(c)) {
			if (c === '(' && /^\s*\)/.test(command.slice(i + 1)) && current().tokens.length) throw new Blocked('defining shell functions');
			split();
		} else {
			token += c;
			unquoted += c;
			has = true;
		}
	}
	if (quote) throw new Blocked('unbalanced quotes');
	if (pending.length) throw new Blocked('here-document without its body');
	end();
	return segments.filter((seg) => seg.tokens.length || seg.redirects.length);
}

// --- program rules ---------------------------------------------------------------------------------------------------

/** Throws unless the branch name belongs to this run's issue. */
function ownBranch(name, what) {
	if (!BRANCH_RE.test(name ?? '')) throw new Blocked(`${what}: only branches feat/${ISSUE}-* are allowed`);
}

/** The branch HEAD is on, or '' when it cannot be read. */
function currentBranch() {
	try {
		return execSync('git branch --show-current', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return '';
	}
}

/** Allows git commit only with known options: a message, quiet, sign-off; never -a, -n, --amend or --no-verify. */
function checkCommit(rest) {
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === '--') break;
		if (!a.startsWith('-')) continue; // paths
		const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
		if (COMMIT_VALUE_OPTS.has(name)) {
			if (!a.includes('=')) i++;
		} else if (/^-[mF]./.test(a)) {
			// -m<message> or -F<file>: the rest of the word is the value.
		} else if (!COMMIT_OPTS.has(a)) {
			throw new Blocked(`git commit option ${a} is not allowed (only -m, -F, -q, -v, -s, --allow-empty)`);
		}
	}
	ownBranch(currentBranch(), 'git commit (HEAD is not on the issue branch)');
}

/** Allows git only in forms that stay on the issue branch and keep history. */
function checkGit(args) {
	if (args[0] === '--no-pager') args = args.slice(1);
	if (args[0]?.startsWith('-')) throw new Blocked(`git global option ${args[0]}`);
	const [sub, ...rest] = args;
	if (!sub) return;
	if (!GIT_ALLOWED.has(sub)) throw new Blocked(`git ${sub} is not allowed in a runner session`);
	for (const a of rest) {
		const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
		if (name.startsWith('--') && name.length >= 4 && GIT_DANGEROUS.some((d) => d.startsWith(name))) {
			throw new Blocked(`git ${sub} ${name} (or an abbreviation of a blocked option)`);
		}
		if (a === '-O') throw new Blocked(`git ${sub} -O (runs a pager program)`);
	}
	const positional = rest.filter((a) => !a.startsWith('-'));
	if (sub === 'push') {
		const badOpts = rest.filter((a) => a.startsWith('-') && !PUSH_OPTS.has(a));
		if (badOpts.length || positional.length !== 2 || positional[0] !== 'origin')
			throw new Blocked(`only \`git push -u origin feat/${ISSUE}-<name>\` is allowed`);
		ownBranch(positional[1], 'git push');
	} else if (sub === 'commit') {
		checkCommit(rest);
	} else if (sub === 'reset') {
		const dash = rest.indexOf('--');
		const before = dash >= 0 ? rest.slice(0, dash) : rest;
		if (before.some((a) => !['-q', '--quiet', 'HEAD'].includes(a)))
			throw new Blocked('git reset may only unstage files (`git restore --staged <path>`)');
	} else if (sub === 'fetch') {
		if (
			rest.some((a) => a.startsWith('-') && !['-q', '--quiet', '-p', '--prune'].includes(a)) ||
			positional.some((a) => a.includes(':')) ||
			positional.length > 2 ||
			(positional[0] && positional[0] !== 'origin')
		) {
			throw new Blocked('git fetch: only `git fetch [origin [<branch>]]`');
		}
	} else if (sub === 'ls-remote') {
		if (
			rest.some((a) => a.startsWith('-') && !['--heads', '--tags', '--refs', '-q', '--quiet'].includes(a)) ||
			(positional[0] && positional[0] !== 'origin')
		) {
			throw new Blocked('git ls-remote: only `git ls-remote origin [<refs>]`');
		}
	} else if (sub === 'switch') {
		if (rest.some((a) => a.startsWith('-') && !['-c', '--create', '-q', '--quiet'].includes(a)))
			throw new Blocked('git switch with force or detach options');
		if (positional.length !== 1) throw new Blocked('git switch needs exactly one branch name');
		ownBranch(positional[0], 'git switch');
	} else if (sub === 'checkout') {
		const dash = rest.indexOf('--');
		// `git checkout [<ref>] -- <paths>` only restores files; it does not move HEAD.
		if (dash >= 0 && dash < rest.length - 1 && !rest.slice(0, dash).some((a) => a.startsWith('-'))) return;
		if (rest.some((a) => a.startsWith('-') && !['-b', '-q', '--quiet'].includes(a)))
			throw new Blocked('git checkout with force or detach options');
		if (positional.length !== 1) throw new Blocked('git checkout may only switch to the issue branch or restore paths after --');
		ownBranch(positional[0], 'git checkout');
	} else if (sub === 'add') {
		if (rest.some((a) => /^-[a-zA-Z]*f/.test(a))) throw new Blocked('git add -f (adds ignored files such as .dev.vars)');
	} else if (sub === 'stash') {
		if (rest[0] === 'branch') throw new Blocked('git stash branch (creates and switches branches)');
		if (rest.some((a) => a === '--all' || /^-[a-zA-Z]*a/.test(a)))
			throw new Blocked('git stash --all (stashes ignored files such as .dev.vars)');
	} else if (sub === 'branch') {
		const listing = ['--list', '-l', '-a', '-r', '--all', '--contains', '--merged', '--no-merged', '--show-current', '-v', '-vv'];
		if (rest.some((a) => a.startsWith('-') && !listing.includes(a))) throw new Blocked('changing branches');
		if (positional.length && !rest.some((a) => listing.includes(a))) positional.forEach((name) => ownBranch(name, 'git branch'));
	}
}

/** Parses gh arguments into options ([name, value]) and positionals, knowing which options take a value. */
function ghParse(args) {
	const options = [];
	const positionals = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--') {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (a.startsWith('--')) {
			const [name, value] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
			if (GH_VALUE_OPTS.has(name) && value === undefined) options.push([name, args[++i] ?? '']);
			else options.push([name, value ?? true]);
		} else if (/^-./.test(a)) {
			// A cluster of short flags (-fw); the first one that takes a value takes the rest of the word, or the next word.
			for (let k = 1; k < a.length; k++) {
				const long = GH_SHORT_VALUE.get(`-${a[k]}`);
				if (!long) {
					options.push([`-${a[k]}`, true]);
					continue;
				}
				options.push([long, k + 1 < a.length ? a.slice(k + 1) : (args[++i] ?? '')]);
				break;
			}
		} else {
			positionals.push(a);
		}
	}
	return { options, positionals };
}

/** Allows gh only for reading and for this branch's own pull request, in this repository. */
function checkGh(args) {
	const { options, positionals } = ghParse(args);
	const pair = positionals.slice(0, 2).join(' ');
	if (!GH_ALLOWED.has(pair)) throw new Blocked(`gh ${pair} is not allowed in a runner session`);
	const opt = (name) => options.find(([n]) => n === name)?.[1];
	if (opt('--repo') !== undefined) throw new Blocked('gh --repo: only this repository');
	if (opt('--hostname') !== undefined && pair !== 'auth status') throw new Blocked('gh --hostname');
	// In `gh auth status`, -t means --show-token (elsewhere it is --title), so look at the raw words.
	if (pair === 'auth status' && args.some((a) => a.startsWith('--show-token') || /^-[a-zA-Z]*t/.test(a)))
		throw new Blocked('gh auth status --show-token');
	const targets = positionals.slice(2);
	if (pair === 'pr create') {
		if (opt('--base') !== undefined && opt('--base') !== 'main') throw new Blocked('pull requests go into main');
		if (opt('--head') !== undefined) ownBranch(opt('--head'), 'gh pr create --head');
		if (targets.length) throw new Blocked('gh pr create takes no positional arguments');
	} else if (pair === 'pr edit') {
		if (opt('--base') !== undefined) throw new Blocked('changing the base branch of a pull request');
		if (targets.length > 1) throw new Blocked('gh pr edit: one pull request at a time');
		ownBranch(targets[0] ?? currentBranch(), 'gh pr edit (only the issue branch’s pull request)');
	}
}

/** Allows wrangler only for local work: types, dev, and --local D1 migrations/execute, KV keys and R2 objects. */
function checkWrangler(args) {
	if (args.length === 1 && ['--version', '-v', '--help', '-h'].includes(args[0])) return;
	if (args.some((a) => /^--(x-)?remote/.test(a))) throw new Blocked('wrangler --remote or remote bindings (rule 8)');
	const words = args.filter((a) => !a.startsWith('-'));
	const local = args.includes('--local');
	const config = join(projectDir(), 'wrangler.jsonc');
	if (words[0] === 'dev' && existsSync(config) && /"(remote|experimental_remote)"\s*:\s*true/.test(readFileSync(config, 'utf8'))) {
		throw new Blocked('wrangler dev with remote bindings in wrangler.jsonc (rule 8)');
	}
	const ok =
		['types', 'dev', 'whoami'].includes(words[0]) ||
		(words[0] === 'd1' && local && (words[1] === 'execute' || (words[1] === 'migrations' && ['apply', 'list'].includes(words[2])))) ||
		(words[0] === 'kv' && local && words[1] === 'key') ||
		(words[0] === 'r2' && local && words[1] === 'object');
	if (!ok) throw new Blocked(`wrangler ${words.slice(0, 3).join(' ')} is not allowed: only types, dev and --local commands (rule 8)`);
}

/**
 * Keeps Vitest on the project's own test config: another config, root or project (such as `eval/`, whose run calls
 * remote Workers AI with Ahmad's login) is refused, through npx and through `npm test --` alike.
 */
function checkVitest(args) {
	const bad = args.find((a) => /^(-c|-r|--config|--root|--dir|--project|--workspace)(=|$)/.test(a) || /^-[a-z]*[cr]$/.test(a));
	if (bad) throw new Blocked(`vitest ${bad}: only the project's own test config (npm run eval is Ahmad's manual step)`);
	const evalPath = args.find((a) => /(^|[/=])eval\//.test(normalise(a)));
	if (evalPath) throw new Blocked(`vitest ${evalPath}: the eval runs only by hand (it calls remote Workers AI)`);
}

/** Allows npx only for the project's tools, without npx's own shell options. */
function checkNpx(args) {
	const at = args.findIndex((a) => !a.startsWith('-'));
	if (at < 0) throw new Blocked('npx without a tool');
	const bad = args.slice(0, at).find((a) => !NPX_OPTS.has(a));
	if (bad) throw new Blocked(`npx option ${bad} is not allowed (it can run other commands)`);
	const name = args[at].replace(/(.)@[^/]*$/, '$1');
	if (!NPX_ALLOWED.has(name)) throw new Blocked(`npx ${args[at]} is not allowed in a runner session`);
	if (name === 'wrangler') checkWrangler(args.slice(at + 1));
	if (name === 'vitest') checkVitest(args.slice(at + 1));
}

/** Allows npm only for the project's scripts, and installs without install scripts. */
function checkNpm(args) {
	if (args.some((a) => a.startsWith('--script-shell') || a.startsWith('--node-options')))
		throw new Blocked('npm option that runs another program');
	if (args.some((a) => /^(--prefix|--dir|-C|--workspace|-w|--global|-g)(=|$)/.test(a)))
		throw new Blocked('npm in another folder or globally');
	if (args.some((a) => /^--(userconfig|globalconfig)/.test(a))) throw new Blocked('npm with another config file');
	if (args.includes('fix')) throw new Blocked('npm audit fix installs packages with their install scripts');
	const [sub, script] = args.filter((a) => !a.startsWith('-'));
	if (sub === 'test' || sub === 't' || ((sub === 'run' || sub === 'run-script') && script === 'test')) checkVitest(args);
	if ((sub === 'run' || sub === 'run-script') && NPM_RUN_ALLOWED.has(script)) return;
	if (NPM_ALLOWED.has(sub)) return;
	if (NPM_INSTALL.has(sub)) {
		if (args.includes('--ignore-scripts')) return;
		throw new Blocked('npm install/ci needs --ignore-scripts (install scripts run outside the guard)');
	}
	throw new Blocked(`npm ${[sub, script].filter(Boolean).join(' ')} is not allowed in a runner session`);
}

/**
 * Normalises a word as a path for the checks: lower-cases it (the Mac disk ignores case, so .GIT/config is
 * .git/config), collapses //, /./ and resolves .. (text glued in front stays, which only helps).
 */
function normalise(word) {
	const out = [];
	for (const part of word.toLowerCase().split('/')) {
		if (part === '.' && out.length) continue;
		if (part === '' && out.length && out[out.length - 1] === '') continue;
		if (part === '..' && out.length && !['', '..', '.'].includes(out[out.length - 1])) out.pop();
		else out.push(part);
	}
	return out.join('/');
}

/** A path and its real path (symlinks resolved), when it exists. */
function bothForms(path) {
	try {
		return [path, realpathSync(path)];
	} catch {
		return [path];
	}
}

/** The working folder of the command, and the folders a session may write to: the project and the temp folders. */
const CWD = { dir: process.cwd() };
/** The project folder (CLAUDE_PROJECT_DIR, or the working folder). */
const projectDir = () => process.env.CLAUDE_PROJECT_DIR || CWD.dir;
/** Whether an absolute path lies inside one of the given folders (in either form). */
function insideAny(abs, dirs) {
	return dirs.flatMap(bothForms).some((d) => abs === d || abs.startsWith(`${d.replace(/\/$/, '')}/`));
}

/** Throws if a word a writing program gets resolves outside the project and the temp folders. */
function checkWriteTarget(word) {
	const values = [word, ...(word.match(/=(.*)$/)?.slice(1) ?? [])];
	for (const v of values) {
		if (v.startsWith('~')) throw new Blocked(`${word}: ~ (write inside the project or /tmp)`);
		if (/^\/dev\/(null|stdout|stderr|fd\/\d+)$/.test(v)) continue;
		if (v.startsWith('-') && v === word) continue;
		const abs = resolve(CWD.dir, v);
		if (!insideAny(abs, [projectDir(), '/tmp', '/private/tmp', process.env.TMPDIR].filter(Boolean))) {
			throw new Blocked(`${word}: outside the project and the temp folder`);
		}
	}
}

/** Throws if a word reaches a protected path (.dev.vars always; the rest, and leaving the project, for writers). */
function checkPath(word, readOnly) {
	const n = normalise(word);
	if (SECRET_RE.test(n)) throw new Blocked(`${word}: secrets or credentials`);
	if (/--no-verify\b/.test(n)) throw new Blocked('--no-verify skips the hooks');
	if (readOnly) return;
	for (const [re, what] of PROTECTED_RE) if (re.test(n)) throw new Blocked(`${word}: touching ${what}`);
	checkWriteTarget(word);
}

/** Whether a word names the whole project (., .., the project folder), which recursive readers must not get. */
function isProjectRoot(word) {
	const abs = resolve(CWD.dir, word);
	return !insideAny(abs, [projectDir()]) || bothForms(projectDir()).includes(abs) || bothForms(CWD.dir).includes(abs);
}

/**
 * Allows grep with short options only (long ones can be abbreviated and include -d recurse and --file), and -r only
 * over named folders inside the project, never the project itself, which holds ignored files such as .dev.vars.
 */
function checkGrep(args) {
	const flags = 'nivcEFwlLoqrRhHsx';
	const withValue = 'eABCm';
	let explicit = false;
	let recursive = false;
	const positional = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--') {
			positional.push(...args.slice(i + 1));
			break;
		}
		if (a.startsWith('--')) throw new Blocked(`grep ${a}: only short options (-n -i -v -c -E -F -w -l -o -q -r -A -B -C -m -e)`);
		if (!/^-./.test(a)) {
			positional.push(a);
			continue;
		}
		for (let k = 1; k < a.length; k++) {
			if (withValue.includes(a[k])) {
				if (a[k] === 'e') explicit = true;
				if (k + 1 === a.length) i++;
				break;
			}
			if (!flags.includes(a[k])) throw new Blocked(`grep -${a[k]} is not allowed`);
			if (a[k] === 'r' || a[k] === 'R') recursive = true;
		}
	}
	const files = explicit ? positional : positional.slice(1);
	if (recursive && (!files.length || files.some(isProjectRoot))) {
		throw new Blocked('grep -r over the whole project or outside it: name a folder such as src (or use the Grep tool)');
	}
}

/** Allows curl only to the local dev server, without curl's own globbing, output files, formats or config. */
function checkCurl(args) {
	const values = new Set([
		'-X',
		'--request',
		'-H',
		'--header',
		'-d',
		'--data',
		'--data-raw',
		'--data-binary',
		'--json',
		'-m',
		'--max-time',
		'-A',
		'--user-agent',
	]);
	const flags = /^-[sSivf]+$|^--(silent|show-error|include|verbose|fail|globoff)$/;
	let urls = 0;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (values.has(a)) {
			i++;
			continue;
		}
		if (/^-[XHdmA]./.test(a) && !/^-[sSivf]+$/.test(a)) continue; // a short option with its value attached
		if (a.startsWith('-')) {
			if (!flags.test(a)) throw new Blocked(`curl option ${a} is not allowed (only -s -S -i -v -f -X -H -d --json -m)`);
			continue;
		}
		if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s[\]{}]*)?$/.test(a)) {
			throw new Blocked(`curl ${a}: only http://localhost or http://127.0.0.1 URLs, without [ ] { }`);
		}
		urls++;
	}
	if (!urls) throw new Blocked('curl needs a http://localhost URL');
}

/** A matcher for one glob path part: [ and { match anything; * and ? never match a leading dot, as in bash. */
function partMatcher(part) {
	if (/[[{]/.test(part)) return () => true;
	const re = new RegExp(
		`^${part
			.replace(/[.+^$()|\\]/g, '\\$&')
			.replace(/\*/g, '.*')
			.replace(/\?/g, '.')}$`,
	);
	return (name) => (name.startsWith('.') && !part.startsWith('.') ? false : re.test(name));
}

/** Throws if a glob word could expand to a protected path, from any starting folder. */
function checkGlob(word, readOnly) {
	const parts = normalise(word)
		.split('/')
		.filter((p) => p && p !== '..' && p !== '.');
	const targets = readOnly ? SECRET_PATHS : [...PROTECTED_PATHS, ...SECRET_PATHS];
	for (let start = 0; start < parts.length; start++) {
		const rest = parts.slice(start).map(partMatcher);
		for (const target of targets) {
			const n = Math.min(rest.length, target.length);
			if (target.slice(0, n).every((name, i) => rest[i](name))) {
				throw new Blocked(`the glob ${word} could reach ${target.join('/')}: name the files`);
			}
		}
	}
}

/** Drops the message values of git commit -m/--message, so text in a message is not read as a path. */
function pathWords(program, args) {
	if (program !== 'git' && program !== 'gh') return args;
	const out = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (['-m', '--message', '-t', '--title', '-b', '--body'].includes(a)) i++;
		else if (!/^(-m.|--message=|--title=|--body=)/.test(a)) out.push(a);
	}
	return out;
}

/**
 * Allows `rm [-f] <one file>` under src/, test/, public/ or docs/ of the project: a session can remove a file it made
 * by mistake (it can already overwrite those files with Write). No other options, no globs, no .., one path only.
 */
function checkRm(args, argTokens) {
	if (argTokens.some((t) => t.glob)) throw new Blocked('rm: no globs or braces; name one file');
	const paths = args[0] === '-f' ? args.slice(1) : args;
	if (paths.length !== 1 || paths[0].startsWith('-')) throw new Blocked('rm: only `rm [-f] <one file>`');
	const p = paths[0];
	if (p.split('/').includes('..') || p.endsWith('/')) throw new Blocked(`rm ${p}: no .. and no folders`);
	const rel = relative(projectDir(), resolve(CWD.dir, p));
	if (!/^(src|test|public|docs)\/[^/]/.test(rel) || rel.startsWith('..')) {
		throw new Blocked(`rm ${p}: only files under src/, test/, public/ or docs/`);
	}
}

/** Checks `set`: only errexit, nounset, xtrace, verbose and pipefail; never allexport (-a). */
function checkSet(args) {
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--') return;
		const m = a.match(SET_LETTERS);
		if (!m || a.length < 2) throw new Blocked(`set ${a} (only -e, -u, -x, -v, -o pipefail)`);
		// -o (alone or last in a cluster such as -euo) takes the option name as the next argument.
		if (m[1] && !SET_O_NAMES.has(args[++i])) throw new Blocked(`set ${a} ${args[i] ?? ''}`);
	}
}

/** Checks one simple command. */
function checkSegment({ tokens, redirects }) {
	const words = tokens.map((t) => t.text);
	for (const r of redirects) checkPath(r, false);
	let k = 0;
	const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
	for (;;) {
		const t = words[k];
		if (t === undefined) {
			if (words.includes('env')) throw new Blocked('env without a command prints the environment');
			return;
		}
		const env = t.match(assignment);
		if (env) {
			if (!ENV_ALLOWED.test(env[1])) throw new Blocked(`setting ${env[1]}`);
			checkPath(t.slice(env[0].length), false);
			k++;
		} else if (KEYWORDS.has(t)) {
			k++;
		} else if (t === 'env') {
			k++;
			if (words[k]?.startsWith('-')) throw new Blocked(`env ${words[k]}`);
		} else if (t === 'timeout') {
			k++;
			while (words[k]?.startsWith('-')) k++;
			k++; // the duration
		} else break;
	}
	if (tokens[k].glob) throw new Blocked('a glob or brace expression in the command word: name the program');
	const program = words[k];
	if (!PROGRAMS.has(program)) {
		throw new Blocked(
			program.includes('/')
				? `${program}: run programs by their bare name`
				: `${program} is not on the runner's list of programs (for files use the Read, Grep, Edit and Write tools)`,
		);
	}
	const args = words.slice(k + 1);
	const argTokens = tokens.slice(k + 1);
	const readOnly = READ_ONLY.has(program);
	const markReviewed = program === 'node' && args.length === 1 && args[0] === '.claude/hooks/mark-reviewed.mjs';
	if (!markReviewed) for (const w of pathWords(program, args)) checkPath(w, readOnly);
	for (const t of argTokens) if (t.glob) checkGlob(t.text, readOnly);
	if (program === 'node' && !markReviewed && !(args.length === 1 && ['--version', '-v'].includes(args[0]))) {
		throw new Blocked('node runs only .claude/hooks/mark-reviewed.mjs (use npm and npx for the project tools)');
	}
	if (program === 'export') {
		// Only `export NAME=value` with an allowed name: options such as -f or -n, and bare names, are blocked.
		for (const a of args) {
			const name = a.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
			if (!name || !ENV_ALLOWED.test(name)) throw new Blocked(`export ${a}: only export NAME=value for ${ENV_ALLOWED}`);
		}
		return;
	}
	if (program === 'set') return checkSet(args);
	if (program === 'rm') return checkRm(args, argTokens);
	if (program === 'printf' && args.some((a) => /^-v/.test(a))) throw new Blocked('printf -v (sets variables)');
	if (program === 'grep') checkGrep(args);
	if (program === 'curl') checkCurl(args);
	if (program === 'pkill' && !(args.length === 2 && args[0] === '-f' && /^(wrangler|workerd)( dev)?$/.test(args[1]))) {
		throw new Blocked('pkill: only `pkill -f wrangler` or `pkill -f workerd`');
	}
	if (program === 'kill' && !args.every((a) => /^(-(TERM|INT|KILL|9|15))?$|^\d+$/.test(a))) throw new Blocked('kill: only process numbers');
	if (['git', 'gh', 'npm', 'npx', 'wrangler'].includes(program) && argTokens.some((t) => t.glob)) {
		throw new Blocked(`a glob or brace expression in the arguments of ${program}: list the paths`);
	}
	if (program === 'git') checkGit(args);
	else if (program === 'gh') checkGh(args);
	else if (program === 'wrangler') checkWrangler(args);
	else if (program === 'npm') checkNpm(args);
	else if (program === 'npx') checkNpx(args);
}

/** Checks a whole shell command string; throws Blocked with the reason. */
function check(command) {
	for (const seg of scan(command)) checkSegment(seg);
}

/** Whether a file glob (as ripgrep and the Glob tool read it: * matches dot files too) could match a secret file. */
function globReachesSecret(glob) {
	// Placeholders first, so the regex text they turn into is not rewritten again: \u0001 any text, \u0002 any folders.
	const pattern = glob
		.replace(/\*\*\//g, '\u0002')
		.replace(/\[[^\]]*\]|\{[^}]*\}|\*+/g, '\u0001')
		.replace(/[.+^$()|\\?]/g, (c) => (c === '?' ? '.' : `\\${c}`))
		.replaceAll('\u0001', '.*')
		.replaceAll('\u0002', '(?:.*/)?');
	const re = new RegExp(`(^|/)${pattern}$`, 'i');
	return ['.dev.vars', '.git-credentials', '.npmrc', '.netrc', '.ssh/x', '.config/gh/x', '.wrangler/config/x'].some((name) =>
		re.test(name),
	);
}

/**
 * Checks one tool call. Bash commands get the full check. The file tools may write only inside the project or the
 * temp folder and never to protected paths; the reading tools may not name or glob a secret file.
 */
function checkTool(tool, toolInput) {
	if (tool.startsWith('mcp__')) return checkMcpTool(tool, toolInput);
	if (tool === 'Bash') {
		if (typeof toolInput.command !== 'string') throw new Blocked('no command to check');
		return check(toolInput.command);
	}
	if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
		const file = toolInput.file_path ?? toolInput.notebook_path;
		if (typeof file !== 'string') throw new Blocked(`${tool} without a file path`);
		return checkPath(file, false);
	}
	if (['Read', 'Grep', 'Glob'].includes(tool)) {
		for (const key of ['file_path', 'path', 'pattern', 'glob']) {
			const value = toolInput[key];
			if (typeof value !== 'string') continue;
			if (SECRET_RE.test(normalise(value))) throw new Blocked(`${tool} ${value}: secrets or credentials`);
			if (key === 'glob' || (tool === 'Glob' && key === 'pattern')) {
				if (value.includes('\\')) throw new Blocked(`${tool} ${value}: backslashes in a glob`);
				if (globReachesSecret(value)) throw new Blocked(`${tool} ${value}: the glob could reach .dev.vars or credentials`);
			}
		}
	}
}

/** Cloudflare MCP tools that only read: allowed as they are. d1_studio and dns_records refuse writes themselves. */
const CF_READ_TOOLS = new Set(['search', 'docs', 'whoami', 'workers_diagram', 'd1_studio', 'dns_records']);
/**
 * `execute` runs JavaScript the guard cannot run, so it is checked against an allowlist, not a blocklist: the code
 * must be exactly one request in this form, and nothing else (no variables, no second statement, no calls):
 *   async () => cloudflare.request({ method: "POST", path: `/accounts/${accountId}/r2/buckets`, body: { ... } })
 * - method: a literal GET, POST, PUT or PATCH (never DELETE);
 * - path: a literal string; the only expression allowed in it is ${accountId};
 * - query and body: plain object literals with no calls, no expressions and no template strings.
 * GET may read any account path outside CF_PATH_BLOCKED; writes are allowed only under CF_WRITE_PATHS.
 */
const CF_REQUEST_RE =
	/^\s*async\s*\(\s*\)\s*=>\s*\{?\s*(?:return\s+)?(?:await\s+)?cloudflare\.request\(\s*\{\s*method\s*:\s*(['"])(GET|POST|PUT|PATCH)\1\s*,\s*path\s*:\s*(?:"([^"`$\\+]*)"|'([^'`$\\+]*)'|`((?:[^`$\\+]|\$\{accountId\})*)`)\s*((?:,\s*(?:query|body)\s*:\s*[{[][\w\s"':,.\-/@{}[\]]*)*)\s*,?\s*\}\s*\)\s*;?\s*\}?\s*$/;
/** Account paths (after /accounts/<account>) that sessions may create or change: the resources plans name. */
const CF_WRITE_PATHS = [
	/^\/d1\/database\/?$/,
	/^\/queues(\/[\w-]+\/consumers)?\/?$/,
	/^\/r2\/buckets(\/[\w.-]+\/cors)?\/?$/,
	/^\/storage\/kv\/namespaces\/?$/,
	/^\/vectorize\/v2\/indexes(\/[\w-]+\/metadata_index\/create)?\/?$/,
	/^\/ai-gateway\/gateways(\/[\w-]+)?\/?$/,
];
/** Paths no request may name, not even a GET. */
const CF_PATH_BLOCKED = [
	[
		/secret|token|api[_-]?key|credential|password|\/members|\/roles|\/memberships|\/user\b|\/users\b/i,
		'secrets, tokens, members or the user account',
	],
	[/\/subscriptions|\/billing|\/registrar/i, 'billing, subscriptions or domain registration'],
	[/\/d1\/database\/[^/]*\/(query|raw|import|export|time_travel)/i, 'SQL on a remote D1 database (migrations run in CI)'],
];

/** d1_studio refuses writes itself; the guard also allows only one read-only statement per query, as a second check. */
function checkD1Studio(toolInput) {
	const queries = [toolInput.sql, ...(Array.isArray(toolInput.steps) ? toolInput.steps.map((s) => s?.sql) : [])];
	for (const sql of queries) {
		if (sql === undefined) continue;
		if (typeof sql !== 'string') throw new Blocked('d1_studio: sql must be text');
		const one = sql.trim().replace(/;$/, '');
		if (
			one.includes(';') ||
			/\b(insert|update|delete|replace|create|drop|alter|attach|detach|vacuum|reindex|upsert)\b/i.test(one) ||
			!/^(select|values|explain|pragma\s+(table_info|table_list|index_list|foreign_key_list)\b)/i.test(one)
		)
			throw new Blocked('d1_studio: only one read-only statement (SELECT, VALUES, EXPLAIN, schema PRAGMA; no write keywords)');
	}
}

/** Checks a Cloudflare MCP call (mcp__plugin_cloudflare_cloudflare__<name>). */
function checkCloudflareTool(name, toolInput) {
	if (name === 'd1_studio') return checkD1Studio(toolInput);
	if (CF_READ_TOOLS.has(name)) return;
	if (name !== 'execute') throw new Blocked(`Cloudflare MCP tool ${name} is not allowed in runner sessions`);
	const code = toolInput.code;
	if (typeof code !== 'string') throw new Blocked('Cloudflare execute without code');
	const m = CF_REQUEST_RE.exec(code);
	if (!m)
		throw new Blocked(
			'Cloudflare execute: the code must be one request written as async () => cloudflare.request({ method: "POST", path: `/accounts/${accountId}/...`, body: { ... } }), with literal values only',
		);
	if (/delete/i.test(code)) throw new Blocked('Cloudflare execute: the word delete (deleting is never allowed)');
	const [, , method, dq, sq, tpl, rest_options] = m;
	if (/\b(method|path)\b/.test(rest_options ?? ''))
		throw new Blocked('Cloudflare execute: method or path inside query or body (each may appear once, first)');
	// The options must stay inside the request object: brackets outside strings never close more than they open.
	let depth = 0;
	for (const ch of (rest_options ?? '').replace(/"[^"]*"|'[^']*'/g, '""')) {
		if (ch === '{' || ch === '[') depth++;
		if (ch === '}' || ch === ']') depth--;
		if (depth < 0) throw new Blocked('Cloudflare execute: the options close the request object early');
	}
	if (depth !== 0) throw new Blocked('Cloudflare execute: unbalanced brackets in the options');
	// At the top level of the options only `query` and `body` may appear.
	let top = (rest_options ?? '').replace(/"[^"]*"|'[^']*'/g, '""');
	while (/[{[][^{}[\]]*[}\]]/.test(top)) top = top.replace(/[{[][^{}[\]]*[}\]]/g, 'V');
	if (!/^(\s*,\s*(query|body)\s*:\s*V)*\s*$/.test(top))
		throw new Blocked('Cloudflare execute: only query and body may follow method and path');
	const path = (dq ?? sq ?? tpl ?? '').replaceAll('${accountId}', 'ACCOUNT');
	if (!/^[A-Za-z0-9_\-./]+$/.test(path) || /\.\.|\/\/|(^|\/)\.(\/|$)/.test(path))
		throw new Blocked(`Cloudflare execute: path ${path} is not a plain path (letters, digits, - _ . / only; no . or .. segments)`);
	for (const [re, why] of CF_PATH_BLOCKED) if (re.test(path)) throw new Blocked(`Cloudflare execute: ${why}`);
	const account = /^\/accounts\/(ACCOUNT|[0-9a-f]{32})(\/.*)?$/.exec(path);
	if (method === 'GET') {
		if (account || path === '/accounts') return;
		throw new Blocked(`Cloudflare execute: GET ${path} is outside /accounts/<account>`);
	}
	const rest = account?.[2] ?? '';
	if (!account || !CF_WRITE_PATHS.some((re) => re.test(rest)))
		throw new Blocked(`Cloudflare execute: ${method} ${path} is not a resource sessions may create or change (see CF_WRITE_PATHS)`);
}

/** Checks an MCP tool call: the project's docs servers and the Cloudflare MCP server only. */
function checkMcpTool(tool, toolInput) {
	if (/^mcp__cloudflare-docs__[a-z0-9-]+(_[a-z0-9-]+)*$|^mcp__plugin_cloudflare_cloudflare__docs$/.test(tool)) return;
	const cf = /^mcp__plugin_cloudflare_cloudflare__(\w+)$/.exec(tool);
	if (!cf) throw new Blocked(`MCP tool ${tool} is not allowed in runner sessions`);
	checkCloudflareTool(cf[1], toolInput);
}

/** Appends one Cloudflare MCP call and the guard's verdict to the runner's audit log (RUNNER_AUDIT_LOG), if set. */
function auditCloudflare(tool, toolInput, verdict) {
	const log = process.env.RUNNER_AUDIT_LOG;
	if (!log || !tool.startsWith('mcp__plugin_cloudflare_cloudflare__')) return;
	const line = {
		time: new Date().toISOString(),
		issue: ISSUE,
		tool: tool.replace('mcp__plugin_cloudflare_cloudflare__', ''),
		verdict,
		input: toolInput,
	};
	appendFileSync(log, `${JSON.stringify(line)}\n`);
}

/** Reads the hook JSON from stdin. */
async function readStdin() {
	let raw = '';
	for await (const chunk of process.stdin) raw += chunk;
	return JSON.parse(raw);
}

try {
	if (!/^\d+$/.test(ISSUE)) throw new Blocked('RUNNER_ISSUE is not set; this guard only runs inside scripts/auto/run_issue.sh');
	if (!/(^|\/)bash$/.test(process.env.SHELL ?? ''))
		throw new Blocked(`the session shell must be bash (SHELL=${process.env.SHELL ?? ''}); the guard reads commands as bash`);
	const input = await readStdin();
	if (typeof input?.cwd === 'string' && input.cwd.startsWith('/')) CWD.dir = input.cwd;
	const tool = input?.tool_name ?? 'Bash';
	try {
		checkTool(tool, input?.tool_input ?? {});
	} catch (e) {
		auditCloudflare(tool, input?.tool_input ?? {}, `blocked: ${e instanceof Error ? e.message : String(e)}`);
		throw e;
	}
	auditCloudflare(tool, input?.tool_input ?? {}, 'allowed');
} catch (e) {
	// Fail closed: a crash, bad input or a rule hit all block the call.
	const reason = e instanceof Blocked ? e.message : `guard error (${e instanceof Error ? e.message : String(e)})`;
	console.error(`Blocked by runner guard: ${reason}. If you cannot continue without it, stop and end with a line "BLOCKED: <reason>".`);
	process.exit(2);
}

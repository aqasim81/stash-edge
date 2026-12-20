/** A small JSONC scanner for config files read with `?raw` (comments and trailing commas, strings kept intact). */

/** Returns the index just after the `"..."` string that starts at `start` (backslash escapes skipped). */
export function endOfString(text: string, start: number): number {
	let i = start + 1;
	while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
	return i + 1;
}

/** Drops `//` and `/* *\/` comments outside strings; strings are copied unchanged. */
export function stripComments(text: string): string {
	let out = '';
	let i = 0;
	while (i < text.length) {
		if (text[i] === '"') {
			const end = endOfString(text, i);
			out += text.slice(i, end);
			i = end;
		} else if (text.startsWith('//', i)) {
			const end = text.indexOf('\n', i);
			i = end === -1 ? text.length : end;
		} else if (text.startsWith('/*', i)) {
			const end = text.indexOf('*/', i + 2);
			i = end === -1 ? text.length : end + 2;
		} else {
			out += text[i];
			i++;
		}
	}
	return out;
}

/** Drops trailing commas (a `,` followed by whitespace and `]` or `}`) outside strings. */
export function stripTrailingCommas(text: string): string {
	let out = '';
	let i = 0;
	while (i < text.length) {
		if (text[i] === '"') {
			const end = endOfString(text, i);
			out += text.slice(i, end);
			i = end;
			continue;
		}
		if (text[i] === ',' && /^\s*[\]}]/.test(text.slice(i + 1))) {
			i++;
			continue;
		}
		out += text[i];
		i++;
	}
	return out;
}

/** Parses JSONC: comments first, then trailing commas, then `JSON.parse`. The caller names the shape it expects. */
export function parseJsonc<T = unknown>(text: string): T {
	return JSON.parse(stripTrailingCommas(stripComments(text))) as T;
}

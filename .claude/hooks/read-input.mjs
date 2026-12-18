/** Reads the JSON that Claude Code sends to a hook on stdin. */
export async function readInput() {
	let raw = '';
	for await (const chunk of process.stdin) raw += chunk;
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

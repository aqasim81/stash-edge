// PostToolUse hook for Edit/Write: runs Prettier on the file Claude just changed.
import { execFileSync } from 'node:child_process';
import { readInput } from './read-input.mjs';

const input = await readInput();
const file = input?.tool_input?.file_path;
if (file && /\.(ts|mts|js|mjs|json|jsonc|md|html|css|sql)$/.test(file) && !file.includes('node_modules')) {
	try {
		execFileSync('npx', ['prettier', '--write', '--ignore-unknown', file], { stdio: 'ignore' });
	} catch {
		// Formatting is best effort; npm run check will catch anything left.
	}
}

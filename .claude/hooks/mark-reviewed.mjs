// Records that the currently staged changes were simplified and reviewed, for the commit gate.
// Run it in the ship stage after the reviewer says READY TO COMMIT, and again after staging any later change.
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const tree = execSync('git write-tree', { encoding: 'utf8' }).trim();
mkdirSync('.claude/state', { recursive: true });
writeFileSync('.claude/state/reviewed-tree', tree);
console.log(`Marked staged tree ${tree.slice(0, 10)} as reviewed.`);

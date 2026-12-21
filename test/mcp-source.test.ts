import { describe, expect, it } from 'vitest';
import mcpSource from '../src/mcp.ts?raw';

describe('src/mcp.ts uses the stateless Agents SDK handler (#9)', () => {
	it('imports createMcpHandler from agents/mcp/server', () => {
		expect(mcpSource).toMatch(/import\s*\{[^}]*\bcreateMcpHandler\b[^}]*\}\s*from\s*['"]agents\/mcp\/server['"]/);
	});

	it('does not use the deprecated McpAgent', () => {
		expect(mcpSource).not.toContain('McpAgent');
	});
});

/** Reads a source file as text; a missing file rejects, so only the case that needs it fails. */
async function source(name: 'owner' | 'authorize' | 'mcp' | 'live' | 'agent'): Promise<string> {
	const loaders: Record<string, () => Promise<{ default: string }>> = {
		owner: () => import('../src/owner.ts?raw'),
		authorize: () => import('../src/authorize.ts?raw'),
		mcp: () => import('../src/mcp.ts?raw'),
		live: () => import('../src/live.ts?raw'),
		agent: () => import('../src/agent.ts?raw'),
	};
	return (await loaders[name]()).default;
}

/** The names a file imports from `./owner`. */
function importsFromOwner(text: string): string[] {
	const match = /import\s*\{([^}]*)\}\s*from\s*['"]\.\/owner['"]/.exec(text);
	return match ? match[1].split(',').map((name) => name.trim()) : [];
}

describe('OWNER lives in src/owner.ts (#41)', () => {
	it("src/owner.ts exports OWNER = 'owner'", async () => {
		const owner = await import('../src/owner');
		expect(owner.OWNER).toBe('owner');
		expect(await source('owner')).toMatch(/export\s+const\s+OWNER\s*=\s*['"]owner['"]/);
	});

	it.each(['authorize', 'mcp', 'live', 'agent'] as const)('src/%s.ts imports OWNER from ./owner', async (name) => {
		expect(importsFromOwner(await source(name))).toContain('OWNER');
	});

	it.each(['authorize', 'mcp'] as const)('src/%s.ts does not import from ./agent', async (name) => {
		expect(await source(name)).not.toMatch(/from\s*['"]\.\/agent['"]/);
	});

	it('src/agent.ts does not define or re-export OWNER', async () => {
		const agent = await source('agent');
		expect(agent).not.toMatch(/export\s+const\s+OWNER\b/);
		expect(agent).not.toMatch(/export\s*\{[^}]*\bOWNER\b[^}]*\}/);
	});
});

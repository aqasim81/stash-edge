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

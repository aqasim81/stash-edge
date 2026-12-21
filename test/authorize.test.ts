import { describe, expect, it } from 'vitest';
import { grantedScopes, passwordMatches } from '../src/authorize';

describe('grantedScopes (#9): always stash, plus offline_access when asked, nothing else', () => {
	it('gives [stash] for no requested scope', () => {
		expect(grantedScopes([])).toEqual(['stash']);
	});

	it('gives [stash] for [stash]', () => {
		expect(grantedScopes(['stash'])).toEqual(['stash']);
	});

	it('gives [stash, offline_access] for [offline_access, other] (other is dropped)', () => {
		expect(grantedScopes(['offline_access', 'other'])).toEqual(['stash', 'offline_access']);
	});

	it('never repeats stash', () => {
		expect(grantedScopes(['stash', 'stash', 'offline_access'])).toEqual(['stash', 'offline_access']);
	});
});

describe('passwordMatches (#9): constant-time compare of SHA-256 digests', () => {
	it('is true for equal passwords', async () => {
		expect(await passwordMatches('correct horse battery staple', 'correct horse battery staple')).toBe(true);
	});

	it('is false for different passwords of the same length', async () => {
		expect(await passwordMatches('correct horse battery stapla', 'correct horse battery staple')).toBe(false);
	});

	it('is false for different lengths (a prefix of the password)', async () => {
		expect(await passwordMatches('correct horse', 'correct horse battery staple')).toBe(false);
	});

	it('is false for an empty password', async () => {
		expect(await passwordMatches('', 'correct horse battery staple')).toBe(false);
	});
});

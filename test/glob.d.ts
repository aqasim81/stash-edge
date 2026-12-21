// Vite's `import.meta.glob` (eager, `?raw`): a file that does not exist is simply missing from the result, so a test
// on a file that is not written yet fails on its own instead of failing the whole test file at import time.
// No imports here, so this stays a global declaration that merges into `ImportMeta`.
interface ImportMeta {
	glob<T = unknown>(
		pattern: string | string[],
		options: { query?: string; import?: string; eager: true; base?: string },
	): Record<string, T>;
}

// Vite's `?raw` import gives a file's text. No imports here, so this stays a global (wildcard) declaration.
declare module '*?raw' {
	const content: string;
	export default content;
}

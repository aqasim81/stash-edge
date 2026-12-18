// ESLint finds likely bugs; Prettier (below) handles layout. eslint-config-prettier stops the two from arguing.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
	{ ignores: ['node_modules', '.wrangler', 'worker-configuration.d.ts', 'public', '.claude'] },
	js.configs.recommended,
	// Rules that use TypeScript's type information, so they catch bugs like a method passed without ().
	...tseslint.configs.recommendedTypeChecked,
	{ languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
	// Config files are not part of tsconfig.json, so check them without types.
	{ files: ['**/*.mjs', '**/*.mts', '**/*.js'], ...tseslint.configs.disableTypeChecked },
	prettier,
	{
		rules: {
			// Allow unused arguments that start with _ (for example _ctx).
			'@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
		},
	},
);

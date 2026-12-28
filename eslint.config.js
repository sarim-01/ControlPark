import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import angular from 'angular-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/.angular/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'anpr/**',
      'ml/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    // Scoped to source files: the Angular processor turns inline templates into virtual `.html`
    // files, and a TypeScript rule applied to one of those asks for type information that a
    // template parser cannot provide.
    files: ['**/*.ts', '**/*.js', '**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      // noUncheckedIndexedAccess makes every index access `T | undefined`; a `!` after an
      // explicit bounds check is the intended escape hatch, so the assertion is allowed.
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      eqeqeq: ['error', 'always'],
      'no-console': 'warn',
    },
  },
  {
    // Command-line tools and the demo runner: their output *is* the product, and a site operator
    // reads it in a terminal, not in a log aggregator.
    files: ['apps/server/src/cli/**/*.ts', 'apps/server/src/demo/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    // The booth. Angular's own rules on the TypeScript, plus the accessibility rules on templates
    // below — a booth is operated by tired people on a touch screen, and a missing label or an
    // unreachable control is an operational defect, not a style preference.
    files: ['apps/booth/src/**/*.ts'],
    extends: [...angular.configs.tsRecommended],
    processor: angular.processInlineTemplates,
    rules: {
      '@angular-eslint/directive-selector': [
        'error',
        { type: 'attribute', prefix: 'app', style: 'camelCase' },
      ],
      '@angular-eslint/component-selector': [
        'error',
        { type: 'element', prefix: 'app', style: 'kebab-case' },
      ],
      // Angular's `output()` returns an emitter; the rule's "no void generic" complaint does not
      // apply to component outputs, which genuinely emit nothing.
      '@typescript-eslint/no-invalid-void-type': 'off',
    },
  },
  {
    // Templates, including the inline ones extracted by the processor above.
    files: ['apps/booth/**/*.html'],
    extends: [...angular.configs.templateRecommended, ...angular.configs.templateAccessibility],
  },
  {
    // The bootstrap entry point: if the application fails to start there is no application left to
    // report it in, so the console is the only place the message can go.
    files: ['apps/booth/src/main.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    // Playwright fixtures declare their dependencies by destructuring; `{}` means "none", and it
    // is the framework's own idiom rather than an oversight.
    files: ['apps/booth/e2e/**/*.ts'],
    rules: { 'no-empty-pattern': 'off' },
  },
);

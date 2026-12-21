import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    printWidth: 140,
    singleQuote: true,
    trailingComma: 'none',
    arrowParens: 'avoid',
    sortImports: false,
    sortPackageJson: false,
    ignorePatterns: ['pnpm-lock.yaml', '**/*.md', 'references/**', '.bench-local/**', 'release/**']
  },
  lint: {
    options: { typeAware: true, typeCheck: true },
    ignorePatterns: ['references/**', '.bench-local/**', 'release/**'],
    plugins: ['unicorn', 'oxc'],
    categories: { correctness: 'error' },
    rules: {
      'array-callback-return': ['error', { checkForEach: true, allowVoid: true }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-case-declarations': 'error',
      'no-cond-assign': ['error', 'always'],
      'no-constructor-return': 'error',
      'no-fallthrough': 'error',
      'no-inner-declarations': 'error',
      'no-label-var': 'error',
      'no-redeclare': 'error',
      'no-return-assign': ['error', 'always'],
      'no-self-compare': 'error',
      'oxc/misrefactored-assign-op': 'error'
    },
    overrides: [
      {
        // These parsers and assertions deliberately match forbidden control characters.
        files: ['src/value.mjs', 'integrations/shell.mjs', 'test/product-skills-cli.test.mjs'],
        rules: { 'no-control-regex': 'off' }
      },
      {
        // Terminal width ranges include combining marks and variation selectors as individual code points.
        files: ['integrations/limits.mjs'],
        rules: { 'no-misleading-character-class': 'off' }
      },
      {
        // Cleanup failures must propagate even when an operation already failed.
        files: ['src/store.mjs', 'bench/apps.mjs'],
        rules: { 'no-unsafe-finally': 'off' }
      }
    ]
  },
  staged: {
    '*.{js,cjs,mjs,json,jsonc,css,toml,yaml,yml}': 'vp check --fix --no-error-on-unmatched-pattern'
  }
});

import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', '.wrangler/', 'artifacts/', 'worker-configuration.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ['scripts/**/*.mjs', '*.config.ts', '*.config.js', 'test/unit/**/*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/client/**/*.ts'],
    languageOptions: { globals: globals.browser },
  },
  {
    // The server game loop is forbidden (brief rule 3): no timers anywhere in Worker code.
    files: ['src/worker/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'setInterval', message: 'No server game loop: timers stop hibernation.' },
        { name: 'setTimeout', message: 'No server game loop: timers stop hibernation.' },
      ],
      'no-restricted-properties': [
        'error',
        { property: 'setAlarm', message: 'No alarms in channel objects (brief rule 3).' },
      ],
    },
  },
);

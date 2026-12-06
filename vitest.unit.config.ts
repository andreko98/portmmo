import { defineConfig } from 'vitest/config';

// Plain Node tests: game formula, content, i18n and static checks on the source.
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
  },
});

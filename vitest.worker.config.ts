import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Integration tests inside workerd with the production config (wrangler.jsonc): real D1, real
// Durable Objects, no dev clock. Tests that need time to pass inject a clock into handle().
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            SESSION_KEYS:
              'k2:test-current-key-0123456789abcdef0123 k1:test-older-key-0123456789abcdef01234',
            CHANNEL_CAP: '2',
          },
        },
      }),
    ],
    test: {
      include: ['test/worker/**/*.test.ts'],
      setupFiles: ['./test/worker/apply-migrations.ts'],
    },
  };
});

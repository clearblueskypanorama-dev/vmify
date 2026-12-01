import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Test the sources, not a stale `dist/`. Without this, editing `packages/core/src`
    // and running vitest would silently exercise the last build output.
    alias: {
      '@vmify/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
    reporters: ['verbose'],
  },
});

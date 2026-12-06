import { defineConfig } from 'vite';

// The client is a static page served by Workers static assets (free, no Worker invocation).
export default defineConfig({
  root: 'src/client',
  build: {
    outDir: '../../dist/client',
    emptyOutDir: true,
    // No polyfill: the page targets current browsers and ships no third-party code.
    modulePreload: { polyfill: false },
  },
});

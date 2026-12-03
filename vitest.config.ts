import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `vercel build` mirrors the repo into .vercel/output/static, which would otherwise
    // make vitest collect every test file a second time.
    exclude: ['node_modules/**', '.vercel/**', '_cloudflare/**'],
  },
});

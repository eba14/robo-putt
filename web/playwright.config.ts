import { defineConfig } from '@playwright/test';

// Auto-starts `vite` for the e2e suite (tests/e2e/) so `npm run test:e2e`
// is self-contained -- reuses an already-running dev server if one's up
// (this project's own dev workflow), otherwise starts one and tears it
// down after.
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  fullyParallel: false, // each spec drives its own full round -- not worth parallelizing against one dev server
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:5173',
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 30_000,
  },
});

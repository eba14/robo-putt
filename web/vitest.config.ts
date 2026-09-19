import { defineConfig } from 'vitest/config';

// Unit + physics tests only -- tests/e2e uses @playwright/test's own
// runner (npm run test:e2e), not Vitest; without this exclusion Vitest's
// default *.spec.ts pattern would also pick up round.spec.ts and fail
// trying to run Playwright's `test`/`expect` under Vitest.
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/physics/**/*.test.ts'],
  },
});

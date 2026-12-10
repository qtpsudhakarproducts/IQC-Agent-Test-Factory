import { defineConfig, devices } from '@playwright/test';

// ATF runs Playwright once per agent and sets these variables.
// The app is started once by ATF (environment.start in atf.config.yaml), so there is no webServer here.
const outputDir = process.env.ATF_OUTPUT_DIR || 'test-results';
const jsonReport = process.env.ATF_JSON_REPORT || 'test-results/report.json';

export default defineConfig({
  testDir: './agents',
  testMatch: '**/internal/tests/**/*.spec.ts',
  outputDir,
  fullyParallel: true,
  timeout: Number(process.env.ATF_TEST_TIMEOUT || 30_000),
  retries: Number(process.env.ATF_RETRIES || 0), // ATF sets this from flaky.retries
  reporter: [['json', { outputFile: jsonReport }], ['list']],
  use: {
    baseURL: process.env.ATF_BASE_URL || 'http://localhost:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});

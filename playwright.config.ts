import { defineConfig, devices } from '@playwright/test';

const FIXTURE_PORT = 4321;
const WEB_PORT = 4173;

/** End-to-end tests of the web page, against the production build and the planted-problems fixture. */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: `http://127.0.0.1:${WEB_PORT}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile-chrome', use: { ...devices['Pixel 7'] } },
  ],
  webServer: [
    {
      command: 'npm run fixture',
      url: `http://127.0.0.1:${FIXTURE_PORT}/robots.txt`,
      env: { PORT: String(FIXTURE_PORT) },
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `npm run build:web && npx vite preview --port ${WEB_PORT} --strictPort --host 127.0.0.1`,
      url: `http://127.0.0.1:${WEB_PORT}`,
      timeout: 120_000,
      reuseExistingServer: !process.env.CI,
      // The fixture is on localhost, which the guard refuses; trust exactly its address and port for these tests.
      env: { SWEEPER_TRUSTED: `127.0.0.1:${FIXTURE_PORT},::1:${FIXTURE_PORT}`, SWEEPER_LIMIT: '1000', SWEEPER_CONCURRENCY: '6' },
    },
  ],
});

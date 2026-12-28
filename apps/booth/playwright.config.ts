import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests for the ControlPark booth.
 *
 * There is no `webServer` here on purpose: each test starts its own site server (see
 * `e2e/site-fixture.ts`) with its own database, its own device key and its own port. That is what
 * lets a test genuinely kill the server, point the printer at a dead port, or start a site with no
 * ANPR at all — the degraded states this phase exists to get right — instead of asserting against a
 * mock of them.
 *
 * The booth must be built first; the fixture says so plainly if it is not.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // A parking booth runs one action at a time; so do these tests, and each carries a real server,
  // a real SQLite file with synchronous=FULL and a real Chromium.
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: process.env['CI'] ? 1 : 2,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    // The booth marks its operator-facing elements with `data-test`, which reads better in a
    // template than `data-testid` and keeps the attribute obviously non-functional.
    testIdAttribute: 'data-test',
    // The kiosk target: a touch monitor on the site box.
    ...devices['Desktop Chrome'],
    viewport: { width: 1366, height: 768 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
  },
  projects: [
    {
      name: 'booth',
      testIgnore: ['**/degraded.spec.ts'],
    },
    {
      // A site whose printer is configured but unreachable and whose ANPR never starts.
      name: 'degraded',
      testMatch: '**/degraded.spec.ts',
      metadata: { deadPrinter: true },
    },
  ],
});

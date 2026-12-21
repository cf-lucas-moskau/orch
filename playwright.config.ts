// The phone tests (npm run test:phone, docs/cockpit.md On the phone): the cockpit in WebKit as an iPhone 15 and an
// iPhone SE (touch, mobile viewport), and in Chrome at desktop size to prove the desktop page did not change. Each spec
// starts its own cockpit on a temporary orch folder (test/fixtures/cockpit-server.ts). Screenshots of every phone
// screen go to test-results/phone/, for review before a report.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'test/phone',
  outputDir: 'test-results/phone-run',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 2,
  reporter: [['list']],
  // The offline worker (src/sw.js, tested in test/install.test.ts) would hide the page's requests from page.route.
  use: { serviceWorkers: 'block' },
  projects: [
    { name: 'iPhone 15', use: { ...devices['iPhone 15'] }, testIgnore: /desktop\.spec/ },
    { name: 'iPhone SE', use: { ...devices['iPhone SE (3rd gen)'] }, testIgnore: /desktop\.spec/ },
    // Google Chrome as installed: no extra browser download for the desktop check.
    { name: 'desktop', use: { channel: 'chrome', viewport: { width: 1440, height: 900 } }, testMatch: /desktop\.spec/ },
  ],
});

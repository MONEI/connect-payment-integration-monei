import { defineConfig, devices } from '@playwright/test';
import { profiles } from './scripts/api.mjs';

export default defineConfig({
  testDir: './specs',
  workers: 1,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 25_000 },
  outputDir: 'test-results',
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:18300',
    // Requests and the storefront URL carry short-lived authentication material.
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: Object.entries(profiles).map(([name, { processorUrl }]) => ({
    name,
    ...(name === 'hosted'
      ? { grep: /@hosted\b/ }
      : { grepInvert: name === 'sale' ? /@(?:auth|hosted)\b/ : /@(?:sale|hosted)\b/ }),
    metadata: { processorUrl },
    use: { ...devices['Desktop Chrome'] },
  })),
});

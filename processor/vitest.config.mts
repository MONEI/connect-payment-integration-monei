import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      MONEI_API_KEY: 'pk_test_key',
      MONEI_ACCOUNT_ID: '12345678-1234-4123-8123-123456789012',
    },
    include: ['./test/**/*.spec.ts'],
    clearMocks: false,
    mockReset: false,
    restoreMocks: false,
  },
});

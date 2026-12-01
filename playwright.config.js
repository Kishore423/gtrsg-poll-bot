const { defineConfig } = require('@playwright/test');

const previewPort = 4322;
const previewBaseURL = `http://127.0.0.1:${previewPort}`;
const requestedProjects = process.argv.flatMap((argument, index) => {
  if (argument.startsWith('--project=')) return [argument.slice('--project='.length)];
  return argument === '--project' ? [process.argv[index + 1]] : [];
});
const startPreview = requestedProjects.length === 0 || requestedProjects.includes('local');
const bypassSecret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

module.exports = defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium',
    headless: true,
    trace: 'retain-on-failure',
    ...(process.env.E2E_CHROMIUM_EXECUTABLE_PATH ? {
      launchOptions: { executablePath: process.env.E2E_CHROMIUM_EXECUTABLE_PATH },
    } : {}),
  },
  projects: [
    {
      name: 'local',
      testMatch: '**/local/*.spec.js',
      use: { baseURL: previewBaseURL },
    },
    {
      name: 'smoke',
      testMatch: '**/smoke/*.spec.js',
      use: {
        baseURL: process.env.E2E_BASE_URL,
        ...(bypassSecret ? { extraHTTPHeaders: { 'x-vercel-protection-bypass': bypassSecret } } : {}),
      },
    },
  ],
  ...(startPreview ? {
    webServer: {
      command: 'node scripts/dev-ui-preview.js',
      url: `${previewBaseURL}/api/auth-config`,
      env: { PORT: String(previewPort) },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
  } : {}),
});

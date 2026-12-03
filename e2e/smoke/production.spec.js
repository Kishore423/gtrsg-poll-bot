const { test, expect } = require('@playwright/test');

if (!process.env.E2E_BASE_URL) {
  throw new Error('E2E_BASE_URL is required for the smoke project.');
}

test.beforeEach(async ({ page }) => {
  // Page navigation may load assets, but no smoke test may issue a mutation.
  await page.route('**/*', (route) => {
    if (!['GET', 'HEAD'].includes(route.request().method())) return route.abort();
    if (new URL(route.request().url()).origin !== new URL(process.env.E2E_BASE_URL).origin) {
      return route.fulfill({ status: 204, body: '' });
    }
    return route.continue();
  });
});

for (const pathname of ['/', '/admin', '/polls.html', '/deployments.html']) {
  test(`${pathname} renders Telegram sign-in`, async ({ page }) => {
    const response = await page.goto(pathname);
    expect(response?.status()).toBe(200);
    const dialog = page.locator('#auth-overlay [role="dialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(dialog.locator('#telegram-identifier')).toBeVisible();
  });
}

test('theme CSS and Telegram auth configuration are served', async ({ request }) => {
  const css = await request.get('/theme.css');
  expect(css.status()).toBe(200);
  expect(css.headers()['content-type']).toContain('text/css');
  expect((await css.text()).length).toBeGreaterThan(0);

  const config = await request.get('/api/auth-config');
  expect(config.status()).toBe(200);
  await expect(config).toBeOK();
  expect(await config.json()).toMatchObject({ required: true, provider: 'telegram' });
});

test('unauthenticated identity and management GETs are rejected', async ({ request }) => {
  for (const pathname of ['/api/me', '/api/telegram-groups']) {
    const response = await request.get(pathname);
    expect([401, 403], `${pathname} must reject unauthenticated GET`).toContain(response.status());
  }
});

test('this release can reach PostgreSQL and execute its required functions', async ({ request }) => {
  const token = process.env.RELEASE_READINESS_TOKEN;
  expect(Boolean(token), 'smoke requires the staged deployment credential').toBe(true);
  const response = await request.get('/api/release-readiness', {
    headers: { Authorization: `Bearer ${token}` },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(204);
});

test('unauthenticated scheduler GET is rejected before any work', async ({ request }) => {
  // src/server.js invokes cronGuard before repairDedicatedBotWebhookDrift or
  // any scheduler work. src/app.js requires CRON_SECRET when auth is enabled.
  const response = await request.get('/api/cron/scheduler');
  expect([401, 403]).toContain(response.status());
});

const { test, expect } = require('@playwright/test');
const { stat } = require('node:fs/promises');

test.beforeEach(async ({ context }) => {
  // The preview needs only its loopback server. Fulfill remote font requests
  // locally so this test never depends on, or calls, an external service.
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === 'http://127.0.0.1:4322') return route.continue();
    return route.fulfill({ status: 204, body: '' });
  });
});

async function selectPreviewGroup(page) {
  await page.goto('/');
  const userSearch = page.locator('#admin-managed-user-search');
  await expect(userSearch).toBeVisible();
  await userSearch.fill('Preview Admin - @preview_admin');
  const group = page.locator('#managed-group-list .managed-group-row', {
    hasText: 'Preview operations group',
  });
  await expect(group).toBeVisible();
  return group;
}

test('Home loads without console errors and lists the managed preview group', async ({ page }) => {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));

  await selectPreviewGroup(page);
  await expect(page.locator('#managed-groups-section')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a managed group offers each workflow and shows its seeded template shift', async ({ page }) => {
  const group = await selectPreviewGroup(page);
  await group.click();

  const dialog = page.locator('#group-action-dialog [role="dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-group-workflow="template"]')).toContainText('Weekly default template');
  await expect(dialog.locator('[data-group-workflow="skip"]')).toContainText('Skip days');
  await expect(dialog.locator('[data-group-workflow="custom"]')).toContainText('Custom poll');

  await dialog.locator('[data-group-workflow="template"]').click();
  await expect(page.locator('#managed-schedule-section')).toBeVisible();
  await expect(page.locator('#weekly-shift-editor .shift-row [name="shift_label"]'))
    .toHaveValue('0800-1700');
});

test('Polls page renders its filters', async ({ page }) => {
  await page.goto('/polls.html');
  await expect(page.getByRole('heading', { name: 'Polls', exact: true })).toBeVisible();
  await expect(page.locator('#filter-event-date')).toBeVisible();
  await expect(page.locator('#filter-group')).toBeVisible();
  await expect(page.locator('#filter-type')).toBeVisible();
  await expect(page.locator('#filter-date-order')).toBeVisible();
});

test('Admin page renders the preview roster', async ({ page }) => {
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Admin', exact: true })).toBeVisible();
  await expect(page.locator('#users-body tr', { hasText: 'Preview Admin' })).toBeVisible();
});

test('Deployment sheets downloads the seeded non-empty Excel file', async ({ page }) => {
  await page.goto('/deployments.html');
  const row = page.locator('#deployment-list .deployment-row', {
    hasText: '8B_KR_NX Flexi (sample)',
  });
  await expect(row).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    row.locator('.download-sheet').click(),
  ]);
  expect(download.suggestedFilename()).toBe(
    'deployment-sheet-8b-kr-nx-flexi-sample-2026-09-21-to-2026-09-27.xlsx'
  );
  expect((await stat(await download.path())).size).toBeGreaterThan(0);
  await expect(page.locator('#deployment-status')).toContainText('Deployment sheet downloaded');
});

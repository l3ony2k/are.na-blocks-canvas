import { test, expect } from './fixtures.js';

test('canvas mode renders every block of a channel', async ({ page, arena }) => {
  arena.seedChannel('smoke', 60);
  await page.goto('/#smoke');
  await expect(page.locator('.block')).toHaveCount(60);
  await expect(page.locator('#channel-title-name')).toHaveText('smoke');
});

test('file mode loads the channel into a pane', async ({ page, arena }) => {
  arena.seedChannel('smoke', 60);
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'file'));
  await page.goto('/#smoke');
  await expect(page.locator('.pane-card').first()).toBeVisible();
  expect(await page.locator('.pane-card').count()).toBeGreaterThanOrEqual(50);
});

test('flow mode lays out every block', async ({ page, arena }) => {
  arena.seedChannel('smoke', 60);
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'flow'));
  await page.goto('/#smoke');
  await expect.poll(() => page.evaluate(() => STATE.flow?.pattern?.columns.reduce((n, c) => n + c.items.length, 0) ?? -1)).toBe(60);
  await expect.poll(() => page.evaluate(() => STATE.flow.hitRegions.length)).toBeGreaterThan(5);
});

// What an embed costs (config.js LAZY_*, db.js NO_STORAGE_DB, main.js
// channelFetchPlan), flow drawing before the whole channel has arrived, and
// canvas images sized to the screen (blocks.js appendPreviewImage).
import { test, expect } from './fixtures.js';

const DEFERRED = /\/(js\/(file|panes|context-menu|history)\.js|css\/(file|panes)\.css)$/;

// Every request the page makes, by URL.
function track(page) {
  const urls = [];
  page.on('request', (request) => urls.push(request.url()));
  return urls;
}

const contentPages = (urls) => urls.filter((url) => /api\.are\.na\/v3\/channels\/[^/]+\/contents/.test(url));

test('a canvas embed fetches one page of the newest blocks, loads no deferred code and opens no database', async ({ page, arena }) => {
  const raw = arena.seedChannel('big', 250);
  const urls = track(page);
  await page.goto('/#big?mode=canvas&embed');
  await expect(page.locator('.block')).toHaveCount(100);
  await page.waitForTimeout(500);

  expect(contentPages(urls)).toHaveLength(1);
  expect(urls.filter((url) => DEFERRED.test(url))).toEqual([]);
  expect(await page.evaluate(() => lazyCodeLoaded)).toBe(false);
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))).toEqual([]);

  // The newest 100 (top of the channel), newest on top of the pile.
  const newest = arena.order('big').slice(0, 100).map(String);
  const shown = await page.locator('.block').evaluateAll((els) => els.map((el) => el.dataset.blockId));
  expect([...shown].sort()).toEqual([...newest].sort());
  expect(shown.at(-1)).toBe(newest[0]);

  await expect(page.locator('#embed-shown-note .embed-shown-count')).toHaveText('latest 100 of 250');
  const seeAll = page.getByRole('button', { name: 'see all ↗' });
  const [popup] = await Promise.all([page.waitForEvent('popup'), seeAll.click()]);
  expect(popup.url()).toMatch(/#big\?mode=canvas$/);
  expect(raw.slug).toBe('big');
});

test('a small channel in an embed has no note', async ({ page, arena }) => {
  arena.seedChannel('small', 30);
  await page.goto('/#small?mode=canvas&embed');
  await expect(page.locator('.block')).toHaveCount(30);
  await expect(page.locator('#embed-shown-note')).toHaveCount(0);
});

test('an embed switched to File mode loads File mode then, and it works read only', async ({ page, arena }) => {
  arena.seedChannel('big', 30);
  const urls = track(page);
  await page.goto('/#big?mode=canvas&embed');
  await expect(page.locator('.block')).toHaveCount(30);
  expect(urls.filter((url) => DEFERRED.test(url))).toEqual([]);

  await page.evaluate(() => setLayoutMode('file'));
  await expect(page.locator('.pane-card, .pane-row').first()).toBeVisible();
  expect(urls.filter((url) => DEFERRED.test(url))).toHaveLength(6);
  await expect(page.locator('.pane-split-group:visible')).toHaveCount(0);
  await expect(page.locator('#embed-shown-note')).toHaveCount(0);
});

test('a File-mode embed link loads File mode before it starts', async ({ page, arena }) => {
  arena.seedChannel('big', 20);
  await page.goto('/#big?mode=file&embed');
  await expect(page.locator('.pane-card, .pane-row')).toHaveCount(20);
});

test('the full app loads the deferred code by itself, and right-click works', async ({ page, arena }) => {
  arena.seedChannel('big', 10);
  await page.goto('/#big?mode=canvas');
  await expect(page.locator('.block')).toHaveCount(10);
  await expect.poll(() => page.evaluate(() => lazyCodeLoaded)).toBe(true);
  // The last block is on top of the pile (blocks overlap at random).
  await page.locator('.block').last().click({ button: 'right' });
  await expect(page.locator('.pane-menu')).toBeVisible();
});

test('flow draws the newest page before the rest arrives, and nothing it drew moves after', async ({ page, arena }) => {
  arena.seedChannel('big', 450);
  // Hold every page but the first until the test lets them through.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route(/api\.are\.na\/v3\/channels\/big\/contents.*[?&]page=([2-9]|\d\d)/, async (route) => {
    await held;
    await route.fallback();
  });
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'flow'));
  await page.goto('/#big');

  const spots = () => page.evaluate(() => {
    const at = {};
    STATE.flow?.pattern.columns.forEach((column, c) => column.items.forEach((item) => { at[item.key] = [c, item.y]; }));
    return at;
  });
  await expect.poll(async () => Object.keys(await spots()).length).toBe(100);
  const early = await spots();
  // The newest block is drawn, and centered on.
  const newest = String(arena.order('big')[0]);
  expect(early[newest]).toEqual([0, 0]);
  await expect(page.locator('#log-output')).toBeHidden();

  release();
  await expect.poll(async () => Object.keys(await spots()).length).toBe(450);
  const late = await spots();
  for (const [key, spot] of Object.entries(early)) expect(late[key], `block ${key}`).toEqual(spot);
});

test('a flow embed stops at its limit', async ({ page, arena }) => {
  arena.seedChannel('big', 450);
  const urls = track(page);
  await page.goto('/#big?mode=flow&embed');
  await expect.poll(() => page.evaluate(() => STATE.flow?.pattern.columns.reduce((n, c) => n + c.items.length, 0) ?? 0)).toBe(300);
  await page.waitForTimeout(300);
  expect(contentPages(urls)).toHaveLength(3);
  await expect(page.locator('#embed-shown-note .embed-shown-count')).toHaveText('latest 300 of 450');
});

test.describe('canvas images', () => {
  // Fake images: small is 200px wide, medium 400px; canvas blocks are 200px.
  const mediumRequests = (urls) => urls.filter((url) => /images\.test\/\d+-m\.png/.test(url));

  test('at 1x the small image is enough: no larger one is fetched', async ({ page, arena }) => {
    arena.seedChannel('pics', 12, { kinds: ['Image'] });
    const urls = track(page);
    await page.goto('/#pics?mode=canvas');
    await expect(page.locator('.block img[src]')).toHaveCount(12);
    await page.waitForTimeout(300);
    expect(mediumRequests(urls)).toEqual([]);
  });

  test.describe('at 2x', () => {
    test.use({ deviceScaleFactor: 2 });
    test('the sharper image loads for blocks on screen', async ({ page, arena }) => {
      arena.seedChannel('pics', 12, { kinds: ['Image'] });
      const urls = track(page);
      await page.goto('/#pics?mode=canvas');
      await expect.poll(() => mediumRequests(urls).length).toBe(12);
    });
  });
});

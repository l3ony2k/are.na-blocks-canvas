import { test, expect } from './fixtures.js';

const transforms = (page) => page.evaluate(() =>
  Object.fromEntries([...document.querySelectorAll('.block')].map((el) => [el.dataset.blockId, el.style.transform])));
const domOrder = (page) => page.evaluate(() => [...document.querySelectorAll('.block')].map((el) => el.dataset.blockId));

test('blocks are stacked oldest first, so the newest is on top', async ({ page, arena }) => {
  arena.seedChannel('c', 30);
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(30);
  const order = await domOrder(page);
  expect(order).toEqual(arena.order('c').slice().reverse().map(String));
});

test('over 1000 blocks: stops at the limit, warns, and Load More shows the rest', async ({ page, arena }) => {
  arena.seedChannel('big', 1100, { kinds: ['Text'] });
  await page.goto('/#big');
  await expect(page.locator('#block-limit-warning')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.block')).toHaveCount(1000);
  await page.click('#load-more-blocks-btn');
  await expect(page.locator('.block')).toHaveCount(1100);
});

test('a second visit comes from the cache with the same positions and order', async ({ page, arena }) => {
  arena.seedChannel('c', 40);
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(40);
  await page.waitForTimeout(800); // background cache write
  const before = await transforms(page);
  const orderBefore = await domOrder(page);
  const requests = arena.log.length;
  await page.reload();
  await expect(page.locator('.block')).toHaveCount(40);
  expect(await transforms(page)).toEqual(before);
  expect(await domOrder(page)).toEqual(orderBefore);
  // Only the channel info is asked again, never the contents.
  expect(arena.log.slice(requests).filter((r) => r.path.endsWith('/contents'))).toEqual([]);
});

test('a tidied channel stays a grid while its blocks stream in', async ({ page, arena }) => {
  arena.seedChannel('c', 300, { kinds: ['Text'] });
  await page.addInitScript(() => localStorage.setItem('canvasArrangement:c', 'tidy'));
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(300);
  await page.waitForTimeout(100);
  const rotations = await page.evaluate(() => [...document.querySelectorAll('.block')].map((el) => /rotate\(0deg\)/.test(el.style.transform)));
  expect(rotations.every(Boolean)).toBe(true);
});

test('switching channels quickly ends on the last one, with only its blocks', async ({ page, arena }) => {
  arena.seedChannel('a', 250, { kinds: ['Text'] });
  arena.seedChannel('b', 7, { kinds: ['Text'] });
  await page.goto('/#a');
  await page.evaluate(() => { location.hash = 'b'; });
  await expect(page.locator('#channel-title-name')).toHaveText('b');
  await page.waitForTimeout(500);
  await expect(page.locator('.block')).toHaveCount(7);
  const ids = await domOrder(page);
  expect(ids.sort()).toEqual(arena.order('b').map(String).sort());
});

test('canvas → flow → canvas → file → canvas keeps the channel and its blocks', async ({ page, arena }) => {
  arena.seedChannel('c', 45);
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(45);
  const before = await transforms(page);
  await page.evaluate(() => setLayoutMode('flow'));
  await expect(page.locator('#flow-canvas')).toBeVisible();
  await expect(page.locator('.block')).toHaveCount(0);
  await page.evaluate(() => setLayoutMode('canvas'));
  await expect(page.locator('.block')).toHaveCount(45);
  expect(await transforms(page)).toEqual(before);
  await page.evaluate(() => setLayoutMode('file'));
  await expect(page.locator('.pane-card')).toHaveCount(45);
  await page.evaluate(() => setLayoutMode('canvas'));
  await expect(page.locator('.block')).toHaveCount(45);
  await expect(page.locator('#channel-title-name')).toHaveText('c');
});

test('a missing channel says so and leaves no blocks', async ({ page }) => {
  await page.goto('/#nope');
  await expect(page.locator('.toast-message', { hasText: /Couldn't (load|open) "nope"/ })).toBeVisible();
  await expect(page.locator('.block')).toHaveCount(0);
});

test('a user view shows their channels; the feed needs a login', async ({ page, arena }) => {
  arena.addUser('someone');
  arena.addChannel({ slug: 'one', owner: 'someone' });
  arena.addChannel({ slug: 'two', owner: 'someone' });
  await page.goto('/#@someone');
  await expect(page.locator('.block')).toHaveCount(2);
  await page.evaluate(() => { location.hash = '!feed'; });
  await expect(page.locator('.toast-message', { hasText: /Log in to view your feed/ })).toBeVisible();
});

test('double-clicking a block opens its details', async ({ page, arena }) => {
  arena.seedChannel('c', 3, { kinds: ['Text'] });
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(3);
  const id = arena.order('c')[0];
  await page.evaluate((blockId) => {
    const el = document.querySelector(`.block[data-block-id="${blockId}"]`);
    showDetailView({ currentTarget: el });
  }, id);
  await expect(page.locator('#detail-view')).toBeVisible();
  await expect(page.locator('#detail-view-title')).toHaveText(`Block ${id}`);
});

// Regression tests for the detail panels (DET-1..4) and channel switching out
// of Flow (LAY-4): the ones that need a real browser (stacked panels, taps,
// requests that are still running). DET-5..7 are Node tests in
// tests/unit/regress-history-layout.test.js.
import { test, expect, login } from './fixtures.js';

// A request to api.are.na that waits until `release()` is called.
async function holdRequest(page, arena, match) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let seen;
  const arrived = new Promise((resolve) => { seen = resolve; });
  await page.route('https://api.are.na/**', async (route) => {
    const request = route.request();
    if (!match(request)) return route.fallback();
    seen();
    await gate;
    const res = arena.handle(request.method(), request.url(), request.postData(), request.headers());
    await route.fulfill({ status: res.status, headers: { ...res.headers, 'access-control-allow-origin': '*' }, body: res.body });
  });
  return { release, arrived };
}

// The connections list loads its first page, then waits folded; unfold it.
async function expandConnections(page) {
  const toggle = top(page, '.connections-slot .connections-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();
}

const stackDepth = (page) => page.evaluate(() => STATE.detailStack.length);
const top = (page, selector) => page.locator(`#detail-view ${selector}`);
const covered = (page, selector) => page.locator(`.detail-view.detail-stacked ${selector}`);

// Channel "a" is connected into channel "b", so a's details list b.
function seedStackable(arena) {
  arena.seedChannel('home', 1, { kinds: ['Text'] });
  const a = arena.addChannel({ slug: 'a', title: 'a' });
  arena.addChannel({ slug: 'b', title: 'b' });
  arena.connect('b', a.id, 'Channel');
}

async function openStackedChannelPanels(page, { tap = false } = {}) {
  await page.goto('/#home');
  await expect(page.locator('.block')).toHaveCount(1);
  await page.evaluate(() => previewChannel('a'));
  await expandConnections(page);
  const row = top(page, '.connection-item[data-slug="b"]');
  await expect(row).toBeVisible();
  if (tap) await row.tap(); else await row.click();
  await expect(top(page, '#detail-view-title')).toHaveText('b');
  await expect.poll(() => stackDepth(page)).toBe(1);
}

test('DET-1: a channel panel stacked on a channel gets its own action buttons', async ({ page, arena }) => {
  seedStackable(arena);
  await openStackedChannelPanels(page);
  await expect(top(page, '#channel-detail-actions .detail-connect-button')).toHaveCount(1);
  await expect(covered(page, '.detail-connect-button')).toHaveCount(1);
  await expect(top(page, '.detail-connect-button')).toBeVisible();
});

test.describe('touch', () => {
  test.use({ hasTouch: true });

  test('DET-2: one tap on close closes only the top panel', async ({ page, arena }) => {
    seedStackable(arena);
    await openStackedChannelPanels(page, { tap: true });
    // Five deep, the cascade offset is capped, so the next panel's close
    // button sits right under the top one's: where a second "click" lands.
    await page.evaluate(() => {
      for (let i = 2; i <= 5; i += 1) {
        pushDetailView();
        openDetail({ title: `panel ${i}` });
      }
    });
    expect(await stackDepth(page)).toBe(5);
    await top(page, '.detail-view-close-wrapper').tap();
    await page.waitForTimeout(400);
    expect(await stackDepth(page)).toBe(4);
    await expect(top(page, '#detail-view-title')).toHaveText('panel 4');
    for (let depth = 3; depth >= 0; depth -= 1) {
      await top(page, '.detail-view-close-wrapper').tap();
      await expect.poll(() => stackDepth(page)).toBe(depth);
    }
    await page.waitForTimeout(400);
    await expect(page.locator('#detail-view')).toBeVisible();
    await expect(top(page, '#detail-view-title')).toHaveText('a');
  });

  test('DET-2: one tap on the ✶✶ link opens one tab', async ({ page, arena, context }) => {
    seedStackable(arena);
    await context.route(/https:\/\/(www\.)?are\.na\//, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>are.na</p>' }));
    await openStackedChannelPanels(page, { tap: true });
    let opened = 0;
    context.on('page', () => { opened += 1; });
    await top(page, '#detail-view-arena-link').tap();
    await page.waitForTimeout(800);
    expect(opened).toBe(1);
    expect(await stackDepth(page)).toBe(1);
  });
});

test('DET-3: "load more" started by the user still lands after a panel was stacked on top', async ({ page, arena }) => {
  arena.seedChannel('home', 0);
  const block = arena.addBlock('Text', { title: 'many connections' });
  arena.connect('home', block.id, 'Block');
  for (let i = 0; i < 29; i += 1) {
    arena.addChannel({ slug: `c${i}`, title: `c${i}` });
    arena.connect(`c${i}`, block.id, 'Block');
  }
  const total = 30;
  const page2 = await holdRequest(page, arena, (r) => /\/blocks\/\d+\/connections/.test(r.url()) && new URL(r.url()).searchParams.get('page') === '2');
  await page.goto('/#home');
  await expect(page.locator('.block')).toHaveCount(1);
  await page.evaluate((id) => showDetailView({ currentTarget: document.querySelector(`.block[data-block-id="${id}"]`) }), String(block.id));
  await expandConnections(page);
  await expect(top(page, '.connection-item')).toHaveCount(24);
  await top(page, '.connections-load-more').click();
  await page2.arrived;

  // Stack a channel panel on top (a new detail token), then let page 2 in.
  await top(page, '.connection-item').first().click();
  await expect.poll(() => stackDepth(page)).toBe(1);
  page2.release();
  await expect(covered(page, '.connection-item')).toHaveCount(total);

  await top(page, '.detail-view-close-wrapper').click();
  expect(await stackDepth(page)).toBe(0);
  await expect(top(page, '.connection-item')).toHaveCount(total);
  await expect(top(page, '.connections-load-more')).toHaveCount(0);
});

test('DET-4: a connect finishing after the picker was closed leaves the newer panel open', async ({ page, arena }) => {
  await login(page);
  arena.addChannel({ slug: 'mine', title: 'mine', owner: 'tester' });
  arena.addChannel({ slug: 'other', title: 'other' });
  arena.seedChannel('home', 0);
  const block = arena.addBlock('Text', { title: 'to connect' });
  arena.connect('home', block.id, 'Block');
  arena.connect('other', block.id, 'Block');
  const post = await holdRequest(page, arena, (r) => r.method() === 'POST' && /\/v3\/connections$/.test(new URL(r.url()).pathname));

  await page.goto('/#home');
  await expect(page.locator('.block')).toHaveCount(1);
  await page.evaluate((id) => showDetailView({ currentTarget: document.querySelector(`.block[data-block-id="${id}"]`) }), String(block.id));
  await expandConnections(page);
  await expect(top(page, '.connection-item[data-slug="other"]')).toBeVisible();
  await top(page, '.detail-connect-button').click();
  await expect(top(page, '#detail-view-title')).toHaveText('Connect to Channel');
  await top(page, '.list-row').filter({ hasText: 'mine' }).click();
  await post.arrived;

  // Close the picker by hand, then open another panel on top of the block.
  await top(page, '.detail-view-close-wrapper').click();
  await expect.poll(() => stackDepth(page)).toBe(0);
  await top(page, '.connection-item[data-slug="other"]').click();
  await expect(top(page, '#detail-view-title')).toHaveText('other');
  expect(await stackDepth(page)).toBe(1);

  post.release();
  await expect(page.locator('.toast-message', { hasText: 'Connected to "mine"' })).toBeVisible();
  await page.waitForTimeout(200);
  expect(await stackDepth(page)).toBe(1);
  await expect(top(page, '#detail-view-title')).toHaveText('other');
  await expect(page.locator('#detail-view')).toBeVisible();
});

test('LAY-4: switching channel while in Flow never renders the old channel\'s blocks', async ({ page, arena }) => {
  arena.seedChannel('a', 40, { kinds: ['Text'] });
  arena.seedChannel('b', 6, { kinds: ['Text'] });
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'flow'));
  await page.goto('/#a');
  await expect.poll(() => page.evaluate(() => STATE.flow?.pattern?.columns.reduce((n, c) => n + c.items.length, 0) ?? -1)).toBe(40);
  await page.evaluate(() => {
    window.__addedBlocks = [];
    new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => {
      if (node.nodeType !== 1) return;
      const blocks = node.matches('.block') ? [node] : [...node.querySelectorAll('.block')];
      blocks.forEach((el) => window.__addedBlocks.push(el.dataset.blockId));
    }))).observe(document.body, { childList: true, subtree: true });
    location.hash = 'b';
  });
  await expect(page.locator('#channel-title-name')).toHaveText('b');
  await expect.poll(() => page.evaluate(() => STATE.flow?.pattern?.columns.reduce((n, c) => n + c.items.length, 0) ?? -1)).toBe(6);
  await page.waitForTimeout(300);
  const added = await page.evaluate(() => window.__addedBlocks);
  const aIds = new Set(arena.order('a').map(String));
  expect(added.filter((id) => aIds.has(id))).toEqual([]);
});

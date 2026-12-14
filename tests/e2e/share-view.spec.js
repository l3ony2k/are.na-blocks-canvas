// Shareable views (js/view-state.js): the address bar carries the view, a
// link shows it without changing the visitor's settings, File links open at
// most four panes, and ?embed is a read-only, single-channel view.
import { test, expect, login } from './fixtures.js';

const hash = (page) => page.evaluate(() => decodeURIComponent(location.hash));

test('the address bar follows the view: mode, flow position, tidy and the open block', async ({ page, arena }) => {
  arena.seedChannel('share', 12);
  await page.goto('/#share');
  await expect(page.locator('.block')).toHaveCount(12);
  await expect.poll(() => hash(page)).toBe('#share?mode=canvas');

  await page.evaluate(() => tidyUpCanvas());
  await expect.poll(() => hash(page)).toBe('#share?mode=canvas&tidy');

  const id = await page.locator('.block').first().getAttribute('data-block-id');
  await page.locator('.block').first().dblclick();
  await expect(page.locator('#detail-view')).toBeVisible();
  await expect.poll(() => hash(page)).toBe(`#share?mode=canvas&tidy&block=${id}`);
  await page.keyboard.press('Escape');
  await page.evaluate(() => closeAllDetailViews());
  await expect.poll(() => hash(page)).toBe('#share?mode=canvas&tidy');

  await page.evaluate(() => setLayoutMode('flow'));
  await expect.poll(() => hash(page)).toMatch(/^#share\?mode=flow&at=-?\d+,-?\d+,[\d.]+$/);
});

test('a flow link shows its position and zoom, and leaves the visitor\'s saved mode alone', async ({ page, arena }) => {
  arena.seedChannel('share', 40);
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'canvas'));
  await page.goto('/#share?mode=flow&at=-300,-200,0.5');
  await expect.poll(() => page.evaluate(() => STATE.layoutMode)).toBe('flow');
  await expect.poll(() => page.evaluate(() => STATE.flow && [STATE.flow.offsetX, STATE.flow.offsetY, STATE.flow.zoom])).toEqual([-300, -200, 0.5]);
  expect(await page.evaluate(() => localStorage.getItem('layoutMode'))).toBe('canvas');
});

test('a block link opens that block\'s details', async ({ page, arena }) => {
  arena.seedChannel('share', 12);
  const id = String(arena.order('share')[3]);
  await page.goto(`/#share?mode=canvas&block=${id}`);
  await expect(page.locator('#detail-view')).toBeVisible();
  await expect.poll(() => page.evaluate(() => STATE.openDetailKey)).toBe(id);
});

test('a File link opens at most 4 panes, keeps the visitor\'s layout, and can restore it', async ({ page, arena }) => {
  for (const slug of ['a', 'b', 'c', 'd', 'e', 'f']) arena.seedChannel(slug, 3);
  const own = JSON.stringify({ root: { type: 'pane', id: 'p1', slug: 'mine', sort: 'position', view: 'list', size: 'small', back: [], fwd: [] }, focusedId: 'p1' });
  arena.seedChannel('mine', 3);
  await page.addInitScript((layout) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('panesLayout', layout);
      sessionStorage.setItem('seeded', '1');
    }
  }, own);
  await page.goto('/#a?mode=file&panes=h50(a,v50(b~list,h50(c,v50(d,h50(e,f)))))&focus=1');
  await expect(page.locator('.pane')).toHaveCount(4);
  await expect(page.locator('#app-toast')).toContainText('4 panes (2 more left out)');
  expect(await page.evaluate(() => allPanes().map((pane) => pane.slug))).toEqual(['a', 'b', 'c', 'd']);
  expect(await page.evaluate(() => focusedPane().slug)).toBe('b');
  await expect.poll(() => hash(page)).toBe('#b?mode=file&panes=h50(a,v50(b~list,h50(c,d)))&focus=1');

  // Closing a pane in the linked layout still doesn't touch the saved one.
  await page.evaluate(() => closePane(allPanes()[3].id));
  await page.evaluate(() => saveLayoutNow());
  expect(await page.evaluate(() => localStorage.getItem('panesLayout'))).toBe(own);

  await page.locator('#app-toast .toast-action', { hasText: 'restore mine' }).click();
  await expect(page.locator('.pane')).toHaveCount(1);
  expect(await page.evaluate(() => allPanes().map((pane) => pane.slug))).toEqual(['mine']);
});

test('"keep this layout" saves a linked File layout as the visitor\'s own', async ({ page, arena }) => {
  for (const slug of ['a', 'b']) arena.seedChannel(slug, 3);
  await page.goto('/#a?mode=file&panes=v40(a,b)');
  await expect(page.locator('.pane')).toHaveCount(2);
  await page.locator('#app-toast .toast-action', { hasText: 'keep this layout' }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('panesLayout')));
  expect(saved.root.dir).toBe('column');
  expect([saved.root.a.slug, saved.root.b.slug]).toEqual(['a', 'b']);
});

test('copy link and copy embed code give the view on screen', async ({ page, arena, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  arena.seedChannel('share', 6);
  await page.goto('/#share');
  await expect(page.locator('.block')).toHaveCount(6);
  await page.evaluate(() => tidyUpCanvas());
  await page.evaluate(() => copyViewLink());
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/#share\?mode=canvas&tidy$/);
  await page.evaluate(() => copyEmbedCode());
  const code = await page.evaluate(() => navigator.clipboard.readText());
  expect(code).toMatch(/^<iframe src="[^"]+\/#share\?mode=canvas&amp;tidy&amp;embed" title="[^"]+" width="100%" height="600"/);
});

test.describe('embed', () => {
  test('read only: no login, no address field, no menus, no writes, ↗ opens the full app', async ({ page, arena, context }) => {
    await login(page);
    arena.seedChannel('share', 8);
    const authorized = [];
    page.on('request', (request) => {
      if (request.url().startsWith('https://api.are.na') && request.headers().authorization) authorized.push(request.url());
    });
    await page.goto('/#share?mode=canvas&embed');
    await expect(page.locator('.block')).toHaveCount(8);
    expect(authorized).toEqual([]);

    // The title is a label; GO is the way out.
    await page.locator('#channel-title-display').click();
    await expect(page.locator('#channel-slug-input')).toBeHidden();
    await expect(page.locator('#goto-button')).toHaveText('↗');

    await page.locator('#app-menu-button').click();
    const menu = page.locator('#app-menu');
    await expect(menu).toContainText('embed · read only');
    await expect(menu).toContainText('open full view ↗');
    await expect(menu).not.toContainText('log in');
    await expect(menu).not.toContainText('random surf');
    await expect(menu).not.toContainText('recently surfed');
    await page.keyboard.press('Escape');
    await page.mouse.click(5, 300);

    // No right-click menu on blocks or empty space.
    // Blocks are scattered and may overlap: any block under the point will do.
    await page.locator('.block').first().click({ button: 'right', force: true, timeout: 5000 });
    await expect(page.locator('.pane-menu')).toHaveCount(0);

    // Nothing written: no history, no saved mode.
    await test.step('nothing saved', async () => {
      expect(await page.evaluate(() => localStorage.getItem('layoutMode'))).toBe(null);
      expect(await page.evaluate(() => arenaDB.getHistory(10))).toEqual([]);
    });

    // Leaving goes to a new tab, without the embed flag.
    await test.step('↗ opens the full app', async () => {
      const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 10000 }), page.locator('#goto-button').click()]);
      await popup.waitForURL(/#share/, { timeout: 10000 });
      expect(decodeURIComponent(popup.url())).toMatch(/\/#share\?mode=canvas$/);
      await popup.close();
    });
  });

  test('another channel opens in the full app, not inside the embed', async ({ page, arena, context }) => {
    arena.seedChannel('share', 4);
    arena.seedChannel('other', 2);
    await page.goto('/#share?mode=canvas&embed');
    await expect(page.locator('.block')).toHaveCount(4);
    const [popup] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => router.navigate('other'))]);
    expect(decodeURIComponent(popup.url())).toMatch(/\/#other$/);
    await popup.close();
    expect(await page.evaluate(() => router.currentSlug)).toBe('share');
  });

  test('File mode: the linked panes without split, close, move or menus', async ({ page, arena }) => {
    for (const slug of ['a', 'b']) arena.seedChannel(slug, 3);
    await page.goto('/#a?mode=file&panes=h50(a,b)&embed');
    await expect(page.locator('.pane')).toHaveCount(2);
    await expect(page.locator('#app-toast')).toHaveCount(0);
    for (const selector of ['.pane-split-group', '.pane-window-group', '.pane-move-handle', '.pane-nav']) {
      await expect(page.locator(selector).first()).toBeHidden();
    }
    await page.locator('.pane-card').first().click({ button: 'right' });
    await expect(page.locator('.pane-menu')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('panesLayout'))).toBe(null);
  });
});

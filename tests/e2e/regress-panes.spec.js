// Regression tests for File-mode bugs that only show in a real browser:
// layout, focus, keyboard, pointer drags and auto-scroll. Named by their id
// in the bug catalogue; the input-shaped ones live in
// tests/unit/regress-panes.test.js.
import { test, expect, login } from './fixtures.js';

const pane = (id, slug, extra = {}) => ({ type: 'pane', id, slug, sort: 'position', view: 'grid', size: 'medium', back: [], fwd: [], ...extra });
const split = (id, dir, a, b) => ({ type: 'split', id, dir, ratio: 0.5, a, b });

async function fileMode(page, layout = null) {
  await page.addInitScript((saved) => {
    localStorage.setItem('layoutMode', 'file');
    if (saved && !sessionStorage.getItem('layoutSeeded')) {
      localStorage.setItem('panesLayout', JSON.stringify(saved));
      sessionStorage.setItem('layoutSeeded', '1');
    }
  }, layout);
}

const contentPages = (arena, slug) => arena.log
  .filter((entry) => entry.method === 'GET' && entry.path === `/channels/${slug}/contents`)
  .map((entry) => Number(entry.query.page));
const writes = (arena) => arena.log.filter((entry) => entry.method !== 'GET');

async function loggedIn(page) {
  await expect.poll(() => page.evaluate(() => typeof isLoggedIn === 'function' && isLoggedIn())).toBe(true);
}

test('PANE-4: on a phone, a background pane only loads its first page until it is shown', async ({ page, arena }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  arena.seedChannel('small', 5, { kinds: ['Text'] });
  arena.seedChannel('big', 1000, { kinds: ['Text'] });
  await fileMode(page, { root: split('s3', 'row', pane('p1', 'small'), pane('p2', 'big')), focusedId: 'p1' });
  await page.goto('/#small');
  await expect(page.locator('.pane.focused .pane-card')).toHaveCount(5);
  await expect.poll(() => contentPages(arena, 'big').length).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  expect(contentPages(arena, 'big'), 'hidden pane: page 1 only').toEqual([1]);

  await page.locator('.pane-tab', { hasText: 'big' }).click();
  await expect(page.locator('.pane.focused .pane-card').first()).toBeVisible();
  await page.locator('.pane.focused .pane-body').evaluate((body) => { body.scrollTop = body.scrollHeight; });
  await expect.poll(() => Math.max(...contentPages(arena, 'big'))).toBeGreaterThan(1);
});

test('PANE-8: a layout change right before a reload is not lost', async ({ page, arena }) => {
  arena.seedChannel('c', 10, { kinds: ['Text'] });
  await fileMode(page);
  await page.goto('/#c');
  await expect(page.locator('.pane-card')).toHaveCount(10);
  await expect(page.locator('#pane-workspace .pane')).toHaveCount(1);
  // Split, then reload well inside the 200 ms save debounce.
  await Promise.all([
    page.waitForEvent('load'),
    page.evaluate(() => {
      splitPane(PANES.focusedId, 'column', 'c');
      setTimeout(() => location.reload(), 0);
    }),
  ]);
  await expect(page.locator('#pane-workspace .pane')).toHaveCount(2);
  await expect(page.locator('#pane-workspace .pane-split-column')).toHaveCount(1);
});

test('PANE-9: the marquee stays on screen and keeps selecting while it auto-scrolls and pages load', async ({ page, arena }) => {
  arena.seedChannel('c', 300, { kinds: ['Text'] });
  // The channel pane on top, so the pointer can go well below its bottom edge.
  await fileMode(page, { root: split('s3', 'column', pane('p1', 'c', { size: 'small' }), pane('p2', null)), focusedId: 'p1' });
  await page.goto('/#c');
  const body = page.locator('.pane[data-pane-id="p1"] .pane-body');
  await expect(body.locator('.pane-card').first()).toBeVisible();
  await page.waitForTimeout(300);
  const pagesBefore = await page.evaluate(() => paneStore(getPane('p1')).page);
  // Start in the gap between the first two cards (not on a card).
  const start = await body.evaluate((element) => {
    const [a, b] = element.querySelectorAll('.pane-card');
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return { x: (ra.right + rb.left) / 2, y: ra.top + ra.height / 2 };
  });
  const box = await body.boundingBox();
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 20, box.y + box.height - 5, { steps: 8 });
  await page.mouse.move(start.x + 20, box.y + box.height + 250, { steps: 4 });
  const sample = () => page.evaluate(() => ({
    selected: PANES.selection.keys.size,
    boxOnScreen: Boolean(document.querySelector('.pane[data-pane-id="p1"] .pane-marquee')?.isConnected),
    page: paneStore(getPane('p1')).page,
  }));
  // Hold the pointer still: the content keeps scrolling under it.
  await page.waitForTimeout(400);
  const first = await sample();
  await expect.poll(async () => (await sample()).page, { timeout: 15000 }).toBeGreaterThan(pagesBefore);
  await page.waitForTimeout(600);
  const later = await sample();
  expect(first.boxOnScreen).toBe(true);
  expect(later.boxOnScreen, 'box survives the re-render after a page load').toBe(true);
  expect(later.selected, 'selection grows while the pointer is held still').toBeGreaterThan(first.selected);
  await page.mouse.up();
  await expect(page.locator('.pane-marquee')).toHaveCount(0);
});

test('PUI-2: Escape with a dialog dropdown open closes only the dropdown', async ({ page, arena }) => {
  arena.seedChannel('c', 3, { kinds: ['Text'] });
  await login(page);
  await fileMode(page);
  await page.goto('/#c');
  await expect(page.locator('.pane-card')).toHaveCount(3);
  await loggedIn(page);
  await page.locator('.pane-more:visible').first().click();
  await page.getByRole('menuitem', { name: 'new channel…' }).click();
  const dialog = page.locator('.pane-dialog');
  await expect(dialog).toBeVisible();
  // The dialog focuses its first field a tick after it opens.
  await expect(dialog.locator('input[name="title"]')).toBeFocused();
  await page.keyboard.type('Kept title');
  await dialog.locator('.pane-dialog-dropdown').first().click();
  await expect(page.locator('.file-dropdown-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.file-dropdown-menu')).toHaveCount(0);
  await expect(dialog, 'the dialog stays open').toBeVisible();
  await expect(dialog.locator('input[name="title"]')).toHaveValue('Kept title');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(writes(arena)).toEqual([]);
});

test('PUI-3: a dialog focuses its first visible field (never a dropdown\'s hidden input), else confirm, else submit', async ({ page, arena }) => {
  arena.seedChannel('c', 3, { kinds: ['Text'] });
  await login(page);
  await fileMode(page);
  await page.goto('/#c');
  await expect(page.locator('.pane-card')).toHaveCount(3);
  await loggedIn(page);
  const focused = () => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName, type: el?.type, name: el?.name || null, text: el?.textContent || '' };
  });
  const closeDialog = async () => {
    await page.keyboard.press('Escape');
    await expect(page.locator('.pane-dialog')).toHaveCount(0);
  };

  // A dropdown first: its hidden input must not take the focus.
  await page.evaluate(() => {
    paneDialog({ title: 'x', fields: [
      { name: 'kind', label: 'kind', type: 'select', options: [['a', 'A'], ['b', 'B']] },
      { name: 'name', label: 'name' },
    ] });
  });
  await expect.poll(async () => (await focused()).name).toBe('name');
  await page.keyboard.type('typed');
  await expect(page.locator('.pane-dialog input[name="name"]')).toHaveValue('typed');
  await closeDialog();

  // Only a dropdown: the submit button.
  await page.evaluate(() => {
    paneDialog({ title: 'x', submitLabel: 'go', fields: [{ name: 'kind', label: 'kind', type: 'select', options: [['a', 'A']] }] });
  });
  await expect.poll(async () => (await focused()).text).toBe('go');
  await closeDialog();

  // A confirm field comes first.
  await page.evaluate(() => {
    paneDialog({ title: 'x', confirmText: 'c', fields: [{ name: 'name', label: 'name' }] });
  });
  await expect.poll(async () => (await focused()).tag).toBe('INPUT');
  expect((await focused()).name).toBe(null);
  await closeDialog();

  // The real "New channel" dialog: typing goes into the title.
  await page.locator('.pane-more:visible').first().click();
  await page.getByRole('menuitem', { name: 'new channel…' }).click();
  await expect.poll(async () => (await focused()).name).toBe('title');
  await closeDialog();
});

test('XFER-5: pasting or adding into a channel you can\'t add to makes no writes', async ({ page, arena }) => {
  arena.seedChannel('ro', 3, { kinds: ['Text'], can: { add_to: false, update: false, destroy: false } });
  await login(page);
  await fileMode(page);
  await page.goto('/#ro');
  await expect(page.locator('.pane-card')).toHaveCount(3);
  await loggedIn(page);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'pasted text');
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.toast-message', { hasText: /can't add to/ })).toBeVisible();
  await page.locator('.pane-more:visible').first().click();
  await page.getByRole('menuitem', { name: 'add text or link…' }).click();
  await page.waitForTimeout(300);
  await expect(page.locator('.pane-dialog')).toHaveCount(0);
  await expect(page.locator('.pane-card.is-pending')).toHaveCount(0);
  await expect(page.locator('.pane-card')).toHaveCount(3);
  expect(writes(arena)).toEqual([]);
});

test('XFER-1: dragging blocks onto their own channel\'s card says so and makes no writes', async ({ page, arena }) => {
  arena.seedChannel('c', 4, { kinds: ['Text'], owner: 'tester' });
  arena.addChannel({ slug: 'other', owner: 'tester' });
  await login(page);
  await fileMode(page, { root: split('s3', 'row', pane('p1', 'c'), pane('p2', '@tester')), focusedId: 'p1' });
  await page.goto('/#c');
  const source = page.locator('.pane[data-pane-id="p1"] .pane-card').first();
  const ownCard = page.locator(`.pane[data-pane-id="p2"] .pane-card[data-key="Channel:${arena.channels.values().next().value.raw.id}"]`);
  await expect(source).toBeVisible();
  await expect(ownCard).toBeVisible();
  await loggedIn(page);
  const from = await source.boundingBox();
  const to = await ownCard.boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 20, { steps: 4 });
  await page.keyboard.down('Alt'); // a move, the worst case
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await expect(page.locator('.pane-ghost-badge')).toContainText('already in this channel');
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await page.waitForTimeout(400);
  await expect(page.locator('.pane-dialog')).toHaveCount(0);
  expect(writes(arena)).toEqual([]);
  await expect(page.locator('.pane[data-pane-id="p1"] .pane-card')).toHaveCount(4);
});

test('DRAG-1: Alt pressed while a drag auto-scrolls keeps it a move', async ({ page, arena }) => {
  arena.seedChannel('src', 3, { kinds: ['Text'], owner: 'tester' });
  arena.seedChannel('dest', 80, { kinds: ['Text'], owner: 'tester' });
  await login(page);
  await fileMode(page, { root: split('s3', 'row', pane('p1', 'src'), pane('p2', 'dest')), focusedId: 'p1' });
  await page.goto('/#src');
  const source = page.locator('.pane[data-pane-id="p1"] .pane-card').first();
  await expect(source).toBeVisible();
  await expect(page.locator('.pane[data-pane-id="p2"] .pane-card').first()).toBeVisible();
  await loggedIn(page);
  const from = await source.boundingBox();
  const body = await page.locator('.pane[data-pane-id="p2"] .pane-body').boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  // Just inside the bottom edge: the target pane auto-scrolls under a still pointer.
  await page.mouse.move(body.x + body.width / 2, body.y + body.height - 6, { steps: 10 });
  await expect(page.locator('.pane-ghost-badge')).toContainText('connect');
  await page.keyboard.down('Alt');
  await expect(page.locator('.pane-ghost-badge')).toContainText('move');
  const scrolled = await page.locator('.pane[data-pane-id="p2"] .pane-body').evaluate((el) => el.scrollTop);
  await expect.poll(() => page.locator('.pane[data-pane-id="p2"] .pane-body').evaluate((el) => el.scrollTop)).toBeGreaterThan(scrolled + 30);
  await expect(page.locator('.pane-ghost-badge'), 'still a move after auto-scroll ticks').toContainText('move');
  await page.keyboard.up('Alt');
  await expect(page.locator('.pane-ghost-badge')).toContainText('connect');
  await page.keyboard.press('Escape');
  await page.mouse.up();
});

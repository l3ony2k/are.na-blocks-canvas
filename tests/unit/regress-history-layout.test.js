// Regression tests for fixed bugs in undo/redo (HIST-*), the detail panels
// that don't need a real browser (DET-5..7) and the canvas / Flow layout
// (LAY-*). Each test is named after its entry in the bug catalogue.
// HIST-1 and HIST-2 are covered by tests/unit/history.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { spawnSync } from 'node:child_process';
import { loadApp } from './load-app.js';

const app = loadApp();
const g = app.get;
const { window, document } = app;
const STATE = g('STATE');
const HISTORY = g('HISTORY');
const PANES = g('PANES');

// Cross-realm values compare as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));
// The canvas key of an item (blockById, positions, order). Channels carry
// their kind where the app has canvasKey(); older code used the bare id.
const ck = (item) => (g('typeof canvasKey') === 'function' ? g('canvasKey')(item) : String(item.id));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Spies replace the global function declarations (writable on the window).
const toasts = [];
window.showToast = (options = {}) => { toasts.push(options.message); return document.createElement('div'); };
const calls = {};
const originals = {};
function spy(name, impl = () => {}) {
  calls[name] = [];
  if (!(name in originals)) originals[name] = window[name];
  window[name] = (...args) => { calls[name].push(args); return impl(...args); };
}
spy('renderStorePanes');
spy('markSlugDirty');
spy('rerenderViewBlock');
spy('schedulePositionCacheSave');
spy('reprioritizeImageQueue');

function resetHistory() {
  HISTORY.undo = [];
  HISTORY.redo = [];
  HISTORY.queue = Promise.resolve();
  toasts.length = 0;
}

const begin = (label) => g('beginHistoryEntry')(label);
const noop = async () => {};

// A random prior history: `ops` commits (true) and undos (false).
async function buildHistory(ops) {
  let n = 0;
  for (const commit of ops) {
    if (commit) begin(`a${n++}`).commit({ undo: noop, redo: noop });
    else await g('undoHistory')();
  }
}

// --- Undo / redo -----------------------------------------------------------------

test('HIST-3: logout clears both stacks, and an undo in flight at logout lands on neither', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.boolean(), { maxLength: 12 }),
    fc.boolean(),
    async (ops, undoInFlight) => {
      resetHistory();
      await buildHistory(ops);
      let pending = null;
      const gate = deferred();
      if (undoInFlight) {
        const slow = begin('slow');
        slow.commit({ undo: () => gate.promise, redo: noop });
        pending = g('undoHistory')();
        await tick();
      }
      g('clearAuth')();
      assert.equal(HISTORY.undo.length, 0);
      assert.equal(HISTORY.redo.length, 0);
      gate.resolve();
      await pending;
      assert.deepEqual(plain(HISTORY.undo.map((e) => e.label)), []);
      assert.deepEqual(plain(HISTORY.redo.map((e) => e.label)), []);
    },
  ), { numRuns: 60 });
});

// Catalogue "Possible" gap (HIST-3 note): runHistoryStep's redo branch has no
// epoch check, so a redo still running at logout lands on the next account's
// undo stack, where ⌘Z would replay it with the new token.
test('HIST-3 (possible gap): a redo in flight at logout does not land on the next account\'s undo stack', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 8 }), async (ops) => {
    resetHistory();
    await buildHistory(ops);
    const gate = deferred();
    const slow = begin('slow');
    slow.commit({ undo: noop, redo: noop });
    await g('undoHistory')();
    slow.redo = () => gate.promise;
    const pending = g('redoHistory')();
    await tick();
    g('clearAuth')();
    gate.resolve();
    await pending;
    assert.deepEqual(plain(HISTORY.undo.map((e) => e.label)), []);
    assert.deepEqual(plain(HISTORY.redo.map((e) => e.label)), []);
  }), { numRuns: 30 });
});

function storeItem(kind, id, connectionId, title) {
  const item = { kind, id, title, connection: { id: connectionId, position: connectionId } };
  item.key = g('itemKey')(item);
  return item;
}

test('HIST-4: editing a channel never touches a block with the same numeric id (and vice versa)', () => {
  fc.assert(fc.property(
    fc.nat(),
    fc.record({ title: fc.string(), description: fc.string() }),
    fc.boolean(),
    fc.constantFrom('canvas', 'flow', 'file'),
    fc.integer({ min: 1, max: 3 }),
    (n, update, editChannel, layoutMode, storeCount) => {
      STATE.layoutMode = layoutMode;
      PANES.stores.clear();
      STATE.blockById = new window.Map();
      calls.rerenderViewBlock.length = 0;
      const editedKind = editChannel ? 'channel' : 'image';
      const otherKind = editChannel ? 'image' : 'channel';
      for (let s = 0; s < storeCount; s += 1) {
        PANES.stores.set(`s${s}`, {
          slug: `s${s}`,
          items: [storeItem(otherKind, n, 100 + s, 'other'), storeItem(editedKind, n, 200 + s, 'edited')],
        });
      }
      // The canvas copy of the kind NOT edited; and of the edited one too
      // where the canvas keys tell the kinds apart.
      const onCanvas = { kind: otherKind, id: n, title: 'other on canvas' };
      const editedCard = { kind: editedKind, id: n, title: 'edited on canvas' };
      STATE.blockById.set(ck(onCanvas), onCanvas);
      const bothOnCanvas = ck(editedCard) !== ck(onCanvas);
      if (bothOnCanvas) STATE.blockById.set(ck(editedCard), editedCard);
      const before = plain(onCanvas);
      const otherBefore = [...PANES.stores.values()].map((store) => plain(store.items[0]));

      const key = `${editChannel ? 'Channel' : 'Block'}:${n}`;
      g('applyBlockEverywhere')(key, { ...update, id: n, kind: editedKind });

      assert.deepEqual(plain(onCanvas), before, 'the canvas copy of the other kind is untouched');
      assert.ok(calls.rerenderViewBlock.every(([block]) => block !== onCanvas), 'the other kind is not redrawn');
      if (bothOnCanvas) {
        assert.equal(editedCard.title, update.title, 'the edited kind on the canvas is updated');
        assert.equal(calls.rerenderViewBlock.length, layoutMode === 'file' ? 0 : 1);
      }
      [...PANES.stores.values()].forEach((store, s) => {
        assert.deepEqual(plain(store.items[0]), otherBefore[s], 'the other kind in the store is untouched');
        const edited = store.items[1];
        assert.equal(edited.title, update.title);
        assert.equal(edited.description, update.description);
        assert.equal(edited.key, key);
        assert.equal(edited.connection.id, 200 + s, 'keeps its own connection');
      });
    },
  ), { numRuns: 200 });
});

test('HIST-5: a channel card on the canvas/flow is redrawn on edit, undo and redo, and ends with the redo value', async () => {
  await fc.assert(fc.asyncProperty(
    fc.nat(),
    fc.constantFrom('canvas', 'flow'),
    fc.string(),
    fc.string(),
    async (n, layoutMode, oldTitle, newTitle) => {
      fc.pre(oldTitle !== newTitle);
      resetHistory();
      PANES.stores.clear();
      PANES.active = false;
      STATE.layoutMode = layoutMode;
      STATE.currentChannelInfo = null;
      STATE.blockById = new window.Map();
      const card = { kind: 'channel', id: n, slug: `c${n}`, title: oldTitle };
      STATE.blockById.set(ck(card), card);
      calls.rerenderViewBlock.length = 0;

      const save = async (changes) => {
        const updated = { id: n, kind: 'channel', slug: `c${n}`, ...changes };
        g('applyChannelUpdate')(n, updated);
        return updated;
      };
      await g('saveFieldEdit')({ label: 'rename', current: { title: oldTitle }, wanted: { title: newTitle }, save, message: 'saved' });
      assert.equal(calls.rerenderViewBlock.length, 1, 'redrawn once on edit');
      assert.equal(calls.rerenderViewBlock[0][0], card);
      assert.equal(card.title, newTitle);

      await g('undoHistory')();
      assert.equal(calls.rerenderViewBlock.length, 2, 'redrawn once on undo');
      assert.equal(card.title, oldTitle);

      await g('redoHistory')();
      assert.equal(calls.rerenderViewBlock.length, 3, 'redrawn once on redo');
      assert.equal(card.title, newTitle);
    },
  ), { numRuns: 100 });
});

test('HIST-6: undo while the newest action is still running says it is waiting, then undoes it once done', async () => {
  resetHistory();
  let undone = 0;
  const entry = begin('slow upload');
  const undoing = g('undoHistory')();
  await tick();
  assert.ok(toasts.includes('Waiting for "slow upload" to finish…'), `toasts: ${toasts.join(' | ')}`);
  assert.equal(undone, 0, 'nothing undone while the action runs');
  entry.commit({ undo: async () => { undone += 1; }, redo: noop });
  await undoing;
  assert.equal(undone, 1);
  assert.deepEqual(plain(HISTORY.redo.map((e) => e.label)), ['slow upload']);
});

// takeEntry loops on `stack`, the array HISTORY.undo was when the undo
// started; dropHistoryEntry replaces HISTORY.undo, so an aborted entry stays
// in `stack` and the loop spins on resolved promises forever (the page
// freezes). Run it in a child process so the hang can't stall this file.
test('HIST-6: if the running action aborts, the undo waiting on it undoes the next older one instead', () => {
  const script = `
    import { loadApp } from ${JSON.stringify(new URL('./load-app.js', import.meta.url).href)};
    const app = loadApp();
    const g = app.get;
    app.window.showToast = () => app.document.createElement('div');
    const out = [];
    for (const older of [0, 2]) {
      const H = g('HISTORY'); H.undo = []; H.redo = []; H.queue = Promise.resolve();
      const undone = [];
      for (let i = 0; i < older; i += 1) g('beginHistoryEntry')('a' + i).commit({ undo: async () => { undone.push('a' + i); }, redo: async () => {} });
      const running = g('beginHistoryEntry')('running');
      const p = g('undoHistory')();
      await new Promise((r) => setTimeout(r, 0));
      running.abort();
      await p;
      out.push(undone.join(','));
    }
    console.log(JSON.stringify(out));
    app.close();
    process.exit(0);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 4000, encoding: 'utf8' });
  assert.equal(result.signal, null, 'undo hung (killed after 4 s)');
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').pop()), ['', 'a1']);
});

// --- Detail panels (jsdom) ---------------------------------------------------------

const userArb = fc.option(fc.integer({ min: 1, max: 3 }), { nil: null });
const itemArb = fc.record({
  kind: fc.constantFrom('image', 'text', 'link', 'channel'),
  id: fc.nat({ max: 50 }),
  connectionId: fc.option(fc.nat(), { nil: null }),
  ownerId: fc.integer({ min: 1, max: 3 }),
  can: fc.option(fc.record({ manage: fc.boolean(), update: fc.boolean() }), { nil: undefined }),
  arenaUrl: fc.option(fc.constant('https://www.are.na/block/1'), { nil: null }),
});

function makeItem(spec) {
  const item = {
    kind: spec.kind,
    id: spec.id,
    slug: spec.kind === 'channel' ? `ch-${spec.id}` : undefined,
    title: `item ${spec.id}`,
    owner: { id: spec.ownerId },
    can: spec.can,
    arenaUrl: spec.arenaUrl,
    connection: spec.connectionId == null ? null : { id: spec.connectionId, position: 1 },
  };
  item.key = g('itemKey')(item);
  return item;
}

// Actions the detail buttons would run; spied so a click has no effect.
['editViewBlock', 'editItemFlow', 'pickAndTransfer', 'removeFromChannel', 'removeItems', 'openItem', 'closeAllDetailViews'].forEach((name) => spy(name));

test('DET-5: detail-view buttons are exactly the enabled entries meant for it, whatever their labels', () => {
  fc.assert(fc.property(
    fc.boolean(),
    userArb,
    fc.array(itemArb, { minLength: 1, maxLength: 4 }),
    fc.boolean(),
    fc.boolean(),
    (fromPane, userId, specs, hasChannel, readOnly) => {
      STATE.currentUser = userId == null ? null : { id: userId };
      const items = specs.map(makeItem);
      const item = items[0];
      const canEdit = g('canEditItem')(item);
      let expected;
      const sourceEl = document.createElement('div');
      if (fromPane) {
        STATE.layoutMode = 'file';
        const paneEl = document.createElement('div');
        paneEl.className = 'pane';
        paneEl.dataset.paneId = 'p1';
        paneEl.appendChild(sourceEl);
        sourceEl.dataset.key = item.key;
        const pane = { id: 'p1' };
        const store = { readOnly, info: { kind: 'channel', id: 9, slug: 'src' } };
        window.getPane = () => pane;
        window.paneStore = () => store;
        window.selectKeys = () => {};
        window.selectedItems = () => items;
        PANES.selection.paneId = 'p1';
        PANES.selection.keys = new window.Set(items.map((entry) => entry.key));
        const single = items.length === 1;
        const many = single ? '' : ` ${items.length}`;
        expected = [
          single && canEdit && 'edit…',
          !readOnly && `move${many} to channel…`,
          !readOnly && `remove${many} from channel`,
          single && items[0].arenaUrl && 'copy link',
        ].filter(Boolean);
      } else {
        STATE.layoutMode = 'canvas';
        STATE.currentChannelInfo = hasChannel ? { kind: 'channel', id: 9, slug: 'src' } : null;
        STATE.blockById = new window.Map([[ck(item), item]]);
        const inChannel = hasChannel && item.connection?.id != null;
        expected = [
          canEdit && 'edit…',
          inChannel && 'move to channel…',
          inChannel && 'remove from channel',
          item.arenaUrl && 'copy link',
        ].filter(Boolean);
      }
      g('recordDetailSource')(sourceEl, ck(item));

      const container = document.createElement('div');
      g('appendDetailActions')(container, item);
      const buttons = [...container.querySelectorAll('button')];
      assert.deepEqual(buttons.map((b) => b.textContent), expected);
      buttons.forEach((button) => {
        assert.doesNotMatch(button.textContent, /^open|connect|view on are\.na/);
      });

      // keepsDetail ("copy link") leaves the details open; everything else closes them.
      buttons.forEach((button) => {
        calls.closeAllDetailViews.length = 0;
        button.click();
        assert.equal(calls.closeAllDetailViews.length, button.textContent === 'copy link' ? 0 : 1, button.textContent);
      });
    },
  ), { numRuns: 300 });
});

test('DET-5: open…, connect… and view on are.na entries are marked detail:false in every menu builder', () => {
  fc.assert(fc.property(userArb, fc.array(itemArb, { minLength: 1, maxLength: 3 }), (userId, specs) => {
    STATE.currentUser = userId == null ? null : { id: userId };
    const items = specs.map(makeItem);
    STATE.currentChannelInfo = { kind: 'channel', id: 9, slug: 'src' };
    window.paneStore = () => ({ readOnly: false, info: STATE.currentChannelInfo });
    window.selectKeys = () => {};
    window.selectedItems = () => items;
    PANES.selection.paneId = 'p1';
    PANES.selection.keys = new window.Set(items.map((entry) => entry.key));
    const card = document.createElement('div');
    card.dataset.key = items[0].key;
    const menus = [g('viewBlockMenu')(items[0], card), g('paneItemMenu')({ id: 'p1' }, card)];
    menus.forEach((menu) => {
      menu.filter((entry) => entry && entry !== '-')
        .filter((entry) => /^open|connect.*to channel…$|^view on are\.na$/.test(entry.label))
        .forEach((entry) => assert.equal(entry.detail, false, entry.label));
      const copy = menu.find((entry) => entry?.label === 'copy link');
      assert.equal(copy.keepsDetail, true);
    });
  }), { numRuns: 100 });
});

test('DET-6: a late "Recently Surfed" response changes nothing once another detail has opened', async () => {
  window.closeAllDetailViews = originals.closeAllDetailViews;
  const arenaDB = g('arenaDB');
  const realGetHistory = arenaDB.getHistory;
  await fc.assert(fc.asyncProperty(
    fc.constantFrom('replace', 'stacked'),
    fc.array(fc.record({ slug: fc.stringMatching(/^[a-z]{1,8}$/), title: fc.string({ maxLength: 10 }) }), { minLength: 1, maxLength: 5 }),
    async (how, entries) => {
      while (STATE.detailStack.length) g('popDetailView')();
      const pending = deferred();
      arenaDB.getHistory = () => pending.promise;
      const shown = g('showHistoryView')();
      if (how === 'stacked') g('pushDetailView')();
      g('openDetail')({ title: 'Another block' });
      document.getElementById('detail-view-content').textContent = 'block body';
      const before = document.body.innerHTML;
      pending.resolve(entries.map((entry, i) => ({ ...entry, timestamp: Date.now() - i })));
      await shown;
      await tick();
      assert.equal(document.body.innerHTML, before);
      assert.equal(document.querySelectorAll('.list-row').length, 0);
      while (STATE.detailStack.length) g('popDetailView')();
    },
  ), { numRuns: 20 });

  // Control: with nothing opened meanwhile, the rows do show.
  const pending = deferred();
  arenaDB.getHistory = () => pending.promise;
  const shown = g('showHistoryView')();
  pending.resolve([{ slug: 'one', title: 'One', timestamp: Date.now() }]);
  await shown;
  assert.equal(document.querySelectorAll('#detail-view .list-row').length, 1);
  arenaDB.getHistory = realGetHistory;
});

const SLUG = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,15}$/);
const mentionArb = fc.oneof(
  SLUG.map((slug) => ({ href: `/${slug}`, slug })),
  SLUG.map((slug) => ({ href: `/${slug}/`, slug })),
  SLUG.map((slug) => ({ href: `https://abc.test/${slug}`, slug })),
  SLUG.map((slug) => ({ href: `https://are.na/${slug}`, slug })),
  SLUG.map((slug) => ({ href: `https://www.are.na/${slug}`, slug })),
  fc.constantFrom('é', 'ü-ber', '日本').map((slug) => ({ href: `/${encodeURIComponent(slug)}`, slug })),
  SLUG.map((slug) => ({ href: `https://evil.test/${slug}`, slug: null })),
  SLUG.map((slug) => ({ href: `/${slug}/x`, slug: null })),
  SLUG.map((slug) => ({ href: `https://www.are.na/${slug}/channel`, slug: null })),
  fc.constantFrom('javascript:void(0)', 'mailto:x@y.z', '/', 'http://[bad').map((href) => ({ href, slug: null })),
);

test('DET-7: @mention links to are.na profiles open in the app; every other link keeps its href', () => {
  spy('previewUser');
  fc.assert(fc.property(
    fc.array(fc.record({ mention: mentionArb, at: fc.boolean(), pad: fc.constantFrom('', ' ', '\n ') }), { minLength: 1, maxLength: 6 }),
    (links) => {
      const body = document.createElement('div');
      links.forEach(({ mention, at, pad }) => {
        const a = document.createElement('a');
        a.setAttribute('href', mention.href);
        a.textContent = `${pad}${at ? '@' : ''}${mention.slug || 'someone'}`;
        body.appendChild(a);
      });
      g('bindCommentMentionLinks')(body);
      [...body.querySelectorAll('a')].forEach((a, i) => {
        const { mention, at } = links[i];
        calls.previewUser.length = 0;
        const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
        a.dispatchEvent(event);
        if (at && mention.slug) {
          assert.equal(a.getAttribute('href'), `#@${mention.slug}`);
          assert.equal(event.defaultPrevented, true);
          assert.equal(calls.previewUser.length, 1);
          assert.equal(calls.previewUser[0][0], mention.slug);
          assert.equal(calls.previewUser[0][1].stacked, true);
        } else {
          assert.equal(a.getAttribute('href'), mention.href);
          assert.equal(calls.previewUser.length, 0);
        }
      });
    },
  ), { numRuns: 300 });
});

// Catalogue "possible gap" (OPEN-1 class): decodeURIComponent on a malformed escape.
test('DET-7: a malformed % escape in an @mention href does not throw', () => {
  fc.assert(fc.property(fc.constantFrom('%E0%A4%A', '%', '%zz', 'a%E0'), (bad) => {
    const body = document.createElement('div');
    body.innerHTML = `<a href="/${bad}">@someone</a><a href="/lok">@lok</a>`;
    assert.doesNotThrow(() => g('bindCommentMentionLinks')(body));
    assert.equal(body.querySelectorAll('a')[1].getAttribute('href'), '#@lok');
  }));
});

// --- Canvas / Flow layout ----------------------------------------------------------

const idArb = fc.oneof(fc.nat({ max: 500 }), fc.nat({ max: 500 }).map(String));

function addCanvasBlocks(ids) {
  document.querySelectorAll('.block').forEach((el) => el.remove());
  ids.forEach((id) => {
    const el = document.createElement('div');
    el.className = 'block';
    el.dataset.blockId = String(id);
    document.body.appendChild(el);
  });
}

function inBounds({ x, y, rotation }, w, h) {
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(rotation)
    && x >= 0 && x <= Math.max(0, w - 200) && y >= 0 && y <= Math.max(0, h - 300)
    && rotation >= -10 && rotation <= 10;
}

test('LAY-1: new random positions keep the whole 200×300 block on screen; cached ones and the order are kept', () => {
  fc.assert(fc.property(
    fc.integer({ min: 200, max: 4000 }),
    fc.integer({ min: 300, max: 3000 }),
    fc.uniqueArray(idArb, { selector: String, maxLength: 30 }),
    fc.uniqueArray(idArb, { selector: String, maxLength: 10 }),
    fc.uniqueArray(idArb, { selector: String, maxLength: 10 }),
    (w, h, ids, cachedIds, orderIds) => {
      window.innerWidth = w;
      window.innerHeight = h;
      const cached = {};
      cachedIds.forEach((id, i) => { cached[id] = { x: -50 - i, y: 99999, rotation: 45 }; });
      STATE.cachedBlockPositions = { ...cached };
      STATE.cachedBlockOrder = orderIds.slice();
      g('ensureBlockLayout')(ids.map((id) => ({ id })));

      ids.forEach((id) => {
        const pos = STATE.cachedBlockPositions[ck({ id })];
        if (cached[id]) assert.deepEqual(plain(pos), cached[id], 'cached position untouched');
        else assert.ok(inBounds(pos, w, h), `${JSON.stringify(pos)} in ${w}×${h}`);
      });
      const order = plain(STATE.cachedBlockOrder);
      order.forEach((id) => assert.equal(typeof id, 'string'));
      assert.equal(new Set(order).size, order.length, 'each id once');
      ids.forEach((id) => assert.ok(order.includes(String(id))));
      // The saved order of the blocks still here comes first, unchanged.
      const keys = new Set(ids.map(String));
      const kept = orderIds.map(String).filter((id) => keys.has(id));
      assert.deepEqual(order.filter((id) => keys.has(id)).slice(0, kept.length), kept);
    },
  ), { numRuns: 300 });
});

test('LAY-1: tidy up and shuffle keep every block on screen', () => {
  fc.assert(fc.property(
    fc.integer({ min: 201, max: 4000 }),
    fc.integer({ min: 301, max: 3000 }),
    fc.uniqueArray(idArb, { selector: String, maxLength: 60 }),
    fc.constantFrom('tileBlocks', 'shuffleBlocks'),
    (w, h, ids, arrange) => {
      window.innerWidth = w;
      window.innerHeight = h;
      STATE.layoutMode = 'canvas';
      STATE.cachedBlockPositions = {};
      addCanvasBlocks(ids);
      g(arrange)();
      ids.forEach((id) => {
        const pos = STATE.cachedBlockPositions[String(id)];
        assert.ok(inBounds(pos, w, h), `${arrange} ${JSON.stringify(pos)} in ${w}×${h}`);
      });
    },
  ), { numRuns: 300 });
});

// OPEN-3: a window smaller than one block (h-300 < 0 gave y < 0; tileBlocks
// gave NaN at exactly 200×300).
test('OPEN-3: a viewport smaller than one block still places blocks at finite, non-negative positions', () => {
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 4000 }),
    fc.integer({ min: 1, max: 3000 }),
    fc.uniqueArray(idArb, { selector: String, minLength: 1, maxLength: 20 }),
    fc.constantFrom('ensureBlockLayout', 'tileBlocks', 'shuffleBlocks'),
    (w, h, ids, fn) => {
      fc.pre(w <= 200 || h <= 300);
      window.innerWidth = w;
      window.innerHeight = h;
      STATE.layoutMode = 'canvas';
      STATE.cachedBlockPositions = {};
      STATE.cachedBlockOrder = [];
      if (fn === 'ensureBlockLayout') g(fn)(ids.map((id) => ({ id })));
      else { addCanvasBlocks(ids); g(fn)(); }
      ids.forEach((id) => {
        const pos = STATE.cachedBlockPositions[String(id)];
        assert.ok(inBounds(pos, w, h), `${fn} ${JSON.stringify(pos)} in ${w}×${h}`);
      });
    },
  ), { numRuns: 300 });
});

test('LAY-2: the Flow pattern is a content-sized masonry with exactly one gap at every seam, whatever the viewport', () => {
  const realEstimate = window.estimateFlowBlockHeight;
  const realGap = window.getFlowGapPixels;
  const CONFIG = g('CONFIG');
  try {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 20, max: 600 }), { maxLength: 60 }),
      fc.integer({ min: 0, max: 40 }),
      fc.array(fc.record({ w: fc.integer({ min: 320, max: 4000 }), h: fc.integer({ min: 300, max: 3000 }) }), { minLength: 1, maxLength: 3 }),
      (heights, gap, viewports) => {
        window.estimateFlowBlockHeight = (block) => block.h;
        window.getFlowGapPixels = () => gap;
        STATE.allFetchedBlocks = heights.map((h, i) => ({ id: i + 1, h }));
        STATE.cachedBlockOrder = [];
        const patterns = viewports.map(({ w, h }) => {
          window.innerWidth = w;
          window.innerHeight = h;
          return g('buildFlowPattern')();
        });
        const p = patterns[0];
        const n = heights.length;
        const columnCount = Math.max(1, Math.ceil(Math.sqrt(n)));
        assert.equal(p.columns.length, columnCount);
        assert.equal(p.width, columnCount * (CONFIG.flowBlockWidth + gap));

        // (c) model: newest (last) block first, each in the shortest column
        // (lowest index on ties).
        const model = Array.from({ length: columnCount }, () => ({ height: 0, ids: [] }));
        heights.map((h, i) => [h, i]).reverse().forEach(([h, i]) => {
          let c = 0;
          for (let k = 1; k < columnCount; k += 1) if (model[k].height < model[c].height) c = k;
          model[c].ids.push(i + 1);
          model[c].height += h + gap;
        });
        const seen = [];
        p.columns.forEach((column, c) => {
          assert.deepEqual(plain(column.items.map((item) => item.block.id)), model[c].ids);
          let y = 0;
          column.items.forEach((item) => {
            assert.equal(item.y, y, '(b) one gap between blocks');
            y += item.height + gap;
            seen.push(item.block.id);
          });
          assert.equal(column.height, y, '(a) column height = Σ(h + gap): seam gap is exactly one gap');
        });
        assert.equal(seen.length, n);
        assert.equal(new Set(seen).size, n);

        // (e) the viewport doesn't matter.
        const shape = (pattern) => plain(pattern.columns.map((column) => ({ height: column.height, items: column.items.map((item) => [item.block.id, item.y]) })));
        patterns.slice(1).forEach((other) => {
          assert.deepEqual(shape(other), shape(p));
          assert.equal(other.width, p.width);
        });
      },
    ), { numRuns: 300 });
  } finally {
    window.estimateFlowBlockHeight = realEstimate;
    window.getFlowGapPixels = realGap;
  }
});

test('LAY-4: flow drawn from the newest blocks keeps every block in place as the older ones arrive', () => {
  const realEstimate = window.estimateFlowBlockHeight;
  const realGap = window.getFlowGapPixels;
  try {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 20, max: 600 }), { minLength: 1, maxLength: 80 }),
      fc.integer({ min: 0, max: 40 }),
      fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 0, max: 300 }),
      (heights, gap, cuts, growth) => {
        const n = heights.length;
        const blocks = heights.map((h, i) => ({ id: i + 1, h }));
        // Images measured while flow is open would change estimates; placed
        // blocks keep the height they were placed with.
        let bump = 0;
        window.estimateFlowBlockHeight = (block) => block.h + bump;
        window.getFlowGapPixels = () => gap;
        STATE.flowColumnBasis = n;
        // The newest k blocks arrive first, then more, oldest last.
        const sizes = [...new Set(cuts.map((c) => 1 + (c % n)).concat(n))].sort((x, y) => x - y);
        const shared = new Map();
        const where = (pattern) => {
          const at = new Map();
          pattern.columns.forEach((column, c) => column.items.forEach((item) => at.set(item.block.id, [c, item.y, item.height])));
          return at;
        };
        let previous = null;
        sizes.forEach((k) => {
          STATE.allFetchedBlocks = blocks.slice(n - k);
          STATE.cachedBlockOrder = [];
          const now = where(g('buildFlowPattern')(shared));
          assert.equal(now.size, k);
          assert.deepEqual(plain(now.get(n)), [0, 0, heights[n - 1]], 'the newest block is first, top of column 0');
          if (previous) previous.forEach((spot, id) => assert.deepEqual(plain(now.get(id)), plain(spot), `block ${id} stays put`));
          previous = now;
          bump += growth;
        });
      },
    ), { numRuns: 300 });
  } finally {
    window.estimateFlowBlockHeight = realEstimate;
    window.getFlowGapPixels = realGap;
    STATE.flowColumnBasis = null;
  }
});

test('LAY-2: a resize in Flow only re-renders the viewport; the pattern is not rebuilt', () => {
  const realBuild = window.buildFlowPattern;
  const realRender = window.renderFlowViewport;
  let built = 0;
  let rendered = 0;
  window.buildFlowPattern = () => { built += 1; return realBuild(); };
  window.renderFlowViewport = () => { rendered += 1; };
  const savedFlow = STATE.flow;
  try {
    STATE.layoutMode = 'flow';
    STATE.flow = { pattern: {} };
    window.innerWidth = 777;
    window.innerHeight = 555;
    g('handleResize')();
    assert.equal(built, 0);
    assert.equal(rendered, 1);
  } finally {
    STATE.flow = savedFlow;
    STATE.layoutMode = 'canvas';
    window.buildFlowPattern = realBuild;
    window.renderFlowViewport = realRender;
  }
});

test('LAY-3: in Flow or File, the DOM batch loader adds no blocks and stops itself', () => {
  fc.assert(fc.property(
    fc.constantFrom('flow', 'file'),
    fc.integer({ min: 0, max: 120 }),
    fc.integer({ min: 0, max: 40 }),
    fc.boolean(),
    (mode, total, shown, useOrder) => {
      document.querySelectorAll('.block').forEach((el) => el.remove());
      const blocks = Array.from({ length: total }, (_, i) => ({ id: i + 1, kind: 'text', title: `b${i}` }));
      STATE.layoutMode = mode;
      STATE.isLoading = false;
      STATE.allFetchedBlocks = blocks;
      STATE.blockById = new window.Map(blocks.map((b) => [ck(b), b]));
      STATE.cachedBlockOrder = useOrder ? blocks.map((b) => String(b.id)) : [];
      STATE.currentlyDisplayedBlocks = Math.min(shown, total);
      STATE.visibleBlockIds = new window.Set();
      STATE.loadFrameId = window.requestAnimationFrame(() => {});
      if ('loadIntervalId' in STATE) STATE.loadIntervalId = 1;
      g('loadMoreBlocks')();
      assert.equal(document.querySelectorAll('.block').length, 0);
      assert.equal(STATE.currentlyDisplayedBlocks, Math.min(shown, total));
      assert.equal(STATE.loadFrameId ?? null, null, 'the frame loop is stopped');
      assert.equal(STATE.isLoading, false);
    },
  ), { numRuns: 200 });
  STATE.layoutMode = 'canvas';
});

test.after(() => app.close());

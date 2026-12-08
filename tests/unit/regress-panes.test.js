// Regression tests for fixed File-mode bugs: stores (PANE-*), connect / move /
// remove / reorder (XFER-*), pane UI (PUI-*) and the list header (LAY-5).
// Each test is named after its id in the bug catalogue. Where the bug is
// input-shaped the test is a fast-check property, mostly run against the
// in-memory Are.na (tests/fake-arena.js) through the app's real API layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp, createFakeArena } from './load-app.js';

const AUTH = { authorization: 'Bearer t' };
const API = 'https://api.are.na/v3';

// One app per test file section; `fresh()` swaps in a new fake server and
// clears File mode, history and toasts between property runs.
function boot() {
  const app = loadApp({ storage: { arenaAccessToken: 't' } });
  const g = app.get;
  const w = app.window;
  g('STATE').currentUser = { id: 1, slug: 'u', name: 'u' };
  // Failed loads are part of the scenarios: keep their console.error quiet.
  w.console = { ...console, error() {}, warn() {} };
  // The write queue spaces writes 120 ms apart (WRITE_SPACING_MS). Only
  // that wait is skipped, so properties with many writes stay fast.
  const realSetTimeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 120 ? 0 : ms, ...rest);
  const toasts = [];
  w.showToast = (options = {}) => { toasts.push(String(options.message)); };
  w.confirmRemoval = async () => true;
  w.confirmMove = async () => true;
  let arena = null;

  function fresh() {
    arena = createFakeArena({ me: 'u', token: 't' });
    arena.addUser('u');
    w.fetch = arena.fetch;
    if (g('PANES.active')) g('exitPanesMode()');
    w.localStorage.removeItem('panesLayout');
    g('PANES.stores = new Map(); PANES.root = null; PANES.focusedId = null; PANES.selection = { paneId: null, keys: new Set(), anchorKey: null }; PANES.nextId = 1;');
    g('HISTORY.undo = []; HISTORY.redo = []; HISTORY.queue = Promise.resolve();');
    toasts.length = 0;
    return arena;
  }

  const tick = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
  // Wait for queued writes and store loads to finish.
  async function settle() {
    for (let i = 0; i < 2000; i += 1) {
      await tick();
      const queued = g('arenaAPI.writeQueueState()').queued;
      const loading = [...g('PANES.stores').values()].some((store) => store.loading);
      if (!queued && !loading) {
        await tick();
        return;
      }
    }
    throw new Error('app did not settle');
  }

  // Fail the n-th (0-based) request matching `pred` with a 500, once.
  function failNth(pred, n) {
    let count = 0;
    const attempts = [];
    w.fetch = async (input, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const url = typeof input === 'string' ? input : input.url;
      if (pred(method, url)) {
        const index = count++;
        attempts.push(index);
        if (index === n) {
          return new Response(JSON.stringify({ error: 'injected' }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
      }
      return arena.fetch(input, init);
    };
    return attempts;
  }

  return { app, g, w, toasts, fresh, settle, failNth, tick, get arena() { return arena; } };
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const blockKeys = (ids) => ids.map((id) => `Block:${id}`);
const isPrefix = (prefix, full) => prefix.length <= full.length && prefix.every((key, i) => key === full[i]);
const countOf = (list, value) => list.filter((entry) => entry === value).length;
const writes = (arena, from = 0) => arena.log.slice(from).filter((entry) => entry.method !== 'GET');

function serverDelete(arena, connectionId) {
  return arena.handle('DELETE', `${API}/connections/${connectionId}`, null, AUTH).status;
}

// A random binary pane tree (2+ panes), as a shape to build fresh each run.
const treeShape = fc.letrec((tie) => ({
  node: fc.oneof({ depthSize: 'small', withCrossShrink: true }, fc.constant('pane'), tie('split')),
  split: fc.record({ dir: fc.constantFrom('row', 'column'), a: tie('node'), b: tie('node') }),
})).split;

function buildTree(shape, slugFor = () => null) {
  let n = 0;
  const build = (node) => {
    n += 1;
    if (node === 'pane') {
      return { type: 'pane', id: `p${n}`, slug: slugFor(n), sort: 'position', view: 'grid', size: 'medium', back: [], fwd: [] };
    }
    return { type: 'split', id: `s${n}`, dir: node.dir, ratio: 0.5, a: build(node.a), b: build(node.b) };
  };
  const root = build(shape);
  return { root, nextId: n + 1 };
}

function panesOf(node, out = []) {
  if (!node) return out;
  if (node.type === 'pane') out.push(node);
  else { panesOf(node.a, out); panesOf(node.b, out); }
  return out;
}

// ---------------------------------------------------------------------------
// File mode stores
// ---------------------------------------------------------------------------

// Model: the server's list S (top first). Loading pages, removing loaded
// items (server + local, as remove/move do) and, optionally, someone else
// adding on top. The loaded list must always be a prefix of S (without the
// items added after it was loaded), with no duplicates, and all of it once
// there are no more pages.
async function pane1Property(env, { withAdds }) {
  const { g } = env;
  const commands = [
    { weight: 3, arbitrary: fc.constant({ type: 'more' }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant('remove'), picks: fc.uniqueArray(fc.nat(400), { minLength: 1, maxLength: 6 }), everywhere: fc.boolean() }) },
  ];
  if (withAdds) commands.push({ weight: 1, arbitrary: fc.record({ type: fc.constant('add'), count: fc.integer({ min: 1, max: 3 }) }) });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 260 }), fc.array(fc.oneof(...commands), { maxLength: 10 }), async (size, cmds) => {
    const arena = env.fresh();
    const channel = arena.seedChannel('c', size, { kinds: ['Text'] });
    const store = g('getStoreFor')('c', 'position');
    await g('loadStorePage')(store, { reset: true });
    const unseen = new Set(); // added on top after the list was loaded
    const check = (where) => {
      const keys = Array.from(store.items, (item) => item.key);
      const expected = blockKeys(arena.order('c').filter((id) => !unseen.has(id)));
      assert.equal(new Set(keys).size, keys.length, `${where}: no duplicates`);
      assert.ok(isPrefix(keys, expected), `${where}: loaded list ${keys.join()} is a prefix of the server's ${expected.join()}`);
      if (!g('hasMorePages')(store)) assert.deepEqual(keys, expected, `${where}: fully loaded list equals the server`);
    };
    check('initial');
    for (const cmd of cmds) {
      if (cmd.type === 'more') {
        await g('loadStorePage')(store);
      } else if (cmd.type === 'remove') {
        if (!store.items.length) continue;
        const items = [...new Set(cmd.picks.map((i) => store.items[i % store.items.length]))];
        items.forEach((item) => assert.equal(serverDelete(arena, item.connection.id), 204));
        const keys = g('new Set()');
        items.forEach((item) => keys.add(item.key));
        // removeKeysLocally (remove / move) and the all-stores sweep that
        // deleteChannelFlow does both go through dropKeysFromStores.
        if (cmd.everywhere) g('dropKeysFromStores')(Array.from(g('PANES.stores').values()), keys);
        else g('removeKeysLocally')(channel.id, keys);
      } else {
        for (let i = 0; i < cmd.count; i += 1) {
          const block = arena.addBlock('Text');
          arena.connect('c', block.id);
          unseen.add(block.id);
        }
      }
      check(cmd.type);
    }
    for (let i = 0; i < 20 && g('hasMorePages')(store); i += 1) await g('loadStorePage')(store);
    check('drained');
  }), { numRuns: withAdds ? 300 : 150 });
}

test('PANE-1: "load more" after local removals never skips or repeats items (model-based)', async () => {
  const env = boot();
  const { g } = env;
  await pane1Property(env, { withAdds: false });
  // The catalogue's counterexample: 120 items, page 1 loaded, 1–3 removed.
  const arena = env.fresh();
  const channel = arena.seedChannel('c', 120, { kinds: ['Text'] });
  const store = g('getStoreFor')('c', 'position');
  await g('loadStorePage')(store, { reset: true });
  const gone = store.items.slice(0, 3);
  gone.forEach((item) => serverDelete(arena, item.connection.id));
  const keys = g('new Set()');
  gone.forEach((item) => keys.add(item.key));
  g('removeKeysLocally')(channel.id, keys);
  await g('loadStorePage')(store);
  await g('loadStorePage')(store);
  assert.deepEqual(Array.from(store.items, (item) => item.key), blockKeys(arena.order('c')));
  env.app.close();
});

test('PANE-1: items someone else adds on top don\'t get appended mid-list by a shifted "load more"', {
  todo: 'PANE-1 open: after a local removal (store.shift > 0) load more re-reads from an earlier page, so a block another client connected on top meanwhile is appended at the bottom of the loaded list (and renumbered with a wrong position). E.g. 51 items, page 1 loaded, someone adds X on top, remove the top item, load more → [...49 items, X, last]',
}, async () => {
  const env = boot();
  await pane1Property(env, { withAdds: true });
  env.app.close();
});

test('PANE-2: a superseded load never writes the store (info, items, error)', async () => {
  const env = boot();
  const { g } = env;
  const api = g('arenaAPI');
  const realGetChannel = api.getChannel;
  const realContents = api.getChannelContentsPage;
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.integer({ min: 1, max: 3 }),
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
    fc.array(fc.nat(3), { minLength: 3, maxLength: 3 }),
    async (s, resets, fails, waits) => {
      env.fresh();
      const store = g('getStoreFor')('c', 'position');
      let tag = 0;
      let contentsCalls = 0;
      api.getChannel = (slug) => {
        const mine = tag;
        return s.schedule(Promise.resolve(), `getChannel L${mine}`).then(() => {
          if (fails[mine]) throw Object.assign(new Error(`L${mine} failed`), { status: 500 });
          return { kind: 'channel', id: 7, slug, title: `L${mine}`, can: null };
        });
      };
      api.getChannelContentsPage = () => {
        const call = contentsCalls++;
        return s.schedule(Promise.resolve(), `contents #${call}`).then(() => ({
          data: [{ kind: 'text', id: 100 + call, key: `Block:${100 + call}`, connection: { id: 500 + call } }],
          meta: { current_page: 1, has_more_pages: false, total_count: 1 },
        }));
      };
      // L0 opens the channel (not a reset); L1..Lresets are reloads.
      const loads = [g('loadStorePage')(store)];
      for (let i = 1; i <= resets; i += 1) {
        for (let k = 0; k < waits[i - 1] && s.count() > 0; k += 1) await s.waitOne();
        tag = i;
        loads.push(g('loadStorePage')(store, { reset: true }));
      }
      tag = -1;
      let finished = false;
      const all = Promise.all(loads).then(() => { finished = true; });
      // A load schedules its contents request only after its info arrives.
      while (!finished) {
        if (s.count() > 0) await s.waitOne();
        else await env.tick();
      }
      await all;
      const last = resets;
      assert.equal(store.loading, false, 'not left loading');
      if (!fails[last]) {
        assert.equal(store.info?.title, `L${last}`, `info comes from the newest load (${s.report().map((r) => r.label).join(' → ')})`);
        assert.equal(store.error, null, 'no error from an older load');
        assert.equal(store.items.length, 1, 'items from one load only');
      } else {
        assert.ok(store.error, 'the newest load failed and says so');
        assert.match(store.error.message, new RegExp(`L${last} failed`));
      }
    },
  ), { numRuns: 300 });
  api.getChannel = realGetChannel;
  api.getChannelContentsPage = realContents;
  env.app.close();
});

test('PANE-3: "try again" after a failed reload repeats the reload, not one more page', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 220 }),
    fc.integer({ min: 1, max: 5 }),
    fc.constantFrom('open', 'reload', 'more'),
    fc.nat(12),
    fc.nat(3),
    async (size, pagesWanted, failing, removedOnServer, addedOnServer) => {
      const arena = env.fresh();
      arena.seedChannel('c', size, { kinds: ['Text'] });
      const store = g('getStoreFor')('c', 'position');
      if (failing !== 'open') {
        await g('loadStorePage')(store, { reset: true, pages: pagesWanted });
        if (failing === 'more' && !g('hasMorePages')(store)) return;
        if (failing === 'reload') {
          // The server moved on since the list was loaded: that's why one reloads.
          arena.order('c').slice(0, removedOnServer).forEach((id) => {
            const conn = [...arena.connections.values()].find((c) => c.itemId === id);
            serverDelete(arena, conn.id);
          });
          for (let i = 0; i < addedOnServer; i += 1) arena.connect('c', arena.addBlock('Text').id);
        }
      }
      const pagesBefore = store.page;
      arena.state.failNext.push({ method: 'GET', path: /\/contents$/, status: 500 });
      if (failing === 'open') await g('loadStorePage')(store);
      else if (failing === 'reload') await g('reloadStore')(store);
      else await g('loadStorePage')(store);
      assert.ok(store.error, 'the load failed');
      const wasReset = failing !== 'more';
      assert.equal(store.errorWasReset, wasReset, 'errorWasReset says whether the failed load was a reload');

      const footer = g('buildPaneFooter')({ id: 'p1' }, store);
      const retry = [...footer.querySelectorAll('button')].find((button) => button.textContent === 'try again');
      assert.ok(retry, 'footer offers "try again"');
      retry.click();
      await env.settle();
      assert.equal(store.error, null, 'retry succeeded');
      const server = blockKeys(arena.order('c'));
      const keys = Array.from(store.items, (item) => item.key);
      const expectedLength = Math.min(server.length, g('PANES_PAGE_SIZE') * (failing === 'more' ? pagesBefore + 1 : Math.max(1, pagesBefore)));
      assert.deepEqual(keys, server.slice(0, expectedLength), 'after the retry the list is the server\'s, as far as it was loaded');
    },
  ), { numRuns: 120 });
  env.app.close();
});

test('PANE-3: coming back online repeats a failed reload', async () => {
  const env = boot();
  const { g, w } = env;
  const arena = env.fresh();
  arena.seedChannel('c', Math.round(g('PANES_PAGE_SIZE') * 1.3), { kinds: ['Text'] });
  g('enterPanesMode')('c');
  await env.settle();
  const store = g('paneStore(focusedPane())');
  await g('loadStorePage')(store);
  assert.equal(store.page, 2);
  arena.order('c').slice(0, 5).forEach((id) => {
    const conn = [...arena.connections.values()].find((c) => c.itemId === id);
    serverDelete(arena, conn.id);
  });
  arena.state.failNext.push({ method: 'GET', path: /\/contents$/, status: 500 });
  await g('reloadStore')(store);
  assert.ok(store.error && store.errorWasReset);
  w.dispatchEvent(new w.Event('online'));
  await env.settle();
  assert.equal(store.error, null);
  assert.deepEqual(Array.from(store.items, (item) => item.key), blockKeys(arena.order('c')).slice(0, 2 * g('PANES_PAGE_SIZE')));
  g('exitPanesMode')();
  env.app.close();
});

test('PANE-4: a hidden pane (no height) never loads more; a visible one loads near the bottom', () => {
  const env = boot();
  const { g, w } = env;
  env.fresh();
  const original = w.loadStorePage;
  let calls = 0;
  w.loadStorePage = () => { calls += 1; };
  const pane = g('createPaneNode')('c');
  g('PANES').root = pane;
  const element = w.document.createElement('section');
  const body = w.document.createElement('div');
  body.className = 'pane-body';
  element.appendChild(body);
  g('PANES.paneEls').set(pane.id, element);
  const store = g('paneStore')(pane);
  store.info = { id: 1, slug: 'c', title: 'c' };
  store.page = 1;
  fc.assert(fc.property(
    fc.record({ clientHeight: fc.oneof(fc.constant(0), fc.nat(2000)), scrollTop: fc.nat(6000), scrollHeight: fc.nat(8000) }),
    fc.boolean(), fc.boolean(), fc.boolean(),
    (box, loading, hasMore, failed) => {
      Object.entries(box).forEach(([key, value]) => Object.defineProperty(body, key, { value, configurable: true, writable: true }));
      store.loading = loading;
      store.meta = { has_more_pages: hasMore, total_count: 1000 };
      store.error = failed ? new Error('x') : null;
      calls = 0;
      g('maybeLoadMore')(pane.id);
      // How far ahead a visible pane starts loading is a tuning choice; only
      // the edges are pinned: hidden or busy never, scrolled to the end always.
      if (box.clientHeight === 0 || loading || !hasMore || failed) assert.equal(calls, 0, 'no load');
      else if (box.scrollTop + box.clientHeight >= box.scrollHeight) assert.equal(calls, 1, 'at the end: loads');
      else assert.ok(calls <= 1);
    },
  ), { numRuns: 2000, examples: [[{ clientHeight: 0, scrollTop: 0, scrollHeight: 0 }, false, true, false]] });
  w.loadStorePage = original;
  env.app.close();
});

test('PANE-5: stores are pruned with the panes that show them (open / split / close / sort)', async () => {
  const env = boot();
  const { g } = env;
  const slugs = ['a', 'b', 'c'];
  const sorts = ['position', 'position-asc', 'added-desc', 'added-asc'];
  const command = fc.oneof(
    fc.record({ type: fc.constant('open'), pane: fc.nat(), slug: fc.constantFrom(...slugs) }),
    fc.record({ type: fc.constant('split'), pane: fc.nat(), slug: fc.option(fc.constantFrom(...slugs)) }),
    fc.record({ type: fc.constant('close'), pane: fc.nat() }),
    fc.record({ type: fc.constant('sort'), pane: fc.nat(), sort: fc.constantFrom(...sorts) }),
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 25 }), async (commands) => {
    const arena = env.fresh();
    slugs.forEach((slug) => arena.seedChannel(slug, 3, { kinds: ['Text'] }));
    g('enterPanesMode')('a');
    for (const cmd of commands) {
      // Loads in flight when a prune runs are kept (and dropped by the next
      // prune); start each step from a settled state so leftovers show.
      await env.settle();
      const panes = g('allPanes()');
      const pane = panes[cmd.pane % panes.length];
      if (cmd.type === 'open') g('openInPane')(pane, cmd.slug);
      else if (cmd.type === 'split') g('splitPane')(pane.id, 'row', cmd.slug ?? undefined);
      else if (cmd.type === 'close') g('closePane')(pane.id);
      else if (pane.slug) g('setPaneSort')(pane, cmd.sort);
      const used = new Set(g('allPanes()').filter((p) => p.slug).map((p) => `${p.slug}|${p.sort}`));
      for (const [key, store] of g('PANES.stores')) {
        assert.ok(used.has(key) || store.loading, `store ${key} is shown by a pane or still loading (after ${cmd.type})`);
      }
    }
    await env.settle();
    g('exitPanesMode')();
    assert.equal(g('PANES.stores.size'), 0, 'leaving File mode frees every store');
  }), { numRuns: 60 });
  env.app.close();
});

test('PANE-5: ensureStoreFresh reloads iff forced, never loaded, or older than PANE_STALE_MS', () => {
  const env = boot();
  const { g, w } = env;
  env.fresh();
  const stale = g('PANE_STALE_MS');
  const originals = { loadStorePage: w.loadStorePage, reloadStore: w.reloadStore };
  let reloads = 0;
  w.loadStorePage = () => { reloads += 1; };
  w.reloadStore = () => { reloads += 1; };
  fc.assert(fc.property(
    fc.boolean(), fc.boolean(), fc.nat(3), fc.boolean(),
    fc.oneof(fc.integer({ min: 0, max: stale - 2000 }), fc.integer({ min: stale + 2000, max: 100 * stale })),
    (force, loading, page, hasInfo, age) => {
      const store = { slug: 'c', sort: 'position', items: [], loading, page, info: hasInfo ? { id: 1 } : null, loadedAt: g('Date.now()') - age };
      reloads = 0;
      g('ensureStoreFresh')(store, { force });
      const expected = force || (!loading && (page === 0 || !hasInfo || age > stale));
      assert.equal(reloads, expected ? 1 : 0);
    },
  ), { numRuns: 1000 });
  Object.assign(w, originals);
  env.app.close();
});

test('PANE-6: changing one pane\'s sort keeps another pane\'s selection', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(
    fc.constantFrom('position-asc', 'added-desc', 'added-asc'),
    fc.boolean(),
    fc.uniqueArray(fc.nat(4), { minLength: 1, maxLength: 5 }),
    async (sort, selectInFirst, picks) => {
      const arena = env.fresh();
      arena.seedChannel('a', 5, { kinds: ['Text'] });
      arena.seedChannel('b', 5, { kinds: ['Text'] });
      g('enterPanesMode')('a');
      const first = g('focusedPane()');
      const second = g('splitPane')(first.id, 'row', 'b');
      await env.settle();
      const [selected, other] = selectInFirst ? [first, second] : [second, first];
      const keys = picks.map((i) => g('paneStore')(selected).items[i].key);
      g('selectKeys')(selected.id, keys, keys[0]);
      g('setPaneSort')(other, sort);
      assert.equal(g('PANES.selection.paneId'), selected.id, 'selection stays in its pane');
      assert.deepEqual([...g('PANES.selection.keys')].sort(), keys.slice().sort(), 'same keys');
      // The pane whose own sort changes does drop its selection.
      g('setPaneSort')(selected, sort);
      assert.equal(g('PANES.selection.keys.size'), 0);
      await env.settle();
      g('exitPanesMode')();
    },
  ), { numRuns: 25 });
  env.app.close();
});

// Saved layouts: valid trees with junk sprinkled in, and plain junk.
const junk = fc.oneof(fc.anything(), fc.string(), fc.nat(), fc.constant(null), fc.constant(undefined));
const idArb = fc.oneof(fc.string(), fc.nat(), fc.nat(60).map((n) => `p${n}`), fc.nat(60).map((n) => `s${n}`), junk);
const savedNode = fc.letrec((tie) => ({
  node: fc.oneof({ depthSize: 'small', withCrossShrink: true }, tie('pane'), tie('split'), junk),
  pane: fc.record({
    type: fc.constant('pane'),
    id: idArb,
    slug: fc.oneof(fc.constantFrom('a', 'b', '@u', '!feed', ''), junk),
    sort: fc.oneof(fc.constantFrom('position', 'position-asc', 'added-desc', 'added-asc', 'newest', 'oldest', 'bogus'), junk),
    view: fc.oneof(fc.constantFrom('grid', 'list'), junk),
    size: fc.oneof(fc.constantFrom('small', 'medium', 'large', 'huge'), junk),
    back: fc.oneof(fc.array(fc.oneof(fc.constantFrom('a', 'b', ''), junk), { maxLength: 30 }), junk),
    fwd: fc.oneof(fc.array(fc.oneof(fc.constantFrom('a', 'b', ''), junk), { maxLength: 30 }), junk),
  }, { requiredKeys: ['type'] }),
  split: fc.record({
    type: fc.constant('split'),
    id: idArb,
    dir: fc.oneof(fc.constantFrom('row', 'column'), junk),
    ratio: fc.oneof(fc.double(), fc.constantFrom(0, 1, 0.5, '0.3', -1, 2), junk),
    a: tie('node'),
    b: tie('node'),
  }, { requiredKeys: ['type', 'a', 'b'] }),
})).node;

function checkRestoredLayout(g, where) {
  const sizes = plain(g('PANE_SIZES'));
  const sorts = Object.keys(plain(g('PANE_SORTS')));
  const ids = [];
  let maxSuffix = 0;
  const walk = (node) => {
    assert.ok(node && typeof node === 'object', `${where}: node exists`);
    ids.push(node.id);
    maxSuffix = Math.max(maxSuffix, Number(String(node.id).slice(1)) || 0);
    if (node.type === 'pane') {
      assert.ok(node.slug === null || (typeof node.slug === 'string' && node.slug.length > 0), `${where}: slug ${node.slug}`);
      for (const list of [node.back, node.fwd]) {
        assert.ok(Array.isArray(list) && list.length <= 20 && list.every((s) => typeof s === 'string' && s.length > 0), `${where}: history list`);
      }
      assert.ok(['grid', 'list'].includes(node.view));
      assert.ok(sizes.includes(node.size));
      assert.ok(sorts.includes(node.sort), `${where}: sort ${node.sort}`);
      return;
    }
    assert.equal(node.type, 'split');
    assert.ok(['row', 'column'].includes(node.dir));
    assert.ok(node.ratio >= 0.1 && node.ratio <= 0.9, `${where}: ratio ${node.ratio}`);
    walk(node.a);
    walk(node.b);
  };
  walk(g('PANES.root'));
  assert.ok(g('getPane(PANES.focusedId)'), `${where}: focused pane exists`);
  assert.ok(g('PANES.nextId') > maxSuffix, `${where}: nextId ${g('PANES.nextId')} above every id suffix ${maxSuffix}`);
  // No sequence of new panes / splits reuses an id already in the tree.
  const existing = new Set(ids.map(String));
  for (let i = 0; i < 6; i += 1) {
    const pane = g('createPaneNode()');
    const split = g('splitNode')('row', pane, pane);
    assert.ok(!existing.has(pane.id) && !existing.has(split.id), `${where}: new ids ${pane.id}/${split.id} are unused`);
    existing.add(pane.id);
    existing.add(split.id);
  }
}

test('PANE-7: restoring a saved layout never throws and yields a well-formed tree with fresh ids', () => {
  const env = boot();
  const { g, w } = env;
  env.fresh();
  const legacy = { newest: 'added-desc', oldest: 'added-asc' };
  fc.assert(fc.property(
    fc.oneof(
      { weight: 4, arbitrary: fc.record({ root: savedNode, focusedId: idArb }) },
      { weight: 1, arbitrary: fc.json() },
      { weight: 1, arbitrary: fc.string() },
    ),
    (saved) => {
      g('PANES.root = null; PANES.focusedId = null; PANES.nextId = 1;');
      let raw;
      try { raw = typeof saved === 'string' ? saved : JSON.stringify(saved); } catch { return; }
      if (raw === undefined) return;
      w.localStorage.setItem('panesLayout', raw);
      const parsed = (() => { try { return JSON.parse(raw); } catch { return null; } })();
      const result = g('loadSavedLayout()');
      assert.equal(typeof result, 'boolean');
      if (!result) return;
      checkRestoredLayout(g, raw.slice(0, 200));
      // Legacy sort names map to their replacements.
      const before = panesOf(parsed.root);
      const after = panesOf(g('PANES.root'));
      before.forEach((pane, i) => {
        if (legacy[pane.sort]) assert.equal(after[i].sort, legacy[pane.sort]);
      });
    },
  ), {
    numRuns: 3000,
    examples: [[{ root: { type: 'split', id: 's9', dir: 'row', a: { type: 'pane', id: 'p1', slug: 42, back: [null] }, b: { type: 'pane', id: 'p2' } } }]],
  });
  env.app.close();
});

test('PANE-7: a saved id with a huge or non-finite suffix still yields unused new ids', { todo: 'PANE-7 open edge: "p1e400" / "p9007199254740993" make nextId Infinity or > 2^53, so nextId++ stops increasing and new panes share ids' }, () => {
  const env = boot();
  const { g, w } = env;
  env.fresh();
  for (const id of ['p1e400', 'p9007199254740993']) {
    w.localStorage.setItem('panesLayout', JSON.stringify({ root: { type: 'split', id: 's1', dir: 'row', a: { type: 'pane', id }, b: { type: 'pane', id: 'p2' } } }));
    assert.equal(g('loadSavedLayout()'), true);
    const a = g('createPaneNode()');
    const b = g('createPaneNode()');
    assert.notEqual(a.id, b.id, `two new panes after restoring ${id} get distinct ids`);
    assert.notEqual(a.id, id);
  }
  env.app.close();
});

test('PANE-8: saveLayoutNow never throws, and exitPanesMode fully exits, when storage throws', async () => {
  const env = boot();
  const { g, w } = env;
  const arena = env.fresh();
  arena.seedChannel('a', 3, { kinds: ['Text'] });
  const proto = w.Storage.prototype;
  const realSetItem = proto.setItem;
  const thrower = (name) => function setItem() { throw new w.DOMException('storage refused', name); };
  try {
    fc.assert(fc.property(treeShape, fc.constantFrom('QuotaExceededError', 'SecurityError'), (shape, name) => {
      const { root, nextId } = buildTree(shape, (n) => (n % 2 ? 'a' : null));
      g('PANES').root = root;
      g('PANES').nextId = nextId;
      g('PANES').focusedId = panesOf(root)[0].id;
      proto.setItem = thrower(name);
      try {
        g('saveLayoutNow()');
      } finally {
        proto.setItem = realSetItem;
      }
    }), { numRuns: 300 });

    env.fresh().seedChannel('a', 3, { kinds: ['Text'] });
    g('enterPanesMode')('a');
    g('splitPane')(g('PANES.focusedId'), 'row', 'a');
    await env.settle();
    proto.setItem = thrower('QuotaExceededError');
    g('saveLayout()'); // a debounced save pending too
    assert.doesNotThrow(() => g('exitPanesMode()'));
    assert.equal(g('PANES.active'), false);
    assert.equal(w.document.getElementById('pane-workspace'), null, 'workspace removed');
    assert.equal(g('PANES.stores.size'), 0, 'stores cleared');
    assert.equal(w.document.body.classList.contains('panes-mode'), false);
    await env.tick(250);
  } finally {
    proto.setItem = realSetItem;
  }
  env.app.close();
});

// ---------------------------------------------------------------------------
// Connect / move / remove / reorder
// ---------------------------------------------------------------------------

async function loadedItems(env, slug) {
  const store = env.g('getStoreFor')(slug, 'position');
  await env.g('loadStorePage')(store, { reset: true });
  return store;
}

test('XFER-1: dropping onto the source channel itself makes no writes and no history', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 5 }),
    fc.boolean(), fc.boolean(), fc.boolean(),
    async (count, sourceAsString, targetAsString, move) => {
      const arena = env.fresh();
      const channel = arena.seedChannel('c', count, { kinds: ['Text'] });
      const store = await loadedItems(env, 'c');
      const id = (asString) => (asString ? String(channel.id) : channel.id);
      const before = arena.log.length;
      await g('transferItems')({
        items: store.items.slice(),
        sourceChannel: { ...store.info, id: id(sourceAsString) },
        targetChannel: { ...store.info, id: id(targetAsString) },
        move,
      });
      await env.settle();
      assert.deepEqual(writes(arena, before), [], 'no connect, no delete');
      assert.equal(g('HISTORY.undo.length'), 0);
      assert.deepEqual(blockKeys(arena.order('c')), Array.from(store.items, (item) => item.key));
    },
  ), { numRuns: 40 });
  env.app.close();
});

test('XFER-1: a channel is never connected into itself, whatever the id type', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.boolean(), fc.boolean(), async (blocks, idAsString, withSource) => {
    const arena = env.fresh();
    const user = arena.addChannel({ slug: 'mine' });
    const target = arena.addChannel({ slug: 't' });
    const other = arena.addChannel({ slug: 'o' });
    arena.connect('mine', target.id, 'Channel');
    arena.connect('mine', other.id, 'Channel');
    for (let i = 0; i < blocks; i += 1) arena.connect('mine', arena.addBlock('Text').id);
    const source = await loadedItems(env, 'mine');
    const targetInfo = await g('arenaAPI').getChannel('t');
    const items = source.items.map((item) => (item.kind === 'channel' && idAsString ? { ...item, id: String(item.id) } : item));
    const before = arena.log.length;
    await g('transferItems')({ items, sourceChannel: withSource ? source.info : null, targetChannel: targetInfo, move: false });
    await env.settle();
    const connects = writes(arena, before).filter((entry) => entry.path === '/connections');
    assert.ok(connects.every((entry) => !(entry.body.connectable_type === 'Channel' && String(entry.body.connectable_id) === String(target.id))), 'target never connected into itself');
    assert.equal(connects.length, items.length - 1, 'everything else was connected');
    assert.equal(user.id > 0, true);
  }), { numRuns: 30 });
  env.app.close();
});

test('XFER-2: "already there" counts items loaded in any view of the target, not just the target pane', async () => {
  const env = boot();
  const { g } = env;
  const sorts = ['position', 'position-asc', 'added-desc', 'added-asc'];
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 8 }),
    fc.uniqueArray(fc.constantFrom(...sorts), { minLength: 1, maxLength: 3 }),
    fc.array(fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), { minLength: 3, maxLength: 3 }),
    fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
    fc.integer({ min: 0, max: 3 }),
    fc.boolean(),
    fc.boolean(),
    async (size, storeSorts, keepMasks, dragMask, newCount, useTargetStore, pendingCopy) => {
      const arena = env.fresh();
      arena.seedChannel('t', size, { kinds: ['Text'] });
      arena.seedChannel('src', newCount, { kinds: ['Text'] });
      const page = async (slug) => Array.from((await g('arenaAPI').getChannelContentsPage(slug, 1, 100, 'position_desc')).data, g('withKey'));
      const targetItems = await page('t');
      const stores = [];
      for (const [i, sort] of storeSorts.entries()) {
        const store = g('getStoreFor')('t', sort);
        await g('loadStorePage')(store, { reset: true });
        store.items = store.items.filter((_, k) => keepMasks[i][k]);
        stores.push(store);
      }
      const loadedKeys = new Set(stores.flatMap((store) => Array.from(store.items, (item) => item.key)));
      const dragged = targetItems.filter((_, k) => dragMask[k]).concat(await page('src'));
      if (!dragged.length) return;
      // An optimistic copy (still unconfirmed) of a new item doesn't count.
      const fresh = dragged.filter((item) => !loadedKeys.has(item.key));
      if (pendingCopy && fresh.length) stores[0].items.push({ ...fresh[0], _pending: true });
      const expectedConnects = dragged.filter((item) => !loadedKeys.has(item.key)).map((item) => item.id).sort();
      const skipped = dragged.length - expectedConnects.length;
      const before = arena.log.length;
      env.toasts.length = 0;
      await g('transferItems')({
        items: dragged,
        sourceChannel: null,
        targetChannel: stores[0].info,
        targetStore: useTargetStore ? stores[stores.length - 1] : null,
        move: false,
      });
      await env.settle();
      const connected = writes(arena, before).filter((entry) => entry.path === '/connections').map((entry) => entry.body.connectable_id).sort();
      assert.deepEqual(connected, expectedConnects, 'connects exactly the items not loaded anywhere');
      if (!expectedConnects.length) {
        assert.ok(env.toasts.some((m) => m === 'Already in "t"'), env.toasts.join(' | '));
      } else {
        const done = env.toasts.find((m) => m.startsWith('Connected'));
        assert.ok(done, env.toasts.join(' | '));
        if (skipped) assert.ok(done.endsWith(`(${skipped} already there)`), done);
        else assert.ok(!/already there/.test(done), done);
      }
    },
  ), { numRuns: 120 });
  env.app.close();
});

test('XFER-3: removing a block with no known connection id deletes its real connection', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 330 }), fc.nat(360), async (size, index) => {
    const arena = env.fresh();
    const channel = arena.seedChannel('c', size, { kinds: ['Text'] });
    const onServer = index < size;
    const blockId = onServer ? arena.order('c')[index] : arena.addBlock('Text').id;
    const conn = onServer ? arena.channels.get(channel.id).list[index] : null;
    const fact = g('connectionFact')({ id: blockId, kind: 'text' }, { id: channel.id, slug: 'c' }, { id: null });
    const before = arena.log.length;
    await g('disconnectFacts')([fact]);
    const deletes = writes(arena, before).filter((entry) => entry.method === 'DELETE');
    if (onServer && index < 300) {
      assert.deepEqual(deletes.map((entry) => entry.path), [`/connections/${conn.id}`], 'one DELETE for the real connection');
      assert.ok(!arena.order('c').includes(blockId));
    } else {
      // Not within the 3 pages findConnectionId searches: nothing to delete.
      assert.deepEqual(deletes, []);
    }
    assert.equal(fact.removed, true);
    assert.equal(fact.connectionId, null);
  }), { numRuns: 120, examples: [[5, 2], [320, 299], [320, 300], [10, 20]] });
  env.app.close();
});

test('XFER-3: remove / move / reorder of a just-uploaded item (connection id null) reach the server', async () => {
  const env = boot();
  const { g } = env;
  // Remove.
  let arena = env.fresh();
  let channel = arena.seedChannel('c', 4, { kinds: ['Text'] });
  let id = arena.order('c')[1];
  await g('removeFromChannel')([{ id, kind: 'text', key: `Block:${id}`, title: 'up', connection: { id: null } }], { id: channel.id, slug: 'c', title: 'c' });
  await env.settle();
  assert.ok(!arena.order('c').includes(id), 'removed on the server');
  assert.equal(g('HISTORY.undo.length'), 1);
  // Move.
  arena = env.fresh();
  channel = arena.seedChannel('c', 4, { kinds: ['Text'] });
  const target = arena.addChannel({ slug: 't' });
  id = arena.order('c')[0];
  await g('transferItems')({
    items: [{ id, kind: 'text', key: `Block:${id}`, title: 'up', connection: { id: null } }],
    sourceChannel: { id: channel.id, slug: 'c', title: 'c' },
    targetChannel: { id: target.id, slug: 't', title: 't', kind: 'channel' },
    move: true,
  });
  await env.settle();
  assert.deepEqual(arena.order('t'), [id], 'connected to the target');
  assert.ok(!arena.order('c').includes(id), 'and removed from the source');
  // Reorder: the op looks the id up and moves the real connection.
  arena = env.fresh();
  arena.seedChannel('c', 5, { kinds: ['Text'] });
  const store = await loadedItems(env, 'c');
  const last = store.items[4];
  last.connection = { ...last.connection, id: null };
  await g('runReorderOps')(store, [{ key: last.key, movement: 'move_to_top' }]);
  assert.equal(arena.order('c')[0], last.id, 'moved on the server');
  // ...and throws (rather than silently doing nothing) when it isn't there.
  const ghost = store.items[3];
  serverDelete(arena, ghost.connection.id);
  ghost.connection = { ...ghost.connection, id: null };
  await assert.rejects(g('runReorderOps')(store, [{ key: ghost.key, movement: 'move_to_top' }]));
  env.app.close();
});

test('XFER-4: a remove that fails part way commits exactly the removed items', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 8 }).chain((n) => fc.record({
      n: fc.constant(n),
      k: fc.nat(n - 1),
      unknown: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    })),
    async ({ n, k, unknown }) => {
      const arena = env.fresh();
      const channel = arena.seedChannel('c', n, { kinds: ['Text'] });
      const list = arena.channels.get(channel.id).list.slice();
      const items = list.map((conn, i) => ({ id: conn.itemId, kind: 'text', key: `Block:${conn.itemId}`, title: `T${i}`, connection: { id: unknown[i] ? null : conn.id } }));
      env.failNth((method, url) => method === 'DELETE' && /\/connections\//.test(url), k);
      await g('removeFromChannel')(items, { id: channel.id, slug: 'c', title: 'c' });
      await env.settle();
      const undo = g('HISTORY.undo');
      if (k === 0) {
        assert.equal(undo.length, 0, 'nothing removed: no undo entry');
      } else {
        assert.equal(undo.length, 1);
        assert.equal(undo[0].label, `removed ${g('itemsNoun')(k, items)} from "c"`);
        assert.ok(env.toasts.some((m) => m.startsWith(`${k} of ${n} were removed.`)), env.toasts.join(' | '));
        await g('undoHistory')();
        await env.settle();
      }
      const ids = arena.order('c');
      items.forEach((item) => assert.equal(countOf(ids, item.id), 1, `item ${item.title} is in the channel exactly once`));
    },
  ), { numRuns: 120, examples: [[{ n: 3, k: 1, unknown: [false, true, false] }]] });
  env.app.close();
});

test('XFER-4: a move or connect that fails part way commits what happened, under the right verb', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 6 }).chain((n) => fc.record({
      n: fc.constant(n),
      move: fc.boolean(),
      w: fc.nat(2 * n - 1),
      unknown: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    })),
    async ({ n, move, w, unknown }) => {
      if (!move && w >= n) w %= n;
      const arena = env.fresh();
      const source = arena.seedChannel('src', n, { kinds: ['Text'] });
      const target = arena.addChannel({ slug: 'dst' });
      const items = arena.channels.get(source.id).list.map((conn, i) => ({ id: conn.itemId, kind: 'text', key: `Block:${conn.itemId}`, title: `T${i}`, connection: { id: unknown[i] ? null : conn.id } }));
      env.failNth((method, url) => method !== 'GET' && /\/connections(\/\d+)?$/.test(url), w);
      await g('transferItems')({
        items,
        sourceChannel: { id: source.id, slug: 'src', title: 'src', kind: 'channel' },
        targetChannel: { id: target.id, slug: 'dst', title: 'dst', kind: 'channel' },
        move,
      });
      await env.settle();
      // Writes go POST, DELETE, POST, DELETE… (move) or POST, POST… (connect).
      const connects = move ? Math.ceil(w / 2) : w;
      const disconnects = move ? Math.floor(w / 2) : 0;
      const undo = g('HISTORY.undo');
      if (!connects) {
        assert.equal(undo.length, 0, 'nothing happened: no undo entry');
      } else {
        assert.equal(undo.length, 1);
        const verb = disconnects ? 'moved' : 'connected';
        assert.equal(undo[0].label, `${verb} ${g('itemsNoun')(connects, items)} to "dst"`);
        await g('undoHistory')();
        await env.settle();
      }
      assert.deepEqual(arena.order('dst'), [], 'nothing left in the target');
      const ids = arena.order('src');
      items.forEach((item) => assert.equal(countOf(ids, item.id), 1, `${item.title} back in the source exactly once`));
    },
  ), { numRuns: 120 });
  env.app.close();
});

test('XFER-5: a channel you can\'t add to gets no writes and no optimistic items from any entry point', async () => {
  const env = boot();
  const { g, w } = env;
  const entryPoints = ['transfer', 'move', 'addText', 'paste', 'upload', 'menuAdd', 'menuUpload', 'viewAdd', 'viewUpload'];
  await fc.assert(fc.asyncProperty(fc.constantFrom(...entryPoints), fc.boolean(), async (entry, idAsString) => {
    const arena = env.fresh();
    const locked = arena.seedChannel('ro', 2, { kinds: ['Text'], can: { add_to: false, update: false, destroy: false } });
    arena.seedChannel('src', 2, { kinds: ['Text'] });
    let asked = 0;
    const originals = { askBlockValue: w.askBlockValue, pickFiles: w.pickFiles };
    w.askBlockValue = async () => { asked += 1; return 'hello'; };
    w.pickFiles = (onFiles) => { asked += 1; onFiles([new w.File(['x'], 'x.txt')]); };
    g('enterPanesMode')('ro');
    await env.settle();
    const pane = g('focusedPane()');
    const store = g('paneStore')(pane);
    const info = { ...store.info, id: idAsString ? String(locked.id) : locked.id };
    const source = await loadedItems(env, 'src');
    const itemsBefore = store.items.length;
    const before = arena.log.length;
    switch (entry) {
      case 'transfer': await g('transferItems')({ items: source.items, sourceChannel: null, targetChannel: info, targetStore: store, move: false }); break;
      case 'move': await g('transferItems')({ items: source.items, sourceChannel: source.info, targetChannel: info, move: true }); break;
      case 'addText': await g('createBlockFromValue')(pane, 'hello', undefined, 'hello'); break;
      case 'paste': {
        const event = new w.Event('paste', { bubbles: true, cancelable: true });
        event.clipboardData = { files: [], getData: () => 'pasted text' };
        w.document.body.dispatchEvent(event);
        break;
      }
      case 'upload': await g('uploadFiles')(pane, [new w.File(['x'], 'x.txt')], undefined); break;
      case 'menuAdd': await g('addBlockFlow')(pane); break;
      case 'menuUpload': g('pickFilesFlow')(pane); break;
      case 'viewAdd': await g('addToViewFlow')(info); break;
      case 'viewUpload': g('uploadToViewFlow')(info); break;
    }
    await env.settle();
    Object.assign(w, originals);
    assert.deepEqual(writes(arena, before), [], `${entry}: no writes`);
    assert.equal(asked, 0, `${entry}: no prompt or picker`);
    assert.equal(store.items.length, itemsBefore, `${entry}: no optimistic items`);
    assert.ok(env.toasts.some((m) => /can't add to/.test(m)), `${entry}: says why (${env.toasts.join(' | ')})`);
    g('exitPanesMode')();
  }), { numRuns: 60 });
  env.app.close();
});

// Expected order for a drop: `moving` taken out and put back, in their
// order, before the first confirmed non-moving item at or after the anchor.
function expectedDrop(displayKeys, confirmed, moving, anchor) {
  const fromKeys = displayKeys.filter((key) => confirmed.has(key));
  const remaining = fromKeys.filter((key) => !moving.has(key));
  const ordered = fromKeys.filter((key) => moving.has(key));
  let at = remaining.length;
  if (anchor != null) {
    const start = displayKeys.indexOf(anchor);
    const next = displayKeys.slice(start).find((key) => remaining.includes(key));
    if (next !== undefined) at = remaining.indexOf(next);
  }
  return [...remaining.slice(0, at), ...ordered, ...remaining.slice(at)];
}

const dropScenario = fc.integer({ min: 2, max: 12 }).chain((size) => fc.record({
  size: fc.constant(size),
  pendingAt: fc.array(fc.record({ at: fc.nat(size), upload: fc.boolean() }), { maxLength: 4 }),
  moving: fc.uniqueArray(fc.nat(size - 1), { minLength: 1, maxLength: size }),
  anchor: fc.option(fc.nat(size + 4)),
}));

async function setUpDrop(env, { size, pendingAt }) {
  const { g } = env;
  const arena = env.fresh();
  arena.seedChannel('c', size, { kinds: ['Text'] });
  const store = await loadedItems(env, 'c');
  // Unconfirmed items: uploads in progress and optimistic copies (_pending).
  pendingAt.forEach(({ at, upload }, i) => {
    const item = upload
      ? g('makePendingItem')(`up${i}`, 'uploading')
      : { kind: 'text', id: 90000 + i, key: `Block:${90000 + i}`, title: `copy${i}`, _pending: true, connection: { id: null } };
    store.items.splice(Math.min(at, store.items.length), 0, item);
  });
  return { arena, store };
}

test('XFER-6: a drop lands before the next confirmed item after the anchor, even when the anchor is unconfirmed', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(dropScenario, async (scenario) => {
    const { arena, store } = await setUpDrop(env, scenario);
    const displayKeys = Array.from(store.items, (item) => item.key);
    const confirmed = new Set(store.items.filter((item) => !item._pending && item.kind !== 'pending').map((item) => item.key));
    const confirmedKeys = displayKeys.filter((key) => confirmed.has(key));
    const moving = new Set(scenario.moving.map((i) => confirmedKeys[i]));
    const anchor = scenario.anchor == null ? null : displayKeys[scenario.anchor % displayKeys.length];
    const expected = expectedDrop(displayKeys, confirmed, moving, anchor);
    await g('reorderItems')(store, [...moving], anchor);
    await env.settle();
    assert.deepEqual(blockKeys(arena.order('c')), expected, `drop before ${anchor}`);
  }), {
    numRuns: 150,
    // [A, P, B, C]: move C with the (pending) P as anchor → [A, C, B].
    examples: [[{ size: 3, pendingAt: [{ at: 1, upload: true }], moving: [2], anchor: 1 }]],
  });
  env.app.close();
});

test('XFER-7: a reorder that fails part way stays undoable, and undo restores the old order', async () => {
  const env = boot();
  const { g } = env;
  await fc.assert(fc.asyncProperty(dropScenario, fc.nat(4), async (scenario, failAt) => {
    const { arena, store } = await setUpDrop(env, { ...scenario, pendingAt: [] });
    const fromKeys = Array.from(store.items, (item) => item.key);
    const moving = new Set(scenario.moving.map((i) => fromKeys[i]));
    const anchor = scenario.anchor == null ? null : fromKeys[scenario.anchor % fromKeys.length];
    const attempts = env.failNth((method, url) => method === 'POST' && /\/move$/.test(url), failAt);
    const before = arena.log.length;
    await g('reorderItems')(store, [...moving], anchor);
    await env.settle();
    if (attempts.length <= failAt) return; // fewer moves than the failure index: it just worked
    const undo = g('HISTORY.undo');
    assert.equal(undo.length, failAt > 0 ? 1 : 0, failAt > 0 ? 'moves reached the server: undoable' : 'nothing moved: aborted');
    assert.ok(arena.log.slice(before).some((entry) => entry.method === 'GET' && entry.path === '/channels/c/contents'), 'the channel reloads');
    if (failAt > 0) {
      await g('undoHistory')();
      await env.settle();
      assert.deepEqual(blockKeys(arena.order('c')), fromKeys, 'undo restores the old order');
    }
  }), { numRuns: 150 });
  env.app.close();
});

test('XFER-8: one item is named by its (shortened) title, otherwise counted', () => {
  const env = boot();
  const { g } = env;
  env.fresh();
  const itemsNoun = g('itemsNoun');
  const item = fc.record({
    title: fc.oneof(fc.constant(''), fc.constant(null), fc.string({ maxLength: 80 })),
    textPlain: fc.option(fc.string({ maxLength: 60 })),
    kind: fc.constantFrom('text', 'image', 'channel', 'link'),
  });
  fc.assert(fc.property(fc.nat(50), fc.array(item, { maxLength: 3 }), (count, items) => {
    const noun = itemsNoun(count, items);
    if (count === 1 && items.length === 1) {
      const [it] = items;
      const title = it.title || it.textPlain?.trim() || `Untitled ${it.kind}`;
      const shown = title.length > 40 ? `${title.slice(0, 39)}…` : title;
      assert.equal(noun, `"${shown}"`);
      assert.ok(noun.length <= 42);
    } else {
      assert.equal(noun, count === 1 ? '1 item' : `${count} items`);
    }
  }), { numRuns: 2000, examples: [[1, [{ title: 'Hello', textPlain: null, kind: 'text' }]]] });
  assert.equal(itemsNoun(1, [{ title: 'Hello' }]), '"Hello"');
  env.app.close();
});

test('XFER-8: history labels and toasts name a single item', async () => {
  const env = boot();
  const { g } = env;
  const arena = env.fresh();
  const channel = arena.seedChannel('c', 3, { kinds: ['Text'] });
  const store = await loadedItems(env, 'c');
  const item = store.items[0];
  item.title = 'Hello';
  await g('removeFromChannel')([item], { id: channel.id, slug: 'c', title: 'c' });
  await env.settle();
  assert.equal(g('HISTORY.undo[0].label'), 'removed "Hello" from "c"');
  assert.ok(env.toasts.includes('Removed "Hello" from "c"'), env.toasts.join(' | '));
  env.app.close();
});

// ---------------------------------------------------------------------------
// List header, pane UI
// ---------------------------------------------------------------------------

test('LAY-5: the "added" header cycles newest → oldest → channel order', () => {
  const env = boot();
  const { g } = env;
  const arena = env.fresh();
  arena.seedChannel('c', 2, { kinds: ['Text'] });
  const next = (sort) => (sort === 'added-desc' ? 'added-asc' : sort === 'added-asc' ? 'position' : 'added-desc');
  const clickAdded = (pane) => {
    const head = g('createPaneTableHeader')(pane, g('paneStore')(pane));
    const cell = head.querySelectorAll('th')[3];
    const button = cell.querySelector('button');
    assert.ok(button, 'the added header is a button');
    assert.equal(button.classList.contains('active'), pane.sort.startsWith('added'));
    button.click();
  };
  fc.assert(fc.property(fc.constantFrom('position', 'position-asc', 'added-desc', 'added-asc'), fc.nat(10), (start, clicks) => {
    const pane = g('createPaneNode')('c');
    pane.sort = start;
    g('PANES').root = pane;
    let model = start;
    for (let i = 0; i < clicks; i += 1) {
      clickAdded(pane);
      model = next(model);
      assert.equal(pane.sort, model, `click ${i + 1} from ${start}`);
    }
  }), { numRuns: 300 });
  // Three clicks from newest first come back to it.
  const pane = g('createPaneNode')('c');
  pane.sort = 'added-desc';
  g('PANES').root = pane;
  for (let i = 0; i < 3; i += 1) clickAdded(pane);
  assert.equal(pane.sort, 'added-desc');
  // Read-only lists (a user's channels) have no sortable header.
  const userPane = g('createPaneNode')('@u');
  const head = g('createPaneTableHeader')(userPane, g('paneStore')(userPane));
  assert.equal(head.querySelectorAll('button').length, 0);
  g('PANES.stores = new Map()');
  env.app.close();
});

test('PUI-1: closing the focused pane focuses the pane taking its space; the rest of the tree is kept', () => {
  const env = boot();
  const { g } = env;
  env.fresh();
  fc.assert(fc.property(treeShape, fc.nat(), fc.nat(), (shape, closeIndex, focusIndex) => {
    const { root, nextId } = buildTree(shape);
    const panes = panesOf(root);
    const closing = panes[closeIndex % panes.length];
    const focused = panes[focusIndex % panes.length];
    // The closed pane's sibling subtree, from our own copy of the tree.
    const findSibling = (node) => {
      if (node.type === 'pane') return null;
      if (node.a === closing) return node.b;
      if (node.b === closing) return node.a;
      return findSibling(node.a) || findSibling(node.b);
    };
    const heir = panesOf(findSibling(root))[0];
    g('PANES').root = root;
    g('PANES').nextId = nextId;
    g('PANES').focusedId = focused.id;
    g('closePane')(closing.id);
    const after = panesOf(g('PANES.root'));
    assert.deepEqual(after.map((p) => p.id), panes.filter((p) => p !== closing).map((p) => p.id), 'other panes kept, in order');
    const expectedFocus = focused === closing ? heir.id : focused.id;
    assert.equal(g('PANES.focusedId'), expectedFocus);
    const valid = (node) => node && (node.type === 'pane' || (node.type === 'split' && valid(node.a) && valid(node.b)));
    assert.ok(valid(g('PANES.root')), 'still a binary tree');
  }), { numRuns: 1000 });
  // The catalogue's example: split(p1, split(p2, p3)), close focused p3 → p2.
  const p = (id) => ({ type: 'pane', id, slug: null, sort: 'position', view: 'grid', size: 'medium', back: [], fwd: [] });
  g('PANES').root = { type: 'split', id: 's4', dir: 'row', ratio: 0.5, a: p('p1'), b: { type: 'split', id: 's5', dir: 'row', ratio: 0.5, a: p('p2'), b: p('p3') } };
  g('PANES').focusedId = 'p3';
  g('closePane')('p3');
  assert.equal(g('PANES.focusedId'), 'p2');
  env.app.close();
});

test('PUI-4: pane back/forward history stays within 20 and round-trips (incl. re-entering File mode)', async () => {
  const env = boot();
  const { g } = env;
  const slugs = ['a', 'b', 'c'];
  const command = fc.oneof(
    { weight: 3, arbitrary: fc.record({ type: fc.constant('open'), slug: fc.constantFrom(...slugs) }) },
    { weight: 2, arbitrary: fc.record({ type: fc.constant('history'), direction: fc.constantFrom(-1, 1) }) },
    { weight: 2, arbitrary: fc.record({ type: fc.constant('reenter'), slug: fc.constantFrom(...slugs) }) },
  );
  await fc.assert(fc.asyncProperty(fc.constantFrom(...slugs), fc.array(command, { maxLength: 60 }), async (first, commands) => {
    const arena = env.fresh();
    slugs.forEach((slug) => arena.seedChannel(slug, 1, { kinds: ['Text'] }));
    g('enterPanesMode')(first);
    const model = { back: [], slug: first, fwd: [] };
    const remember = () => {
      model.back = [...model.back, model.slug].slice(-20);
      model.fwd = [];
    };
    for (const cmd of commands) {
      const pane = g('focusedPane()');
      if (cmd.type === 'open') {
        g('openInPane')(pane, cmd.slug);
        if (cmd.slug !== model.slug) { remember(); model.slug = cmd.slug; }
      } else if (cmd.type === 'history') {
        const snapshot = plain({ back: pane.back, slug: pane.slug, fwd: pane.fwd });
        g('paneHistory')(pane, cmd.direction);
        if (cmd.direction < 0 && model.back.length) {
          model.fwd = [model.slug, ...model.fwd];
          model.slug = model.back[model.back.length - 1];
          model.back = model.back.slice(0, -1);
        } else if (cmd.direction > 0 && model.fwd.length) {
          model.back = [...model.back, model.slug];
          model.slug = model.fwd[0];
          model.fwd = model.fwd.slice(1);
        }
        // History moves never lose or reorder the visit sequence.
        const seq = (s) => [...s.back, s.slug, ...s.fwd];
        assert.deepEqual(seq(plain({ back: pane.back, slug: pane.slug, fwd: pane.fwd })), seq(snapshot));
      } else {
        g('exitPanesMode')();
        g('enterPanesMode')(cmd.slug);
        if (cmd.slug !== model.slug) { remember(); model.slug = cmd.slug; }
      }
      const now = g('focusedPane()');
      assert.ok(now.back.length <= 20, `back has ${now.back.length} entries`);
      assert.deepEqual(plain({ back: now.back, slug: now.slug, fwd: now.fwd }), model, `after ${JSON.stringify(cmd)}`);
    }
    await env.settle();
    g('exitPanesMode')();
  }), { numRuns: 60, examples: [['a', Array.from({ length: 25 }, (_, i) => ({ type: 'reenter', slug: slugs[(i + 1) % 3] }))]] });
  env.app.close();
});

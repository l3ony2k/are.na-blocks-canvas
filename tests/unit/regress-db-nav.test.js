// Regression tests for fixed bugs: IndexedDB (DB-*, OPEN-2) and routing /
// loading (NAV-*). Each test is named after its bug id in the bug
// catalogue. NAV-6 (theme toggle in flow mode) is browser-bound: see
// tests/e2e/regress-nav.spec.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp, createFakeArena } from './load-app.js';

// A virtual clock for one app window (setTimeout/clearTimeout/Date.now).
// `run(promise)` fires timers in time order whenever the app is idle.
function installClock(window, start = Date.UTC(2026, 0, 1)) {
  let now = start;
  // Ids far from jsdom's own, so a real timer cleared late (the app's
  // database open, say) can't cancel a virtual one.
  let seq = 1e9;
  const timers = new Map();
  window.Date.now = () => now;
  window.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++seq;
    timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn, args });
    return id;
  };
  window.clearTimeout = (id) => { timers.delete(id); };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const settle = async (n = 8) => { for (let i = 0; i < n; i += 1) await tick(); };
  async function run(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 100000 && !done; i += 1) {
      await settle();
      let next = null;
      for (const timer of timers.values()) {
        if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
      }
      if (!next) {
        // IndexedDB work runs on real ticks: give it a while.
        for (let j = 0; j < 200 && !done && !timers.size; j += 1) await tick();
        if (!done && !timers.size) throw new Error('virtual clock: promise pending with no timer left');
        continue;
      }
      timers.delete(next.id);
      now = Math.max(now, next.at);
      next.fn(...next.args);
    }
    return promise;
  }
  return { now: () => now, advance: (ms) => { now += ms; }, run, settle };
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const idbDone = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const readAll = (db, store) => db.run(store, 'readonly', (tx) => {
  const request = tx.objectStore(store).getAll();
  return () => plain(request.result);
});

// ---------------------------------------------------------------------------
// IndexedDB
// ---------------------------------------------------------------------------

test('DB-1: after another tab takes the database over (versionchange), the next call reopens and works', async () => {
  const app = loadApp();
  const db = app.get('arenaDB');
  const CONFIG = app.get('CONFIG');
  await db.ready;
  await db.saveChannel('a', [{ id: 1 }]);
  // Another tab deletes/upgrades the database: ours gets versionchange.
  await idbDone(app.window.indexedDB.deleteDatabase(CONFIG.dbName));
  assert.equal(db.db, null, 'closed on versionchange');
  await db.saveChannel('b', [{ id: 2 }]);
  const got = await db.getChannel('b');
  assert.equal(got.slug, 'b');
  assert.deepEqual(plain(got.data), [{ id: 2 }]);
  app.close();
});

// Hold the database open at the current version from "another tab" that
// ignores versionchange, then open a newer version: the upgrade is blocked.
async function blockedDb(app, name) {
  const CONFIG = app.get('CONFIG');
  const other = await idbDone(app.window.indexedDB.open(name, 1));
  other.onversionchange = () => {}; // an old tab that never lets go
  CONFIG.dbName = name;
  const ArenaDB = app.get('ArenaDB');
  const db = new ArenaDB();
  return { db, other };
}

test('DB-1: a blocked IndexedDB open gives up after 5 s instead of hanging', async () => {
  const app = loadApp();
  const clock = installClock(app.window);
  const { db, other } = await blockedDb(app, 'blocked-db-1');
  const started = clock.now();
  const outcome = db.ready.then(() => 'opened', (error) => error);
  const error = await clock.run(outcome);
  assert.ok(error instanceof Error || error?.message, `rejected, got ${error}`);
  assert.ok(clock.now() - started <= 5000, 'within 5 s');
  other.close();
  app.close();
});

test('OPEN-2: after a timed-out open, the database works again once it opens', async () => {
  const app = loadApp();
  const clock = installClock(app.window);
  const { db, other } = await blockedDb(app, 'blocked-db-2');
  await clock.run(db.ready.catch(() => {}));
  // The other tab goes away; the open finishes late.
  other.close();
  await clock.settle(50);
  await clock.run(db.saveChannel('x', [{ id: 1 }]));
  const got = await clock.run(db.getChannel('x'));
  assert.equal(got?.slug, 'x');
  app.close();
});

test('OPEN-2: a failed open is retried by the next call', async () => {
  const app = loadApp();
  const clock = installClock(app.window);
  const { db, other } = await blockedDb(app, 'blocked-db-3');
  await clock.run(db.ready.catch(() => {}));
  // Still blocked: the call fails, but isn't stuck on the old promise...
  const first = await clock.run(db.getChannel('x').then(() => 'ok', () => 'failed'));
  assert.equal(first, 'failed');
  other.close();
  await clock.settle(50);
  // ...and once the old tab is gone it works.
  assert.equal(await clock.run(db.getChannel('x').then(() => 'ok', () => 'failed')), 'ok');
  app.close();
});

test('DB-2: the canvas order keeps every loaded block, rendered or not, once each', () => {
  const app = loadApp();
  const STATE = app.get('STATE');
  const ensureBlockLayout = app.get('ensureBlockLayout');
  const canvasKey = app.get('canvasKey');
  const scenario = fc.record({
    blocks: fc.uniqueArray(fc.record({ id: fc.integer({ min: 1, max: 60 }), kind: fc.constantFrom('text', 'image', 'channel') }),
      { selector: (b) => `${b.kind === 'channel'}:${b.id}`, maxLength: 40 }),
    previous: fc.array(fc.oneof(fc.integer({ min: 1, max: 80 }), fc.integer({ min: 1, max: 80 }).map(String),
      fc.integer({ min: 1, max: 80 }).map((n) => `channel:${n}`)), { maxLength: 50 }),
  });
  fc.assert(fc.property(scenario, ({ blocks, previous }) => {
    STATE.cachedBlockPositions = {};
    STATE.cachedBlockOrder = previous.slice();
    ensureBlockLayout(blocks);
    const order = plain(STATE.cachedBlockOrder);
    const keys = blocks.map((b) => canvasKey(b));
    assert.equal(new Set(order).size, order.length, 'no duplicates');
    assert.deepEqual([...order].sort(), [...keys].sort(), 'exactly the loaded blocks');
    order.forEach((k) => assert.equal(typeof k, 'string'));
    // Previously saved keys keep their relative order, ahead of new ones.
    const kept = [...new Set(previous.map(String))].filter((k) => keys.includes(k));
    assert.deepEqual(order.slice(0, kept.length), kept);
  }), { numRuns: 500 });
  app.close();
});

test('DB-2: a channel loaded in flow mode (no canvas blocks in the DOM) saves its full order', async () => {
  const arena = createFakeArena();
  arena.seedChannel('c', 30);
  const app = loadApp({ arena, storage: { layoutMode: 'flow' } });
  app.window.showToast = () => {};
  // Flow draws on a <canvas>, which jsdom doesn't have; the save comes first.
  app.window.console = { ...console, error() {}, warn() {}, log() {} };
  await app.get('updateChannel')('c');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(app.document.querySelectorAll('.block').length, 0, 'nothing rendered as canvas blocks');
  const db = app.get('arenaDB');
  const saved = await (db.getLayout ? db.getLayout('c') : db.getChannel('c'));
  const ids = arena.order('c').map(String);
  assert.deepEqual([...saved.order].map(String).sort(), [...ids].sort());
  app.close();
});

test('DB-3: clearOldCache keeps exactly the fresh entries of every store once it resolves', async () => {
  const app = loadApp();
  const db = app.get('arenaDB');
  const CONFIG = app.get('CONFIG');
  await db.ready;
  const NOW = Date.UTC(2026, 5, 1);
  app.window.Date.now = () => NOW;
  const maxAgeFor = (store, maxAge) => ({
    channels: maxAge,
    history: CONFIG.historyMaxAge || maxAge,
    layouts: CONFIG.historyMaxAge || maxAge,
    flowMeasurements: CONFIG.flowMeasurementMaxAge || maxAge,
  })[store];
  const stores = [...db.db.objectStoreNames];
  stores.forEach((s) => assert.ok(maxAgeFor(s, 1), `known store ${s}`));
  const DAY = 24 * 3600 * 1000;
  const age = fc.oneof(fc.integer({ min: 0, max: 90 * DAY }), fc.constantFrom(DAY, 30 * DAY, DAY - 1, DAY + 1, 30 * DAY + 1));
  const scenario = fc.record({
    maxAge: fc.constantFrom(DAY, 2 * DAY, 7 * DAY),
    ages: fc.record(Object.fromEntries(stores.map((s) => [s, fc.array(age, { maxLength: 8 })]))),
  });
  await fc.assert(fc.asyncProperty(scenario, async ({ maxAge, ages }) => {
    await db.run(stores, 'readwrite', (tx) => {
      stores.forEach((s) => {
        const store = tx.objectStore(s);
        store.clear();
        ages[s].forEach((a, i) => {
          const timestamp = NOW - a;
          if (s === 'history') store.add({ slug: `s${i}`, timestamp });
          else if (s === 'flowMeasurements') store.put({ blockId: String(i), timestamp });
          else store.put({ slug: `s${i}`, timestamp });
        });
      });
    });
    await db.clearOldCache(maxAge);
    for (const s of stores) {
      const left = (await readAll(db, s)).map((e) => NOW - e.timestamp).sort((a, b) => a - b);
      const expected = ages[s].filter((a) => a <= maxAgeFor(s, maxAge)).sort((a, b) => a - b);
      assert.deepEqual(left, expected, `${s} (maxAge ${maxAge})`);
    }
  }), { numRuns: 60 });
  app.close();
});

test('DB-4: the personal feed is never read from or written to the cache', async () => {
  const arena = createFakeArena({ me: 'tester', token: 'tok' });
  arena.addUser('tester');
  arena.state.feed = [arena.addBlock('Text'), arena.addBlock('Text')];
  const app = loadApp({ arena, storage: { arenaAccessToken: 'tok' } });
  app.window.showToast = () => {};
  const db = app.get('arenaDB');
  const touched = [];
  for (const method of ['getChannel', 'saveChannel', 'getLayout', 'saveLayout']) {
    if (typeof db[method] === 'function') {
      const original = db[method].bind(db);
      db[method] = (slug, ...rest) => { touched.push(`${method}(${slug})`); return original(slug, ...rest); };
    }
  }
  await app.get('updateChannel')('!feed');
  await app.get('updateChannel')('!feed');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(touched.filter((t) => t.includes('!feed')), []);
  assert.equal(arena.log.filter((r) => r.path === '/me/feed').length, 2, 'asked the API both times');
  app.close();
});

// ---------------------------------------------------------------------------
// Router and loading
// ---------------------------------------------------------------------------

// A Router whose updateChannel is a deferred the test resolves by hand.
function routerHarness(app) {
  const STATE = app.get('STATE');
  const db = app.get('arenaDB');
  const pending = [];
  const calls = { update: [], info: [], toasts: [], history: [] };
  let running = 0;
  let maxRunning = 0;
  app.window.updateChannel = (slug) => {
    calls.update.push(slug);
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    return new Promise((resolve, reject) => pending.push({
      slug,
      resolve: () => { running -= 1; resolve(); },
      reject: (e) => { running -= 1; reject(e); },
    }));
  };
  app.window.fetchChannelInfo = async (slug) => { calls.info.push(slug); return { id: 1, slug, title: slug }; };
  app.window.showToast = (options) => calls.toasts.push(options.message);
  app.window.loadRecentChannels = async () => {};
  app.window.updateChannelInputDisplay = () => {};
  app.window.console = { ...console, error() {}, warn() {}, log() {} };
  db.addToHistory = async (slug) => { calls.history.push(slug); };
  STATE.currentChannelInfo = null;
  const Router = app.get('Router');
  const router = new Router();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  async function settle() {
    for (let i = 0; i < 1000; i += 1) {
      for (let j = 0; j < 5; j += 1) await tick();
      if (!pending.length && !router.isNavigating) return;
      if (pending.length) pending.shift().resolve();
    }
    throw new Error('router never settled');
  }
  return { router, pending, calls, settle, maxRunning: () => maxRunning, STATE };
}

test('NAV-1: navigating during a load is not dropped: the last request wins, one load at a time', async () => {
  const app = loadApp();
  const slug = fc.constantFrom('a', 'b', 'c', '@u', '!feed');
  const command = fc.oneof(
    fc.record({ nav: slug, force: fc.boolean() }),
    fc.constant({ finish: true }),
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 25 }), async (commands) => {
    const h = routerHarness(app);
    let last = null;
    for (const cmd of commands) {
      if (cmd.finish) {
        if (h.pending.length) h.pending.shift().resolve();
      } else {
        last = cmd.nav;
        h.router.navigate(cmd.nav, true, cmd.force);
      }
      await new Promise((r) => setImmediate(r));
    }
    await h.settle();
    assert.ok(h.maxRunning() <= 1, 'one updateChannel at a time');
    if (last !== null) assert.equal(h.router.currentSlug, last, 'ends on the last requested slug');
    assert.equal(h.router.isNavigating, false);
  }), { numRuns: 300 });
  app.close();
});

test('NAV-1: navigate("a") pending, then navigate("b"): the app ends on b', async () => {
  const app = loadApp();
  const h = routerHarness(app);
  h.router.navigate('a');
  h.router.navigate('b');
  await h.settle();
  assert.equal(h.router.currentSlug, 'b');
  assert.deepEqual(plain(h.calls.update), ['a', 'b']);
  app.close();
});

test('NAV-2: a failing history write never fails the navigation', async () => {
  const app = loadApp();
  await fc.assert(fc.asyncProperty(fc.constantFrom('chan', '@user', '!feed'), fc.boolean(), async (slug, historyFails) => {
    const h = routerHarness(app);
    app.get('arenaDB').addToHistory = async () => { if (historyFails) throw new Error('QuotaExceededError'); };
    app.window.updateChannel = async () => { h.STATE.currentChannelInfo = slug.startsWith('@') ? { title: slug } : null; };
    await h.router.navigate(slug);
    assert.equal(h.router.isNavigating, false);
    assert.equal(h.router.currentSlug, slug);
    assert.deepEqual(h.calls.toasts.filter((m) => /Couldn't open/.test(m)), []);
  }), { numRuns: 30 });
  app.close();
});

test('NAV-2: the loading overlay is hidden however the load ends', async () => {
  const app = loadApp();
  const withLoadingUI = app.get('withLoadingUI');
  const container = app.document.getElementById('loading-container');
  const log = app.document.getElementById('log-output');
  await fc.assert(fc.asyncProperty(fc.constantFrom('resolve', 'throw', 'reject-later', 'cache-hit'), async (outcome) => {
    let seenDuring;
    const task = async () => {
      seenDuring = container.style.display;
      if (outcome === 'throw') throw new Error('boom');
      if (outcome === 'reject-later') { await new Promise((r) => setTimeout(r, 1)); throw new Error('late'); }
      return outcome === 'cache-hit';
    };
    await withLoadingUI(task).catch(() => {});
    assert.equal(seenDuring, 'block', 'shown while loading');
    assert.equal(container.style.display, 'none');
    assert.equal(log.style.display, 'none');
  }), { numRuns: 20 });
  // Through updateChannel: a load, a cache hit, a 404.
  const arena = createFakeArena();
  arena.seedChannel('c', 3);
  const real = loadApp({ arena });
  real.window.showToast = () => {};
  real.window.console = { ...console, error() {}, warn() {}, log() {} };
  for (const slug of ['c', 'c', 'missing']) {
    await real.get('updateChannel')(slug);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(real.document.getElementById('loading-container').style.display, 'none', slug);
    assert.equal(real.document.getElementById('log-output').style.display, 'none', slug);
  }
  real.close();
  app.close();
});

test('NAV-3: channel info is fetched once per navigation, or not at all when the load already has it', async () => {
  const app = loadApp();
  const info = fc.constantFrom('none', 'matching', 'other-slug', 'no-id');
  await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z]{1,6}$/), info, async (slug, known) => {
    const h = routerHarness(app);
    app.window.updateChannel = async () => {
      h.STATE.currentChannelInfo = {
        none: null,
        matching: { id: 7, slug, title: 'T' },
        'other-slug': { id: 7, slug: `${slug}-x`, title: 'T' },
        'no-id': { slug, title: 'T' },
      }[known];
    };
    await h.router.navigate(slug);
    assert.equal(h.calls.info.length, known === 'matching' ? 0 : 1, known);
  }), { numRuns: 40 });
  // With the real canvas load: one GET /channels/:slug per navigation.
  const arena = createFakeArena();
  arena.seedChannel('c', 3);
  const real = loadApp({ arena });
  real.window.showToast = () => {};
  real.window.loadRecentChannels = async () => {};
  await real.get('router').navigate('c');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(arena.log.filter((r) => r.method === 'GET' && r.path === '/channels/c').length, 1);
  real.close();
  app.close();
});

test('NAV-4: a canvas load that fails says so in a toast naming the channel', async () => {
  const arena = createFakeArena();
  arena.seedChannel('empty', 0);
  const app = loadApp({ arena });
  const clock = installClock(app.window);
  app.window.console = { ...console, error() {}, warn() {}, log() {} };
  const toasts = [];
  app.window.showToast = (options) => toasts.push(options.message);
  for (const [slug, setup] of [
    ['missing', () => { app.window.fetch = arena.fetch; }],
    ['empty', () => { app.window.fetch = arena.fetch; }],
    ['offline', () => { app.window.fetch = () => Promise.reject(new TypeError('Failed to fetch')); }],
    ['broken', () => { app.window.fetch = async () => new Response('{"error":"boom"}', { status: 500 }); }],
  ]) {
    setup();
    toasts.length = 0;
    await clock.run(app.get('updateChannel')(slug));
    assert.ok(toasts.some((m) => m.includes(`"${slug}"`)), `${slug}: ${toasts}`);
  }
  app.close();
});

test('NAV-5: flow picked while a channel loads gets entered once the load applies the mode', () => {
  const app = loadApp();
  const STATE = app.get('STATE');
  let flowEntered = 0;
  app.window.enterFlowMode = () => { flowEntered += 1; STATE.flow = { theme: null }; };
  app.window.enterPanesMode = () => { STATE.layoutMode = 'file'; };
  app.window.setLayoutButtonText = () => {};
  app.window.isCanvasTidy = () => false;
  app.window.tileBlocks = () => {};
  const applySavedLayoutMode = app.get('applySavedLayoutMode');
  const getSavedLayoutMode = app.get('getSavedLayoutMode');
  fc.assert(fc.property(
    fc.constantFrom('canvas', 'flow', 'file', 'og', 'tile', 'junk', null),
    fc.constantFrom('canvas', 'flow', 'file'),
    fc.boolean(),
    (saved, current, hasFlow) => {
      if (saved === null) app.window.localStorage.removeItem('layoutMode');
      else app.window.localStorage.setItem('layoutMode', saved);
      STATE.layoutMode = current;
      STATE.flow = hasFlow ? { theme: null } : null;
      flowEntered = 0;
      applySavedLayoutMode();
      if (getSavedLayoutMode() === 'flow') {
        assert.ok(STATE.flow, 'flow state exists');
        assert.equal(STATE.layoutMode, 'flow');
        assert.equal(flowEntered, current === 'flow' && hasFlow ? 0 : 1);
      }
    }), { numRuns: 200 });
  app.close();
});

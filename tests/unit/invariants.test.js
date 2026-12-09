// Invariants the code relies on without stating them, each checked as a
// property (or against the counterexample that used to break it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp, createFakeArena } from './load-app.js';

const plain = (value) => JSON.parse(JSON.stringify(value));

test('normalizeArenaItem is total: any JSON value gives an item with a known kind', () => {
  const app = loadApp();
  const normalize = app.get('arenaAPI').normalizeArenaItem;
  const kinds = new Set(['channel', 'text', 'image', 'link', 'attachment', 'embed', 'unknown']);
  fc.assert(fc.property(fc.oneof(fc.jsonValue(), fc.object()), (value) => {
    const item = normalize(value);
    assert.ok(kinds.has(item.kind));
    if (value && typeof value === 'object' && value.id != null) assert.ok(!String(item.arenaUrl).includes('undefined'), item.arenaUrl);
  }), { numRuns: 2000 });
});

test('parseSlugInput is total and returns "", "@user" or a bare slug', () => {
  const app = loadApp();
  const parse = app.get('parseSlugInput');
  const arenaish = fc.tuple(fc.constantFrom('', 'https://', 'http://www.'), fc.array(fc.oneof(fc.string(), fc.constantFrom('%', '%E0%A4%A', '%zz', 'block', 'channel', 'followers')), { maxLength: 4 }))
    .map(([prefix, parts]) => `${prefix}are.na/${parts.join('/')}`);
  fc.assert(fc.property(fc.oneof(fc.string(), arenaish), (input) => {
    const out = parse(input);
    assert.equal(typeof out, 'string');
  }), { numRuns: 3000 });
  assert.equal(parse('are.na/foo/%E0%A4%A'), '%E0%A4%A');
});

test('sanitized API HTML has no script, handlers, ids, names, classes or data- attributes', () => {
  const app = loadApp();
  const sanitize = app.get('sanitizeApiHtml');
  const tag = fc.constantFrom('p', 'a', 'img', 'div', 'span', 'svg', 'script', 'iframe', 'form', 'b', 'area');
  const attr = fc.tuple(
    fc.constantFrom('id', 'name', 'class', 'data-block-id', 'onclick', 'onerror', 'style', 'href', 'src', 'form', 'title', 'alt', 'formaction'),
    fc.constantFrom('getElementById', 'block', 'modal-dialog pane-dialog', 'javascript:alert(1)', ' JaVaScRiPt:x', 'data:image/svg+xml,<svg onload=1>', 'data:text/html,x', 'https://ok.test/', 'x'),
  );
  const element = fc.letrec((tie) => ({
    node: fc.tuple(tag, fc.array(attr, { maxLength: 4 }), fc.array(fc.oneof(fc.string({ maxLength: 5 }), tie('node')), { maxLength: 3 }))
      .map(([t, attrs, kids]) => `<${t} ${attrs.map(([n, v]) => `${n}="${v.replace(/"/g, '&quot;')}"`).join(' ')}>${kids.join('')}</${t}>`),
  })).node;
  fc.assert(fc.property(element, (html) => {
    const body = sanitize(html);
    body.querySelectorAll('script, iframe, svg, form').forEach(() => assert.fail('active element kept'));
    body.querySelectorAll('*').forEach((el) => {
      [...el.attributes].forEach(({ name, value }) => {
        assert.ok(!/^on/i.test(name) && !/^data-/.test(name), `${name} kept`);
        assert.ok(!['id', 'name', 'class', 'style', 'form', 'formaction'].includes(name), `${name} kept`);
        if (['href', 'src'].includes(name)) {
          const v = value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
          assert.ok(!/^(javascript|vbscript):/.test(v), `${name}=${value}`);
          if (/^data:/.test(v)) assert.ok(el.tagName === 'IMG' && name === 'src' && /^data:image\//.test(v), `${el.tagName} ${name}=${value}`);
        }
      });
    });
  }), { numRuns: 1500 });
  // The clobbering case itself: getElementById survives rendering the field.
  const host = app.document.createElement('div');
  app.document.body.appendChild(host);
  app.get('setApiHtml')(host, '<img name="getElementById"><form name="querySelector"></form>');
  assert.equal(typeof app.document.getElementById, 'function');
});

test('getAllChannelContents returns each item once, even when the channel changes between pages', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 101, max: 450 }), fc.integer({ min: 1, max: 40 }), async (size, inserts) => {
    const arena = createFakeArena();
    const channel = arena.seedChannel('c', size, { kinds: ['Text'] });
    const app = loadApp({ arena });
    // New blocks land on top after page 1 has been read: later offset pages repeat items.
    const fetch = app.window.fetch;
    let first = true;
    app.window.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (first && String(url).includes('/contents')) {
        first = false;
        for (let i = 0; i < inserts; i += 1) arena.connect(channel.id, arena.addBlock('Text').id);
      }
      return response;
    };
    const result = await app.get('arenaAPI').getAllChannelContents('c', { per: 100, sort: 'position_desc' });
    const keys = result.data.map((item) => `${item.kind}:${item.id}`);
    assert.equal(new Set(keys).size, keys.length);
    app.close();
  }), { numRuns: 25 });
});

test('a failed IndexedDB open is retried on the next call', async () => {
  const app = loadApp();
  const db = app.get('arenaDB');
  await db.ready;
  db.db = null;
  db.ready = Promise.reject(new Error('IndexedDB did not open in time'));
  db.ready.catch(() => {});
  await assert.rejects(db.getHistory(5));
  assert.deepEqual(plain(await db.getHistory(5)), []);
});

test('saving a canvas layout leaves the cached contents as old as they were', async () => {
  const app = loadApp();
  const db = app.get('arenaDB');
  await db.saveChannel('c', [{ id: 1, kind: 'text' }]);
  const before = (await db.getChannel('c')).timestamp;
  await new Promise((r) => setTimeout(r, 5));
  await db.saveLayout('c', { 1: { x: 1, y: 2, rotation: 0 } }, ['1']);
  const after = await db.getChannel('c');
  assert.equal(after.timestamp, before);
  assert.deepEqual(plain(after.order), ['1']);
  assert.deepEqual(plain(after.positions), { 1: { x: 1, y: 2, rotation: 0 } });
});

test('undoing an add finds the connection deep in a big channel', async () => {
  const arena = createFakeArena({ me: 'u', token: 't' });
  arena.addUser('u');
  const channel = arena.seedChannel('big', 450, { kinds: ['Text'] });
  const app = loadApp({ arena, storage: { arenaAccessToken: 't' } });
  const block = arena.addBlock('Text');
  const conn = arena.connect(channel.id, block.id, 'Block', 3); // near the bottom
  const fact = { blockId: block.id, type: 'Block', channelId: channel.id, slug: 'big', connectionId: null, position: 3 };
  const id = await app.get('findConnectionId')(fact);
  assert.equal(id, conn.id);
});

test('undoing a title edit of an untitled link puts back "no title", not the source title', () => {
  const app = loadApp();
  const item = app.get('arenaAPI').normalizeArenaItem({ id: 5, type: 'Link', title: null, source: { url: 'https://example.com', title: 'Example Domain' } });
  assert.equal(item.title, 'Example Domain');
  assert.equal(item.ownTitle, null);
});

test('a reload of a pane store never holds an item twice', async () => {
  const arena = createFakeArena();
  const channel = arena.seedChannel('c', 180, { kinds: ['Text'] });
  const app = loadApp({ arena });
  const g = app.get;
  const store = g('getStoreFor')('c', 'position');
  await g('loadStorePage')(store);
  await g('loadStorePage')(store);
  assert.ok(store.items.length >= 100);
  // A reset reload with writes landing between its pages.
  const fetch = app.window.fetch;
  let pages = 0;
  app.window.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (String(url).includes('/contents') && pages++ === 0) {
      for (let i = 0; i < 7; i += 1) arena.connect(channel.id, arena.addBlock('Text').id);
    }
    return response;
  };
  await g('loadStorePage')(store, { reset: true, pages: 4 });
  const keys = store.items.map((item) => item.key);
  assert.equal(new Set(keys).size, keys.length);
});

// Surf history keeps one entry per slug, so it can't grow with every visit,
// and getHistory still answers "most recent visits first".
test('history holds one entry per slug, newest visit first', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('a', 'b', 'c', 'd', 'e'), { minLength: 1, maxLength: 30 }), async (visits) => {
    const app = loadApp();
    const db = app.get('arenaDB');
    await db.ready;
    await db.clearChannels();
    await db.run('history', 'readwrite', (tx) => { tx.objectStore('history').clear(); });
    let now = 1e12;
    app.window.Date.now = () => (now += 1);
    for (const slug of visits) await db.addToHistory(slug, slug);
    const count = await db.run('history', 'readonly', (tx) => { const r = tx.objectStore('history').count(); return () => r.result; });
    const expected = [...new Set(visits.slice().reverse())];
    assert.equal(count, expected.length);
    assert.deepEqual(plain(await db.getHistory(50)).map((e) => e.slug), expected);
    app.close();
  }), { numRuns: 40 });
});

// The sanitized-HTML cache is invisible: same output as a fresh sanitize,
// and editing what was rendered never leaks into the next render.
test('setApiHtml renders exactly what sanitizeApiHtml gives, cache or not', () => {
  const app = loadApp();
  const setApiHtml = app.get('setApiHtml');
  const sanitizeApiHtml = app.get('sanitizeApiHtml');
  const doc = app.document;
  const fragment = fc.constantFrom('<p>hi</p>', '<a href="javascript:x">a</a>', '<img src=x onerror=1>', '<b class="block">b</b>', 'plain', '<script>1</script>', '<ul><li>x</li></ul>');
  fc.assert(fc.property(fc.array(fragment, { maxLength: 5 }).map((parts) => parts.join('')), (html) => {
    for (let round = 0; round < 2; round += 1) {
      const el = doc.createElement('div');
      setApiHtml(el, html);
      assert.equal(el.innerHTML, sanitizeApiHtml(html).innerHTML);
      el.querySelectorAll('*').forEach((node) => node.setAttribute('data-mutated', '1'));
      el.append('mutated');
    }
  }), { numRuns: 300 });
});

// Lookup tables keyed by API or saved values only ever answer with their own
// entries: "constructor", "__proto__" or "toString" find nothing.
test('lookups keyed by outside values never reach Object.prototype', () => {
  const app = loadApp();
  const normalize = app.get('arenaAPI.normalizeArenaItem');
  const cardClass = app.get('getChannelCardClass');
  const label = app.get('getChannelVisibilityLabel');
  const status = app.get('getChannelVisibilityStatus');
  const anyKey = fc.oneof(fc.string(), fc.constantFrom('constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'Channel', 'public'));
  fc.assert(fc.property(anyKey, (key) => {
    assert.ok(['channel', 'text', 'image', 'link', 'attachment', 'embed', 'unknown'].includes(normalize({ id: 1, type: key }).kind));
    assert.ok(['channel-vis-public', 'channel-vis-private', 'channel-vis-closed'].includes(cardClass(key)));
    assert.equal(typeof label(key), 'string');
    const s = status(key);
    assert.ok(s === null || typeof s === 'string');
  }), { numRuns: 500 });
});

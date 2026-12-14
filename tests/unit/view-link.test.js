// Shareable view links (js/view-state.js): the pane layout syntax, the view
// hash, the pane limit and the embed's read-only guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp } from './load-app.js';

const app = loadApp();
const g = app.get;
const plain = (value) => JSON.parse(JSON.stringify(value));
const encode = (tree) => g('encodePaneLayout')(tree);
const decode = (text) => plain(g('decodePaneLayout')(text));
const MAX = g('MAX_SHARED_PANES');

const slugArb = fc.oneof(
  fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,20}$/),
  fc.stringMatching(/^@[a-z0-9][a-z0-9-]{0,10}$/),
  fc.constant('!feed'),
  fc.constant(null),
);
const paneArb = fc.record({
  type: fc.constant('pane'),
  slug: slugArb,
  view: fc.constantFrom('grid', 'list'),
  size: fc.constantFrom('small', 'medium', 'large'),
  sort: fc.constantFrom('position', 'position-asc', 'added-desc', 'added-asc'),
});
const treeArb = fc.letrec((tie) => ({
  node: fc.oneof({ depthSize: 'small', withCrossShrink: true }, tie('pane'), tie('split')),
  pane: paneArb,
  split: fc.record({
    type: fc.constant('split'),
    dir: fc.constantFrom('row', 'column'),
    ratio: fc.integer({ min: 10, max: 90 }).map((n) => n / 100),
    a: tie('node'),
    b: tie('node'),
  }),
})).node;

// fast-check builds null-prototype records; compare as plain JSON.
const treeArbPlain = treeArb.map(plain);
const leaves = (node) => (node.type === 'pane' ? [node] : [...leaves(node.a), ...leaves(node.b)]);

test('a pane layout of up to the limit survives encode → decode unchanged', () => {
  fc.assert(fc.property(treeArbPlain.filter((tree) => leaves(tree).length <= MAX), (tree) => {
    const decoded = decode(encode(tree));
    assert.deepEqual(decoded.root, tree);
    assert.equal(decoded.count, leaves(tree).length);
    assert.equal(decoded.dropped, 0);
  }), { numRuns: 500 });
});

test('a larger layout keeps exactly its first panes, in reading order, as a valid tree', () => {
  fc.assert(fc.property(treeArbPlain, (tree) => {
    const all = leaves(tree);
    const decoded = decode(encode(tree));
    const kept = leaves(decoded.root);
    assert.equal(kept.length, Math.min(all.length, MAX));
    assert.deepEqual(kept, all.slice(0, MAX));
    assert.equal(decoded.dropped, Math.max(0, all.length - MAX));
    const check = (node) => {
      if (node.type === 'pane') return;
      assert.ok(node.a && node.b, 'a split keeps two sides');
      check(node.a);
      check(node.b);
    };
    check(decoded.root);
  }), { numRuns: 500 });
});

test('any text decodes to null or a layout within the limit, never throws', () => {
  const alphabet = fc.constantFrom(...'hv0159(),~_-@!ab.listmallrge'.split(''));
  fc.assert(fc.property(fc.oneof(fc.string(), fc.array(alphabet, { maxLength: 60 }).map((a) => a.join(''))), (text) => {
    const decoded = decode(text);
    if (decoded === null) return;
    assert.ok(leaves(decoded.root).length <= MAX);
    assert.ok(leaves(decoded.root).every((pane) => pane.slug === null || /^[!@]?[\w.-]+$/.test(pane.slug)));
  }), { numRuns: 2000 });
  // Deep nesting and very long text are refused rather than walked.
  assert.equal(decode(`${'h50('.repeat(40)}a${',b)'.repeat(40)}`), null);
  assert.equal(decode('a'.repeat(5000)), null);
});

test('a view survives format → parse, and unknown values are ignored', () => {
  const viewArb = fc.record({
    slug: fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,20}$/),
    mode: fc.constantFrom('canvas', 'flow'),
    tidy: fc.boolean(),
    at: fc.option(fc.record({
      x: fc.integer({ min: -1e6, max: 1e6 }),
      y: fc.integer({ min: -1e6, max: 1e6 }),
      zoom: fc.integer({ min: 10, max: 400 }).map((n) => n / 100),
    }), { nil: undefined }),
    block: fc.option(fc.oneof(fc.nat().map(String), fc.nat().map((n) => `channel:${n}`)), { nil: undefined }),
    embed: fc.boolean(),
  });
  fc.assert(fc.property(viewArb.map(plain), (view) => {
    const parsed = plain(g('parseViewHash')(g('formatViewHash')(view)));
    const expected = { slug: view.slug, embed: view.embed, mode: view.mode };
    if (view.tidy) expected.tidy = true;
    if (view.at) expected.at = view.at;
    if (view.block) expected.block = view.block;
    assert.deepEqual(parsed, expected);
  }), { numRuns: 500 });

  assert.deepEqual(plain(g('parseViewHash')('#chan?mode=grid&at=1,2&block=<x>&panes=((')), { slug: 'chan', embed: false });
  assert.deepEqual(plain(g('parseViewHash')('#chan')), { slug: 'chan', embed: false });
});

test('a link with panes focuses the named pane, or the first when the index is out of range', () => {
  const parse = (hash) => plain(g('parseViewHash')(hash));
  assert.equal(parse('#a?mode=file&panes=h50(a,b)&focus=1').focus, 1);
  assert.equal(parse('#a?mode=file&panes=h50(a,b)&focus=7').focus, 0);
  assert.equal(parse('#a?mode=file&panes=h50(a,b)&focus=-1').focus, 0);
});

test('opening a linked view sets this tab only: localStorage is untouched', () => {
  const before = JSON.stringify({ ...app.window.localStorage });
  g('applyLinkedView')(g('parseViewHash')('#chan?mode=file&panes=h50(chan,v30(b~list,c))&focus=2'));
  assert.equal(JSON.stringify({ ...app.window.localStorage }), before);
  assert.equal(g('prefGet')('layoutMode'), 'file');
  const layout = JSON.parse(g('prefGet')('panesLayout'));
  assert.deepEqual(leaves(layout.root).map((pane) => pane.slug), ['chan', 'b', 'c']);
  assert.equal(layout.focusedId, leaves(layout.root)[2].id);
  assert.deepEqual(plain(g('STATE.linkedPanes')), { count: 3, dropped: 0 });
  // A change made by hand is the visitor's: it replaces the link's value.
  g('prefSet')('layoutMode', 'canvas');
  assert.equal(app.window.localStorage.getItem('layoutMode'), 'canvas');
  assert.equal(g('prefGet')('layoutMode'), 'canvas');
});

test('an embed ignores a stored login and saves nothing', () => {
  const embed = loadApp({ hash: '#chan?embed', storage: { arenaAccessToken: 'secret', layoutMode: 'canvas' } });
  const eg = embed.get;
  assert.equal(eg('IS_EMBED'), true);
  assert.equal(eg('CONFIG.accessToken'), '');
  assert.ok(embed.document.documentElement.classList.contains('embed'));
  eg('prefSet')('layoutMode', 'flow');
  assert.equal(eg('prefGet')('layoutMode'), 'flow');
  assert.equal(embed.window.localStorage.getItem('layoutMode'), 'canvas');
  assert.equal(eg('requireWriteAccess()'), false);
  embed.close();
});

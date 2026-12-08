// The canvas model (main.js): STATE.cachedBlockOrder lists every loaded item
// once, and the blocks on screen are exactly its first currentlyDisplayedBlocks
// entries, in DOM order. Random interleavings of streaming, clicks (raise),
// drags, removals, and channels whose ids equal block ids must keep that,
// and streaming must always end with every block shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp } from './load-app.js';

const app = loadApp();
const g = app.get;
const STATE = g('STATE');
const CONFIG = g('CONFIG');

function item(id, kind) {
  return g('arenaAPI').normalizeArenaItem({ id, type: kind === 'channel' ? 'Channel' : 'Text', slug: kind === 'channel' ? `ch-${id}` : null, title: `${kind} ${id}` });
}

const keysOnScreen = () => [...app.document.querySelectorAll('.block')].map((el) => el.dataset.blockId);

function checkInvariant(label) {
  const order = [...STATE.cachedBlockOrder];
  const keys = STATE.allFetchedBlocks.map((b) => g('canvasKey')(b));
  assert.equal(new Set(order).size, order.length, `${label}: order has no duplicates`);
  assert.deepEqual([...order].sort(), [...keys].sort(), `${label}: order is a permutation of the loaded items`);
  assert.deepEqual(keysOnScreen(), order.slice(0, STATE.currentlyDisplayedBlocks), `${label}: screen = order prefix`);
}

const op = fc.oneof(
  fc.constant({ type: 'step' }),
  fc.record({ type: fc.constant('raise'), pick: fc.nat() }),
  fc.record({ type: fc.constant('drag'), pick: fc.nat() }),
  fc.record({ type: fc.constant('remove'), pick: fc.nat() }),
);

test('canvas order stays a permutation with the shown blocks as its prefix', () => {
  fc.assert(fc.property(
    fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { minLength: 1, maxLength: 60 }),
    fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { maxLength: 10 }),
    fc.array(op, { maxLength: 40 }),
    fc.integer({ min: 1, max: 7 }),
    (blockIds, channelIds, ops, batch) => {
      g('clearRenderedBlocks')();
      CONFIG.blocksPerLoad = batch;
      CONFIG.userOverrideBlockLimit = false;
      STATE.layoutMode = 'canvas';
      STATE.channelSlugs = ['model'];
      STATE.currentlyDisplayedBlocks = 0;
      STATE.cachedBlockPositions = {};
      STATE.cachedBlockOrder = [];
      // Channels share ids with blocks on purpose (separate id ranges on Are.na).
      g('useBlocks')([...blockIds.map((id) => item(id, 'block')), ...channelIds.map((id) => item(id, 'channel'))]);
      checkInvariant('start');

      for (const o of ops) {
        const shown = [...app.document.querySelectorAll('.block')];
        if (o.type === 'step') {
          g('loadMoreBlocks')();
        } else if (shown.length && o.type === 'raise') {
          g('commitRaiseBlock')(shown[o.pick % shown.length]);
        } else if (shown.length && o.type === 'drag') {
          const el = shown[o.pick % shown.length];
          const DOM_DRAG = g('DOM_DRAG');
          Object.assign(DOM_DRAG, { element: el, isDragging: true, rotation: 0 });
          el.parentElement.appendChild(el);
          g('endDomDrag')();
        } else if (o.type === 'remove' && STATE.allFetchedBlocks.length) {
          const victim = STATE.allFetchedBlocks[o.pick % STATE.allFetchedBlocks.length];
          g('dropBlockFromView')(victim);
        }
        checkInvariant(o.type);
      }
      // Streaming to the end shows everything.
      for (let i = 0; i < 200 && STATE.currentlyDisplayedBlocks < STATE.allFetchedBlocks.length; i += 1) g('loadMoreBlocks')();
      assert.equal(STATE.currentlyDisplayedBlocks, STATE.allFetchedBlocks.length, 'every block ends up shown');
      checkInvariant('end');
    },
  ), { numRuns: 300 });
});

test('a block and a channel with the same id are two items on the canvas', () => {
  g('clearRenderedBlocks')();
  STATE.layoutMode = 'canvas';
  STATE.currentlyDisplayedBlocks = 0;
  STATE.cachedBlockPositions = {};
  STATE.cachedBlockOrder = [];
  CONFIG.blocksPerLoad = 20;
  g('useBlocks')([item(7, 'block'), item(7, 'channel')]);
  g('loadMoreBlocks')();
  assert.deepEqual(keysOnScreen().sort(), ['7', 'channel:7']);
});

test('random spots stay inside the window, even one smaller than a block', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 3000 }), fc.integer({ min: 0, max: 3000 }), (w, h) => {
    app.window.innerWidth = w;
    app.window.innerHeight = h;
    STATE.cachedBlockPositions = {};
    STATE.cachedBlockOrder = [];
    g('ensureBlockLayout')([item(1, 'block'), item(2, 'block')]);
    Object.values(STATE.cachedBlockPositions).forEach(({ x, y }) => {
      assert.ok(x >= 0 && x <= Math.max(0, w - 200), `x ${x} in [0, ${w - 200}]`);
      assert.ok(y >= 0 && y <= Math.max(0, h - 300), `y ${y} in [0, ${h - 300}]`);
    });
  }));
});

// planReorder (panes.js) turns a drag into Are.na "move" calls. Property:
// replaying its ops against a server that numbers connections 1..N with N on
// top always yields exactly the order the user dropped, whether the pane has
// loaded the whole channel or only its top part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp, createFakeArena } from './load-app.js';

const app = loadApp();
const planReorder = app.get('planReorder');

// A drop: take `moved` (in their current relative order) out of `from` and
// insert them as a run before `anchor` (or at the end of the loaded part).
function dropOrder(from, moved, anchorIndex) {
  const movedSet = new Set(moved);
  const rest = from.filter((key) => !movedSet.has(key));
  const ordered = from.filter((key) => movedSet.has(key));
  const at = Math.min(anchorIndex, rest.length);
  return [...rest.slice(0, at), ...ordered, ...rest.slice(at)];
}

const scenario = fc
  .integer({ min: 1, max: 40 })
  .chain((total) => fc.record({
    total: fc.constant(total),
    loaded: fc.integer({ min: 1, max: total }),
    picks: fc.uniqueArray(fc.nat(total - 1), { minLength: 1, maxLength: total }),
    anchor: fc.nat(total),
  }));

test('planReorder ops reproduce the dropped order (loaded prefix and beyond)', () => {
  fc.assert(fc.property(scenario, ({ total, loaded, picks, anchor }) => {
    const arena = createFakeArena({ me: 'u', token: 't' });
    arena.addUser('u');
    const channel = arena.addChannel({ slug: 'c' });
    for (let i = 0; i < total; i += 1) arena.connect(channel.id, arena.addBlock('Text').id);
    const full = arena.order('c');
    const fromKeys = full.slice(0, loaded);
    const moved = picks.filter((i) => i < loaded).map((i) => fromKeys[i]);
    fc.pre(moved.length > 0);
    const toKeys = dropOrder(fromKeys, moved, anchor);
    const ops = planReorder(fromKeys, toKeys, new Set(moved), total);

    const connOf = new Map(arena.channels.get(channel.id).list.map((c) => [c.itemId, c.id]));
    for (const op of ops) {
      const res = arena.handle('POST', `https://api.are.na/v3/connections/${connOf.get(op.key)}/move`,
        JSON.stringify({ movement: op.movement, position: op.position }), { authorization: 'Bearer t' });
      assert.equal(res.status, 200);
    }
    const after = arena.order('c');
    assert.deepEqual(after.slice(0, loaded), toKeys, 'loaded part matches the drop');
    assert.deepEqual(after.slice(loaded), full.slice(loaded), 'unloaded part untouched');
    // Never more calls than items moved.
    assert.ok(ops.length <= moved.length);
  }), { numRuns: 2000 });
});

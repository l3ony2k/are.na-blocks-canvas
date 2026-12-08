// Undo / redo (history.js) checked against a reference model: a plain linear
// undo stack (capped at 20) and redo stack. Random command sequences, with
// actions that commit or abort and steps that sometimes fail, must leave the
// "server" (a set of applied actions) and both stacks exactly as the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { loadApp } from './load-app.js';

const app = loadApp();
const g = app.get;
const HISTORY = g('HISTORY');
const LIMIT = g('HISTORY_LIMIT');

function reset() {
  HISTORY.undo = [];
  HISTORY.redo = [];
  HISTORY.queue = Promise.resolve();
}

const command = fc.oneof(
  fc.record({ type: fc.constant('do'), abort: fc.boolean() }),
  fc.record({ type: fc.constant('undo'), fail: fc.boolean() }),
  fc.record({ type: fc.constant('redo'), fail: fc.boolean() }),
);

test('history matches a linear undo/redo model', async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 60 }), async (commands) => {
    reset();
    const server = new Set();
    const model = { undo: [], redo: [] };
    let next = 0;
    let failNext = false;

    for (const cmd of commands) {
      if (cmd.type === 'do') {
        const id = next++;
        const entry = g('beginHistoryEntry')(`action ${id}`);
        if (cmd.abort) {
          entry.abort();
          continue;
        }
        server.add(id);
        entry.commit({
          undo: async () => { if (failNext) throw new Error('boom'); server.delete(id); },
          redo: async () => { if (failNext) throw new Error('boom'); server.add(id); },
        });
        entry.id = id;
        model.undo.push(id);
        if (model.undo.length > LIMIT) model.undo.shift();
        model.redo = [];
      } else {
        const undoing = cmd.type === 'undo';
        failNext = cmd.fail;
        await (undoing ? g('undoHistory')() : g('redoHistory')());
        failNext = false;
        const from = undoing ? model.undo : model.redo;
        if (from.length) {
          const id = from.pop();
          if (!cmd.fail) {
            (undoing ? model.redo : model.undo).push(id);
          }
        }
      }
      // Model of the server: everything done and not undone.
      assert.deepEqual([...HISTORY.undo.map((e) => e.id)], model.undo, 'undo stack');
      assert.deepEqual([...HISTORY.redo.map((e) => e.id)], model.redo, 'redo stack');
      assert.ok(HISTORY.undo.length <= LIMIT);
      model.undo.forEach((id) => assert.ok(server.has(id), `undoable ${id} is applied`));
      model.redo.forEach((id) => assert.ok(!server.has(id), `redoable ${id} is not applied`));
    }
  }), { numRuns: 400 });
});

test('undo pressed while an action is still running waits for it, then undoes it', async () => {
  reset();
  const server = new Set();
  const entry = g('beginHistoryEntry')('slow');
  const undone = g('undoHistory')();
  await new Promise((r) => setTimeout(r, 5));
  server.add('slow');
  entry.commit({ undo: async () => server.delete('slow'), redo: async () => server.add('slow') });
  await undone;
  assert.equal(server.has('slow'), false);
  assert.equal(HISTORY.redo.length, 1);
});

test('an undo finishing after a newer action started does not land on redo', async () => {
  reset();
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = g('beginHistoryEntry')('first');
  first.commit({ undo: () => gate, redo: async () => {} });
  const undoing = g('undoHistory')();
  await new Promise((r) => setTimeout(r, 5));
  const second = g('beginHistoryEntry')('second');
  second.commit({ undo: async () => {}, redo: async () => {} });
  release();
  await undoing;
  assert.equal(HISTORY.redo.length, 0);
  assert.deepEqual([...HISTORY.undo.map((e) => e.label)], ['second']);
});

test('aborting an action hands back the redo stack it set aside', async () => {
  reset();
  const a = g('beginHistoryEntry')('a');
  a.commit({ undo: async () => {}, redo: async () => {} });
  await g('undoHistory')();
  assert.equal(HISTORY.redo.length, 1);
  const b = g('beginHistoryEntry')('b');
  assert.equal(HISTORY.redo.length, 0);
  b.abort();
  assert.deepEqual([...HISTORY.redo.map((e) => e.label)], ['a']);
  assert.equal(HISTORY.undo.length, 0);
});

test('an aborted action does not push the oldest entry off a full undo stack', () => {
  reset();
  for (let i = 0; i < LIMIT; i += 1) {
    g('beginHistoryEntry')(`a${i}`).commit({ undo: async () => {}, redo: async () => {} });
  }
  g('beginHistoryEntry')('cancelled').abort();
  assert.equal(HISTORY.undo.length, LIMIT);
  assert.equal(HISTORY.undo[0].label, 'a0');
});

// Load the app's classic scripts into a jsdom window, the same way
// index.html does (one shared global scope), without starting it: main()
// isn't called. `app.get("name")` reads any top-level binding, const and let
// included, from inside that scope.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createFakeArena } from '../fake-arena.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const html = readFileSync(path.join(root, 'index.html'), 'utf8');
const config = readFileSync(path.join(root, 'js/config.js'), 'utf8');
// index.html's scripts, then the deferred ones (config.js) the app loads
// once it starts: the same order as in the browser.
const lazy = JSON.parse(config.match(/const LAZY_SCRIPTS = (\[[^\]]*\])/)[1]);
const scripts = [...html.matchAll(/<script src="(js\/[^"]+)"><\/script>/g)].map(m => m[1]).concat(lazy);
const sources = new Map(scripts.map(file => [file, readFileSync(path.join(root, file), 'utf8')]));

export function loadApp({ arena = createFakeArena(), storage = {}, userAgent, hash = '' } = {}) {
  const virtualConsole = new VirtualConsole();
  const errors = [];
  virtualConsole.on('jsdomError', (error) => {
    if (!/Not implemented/.test(error.message)) errors.push(error);
  });
  const dom = new JSDOM(html.replace(/<script\b[\s\S]*?<\/script>/g, ''), {
    url: `https://abc.test/${hash}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
    userAgent,
  });
  const { window } = dom;
  Object.entries(storage).forEach(([key, value]) => window.localStorage.setItem(key, value));

  window.indexedDB = new IDBFactory();
  window.IDBKeyRange = IDBKeyRange;
  window.fetch = arena.fetch;
  window.Response = Response;
  window.AbortController = AbortController;
  window.structuredClone = structuredClone;
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  window.IntersectionObserver = NoopObserver;
  window.ResizeObserver = NoopObserver;
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.scrollTo = () => {};
  // Enough DOMMatrix for the app's translate() reads.
  window.DOMMatrix = class {
    constructor(transform = '') {
      const m = /translate\(\s*(-?[\d.e+-]+)px,\s*(-?[\d.e+-]+)px/.exec(transform) || [0, 0, 0];
      this.m41 = Number(m[1]);
      this.m42 = Number(m[2]);
    }
  };
  if (!window.PointerEvent) window.PointerEvent = window.MouseEvent;
  // The app logs progress with console.log; keep test output for warnings and errors.
  window.console = Object.assign(Object.create(console), { log() {}, info() {}, debug() {} });

  const context = dom.getInternalVMContext();
  for (const [file, source] of sources) {
    const code = file === 'js/main.js' ? source.replace(/^main\(\);\s*$/m, '') : source;
    try {
      new vm.Script(code, { filename: path.join(root, file) }).runInContext(context);
    } catch (error) {
      error.message = `${file}: ${error.message}`;
      throw error;
    }
  }

  // The deferred scripts ran above, as loadLazyCode() would have run them.
  new vm.Script('lazyCodeLoaded = true;').runInContext(context);

  const get = (expression) => new vm.Script(expression).runInContext(context);
  return { window, document: window.document, get, arena, errors, close: () => window.close() };
}

export { createFakeArena };

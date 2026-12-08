// Visual regression: render the same deterministic scenes from two servers
// (default: master worktree on :4174 vs this branch on :4173) and compare the
// screenshots pixel by pixel. Run: node tests/visual/compare.js [--only name]
// Writes diffs to tests/visual/out/ (git-ignored).
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createFakeArena } from '../fake-arena.js';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((s) => s.trim().split(/\s+/)));
const A = args.a || 'http://127.0.0.1:4174';
const B = args.b || 'http://127.0.0.1:4173';
const OUT = new URL('./out/', import.meta.url).pathname;
// A few pixels of anti-aliasing noise between runs is not a change.
const TOLERANCE = Number(args.tolerance ?? 50);
mkdirSync(OUT, { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function world() {
  const arena = createFakeArena({ me: 'tester', token: 'tok' });
  arena.addUser('tester', { name: 'Tester' });
  arena.seedChannel('c', 24, { owner: 'tester', kinds: ['Text', 'Image', 'Link', 'Text'] });
  arena.addChannel({ slug: 'inner', title: 'Inner channel', owner: 'tester', visibility: 'closed' });
  arena.connect('c', [...arena.channels.values()].find((e) => e.raw.slug === 'inner').raw.id, 'Channel');
  arena.addChannel({ slug: 'mine-private', title: 'Private one', owner: 'tester', visibility: 'private' });
  return arena;
}

const scenes = {
  'canvas': { mode: 'canvas' },
  'canvas-tidy': { mode: 'canvas', setup: () => localStorage.setItem('canvasArrangement:c', 'tidy') },
  'flow': { mode: 'flow' },
  'file-grid': { mode: 'file' },
  'file-list': { mode: 'file', setup: () => localStorage.setItem('fileView', 'list') },
  'file-split': { mode: 'file', after: async (page) => { await page.evaluate(() => splitPane(focusedPane(), 'row')); await page.waitForTimeout(400); } },
  'detail': { mode: 'canvas', after: async (page) => { await page.evaluate(() => showDetailView({ currentTarget: document.querySelector('.block[data-block-id]') })); await page.waitForTimeout(400); } },
  'app-menu': { mode: 'canvas', after: async (page) => { await page.evaluate(() => document.getElementById('app-menu-button').click()); await page.waitForTimeout(200); } },
  'layout-menu': { mode: 'canvas', after: async (page) => { await page.evaluate(() => document.getElementById('tile-button').click()); await page.waitForTimeout(200); } },
  'channel-dropdown': { mode: 'canvas', after: async (page) => { await page.evaluate(() => document.getElementById('channel-title-display').click()); await page.waitForTimeout(400); } },
  'pane-menu': { mode: 'file', after: async (page) => { await page.evaluate(() => { const el = document.querySelector('.pane-card'); const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 })); }); await page.waitForTimeout(200); } },
};
const variants = [
  { name: 'light', theme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'dark', theme: 'dark', viewport: { width: 1280, height: 800 } },
  { name: 'mobile', theme: 'light', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
];

async function shoot(browser, base, scene, variant) {
  const arena = world();
  const context = await browser.newContext({ viewport: variant.viewport, isMobile: variant.isMobile, hasTouch: variant.hasTouch, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.clock.install({ time: new Date('2026-06-01T12:00:00Z') });
  await page.route('https://api.are.na/**', async (route) => {
    const r = route.request();
    const res = arena.handle(r.method(), r.url(), r.postData(), r.headers());
    await route.fulfill({ status: res.status, headers: { ...res.headers, 'access-control-allow-origin': '*' }, body: res.body });
  });
  await page.route(/images\.test|s3\.amazonaws/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await page.route(/stats\.130170\.xyz/, (route) => route.abort());
  await page.addInitScript(({ mode, theme, setup }) => {
    // Same "random" layout on both sides.
    let seed = 42;
    Math.random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    localStorage.setItem('arenaAccessToken', 'tok');
    localStorage.setItem('arenaUser', JSON.stringify({ id: 1, slug: 'tester', name: 'Tester' }));
    localStorage.setItem('randomSurfIntroSeen', '1');
    localStorage.setItem('layoutMode', mode);
    localStorage.setItem('theme', theme);
    if (setup) new Function(`(${setup})()`)();
  }, { mode: scene.mode, theme: variant.theme, setup: scene.setup?.toString() });
  await page.goto(`${base}/#c`);
  await page.waitForTimeout(1200);
  await page.clock.runFor(2000);
  if (scene.after) await scene.after(page);
  await page.waitForTimeout(300);
  const shot = await page.screenshot({ animations: 'disabled', caret: 'hide' });
  await context.close();
  return shot;
}

// Decode both PNGs in a page and count differing pixels (no extra deps).
async function diff(browser, a, b) {
  const page = await browser.newPage();
  const result = await page.evaluate(async ([a64, b64]) => {
    const load = async (src) => { const img = new Image(); img.src = `data:image/png;base64,${src}`; await img.decode(); return img; };
    const [ia, ib] = await Promise.all([load(a64), load(b64)]);
    if (ia.width !== ib.width || ia.height !== ib.height) return { size: true, count: -1 };
    const c = new OffscreenCanvas(ia.width, ia.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(ia, 0, 0);
    const da = ctx.getImageData(0, 0, ia.width, ia.height).data;
    ctx.clearRect(0, 0, ia.width, ia.height);
    ctx.drawImage(ib, 0, 0);
    const db = ctx.getImageData(0, 0, ib.width, ib.height);
    let count = 0;
    for (let i = 0; i < da.length; i += 4) {
      const d = Math.abs(da[i] - db.data[i]) + Math.abs(da[i + 1] - db.data[i + 1]) + Math.abs(da[i + 2] - db.data[i + 2]);
      if (d > 24) { count += 1; db.data[i] = 255; db.data[i + 1] = 0; db.data[i + 2] = 255; }
    }
    ctx.putImageData(db, 0, 0);
    const blob = await c.convertToBlob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = ''; for (const x of bytes) bin += String.fromCharCode(x);
    return { count, png: btoa(bin) };
  }, [a.toString('base64'), b.toString('base64')]);
  await page.close();
  return result;
}

const browser = await chromium.launch();
const only = args.only ? args.only.split(',') : null;
let failures = 0;
for (const [name, scene] of Object.entries(scenes)) {
  if (only && !only.includes(name)) continue;
  for (const variant of variants) {
    const [a, b] = await Promise.all([shoot(browser, A, scene, variant), shoot(browser, B, scene, variant)]);
    const result = await diff(browser, a, b);
    const label = `${name}.${variant.name}`;
    const changed = result.count < 0 || result.count > TOLERANCE;
    if (changed) {
      failures += 1;
      writeFileSync(`${OUT}${label}.a.png`, a);
      writeFileSync(`${OUT}${label}.b.png`, b);
      if (result.png) writeFileSync(`${OUT}${label}.diff.png`, Buffer.from(result.png, 'base64'));
    }
    console.log(`${changed ? 'DIFF' : 'same'}  ${label}${result.count ? `  (${result.count} px)` : ''}`);
  }
}
await browser.close();
console.log(failures ? `${failures} scene(s) differ; see ${OUT}` : 'all scenes identical');
process.exit(failures ? 1 : 0);

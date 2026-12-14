// Compares two builds of the app, full and embedded, in canvas and flow:
// time to the first block and to the last, script time, memory, requests,
// the site's own files, images, and whether IndexedDB was opened. Every
// request waits 80ms (the site's files too), the screen is 2x, and images
// have Are.na's sizes (small 400px, medium 1200px). Times are taken in the
// page, from navigation start.
// Run: node tests/perf/compare-builds.mjs [--before URL] [--after URL]
// (defaults: the worktree on :4174 against this checkout on :4173).
import { chromium } from '@playwright/test';
import { createFakeArena } from '../fake-arena.js';
const N = 1000, LAT = 80, RUNS = 5;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((part) => part.trim().split(/\s+/)));
const builds = { before: args.before || 'http://127.0.0.1:4174', after: args.after || 'http://127.0.0.1:4173' };

async function run(browser, base, mode, embed) {
  const arena = createFakeArena(); arena.seedChannel('big', N, { kinds: ['Image', 'Text', 'Link'] });
  // Are.na's real sizes: small is 400px wide, medium 1200px.
  for (const block of arena.blocks.values()) {
    const image = block.image;
    if (!image?.small) continue;
    const ratio = image.height / image.width;
    image.small = { ...image.small, width: 400, height: Math.round(400 * ratio) };
    image.medium = { ...image.medium, width: 1200, height: Math.round(1200 * ratio) };
  }
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const s = { api: 0, files: 0, fileKB: 0, images: 0, bigImages: 0 };
  await page.route('https://api.are.na/**', async (route) => { s.api++; const r = route.request(); const res = arena.handle(r.method(), r.url(), r.postData(), r.headers()); await sleep(LAT); await route.fulfill({ status: res.status, headers: { ...res.headers, 'access-control-allow-origin': '*' }, body: res.body }); });
  await page.route(/images\.test/, async (route) => { s.images++; if (/-m\.png/.test(route.request().url())) s.bigImages++; await sleep(LAT); await route.fulfill({ status: 200, contentType: 'image/png', body: PNG }); });
  await page.route(/stats\.130170\.xyz/, (route) => route.abort());
  await page.route(base + '/**', async (route) => { await sleep(LAT); const res = await route.fetch(); const body = await res.body(); s.files++; s.fileKB += body.length / 1024; await route.fulfill({ response: res, body }); });
  const cdp = await context.newCDPSession(page); await cdp.send('Performance.enable');
  // Timed in the page (from navigation start), once per frame: the test
  // connection is busy with routed requests and would report late. Done is
  // the last frame the block count grew, once it has held for a second.
  await page.addInitScript((mode) => {
    const count = () => mode === 'flow'
      ? (STATE.flow?.pattern?.columns.reduce((t, c) => t + c.items.length, 0) ?? 0)
      : document.querySelectorAll('.block').length;
    let last = 0;
    const tick = (now) => {
      const n = typeof STATE === 'undefined' ? 0 : count();
      if (n > 0 && window.__first == null) window.__first = now;
      if (n !== last) { last = n; window.__changed = now; }
      if (n > 0 && now - window.__changed > 1000) { window.__done = window.__changed; window.__count = n; return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, mode);
  await page.goto(`${base}/#big?mode=${mode}${embed ? '&embed' : ''}`);
  await page.waitForFunction(() => window.__done != null, null, { timeout: 120000 });
  const { first, done, blocks } = await page.evaluate(() => ({ first: Math.round(window.__first), done: Math.round(window.__done), blocks: window.__count }));
  await page.waitForTimeout(1500);
  const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
  const idb = (await page.evaluate(async () => (await indexedDB.databases()).length));
  await context.close();
  return { blocks, first, done, script: Math.round(m.ScriptDuration * 1000), heapMB: +(m.JSHeapUsedSize / 1e6).toFixed(1), ...s, fileKB: Math.round(s.fileKB), idb };
}

const browser = await chromium.launch();
const rows = [];
for (const embed of [false, true]) for (const mode of ['canvas', 'flow']) for (const [name, base] of Object.entries(builds)) {
  const rs = []; for (let i = 0; i < RUNS; i++) rs.push(await run(browser, base, mode, embed));
  const med = (k) => rs.map(r => r[k]).sort((a, b) => a - b)[Math.floor(RUNS / 2)];
  const row = { case: `${embed ? 'embed' : 'full'} ${mode}`, build: name };
  for (const k of ['blocks', 'first', 'done', 'script', 'heapMB', 'api', 'files', 'fileKB', 'images', 'bigImages', 'idb']) row[k] = med(k);
  rows.push(row); console.log(JSON.stringify(row));
}
await browser.close();

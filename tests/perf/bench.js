// Benchmarks the real app in Chromium against the fake Are.na with a fixed
// network latency. Run: node tests/perf/bench.js [--n 1000] [--latency 80] [--runs 3]
// Needs the static server (npm run serve) on :4173.
import { chromium } from '@playwright/test';
import { createFakeArena } from '../fake-arena.js';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map(s => s.trim().split(/\s+/)));
const N = Number(args.n || 1000);
const LATENCY = Number(args.latency || 80);
const RUNS = Number(args.runs || 3);
const BASE = args.base || 'http://127.0.0.1:4173';
const ONLY = args.only ? args.only.split(',') : null;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function newPage(browser, arena, { mode = 'canvas', keepContext } = {}) {
  const context = keepContext || await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let requests = 0;
  await page.route('https://api.are.na/**', async (route) => {
    requests += 1;
    const r = route.request();
    const res = arena.handle(r.method(), r.url(), r.postData(), r.headers());
    await sleep(LATENCY);
    await route.fulfill({ status: res.status, headers: { ...res.headers, 'access-control-allow-origin': '*' }, body: res.body });
  });
  await page.route(/images\.test/, async (route) => { await sleep(LATENCY); await route.fulfill({ status: 200, contentType: 'image/png', body: PNG }); });
  await page.route(/stats\.130170\.xyz/, (route) => route.abort());
  if (!keepContext) await page.addInitScript((m) => { if (!localStorage.getItem('layoutMode')) localStorage.setItem('layoutMode', m); }, mode);
  return { page, context, requests: () => requests };
}

const scenarios = {
  // Navigation start → every block of the channel on the canvas.
  async canvasCold(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context, requests } = await newPage(browser, arena);
    const t0 = Date.now();
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000, polling: 16 });
    const ms = Date.now() - t0;
    await context.close();
    return { ms, requests: requests() };
  },
  // Same channel again from the IndexedDB cache (second visit).
  async canvasWarm(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const first = await newPage(browser, arena);
    await first.page.goto(`${BASE}/#big`);
    await first.page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000 });
    await first.page.waitForTimeout(1500); // let the cache write land
    await first.page.close();
    const second = await newPage(browser, arena, { keepContext: first.context });
    const t0 = Date.now();
    await second.page.goto(`${BASE}/#big`);
    await second.page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000, polling: 16 });
    const ms = Date.now() - t0;
    await first.context.close();
    return { ms, requests: second.requests() };
  },
  // First pane of File mode filled.
  async fileCold(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context, requests } = await newPage(browser, arena, { mode: 'file' });
    const t0 = Date.now();
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction(() => document.querySelectorAll('.pane-card').length >= 50, null, { timeout: 60000, polling: 16 });
    const ms = Date.now() - t0;
    await context.close();
    return { ms, requests: requests() };
  },
  // File mode: scroll the pane until every item of the channel is loaded.
  async fileScroll(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context, requests } = await newPage(browser, arena, { mode: 'file' });
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction(() => document.querySelectorAll('.pane-card').length >= 50, null, { timeout: 60000 });
    const t0 = Date.now();
    await page.evaluate(async (n) => {
      const body = document.querySelector('.pane-body');
      while (document.querySelectorAll('.pane-card').length < n) {
        body.scrollTop = body.scrollHeight;
        body.dispatchEvent(new Event('scroll'));
        await new Promise(requestAnimationFrame);
      }
    }, N);
    const ms = Date.now() - t0;
    const longTasks = await page.evaluate(() => performance.getEntriesByType('longtask')?.length ?? -1);
    await context.close();
    return { ms, requests: requests(), longTasks };
  },
  // Flow mode: laid out, then 120 frames of panning; reports mean frame time.
  async flow(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N, { kinds: ['Image', 'Text', 'Link', 'Image'] });
    const { page, context, requests } = await newPage(browser, arena, { mode: 'flow' });
    const t0 = Date.now();
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction(() => STATE.flow?.hitRegions?.length > 0, null, { timeout: 120000, polling: 16 });
    const ms = Date.now() - t0;
    const frame = await page.evaluate(async () => {
      const times = [];
      for (let i = 0; i < 120; i += 1) {
        const t = performance.now();
        moveFlowViewport(-7, -11);
        renderFlowViewport();
        times.push(performance.now() - t);
        await new Promise(requestAnimationFrame);
      }
      times.sort((a, b) => a - b);
      return { mean: times.reduce((a, b) => a + b, 0) / times.length, p95: times[Math.floor(times.length * 0.95)] };
    });
    await context.close();
    return { ms, requests: requests(), frameMeanMs: +frame.mean.toFixed(3), frameP95Ms: +frame.p95.toFixed(3) };
  },
  // Flow zoomed out to 0.4: many more blocks per frame.
  async flowZoomedOut(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N, { kinds: ['Image', 'Text', 'Link', 'Image'] });
    const { page, context } = await newPage(browser, arena, { mode: 'flow' });
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction(() => STATE.flow?.hitRegions?.length > 0, null, { timeout: 120000, polling: 16 });
    const frame = await page.evaluate(async () => {
      setFlowZoom(0.4, innerWidth / 2, innerHeight / 2);
      for (let i = 0; i < 30; i += 1) await new Promise(requestAnimationFrame); // let images load
      const times = [];
      for (let i = 0; i < 120; i += 1) {
        const t = performance.now();
        moveFlowViewport(-7, -11);
        renderFlowViewport();
        times.push(performance.now() - t);
        await new Promise(requestAnimationFrame);
      }
      times.sort((a, b) => a - b);
      return { mean: times.reduce((a, b) => a + b, 0) / times.length, p95: times[Math.floor(times.length * 0.95)], drawn: STATE.flow.hitRegions.length };
    });
    await context.close();
    return { frameMeanMs: +frame.mean.toFixed(3), frameP95Ms: +frame.p95.toFixed(3), drawn: frame.drawn };
  },
  // Canvas: window resize handling with N blocks on screen (10 resizes).
  async resize(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context } = await newPage(browser, arena);
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000 });
    await page.waitForTimeout(500);
    let total = 0;
    for (let i = 0; i < 10; i += 1) {
      await page.setViewportSize({ width: i % 2 ? 1280 : 700, height: i % 2 ? 800 : 500 });
      await page.waitForTimeout(150); // past the handler's 100 ms throttle
      total += await page.evaluate(() => {
        document.body.offsetHeight;
        // Blocks pushed out by the last shrink, so the handler has work.
        document.querySelectorAll('.block').forEach((b, j) => { if (j % 2) b.style.transform = `translate(${2000 + j}px, ${1500}px) rotate(3deg)`; });
        document.body.offsetHeight;
        const t = performance.now();
        window.dispatchEvent(new Event('resize'));
        document.body.offsetHeight;
        return performance.now() - t;
      });
      await page.waitForTimeout(150);
    }
    await context.close();
    return { ms: +(total / 10).toFixed(2) };
  },
  // Canvas: 60 rotate-wheel events on one block (a trackpad second).
  async wheelRotate(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context } = await newPage(browser, arena);
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000 });
    const ms = await page.evaluate(() => {
      const block = document.querySelector('.block');
      const t = performance.now();
      for (let i = 0; i < 60; i += 1) {
        block.dispatchEvent(new WheelEvent('wheel', { deltaY: 3, bubbles: true, cancelable: true }));
      }
      document.body.offsetHeight;
      return performance.now() - t;
    });
    await context.close();
    return { ms: +ms.toFixed(2) };
  },
  // Tidy-up of N blocks on the canvas (layout work only).
  async tidy(browser) {
    const arena = createFakeArena(); arena.seedChannel('big', N);
    const { page, context } = await newPage(browser, arena);
    await page.goto(`${BASE}/#big`);
    await page.waitForFunction((n) => document.querySelectorAll('.block').length >= n, Math.min(N, 1000), { timeout: 120000 });
    const ms = await page.evaluate(() => { const t = performance.now(); tileBlocks(); document.body.offsetHeight; return performance.now() - t; });
    await context.close();
    return { ms: +ms.toFixed(2) };
  },
};

const browser = await chromium.launch();
const results = {};
for (const [name, run] of Object.entries(scenarios)) {
  if (ONLY && !ONLY.includes(name)) continue;
  const samples = [];
  for (let i = 0; i < RUNS; i += 1) samples.push(await run(browser));
  const median = (key) => { const v = samples.map(s => s[key]).filter(x => x !== undefined).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : undefined; };
  results[name] = Object.fromEntries(Object.keys(samples[0]).map(k => [k, median(k)]));
  console.error(name, JSON.stringify(results[name]));
}
await browser.close();
console.log(JSON.stringify({ N, LATENCY, results }, null, 2));

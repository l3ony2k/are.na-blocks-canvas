// Regression tests for fixed bugs: security (SEC-*), link parsing (PARSE-1,
// OPEN-1) and the API client (API-*). Each test is named after its bug id in
// the bug catalogue. Timer-heavy API tests run on a virtual clock installed
// in the jsdom window, so retries, timeouts and queue pauses take no real
// time and their waits can be checked exactly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fc from 'fast-check';
import { loadApp, createFakeArena } from './load-app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// A virtual clock for one app window: setTimeout/clearTimeout/Date.now.
// `run(promise)` fires timers in time order whenever the app is idle, until
// the promise settles; `runAll()` until no timer is left.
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
  const settle = async () => { for (let i = 0; i < 8; i += 1) await tick(); };
  async function step() {
    await settle();
    let next = null;
    for (const timer of timers.values()) {
      if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
    }
    if (!next) return false;
    timers.delete(next.id);
    now = Math.max(now, next.at);
    next.fn(...next.args);
    return true;
  }
  async function run(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 100000 && !done; i += 1) {
      if (!(await step())) {
        await settle();
        if (!done) throw new Error('virtual clock: promise pending with no timer left');
      }
    }
    return promise;
  }
  async function runAll() {
    for (let i = 0; i < 100000; i += 1) if (!(await step())) return;
  }
  return { now: () => now, advance: (ms) => { now += ms; }, run, runAll, settle, timers };
}

const quietConsole = (window) => {
  window.console = { ...console, log() {}, warn() {}, error() {}, info() {} };
};

// Plain-node copy of an app value (cross-realm arrays/objects).
const plain = (value) => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

const htmlish = fc.constantFrom(
  '<img src=x onerror="window.pwned=1">', '<script>window.pwned=1</script>', '&lt;', '<b>', '</div>',
  '<svg onload=alert(1)>', '"><img src=x>', '&amp;', '<a href="javascript:alert(1)">x</a>',
);
const hostileText = fc.array(fc.oneof(fc.string(), htmlish), { maxLength: 6 }).map((parts) => parts.join(''));

test('SEC-1: outputLog appends titles as text, never as markup', () => {
  const app = loadApp();
  quietConsole(app.window);
  const outputLog = app.get('outputLog');
  const log = app.document.getElementById('log-output');
  log.style.display = 'block';
  fc.assert(fc.property(hostileText, (message) => {
    log.replaceChildren();
    outputLog(message);
    const nodes = [...log.childNodes];
    assert.equal(nodes.length, 2);
    assert.equal(nodes[0].nodeType, 3, 'a Text node');
    assert.equal(nodes[0].data, String(message));
    assert.equal(nodes[1].nodeName, 'BR');
    assert.equal(log.querySelectorAll('*').length, 1, 'only the <br> is an element');
    assert.ok(log.textContent.endsWith(String(message)));
  }), { numRuns: 300 });
  assert.equal(app.window.pwned, undefined);
  app.close();
});

test('SEC-2: block titles render as text on the canvas, in detail and in flow text', () => {
  const app = loadApp();
  const renderTextBlock = app.get('renderTextBlock');
  const renderLinkBlock = app.get('BLOCK_RENDERERS.link');
  const apiHtmlToText = app.get('apiHtmlToText');
  const doc = app.document;
  fc.assert(fc.property(hostileText.filter((t) => t.length > 0), fc.constantFrom('text', 'link'), (title, kind) => {
    const el = doc.createElement('div');
    if (kind === 'text') renderTextBlock(el, { kind: 'text', textHtml: '', title });
    else renderLinkBlock(el, { kind: 'link', title, source: null, image: null });
    assert.equal(el.textContent, title);
    assert.equal(el.children.length, 1, 'one label element');
    assert.equal(el.children[0].children.length, 0, 'label has no element inside');
  }), { numRuns: 300 });
  // Flow canvas text: plain text of the parsed body, from an inert document.
  fc.assert(fc.property(hostileText, (html) => {
    const expected = new app.window.DOMParser().parseFromString(html, 'text/html').body.textContent;
    assert.equal(apiHtmlToText(html), expected);
  }), { numRuns: 200 });
  assert.equal(doc.querySelectorAll('img[src="x"]').length, 0);
  app.close();
});

// A small HTML grammar mixing allowed and blocked tags, event handlers and
// obfuscated URL schemes.
const TAGS = ['p', 'a', 'img', 'b', 'div', 'span', 'table', 'noscript', 'script', 'style', 'iframe', 'object',
  'embed', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'mi',
  'template', 'frameset'];
const ATTRS = ['onclick', 'onerror', 'OnLoad', 'style', 'href', 'HREF', 'src', 'xlink:href', 'action', 'srcdoc',
  'formaction', 'title', 'class', 'target', 'rel'];
const URLS = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', '\u0001javascript:alert(1)',
  '  javascript:alert(1)', '&#106;avascript:alert(1)', 'java&#x09;script:x', 'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>', 'DATA:text/html,x', 'data:image/png;base64,AAAA',
  'https://are.na/x', '/relative', '#frag', 'mailto:a@b.c'];
const attrValue = fc.oneof(fc.constantFrom(...URLS), fc.string({ maxLength: 12 }));
const attribute = fc.tuple(fc.constantFrom(...ATTRS), attrValue)
  .map(([name, value]) => `${name}="${value.replace(/"/g, '&quot;')}"`);
const { node: htmlNode } = fc.letrec((tie) => ({
  node: fc.oneof({ depthSize: 'small', withCrossShrink: true },
    fc.string({ maxLength: 10 }),
    htmlish,
    tie('element')),
  element: fc.tuple(fc.constantFrom(...TAGS), fc.array(attribute, { maxLength: 3 }), fc.array(tie('node'), { maxLength: 3 }))
    .map(([tag, attrs, children]) => `<${tag}${attrs.map((a) => ` ${a}`).join('')}>${children.join('')}</${tag}>`),
}));
const htmlDoc = fc.array(htmlNode, { maxLength: 4 }).map((parts) => parts.join(''));

const BLOCKED = 'script, style, iframe, object, embed, link, meta, base, form, input, button, textarea, select, frame, frameset, svg, math, template';
const BAD_SCHEME = /^(javascript|vbscript|data):/;

// Checks the sanitizer's output; shared shape with the browser test.
function assertSanitized(body) {
  assert.equal(body.querySelectorAll(BLOCKED).length, 0, 'no blocked element');
  for (const el of body.querySelectorAll('*')) {
    for (const { name, value } of [...el.attributes]) {
      const lower = name.toLowerCase();
      assert.ok(!lower.startsWith('on'), `no ${name} handler`);
      assert.ok(!['style', 'srcdoc', 'formaction'].includes(lower), `no ${name}`);
      if (['href', 'src', 'xlink:href', 'action'].includes(lower)) {
        const v = value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
        assert.ok(!BAD_SCHEME.test(v) || v.startsWith('data:image/'), `no active URL in ${name}=${JSON.stringify(value)}`);
      }
    }
    if (el.tagName === 'A' && el.hasAttribute('href')) {
      assert.equal(el.getAttribute('target'), '_blank');
      assert.equal(el.getAttribute('rel'), 'noopener noreferrer');
    }
  }
}

test('SEC-3: sanitizeApiHtml strips active content, is idempotent, keeps plain text', () => {
  const app = loadApp();
  const sanitize = app.get('sanitizeApiHtml');
  fc.assert(fc.property(htmlDoc, (html) => {
    const once = sanitize(html);
    assertSanitized(once);
    const serialized = once.innerHTML;
    // Serializing and parsing again (what mutation XSS abuses) stays safe...
    const again = sanitize(serialized);
    assertSanitized(again);
    // ...and changes nothing, bar parser normalization: leading whitespace
    // is dropped before <body>, <noscript> moves out of tables.
    const lead = (s) => s.replace(/^[\t\n\f\r ]+/, '');
    if (!/noscript/.test(html)) assert.equal(lead(again.innerHTML), lead(serialized), 'idempotent');
  }), { numRuns: 1000, examples: [['<link><object></object></link></ '], ['<a><table><a href="javascript:alert(1)">x</a></table></a>']] });
  // Markup-free text comes through unchanged (bar the parser dropping
  // whitespace before <body>).
  const plainText = fc.string().filter((s) => !/[<&\r\0]/.test(s));
  fc.assert(fc.property(plainText, (text) => {
    assert.equal(sanitize(text).textContent, text.replace(/^[\t\n\f ]+/, ''));
  }), { numRuns: 300 });
  // The concrete payloads the old innerHTML let through.
  for (const html of ['<img src=x onerror="window.pwned=1">', '<a href="javascript:alert(1)">x</a>',
    '<svg><a xlink:href="javascript:alert(1)">x</a></svg>', '<math><mi><a href="javascript:x">y</a></mi></math>',
    '<template><img src=x onerror=alert(1)></template>']) {
    assertSanitized(sanitize(html));
  }
  app.close();
});

test('SEC-4: _headers sends a CSP without inline or eval script for every path', () => {
  const headers = readFileSync(path.join(root, '_headers'), 'utf8');
  const lines = headers.split('\n').filter((line) => !line.startsWith('#'));
  const start = lines.findIndex((line) => line.trim() === '/*');
  assert.ok(start >= 0, 'a /* rule');
  const rule = [];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line)) break;
    rule.push(line.trim());
  }
  const csp = rule.find((line) => /^Content-Security-Policy:/i.test(line));
  assert.ok(csp, 'a Content-Security-Policy header');
  const directives = Object.fromEntries(csp.replace(/^[^:]+:\s*/, '').split(';').map((d) => d.trim()).filter(Boolean)
    .map((d) => { const [name, ...values] = d.split(/\s+/); return [name.toLowerCase(), values]; }));
  assert.ok(directives['script-src'], 'script-src');
  assert.ok(directives['script-src'].includes("'self'"));
  assert.ok(!directives['script-src'].some((v) => /unsafe-inline|unsafe-eval|^\*$|^https?:$|^data:$/.test(v)), 'no inline/eval/wildcard script');
  assert.deepEqual(directives['object-src'], ["'none'"]);
  assert.ok(directives['base-uri'], 'base-uri');
  assert.ok(rule.some((line) => /^X-Content-Type-Options:\s*nosniff/i.test(line)));
  // Every script the page loads is allowed by script-src.
  const html = readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'no inline <script> in index.html');
  assert.ok(!/\son[a-z]+\s*=/i.test(html.replace(/<!--[\s\S]*?-->/g, '')), 'no on* attributes in index.html');
  for (const [, src] of html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)) {
    if (/^https?:/.test(src)) {
      assert.ok(directives['script-src'].some((v) => src.startsWith(v)), `${src} allowed by script-src`);
    }
  }
});

test('SEC-5: a stored token is dropped iff /me answers 401, whatever the message says', async () => {
  const app = loadApp({ storage: { arenaAccessToken: 'tok' } });
  quietConsole(app.window);
  const clock = installClock(app.window);
  const CONFIG = app.get('CONFIG');
  const outcome = fc.record({
    status: fc.constantFrom(200, 401, 403, 404, 500, 502, 'network'),
    body: fc.constantFrom('{"error":"upstream returned 401"}', '{"error":"Unauthorized"}', '{"error":"403 Forbidden"}', '{}', 'not json'),
  });
  await fc.assert(fc.asyncProperty(outcome, async ({ status, body }) => {
    CONFIG.accessToken = 'tok';
    app.window.localStorage.setItem('arenaAccessToken', 'tok');
    app.window.fetch = async () => {
      if (status === 'network') throw new TypeError('Failed to fetch 401');
      if (status === 200) return new Response(JSON.stringify({ id: 1, slug: 'me', name: 'Me' }), { status });
      return new Response(body, { status });
    };
    app.get('initAccount')();
    await clock.runAll();
    const loggedOut = CONFIG.accessToken === '' && app.window.localStorage.getItem('arenaAccessToken') === null;
    assert.equal(loggedOut, status === 401, `status ${status}, body ${body}`);
  }), { numRuns: 60 });
  app.close();
});

test('SEC-5: connecting shows the read-only token message iff the API answers 403', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const toasts = [];
  app.window.showToast = (options) => toasts.push(options.message);
  app.window.markSlugDirty = () => {};
  const outcome = fc.record({
    status: fc.constantFrom(400, 401, 403, 404, 422, 500),
    body: fc.constantFrom('{"error":"upstream 403"}', '{"details":{"message":"403 nope"}}', '{"error":"Forbidden"}', '{}'),
  });
  await fc.assert(fc.asyncProperty(outcome, async ({ status, body }) => {
    toasts.length = 0;
    app.window.fetch = async () => new Response(body, { status });
    const row = app.document.createElement('button');
    row.innerHTML = '<span class="list-row-info">info</span>';
    app.document.body.append(row);
    const done = app.get('connectItemToChannel')({ id: 1, kind: 'text', title: 'T' }, 'Block', { id: 2, slug: 'c', title: 'C' }, row);
    await clock.run(done);
    await clock.runAll();
    row.remove();
    assert.equal(toasts.length, 1);
    assert.equal(/read-only/.test(toasts[0]), status === 403, `status ${status}: ${toasts[0]}`);
  }), { numRuns: 40 });
  app.close();
});

// ---------------------------------------------------------------------------
// Pasted links (PARSE-1, OPEN-1)
// ---------------------------------------------------------------------------

const app0 = loadApp();
const parseSlugInput = app0.get('parseSlugInput');
const SECTIONS = [...app0.get('ARENA_USER_SECTIONS')];

const slugArb = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,15}$/);
const userArb = slugArb.filter((s) => !['block', 'channel'].includes(s));
const channelArb = slugArb.filter((s) => !SECTIONS.includes(s));
const randomCase = (s) => fc.array(fc.boolean(), { minLength: s.length, maxLength: s.length })
  .map((flags) => [...s].map((c, i) => (flags[i] ? c.toUpperCase() : c)).join(''));
const linkArb = fc.record({
  scheme: fc.constantFrom('', 'http://', 'https://'),
  www: fc.constantFrom('', 'www.'),
  host: randomCase('are.na'),
  trailing: fc.constantFrom('', '/'),
  suffix: fc.constantFrom('', '?a=1', '#x', '?a=1#y/z'),
  target: fc.oneof(
    fc.nat(99999).map((n) => ({ path: `block/${n}`, want: '' })),
    channelArb.map((c) => ({ path: `channel/${c}`, want: c })),
    userArb.map((u) => ({ path: u, want: `@${u}` })),
    fc.tuple(userArb, fc.constantFrom(...SECTIONS).chain(randomCase)).map(([u, s]) => ({ path: `${u}/${s}`, want: `@${u}` })),
    fc.tuple(userArb, channelArb).map(([u, c]) => ({ path: `${u}/${c}`, want: c })),
  ),
});

test('PARSE-1: pasted are.na links give the channel, @user, or nothing for blocks', () => {
  fc.assert(fc.property(linkArb, ({ scheme, www, host, trailing, suffix, target }) => {
    const input = `${scheme}${www}${host}/${target.path}${trailing}${suffix}`;
    assert.equal(parseSlugInput(input), target.want, input);
    assert.equal(parseSlugInput(`  ${input} `), target.want, 'surrounding spaces');
  }), { numRuns: 1000 });
  // Typed slugs: trimmed, one leading # dropped; @user and !feed unchanged.
  fc.assert(fc.property(fc.string().filter((s) => !/are\.na/i.test(s)), (text) => {
    assert.equal(parseSlugInput(text), text.trim().replace(/^#/, ''));
  }), { numRuns: 500 });
  assert.equal(parseSlugInput('@lok'), '@lok');
  assert.equal(parseSlugInput('!feed'), '!feed');
  // The inputs the old regex got wrong.
  assert.equal(parseSlugInput('https://www.are.na/block/123'), '');
  assert.equal(parseSlugInput('are.na/lok'), '@lok');
  assert.equal(parseSlugInput('are.na/lok/followers'), '@lok');
});

test('PARSE-1: the top bar parses a pasted link and refuses a block link', () => {
  const app = loadApp();
  const navigations = [];
  const toasts = [];
  app.get('router').navigate = (slug) => navigations.push(slug);
  app.window.showToast = (options) => toasts.push(options.message);
  const input = app.document.getElementById('channel-slug-input');
  input.value = 'https://www.are.na/lok/some-channel?x=1';
  app.get('handleGoButtonClick')();
  input.value = 'are.na/block/123';
  app.get('handleGoButtonClick')();
  assert.deepEqual(navigations, ['some-channel']);
  assert.equal(toasts.length, 1);
  app.close();
});

const malformedSegment = fc.tuple(fc.string({ maxLength: 6 }), fc.constantFrom('%', '%E0%A4%A', '%zz', '%4'), fc.string({ maxLength: 6 }))
  .map((parts) => parts.join('').replace(/[/?#]/g, ''));

test('OPEN-1: a malformed % escape in a pasted are.na link or a comment @mention does not throw', () => {
  fc.assert(fc.property(userArb, malformedSegment, (user, segment) => {
    const input = `https://www.are.na/${user}/${segment}`;
    assert.doesNotThrow(() => parseSlugInput(input), input);
  }), { numRuns: 300 });
  const app = loadApp();
  app.get('router').navigate = () => {};
  app.window.showToast = () => {};
  app.document.getElementById('channel-slug-input').value = 'https://www.are.na/lok/%E0%A4%A';
  assert.doesNotThrow(() => app.get('handleGoButtonClick')());
  // Same pattern in comment mentions.
  const body = app.document.createElement('div');
  body.innerHTML = '<a href="https://www.are.na/%E0%A4%A">@someone</a>';
  assert.doesNotThrow(() => app.get('bindCommentMentionLinks')(body));
  app.close();
});

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

const channelJson = JSON.stringify({ id: 1, type: 'Channel', slug: 'x', title: 'x' });
const abortable = (signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
});

const readOutcome = fc.oneof(
  fc.constantFrom('net', 'hang'),
  fc.record({
    status: fc.constantFrom(200, 400, 401, 403, 404, 429, 500, 502, 503, 504),
    retryAfter: fc.option(fc.integer({ min: 0, max: 60 }), { nil: null }),
  }),
);

// What requestJson should do for a scripted list of fetch outcomes.
function readModel(outcomes, online) {
  const times = [];
  let t = 0;
  for (let attempt = 0; ; attempt += 1) {
    times.push(t);
    const o = outcomes[attempt] ?? { status: 200, retryAfter: null };
    const backoff = 800 * 2 ** attempt;
    const canRetry = attempt < 3;
    if (o === 'net' || o === 'hang') {
      if (o === 'hang') t += 20000;
      if (canRetry && online) { t += backoff; continue; }
      return { times, error: o === 'net' ? { network: true, timeout: false } : { network: false, timeout: true } };
    }
    if (o.status === 200) return { times, ok: true };
    if (canRetry && [429, 502, 503, 504].includes(o.status)) {
      t += o.retryAfter > 0 ? Math.min(o.retryAfter * 1000, 30000) : backoff;
      continue;
    }
    return { times, error: { status: o.status } };
  }
}

test('API-1: reads time out, retry only transient failures with the right waits, and errors carry status', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const api = app.get('arenaAPI');
  await fc.assert(fc.asyncProperty(fc.array(readOutcome, { maxLength: 6 }), fc.boolean(), async (outcomes, online) => {
    Object.defineProperty(app.window.navigator, 'onLine', { configurable: true, get: () => online });
    const times = [];
    app.window.fetch = (url, init) => {
      const o = outcomes[times.length] ?? { status: 200, retryAfter: null };
      times.push(clock.now());
      if (o === 'net') return Promise.reject(new TypeError('Failed to fetch'));
      if (o === 'hang') return abortable(init.signal);
      const headers = o.retryAfter === null ? {} : { 'Retry-After': String(o.retryAfter) };
      return Promise.resolve(new Response(o.status === 200 ? channelJson : '{"error":"nope"}', { status: o.status, headers }));
    };
    const model = readModel(outcomes, online);
    let result;
    let error;
    await clock.run(api.getChannel('x').then((r) => { result = r; }, (e) => { error = e; }));
    assert.ok(times.length <= 4, 'at most 4 fetches');
    assert.deepEqual(times.map((t) => t - times[0]), model.times, 'fetch times');
    if (model.ok) {
      assert.equal(error, undefined);
      assert.equal(result.slug, 'x');
    } else {
      assert.ok(error, 'rejects');
      if (model.error.status) assert.equal(error.status, model.error.status);
      else {
        assert.equal(Boolean(error.network), model.error.network);
        assert.equal(Boolean(error.timeout), model.error.timeout);
      }
    }
  }), { numRuns: 300 });
  delete app.window.navigator.onLine;
  app.close();
});

test('API-2: a write that never answers times out after 30 s and the queue moves on in order', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const api = app.get('arenaAPI');
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 6 }).chain((n) => fc.tuple(fc.constant(n), fc.nat(n - 1))), async ([n, hung]) => {
    const calls = [];
    app.window.fetch = (url, init) => {
      const id = Number(url.split('/').pop());
      calls.push({ id, at: clock.now() });
      return id === hung ? abortable(init.signal) : Promise.resolve(new Response(null, { status: 204 }));
    };
    const outcomes = Array.from({ length: n }, (_, i) => api.deleteConnection(i).then(() => 'ok', (e) => e));
    await clock.run(Promise.all(outcomes));
    await clock.runAll();
    const results = await Promise.all(outcomes);
    assert.deepEqual(calls.map((c) => c.id), Array.from({ length: n }, (_, i) => i), 'each job fetched once, FIFO');
    results.forEach((r, i) => {
      if (i === hung) {
        assert.equal(r.timeout, true);
        const next = calls[i + 1];
        if (next) assert.ok(next.at - calls[i].at >= 30000, 'gave up after 30 s');
      } else assert.equal(r, 'ok');
    });
    assert.equal(api.writeQueueState().queued, 0);
  }), { numRuns: 60 });
  app.close();
});

const writeResponse = fc.record({
  status: fc.constantFrom(200, 204, 429),
  bucket: fc.constantFrom('write-free', 'write', 'read', ''),
  remaining: fc.constantFrom(0, 1, 5, null),
  resetIn: fc.option(fc.integer({ min: -5, max: 90 }), { nil: null }),
  retryAfter: fc.option(fc.integer({ min: 0, max: 60 }), { nil: null }),
});

test('API-3: the write queue waits after every 429 (retried or final) and when the write budget is nearly out', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const api = app.get('arenaAPI');
  await fc.assert(fc.asyncProperty(fc.array(writeResponse, { maxLength: 14 }), fc.integer({ min: 1, max: 4 }), async (script, jobs) => {
    clock.advance(10 * 60 * 1000); // past any pause left by the last run
    const fetches = [];
    app.window.fetch = () => {
      const now = clock.now();
      const r = script[fetches.length] ?? { status: 204, bucket: '', remaining: null, resetIn: null, retryAfter: null };
      const headers = { 'X-RateLimit-Bucket': r.bucket };
      if (r.remaining !== null) headers['X-RateLimit-Remaining'] = String(r.remaining);
      const reset = r.resetIn === null ? null : Math.floor(now / 1000) + r.resetIn;
      if (reset !== null) headers['X-RateLimit-Reset'] = String(reset);
      if (r.retryAfter !== null) headers['Retry-After'] = String(r.retryAfter);
      fetches.push({ at: now, r, reset });
      return Promise.resolve(new Response(r.status === 204 ? null : '{}', { status: r.status, headers }));
    };
    const all = Array.from({ length: jobs }, (_, i) => api.deleteConnection(i).catch((e) => e));
    await clock.run(Promise.all(all));
    await clock.runAll();
    // Replay: which responses must pause, and until when.
    let attempt = 0;
    for (let i = 0; i < fetches.length - 1; i += 1) {
      const { at, r, reset } = fetches[i];
      const next = fetches[i + 1].at;
      assert.ok(next - at >= 120, 'writes at least 120 ms apart');
      const nearlyOut = r.bucket.startsWith('write') && r.remaining !== null && r.remaining <= 1;
      let fallback = null;
      if (r.status === 429 && attempt < 4) { attempt += 1; fallback = 15000 * attempt; } else {
        if (r.status === 429 || nearlyOut) fallback = 30000;
        attempt = 0;
      }
      if (fallback !== null) {
        const until = r.retryAfter > 0 ? at + r.retryAfter * 1000
          : reset > 0 ? Math.max(at + 1000, reset * 1000 + 250) : at + fallback;
        assert.ok(next >= until, `fetch ${i + 1} at +${next - at} ms, should wait until +${until - at} ms (${JSON.stringify(r)})`);
      }
    }
  }), { numRuns: 200 });
  app.close();
});

test('API-3: five 429s in a row: the job fails and the next job still waits', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const api = app.get('arenaAPI');
  const times = [];
  app.window.fetch = () => {
    times.push(clock.now());
    const status = times.length <= 5 ? 429 : 204;
    return Promise.resolve(new Response(status === 204 ? null : '{}', { status }));
  };
  const first = api.deleteConnection(1).catch((e) => e);
  const second = api.deleteConnection(2).catch((e) => e);
  await clock.run(Promise.all([first, second]));
  assert.equal((await first).status, 429);
  assert.equal(await second, undefined);
  assert.equal(times.length, 6);
  assert.ok(times[5] - times[4] >= 30000, `next job waited ${times[5] - times[4]} ms`);
  app.close();
});

test('API-4: S3 uploads time out after 10 minutes and say so, distinct from cancel and network errors', async () => {
  const app = loadApp();
  const api = app.get('arenaAPI');
  let xhr;
  app.window.XMLHttpRequest = class {
    constructor() { xhr = this; this.upload = {}; this.headers = {}; this.timeout = 0; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(body) { this.body = body; }
    abort() { this.onabort?.(); }
  };
  await fc.assert(fc.asyncProperty(
    fc.record({ key: fc.string({ minLength: 1, maxLength: 20 }), content_type: fc.option(fc.constantFrom('image/png', 'application/pdf'), { nil: undefined }) }),
    fc.constantFrom('timeout', 'abort', 'error', 'signal'),
    async (target, ending) => {
      const controller = new AbortController();
      const upload = api.uploadToPresignedUrl({ upload_url: 'https://s3.test/u', ...target }, { type: 'image/png', size: 3 }, null, controller.signal);
      assert.equal(xhr.timeout, 10 * 60 * 1000);
      if (ending === 'timeout') xhr.ontimeout();
      else if (ending === 'abort') xhr.abort();
      else if (ending === 'signal') controller.abort();
      else xhr.onerror();
      const error = await upload.then(() => null, (e) => e);
      assert.ok(error);
      assert.equal(Boolean(error.timeout), ending === 'timeout');
      assert.equal(Boolean(error.cancelled), ending === 'abort' || ending === 'signal');
    }), { numRuns: 100 });
  app.close();
});

test('API-5: channel pages load at most 4 at a time and come back in page order', async () => {
  const app = loadApp();
  quietConsole(app.window);
  const clock = installClock(app.window);
  const api = app.get('arenaAPI');
  const scenario = fc.integer({ min: 1, max: 40 }).chain((pages) => fc.record({
    pages: fc.constant(pages),
    per: fc.integer({ min: 1, max: 5 }),
    latency: fc.array(fc.nat(50), { minLength: pages, maxLength: pages }),
    fail: fc.array(fc.boolean(), { minLength: pages, maxLength: pages }),
  }));
  await fc.assert(fc.asyncProperty(scenario, async ({ pages, per, latency, fail }) => {
    fail[0] = false; // page 1 decides the page count; its failure fails the load
    let inFlight = 0;
    let maxInFlight = 0;
    let page1Done = false;
    const items = (p) => Array.from({ length: per }, (_, i) => ({ id: p * 1000 + i, type: 'Text', title: `${p}.${i}` }));
    app.window.fetch = (url) => {
      const p = Number(new URL(url).searchParams.get('page'));
      if (p > 1) assert.ok(page1Done, 'other pages wait for page 1');
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => app.window.setTimeout(() => {
        inFlight -= 1;
        if (p === 1) page1Done = true;
        resolve(fail[p - 1]
          ? new Response('{"error":"boom"}', { status: 500 })
          : new Response(JSON.stringify({ data: items(p), meta: { current_page: p, per_page: per, total_pages: pages, total_count: pages * per } }), { status: 200 }));
      }, latency[p - 1]));
    };
    const loadedSeen = [];
    const pagesSeen = [];
    const result = await clock.run(api.getAllChannelContents('c', {
      per,
      onPageLoaded: (info) => { loadedSeen.push(info.loaded); pagesSeen.push(info.page); },
    }));
    assert.ok(maxInFlight <= 4, `max in flight ${maxInFlight}`);
    const okPages = Array.from({ length: pages }, (_, i) => i + 1).filter((p) => !fail[p - 1]);
    assert.deepEqual(plain(result.data.map((b) => b.id)), okPages.flatMap((p) => items(p).map((b) => b.id)));
    assert.equal(result.pageErrors.length, pages - okPages.length);
    assert.deepEqual([...pagesSeen].sort((a, b) => a - b), okPages, 'onPageLoaded once per loaded page');
    loadedSeen.forEach((n, i) => i && assert.ok(n > loadedSeen[i - 1], 'loaded only grows'));
  }), { numRuns: 150 });
  app.close();
});

test('API-6: a channel with a failed page is not cached and says so', async () => {
  const arena = createFakeArena();
  arena.seedChannel('big', 250, { kinds: ['Text'] });
  const app = loadApp({ arena });
  quietConsole(app.window);
  const toasts = [];
  app.window.showToast = (options) => toasts.push(options.message);
  // Page 3 of the contents answers 500 (not retried).
  app.window.fetch = (url, init) => (/\/contents\?/.test(url) && new URL(url).searchParams.get('page') === '3'
    ? Promise.resolve(new Response('{"error":"boom"}', { status: 500 }))
    : arena.fetch(url, init));
  await app.get('updateChannel')('big');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(toasts.some((m) => /didn't load/.test(m)), `toast: ${toasts}`);
  assert.ok(!(await app.get('arenaDB').getChannel('big')), 'no cached copy');
  assert.equal(app.get('STATE.allFetchedBlocks.length'), 200, 'pages 1 and 2 shown');
  // The next visit asks the API again.
  app.window.fetch = arena.fetch;
  const before = arena.log.filter((r) => r.path.endsWith('/contents')).length;
  await app.get('updateChannel')('big');
  assert.ok(arena.log.filter((r) => r.path.endsWith('/contents')).length > before, 'loaded from the API again');
  app.close();
});

test('API-7: "your channels" asks for the most recently updated first and returns them newest first', async () => {
  const app = loadApp();
  const api = app.get('arenaAPI');
  const sortChannelsByUpdated = app.get('sortChannelsByUpdated');
  const iso = fc.integer({ min: Date.UTC(2015, 0, 1), max: Date.UTC(2027, 0, 1) }).map((t) => new Date(t).toISOString());
  await fc.assert(fc.asyncProperty(fc.array(iso, { maxLength: 120 }), async (dates) => {
    let requested;
    app.window.fetch = async (url) => {
      requested = new URL(url);
      const data = dates.map((d, i) => ({ id: i + 1, type: 'Channel', slug: `c${i}`, title: `c${i}`, updated_at: d }));
      return new Response(JSON.stringify({ data, meta: { current_page: 1, per_page: 100, total_pages: 1, total_count: dates.length } }), { status: 200 });
    };
    const result = await api.getUserChannelsPage('lok', 1, 100);
    assert.equal(requested.searchParams.get('sort'), 'updated_at_desc');
    assert.equal(requested.searchParams.get('type'), 'Channel');
    const got = plain(result.data.map((c) => c.updatedAt));
    assert.deepEqual(got, [...dates].sort().reverse());
    const resorted = plain(sortChannelsByUpdated(dates.map((d) => ({ updatedAt: d }))).map((c) => c.updatedAt));
    assert.deepEqual(resorted, [...dates].sort().reverse());
  }), { numRuns: 100 });
  // Against the fake server: page 1 holds the most recently updated channels.
  const arena = createFakeArena();
  for (let i = 0; i < 150; i += 1) arena.addChannel({ slug: `c${i}`, owner: 'lok' });
  app.window.fetch = arena.fetch;
  const page = await api.getUserChannelsPage('lok', 1, 100);
  assert.equal(arena.log.at(-1).query.sort, 'updated_at_desc');
  assert.equal(page.data.length, 100);
  app.close();
});

test('API-8: channel contents default to position_asc', async () => {
  const arena = createFakeArena();
  arena.seedChannel('c', 5);
  const app = loadApp({ arena });
  quietConsole(app.window);
  const api = app.get('arenaAPI');
  await api.getChannelContentsPage('c');
  await api.getAllChannelContents('c');
  await api.getAllChannelContents('c', { per: 2 });
  const contents = arena.log.filter((r) => r.path.endsWith('/contents'));
  assert.ok(contents.length >= 3);
  contents.forEach((r) => assert.equal(r.query.sort, 'position_asc'));
  // And the canvas load asks for the same order.
  arena.log.length = 0;
  app.window.showToast = () => {};
  await app.get('updateChannel')('c');
  const canvas = arena.log.filter((r) => r.path.endsWith('/contents'));
  assert.ok(canvas.length >= 1);
  canvas.forEach((r) => assert.equal(r.query.sort, 'position_asc'));
  app.close();
});

test('API-8: a cached channel is served only when its cacheVersion matches', async () => {
  const app = loadApp();
  const db = app.get('arenaDB');
  const CONFIG = app.get('CONFIG');
  await db.ready;
  const version = fc.oneof(fc.constant(CONFIG.cacheSchemaVersion), fc.constantFrom(undefined, null, 'arena-v1', 'arena-v3', ''), fc.string());
  await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z]{1,8}$/), version, async (slug, cacheVersion) => {
    await db.run('channels', 'readwrite', (tx) => {
      tx.objectStore('channels').put({ slug, data: [], order: [], timestamp: 1, ...(cacheVersion === undefined ? {} : { cacheVersion }) });
    });
    const got = await db.getChannel(slug);
    if (cacheVersion === CONFIG.cacheSchemaVersion) assert.equal(got.slug, slug);
    else assert.equal(got, null);
  }), { numRuns: 100 });
  app.close();
});

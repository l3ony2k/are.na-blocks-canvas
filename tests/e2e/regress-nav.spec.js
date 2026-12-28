// Regression tests for fixed bugs that need a real browser: the theme toggle
// in flow mode (NAV-6), and the security fixes whose failure only shows in a
// real HTML parser / with the CSP served (SEC-2, SEC-3, SEC-4). Named after
// the bug ids in the bug catalogue; the Node side is in
// tests/unit/regress-sec-api.test.js and tests/unit/regress-db-nav.test.js.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { test, expect } from './fixtures.js';

// Hold channel contents requests until `release()`.
async function holdContents(page) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route(/api\.are\.na\/v3\/channels\/[^/]+\/contents/, async (route) => {
    await gate;
    await route.fallback();
  });
  return release;
}

test('NAV-6: toggling the theme in flow mode while the channel still loads does not throw', async ({ page, arena }) => {
  arena.seedChannel('c', 12);
  await page.addInitScript(() => localStorage.setItem('layoutMode', 'flow'));
  const release = await holdContents(page);
  await page.goto('/#c');
  await page.waitForFunction(() => typeof STATE === 'object' && STATE.flow == null);
  // Flow picked mid-load: the mode is flow, its state doesn't exist yet.
  await page.evaluate(() => { STATE.layoutMode = 'flow'; });
  for (const theme of ['light', 'dark', 'system']) {
    await page.evaluate((t) => document.querySelector(`#theme-menu [data-set-theme="${t}"]`).click(), theme);
  }
  await page.evaluate(() => document.querySelector('#theme-menu [data-set-color="warm"]').click());
  // The system theme changing does the same through its listener.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  release();
  await expect(page.locator('body')).toHaveClass(/flow-mode/);
  // And once flow exists, a change still works.
  await page.evaluate(() => document.querySelector('#theme-menu [data-set-theme="dark"]').click());
  // The fixture fails the test on any uncaught page error.
});

const PAYLOAD = '<img src=x onerror="window.__pwned=(window.__pwned||0)+1">';

test('SEC-2: titles and HTML text never run script on the canvas, in flow, or through apiHtmlToText', async ({ page, arena }) => {
  const raw = arena.addChannel({ slug: 'evil' });
  const text = arena.addBlock('Text', {
    title: PAYLOAD,
    content: { markdown: '', html: `${PAYLOAD}<a href="javascript:window.__pwned=1">x</a>`, plain: '' },
  });
  const titled = arena.addBlock('Text', { title: PAYLOAD, content: null });
  const link = arena.addBlock('Link', { title: PAYLOAD, source: { url: 'https://example.test', title: PAYLOAD } });
  [text, titled, link].forEach((b) => arena.connect(raw.id, b.id));

  await page.goto('/#evil');
  await expect(page.locator('.block')).toHaveCount(3);
  await page.evaluate((payload) => {
    apiHtmlToText(payload);
    apiHtmlToText(`<svg><image href=x onerror="window.__pwned=1"></image></svg>`);
  }, PAYLOAD);
  // Flow draws text from the same fields.
  await page.evaluate(() => localStorage.setItem('layoutMode', 'flow'));
  await page.reload();
  await expect(page.locator('body')).toHaveClass(/flow-mode/);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
});

// The same HTML grammar as the Node test, checked with Chromium's parser.
const TAGS = ['p', 'a', 'img', 'b', 'div', 'span', 'table', 'noscript', 'script', 'style', 'iframe', 'object',
  'embed', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'mi',
  'template', 'frameset', 'image', 'use'];
const ATTRS = ['onclick', 'onerror', 'OnLoad', 'style', 'href', 'HREF', 'src', 'xlink:href', 'action', 'srcdoc',
  'formaction', 'title', 'target', 'rel'];
const URLS = ['javascript:window.__pwned=1', 'JaVaScRiPt:window.__pwned=1', 'java\tscript:x', '\u0001javascript:x',
  '  javascript:x', '&#106;avascript:x', 'java&#x09;script:x', 'vbscript:x',
  'data:text/html,<script>window.__pwned=1</script>', 'DATA:text/html,x', 'data:image/png;base64,AAAA',
  'https://are.na/x', '/relative', '#frag'];
const attribute = fc.tuple(fc.constantFrom(...ATTRS), fc.oneof(fc.constantFrom(...URLS), fc.string({ maxLength: 8 })))
  .map(([name, value]) => `${name}="${value.replace(/"/g, '&quot;')}"`);
const { node } = fc.letrec((tie) => ({
  node: fc.oneof({ depthSize: 'small' }, fc.string({ maxLength: 8 }), fc.constant(PAYLOAD), tie('element')),
  element: fc.tuple(fc.constantFrom(...TAGS), fc.array(attribute, { maxLength: 3 }), fc.array(tie('node'), { maxLength: 3 }))
    .map(([tag, attrs, children]) => `<${tag}${attrs.map((a) => ` ${a}`).join('')}>${children.join('')}</${tag}>`),
}));
const corpus = [
  ...fc.sample(fc.array(node, { maxLength: 4 }).map((parts) => parts.join('')), { numRuns: 400, seed: 42 }),
  ...fc.sample(fc.array(node, { maxLength: 4 }).map((parts) => parts.join('')), 200),
  // Known mutation-XSS shapes.
  '<noscript><p title="</noscript><img src=x onerror=window.__pwned=1>">',
  '<svg></p><style><a id="</style><img src=1 onerror=window.__pwned=1>">',
  '<math><mtext><table><mglyph><style><img src=x onerror=window.__pwned=1>',
  '<form><math><mtext></form><form><mglyph><style></math><img src onerror=window.__pwned=1>',
  '<template><img src=x onerror=window.__pwned=1></template>',
];

test('SEC-3: sanitizeApiHtml output is safe in Chromium, also after a serialize/parse round trip', async ({ page }) => {
  await page.goto('/#nothing-here');
  await page.waitForFunction(() => typeof sanitizeApiHtml === 'function');
  const problems = await page.evaluate((inputs) => {
    const BLOCKED = 'script, style, iframe, object, embed, link, meta, base, form, input, button, textarea, select, frame, frameset, svg, math, template';
    const bad = [];
    const check = (body, input) => {
      if (body.querySelector(BLOCKED)) bad.push([input, 'blocked element', body.innerHTML]);
      for (const el of body.querySelectorAll('*')) {
        for (const { name, value } of [...el.attributes]) {
          const lower = name.toLowerCase();
          if (lower.startsWith('on') || ['style', 'srcdoc', 'formaction'].includes(lower)) bad.push([input, name, body.innerHTML]);
          if (['href', 'src', 'xlink:href', 'action'].includes(lower)) {
            const v = value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
            if (/^(javascript|vbscript|data):/.test(v) && !v.startsWith('data:image/')) bad.push([input, `${name}=${value}`, body.innerHTML]);
          }
        }
        if (el.tagName === 'A' && el.hasAttribute('href') && (el.target !== '_blank' || el.rel !== 'noopener noreferrer')) bad.push([input, 'link target/rel', body.innerHTML]);
      }
    };
    const host = document.createElement('div');
    document.body.append(host);
    for (const input of inputs) {
      const once = sanitizeApiHtml(input);
      check(once, input);
      check(sanitizeApiHtml(once.innerHTML), `${input} (round trip)`);
      setApiHtml(host, input); // live in the page, so handlers would fire
    }
    return bad.slice(0, 5);
  }, corpus);
  expect(problems).toEqual([]);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
});

test('SEC-4: with the CSP from _headers served, the app runs in canvas, flow and File mode without violations', async ({ page, arena }) => {
  const headers = readFileSync(new URL('../../_headers', import.meta.url), 'utf8');
  const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)[1].trim();
  await page.route('http://127.0.0.1:4173/**', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__violations.push(`${event.violatedDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}`);
    });
  });
  arena.seedChannel('c', 9);
  await page.goto('/#c');
  await expect(page.locator('.block')).toHaveCount(9);
  for (const mode of ['flow', 'file']) {
    await page.evaluate((m) => localStorage.setItem('layoutMode', m), mode);
    await page.reload();
    await page.waitForTimeout(400);
  }
  await page.evaluate(() => document.querySelector('#theme-menu [data-set-theme="dark"]').click());
  expect(await page.evaluate(() => window.__violations)).toEqual([]);
  // Control: the policy really is in force, an injected handler is blocked.
  await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<img src="x" onerror="window.__pwned=1">'); });
  await expect.poll(() => page.evaluate(() => window.__violations.length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
});

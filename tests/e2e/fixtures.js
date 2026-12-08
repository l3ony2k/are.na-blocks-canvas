// Every page talks to an in-memory Are.na (tests/fake-arena.js) instead of
// the real one; images come back as a 1×1 PNG and analytics is blocked.
import { test as base, expect } from '@playwright/test';
import { createFakeArena } from '../fake-arena.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

export const test = base.extend({
  arena: async ({}, use) => {
    await use(createFakeArena({ me: 'tester', token: 'tok' }));
  },
  page: async ({ page, arena }, use) => {
    if (!arena.users.has('tester')) arena.addUser('tester', { name: 'Tester' });
    await page.route('https://api.are.na/**', async (route) => {
      const request = route.request();
      const res = arena.handle(request.method(), request.url(), request.postData(), request.headers());
      await route.fulfill({ status: res.status, headers: { ...res.headers, 'access-control-allow-origin': '*' }, body: res.body });
    });
    await page.route(/images\.test|s3\.amazonaws/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
    await page.route(/stats\.130170\.xyz/, (route) => route.abort());
    page.on('pageerror', (error) => { page.__errors = (page.__errors || []).concat(error); });
    await use(page);
    expect(page.__errors || [], 'uncaught page errors').toEqual([]);
  },
});

// Log in before the app starts (token + cached user, as account.js keeps them).
export async function login(page) {
  await page.addInitScript(() => {
    localStorage.setItem('arenaAccessToken', 'tok');
  });
}

export { expect };

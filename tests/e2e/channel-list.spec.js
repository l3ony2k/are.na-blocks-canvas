// The top bar's channel dropdown and a pane's channel suggestions share one
// list renderer: groups, filtering, the current channel left out of "recent",
// and a click opening the channel.
import { test, expect, login } from './fixtures.js';

test('top bar dropdown: your channels and recent, filtered, current left out, click opens', async ({ page, arena }) => {
  arena.seedChannel('alpha', 2, { kinds: ['Text'], owner: 'tester', title: 'Alpha things' });
  arena.seedChannel('beta', 2, { kinds: ['Text'], owner: 'tester', title: 'Beta things' });
  await login(page);
  await page.goto('/#alpha');
  await expect(page.locator('.block')).toHaveCount(2);
  await page.goto('/#beta');
  await expect(page.locator('.block')).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => isLoggedIn())).toBe(true);

  await page.getByRole('button', { name: 'Change channel' }).click();
  await expect(page.locator('#channel-slug-input')).toBeFocused();
  const dropdown = page.locator('#channel-dropdown');
  await expect(dropdown.locator('.channel-dropdown-header')).toHaveText(['your channels', 'following', 'recent']);
  const recent = dropdown.locator('.channel-dropdown-item[data-slug]');
  await expect(dropdown.locator('.channel-dropdown-item[data-slug="alpha"]').first()).toBeVisible();
  // "recent" lists alpha but not beta, the channel on screen.
  const recentSlugs = await page.evaluate(() => {
    const out = []; let inRecent = false;
    for (const el of document.querySelectorAll('#channel-dropdown > *')) {
      if (el.classList.contains('channel-dropdown-header')) inRecent = el.textContent === 'recent';
      else if (inRecent && el.dataset.slug) out.push(el.dataset.slug);
    }
    return out;
  });
  expect(recentSlugs).toContain('alpha');
  expect(recentSlugs).not.toContain('beta');
  expect(await recent.count()).toBeGreaterThan(0);

  await page.locator('#channel-slug-input').fill('alp');
  await expect(dropdown.locator('.channel-dropdown-item[data-slug="beta"]')).toHaveCount(0);
  await expect(dropdown.locator('.channel-dropdown-item[data-slug="alpha"]').first()).toBeVisible();
  await page.locator('#channel-slug-input').fill('zzz');
  await expect(dropdown.locator('.channel-dropdown-hint').first()).toHaveText('no matches');

  await page.locator('#channel-slug-input').fill('alp');
  await dropdown.locator('.channel-dropdown-item[data-slug="alpha"]').first().click();
  await expect(page).toHaveURL(/#alpha$/);
  await expect(dropdown).toBeHidden();
});

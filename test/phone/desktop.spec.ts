// The desktop page at 1440 px is the page it was before the phone shell: no tab bar, the header with its gauges and
// Talk button, every section shown, the routines beside the main column. Resizing to phone width and back switches
// the shell on and puts everything back.
import { expect, test } from './seed.ts';

test('at 1440 px the desktop page is unchanged by the phone shell', async ({ page, cockpit }) => {
  await page.goto(cockpit.base);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
  expect(await page.evaluate(() => document.body.classList.contains('phone'))).toBe(false);
  expect(await page.evaluate(() => document.body.dataset.tab)).toBeUndefined();
  await expect(page.locator('#tabbar')).toBeHidden();
  await expect(page.locator('#live')).toBeHidden();
  await expect(page.locator('.artlink')).toBeHidden();
  await expect(page.locator('header #gauges')).toBeVisible();
  await expect(page.locator('#talkBtn')).toBeVisible();
  for (const s of ['#asks', '#todoInput', '#tlist', '#routines']) await expect(page.locator(s)).toBeVisible();
  const main = await page.locator('main').boundingBox(), aside = await page.locator('aside').boundingBox();
  expect(aside!.x).toBeGreaterThan(main!.x + main!.width - 1);
  // The open call as before: its buttons and reply box in the card, the key hints, Enter sends.
  expect(await page.locator('.card .opts').evaluate(e => getComputedStyle(e).position)).toBe('static');
  await expect(page.locator('.card .say textarea')).toBeVisible();
  await expect(page.locator('.card .replyb')).toBeHidden();
  await expect(page.locator('.card .reply-h')).toBeHidden();
  await expect(page.locator('.card .opt.primary kbd')).toBeVisible();
  await expect(page.locator('.card .hint')).toHaveText('Enter sends, Shift+Enter is a new line. Goes to orch as your words for D-7.');
  await page.screenshot({ path: 'test-results/phone/desktop-1440.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#tabbar')).toBeVisible();
  await expect(page.locator('aside #gauges')).toBeAttached();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('#tabbar')).toBeHidden();
  await expect(page.locator('header #gauges')).toBeVisible();
  for (const s of ['#asks', '#todoInput', '#tlist', '#routines']) await expect(page.locator(s)).toBeVisible();
});

test('a Talk opened on desktop stays a docked panel and takes the focus', async ({ page, cockpit }) => {
  await page.goto(cockpit.base);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
  await page.locator('#talkBtn').click();
  await expect(page.locator('#talk')).toBeVisible();
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('tkInput');
  expect(new URL(page.url()).hash).toBe('');
});

test('a to-do on desktop is the row it was: grip and × shown, a click unfolds it in place, no page', async ({ page, cockpit }) => {
  await page.goto(cockpit.base);
  const r = page.locator('#todos .todo[data-key="T-1"]');
  await expect(r).toBeVisible();
  await expect(r.locator('.tgrip')).toBeVisible();
  await expect(page.locator('#todoInput')).toHaveAttribute('placeholder', 'Write it down, Enter adds');
  await expect(r.locator('.x')).toBeVisible();
  await r.locator('.tt').click();
  await expect(r).toHaveClass(/open/);
  await expect(r).not.toHaveClass(/page/);
  await expect(r.locator('.tfold')).toContainText('Alex asked on 17.12.');
  await expect(page.locator('#todos .todo')).toHaveCount(3);
  await expect(page.locator('#todoBack')).toBeHidden();
  expect(new URL(page.url()).hash).toBe('');
  await r.locator('.tt').click();
  await expect(r).not.toHaveClass(/open/);
});

test('a topic on desktop is the row it was: × shown, a click unfolds its deep dive in place; no pills, page, Close or fold', async ({ page, cockpit }) => {
  await page.goto(cockpit.base);
  const r = page.locator('#tlist .topic[data-key="alpha"]');
  await expect(r).toBeVisible();
  await expect(r.locator('.x')).toBeVisible();
  await expect(r.locator('.tclose')).toHaveCount(0);
  await expect(page.locator('#tpills')).toBeHidden();
  await expect(page.locator('[data-shipfold]')).toHaveCount(0);
  await r.locator('.tbtn').click();
  await expect(r).toHaveClass(/open/);
  await expect(r.locator('.deep textarea[data-tell]')).toBeVisible();
  await expect(page.locator('#tpage')).toBeHidden();
  expect(new URL(page.url()).hash).toBe('');
  // A worker's square still opens its topic in place (the sheet is the phone's).
  await page.locator('.cell[data-worker="w-alpha"]').click();
  await expect(page.locator('#wsheet')).toBeHidden();
});

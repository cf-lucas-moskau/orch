// What must never go wrong on the phone (PR 2 review round 1): a pull never reloads the page or loses a draft, never
// starts from a to-do being dragged; a hung poll shows stale; the Talk badge follows orch while Talk is closed, and a
// reply that grows after it was read is unread again; a cockpit restarted on new code reloads the page once, drafts kept.
import { appendFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, pull, seed, test } from './seed.ts';

const tab = (page: Page, name: string) => page.locator(`#tabbar [data-go="${name}"]`);
const ready = (page: Page) => expect(page.locator('#headline')).not.toHaveText('Loading…');
// A mark on the window: gone after any reload.
const mark = (page: Page) => page.evaluate(() => { (window as any).__kept = 1; });
const kept = (page: Page) => page.evaluate(() => (window as any).__kept === 1);
// The page's own forced fetches (a pull, a refresh) carry no ?rev; the 5 s poll does.
function forced(page: Page) {
  const seen: string[] = [];
  page.on('request', r => { if (/\/api\/cockpit$/.test(r.url())) seen.push(r.url()); });
  return seen;
}
// A line of orch's transcript, as Claude Code writes it.
const line = (c: Cockpit, o: object) => appendFileSync(c.transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`);
const says = (c: Cockpit, text: string) => line(c, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('a to-do lifted by a long press and dragged down never pulls to refresh, nor does a pull while one is lifted', async ({ page, cockpit }) => {
  await page.goto(cockpit.base); await ready(page);
  await tab(page, 'todos').tap();
  await mark(page);
  const seen = forced(page);
  // One finger: down on the first row at the top of the page (touch and pointer events, as a phone sends both), held
  // until the row lifts, then 300 px down and up.
  const finger = (type: string, y: number) => page.evaluate(({ type, y }) => {
    const el = document.querySelector('#todos .todo .tt')!, x = el.getBoundingClientRect().left + 30;
    if (type.startsWith('touch')) {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ identifier: 5, target: el, clientX: x, clientY: y }] });
      el.dispatchEvent(e);
    } else el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 5, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y }));
  }, { type, y });
  const y0 = (await page.locator('#todos .todo .tt').first().boundingBox())!.y + 10;
  await page.evaluate(() => scrollTo(0, 0));
  await finger('touchstart', y0); await finger('pointerdown', y0);
  await page.waitForTimeout(500);
  await expect(page.locator('#todos .todo.lifted')).toHaveCount(1);
  for (let i = 1; i <= 6; i++) { await finger('pointermove', y0 + i * 50); await finger('touchmove', y0 + i * 50); }
  await expect(page.locator('#ptr')).toHaveText('');
  // Back up to where it started before letting go, so no move is saved (a saved move fetches the board, a pull would too).
  for (let i = 5; i >= 0; i--) { await finger('pointermove', y0 + i * 50); await finger('touchmove', y0 + i * 50); }
  await finger('pointerup', y0); await finger('touchend', y0);
  // While a row is lifted, a pull from elsewhere on the page does nothing either.
  await finger('touchstart', y0); await finger('pointerdown', y0);
  await page.waitForTimeout(500);
  await pull(page, 300);
  await finger('pointerup', y0); await finger('touchend', y0);
  await page.waitForTimeout(500);
  expect(seen).toHaveLength(0);
  expect(await kept(page)).toBe(true);
  await expect(page.locator('#ptr')).toHaveText('');
  await expect(page.locator('#todos .todo.lifted')).toHaveCount(0);
});

test('a long pull refreshes in place: no reload, and a reply draft stays in its box', async ({ page, cockpit }) => {
  await page.goto(cockpit.base); await ready(page);
  const box = page.locator('textarea[data-say]').first();
  await page.locator('.card .replyb').tap();
  await box.fill('reboot tonight, not now');
  await page.locator('.card [data-replyx]').tap();
  await page.evaluate(() => scrollTo(0, 0));
  await mark(page);
  const seen = forced(page);
  await pull(page, 400);
  await expect.poll(() => seen.length).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(await kept(page)).toBe(true);
  await expect(box).toHaveValue('reboot tonight, not now');
});

test('a poll that hangs turns the live state stale; it goes live again once the poll answers', async ({ page, cockpit }) => {
  await page.goto(cockpit.base); await ready(page);
  await expect(page.locator('#live')).toHaveText('live');
  await page.route('**/api/cockpit**', () => { /* never answered */ });
  await expect(page.locator('#live')).toHaveClass(/stale/, { timeout: 20_000 });
  await expect(page.locator('#live')).toHaveText(/^updated \d+ s ago$/);
  await page.unroute('**/api/cockpit**');
  await expect(page.locator('#live')).toHaveText('live', { timeout: 15_000 });
});

test.describe('the Talk badge', () => {
  let c: Cockpit;
  test.beforeEach(async () => { c = await startCockpit({ seed }); });
  test.afterEach(() => c.stop());

  test('a new reply from orch lights it while Talk is closed', async ({ page }) => {
    await page.goto(c.base); await ready(page);
    await tab(page, 'talk').tap();
    await expect(page.locator('#bd-talk')).toBeHidden();
    await page.locator('#tkClose').tap();
    line(c, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Cockpit: Lucas wrote: "And the helmets?"' } });
    says(c, 'The helmets go next, after the shields.');
    line(c, { type: 'system', subtype: 'turn_duration' });
    await expect(page.locator('#bd-talk')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#talk')).toBeHidden();
  });

  test('a reply read while orch was still writing it is unread again once it says more', async ({ page }) => {
    line(c, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'Cockpit: Lucas wrote: "Status of the deploy?"' } });
    says(c, 'Deploying now.');
    await page.goto(c.base); await ready(page);
    await tab(page, 'talk').tap();
    await expect(page.locator('#tkList')).toContainText('Deploying now.');
    await page.locator('#tkClose').tap();
    await expect(page.locator('#bd-talk')).toBeHidden();
    says(c, 'Deployed and live; the shield shows in the shop.');
    line(c, { type: 'system', subtype: 'turn_duration' });
    await expect(page.locator('#bd-talk')).toBeVisible({ timeout: 20_000 });
  });
});

test('a cockpit restarted on new code reloads the page once, with the unsent drafts back in their boxes', async ({ page, cockpit }) => {
  await page.goto(cockpit.base); await ready(page);
  const box = page.locator('textarea[data-say]').first();
  await page.locator('.card .replyb').tap();
  await box.fill('ship it after lunch');
  await page.locator('.card [data-replyx]').tap();
  await tab(page, 'todos').tap();
  await page.locator('#todoInput').fill('call the bank');
  await page.locator('#todoInput').blur();
  await mark(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  // The server now answers as a newer version than this page.
  await page.route('**/api/cockpit**', async route => {
    const r = await route.fetch();
    route.fulfill({ response: r, json: { ...(await r.json()), version: 'newer000000' } });
  });
  await expect.poll(() => loads, { timeout: 15_000 }).toBe(1);
  await ready(page);
  expect(await kept(page)).toBe(false);
  await expect(page.locator('textarea[data-say]').first()).toHaveValue('ship it after lunch');
  await expect(page.locator('#todoInput')).toHaveValue('call the bank');
  // Once per version: the page does not reload again while the server keeps naming it.
  await page.waitForTimeout(7_000);
  expect(loads).toBe(1);
  await expect(page.locator('#live')).toHaveText('live');
});

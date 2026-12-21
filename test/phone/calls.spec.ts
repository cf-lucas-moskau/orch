// Calls on the phone (PR 3): the open call's buttons in a bar above the tab bar, a tap answers with a toast that
// holds as long as the server does and can be undone, a long press shows what orch will get, a call row swipes left
// for Later, Reply opens the reply box as a sheet where Return is a new line. Each test has its own cockpit, holding
// answers 6 s as the live one does, so what one test answers never shows in another.
import type { Page } from '@playwright/test';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test, touchDrag } from './seed.ts';

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed, holdMs: 6000 });
  await page.goto(c.base);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png` });
const bar = (page: Page) => page.locator('.card .opts');
const box = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;
const focused = (page: Page) => page.locator('.card .tag').first();
// A pointer as a finger: down on the element's middle; later up at (x, y) or where it went down, then the click a real
// finger's release brings, on the element it went down on (kept, even if the page has replaced it meanwhile).
async function down(page: Page, sel: string) {
  const b = await box(page, sel), x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.evaluate(({ sel, x, y }) => {
    const el = (window as any).__pressed = document.querySelector(sel)!;
    (window as any).__at = { x, y };
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0 }));
  }, { sel, x, y });
}
async function up(page: Page, upAt?: { x: number; y: number }) {
  await page.evaluate(upAt => {
    const el = (window as any).__pressed as HTMLElement, at = upAt ?? (window as any).__at;
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: at.x, clientY: at.y, button: 0 }));
    el.click();
  }, upAt);
}
async function press(page: Page, sel: string, ms: number, upAt?: { x: number; y: number }) {
  await down(page, sel);
  await page.waitForTimeout(ms);
  await up(page, upAt);
}

test('the open call\'s buttons sit in a bar above the tab bar: orch\'s pick first and filled, Later and Reply below, no key hints', async ({ page }) => {
  await expect(bar(page)).toBeVisible();
  const b = await box(page, '.card .opts'), tabs = await box(page, '#tabbar');
  expect(Math.round(b.y + b.height)).toBe(Math.round(tabs.y));
  const opts = await page.locator('.card .opt').evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, text: (e as HTMLElement).innerText.trim() }; }));
  // D-7 has three options: orch's pick across the bar, the two others side by side.
  expect(opts.map(o => o.text)).toEqual(['As orch says', 'Push now', 'Wait']);
  for (const o of opts) expect(o.h).toBeGreaterThanOrEqual(52);
  expect(opts[0].w).toBeGreaterThan(opts[1].w * 1.8);
  expect(Math.abs(opts[1].w - opts[2].w)).toBeLessThan(1);
  await expect(page.locator('.card .opt.primary')).toHaveJSProperty('innerText', 'As orch says');
  await expect(page.locator('.card .opts .later')).toBeVisible();
  await expect(page.locator('.card .opts .replyb')).toBeVisible();
  expect(await page.locator('kbd, .keys').evaluateAll(els => els.filter(e => e.getBoundingClientRect().width > 0).length)).toBe(0);
  await expect(page.locator('.card .say')).toBeHidden();
  // The page leaves room for the bar: the bottom of the content scrolls clear of it.
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  const last = await page.locator('#asks > *').last().boundingBox();
  expect(last!.y + last!.height).toBeLessThanOrEqual(b.y + 1);
  await page.evaluate(() => scrollTo(0, 0));
  await shot(page, 'calls-bar');
  // Not on another tab.
  await page.locator('#tabbar [data-go="todos"]').tap();
  await expect(bar(page)).toBeHidden();
});

test('a tap answers: a toast with the hold\'s ring and Undo above the bar, and Undo brings the call back', async ({ page }) => {
  await page.locator('.card .opt[data-pick="1"]').tap();
  const t = page.locator('#toast .toast.hold');
  await expect(t).toBeVisible();
  await expect(t).toContainText('Push now for D-7');
  await expect(t).toContainText(/in \d s/);
  await expect(t.locator('.ring .arc')).toBeAttached();
  // The next call took the bar, and the toast does not cover it.
  await expect(focused(page)).toHaveText('D-8');
  expect((await box(page, '#toast .toast')).y + (await box(page, '#toast .toast')).height).toBeLessThanOrEqual((await box(page, '.card .opts')).y);
  await shot(page, 'calls-toast');
  await t.locator('button').tap();
  await expect(t).toBeHidden();
  await expect(focused(page)).toHaveText('D-7');
  await page.waitForTimeout(6500);
  expect(c.prompts()).toBe('');
});

test('the toast goes when the hold ends, and the answer reaches orch', async ({ page }) => {
  await page.locator('.card .opt.primary').tap();
  await expect(page.locator('#toast .toast.hold')).toBeVisible();
  await expect(page.locator('#toast .toast.hold')).toBeHidden({ timeout: 10_000 });
  await expect.poll(() => c.prompts(), { timeout: 15_000 }).toContain('D-7');
});

test('a long press shows the words orch will get; let go elsewhere cancels, let go on it answers', async ({ page }) => {
  const pick = '.card .opt[data-pick="1"]';
  const away = await box(page, '#headline');
  await press(page, pick, 700, { x: away.x + 10, y: away.y + 10 });
  await expect(page.locator('#peek')).toBeHidden();
  await expect(page.locator('#toast .toast.hold')).toHaveCount(0);
  await expect(focused(page)).toHaveText('D-7');
  // Shown while held.
  await down(page, pick);
  await expect(page.locator('#peek')).toBeVisible();
  await expect(page.locator('#peek')).toContainText('D-7: option 1');
  await shot(page, 'calls-peek');
  await up(page);
  await expect(page.locator('#toast .toast.hold')).toContainText('Push now for D-7');
  // One answer, not two: the release answered and its click was swallowed.
  await expect(page.locator('.done')).toHaveCount(1);
});

test('a short press is a tap; a finger that moves first is a scroll and answers nothing', async ({ page }) => {
  const b = await box(page, '.card .opt.primary');
  await page.evaluate(({ x, y }) => {
    const el = document.querySelector('.card .opt.primary')!;
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: x, clientY: y }));
    el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: x, clientY: y - 40 }));
  }, { x: b.x + 20, y: b.y + 20 });
  await page.waitForTimeout(700);
  await expect(page.locator('#peek')).toBeHidden();
});

test('a call row swipes left for Later, with Undo; a short or upward swipe does nothing', async ({ page }) => {
  const row = '.ask .row[data-focus="D-8"]';
  await touchDrag(page, row, -40, 0);
  await page.waitForTimeout(300);
  await expect(page.locator(row)).not.toHaveClass(/laterd/);
  await touchDrag(page, row, -10, -60);
  await page.waitForTimeout(300);
  await expect(page.locator(row)).not.toHaveClass(/laterd/);
  await touchDrag(page, row, -140, 4);
  await expect(page.locator(row)).toHaveClass(/laterd/);
  await expect(page.locator('#toast')).toContainText('D-8 moved to Later.');
  // The swipe opened nothing: D-7 is still the open call.
  await expect(focused(page)).toHaveText('D-7');
  await page.locator('#toastAct').tap();
  await expect(page.locator('.ask .laterd')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('orch.later'))).toBe('[]');
});

test('Reply opens the reply box as a sheet: Return is a new line, Send sends, Close keeps the words', async ({ page }) => {
  await page.locator('.card .replyb').tap();
  const sheet = page.locator('.card .reply');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#sheetDim')).toBeVisible();
  expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset?.say)).toBe('D-7');
  await expect(page.locator('#tabbar')).toBeHidden();
  await page.keyboard.type('reboot tonight');
  await page.keyboard.press('Enter');
  await page.keyboard.type('not now');
  await expect(page.locator('.card [data-say]')).toHaveValue('reboot tonight\nnot now');
  await expect(page.locator('#toast .toast.hold')).toHaveCount(0);
  await shot(page, 'calls-reply');
  await page.locator('.card [data-replyx]').tap();
  await expect(sheet).toBeHidden();
  await expect(page.locator('#tabbar')).toBeVisible();
  await page.locator('.card .replyb').tap();
  await expect(page.locator('.card [data-say]')).toHaveValue('reboot tonight\nnot now');
  await page.locator('.card [data-send]').tap();
  await expect(page.locator('#toast .toast.hold')).toContainText('reboot tonight');
  await expect(sheet).toHaveCount(1);
  await expect(page.locator('body')).not.toHaveClass(/replying/);
  await expect(page.locator('#sheetDim')).toBeHidden();
});

test('the dim area closes the sheet', async ({ page }) => {
  await page.locator('.card .replyb').tap();
  await expect(page.locator('#sheetDim')).toBeVisible();
  await page.locator('#sheetDim').tap({ position: { x: 20, y: 40 } });
  await expect(page.locator('.card .reply')).toBeHidden();
});

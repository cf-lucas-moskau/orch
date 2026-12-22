// To-dos on the phone (PR 4): the capture box keeps the keyboard for the next line, the ring is a 44 pt target, a swipe
// right is done and left is drop (with Undo), a long press lifts a row to drag it, and a to-do opens as its own page
// with its own history entry. Each test has its own cockpit, so what one ticks or moves never shows in another.
import type { Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test, touchDrag } from './seed.ts';

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed });
  await page.goto(`${c.base}/#/todos`);
  await expect(page.locator('#todos .todo')).toHaveCount(3);
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png` });
const row = (id: string) => `#todos .todo[data-key="${id}"]`;
const ids = (page: Page) => page.locator('#todos .todo').evaluateAll(els => els.map(e => (e as HTMLElement).dataset.key));
// A finger held on the element, then moved by dy in steps, then let go (pointer events, as the desktop's drag reads).
async function holdAndDrag(page: Page, sel: string, holdMs: number, dy: number, beforeUp = 0) {
  const b = (await page.locator(sel).boundingBox())!, x = b.x + b.width / 2, y = b.y + b.height / 2;
  const fire = (type: string, py: number) => page.evaluate(({ type, x, py, sel }) => {
    const target = (window as any).__held ??= document.querySelector(sel);
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: x, clientY: py, button: 0 }));
  }, { type, x, py, sel });
  await page.evaluate(() => { (window as any).__held = null; });
  await fire('pointerdown', y);
  await page.waitForTimeout(holdMs);
  for (let i = 1; i <= 8; i++) { await fire('pointermove', y + (dy * i) / 8); await page.waitForTimeout(16); }
  await page.waitForTimeout(beforeUp);
  await fire('pointerup', y + dy);
}

test('capture: 50 pt at 16 px; Return adds, the box empties and keeps the keyboard for the next line', async ({ page }) => {
  const box = page.locator('#todoInput');
  expect((await box.boundingBox())!.height).toBeGreaterThanOrEqual(50);
  expect(await box.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
  await expect(box).toHaveAttribute('enterkeyhint', 'done');
  await expect(box).toHaveAttribute('placeholder', 'Write it down');
  await box.tap();
  await page.keyboard.type('Call the bank about the card');
  await page.keyboard.press('Enter');
  await expect(page.locator('#todos .todo')).toHaveCount(4);
  await expect(page.locator('#todos')).toContainText('Call the bank about the card');
  await expect(box).toHaveValue('');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('todoInput');
  await expect(page.locator('#tabbar')).toBeHidden();
  await shot(page, 'todos-capture');
});

test('the ring is a 44 pt target drawn at 24; a tap ticks it, Undo brings it back', async ({ page }) => {
  const tick = page.locator(`${row('T-2')} .tick`);
  const b = (await tick.boundingBox())!, s = (await tick.locator('span').boundingBox())!;
  expect([Math.round(b.width), Math.round(b.height)]).toEqual([44, 44]);
  expect([Math.round(s.width), Math.round(s.height)]).toEqual([24, 24]);
  await tick.tap();
  await expect(page.locator('#toast')).toContainText('Done: Confirm the meeting');
  await expect(page.locator(row('T-2'))).toHaveCount(0);
  await page.locator('#toastAct').tap();
  await expect(page.locator(row('T-2'))).toHaveCount(1);
});

test('no × on a row; a swipe right is done, left is drop, each with Undo; a short swipe does nothing', async ({ page }) => {
  await expect(page.locator('#todos .todo .x').first()).toBeHidden();
  await touchDrag(page, row('T-3'), 60, 2);
  await page.waitForTimeout(400);
  await expect(page.locator('#todos .todo')).toHaveCount(3);
  await expect(page.locator(row('T-3'))).not.toHaveClass(/swiping/);
  await touchDrag(page, row('T-3'), 260, 4);
  await expect(page.locator('#toast')).toContainText('Done: Send ITC a rough overview');
  await expect(page.locator(row('T-3'))).toHaveCount(0);
  await page.locator('#toastAct').tap();
  await expect(page.locator(row('T-3'))).toHaveCount(1);
  await touchDrag(page, row('T-2'), -260, 4);
  await expect(page.locator('#toast')).toContainText('Dropped: Confirm the meeting');
  await expect(page.locator(row('T-2'))).toHaveCount(0);
  // The swipes opened no page.
  expect(new URL(page.url()).hash).toBe('#/todos');
});

test('a swipe shows its action under the row while the finger is down', async ({ page }) => {
  const r = page.locator(row('T-3'));
  // Touch events by hand, the finger staying down (WebKit has no Touch constructor here: plain events with touches).
  const fire = (type: string, x: number) => page.evaluate(({ sel, type, x }) => {
    const el = document.querySelector(sel)!, y = el.getBoundingClientRect().top + 10;
    const e = new Event(type, { bubbles: true });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ identifier: 3, target: el, clientX: x, clientY: y }] });
    el.dispatchEvent(e);
  }, { sel: row('T-3'), type, x });
  await fire('touchstart', 40); await fire('touchmove', 70); await fire('touchmove', 110);
  await expect(r).toHaveClass(/swiping/);
  await expect(r).toHaveAttribute('data-label', 'Done');
  await expect(r).not.toHaveClass(/armed/);
  await shot(page, 'todos-swipe');
  await fire('touchend', 110);
  await expect(r).not.toHaveClass(/swiping/);
  await expect(page.locator('#todos .todo')).toHaveCount(3);
});

test('a long press lifts a row to drag it; the order is saved; let go where it started and nothing moves', async ({ page }) => {
  expect(await ids(page)).toEqual(['T-1', 'T-2', 'T-3']);
  const moves: string[] = [];
  page.on('request', r => { if (r.url().endsWith('/api/todo') && r.postData()?.includes('"move"')) moves.push(r.postData()!); });
  // Moving at once is a scroll: nothing lifts.
  await holdAndDrag(page, row('T-1'), 0, 140);
  await page.waitForTimeout(300);
  expect(moves).toHaveLength(0);
  // Held, then dragged below T-2.
  const h = (await page.locator(row('T-1')).boundingBox())!.height;
  await holdAndDrag(page, row('T-1'), 500, h * 1.3);
  await expect.poll(() => moves.length).toBe(1);
  await expect.poll(() => ids(page)).toEqual(['T-2', 'T-1', 'T-3']);
  await page.reload();
  await expect.poll(() => ids(page)).toEqual(['T-2', 'T-1', 'T-3']);
  // Held and let go where it started: no move.
  await holdAndDrag(page, row('T-3'), 500, 0);
  await page.waitForTimeout(500);
  expect(moves).toHaveLength(1);
  await expect(page.locator('.todo.lifted')).toHaveCount(0);
  // A drag opens no page.
  expect(new URL(page.url()).hash).toBe('#/todos');
});

test('a tap on a row opens its page: full text, context, next step, links and the box to orch, with its own history entry', async ({ page }) => {
  // A tap on the row's plain meta line, right of the ring, opens it (not the ring).
  const tm = (await page.locator(`${row('T-1')} .tm`).boundingBox())!;
  await page.touchscreen.tap(tm.x + 4, tm.y + 4);
  await expect(page).toHaveURL(/#\/todos\/T-1$/);
  await expect(page.locator('#todoBack')).toBeVisible();
  await expect(page.locator('#todos .todo:visible')).toHaveCount(1);
  await expect(page.locator('.tadd')).toBeHidden();
  const p = page.locator(row('T-1'));
  await expect(p).toHaveClass(/page/);
  await expect(p.locator('.tt span')).toHaveText('Answer Alex whether the infrastructure terms are in the contract');
  expect(await p.locator('.tt span').evaluate(e => getComputedStyle(e).whiteSpace)).toBe('normal');
  await expect(p.locator('.tfold')).toContainText('Alex asked on 17.12.');
  await expect(p.locator('.tnext')).toContainText('Read section 4');
  await expect(p.locator('.tlinks a')).toHaveText('Contract draft');
  await expect(p.locator('.x')).toBeVisible();
  const box = p.locator('textarea[data-todo]');
  expect(await box.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
  await shot(page, 'todos-page');
  // Return is a new line on the phone; nothing goes to orch.
  await box.tap();
  await page.keyboard.type('done by Friday');
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue('done by Friday\n');
  await box.blur();
  // Back goes to the list; forward to the page again; a reload keeps it.
  await page.goBack();
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(3);
  await expect(page.locator('#todoBack')).toBeHidden();
  await page.goForward();
  await expect(page.locator(row('T-1'))).toHaveClass(/page/);
  await page.reload();
  await expect(page.locator(row('T-1'))).toHaveClass(/page/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(1);
  // ‹ To-dos, and the To-dos tab, go back to the list.
  await page.locator('#todoBack button').tap();
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(3);
  await page.locator(`${row('T-2')} .tt`).tap();
  await expect(page).toHaveURL(/#\/todos\/T-2$/);
  await page.locator('#tabbar [data-go="todos"]').tap();
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(3);
});

test('ticking or dropping from the page closes it; another tab leaves it', async ({ page }) => {
  await page.locator(`${row('T-2')} .tt`).tap();
  await page.locator(`${row('T-2')} .tick`).tap();
  await expect(page.locator('#toast')).toContainText('Done: Confirm the meeting');
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(2);
  await page.locator(`${row('T-3')} .tt`).tap();
  await page.locator(`${row('T-3')} .x`).tap();
  await expect(page.locator('#toast')).toContainText('Dropped: Send ITC');
  await expect(page.locator('#todos .todo:visible')).toHaveCount(1);
  await page.locator(`${row('T-1')} .tt`).tap();
  await page.locator('#tabbar [data-go="topics"]').tap();
  await expect(page).toHaveURL(/#\/topics$/);
  await page.locator('#tabbar [data-go="todos"]').tap();
  await expect(page.locator('#todos .todo:visible')).toHaveCount(1);
  await expect(page.locator('#todoBack')).toBeHidden();
});

// Review round 1.
const addTodos = (n: number) => {
  for (let i = 10; i < 10 + n; i++) writeFileSync(join(c.dir, 'todos', `T-${i}.json`), JSON.stringify({ id: `T-${i}`, text: `Extra to-do number ${i} for a long list`, source: { kind: 'you' }, status: 'open', owner: 'lucas', links: [], created: '2026-12-01 09:00', updated: '2026-12-01 09:00' }));
};

test('‹ To-dos closes the page for good and puts the list back where it was scrolled', async ({ page }) => {
  addTodos(20);
  await page.reload();
  await expect(page.locator('#todos .todo')).toHaveCount(23);
  await page.evaluate(() => scrollTo(0, 400));
  await page.waitForTimeout(100);
  const at = await page.evaluate(() => scrollY);
  expect(at).toBeGreaterThan(300);
  const t = page.locator(row('T-20'));
  await page.touchscreen.tap(...await t.boundingBox().then(b => [b!.x + b!.width / 2, b!.y + 20] as [number, number]));
  await expect(page).toHaveURL(/#\/todos\/T-20$/);
  await page.locator('#todoBack button').tap();
  await expect(page).toHaveURL(/#\/todos$/);
  await page.waitForTimeout(800);
  await expect(page.locator('#todos .todo.page')).toHaveCount(0);
  await expect(page.locator('body')).not.toHaveClass(/todopage/);
  await expect(page.locator('#todos .todo:visible')).toHaveCount(23);
  expect(Math.abs(await page.evaluate(() => scrollY) - at)).toBeLessThan(4);
});

test('closing the page while its box has the keyboard brings the tab bar back', async ({ page }) => {
  await page.locator(`${row('T-1')} .tt`).tap();
  await page.locator(`${row('T-1')} textarea[data-todo]`).tap();
  await expect(page.locator('#tabbar')).toBeHidden();
  await page.locator('#todoBack button').tap();
  await expect(page.locator('body')).not.toHaveClass(/typing/);
  await expect(page.locator('#tabbar')).toBeVisible();
  // The same by the edge swipe (history back).
  await page.locator(`${row('T-1')} .tt`).tap();
  await page.locator(`${row('T-1')} textarea[data-todo]`).tap();
  await expect(page.locator('#tabbar')).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('body')).not.toHaveClass(/typing/);
  await expect(page.locator('#tabbar')).toBeVisible();
});

test('the links in an unfolded done to-do take their taps', async ({ page }) => {
  await page.locator(`${row('T-1')} .tick`).tap();
  await expect(page.locator(row('T-1'))).toHaveCount(0);
  await page.locator('#toast').evaluate(t => { t.innerHTML = ''; });
  await page.locator('.tdone-t').tap();
  const done = page.locator('#todoDone .todo').filter({ hasText: 'Answer Alex' });
  await done.locator('.tt').tap();
  const link = done.locator('.tlinks a');
  await expect(link).toHaveText('Contract draft');
  const b = (await link.boundingBox())!;
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('a')?.textContent, { x: b.x + b.width / 2, y: b.y + b.height / 2 })).toBe('Contract draft');
  const popup = page.waitForEvent('popup');
  await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  expect((await popup).url()).toContain('example.com/draft');
  await expect(done).toHaveClass(/open/);
});

test('the click a long-press drag\'s release brings opens nothing, however long the drag took', async ({ page }) => {
  await holdAndDrag(page, row('T-3'), 500, 0, 1200);
  // The click that follows the release, on the row it went down on.
  await page.evaluate(() => (window as any).__held.click());
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/#\/todos$/);
  await expect(page.locator('body')).not.toHaveClass(/todopage/);
  // A tap after that opens the page as ever.
  await page.locator(`${row('T-3')} .tt`).tap();
  await expect(page).toHaveURL(/#\/todos\/T-3$/);
});

test('turning from desktop to phone width shows the list even when the desktop board was folded', async ({ page }) => {
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator('body')).not.toHaveClass(/phone/);
  await page.locator('#todoMin').click();
  await expect(page.locator('#todoBody')).toBeHidden();
  await page.setViewportSize(size);
  await expect(page.locator('body')).toHaveClass(/phone/);
  await expect(page.locator('#todoBody')).toBeVisible();
  await expect(page.locator('#todos .todo:visible')).toHaveCount(3);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator('#todoBody')).toBeHidden();
});

test('a swipe whose row is rebuilt under the finger is disarmed and does nothing', async ({ page }) => {
  const fire = (type: string, x: number, on: string) => page.evaluate(({ type, x, on }) => {
    const el = on === 'held' ? (window as any).__swiped : ((window as any).__swiped = document.querySelector(on)!);
    const y = 300, e = new Event(type, { bubbles: true });
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [{ identifier: 4, target: el, clientX: x, clientY: y }] });
    (on === 'doc' ? document : el).dispatchEvent(e);
  }, { type, x, on });
  await fire('touchstart', 40, row('T-3'));
  for (const x of [80, 140, 220, 300]) await fire('touchmove', x, 'held');
  await expect(page.locator(row('T-3'))).toHaveClass(/armed/);
  // A poll brings a changed T-3: its row is rebuilt mid-swipe.
  const f = join(c.dir, 'todos', 'T-3.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), text: 'Send ITC a rough overview, now with dates' }));
  await expect(page.locator(row('T-3'))).toContainText('now with dates', { timeout: 15_000 });
  await expect(page.locator(row('T-3'))).not.toHaveClass(/armed|swiping/);
  // The finger goes on and lets go far right: nothing happens.
  await fire('touchmove', 320, 'doc');
  await fire('touchend', 320, 'doc');
  await page.waitForTimeout(800);
  await expect(page.locator(row('T-3'))).toHaveCount(1);
  await expect(page.locator('#toast')).not.toContainText('Done:');
  // A fresh swipe on the new row works.
  await touchDrag(page, row('T-3'), 260, 4);
  await expect(page.locator('#toast')).toContainText('Done: Send ITC a rough overview, now with dates');
});

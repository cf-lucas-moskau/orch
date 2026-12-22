// Talk on the phone (PR 6): the tab's composer, 16 px, Return a new line and Send only, growing to six lines; with the
// keyboard up the tab bar goes and the composer rides on the keyboard; targets as chips that scroll sideways; a
// screenshot from the photo picker or pasted; and a draft that live updates, new replies and a reload never touch.
// Each test has its own cockpit.
import type { Page } from '@playwright/test';
import { appendFileSync } from 'node:fs';
import { iconPng } from '../../src/icons.ts';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test } from './seed.ts';

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed });
  await page.goto(`${c.base}/#/talk`);
  await expect(page.locator('#tkList')).toContainText('The Behemoth shield passed the critic');
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png` });
const box = (page: Page) => page.locator('#tkInput');

test('the box: 16 px, Return is a new line and only Send sends; it grows to six lines, then scrolls', async ({ page }) => {
  const b = box(page);
  expect(await b.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
  await expect(b).toHaveAttribute('enterkeyhint', 'enter');
  await b.tap();
  await b.press('H'); await b.press('i'); await b.press('Enter'); await b.press('x');
  await expect(b).toHaveValue('Hi\nx');
  expect(c.prompts()).toBe('');
  const h2 = (await b.boundingBox())!.height;
  await b.fill('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12');
  await b.dispatchEvent('input');
  const h = (await b.boundingBox())!.height, line = 16 * 1.4;
  expect(h).toBeGreaterThan(h2);
  expect(h).toBeLessThanOrEqual(6 * line + 24);
  expect(h).toBeGreaterThanOrEqual(5 * line);
  expect(await b.evaluate(e => e.scrollHeight > e.clientHeight)).toBe(true);
  await b.fill('Hi orch\nsecond line'); await b.dispatchEvent('input');
  await page.locator('#tkSend').tap();
  await expect.poll(() => c.prompts()).toContain('Hi orch');
  await expect(b).toHaveValue('');
  // Send kept the keyboard up for the next message: the box has the focus, the tab bar stays away.
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('tkInput');
  await expect(page.locator('#tabbar')).toBeHidden();
});

test('a Send pressed while typing keeps the box focused in every composer, so nothing moves under the finger', async ({ page }) => {
  // A topic's note on its page.
  await page.goto(`${c.base}/#/topics/alpha`);
  const tell = page.locator('#tpage textarea[data-tell]');
  await tell.tap(); await tell.fill('a note'); await tell.dispatchEvent('input');
  const before = (await page.locator('#tpage [data-tellsend]').boundingBox())!;
  await page.locator('#tpage [data-tellsend]').dispatchEvent('mousedown');
  expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.tell)).toBe('alpha');
  expect((await page.locator('#tpage [data-tellsend]').boundingBox())!.y).toBe(before.y);
  await page.locator('#tpage [data-tellsend]').tap();
  await expect.poll(() => c.prompts()).toContain('a note');
});

test('with the keyboard up the tab bar goes and the composer sits on the keyboard', async ({ page }) => {
  await box(page).tap();
  await expect(page.locator('#tabbar')).toBeHidden();
  // The keyboard's height as visualViewport gives it (a browser test has no keyboard).
  await page.evaluate(() => document.documentElement.style.setProperty('--kb', '300px'));
  const vh = page.viewportSize()!.height, tin = (await page.locator('#talk .tk-in').boundingBox())!;
  expect(Math.round(tin.y + tin.height)).toBe(vh - 300);
  await expect(box(page)).toBeInViewport();
  await shot(page, 'talk-typing');
  await box(page).blur();
  await page.evaluate(() => document.documentElement.style.setProperty('--kb', '0px'));
  await expect(page.locator('#tabbar')).toBeVisible();
  const talk = (await page.locator('#talk').boundingBox())!, bar = (await page.locator('#tabbar').boundingBox())!;
  expect(talk.y + talk.height).toBeLessThanOrEqual(bar.y + 1);
});

test('targets: chips drawn at 34 pt take taps 44 pt tall and scroll sideways; a topic chip sends to that topic', async ({ page }) => {
  const chips = page.locator('#tkChips .tk-chip');
  await expect(chips.first()).toBeVisible();
  for (const ch of await chips.all()) {
    const b = (await ch.boundingBox())!;
    expect(b.height).toBeGreaterThanOrEqual(44);
    // The drawn pill (inside the transparent border) is 34.
    expect(await ch.evaluate(e => e.clientHeight)).toBe(34);
  }
  expect(await page.locator('#tkChips').evaluate(e => getComputedStyle(e).overflowX)).toBe('auto');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const topic = chips.filter({ hasText: 'Cockpit on the phone' });
  await topic.tap();
  await expect(topic).toHaveAttribute('aria-pressed', 'true');
  await box(page).fill('How far is the shell?'); await box(page).dispatchEvent('input');
  await page.locator('#tkSend').tap();
  await expect.poll(() => c.prompts()).toContain('Topic beta');
  await expect.poll(() => c.prompts()).toContain('How far is the shell?');
});

test('a screenshot from the photo picker goes with the words; Remove takes it off; a pasted one works too', async ({ page }) => {
  await expect(page.locator('#tkAttach')).toBeVisible();
  expect((await page.locator('#tkAttach').boundingBox())!.width).toBeGreaterThanOrEqual(44);
  // The picker (iOS: Photo Library, Take Photo, Choose File) is the file input behind the button.
  await expect(page.locator('#tkFile')).toHaveAttribute('accept', /image\/jpeg/);
  await page.locator('#tkFile').setInputFiles({ name: 'IMG_2041.PNG', mimeType: 'image/png', buffer: iconPng(256) });
  const s = page.locator('#tkShot');
  await expect(s).toBeVisible();
  await expect(s.locator('img')).toBeVisible();
  await expect.poll(() => s.locator('img').evaluate(e => (e as HTMLImageElement).naturalWidth)).toBe(256);
  await shot(page, 'talk-shot');
  await s.locator('button').tap();
  await expect(s).toBeHidden();
  // Pasted: an image on the clipboard lands the same way.
  await box(page).tap();
  await page.evaluate(async png => {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(png), ch => ch.charCodeAt(0))], 'paste.png', { type: 'image/png' }));
    const e = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    document.getElementById('tkInput')!.dispatchEvent(e);
  }, iconPng(64).toString('base64'));
  await expect(s.locator('img')).toBeVisible();
  await box(page).fill('See the bar'); await box(page).dispatchEvent('input');
  await expect(page.locator('#tkSend')).toBeEnabled();
  await page.locator('#tkSend').tap();
  await expect.poll(() => c.prompts()).toMatch(/See the bar \[screenshot: [^\]]+\.png\]/);
  await expect(s).toBeHidden();
});

test('a draft stays through live updates, a new reply from orch and a reload', async ({ page }) => {
  const b = box(page);
  await b.tap();
  await b.fill('half a thought\nand more'); await b.dispatchEvent('input');
  // orch answers something else meanwhile; the list updates under the box.
  const at = new Date().toISOString();
  appendFileSync(c.transcript, [
    { type: 'user', timestamp: at, origin: { kind: 'human' }, message: { role: 'user', content: 'Cockpit: Lucas wrote: "And the helmets?"' } },
    { type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Helmets are next in the queue.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: at },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  await expect(page.locator('#tkList')).toContainText('Helmets are next in the queue.', { timeout: 15_000 });
  await expect(b).toHaveValue('half a thought\nand more');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('tkInput');
  await page.reload();
  await expect(page.locator('#talk')).toBeVisible();
  await expect(box(page)).toHaveValue('half a thought\nand more');
});

test('the header: orch\'s state is a small pill that leaves room for its two buttons (the worker pills\' look stays theirs)', async ({ page }) => {
  const pill = (await page.locator('#tkPill').boundingBox())!, work = (await page.locator('#tkQuiet').boundingBox())!;
  expect(pill.height).toBeLessThan(30);
  expect(pill.x + pill.width).toBeLessThanOrEqual(work.x);
  expect(await page.locator('#tkPill').evaluate(e => getComputedStyle(e).borderTopWidth)).toBe('0px');
});

test('every target on Talk is at least 44 pt', async ({ page }) => {
  const small = await page.evaluate(() => [...document.querySelectorAll('#talk button, #talk a[href], #talk textarea')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .map(e => ({ e, r: e.getBoundingClientRect() })).filter(({ r }) => r.width < 44 || r.height < 44)
    .map(({ e, r }) => `${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]}#${e.id} ${Math.round(r.width)}x${Math.round(r.height)}`));
  expect(small).toEqual([]);
});

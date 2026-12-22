// The phone shell on an iPhone 15 and an iPhone SE (WebKit, touch): tabs, badges, Talk as a tab, pull to refresh, the
// live state, safe areas, tap targets. Taps are real touch taps; a pull is touch events sent to the page (Playwright
// has no swipe), which proves the page's handling, not how a finger feels: that check is Lucas's, on his phone.
import type { Page } from '@playwright/test';
import { startCockpit } from '../fixtures/cockpit-server.ts';
import { expect, pull, seed, test } from './seed.ts';

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png` });
const tab = (page: Page, name: string) => page.locator(`#tabbar [data-go="${name}"]`);
const shown = (page: Page) => page.evaluate(() => document.body.dataset.tab);

test.beforeEach(async ({ page, cockpit }) => {
  await page.goto(cockpit.base);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
});

test('the tab bar shows one part of the cockpit per tab, Calls first, and the URL names the tab', async ({ page }) => {
  await expect(page.locator('#tabbar')).toBeVisible();
  expect(await shown(page)).toBe('calls');
  await expect(page.locator('#asks')).toBeVisible();
  await expect(page.locator('#todos')).toBeHidden();
  await shot(page, 'calls');

  for (const [name, visible, hidden] of [['todos', '#todoInput', '#asks'], ['topics', '#tlist', '#todoInput'], ['status', '#routines', '#tlist']] as const) {
    await tab(page, name).tap();
    expect(await shown(page)).toBe(name);
    expect(new URL(page.url()).hash).toBe(`#/${name}`);
    await expect(tab(page, name)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator(visible)).toBeVisible();
    await expect(page.locator(hidden)).toBeHidden();
    await expect(page.locator('#headline')).toBeHidden();
    await shot(page, name);
  }
  await page.reload();
  await expect(page.locator('#routines')).toBeVisible();
  expect(await shown(page)).toBe('status');
});

test('Status holds the workers, routines and Art; the header keeps only orch and its live state', async ({ page }) => {
  await tab(page, 'status').tap();
  // The workers as rows; the desktop's squares and meter stay out of sight on the phone.
  await expect(page.locator('#aside #gauges')).toBeHidden();
  await expect(page.locator('#stwork .wrow')).toHaveCount(1);
  await expect(page.locator('#routines li')).toHaveCount(1);
  await expect(page.locator('#aside .artlink')).toHaveAttribute('href', '/art');
  await expect(page.locator('#talkBtn')).toBeHidden();
  await expect(page.locator('#live')).toHaveText('live');
});

test('badges: the calls waiting, the overdue to-dos, orch\'s unread reply, a routine wanting a look', async ({ page }) => {
  await expect(page.locator('#bd-calls')).toHaveText('2');
  await expect(page.locator('#bd-todos')).toHaveText('1');
  await expect(page.locator('#bd-talk')).toBeVisible();
  await expect(page.locator('#bd-status')).toBeVisible();
  await expect(tab(page, 'calls')).toHaveAttribute('aria-label', 'Calls, 2 waiting');
  await tab(page, 'talk').tap();
  await expect(page.locator('#bd-talk')).toBeHidden();
  await page.reload();
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
  await expect(page.locator('#bd-talk')).toBeHidden();
});

test('Talk is a tab: the conversation over the page, the tab bar below it, × back to the tab it came from', async ({ page }) => {
  await tab(page, 'todos').tap();
  await tab(page, 'talk').tap();
  await expect(page.locator('#talk')).toBeVisible();
  await expect(page.locator('#tkList')).toContainText('The Behemoth shield passed the critic');
  await expect(page.locator('#tabbar')).toBeVisible();
  const talk = await page.locator('#talk').boundingBox(), bar = await page.locator('#tabbar').boundingBox();
  expect(talk!.y + talk!.height).toBeLessThanOrEqual(bar!.y + 1);
  expect(await page.evaluate(() => document.activeElement?.id)).not.toBe('tkInput');
  await shot(page, 'talk');
  await page.locator('#tkClose').tap();
  await expect(page.locator('#talk')).toBeHidden();
  expect(await shown(page)).toBe('todos');
});

test('typing hides the tab bar; leaving the box brings it back', async ({ page }) => {
  await tab(page, 'todos').tap();
  await page.locator('#todoInput').tap();
  await expect(page.locator('#tabbar')).toBeHidden();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(page.locator('#tabbar')).toBeVisible();
});

test('the tab already shown goes back to its top; on To-dos it also opens the capture box', async ({ page }) => {
  await tab(page, 'todos').tap();
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; scrollTo(0, 600); });
  await tab(page, 'todos').tap();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('todoInput');
});

test('each tab keeps its own scroll', async ({ page }) => {
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
  await tab(page, 'topics').tap();
  await page.evaluate(() => scrollTo(0, 400));
  await tab(page, 'todos').tap();
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await tab(page, 'topics').tap();
  expect(await page.evaluate(() => scrollY)).toBe(400);
});

test('a worker from elsewhere opens its sheet, and Open topic lands on its topic page', async ({ page }) => {
  await tab(page, 'status').tap();
  await page.locator('#aside .wrow[data-worker="w-alpha"]').tap();
  await expect(page.locator('#wsheet .ws-h')).toContainText('w-alpha');
  await page.locator('#wsheet [data-wtopic]').tap();
  expect(await shown(page)).toBe('topics');
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await expect(page.locator('#tpage .tp-title')).toHaveText('Evrloot 3D items');
  // ‹ Topics goes to the topics list, never back to Status where the sheet was opened.
  await page.locator('#tpage [data-topicback]').tap();
  expect(await shown(page)).toBe('topics');
  await expect(page.locator('.topic[data-key="alpha"]')).toBeVisible();
  // The edge swipe (history back) does go back where it came from.
  await tab(page, 'status').tap();
  await page.locator('#aside .wrow[data-worker="w-alpha"]').tap();
  await page.locator('#wsheet [data-wtopic]').tap();
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await page.goBack();
  await expect.poll(() => shown(page)).toBe('status');
});

test('a pull from the top fetches the cockpit now; a short one does nothing', async ({ page }) => {
  const fresh: string[] = [];
  page.on('request', r => { if (/\/api\/cockpit$/.test(r.url())) fresh.push(r.url()); });
  await pull(page, 40);
  await page.waitForTimeout(300);
  expect(fresh).toHaveLength(0);
  await pull(page, 100);
  await expect.poll(() => fresh.length).toBeGreaterThan(0);
  await expect(page.locator('#ptr')).toHaveText('');
});

test('safe areas: the header clears the status bar and the tab bar the home indicator', async ({ page }) => {
  await page.evaluate(() => { document.documentElement.style.setProperty('--sat', '59px'); document.documentElement.style.setProperty('--sab', '34px'); });
  const crumb = await page.locator('.crumb').boundingBox();
  expect(crumb!.y).toBeGreaterThanOrEqual(59);
  const bar = await page.locator('#tabbar').boundingBox(), vh = page.viewportSize()!.height;
  expect(Math.round(bar!.y + bar!.height)).toBe(vh);
  expect(Math.round(bar!.height)).toBe(1 + 56 + 34); // its top border, the buttons, the home indicator
  const buttons = await page.locator('#tabbar [data-go]').evaluateAll(bs => bs.map(b => b.getBoundingClientRect().bottom));
  for (const b of buttons) expect(Math.round(b)).toBe(vh - 34);
});

test('tap targets: every tab and the tab bar are at least 44 pt, no exceptions left', async ({ page }) => {
  // Small targets went from 21 when the shell landed (the live cockpit had 55 at 390 px) to 20 after Calls, 7 after
  // To-dos, 1 after Topics and 0 after Status: every tab is strict now, and stays so.
  const BASELINE = 0;
  const small: string[] = [];
  for (const name of ['calls', 'todos', 'topics', 'talk', 'status']) {
    await tab(page, name).tap();
    const here = await page.evaluate(() => [...document.querySelectorAll('button, a[href], input, textarea, summary, [role="button"]')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; })
      .map(e => ({ e, r: e.getBoundingClientRect() })).filter(({ r }) => r.width < 44 || r.height < 44)
      .map(({ e, r }) => `${e.closest('#tabbar') ? 'TABBAR ' : ''}${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]} ${Math.round(r.width)}x${Math.round(r.height)}`));
    expect(here, name).toEqual([]);
    small.push(...here);
  }
  expect(small.filter(s => s.startsWith('TABBAR')), 'the tab bar itself').toEqual([]);
  const tabs = await page.locator('#tabbar [data-go]').evaluateAll(bs => bs.map(b => [b.getBoundingClientRect().width, b.getBoundingClientRect().height]));
  for (const [w, h] of tabs) { expect(w).toBeGreaterThanOrEqual(44); expect(h).toBeGreaterThanOrEqual(44); }
  test.info().annotations.push({ type: 'small targets', description: `${small.length}: ${[...new Set(small)].join(', ')}` });
  expect(small.length, [...new Set(small)].join('\n')).toBeLessThanOrEqual(BASELINE);
});

test('nothing runs off the side on any tab', async ({ page }) => {
  const w = page.viewportSize()!.width;
  for (const name of ['calls', 'todos', 'topics', 'talk', 'status']) {
    await tab(page, name).tap();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBe(w);
  }
});

test.describe('the live state', () => {
  test('green while the poll answers, amber with the time since once it stops', async ({ page }) => {
    const c = await startCockpit({ seed });
    try {
      await page.goto(c.base);
      await expect(page.locator('#live')).toHaveText('live');
      c.kill();
      await expect(page.locator('#live')).toHaveClass(/stale/, { timeout: 15_000 });
      await expect(page.locator('#live')).toHaveText(/^updated \d+ s ago$/);
      await shot(page, 'stale');
    } finally { c.stop(); }
  });
});

// Lucas's steps on his iPhone, as far as a browser can take them: what Add to Home Screen reads, then a first open
// from the home screen (start URL /, the app's own window) through every tab.
test('Add to Home Screen gets orch full screen with its icon, and a first open walks every tab', async ({ page, cockpit }) => {
  const meta = (n: string) => page.locator(`meta[name="${n}"]`).getAttribute('content');
  expect(await meta('apple-mobile-web-app-capable')).toBe('yes');
  expect(await meta('apple-mobile-web-app-title')).toBe('orch');
  const icon = await page.request.get(`${cockpit.base}${await page.locator('link[rel="apple-touch-icon"]').getAttribute('href')}`);
  expect(icon.headers()['content-type']).toBe('image/png');
  const man = await (await page.request.get(`${cockpit.base}${await page.locator('link[rel="manifest"]').getAttribute('href')}`)).json();
  expect(man).toMatchObject({ short_name: 'orch', display: 'standalone', start_url: '/' });
  // First open from the home screen: the start URL, no tab in it yet.
  await page.goto(`${cockpit.base}${man.start_url}`);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
  expect(await shown(page)).toBe('calls');
  for (const [name, what] of [['todos', '#todoInput'], ['topics', '#tlist'], ['talk', '#tkInput'], ['status', '#stwork .wrow'], ['calls', '#headline']] as const) {
    await tab(page, name).tap();
    expect(await shown(page)).toBe(name);
    await expect(page.locator(what).first()).toBeVisible();
  }
});

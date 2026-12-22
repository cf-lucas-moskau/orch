// Status on the phone (PR 7): every worker as a row that opens its sheet, every Claude seat with its week and 5 h window
// (the live one marked), routines, the quiet events folded, and Art progress in the cockpit's dark with a way back.
// Each test has its own cockpit.
import type { Page } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { iconPng } from '../../src/icons.ts';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test } from './seed.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const started = () => { const d = new Date(Date.now() - 25 * 60_000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// On top of the shared seed: w-alpha live on its pane, w-beta parked (its pane gone), two Claude seats, the second live.
function statusSeed(dir: string) {
  seed(dir);
  const json = (p: string, v: unknown) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), `${JSON.stringify(v, null, 2)}\n`); };
  const w = (name: string, pane: string) => ({ name, repo: 'game', task: `Task of ${name}`, branch: `orch/${name}`, worktree: join(dir, `wt-${name}`), pane, status: 'running', started: started(), topic: 'alpha' });
  json('workers.json', [w('w-alpha', 'w9:p1'), w('w-beta', 'w9:p8')]);
  json('agents.json', { result: { agents: [
    { agent: 'claude', terminal_title_stripped: 'orch', cwd: dir, pane_id: 'w1:p1', agent_status: 'idle', name: 'orch', agent_session: { value: 'orch-sid' } },
    { agent: 'claude', pane_id: 'w9:p1', agent_status: 'working', cwd: dir },
  ] } });
  json('accounts/config.json', { accounts: [{ name: 'tiki', orgId: 'org-a', store: 'x' }, { name: 'private', orgId: 'org-b', store: 'y' }] });
  json('accounts/state.json', { usage: { tiki: { sevenDay: { pct: 91 }, fiveHour: { pct: 40 }, at: new Date(Date.now() - 120_000).toISOString() }, private: { sevenDay: { pct: 35 }, fiveHour: { pct: 12 }, at: new Date(Date.now() - 60_000).toISOString() } } });
  json('home/.claude.json', { oauthAccount: { organizationUuid: 'org-b' } });
}

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed: statusSeed });
  await page.goto(`${c.base}/#/status`);
  await expect(page.locator('#stwork .wrow')).toHaveCount(2);
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png`, fullPage: true });

test('workers are rows, running first and parked last; a tap opens the worker sheet; the header squares are gone', async ({ page }) => {
  const rows = page.locator('#stwork .wrow');
  await expect(rows.locator('b')).toHaveText(['w-alpha', 'w-beta']);
  await expect(rows.nth(0).locator('.wdot')).toHaveClass(/build/);
  await expect(rows.nth(1).locator('.wdot')).toHaveClass(/park/);
  await expect(rows.nth(1)).toContainText('parked');
  await expect(page.locator('#stwork .sec-h')).toContainText('1 of');
  await expect(page.locator('#stwork .sec-h')).toContainText('1 parked');
  await expect(page.locator('#gauges')).toBeHidden();
  await rows.nth(0).tap();
  await expect(page.locator('#wsheet .ws-h')).toContainText('w-alpha');
  await page.locator('#wsheet [data-sheetx]').tap();
  await expect(page.locator('#wsheet')).toBeHidden();
});

test('seats: each with its week and 5 h window, the live one marked; a seat past 80 % shows hot', async ({ page }) => {
  const seats = page.locator('#stseats .seat');
  await expect(seats).toHaveCount(2);
  await expect(seats.nth(0)).toContainText('tiki');
  await expect(seats.nth(0)).toContainText('91 %');
  await expect(seats.nth(0)).toContainText('40 %');
  await expect(seats.nth(0).locator('.meter i').first()).toHaveClass(/hot/);
  await expect(seats.nth(0).locator('.pill')).toHaveCount(0);
  await expect(seats.nth(1).locator('.pill')).toHaveText('live');
  await expect(seats.nth(1)).toContainText('35 %');
  // The live seat lays out like the other (no style of the header's live state on it), and a fresh read says now.
  expect((await seats.nth(1).locator('.meter').first().boundingBox())!.width).toBeGreaterThan(100);
  expect((await seats.nth(1).boundingBox())!.x).toBe((await seats.nth(0).boundingBox())!.x);
  await expect(seats.nth(1).locator('.sn .dim')).toHaveText('read now');
  await expect(seats.nth(0).locator('.sn .dim')).toHaveText('read 2 min ago');
  await expect(page.locator('#stwork .wrow').nth(1).locator('.wdot')).toHaveClass(/park/);
  await shot(page, 'status-full');
});

test('routines with their tags and next run, the quiet events folded, Art progress below', async ({ page }) => {
  await expect(page.locator('#routines li')).toContainText(['nightly']);
  await expect(page.locator('#routines .rtag')).toHaveText('LOOK');
  await expect(page.locator('#next')).toContainText('nightly');
  await expect(page.locator('#quiet')).toBeHidden();
  await page.locator('#quietT').tap();
  await expect(page.locator('#quiet')).toBeVisible();
  await page.locator('#quietT').tap();
  await expect(page.locator('#quiet')).toBeHidden();
  await expect(page.locator('#aside .artlink')).toBeVisible();
  // Scrolled to the end, Art progress clears the tab bar.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(200);
  const art = (await page.locator('#aside .artlink').boundingBox())!, bar = (await page.locator('#tabbar').boundingBox())!;
  expect(art.y + art.height).toBeLessThanOrEqual(bar.y);
});

test('Art progress is in the cockpit\'s dark, with ‹ orch back to Status at 44 pt', async ({ page }) => {
  await page.locator('#aside .artlink').tap();
  await expect(page).toHaveURL(/\/art$/);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(19, 18, 16)');
  const back = page.locator('header a.tab');
  await expect(back).toHaveText('‹ orch');
  expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-art.png` });
  await back.tap();
  await expect(page).toHaveURL(/#\/status$/);
  await expect(page.locator('#stwork .wrow')).toHaveCount(2);
});

test('every target on Status is at least 44 pt, the quiet events open too', async ({ page }) => {
  await page.locator('#quietT').tap();
  const small = await page.evaluate(() => [...document.querySelectorAll('button, a[href], input, textarea, summary, [role="button"]')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; })
    .map(e => ({ e, r: e.getBoundingClientRect() })).filter(({ r }) => r.width < 44 || r.height < 44)
    .map(({ e, r }) => `${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]} "${(e.textContent ?? '').trim().slice(0, 20)}" ${Math.round(r.width)}x${Math.round(r.height)}`));
  expect(small).toEqual([]);
});

test('a toast on Talk sits above the composer, not on it', async ({ page }) => {
  // Something that toasts on Talk: the tag of a message to a topic that is gone since.
  appendFileSync(c.transcript, [
    { type: 'user', timestamp: new Date().toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: 'Topic gone-one (title, not Lucas\'s words: "Old"): Lucas wrote: "still there?"' } },
    { type: 'system', subtype: 'turn_duration', timestamp: new Date().toISOString() },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  await page.goto(`${c.base}/#/talk`);
  const tag = page.locator('#tkList .tk-tag[data-tktopic="gone-one"]');
  await expect(tag).toBeVisible();
  // A screenshot attached makes the composer taller; the toast still clears it.
  await page.locator('#tkFile').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: iconPng(64) });
  await expect(page.locator('#tkShot img')).toBeVisible();
  await tag.tap();
  await expect(page.locator('#toast .toast')).toContainText('gone');
  await page.waitForTimeout(300);
  const toast = (await page.locator('#toast .toast').boundingBox())!, tin = (await page.locator('#talk .tk-in').boundingBox())!;
  expect(toast.y + toast.height).toBeLessThanOrEqual(tin.y);
  await page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-talk-toast.png` });
});

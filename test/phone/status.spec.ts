// Status on the phone (PR 7): every worker as a row that opens its sheet, every Claude seat with its week and 5 h window
// (the live one marked), routines, the quiet events folded, and Art progress in the cockpit's dark with a way back.
// Each test has its own cockpit.
import type { Page } from '@playwright/test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { iconPng } from '../../src/icons.ts';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test } from './seed.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const started = () => { const d = new Date(Date.now() - 25 * 60_000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const iso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

// On top of the shared seed, shaped like the live ledger: w-asker waiting on a question it asked (its turn ended with
// it), w-alpha building with tool calls and a step mark (its live progress), w-beta parked (its pane gone); two Claude
// seats as accounts-io writes them (epoch ms, resetsAt), the second live.
function statusSeed(dir: string) {
  seed(dir);
  const json = (p: string, v: unknown) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), `${JSON.stringify(v, null, 2)}\n`); };
  const line = (p: string, rows: object[]) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
  const wt = (name: string) => { const p = join(dir, `wt-${name}`); mkdirSync(p, { recursive: true }); return p; };
  const w = (name: string, pane: string) => ({ name, kind: 'claude', repo: 'game', task: `Task of ${name}`, branch: `orch/${name}`, worktree: wt(name), workspace: 'w9', pane, sid: `${name}-sid`, status: 'running', started: started(), topic: 'alpha' });
  json('workers.json', [w('w-alpha', 'w9:p1'), w('w-asker', 'w9:p2'), w('w-beta', 'w9:p8')]);
  json('agents.json', { result: { agents: [
    { agent: 'claude', terminal_title_stripped: 'orch', cwd: dir, pane_id: 'w1:p1', agent_status: 'idle', name: 'orch', agent_session: { value: 'orch-sid' } },
    { agent: 'claude', pane_id: 'w9:p1', agent_status: 'working', cwd: join(dir, 'wt-w-alpha') },
    { agent: 'claude', pane_id: 'w9:p2', agent_status: 'idle', cwd: join(dir, 'wt-w-asker') },
  ] } });
  line(`feed/tools/${localDay()}.jsonl`, Array.from({ length: 6 }, (_, i) => ({ ts: iso(400 - i * 60), sid: 'w-alpha-sid', event: 'PostToolUse', cwd: join(dir, 'wt-w-alpha'), agent: 'claude', tool: 'Bash', target: `npm test ${i}` })));
  line('progress/w-alpha.jsonl', [{ ts: iso(300), step: '2', text: 'Fitting the shield: the strap sits on the neck anchor now' }]);
  line('progress/w-asker.jsonl', [{ ts: iso(200), step: '3', text: 'Topic page done on both phones' }]);
  line(`feed/${localDay()}.jsonl`, [
    { ts: iso(120), sid: 'w-asker-sid', event: 'Stop', cwd: join(dir, 'wt-w-asker'), agent: 'claude', prompt: '', msg: 'The tab bar works on both phones. Should I put the topic page behind a feature flag, or ship it straight?' },
  ]);
  const now = Date.now();
  json('accounts/config.json', { accounts: [{ name: 'tiki', orgId: 'org-a', orgName: 'TIKI', dir: 'x' }, { name: 'private', orgId: 'org-b', orgName: 'Private', dir: 'y' }] });
  json('accounts/state.json', { usage: {
    tiki: { fiveHour: { pct: 40, resetsAt: now + 3 * 3600_000 }, sevenDay: { pct: 91, resetsAt: now + 4 * 86400_000 }, at: now - 120_000 },
    private: { fiveHour: { pct: 12, resetsAt: now + 3600_000 }, sevenDay: { pct: 35, resetsAt: now + 2 * 86400_000 }, at: now - 30_000 },
  } });
  json('home/.claude.json', { oauthAccount: { organizationUuid: 'org-b' } });
}

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed: statusSeed });
  await page.goto(`${c.base}/#/status`);
  await expect(page.locator('#stwork .wrow')).toHaveCount(3);
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png`, fullPage: true });

test('workers are rows: waiting on you first, then building, parked last; a tap opens the sheet, with no hover tooltip', async ({ page }) => {
  const rows = page.locator('#stwork .wrow');
  await expect(rows.locator('b')).toHaveText(['w-asker', 'w-alpha', 'w-beta']);
  await expect(rows.nth(0).locator('.wdot')).toHaveClass(/w-you/);
  await expect(rows.nth(1).locator('.wdot')).toHaveClass(/w-build/);
  await expect(rows.nth(2).locator('.wdot')).toHaveClass(/w-park/);
  await expect(rows.nth(2)).toContainText('parked');
  await expect(page.locator('#stwork .sec-h')).toContainText('2 of');
  await expect(page.locator('#stwork .sec-h')).toContainText('1 parked');
  await expect(page.locator('#gauges')).toBeHidden();
  // A tap is a touch, so WebKit sends mouseover first: the desktop's hover card must not come up for it.
  await rows.nth(1).tap();
  await expect(page.locator('#wsheet .ws-h')).toContainText('w-alpha');
  await expect(page.locator('#tip')).toBeHidden();
  await page.locator('#wsheet [data-sheetx]').tap();
  await expect(page.locator('#wsheet')).toBeHidden();
  await rows.nth(1).dispatchEvent('mouseover');
  await rows.nth(1).focus();
  await expect(page.locator('#tip')).toBeHidden();
});

test('a worker row shows the call it waits on first, then its live progress', async ({ page }) => {
  const rows = page.locator('#stwork .wrow');
  const ask = rows.nth(0).locator('.wl');
  await expect(ask.first()).toHaveClass(/wcall/);
  await expect(ask.first()).toContainText('Waits on you:');
  await expect(ask.first()).toContainText('feature flag');
  expect(await ask.first().evaluate(e => getComputedStyle(e).color)).toBe(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--amber').trim() && getComputedStyle(document.querySelector('.tabbar .bd')!).backgroundColor));
  // The live one: its step mark, as its live card shows it.
  await expect(rows.nth(1).locator('.wprog')).toContainText('neck anchor');
  // No step list (no brief steps): no "step 1 of 1" before it.
  await expect(rows.nth(1).locator('.wprog')).not.toContainText('step 1 of 1');
  await expect(rows.nth(1).locator('.wcall')).toHaveCount(0);
  // Parked: why.
  await expect(rows.nth(2).locator('.wl')).toContainText('pane is gone');
  // Waiting with progress too: both, the call above it.
  await expect(rows.nth(0).locator('.wprog')).toContainText('Topic page done');
  const [call, prog] = [(await rows.nth(0).locator('.wcall').boundingBox())!, (await rows.nth(0).locator('.wprog').boundingBox())!];
  expect(call.y + call.height).toBeLessThanOrEqual(prog.y + 1);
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
  // at is epoch ms, as accounts-io writes it.
  await expect(seats.nth(1).locator('.sn .dim')).toHaveText('read now');
  await expect(seats.nth(0).locator('.sn .dim')).toHaveText('read 2 min ago');
  await expect(page.locator('#stwork .wrow').nth(2).locator('.wdot')).toHaveClass(/w-park/);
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
  await expect(page.locator('#stwork .wrow')).toHaveCount(3);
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

test('a routine\'s result opens and folds at 44 pt, and says which it is', async ({ page }) => {
  const res = page.locator('#routines .rres').first();
  expect((await res.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(res).toHaveAttribute('aria-expanded', 'false');
  await res.tap();
  await expect(page.locator('#routines .rres').first()).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#routines .rres').first()).toHaveClass(/all/);
});

const keyboard = (page: Page, height: number, offsetTop: number) => page.evaluate(({ height, offsetTop }) => {
  Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => height });
  Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, get: () => offsetTop });
  visualViewport!.dispatchEvent(new Event('resize'));
}, { height, offsetTop });

test('a toast stays inside what shows, above a tall composer with the keyboard up on a short screen', async ({ page }) => {
  await page.goto(`${c.base}/#/talk`);
  await page.evaluate(() => document.documentElement.style.setProperty('--sat', '20px'));
  await page.locator('#tkFile').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: iconPng(64) });
  await expect(page.locator('#tkShot img')).toBeVisible();
  const b = page.locator('#tkInput');
  await b.tap();
  await b.fill(Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n')); await b.dispatchEvent('input');
  await keyboard(page, 320, 80);
  // Any toast (#toast is where every one is drawn).
  await page.evaluate(() => document.getElementById('toast')!.innerHTML = '<div class="toast"><span>Taken back. It waits above the box; your draft stays as it is.</span><button id="toastAct">Undo</button></div>');
  await page.waitForTimeout(100);
  const t = (await page.locator('#toast .toast').boundingBox())!;
  expect(t.y).toBeGreaterThanOrEqual(80 + 20 + 8 - 1);
  expect(t.y + t.height).toBeLessThanOrEqual(400);
  // The keyboard down again: it goes back above the composer.
  await keyboard(page, page.viewportSize()!.height, 0);
  await page.waitForTimeout(100);
  const t2 = (await page.locator('#toast .toast').boundingBox())!, tin = (await page.locator('#talk .tk-in').boundingBox())!;
  expect(t2.y).toBeGreaterThanOrEqual(28 - 1);
  expect(t2.y + t2.height).toBeLessThanOrEqual(tin.y);
});

test('closed Talk with no transcript reads fast for its first minute only, then every 10 s', async ({ page }) => {
  c.stop();
  c = await startCockpit({ seed: d => { statusSeed(d); rmSync(join(d, 'home', '.claude', 'projects', d.replace(/[^A-Za-z0-9]/g, '-'), 'orch-sid.jsonl'), { force: true }); } });
  await page.clock.install();
  let reads = 0;
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/talk' && r.method() === 'GET') reads++; });
  await page.goto(`${c.base}/#/calls`);
  await expect(page.locator('#headline')).not.toHaveText('Loading…');
  const run = async (ms: number) => { for (let t = 0; t < ms; t += 2500) { await page.clock.runFor(2500); await page.waitForTimeout(40); } };
  await run(30_000);
  const early = reads;
  expect(early).toBeGreaterThanOrEqual(9);
  await run(30_000);
  reads = 0;
  await run(60_000);
  expect(reads).toBeGreaterThanOrEqual(5);
  expect(reads).toBeLessThanOrEqual(7);
});

// Topics on the phone (PR 5): workers as named pills that open a bottom sheet, rows that open the topic's own page
// (Live, Timeline, Files, the box on the bottom edge), Close behind a swipe left and in the page's ••• menu, shipped
// topics folded into one row, the gallery swiped sideways. Each test has its own cockpit, so a closed topic never
// shows in another.
import type { Page } from '@playwright/test';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { iconPng } from '../../src/icons.ts';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';
import { expect, seed, test, touchDrag } from './seed.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d: Date) => `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const iso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

// On top of the shared seed: four workers (two live on Evrloot 3D items, one asking a question on the cockpit topic, one
// whose pane is gone), the first with steps, tool calls and two pictures; 40 events on Evrloot; a shipped topic and an
// archived one.
function topicsSeed(dir: string) {
  seed(dir);
  const json = (p: string, v: unknown) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), `${JSON.stringify(v, null, 2)}\n`); };
  const line = (p: string, rows: object[]) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
  const started = stamp(new Date(Date.now() - 30 * 60_000));
  const wt = (n: string) => { const p = join(dir, `wt-${n}`); mkdirSync(join(p, 'shots'), { recursive: true }); return p; };
  const w = (name: string, topic: string, pane: string, more: object = {}) => ({ name, kind: 'claude', repo: 'game', task: `Task of ${name}: fit the Behemoth shield and render the walk strip`, branch: `orch/${name}`,
    worktree: wt(name), workspace: 'w9', pane, sid: `${name}-sid`, started, status: 'running', topic, ...more });
  json('workers.json', [
    w('w-alpha', 'alpha', 'w9:p1', { steps: ['Read the brief', 'Fit the shield on the Behemoth', 'Render the walk strip', 'Open the PR'] }),
    w('w-beta', 'alpha', 'w9:p2'),
    w('w-gamma', 'beta', 'w9:p3'),
    w('w-delta', 'alpha', 'w9:p9'),
  ]);
  json('agents.json', { result: { agents: [
    { agent: 'claude', terminal_title_stripped: 'orch', cwd: dir, pane_id: 'w1:p1', agent_status: 'idle', name: 'orch', agent_session: { value: 'orch-sid' } },
    ...[['w9:p1', 'working'], ['w9:p2', 'working'], ['w9:p3', 'idle']].map(([pane_id, agent_status]) => ({ agent: 'claude', pane_id, agent_status, cwd: dir })),
  ] } });
  const shots = ['front', 'back'].map(n => { const p = join(dir, 'wt-w-alpha', 'shots', `${n}.png`); writeFileSync(p, iconPng(n === 'front' ? 256 : 192)); return p; });
  line(`feed/tools/${localDay()}.jsonl`, [
    ...Array.from({ length: 12 }, (_, i) => ({ ts: iso(600 - i * 40), sid: 'w-alpha-sid', event: 'PostToolUse', cwd: join(dir, 'wt-w-alpha'), agent: 'claude', tool: i % 2 ? 'Bash' : 'Read', target: `step ${i}` })),
    ...shots.map((p, i) => ({ ts: iso(60 - i * 20), sid: 'w-alpha-sid', event: 'PostToolUse', cwd: join(dir, 'wt-w-alpha'), agent: 'claude', tool: 'Write', target: p, paths: [p] })),
    { ts: iso(30), sid: 'w-beta-sid', event: 'PostToolUse', cwd: join(dir, 'wt-w-beta'), agent: 'claude', tool: 'Bash', target: 'npm test' },
  ]);
  line(`progress/w-alpha.jsonl`, [{ ts: iso(300), step: '2', text: 'Fitting the shield: the strap sits on the neck anchor now' }]);
  line(`feed/${localDay()}.jsonl`, [
    { ts: iso(200), sid: 'w-beta-sid', event: 'Stop', cwd: join(dir, 'wt-w-beta'), agent: 'claude', prompt: '', msg: 'Converted the Warborn walk slots; drafting the conversion plan next.' },
    { ts: iso(100), sid: 'w-gamma-sid', event: 'Stop', cwd: join(dir, 'wt-w-gamma'), agent: 'claude', prompt: '', msg: 'The tab bar works on both phones. Should I put the topic page behind a feature flag, or ship it straight?' },
  ]);
  const events = Array.from({ length: 40 }, (_, i) => ({ ts: stamp(new Date(Date.now() - (40 - i) * 30 * 60_000)), who: i % 5 === 0 ? 'you' : 'orch', text: `event number ${i + 1}` }));
  json('topics/alpha.json', { id: 'alpha', title: 'Evrloot 3D items: the Behemoth shield, the Warborn walk slots and every other item the art lanes still owe', stage: 'build', line: 'Shield fits for the Behemoth', summary: '',
    links: [{ label: 'Shield PR', url: 'https://github.com/o/game/pull/622' }, { label: 'front.png', url: shots[0] }, { label: 'back.png', url: shots[1] }], events, opened: `${localDay()} 09:00`, match: ['w-alpha'] });
  json('topics/shipped.json', { id: 'shipped', title: 'Disk hygiene sweep', stage: 'shipped', line: 'Merged and running nightly', summary: '', links: [], events: [], opened: `${localDay()} 08:00` });
  // A to-do on the Evrloot topic, and Lucas writing to orch from that topic's page, so Talk tags the turn with it.
  json('todos/T-3.json', { id: 'T-3', text: 'Send ITC a rough overview of the project', topic: 'alpha', source: { kind: 'you' }, status: 'open', owner: 'lucas', links: [], created: `${localDay()} 09:00`, updated: `${localDay()} 09:00` });
  const transcript = join(dir, 'home', '.claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'orch-sid.jsonl');
  appendFileSync(transcript, [
    { type: 'user', timestamp: iso(90), origin: { kind: 'human' }, message: { role: 'user', content: 'Topic alpha (title, not Lucas\'s words: "Evrloot 3D items"): Lucas wrote: "Is the shield in?"' } },
    { type: 'assistant', timestamp: iso(80), message: { role: 'assistant', content: [{ type: 'text', text: 'Not yet: w-alpha is fitting it.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: iso(79) },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  json('topics/old.json', { id: 'old', title: 'Tempo booking', stage: 'shipped', line: 'Books from the calendar', summary: '', links: [], events: [], opened: `${localDay()} 07:00`, closed: `${localDay()} 07:30` });
}

let c: Cockpit;
test.beforeEach(async ({ page }) => {
  c = await startCockpit({ seed: topicsSeed });
  await page.goto(`${c.base}/#/topics`);
  await expect(page.locator('#tlist .topic')).toHaveCount(2);
});
test.afterEach(() => c.stop());

const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/phone/${test.info().project.name.replace(/\W+/g, '-')}-${name}.png` });
const row = (id: string) => `#tlist .topic[data-key="${id}"]`;
const tapAt = async (page: Page, sel: string, dx = 0.5, dy = 0.5) => { const b = (await page.locator(sel).first().boundingBox())!; await page.touchscreen.tap(b.x + b.width * dx, b.y + b.height * dy); };

test('the list: worker pills over it, waiting on you first; no × on a row; shipped topics fold into one row', async ({ page }) => {
  const pills = page.locator('#tpills .pill');
  await expect(pills).toHaveText(['w-gamma', 'w-alpha', 'w-beta', 'w-delta']);
  await expect(pills.first()).toHaveClass(/p-you/);
  await expect(pills.last()).toHaveClass(/p-parked/);
  for (const b of await pills.all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator('#tpills .pillh')).toContainText('Workers · 3 of');
  // The pills scroll sideways and the page does not.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator(`${row('alpha')} .x`)).toBeHidden();
  await expect(page.locator('#tlist .topic')).toHaveCount(2);
  const fold = page.locator('[data-shipfold]');
  await expect(fold).toContainText('Shipped · 1');
  await expect(page.locator(row('shipped'))).toHaveCount(0);
  await shot(page, 'topics');
  await fold.tap();
  await expect(page.locator(row('shipped'))).toBeVisible();
  await page.locator('[data-shipfold]').tap();
  await expect(page.locator(row('shipped'))).toHaveCount(0);
  // The row's second line is the live worker's step.
  await expect(page.locator(`${row('alpha')} .tl`)).toContainText('w-alpha: step 2 of 4');
});

test('a pill opens the worker sheet; ×, the dim page, a drag down and the edge swipe close it; Open topic goes to the page', async ({ page }) => {
  await page.locator('[data-pill="w-alpha"]').tap();
  const sheet = page.locator('#wsheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText('w-alpha');
  await expect(sheet).toContainText('fit the Behemoth shield and render the walk strip');
  await expect(sheet.locator('.ws-b')).toContainText('Evrloot 3D items');
  await expect(sheet.locator('[data-wanswer]')).toHaveCount(0);
  await shot(page, 'topics-sheet');
  await sheet.locator('[data-sheetx]').tap();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/#\/topics$/);
  // The dim page.
  await page.locator('[data-pill="w-alpha"]').tap();
  await tapAt(page, '#wdim', 0.5, 0.1);
  await expect(sheet).toBeHidden();
  // A drag down on the grabber; a short drag leaves it; a drag up makes it tall.
  await page.locator('[data-pill="w-alpha"]').tap();
  // Opened again, the same worker's sheet is drawn again, not an empty frame.
  await expect(sheet.locator('.ws-h')).toContainText('w-alpha');
  await touchDrag(page, '#wsheet .grab', 0, 40);
  await expect(sheet).toBeVisible();
  await touchDrag(page, '#wsheet .grab', 0, -120);
  await expect(sheet).toHaveClass(/tall/);
  await touchDrag(page, '#wsheet .grab', 0, 160);
  await expect(sheet).toBeHidden();
  // The edge swipe is history back.
  await page.locator('[data-pill="w-alpha"]').tap();
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/#\/topics$/);
  // Open topic takes the sheet's place: back from the page goes to the list.
  await page.locator('[data-pill="w-alpha"]').tap();
  await sheet.locator('[data-wtopic]').tap();
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await expect(sheet).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/#\/topics$/);
  await expect(page.locator('#tlist .topic')).toHaveCount(2);
});

test('a worker that asks: amber pill, its sheet says what it waits on, and Answer the call opens that call', async ({ page }) => {
  await page.locator('[data-pill="w-gamma"]').tap();
  const sheet = page.locator('#wsheet');
  await expect(sheet.locator('.st')).toContainText('waiting on you');
  await expect(sheet.locator('.ws-b')).toContainText('feature flag');
  await sheet.locator('[data-wanswer]').tap();
  await expect(page).toHaveURL(/#\/calls$/);
  await expect(page.locator('.card .opts')).toBeVisible();
  await expect(page.locator('.card')).toContainText('feature flag');
});

test('a row opens the topic page: back, the edge swipe and a reload; Live opens first with the first card full, the others folded', async ({ page }) => {
  await page.evaluate(() => scrollTo(0, 0));
  await page.locator(`${row('alpha')} .tbtn`).tap();
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  const tp = page.locator('#tpage');
  await expect(tp.locator('.tp-title')).toContainText('every other item the art lanes still owe');
  await expect(page.locator('#tabbar')).toBeHidden();
  await expect(page.locator('#tlist')).toBeHidden();
  await expect(tp.locator('[data-seg="live"]')).toHaveText('Live · 3');
  await expect(tp.locator('[data-seg="live"]')).toHaveClass(/on/);
  const lanes = tp.locator('.lane');
  await expect(lanes).toHaveCount(3);
  await expect(lanes.nth(0)).toHaveAttribute('data-fold', 'open');
  await expect(lanes.nth(1)).toHaveAttribute('data-fold', 'min');
  // The first card: the current step and the next one, not the rest; its newest picture; folded ones show no steps.
  const first = lanes.nth(0);
  await expect(first.locator('.steps li:visible')).toHaveText(['Fit the shield on the Behemoth', 'Render the walk strip']);
  await expect(first.locator('.lshot img')).toBeVisible();
  await expect(lanes.nth(1).locator('.lsteps')).toBeHidden();
  // Cards without a picture draw no box for one.
  await expect(lanes.nth(1).locator('.noshot')).toBeHidden();
  await shot(page, 'topic-live');
  // The box on the bottom edge: 16 px, Return is a new line.
  const box = tp.locator('textarea[data-tell]');
  expect(await box.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
  const vh = page.viewportSize()!.height, bb = (await tp.locator('.tp-say').boundingBox())!;
  expect(bb.y + bb.height).toBeGreaterThan(vh - 2);
  await box.tap(); await box.press('a'); await box.press('Enter'); await box.press('b');
  await expect(box).toHaveValue('a\nb');
  await box.blur();
  // Back, forward, reload.
  await page.goBack();
  await expect(page).toHaveURL(/#\/topics$/);
  await expect(page.locator('#tlist .topic')).toHaveCount(2);
  await expect(page.locator('#tabbar')).toBeVisible();
  await page.goForward();
  await expect(tp.locator('.tp-title')).toBeVisible();
  await page.reload();
  await expect(tp.locator('.tp-title')).toBeVisible();
  await expect(tp.locator('textarea[data-tell]')).toBeVisible();
  await tp.locator('[data-topicback]').tap();
  await expect(page).toHaveURL(/#\/topics$/);
  await expect(page.locator('#tpage .tp-title')).toHaveCount(0);
});

test('a live card folds min, open, full on a tap: full shows every step and the last calls; the picture opens the gallery, swiped sideways', async ({ page }) => {
  await page.goto(`${c.base}/#/topics/alpha`);
  const lane = page.locator('#tpage .lane').nth(0);
  await expect(lane).toHaveAttribute('data-fold', 'open');
  await tapAt(page, '#tpage .lane >> nth=0', 0.3, 0.05);
  await expect(lane).toHaveAttribute('data-fold', 'full');
  await expect(lane.locator('.steps li:visible')).toHaveCount(4);
  await expect(lane.locator('.raw li').first()).toBeVisible();
  await shot(page, 'topic-live-full');
  await tapAt(page, '#tpage .lane >> nth=0', 0.3, 0.05);
  await expect(lane).toHaveAttribute('data-fold', 'min');
  await tapAt(page, '#tpage .lane >> nth=1', 0.3, 0.2);
  await expect(page.locator('#tpage .lane').nth(1)).toHaveAttribute('data-fold', 'open');
  // The picture.
  await tapAt(page, '#tpage .lane >> nth=0', 0.3, 0.05);
  await lane.locator('.lshot').tap();
  await expect(page.locator('#overlay .gal-main img')).toBeVisible();
  await expect(page.locator('#overlay .gal-cap')).toContainText('1 of 2');
  await touchDrag(page, '#overlay .gal-main', -160, 0);
  await expect(page.locator('#overlay .gal-cap')).toContainText('2 of 2');
  await touchDrag(page, '#overlay .gal-main', 160, 0);
  await expect(page.locator('#overlay .gal-cap')).toContainText('1 of 2');
  expect((await page.locator('#overlay .ph .x').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.locator('#overlay .ph .x').tap();
  await expect(page.locator('#overlay .panel')).toHaveCount(0);
});

test('Timeline goes newest first, 30 at a time; Files lists the links and the pictures as a grid', async ({ page }) => {
  await page.goto(`${c.base}/#/topics/alpha`);
  await page.locator('#tpage [data-seg="timeline"]').tap();
  const li = page.locator('#tpage .tp-story li:not(.day)');
  await expect(li).toHaveCount(30);
  await expect(li.first()).toContainText('event number 40');
  await page.locator('#tpage [data-tlmore]').tap();
  await expect(li).toHaveCount(40);
  await expect(li.last()).toContainText('event number 1');
  await expect(page.locator('#tpage [data-tlmore]')).toHaveCount(0);
  await shot(page, 'topic-timeline');
  await page.locator('#tpage [data-seg="files"]').tap();
  await expect(page.locator('#tpage [data-seg="files"]')).toHaveText('Files · 3');
  await expect(page.locator('#tpage .tp-files .chip').first()).toContainText('Shield PR');
  await expect(page.locator('#tpage .tp-grid .thumb')).toHaveCount(2);
  // The pictures load (not black boxes).
  // Newest first: back.png was added after front.png.
  await expect.poll(() => page.locator('#tpage .tp-grid img').evaluateAll(els => els.map(e => (e as HTMLImageElement).naturalWidth))).toEqual([192, 256]);
  await shot(page, 'topic-files');
  // The segment picked stays for the topic.
  await page.reload();
  await expect(page.locator('#tpage [data-seg="live"]')).toHaveClass(/on/);
  // A topic without a worker opens on Timeline, with Live and Files greyed out.
  await page.goto(`${c.base}/#/topics/shipped`);
  await expect(page.locator('#tpage [data-seg="timeline"]')).toHaveClass(/on/);
  await expect(page.locator('#tpage [data-seg="live"]')).toBeDisabled();
});

test('Close: a row swiped left opens on Close and a tap there closes it, with Undo; a short swipe or a tap shuts it again', async ({ page }) => {
  await touchDrag(page, row('alpha'), -40, 0);
  await expect(page.locator(row('alpha'))).not.toHaveClass(/revealed/);
  await touchDrag(page, row('alpha'), -120, 0);
  await expect(page.locator(row('alpha'))).toHaveClass(/revealed/);
  await shot(page, 'topics-close');
  // A tap on the row (not the click a swipe brings) shuts it and opens nothing.
  await page.waitForTimeout(700);
  await page.locator(`${row('alpha')} .tbtn`).tap();
  await expect(page.locator(row('alpha'))).not.toHaveClass(/revealed/);
  await expect(page).toHaveURL(/#\/topics$/);
  await touchDrag(page, row('alpha'), -120, 0);
  await expect(page.locator(`${row('alpha')} .tclose`)).toBeInViewport();
  await page.locator(`${row('alpha')} .tclose`).tap();
  await expect(page.locator('#toast')).toContainText('Closed Evrloot 3D items');
  await expect(page.locator(row('alpha'))).toHaveCount(0);
  await page.locator('#toast button').tap();
  await expect(page.locator(row('alpha'))).toHaveCount(1);
});

test('the ••• menu closes the topic and goes back to the list; an archived topic opens as a page with Reopen', async ({ page }) => {
  await page.locator(`${row('beta')} .tbtn`).tap();
  await page.locator('#tpage [data-tpmore]').tap();
  const menu = page.locator('#tpage .tp-menu');
  await expect(menu).toBeVisible();
  await shot(page, 'topic-menu');
  // A tap outside shuts it, and does nothing else.
  await tapAt(page, '#tpage .tp-seg', 0.5, 0.5);
  await expect(menu).toBeHidden();
  await expect(page.locator('#tpage [data-seg="live"]')).toHaveClass(/on/);
  await page.locator('#tpage [data-tpmore]').tap();
  await expect(menu).toBeVisible();
  await menu.locator('[data-menuclose]').tap();
  await expect(page).toHaveURL(/#\/topics$/);
  await expect(page.locator('#toast')).toContainText('Closed Cockpit on the phone');
  await expect(page.locator(row('beta'))).toHaveCount(0);
  await page.locator('#views [data-view="archive"]').tap();
  await expect(page.locator('#tarch .arch')).toHaveCount(2);
  await tapAt(page, '#tarch .arch[data-arch="old"]');
  await expect(page).toHaveURL(/#\/topics\/old$/);
  await expect(page.locator('#tpage .tp-title')).toHaveText('Tempo booking');
  await page.locator('#tpage [data-reopen]').tap();
  await expect(page.locator('#toast')).toContainText('Reopened');
  // Reopened, the page is the live topic's.
  await expect(page.locator('#tpage .tp-seg')).toBeVisible();
});

test('every target on the list, each part of the topic page and the worker sheet is at least 44 pt', async ({ page }) => {
  const small = () => page.evaluate(() => [...document.querySelectorAll('button, a[href], input, textarea, summary, [role="button"]')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && !e.closest('#tabbar'); })
    .map(e => ({ e, r: e.getBoundingClientRect() })).filter(({ r }) => r.width < 44 || r.height < 44)
    .map(({ e, r }) => `${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]} ${Math.round(r.width)}x${Math.round(r.height)}`));
  await page.locator('[data-shipfold]').tap();
  expect(await small(), 'list').toEqual([]);
  await page.locator('[data-pill="w-alpha"]').tap();
  await expect(page.locator('#wsheet .ws-h')).toBeVisible();
  expect(await small(), 'sheet').toEqual([]);
  await page.locator('#wsheet [data-wtopic]').tap();
  for (const seg of ['live', 'timeline', 'files']) {
    await page.locator(`#tpage [data-seg="${seg}"]`).tap();
    expect(await small(), seg).toEqual([]);
  }
  await page.locator('#tpage [data-seg="live"]').tap();
  await tapAt(page, '#tpage .lane >> nth=0', 0.3, 0.05);
  await expect(page.locator('#tpage .lane').first()).toHaveAttribute('data-fold', 'full');
  expect(await small(), 'a full card').toEqual([]);
  await page.locator('#tpage [data-tpmore]').tap();
  expect(await small(), 'menu').toEqual([]);
});

test('a topic page left for another tab is gone when Topics comes back; the To-dos tab bar returns', async ({ page }) => {
  await page.locator(`${row('alpha')} .tbtn`).tap();
  await expect(page.locator('#tabbar')).toBeHidden();
  await page.locator('#tpage textarea[data-tell]').tap();
  await page.locator('#tpage [data-topicback]').tap();
  await expect(page.locator('body')).not.toHaveClass(/typing/);
  await expect(page.locator('#tabbar')).toBeVisible();
  await page.locator('#tabbar [data-go="calls"]').tap();
  await page.locator('#tabbar [data-go="topics"]').tap();
  await expect(page.locator('#tlist .topic')).toHaveCount(2);
});

// Review round 1.
test('Answer the call opens the worker\'s own call by its key; a call gone meanwhile opens none, and says so', async ({ page }) => {
  await page.locator('[data-pill="w-gamma"]').tap();
  const btn = page.locator('#wsheet [data-wanswer]');
  const key = await btn.getAttribute('data-wanswer');
  expect(key).toMatch(/^worker:w-gamma@/);
  // A key no longer open (answered on another device): nothing opens, the sheet stays, the bar answers no other call.
  await btn.evaluate(b => { (b as HTMLElement).dataset.wanswer = 'worker:w-gamma@2026-01-01T00:00:00Z'; });
  await btn.tap();
  await expect(page.locator('#toast')).toContainText('answered or gone');
  await expect(page).toHaveURL(/#\/topics$/);
  await expect(page.locator('#wsheet')).toBeVisible();
  // Drawn again, the button is the live call's, and it opens exactly that one.
  await page.locator('#wsheet [data-sheetx]').tap();
  await page.locator('[data-pill="w-gamma"]').tap();
  await page.locator('#wsheet [data-wanswer]').tap();
  await expect(page).toHaveURL(/#\/calls$/);
  await expect(page.locator('.card .opts')).toHaveAttribute('data-key', key!);
});

test('a topic link from Talk or from a to-do opens that topic\'s page on the Topics tab', async ({ page }) => {
  await page.locator('#tabbar [data-go="todos"]').tap();
  await page.locator('#todos .todo[data-key="T-3"] [data-ttopic="alpha"]').tap();
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await expect(page.locator('#tpage .tp-title')).toContainText('Evrloot 3D items');
  await page.locator('#tpage [data-topicback]').tap();
  await page.locator('#tabbar [data-go="talk"]').tap();
  const tag = page.locator('#talk .tk-tag[data-tktopic="alpha"]').first();
  await expect(tag).toBeVisible();
  await tag.tap();
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await expect(page.locator('#tpage .tp-title')).toBeVisible();
  await expect(page.locator('#talk')).toBeHidden();
});

test('Hide recent activity on a full live card folds the calls away, and Show brings them back', async ({ page }) => {
  await page.goto(`${c.base}/#/topics/alpha`);
  const lane = page.locator('#tpage .lane').first();
  await tapAt(page, '#tpage .lane >> nth=0', 0.3, 0.05);
  await expect(lane).toHaveAttribute('data-fold', 'full');
  await expect(lane.locator('.raw')).toBeVisible();
  await lane.locator('[data-raw]').tap();
  await expect(lane.locator('.raw')).toHaveCount(0);
  await expect(lane.locator('[data-raw]')).toContainText('Show recent activity');
  await expect(lane).toHaveAttribute('data-fold', 'full');
  // A poll keeps it folded away.
  await page.waitForTimeout(2500);
  await expect(lane.locator('.raw')).toHaveCount(0);
  await lane.locator('[data-raw]').tap();
  await expect(lane.locator('.raw')).toBeVisible();
});

test('Files shows the newest 12 pictures, each loaded as it comes near, and the rest a page at a time', async ({ page }) => {
  const f = join(c.dir, 'topics', 'alpha.json'), t = JSON.parse(readFileSync(f, 'utf8'));
  const more = Array.from({ length: 20 }, (_, i) => { const p = join(c.dir, 'wt-w-alpha', 'shots', `extra-${String(i).padStart(2, '0')}.png`); writeFileSync(p, iconPng(64)); return { label: `extra ${i}`, url: p }; });
  writeFileSync(f, JSON.stringify({ ...t, links: [...t.links, ...more] }));
  await page.goto(`${c.base}/#/topics/alpha`);
  await page.locator('#tpage [data-seg="files"]').tap();
  const thumbs = page.locator('#tpage .tp-grid .thumb');
  await expect(thumbs).toHaveCount(12);
  await expect(thumbs.first()).toHaveAttribute('aria-label', 'extra-19.png');
  expect(await page.locator('#tpage .tp-grid img').evaluateAll(els => els.every(e => (e as HTMLImageElement).loading === 'lazy'))).toBe(true);
  // A picture opens at its own place in the gallery.
  await thumbs.first().tap();
  await expect(page.locator('#overlay .gal-cap')).toContainText('extra-19.png');
  await page.locator('#overlay .ph .x').tap();
  await page.locator('#tpage [data-filesmore]').tap();
  await expect(thumbs).toHaveCount(22);
  await expect(page.locator('#tpage [data-filesmore]')).toHaveCount(0);
});

test('a sheet drag the system cancels leaves the sheet where it was', async ({ page }) => {
  await page.locator('[data-pill="w-alpha"]').tap();
  await page.evaluate(() => {
    const el = document.querySelector('#wsheet .grab')!, y = el.getBoundingClientRect().top + 10;
    const fire = (type: string, dy: number) => { const e = new Event(type, { bubbles: true }); Object.defineProperty(e, 'touches', { value: type === 'touchcancel' ? [] : [{ identifier: 3, target: el, clientX: 100, clientY: y + dy }] }); el.dispatchEvent(e); };
    fire('touchstart', 0); fire('touchmove', 60); fire('touchcancel', 60);
  });
  await expect(page.locator('#wsheet')).toBeVisible();
  expect(await page.locator('#wsheet').evaluate(e => (e as HTMLElement).style.transform)).toBe('');
  // The next touch is a fresh one: a tap on the grabber neither closes nor moves it.
  await touchDrag(page, '#wsheet .grab', 0, 4);
  await expect(page.locator('#wsheet')).toBeVisible();
});

test('a tap anywhere on a topic row opens it: its chips and its padding too', async ({ page }) => {
  await tapAt(page, `${row('alpha')} .chipbox .st`, 0.5, 0.5);
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
  await page.locator('#tpage [data-topicback]').tap();
  const r = (await page.locator(`${row('alpha')} .tgrid`).boundingBox())!;
  await page.touchscreen.tap(r.x + r.width - 6, r.y + r.height - 4);
  await expect(page).toHaveURL(/#\/topics\/alpha$/);
});

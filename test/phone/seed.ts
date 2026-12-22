// The ledger the phone tests run on: two open decisions (the server fixture's D-7 and D-8), three to-dos (one overdue),
// two topics with a running worker, a routine whose last run wants a look, and a talk transcript with one orch reply.
import { test as base, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startCockpit, type Cockpit } from '../fixtures/cockpit-server.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const day = (offset: number) => { const d = new Date(Date.now() + offset * 864e5); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const stamp = (d = new Date()) => `${day(0)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function seed(dir: string) {
  const json = (p: string, v: unknown) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), `${JSON.stringify(v, null, 2)}\n`); };
  const todo = (id: string, text: string, due?: string, more: object = {}) => json(`todos/${id}.json`, { id, text, source: { kind: 'you' }, ...(due ? { due } : {}), status: 'open', owner: 'lucas', links: [], created: `${day(-3)} 09:00`, updated: `${day(-3)} 09:00`, ...more });
  todo('T-1', 'Answer Alex whether the infrastructure terms are in the contract', day(-2), {
    context: 'Alex asked on 17.12. whether the offer names the infrastructure duties; the contract draft is in the shared folder.',
    next: 'Read section 4 of the draft and reply to Alex with yes or no.', links: [{ label: 'Contract draft', url: 'https://example.com/draft' }] });
  todo('T-2', 'Confirm the meeting with ITC for Thursday 10:00', day(1));
  todo('T-3', 'Send ITC a rough overview of the project');
  json('topics/alpha.json', { id: 'alpha', title: 'Evrloot 3D items', stage: 'build', line: 'Shield fits for the Behemoth', summary: '', links: [], events: [], opened: `${day(-1)} 09:00`, match: ['w-alpha'] });
  json('topics/beta.json', { id: 'beta', title: 'Cockpit on the phone', stage: 'plan', line: 'Concept done, building the shell', summary: '', links: [], events: [], opened: `${day(-1)} 10:00` });
  json('workers.json', [{ name: 'w-alpha', repo: 'game', task: 'Fit the Behemoth shield', branch: 'orch/w-alpha', worktree: join(dir, 'wt-alpha'), pane: 'w9:p1', status: 'running', started: stamp(new Date(Date.now() - 20 * 60_000)), topic: 'alpha' }]);
  mkdirSync(join(dir, 'routines'), { recursive: true });
  writeFileSync(join(dir, 'routines', 'nightly.md'), '# nightly\nSchedule: daily 03:00\nMode: headless\nStatus: active\n\nRun the nightly checks\n');
  // A minute ago, so the run and today's notes file are the same local day.
  json('routines/state.json', { nightly: { last: new Date(Date.now() - 60_000).toISOString() } });
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', `${day(0)}.md`), '- nightly: failed on the perf step, needs a look\n');
  const transcript = join(dir, 'home', '.claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'orch-sid.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  writeFileSync(transcript, [
    { type: 'user', timestamp: at(120), origin: { kind: 'human' }, message: { role: 'user', content: 'Cockpit: Lucas wrote: "How are the shields?"' } },
    { type: 'assistant', timestamp: at(110), message: { role: 'assistant', content: [{ type: 'text', text: 'The Behemoth shield passed the critic and ships with the next deploy.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: at(109) },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
}

// A finger moving by dx, dy px from on (a selector; first match), as touch events: WebKit builds them where it can,
// else plain events carrying the touches. Playwright has no swipe; this proves the page's handling, not the feel.
export async function touchDrag(page: Page, on: string, dx: number, dy: number) {
  await page.evaluate(async ({ dx, dy, on }) => {
    const el = document.querySelector(on)!, box = el.getBoundingClientRect();
    const x0 = dx < 0 ? box.right - 20 : box.left + Math.min(20, box.width / 2), y0 = box.top + Math.min(10, box.height / 2);
    const fire = (type: string, x: number, y: number) => {
      const t = { identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
      let e: Event;
      try { const touch = new Touch(t as TouchInit); e = new TouchEvent(type, { touches: type === 'touchend' ? [] : [touch], changedTouches: [touch], bubbles: true }); }
      catch { e = new Event(type, { bubbles: true }); Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [t] }); }
      el.dispatchEvent(e);
    };
    fire('touchstart', x0, y0);
    for (let i = 1; i <= 10; i++) { fire('touchmove', x0 + (dx * i) / 10, y0 + (dy * i) / 10); await new Promise(r => setTimeout(r, 16)); }
    fire('touchend', x0 + dx, y0 + dy);
  }, { dx, dy, on });
}
// A pull down by dy px from on (the page itself by default).
export const pull = (page: Page, dy: number, on = 'body') => touchDrag(page, on, 0, dy);

// One seeded cockpit per spec file and worker; the specs share it read-mostly.
export const test = base.extend<{}, { cockpit: Cockpit }>({
  cockpit: [async ({}, use) => {
    const c = await startCockpit({ seed });
    await use(c);
    c.stop();
  }, { scope: 'worker' }],
});
export { expect } from '@playwright/test';

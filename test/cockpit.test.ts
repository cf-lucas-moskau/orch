import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietEvents, routineResult, routineRows, routineTag, seats, topicFiles, workersBar } from '../src/cockpit.ts';
import type { Worker } from '../src/dispatch.ts';
import type { Routine } from '../src/routines.ts';
import { deriveTopic, type Topic } from '../src/topics.ts';

const NOTES = `- 03:07 kurswert nightly: 57 new on mobile.de, 74 on AutoScout24, 64 deals; dashboard 200. Disk hygiene: 26.0 GB free, D-157.

## evr perf nightly
- 05:37 exit 1 (drift named): market enterMs 512 to 962.5 ms (+88 % in 7 days). Needs a look.
- 07:30 pipeline-ki 07:30: exit 0, 7 new contacts in 3 accounts, 29 possible new leads, 0 errors.
`;
const LOG = '- 2026-12-09 03:01 disk-hygiene: free 25.7 GB before, 26.0 GB after\n- 2026-12-09 07:30 routine pipeline-ki (orch, slot 2026-12-09 07:30): ok, handed to orch';

test('a routine\'s result is the note sentence that names it, under its heading, or its own log line', () => {
  assert.equal(routineResult('kurswert-nightly', NOTES), '57 new on mobile.de, 74 on AutoScout24, 64 deals; dashboard 200.');
  assert.equal(routineResult('disk-hygiene', NOTES), '26.0 GB free, D-157.', 'the sentence, not the kurswert line it sits in');
  assert.equal(routineResult('evr-perf-nightly', NOTES), 'Exit 1 (drift named): market enterMs 512 to 962.5 ms (+88 % in 7 days). Needs a look.');
  assert.equal(routineResult('pipeline-ki', NOTES), 'Exit 0, 7 new contacts in 3 accounts, 29 possible new leads, 0 errors.');
  assert.equal(routineResult('disk-hygiene', '', LOG), 'Free 25.7 GB before, 26.0 GB after');
  assert.equal(routineResult('tempo-book', NOTES), undefined);
});

test('a routine is tagged by what came out: an open decision, something to look at, or OK', () => {
  const open = new Set(['D-157']);
  assert.deepEqual(routineTag('26.0 GB free, D-157.', open), { kind: 'ask', label: 'D-157' });
  assert.deepEqual(routineTag('26.0 GB free, D-150.', open), { kind: 'ok', label: 'OK' }, 'a closed decision is no ask');
  assert.deepEqual(routineTag('Exit 1 (drift named). Needs a look.', open), { kind: 'look', label: 'LOOK' });
  assert.deepEqual(routineTag('Exit 0, 29 possible new leads, 0 errors.', open), { kind: 'ok', label: 'OK' });
  assert.deepEqual(routineTag('2 errors in the sync', open), { kind: 'look', label: 'LOOK' });
});

test('routine rows come newest first with their result, and the next run is the earliest due', () => {
  const r = (name: string, schedule: string, paused = false): Routine => ({ name, schedule, mode: 'orch', repo: '', tools: '', paused, prompt: 'x' });
  const now = new Date(2026, 11, 9, 11, 40);
  const iso = (h: number, m: number) => new Date(2026, 11, 9, h, m).toISOString();
  const { rows, next } = routineRows(
    [r('disk-hygiene', 'daily 03:00'), r('pipeline-ki', 'weekdays 07:30,15:00'), r('never-ran', 'daily 09:00'), r('old', 'daily 23:00', true)],
    { 'disk-hygiene': { last: iso(3, 0) }, 'pipeline-ki': { last: iso(7, 30), result: '2026-12-09 07:30 ok: handed to orch' }, old: { last: iso(1, 0), result: '2026-12-09 01:00 ok: handed to orch' } },
    { '2026-12-09': NOTES }, LOG, new Set(['D-157']), now);
  assert.deepEqual(rows, [
    { name: 'pipeline-ki', at: '2026-12-09 07:30', result: 'Exit 0, 7 new contacts in 3 accounts, 29 possible new leads, 0 errors.', kind: 'ok', label: 'OK' },
    { name: 'disk-hygiene', at: '2026-12-09 03:00', result: '26.0 GB free, D-157.', kind: 'ask', label: 'D-157' },
    { name: 'old', at: '2026-12-09 01:00', result: 'ok: handed to orch', kind: 'paused', label: 'PAUSED' },
  ]);
  assert.deepEqual(next, { name: 'pipeline-ki', at: '2026-12-09 15:00' });
});

test('quiet events are the watcher turns orch handled and routine handoffs, newest first', () => {
  const ev = (ts: string, event: string, extra: object) => ({ ts, sid: 'o', event, cwd: '/orch', prompt: '', msg: '', ...extra });
  const feed = [
    ev('2026-12-09T09:10:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:10:30Z', 'Stop', { msg: '**ACCOUNT switched** to tiki-gmbh, no restart\nmore' }),
    ev('2026-12-09T09:20:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:21:00Z', 'UserPromptSubmit', { prompt: 'Lucas typed this' }),
    ev('2026-12-09T09:22:00Z', 'Stop', { msg: 'answer to Lucas' }),
    ev('2026-12-08T09:00:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:30:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:31:00Z', 'Stop', { msg: 'Should I merge PR 12 now?' }),
    ev('2026-12-09T09:40:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:41:00Z', 'Stop', { msg: `The review is through. ${'Three findings block it. '.repeat(10)}` }),
  ];
  const q = quietEvents(feed, LOG, '2026-12-09T00:00:00Z');
  const local = (iso: string) => { const d = new Date(iso); return `2026-12-09 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  assert.deepEqual(q, [
    { ts: local('2026-12-09T09:20:00Z'), text: 'watcher line, nothing new' },
    { ts: local('2026-12-09T09:10:00Z'), text: 'ACCOUNT switched to tiki-gmbh, no restart' },
    { ts: '2026-12-09 07:30', text: 'routine pipeline-ki: ok, handed to orch' },
  ].sort((a, b) => b.ts.localeCompare(a.ts)));
});

test('the workers bar splits running workers by whether herdr still shows their pane', () => {
  const w = (name: string, pane: string, status = 'running') => ({ name, pane, status } as Worker);
  const ws = [w('a', 'p1'), w('b', 'p2'), w('c', 'p3', 'closed')];
  assert.deepEqual(workersBar(ws, new Set(['p1']), 8), { cap: 8, running: ['a'], parked: ['b'] });
  assert.deepEqual(workersBar(ws, null, 8), { cap: 8, running: ['a', 'b'], parked: [] }, 'herdr unreadable: nothing is called parked');
});

test('seats show each organization\'s week and 5 h window, the live login\'s marked', () => {
  const accounts = [{ name: 'tiki-institut', orgId: 'o1' }, { name: 'tiki-gmbh', orgId: 'o2' }];
  const state = { usage: { 'tiki-gmbh': { fiveHour: { pct: 29, resetsAt: 0 }, sevenDay: { pct: 30, resetsAt: 0 }, at: 5 } } };
  assert.deepEqual(seats(accounts, state, 'o2'), [
    { name: 'tiki-institut', active: false, week: null, fiveHour: null, at: null },
    { name: 'tiki-gmbh', active: true, week: 30, fiveHour: 29, at: 5 },
  ]);
});

test('a topic\'s files: screenshots from its links, decisions and worker reports; markdown from links, decisions, reviews and briefs', () => {
  const t: Topic = { id: 'hub', title: 'Hub', stage: 'build', line: '', summary: '', opened: '2026-12-09 00:00', match: ['tiki-hub'],
    links: [{ label: 'Shot', url: '/s/a.png' }, { label: 'Handover', url: '/h/README.md' }, { label: 'PR', url: 'https://github.com/o/tiki-hub/pull/4' }], events: [] };
  const w = { name: 'hub-public', repo: 'tiki-hub', sid: 's1', worktree: '/w', branch: 'orch/hub-public', status: 'running', started: '2026-12-09 01:00' } as Worker;
  const decisions = [{ id: 'D-1', md: '# D-1: x\n\n- Session: hub-public\n- Status: accepted\n\nSee /s/d.png' }];
  const log = '- 2026-12-09 02:00 review tiki-hub orch/hub-public: 1 agreed -> reviews/r.md';
  const v = deriveTopic(t, { root: '/orch', workers: [w], items: [], decisions, log, routines: {} });
  const feed = [{ ts: 'x', sid: 's1', event: 'Stop', cwd: '/w', prompt: '', msg: 'done, see /s/w.png', tail: '' }, { ts: 'x', sid: 'other', event: 'Stop', cwd: '/o', prompt: '', msg: '/s/no.png' }];
  assert.deepEqual(topicFiles(v, [], decisions, feed, [w], '/orch'), {
    media: ['/s/a.png', '/s/d.png', '/s/w.png'],
    docs: ['/h/README.md', '/orch/decisions/D-1.md', '/orch/reviews/r.md', '/orch/briefs/hub-public.md'],
  });
});

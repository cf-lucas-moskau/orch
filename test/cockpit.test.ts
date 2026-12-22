import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cockpitRev, manifest, requestOrigins, sameOrigin, tailscaleSelf, type AccessInput, inFolder, isTailnetIp, parkedWhy, probeAllowed, tailnetLookup, quietEvents, routineResult, routineRows, routineTag, seats, topicFiles, unsorted, workerCards, workerNow, workersBar } from '../src/cockpit.ts';
import { planPatch } from '../src/cockpit-patch.js';
import { linkView } from '../src/cockpit-links.js';
import { FILES_STEP, LANE_NEXT, badges, laneFold, mediaPage, pillsOf, pullAction, replyMark, segmentOf, sheetDrop, swipeLater, swipeLock, tabOf, timelineOf, todoSwipe, topicReveal, viewOf } from '../src/cockpit-shell.js';
import { createServer, get as httpGet } from 'node:http';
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
    ev('2026-12-09T09:50:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
    ev('2026-12-09T09:50:30Z', 'Stop', { sid: 'lead', msg: 'the lead in the same folder' }),
    ev('2026-12-09T09:51:00Z', 'Stop', { msg: '' }),
    ev('2026-12-09T09:55:00Z', 'UserPromptSubmit', { prompt: '<task-notification>' }),
  ];
  const q = quietEvents(feed, LOG, '2026-12-09T00:00:00Z');
  const local = (iso: string) => { const d = new Date(iso); return `2026-12-09 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  // 09:20 was cut short by Lucas's own prompt, 09:30 asked, 09:40 reported, 09:55 still runs: none of them quiet.
  assert.deepEqual(q, [
    { ts: local('2026-12-09T09:50:00Z'), text: 'watcher line, nothing new' },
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
  const decisions = [{ id: 'D-1', md: '# D-1: x\n\n- Session: hub-public\n- Opened: 2026-12-09 01:30\n- Status: accepted\n\nSee /s/d.png' },
    { id: 'D-0', md: '# D-0: older\n\n- Session: hub-public\n- Opened: 2026-11-01 10:00\n- Status: accepted\n\nSee /s/old.png' }];
  const log = '- 2026-12-09 02:00 review tiki-hub orch/hub-public: 1 agreed -> reviews/r.md';
  const v = deriveTopic(t, { root: '/orch', workers: [w], items: [], decisions, log, routines: {} });
  const feed = [{ ts: 'x', sid: 's1', event: 'Stop', cwd: '/w', prompt: '', msg: 'done, see /s/w.png', tail: '' }, { ts: 'x', sid: 'other', event: 'Stop', cwd: '/o', prompt: '', msg: '/s/no.png' }];
  assert.deepEqual(topicFiles(v, [], decisions, feed, [w], '/orch'), {
    media: ['/s/a.png', '/s/d.png', '/s/w.png'],
    docs: ['/h/README.md', '/orch/decisions/D-1.md', '/orch/reviews/r.md', '/orch/briefs/hub-public.md'],
  });
});

test('the preview probe reaches only topic links on tailnet hosts', () => {
  const links = new Set(['https://spare-mbp.tailaf0ef9.ts.net:8443/', 'http://100.75.11.36:3000/', 'http://127.0.0.1:7399/', 'http://localhost:5432/',
    'http://192.168.1.4/', 'https://example.com/', 'file:///etc/passwd', 'http://u:p@spare-mbp.tailaf0ef9.ts.net/']);
  assert.deepEqual([...links].filter(u => probeAllowed(u, links)), ['https://spare-mbp.tailaf0ef9.ts.net:8443/', 'http://100.75.11.36:3000/']);
  assert.equal(probeAllowed('http://100.75.11.36:6379/', links), false, 'another port of a listed host is not listed');
  assert.equal(probeAllowed('http://100.128.0.1/', new Set(['http://100.128.0.1/'])), false, 'outside 100.64.0.0/10');
});

test('the probe connects only to tailnet addresses: a ts.net name resolving to loopback is never reached', async () => {
  assert.deepEqual(['100.64.0.1', '100.127.255.254', '::ffff:100.75.11.36', 'fd7a:115c:a1e0::1'].map(isTailnetIp), [true, true, true, true]);
  assert.deepEqual(['127.0.0.1', '10.0.0.4', '192.168.1.4', '100.128.0.1', '100.63.0.1', '::1', 'fe80::1'].map(isTailnetIp), [false, false, false, false, false, false, false]);
  let hits = 0;
  const server = createServer((_q, r) => { hits++; r.end('ok'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const rebound = tailnetLookup((_h, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    const err = await new Promise<string>(done => {
      const req = httpGet(`http://box.tailaf0ef9.ts.net:${port}/`, { lookup: rebound as never }, () => done('reached'));
      req.on('error', e => done(e.message));
    });
    assert.match(err, /resolves outside the tailnet/);
    assert.equal(hits, 0, 'no request reached the loopback service');
    const mixed = tailnetLookup((_h, cb) => cb(null, [{ address: '100.75.11.36', family: 4 }, { address: '127.0.0.1', family: 4 }]));
    assert.match(await new Promise<string>(done => mixed('x.ts.net', {}, e => done(e?.message ?? 'ok'))), /outside the tailnet/, 'one bad address is enough to refuse');
    const fine = tailnetLookup((_h, cb) => cb(null, [{ address: '100.75.11.36', family: 4 }]));
    assert.equal(await new Promise<string>(done => fine('x.ts.net', {}, (e, a) => done(e ? e.message : String(a)))), '100.75.11.36');
  } finally { server.close(); }
});

test('orch\'s feed events are found however the hook spelled its folder', () => {
  assert.equal(inFolder('/Users/lucas/orch/', ['/Users/lucas/orch']), true);
  assert.equal(inFolder('/private/var/folders/x/orch', ['/var/folders/x/orch']), true);
  assert.equal(inFolder('/Users/lucas/orch-cockpit', ['/Users/lucas/orch']), false);
});

test('worker squares: what each worker does now, its stage and topic; parked ones say why', () => {
  const w = (name: string, pane: string, extra: Partial<Worker> = {}) => ({ name, pane, repo: 'evrloot-next', task: `task of ${name}\nmore`, status: 'running', started: '2026-12-09 10:00', ...extra } as Worker);
  const log = [
    '- 04.12. 11:34 Lucas: "stop the artwork stuff now". pin-fist halted mid-gates.',
    '- 2026-12-08 13:06 ended idle sessions (Lucas asked why so many idle): tiki-strategie, pin-fist, tablet-sf; ids in scratch.',
    '- 2026-12-09 10:30 gates checker: all passed',
  ].join('\n');
  const cards = workerCards([w('builder', 'p1'), w('checker', 'p2'), w('asker', 'p3'), w('pin-fist', 'gone'), w('done', 'p9', { status: 'closed' })],
    new Map([['p1', 'working'], ['p2', 'idle'], ['p3', 'blocked']]),
    { log, now: { builder: 'said: tests pass' }, topicOf: { builder: 'ask' }, asks: new Set(['asker']) });
  assert.deepEqual(cards.map(c => [c.name, c.stage, c.status, c.topic ?? '', c.why ?? '']), [
    ['builder', 'build', 'working', 'ask', ''], ['checker', 'check', 'idle', '', ''], ['asker', 'you', 'blocked', '', ''],
    ['pin-fist', 'parked', 'parked', '', '08.12. 13:06: ended idle sessions (Lucas asked why so many idle): tiki-strategie, pin-fist, tablet-sf; ids in scratch.'],
  ]);
  assert.equal(cards[0].task, 'task of builder');
  assert.deepEqual(unsorted(cards).map(c => c.name), ['checker', 'asker', 'pin-fist'], 'running and parked workers no topic claims are listed, never dropped');
  const nightly = workerCards([w('disk-hygiene-1209-0300', 'p1', { routine: 'disk-hygiene' })], new Map([['p1', 'working']]), { log: '', now: {}, topicOf: {}, asks: new Set() });
  assert.deepEqual([nightly[0].routine, unsorted(nightly)], ['disk-hygiene', []], 'a routine worker shows under routines, not Unsorted');
  assert.equal(parkedWhy('pin', log), 'its pane is gone in herdr; the worktree is kept', 'pin is not pin-fist');
  assert.equal(parkedWhy('x', log, 'D-148'), 'waits on D-148');
  assert.equal(workerNow([
    { ts: '1', sid: 's', event: 'UserPromptSubmit', cwd: '', prompt: 'fix the gate', msg: '' },
    { ts: '2', sid: 's', event: 'Stop', cwd: '', prompt: '', msg: '**Done.** Gates pass.\nmore' },
  ]), 'said: Done. Gates pass.');
});

test('a poll that brings nothing new patches nothing: same rows keep their nodes, one change rebuilds one row', () => {
  const rows = [{ key: 'D-1', sig: 'a' }, { key: 'D-2', sig: 'b' }, { key: 'D-3', sig: 'c' }];
  assert.deepEqual(planPatch(rows, rows), { keep: ['D-1', 'D-2', 'D-3'], rebuild: [], add: [], remove: [], reorder: false, idle: true });
  assert.deepEqual(planPatch(rows, [{ key: 'D-1', sig: 'a' }, { key: 'D-2', sig: 'B' }, { key: 'D-3', sig: 'c' }]),
    { keep: ['D-1', 'D-3'], rebuild: ['D-2'], add: [], remove: [], reorder: false, idle: false });
  assert.deepEqual(planPatch(rows, [{ key: 'D-1', sig: 'a' }, { key: 'D-3', sig: 'c' }, { key: 'D-4', sig: 'd' }]),
    { keep: ['D-1', 'D-3'], rebuild: [], add: ['D-4'], remove: ['D-2'], reorder: false, idle: false }, 'a row leaving moves no other');
  assert.equal(planPatch(rows, [rows[1], rows[0], rows[2]]).reorder, true);
  assert.equal(cockpitRev({ a: 1, b: [2] }), cockpitRev({ a: 1, b: [2] }));
  assert.notEqual(cockpitRev({ a: 1 }), cockpitRev({ a: 2 }));
});

test('access: this Mac is trusted, tailscale serve passes only the owner\'s login, the tailnet listener only the cookie', () => {
  const base = { port: 7390, hosts: ['127.0.0.1', '100.75.11.36'], magicDns: 'spare-mbp.tailaf0ef9.ts.net', owner: 'lucas@example.com', cookie: false, forwarded: false };
  const local = (host: string, extra: Partial<AccessInput> = {}) => access({ ...base, listener: 'local', host, ...extra });
  const tailnet = (host: string, extra: Partial<AccessInput> = {}) => access({ ...base, listener: 'tailnet', host, ...extra });
  const served = { forwarded: true, login: 'lucas@example.com' };

  assert.equal(local('127.0.0.1:7390'), 'ok', 'a browser on this Mac');
  assert.equal(local('localhost:7390'), 'ok');
  assert.equal(local('evil.example:7390'), 'host', 'a rebinding name');
  assert.equal(local('127.0.0.1:9999'), 'host', 'another port');

  assert.equal(local('spare-mbp.tailaf0ef9.ts.net:8443', served), 'ok', 'serve on 8443, the owner');
  assert.equal(local('spare-mbp.tailaf0ef9.ts.net', served), 'ok', 'serve on 443 sends no port');
  assert.equal(local('SPARE-MBP.tailaf0ef9.ts.net:8443', served), 'ok', 'names are case-blind');
  assert.equal(local('127.0.0.1:7390', served), 'ok', 'serve rewriting the Host still needs, and has, the login');
  assert.equal(local('spare-mbp.tailaf0ef9.ts.net:8443', { forwarded: true, login: 'mallory@example.com' }), 'auth', 'another tailnet user');
  assert.equal(local('spare-mbp.tailaf0ef9.ts.net:8443', { forwarded: true }), 'auth', 'a tagged device: serve sends no login');
  assert.equal(local('spare-mbp.tailaf0ef9.ts.net:8443'), 'auth', 'the tailnet name without serve\'s headers is not this Mac');
  assert.equal(local('127.0.0.1:7390', { forwarded: true }), 'auth', 'forwarded to loopback without a login is not trusted as local');
  assert.equal(local('spare-mbp.tailaf0ef9.ts.net:8443', { forwarded: true, cookie: true }), 'ok', 'the login cookie still works');
  assert.equal(local('evil.example', served), 'host', 'a stray name, even with the headers');
  assert.equal(access({ ...base, owner: '', listener: 'local', host: 'spare-mbp.tailaf0ef9.ts.net:8443', forwarded: true, login: '' }), 'auth', 'no owner known: nobody passes by login');

  assert.equal(tailnet('100.75.11.36:7390', { cookie: true }), 'ok');
  assert.equal(tailnet('spare-mbp:7390', { cookie: true }), 'ok', 'the short name');
  assert.equal(tailnet('100.75.11.36:7390', served), 'auth', 'identity headers count for nothing on the tailnet listener');
  assert.equal(tailnet('evil.example:7390', { cookie: true }), 'host');
});

test('sameOrigin: exactly the page\'s own scheme, host and port, as the request was made', () => {
  const served = requestOrigins('127.0.0.1:7390', 'spare-mbp.tailaf0ef9.ts.net:8443', 'https');
  assert.deepEqual(served, ['http://127.0.0.1:7390', 'https://spare-mbp.tailaf0ef9.ts.net:8443']);
  assert.equal(sameOrigin('https://spare-mbp.tailaf0ef9.ts.net:8443', served), true, 'the phone\'s page through serve');
  assert.equal(sameOrigin('http://spare-mbp.tailaf0ef9.ts.net:8443', served), false, 'another scheme');
  assert.equal(sameOrigin('https://spare-mbp.tailaf0ef9.ts.net:9443', served), false, 'another port');
  assert.equal(sameOrigin('https://spare-mbp.tailaf0ef9.ts.net', served), false, 'the default port is another port here');
  assert.equal(sameOrigin('https://evil.example', served), false);
  assert.equal(sameOrigin('null', served), false, 'an opaque origin');
  assert.equal(sameOrigin('ftp://127.0.0.1:7390', served), false, 'not http(s)');

  const local = requestOrigins('127.0.0.1:7390');
  assert.deepEqual(local, ['http://127.0.0.1:7390']);
  assert.equal(sameOrigin('http://127.0.0.1:7390', local), true, 'a browser on this Mac');
  assert.equal(sameOrigin('https://127.0.0.1:7390', local), false, 'the listener speaks plain http only');
  assert.equal(sameOrigin('http://localhost:7390', local), false, 'another host');
  assert.equal(sameOrigin('https://spare-mbp.tailaf0ef9.ts.net', requestOrigins('127.0.0.1:7390', 'spare-mbp.tailaf0ef9.ts.net:443', 'https')), true, 'a default port written out is the same origin');
  assert.deepEqual(requestOrigins('127.0.0.1:7390', 'mac.ts.net', 'http'), ['http://127.0.0.1:7390', 'http://mac.ts.net']);
});

test('tailscaleSelf: the tailnet name and its owner\'s login; output that does not parse gives nothing', () => {
  const s = JSON.stringify({ Self: { DNSName: 'spare-mbp.tailaf0ef9.ts.net.', UserID: 7 }, User: { 7: { LoginName: 'lucas@example.com' } } });
  assert.deepEqual(tailscaleSelf(s), { magicDns: 'spare-mbp.tailaf0ef9.ts.net', owner: 'lucas@example.com' });
  assert.deepEqual(tailscaleSelf(s, 'other@example.com'), { magicDns: 'spare-mbp.tailaf0ef9.ts.net', owner: 'other@example.com' });
  assert.deepEqual(tailscaleSelf('failed to connect to local tailscaled'), { magicDns: '', owner: '' });
});

test('linkView: http pages open in their own tab when the cockpit is on https; loopback only on this Mac', () => {
  const phone = { https: true, local: false }, mac = { https: false, local: true };
  assert.equal(linkView('https://github.com/o/r/pull/7', mac), 'pr');
  assert.equal(linkView('mail:123', mac), 'plain');
  assert.equal(linkView('http://localhost:3470/', phone), 'loopback');
  assert.equal(linkView('http://localhost:3470/', mac), 'probe');
  assert.equal(linkView('http://spare-mbp:3461/', phone), 'insecure', 'an http page would be blocked inside the https cockpit');
  assert.equal(linkView('http://spare-mbp:3461/', mac), 'probe', 'the http cockpit frames it as before');
  assert.equal(linkView('https://spare-mbp.tailaf0ef9.ts.net:10000/', phone), 'probe', 'an https page may still be framed');
});

test('the manifest opens standalone on the cockpit with its icons, the 512 also maskable', () => {
  assert.deepEqual(manifest({ '/apple-touch-icon.png': 180, '/icons/icon-192.png': 192, '/icons/icon-512.png': 512 }), {
    name: 'orch cockpit', short_name: 'orch', id: '/', start_url: '/', scope: '/', display: 'standalone',
    background_color: '#131210', theme_color: '#131210',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
});

test('the phone shell: a tab from the URL, Calls for anything else', () => {
  assert.equal(tabOf('#/todos'), 'todos');
  assert.equal(tabOf('#status'), 'status');
  assert.equal(tabOf('#/topics/alpha'), 'topics');
  for (const h of ['', '#', '#/nope', undefined, null, '#/__proto__']) assert.equal(tabOf(h), 'calls');
});

test('the phone shell badges: calls waiting, overdue to-dos, an orch reply not yet seen, a routine not ok', () => {
  const rows = [{ kind: 'you', key: 'y:0' }, { kind: 'orch', key: 'o:0', text: 'Done.' }, { kind: 'you', key: 'y:1' }];
  const todos = [{ due: { late: true } }, { due: { late: false } }, {}];
  assert.deepEqual(badges({ calls: 3, todos, talkRows: rows, seen: '', routines: [{ kind: 'ok' }, { kind: 'look' }] }), { calls: 3, todos: 1, talk: true, status: true });
  assert.deepEqual(badges({ calls: 0, todos: [], talkRows: rows, seen: replyMark(rows), routines: [{ kind: 'ok' }, { kind: 'paused' }] }), { calls: 0, todos: 0, talk: false, status: false });
  // No reply from orch yet, or no data at all: nothing to badge.
  assert.deepEqual(badges({ calls: 0, todos: undefined, talkRows: [{ kind: 'you', key: 'y:0' }], seen: '', routines: undefined }), { calls: 0, todos: 0, talk: false, status: false });
  assert.equal(badges({ calls: 0, talkRows: [...rows, { kind: 'orch', key: 'o:1', text: 'More.' }], seen: replyMark(rows) }).talk, true);
});

test('a reply read half-written is unread again once orch says more in the same turn', () => {
  const half = [{ kind: 'orch', key: 'o:40', text: 'The shield' }];
  const whole = [{ kind: 'orch', key: 'o:40', text: 'The shield passed the critic.' }];
  assert.notEqual(replyMark(half), replyMark(whole));
  assert.equal(badges({ calls: 0, talkRows: whole, seen: replyMark(half) }).talk, true);
  assert.equal(badges({ calls: 0, talkRows: whole, seen: replyMark(whole) }).talk, false);
  // Same length, other words: still a change.
  assert.notEqual(replyMark([{ kind: 'orch', key: 'o:1', text: 'yes' }]), replyMark([{ kind: 'orch', key: 'o:1', text: 'no!' }]));
  assert.equal(replyMark([{ kind: 'you', key: 'y:0', text: 'hi' }]), '');
});

test('the phone shell pull: short does nothing, past 70 px a refresh in place, never a reload', () => {
  assert.deepEqual([0, 69, 70, 159, 160, 400].map(pullAction), ['none', 'none', 'refresh', 'refresh', 'refresh', 'refresh']);
});

test('a call row swipe: the axis is decided once the finger moved 10 px, Later only past 80 px to the left', () => {
  assert.equal(swipeLock(5, 3), null);
  assert.equal(swipeLock(-12, 4), 'x');
  assert.equal(swipeLock(-8, 30), 'y');
  assert.equal(swipeLock(10, 10), 'y');
  assert.deepEqual([-79, -80, -200, 0, 120].map(swipeLater), [false, true, true, false, false]);
});

test('a to-do page has its own address; only a well-formed id under To-dos counts', () => {
  assert.deepEqual(viewOf('#/todos/T-12'), { tab: 'todos', id: 'T-12' });
  assert.deepEqual(viewOf('#/todos'), { tab: 'todos', id: null });
  for (const h of ['#/todos/T-', '#/todos/x', '#/todos/T-1/more', '#/topics/T-1', '#/todos/T-1234567']) assert.equal(viewOf(h).id, null, h);
  assert.equal(viewOf('#/topics/T-1').tab, 'topics');
});

test('a topic page has its own address too, with a topic id as src/topics.ts allows it', () => {
  assert.deepEqual(viewOf('#/topics/evrloot-3d'), { tab: 'topics', id: 'evrloot-3d' });
  assert.deepEqual(viewOf('#/topics'), { tab: 'topics', id: null });
  for (const h of ['#/topics/Evrloot', '#/topics/-x', '#/topics/a/b', `#/topics/${'a'.repeat(41)}`, '#/calls/alpha', '#/todos/alpha']) assert.equal(viewOf(h).id, null, h);
});

test('topics on the phone: a row opens on Close past 60 px and shuts again; a page opens on Live while a worker runs', () => {
  assert.deepEqual([-59, -60, -200, 30].map(dx => topicReveal(dx, false)), [false, true, true, false]);
  assert.deepEqual([-20, 59, 60, 200].map(dx => topicReveal(dx, true)), [true, true, false, false]);
  const t = (lanes: number, media = 0) => ({ lanes: Array(lanes).fill({}), media: Array(media).fill('a.png'), links: [], docs: [] });
  assert.equal(segmentOf(t(1)), 'live');
  assert.equal(segmentOf(t(0)), 'timeline');
  assert.equal(segmentOf(t(1), 'timeline'), 'timeline');
  assert.equal(segmentOf(t(0), 'live'), 'timeline', 'Live without a worker falls back');
  assert.equal(segmentOf(t(0), 'files'), 'timeline', 'Files without a file falls back');
  assert.equal(segmentOf(t(0, 2), 'files'), 'files');
});

test('Files on the phone: pictures newest first, 12 at a time, each keeping its place in the topic\'s list', () => {
  const media = Array.from({ length: 30 }, (_, i) => `p${i}.png`);
  assert.deepEqual(mediaPage(media).slice(0, 2), [{ p: 'p29.png', i: 29 }, { p: 'p28.png', i: 28 }]);
  assert.equal(mediaPage(media).length, FILES_STEP);
  assert.equal(mediaPage(media, 24).at(-1)!.i, 6);
  assert.equal(mediaPage(media, 99).length, 30);
  assert.equal(media[0], 'p0.png');
});

test('the timeline goes newest first, 30 at a time', () => {
  const evs = Array.from({ length: 70 }, (_, i) => ({ text: `e${i}` }));
  assert.deepEqual(timelineOf(evs).map(e => e.text).slice(0, 2), ['e69', 'e68']);
  assert.equal(timelineOf(evs).length, 30);
  assert.equal(timelineOf(evs, 60).at(-1)!.text, 'e10');
  assert.equal(timelineOf(evs, 90).length, 70);
  assert.equal(evs[0].text, 'e0', 'the topic\'s own list is left alone');
});

test('worker pills: waiting on you first, then building and in check, parked last; a live card folds min, open, full', () => {
  const c = (name: string, stage: string) => ({ name, stage });
  assert.deepEqual(pillsOf([c('z', 'parked'), c('b', 'build'), c('y', 'you'), c('a', 'check')]).map(x => x.name), ['y', 'a', 'b', 'z']);
  assert.deepEqual([0, 1, 2].map(i => laneFold(i)), ['open', 'min', 'min']);
  assert.equal(laneFold(0, 'full'), 'full');
  assert.deepEqual([LANE_NEXT.min, LANE_NEXT.open, LANE_NEXT.full], ['open', 'full', 'min']);
});

test('a bottom sheet: down past 80 px closes, up past 60 px goes tall, less leaves it', () => {
  assert.deepEqual([[79, false], [80, false], [120, true], [-59, false], [-60, false], [-10, true], [0, false]].map(([dy, tall]) => sheetDrop(dy as number, tall as boolean)),
    ['short', 'close', 'close', 'short', 'tall', 'tall', 'short']);
});

test('a to-do swipe does its action only past 40 % of the row, at least 96 px', () => {
  assert.deepEqual([95, 96, 200, -96, -95, 0].map(dx => todoSwipe(dx, 200)), [null, 'done', 'done', 'drop', null, null]);
  assert.deepEqual([155, 156, -156].map(dx => todoSwipe(dx, 390)), [null, 'done', 'drop']);
});

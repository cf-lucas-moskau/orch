import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addCalls, callsOf, checklist, imageCandidates, isMark, jsonLines, lane, newestCodexCall, newIndex, parseMark, parseSteps, planOf, pulseOf, SPARK_MS, STALL_MS, type Mark, type ToolCall } from '../src/progress.ts';
import type { Worker } from '../src/dispatch.ts';

const call = (ts: string, tool: string, extra: Partial<ToolCall> = {}): ToolCall => ({ ts, sid: 's1', cwd: '/w/a', tool, target: '', ...extra });
const worker = (extra: Partial<Worker> = {}): Worker => ({ name: 'helm', kind: 'claude', repo: 'evr', task: 't', branch: 'orch/helm', worktree: '/w/a', workspace: 'w', pane: 'p', sid: 's1', started: '2026-12-18 08:00', status: 'running', ...extra } as Worker);

test('a brief\'s top-level numbered steps, named by their first sentence; a nested list does not restart them', () => {
  const brief = [
    'Live progress per topic.', '',
    '1. Heartbeat. Make the feed hook handle Claude PostToolUse and Codex post_tool_use: one compact line per tool call.',
    '2. Steps. Parse the numbered steps of a worker\'s brief into a checklist on the worker record at `orch run` time.',
    '3. Newest picture. From the heartbeat, track images (png/jpg/webp/gif) a worker writes inside its worktree.',
    '   1. a nested point',
    '4. State chips replace the single stage bar on the topic page and topic list: building (n workers, pulsing while any had a heartbeat).',
    '5) Test end to end',
    '7. a gap ends nothing, it is skipped',
  ].join('\n');
  assert.deepEqual(parseSteps(brief), ['Heartbeat', 'Steps', 'Newest picture', 'State chips replace the single stage bar on the topic page and topic…', 'Test end to end']);
  assert.deepEqual(parseSteps('No steps here.\n- a bullet'), []);
  assert.deepEqual(parseSteps('1. Study the card\n2. Model the helmet\n\nNotes:\n1. not a step'), ['Study the card', 'Model the helmet']);
});

test('the worker\'s marks tick the brief\'s steps by number or by words, with its own ETA', () => {
  const brief = ['Study the card', 'Model the helmet', 'Socket on 28 poses', 'Export'];
  const c = checklist(brief, [
    { ts: '2026-12-18T08:05:00.000Z', step: '1', text: 'reading the card' },
    { ts: '2026-12-18T08:20:00.000Z', step: '3', text: 'putting both helmets on all 28 poses', eta: 10 },
  ], []);
  assert.equal(c.source, 'progress');
  assert.deepEqual(c.steps.map(s => s.state), ['done', 'done', 'current', 'todo']);
  assert.deepEqual(c.step, { n: 3, of: 4, text: 'Socket on 28 poses', line: 'putting both helmets on all 28 poses', at: '2026-12-18T08:20:00.000Z' });
  assert.equal(c.eta, '2026-12-18T08:30:00.000Z');
  assert.equal(checklist(brief, [{ ts: '2026-12-18T08:05:00.000Z', step: 'model', text: 'blocking it out' }], []).step?.n, 2, 'words name a step');
  const beyond = checklist(brief, [{ ts: 'x', step: '6', text: 'one more pass' }], []);
  assert.deepEqual([beyond.step?.n, beyond.step?.of, beyond.steps.map(s => s.text)], [5, 5, [...brief, 'one more pass']], 'a number past the brief joins at the end');
  const extra = checklist(brief, [
    { ts: '1', step: '2', text: 'modelling' }, { ts: '2', step: 'verify the silhouette', text: 'comparing with the card' },
  ], []);
  assert.deepEqual(extra.steps, [
    { text: 'Study the card', state: 'done' }, { text: 'Model the helmet', state: 'done' }, { text: 'verify the silhouette', state: 'current' },
    { text: 'Socket on 28 poses', state: 'todo' }, { text: 'Export', state: 'todo' },
  ], 'a step the brief lacks goes in after the current one; the rest of the brief stays');
  assert.deepEqual([extra.step?.n, extra.step?.of], [3, 5]);
  const back = checklist(brief, [{ ts: '1', step: '2', text: 'm' }, { ts: '2', step: 'verify the silhouette', text: 'v' }, { ts: '3', step: '3', text: 'socketing' }], []);
  assert.deepEqual([back.steps.map(s => s.state), back.step?.n, back.step?.of], [['done', 'done', 'done', 'current', 'todo'], 4, 5], 'marking a brief step after it keeps the extra step');
  const own = checklist([], [{ ts: '1', step: 'setup', text: 'installing' }, { ts: '2', step: 'tests', text: 'writing tests' }, { ts: '3', step: 'setup', text: 'again' }], []);
  assert.deepEqual(own.steps, [{ text: 'setup', state: 'current' }, { text: 'tests', state: 'todo' }], 'without brief steps the marks are the list, a repeat makes it current again');
  assert.equal(own.step?.line, 'again');
});

test('marks are bounded: the CLI refuses wild numbers and ETAs, the cockpit skips a bad mark and never throws', () => {
  assert.equal(parseMark(['0', 'x'], 'T'), 'a step number is 1 to 99');
  assert.equal(parseMark(['100', 'x'], 'T'), 'a step number is 1 to 99');
  assert.equal(parseMark(['4294967296', 'x'], 'T'), 'a step number is 1 to 99');
  assert.equal((parseMark(['99', 'x'], 'T') as { step: string }).step, '99');
  assert.equal(parseMark(['1', 'x', '--eta', '0m'], 'T'), '--eta is 1 minute to 24 hours');
  assert.equal(parseMark(['1', 'x', '--eta', '25h'], 'T'), '--eta is 1 minute to 24 hours');
  assert.match(String(parseMark(['1', 'x', '--eta', '99999999999m'], 'T')), /^--eta takes minutes/);
  assert.equal((parseMark(['1', 'x', '--eta', '24h'], 'T') as { eta: number }).eta, 1440);
  const now = '2026-12-18T08:00:00.000Z';
  const text = [
    { ts: now, step: '4294967296', text: 'huge' }, { ts: now, step: '2', text: 'eta too big', eta: 1e15 }, { ts: 'yesterday', step: '1', text: 'no time' },
    { ts: now, step: '2', text: 'fine', eta: 10 }, 'not json',
  ].map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n');
  const marks = jsonLines<Mark>(text, isMark);
  assert.deepEqual(marks.map(m => m.text), ['fine']);
  const l = lane(worker({ steps: ['a', 'b'] }), { calls: [], marks: [...marks, { ts: now, step: '3', text: 'x', eta: 1e15 } as Mark], images: [] }, Date.parse(now));
  assert.equal(l.eta, undefined, 'an ETA past what a Date holds is dropped, not thrown');
});

test('marks from before the worker started belong to an earlier worker of that name', () => {
  const started = Date.parse('2026-12-18T08:00:00Z');
  const marks: Mark[] = [{ ts: '2026-12-17T10:00:00Z', step: '2', text: 'old run', eta: 5 }];
  const l = lane(worker({ steps: ['a', 'b'] }), { calls: [call('2026-12-18T08:05:00Z', 'TodoWrite', { plan: [{ text: 'Read', status: 'in_progress' }] })], marks, images: [], since: started }, started + 600_000);
  assert.deepEqual([l.source, l.step?.text, l.eta], ['plan', 'Read', undefined]);
});

test('newestCodexCall: the newest Codex call in a worker\'s worktree or below it; Claude calls and other folders do not count', () => {
  const idx = newIndex();
  const w = { worktree: '/w/a' };
  assert.equal(newestCodexCall(idx, w), '', 'no calls');
  addCalls(idx, [
    call('2026-12-18T08:01:00Z', 'Bash', { agent: 'codex', cwd: '/w/a' }),
    call('2026-12-18T08:03:00Z', 'Bash', { agent: 'codex', cwd: '/w/a/sub' }),
    call('2026-12-18T08:04:00Z', 'Edit', { agent: 'claude', cwd: '/w/a' }),
    call('2026-12-18T08:05:00Z', 'Bash', { agent: 'codex', cwd: '/w/ab' }),
  ]);
  assert.equal(newestCodexCall(idx, w), '2026-12-18T08:03:00Z');
  addCalls(idx, [call('2026-12-18T08:06:00Z', 'Read', { agent: 'codex', cwd: '/w/a' })]);
  assert.equal(newestCodexCall(idx, w), '2026-12-18T08:06:00Z', 'moves with the index as calls arrive');
});

test('the call index finds a worker\'s calls by session and by folder, since it started, and its pulse moves with each call', () => {
  const idx = newIndex();
  addCalls(idx, [call('2026-12-18T07:00:00Z', 'Bash'), call('2026-12-18T08:01:00Z', 'Bash', { sid: 'codex', cwd: '/w/a/sub' }), call('2026-12-18T08:02:00Z', 'Edit', { sid: 'other', cwd: '/w/ab' })]);
  const w = { sid: '', worktree: '/w/a' };
  assert.deepEqual(callsOf(idx, w, Date.parse('2026-12-18T08:00:00Z')).map(c => c.ts), ['2026-12-18T08:01:00Z']);
  const before = pulseOf(idx, w, Date.parse('2026-12-18T08:02:00Z'));
  addCalls(idx, [call('2026-12-18T08:01:00Z', 'Read', { sid: 'codex', cwd: '/w/a' })]);
  const after = pulseOf(idx, w, Date.parse('2026-12-18T08:02:00Z'));
  assert.notEqual(before, after, 'a second call in the same second still changes it');
  assert.match(pulseOf(idx, w, Date.parse('2026-12-18T08:01:00Z') + STALL_MS + 1), /:quiet$/, 'crossing the stall threshold changes it');
});

test('without marks the worker\'s own task list counts, else the brief unticked', () => {
  const todo = call('2026-12-18T08:01:00Z', 'TodoWrite', { plan: [{ text: 'Read', status: 'completed' }, { text: 'Build', status: 'in_progress' }, { text: 'Test', status: 'pending' }] });
  const c = checklist(['a', 'b'], [], planOf([todo]));
  assert.equal(c.source, 'plan');
  assert.deepEqual(c.steps.map(s => s.state), ['done', 'current', 'todo']);
  assert.deepEqual(c.step, { n: 2, of: 3, text: 'Build', at: '' });
  const tasks = planOf([
    call('1', 'TaskCreate', { task: { subject: 'Hook' } }), call('2', 'TaskCreate', { task: { subject: 'Chips' } }), call('3', 'TaskCreate', { task: { subject: 'Drop me' } }),
    call('4', 'TaskUpdate', { task: { id: '1', status: 'completed' } }), call('5', 'TaskUpdate', { task: { id: '2', status: 'in_progress' } }),
    call('6', 'TaskUpdate', { task: { id: '3', status: 'deleted' } }),
  ]);
  assert.deepEqual(tasks, [{ text: 'Hook', status: 'completed' }, { text: 'Chips', status: 'in_progress' }]);
  assert.deepEqual(planOf([call('1', 'update_plan', { plan: [{ text: 'Read', status: 'pending' }] })]), [{ text: 'Read', status: 'pending' }], 'Codex\'s plan');
  assert.deepEqual(checklist(['a', 'b'], [], []), { source: 'brief', steps: [{ text: 'a', state: 'todo' }, { text: 'b', state: 'todo' }] });
  assert.deepEqual(checklist([], [], []), { source: 'none', steps: [] });
});

test('only images inside the worktree count, newest call first, relative ones against the call\'s folder', () => {
  const calls = [
    call('1', 'Write', { paths: ['/w/a/shots/old.png'] }),
    call('2', 'Bash', { cwd: '/w/a/render', paths: ['out/front.png', '../../b/secret.png', 'x.txt'] }),
    call('3', 'Read', { paths: ['/w/a/shots/old.png', '/etc/passwd.png', '/w/ab/neighbour.png'] }),
  ];
  assert.deepEqual(imageCandidates(calls, '/w/a'), ['/w/a/shots/old.png', '/w/a/render/out/front.png']);
});

test('a lane: calls per 2-minute bucket, recent activity newest first, stalled only while herdr says it works', () => {
  const now = Date.parse('2026-12-18T08:31:00Z');
  const calls = [call('2026-12-18T07:00:00Z', 'Bash'), call('2026-12-18T08:29:30Z', 'Bash', { target: 'npm test' }), call('2026-12-18T08:30:10Z', 'Edit', { target: '/w/a/x.ts' })];
  const l = lane(worker({ steps: ['One', 'Two'] }), { calls, marks: [], images: ['/w/a/1.png'], status: 'working' }, now);
  assert.equal(l.calls, 3);
  assert.equal(l.last, '2026-12-18T08:30:10Z');
  assert.equal(l.spark.counts.length, 15);
  assert.equal(l.spark.at + 15 * SPARK_MS, Date.parse('2026-12-18T08:32:00Z'), 'the buckets end with the one now is in');
  assert.deepEqual(l.spark.counts.slice(-2), [1, 1]);
  assert.equal(l.spark.counts.reduce((a, b) => a + b), 2, 'a call older than 30 minutes is no bar');
  assert.deepEqual(l.recent[0], { ts: '2026-12-18T08:30:10Z', tool: 'Edit', target: '/w/a/x.ts' });
  assert.equal(l.stalled, false);
  assert.equal(l.source, 'brief');
  assert.equal(lane(worker(), { calls, marks: [], images: [], status: 'working' }, Date.parse('2026-12-18T08:30:10Z') + STALL_MS + 1).stalled, true);
  assert.equal(lane(worker(), { calls, marks: [], images: [], status: 'idle' }, Date.parse('2026-12-18T08:30:10Z') + STALL_MS + 1).stalled, false, 'a finished turn is quiet, not stalled');
  assert.equal(lane(worker(), { calls: [], marks: [], images: [], status: 'working' }, now).stalled, false, 'no heartbeat yet says nothing');
});

test('orch progress takes a step, one line and an ETA in minutes', () => {
  assert.deepEqual(parseMark(['3', 'putting', 'helmets on', '--eta', '10m'], 'T'), { ts: 'T', step: '3', text: 'putting helmets on', eta: 10 });
  assert.deepEqual(parseMark(['--eta', '1h', 'export', 'writing the viewer files'], 'T'), { ts: 'T', step: 'export', text: 'writing the viewer files', eta: 60 });
  assert.match(String(parseMark(['3'], 'T')), /^usage: orch progress/);
  assert.match(String(parseMark(['3', 'x', '--eta', 'soon'], 'T')), /^--eta takes minutes/);
});

test('orch progress finds the worker from the folder it ran in and appends to its own file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-progress-'));
  writeFileSync(join(dir, 'workers.json'), JSON.stringify([
    worker({ name: 'old', worktree: '/w/a', status: 'closed' }),
    worker({ name: 'helm', worktree: '/w/a', steps: ['Study', 'Model', 'Socket'] }),
  ]));
  writeFileSync(join(dir, 'log.md'), '');
  const orch = (cwd: string, ...a: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'progress', ...a],
    { env: { ...process.env, ORCH_DIR: dir, INIT_CWD: cwd }, encoding: 'utf8' });
  const r = orch('/w/a/sub', '2', 'blocking out the helmet', '--eta', '15m');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'helm: step 2 of 3 (Model): blocking out the helmet, about 15 min');
  const line = JSON.parse(readFileSync(join(dir, 'progress', 'helm.jsonl'), 'utf8').trim());
  assert.deepEqual([line.step, line.text, line.eta], ['2', 'blocking out the helmet', 15]);
  const away = orch('/elsewhere', '1', 'x');
  assert.equal(away.status, 1);
  assert.match(away.stderr, /no running worker has its worktree at \/elsewhere; pass --worker <name>/);
  assert.equal(orch('/elsewhere', '1', 'x', '--worker', 'helm').status, 0);
});

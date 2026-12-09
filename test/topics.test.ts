import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyOp, askTopic, deriveTopic, parseTopic, topicBoard, topicMessage, type Signals, type Topic } from '../src/topics.ts';
import { buildQueue, type Ledger } from '../src/queue.ts';
import type { Worker } from '../src/dispatch.ts';

const topic = (id: string, extra: Partial<Topic> = {}): Topic =>
  ({ id, title: `${id} title`, stage: 'new', line: '', summary: '', links: [], events: [], opened: '2026-12-09 10:00', ...extra });
const worker = (name: string, extra: Partial<Worker> = {}): Worker =>
  ({ name, sid: `sid-${name}`, repo: 'ask-prep', task: 'hand ASK over', branch: `orch/${name}`, worktree: `/w/${name}`, workspace: 'w', pane: `${name}:p1`, started: '2026-12-09 10:36', status: 'running', ...extra } as Worker);
const signals = (s: Partial<Signals>): Signals => ({ root: '/orch', workers: [], items: [], decisions: [], log: '', routines: {}, ...s });
const decisionMd = (id: string, status: string, extra = '') => `# ${id}: Commit the ASK work?\n\n- Session: ask-handover (w, w:p1)\n${extra}- Opened: 2026-12-09 10:37\n- Status: ${status}\n\n## Options\n1. Commit\n2. Leave it\n\n## Recommendation\n1.\n\n## Outcome\n`;

test('the CLI ops make, move, note, link, close and reopen a topic, refusing what makes no sense', () => {
  const now = '2026-12-09 12:00';
  const t = applyOp(null, { op: 'new', id: 'ask', title: 'ASK handover', match: ['ask-prep'] }, now) as Topic;
  assert.deepEqual(t, { id: 'ask', title: 'ASK handover', stage: 'new', line: '', summary: '', links: [], opened: now, match: ['ask-prep'],
    events: [{ ts: now, who: 'orch', text: 'opened the topic', stage: 'new' }] });
  assert.equal(applyOp(t, { op: 'new', id: 'ask', title: 'again' }, now), 'topic ask exists already');
  assert.equal(applyOp(null, { op: 'new', id: 'Bad Id', title: 'x' }, now), 'Bad Id: an id is lowercase letters, digits and dashes, at most 40');
  assert.equal(applyOp(t, { op: 'move', stage: 'done' }, now), 'done is not a stage (new, plan, build, check, you, shipped)');
  const moved = applyOp(t, { op: 'move', stage: 'build', who: 'you' }, '2026-12-09 12:05') as Topic;
  assert.equal(moved.stage, 'build');
  assert.deepEqual(moved.events.at(-1), { ts: '2026-12-09 12:05', who: 'you', text: 'moved to build', stage: 'build' });
  const noted = applyOp(moved, { op: 'note', text: 'v0.5 is current', who: 'you', at: '2026-12-09 11:20' }, now) as Topic;
  assert.deepEqual(noted.events.map(e => e.ts), ['2026-12-09 11:20', '2026-12-09 12:00', '2026-12-09 12:05'], 'a back-dated note sorts in');
  const linked = applyOp(applyOp(noted, { op: 'link', label: 'README', url: '/x/README.md' }, now) as Topic, { op: 'link', label: 'Handover README', url: '/x/README.md' }, now) as Topic;
  assert.deepEqual(linked.links, [{ label: 'Handover README', url: '/x/README.md' }], 'the same url is relabelled, not doubled');
  const closed = applyOp(linked, { op: 'close' }, '2026-12-09 13:00') as Topic;
  assert.equal(closed.closed, '2026-12-09 13:00');
  assert.equal(applyOp(closed, { op: 'close' }, now), 'already closed');
  const reopened = applyOp(closed, { op: 'reopen' }, '2026-12-09 14:00') as Topic;
  assert.equal(reopened.closed, undefined);
  assert.deepEqual(reopened.events.slice(-2).map(e => e.text), ['closed the topic', 'reopened the topic']);
  assert.equal(applyOp(reopened, { op: 'reopen' }, now), 'not closed');
  assert.equal(applyOp(null, { op: 'close' }, now), 'no such topic');
  assert.equal(parseTopic('{"id":"x","title":"t","stage":"nope"}'), null, 'a bad stage is no topic');
  assert.equal(parseTopic('not json'), null);
});

test('a running worker builds the topic, gates or a review put it in check, an open decision makes it yours, a merge ships it', () => {
  const t = topic('ask', { match: ['ask-prep'] });
  const w = worker('ask-handover');
  assert.equal(deriveTopic(t, signals({ workers: [w] })).stage, 'build');
  assert.equal(deriveTopic(t, signals({ workers: [w] })).live, true);

  const log = [
    '- 2026-12-09 10:36 run ask-handover (claude) on ask-prep (orch/ask-handover, pane w:p1): Handover of the ASK GmbH project',
    '- 2026-12-09 10:37 decision new D-158: Commit the ASK work?',
    '- 2026-12-09 11:20 gates ask-handover: all passed',
    '- 2026-12-09 11:21 open-pr ask-handover (autonomous): https://github.com/o/ask-prep/pull/3',
    '- 2026-12-09 11:22 merge ask-prep #3 (autonomous): squash-merged abc',
    '- 2026-12-09 11:30 run fix-runtime (claude) on agai-runtime (orch/fix-runtime, pane x:p1): unrelated',
  ].join('\n');
  const checking = deriveTopic(t, signals({ workers: [w], log }));
  assert.equal(checking.stage, 'check');
  assert.deepEqual(checking.events.map(e => [e.ts, e.who, e.text]), [
    ['2026-12-09 10:36', 'orch', 'started ask-handover: Handover of the ASK GmbH project'],
    ['2026-12-09 11:20', 'ask-handover', 'gates: all passed'],
    ['2026-12-09 11:21', 'orch', 'opened ask-prep #3'],
    ['2026-12-09 11:22', 'orch', 'merged ask-prep #3'],
  ]);
  assert.equal(checking.events[2].ref, 'https://github.com/o/ask-prep/pull/3');

  const decisions = [{ id: 'D-158', md: decisionMd('D-158', 'open') }];
  const items = buildQueue({ root: '/orch', decisions, workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {} } as Ledger);
  const yours = deriveTopic(t, signals({ workers: [w], log, decisions, items }));
  assert.equal(yours.stage, 'you');
  assert.deepEqual(yours.asks, ['D-158']);
  assert.deepEqual(yours.decisions, ['D-158']);
  assert.ok(yours.events.some(e => e.text === 'D-158 asks you: Commit the ASK work?' && e.ref === '/orch/decisions/D-158.md'));

  const done = deriveTopic(t, signals({ workers: [{ ...w, status: 'closed' }], log, decisions: [{ id: 'D-158', md: decisionMd('D-158', 'accepted') }] }));
  assert.equal(done.stage, 'shipped', 'nothing runs or waits: the newest move, the merge');
  assert.equal(done.live, false);
  assert.equal(done.moved, '2026-12-09 11:22');
});

test('a worker joins by its topic field over name and repo; a decision by its Topic line; events before the topic opened stay out', () => {
  const ask = topic('ask', { match: ['ask-prep'] }), other = topic('other');
  const w = worker('ask-handover', { topic: 'other' });
  assert.equal(deriveTopic(ask, signals({ workers: [w] })).live, false, 'the field wins over the repo match');
  assert.equal(deriveTopic(other, signals({ workers: [w] })).live, true);
  const d = { id: 'D-9', md: decisionMd('D-9', 'open', '- Topic: other\n') };
  const items = buildQueue({ root: '/orch', decisions: [d], workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {} } as Ledger);
  assert.equal(askTopic([ask, other], items[0], { workers: [worker('ask-handover')], decisions: [d] })?.id, 'other', 'Topic: wins over the session');
  const late = deriveTopic(topic('ask', { match: ['ask-prep'], opened: '2026-12-09 11:00' }), signals({ workers: [worker('ask-handover', { status: 'closed' })],
    log: '- 2026-12-09 10:36 run ask-handover (claude) on ask-prep (orch/ask-handover, pane w:p1): early' }));
  assert.deepEqual(late.events, []);
  const history = deriveTopic(topic('t', { match: ['tariffs'], opened: '2026-12-08 15:00' }), signals({ workers: [
    worker('pr100', { repo: 'tariffs', status: 'closed', started: '2026-11-01 10:00' }), worker('pr184', { repo: 'tariffs', status: 'closed', started: '2026-12-08 19:41' }),
  ] }));
  assert.deepEqual(history.workers, ['pr184'], 'a repo match leaves out workers that finished before the topic opened');
});

test('a routine run adds its result line to the topic it belongs to', () => {
  const t = topic('disk', { match: ['disk-hygiene'], opened: '2026-12-09 00:00' });
  const v = deriveTopic(t, signals({ log: '- 2026-12-09 03:01 routine disk-hygiene (orch, slot 2026-12-09 03:00): ok, handed to orch', results: { 'disk-hygiene': '26.0 GB free, D-157.' } }));
  assert.deepEqual(v.events, [{ ts: '2026-12-09 03:01', who: 'disk-hygiene', text: '26.0 GB free, D-157.' }]);
});

test('the board lists waiting topics first, closed ones in the archive, newest close first', () => {
  const s = signals({ workers: [worker('w1', { repo: 'r1' })] });
  const b = topicBoard([
    topic('shipped', { stage: 'shipped', events: [{ ts: '2026-12-09 09:00', who: 'orch', text: 'merged', stage: 'shipped' }] }),
    topic('building', { match: ['r1'] }),
    topic('old', { closed: '2026-12-01 10:00' }), topic('new-close', { closed: '2026-12-08 10:00' }),
    topic('mine', { stage: 'you' }),
  ], s);
  assert.deepEqual(b.open.map(t => [t.id, t.stage]), [['mine', 'you'], ['building', 'build'], ['shipped', 'shipped']]);
  assert.deepEqual(b.closed.map(t => t.id), ['new-close', 'old']);
  assert.equal(topicMessage({ id: 'ask', title: 'ASK handover' }, ' push the PDFs too\n'), 'Topic ask (ASK handover): Lucas wrote: "push the PDFs too"');
});

test('orch topic writes topics/<id>.json, logs new, move, close and reopen, and refuses bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-topic-'));
  try {
    const orch = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'topic', ...args],
      { encoding: 'utf8', env: { ...process.env, ORCH_DIR: dir } });
    assert.equal(orch('new', 'ask', 'ASK handover', '--match', 'ask-prep,agentkit').status, 0);
    assert.equal(orch('note', 'ask', 'v0.5 is current', '--who', 'you', '--at', '2026-12-09 11:20').status, 0);
    assert.equal(orch('link', 'ask', 'README', '/x/README.md').status, 0);
    assert.equal(orch('set', 'ask', 'line', 'Five repos on Bitbucket.').status, 0);
    assert.equal(orch('move', 'ask', 'check').status, 0);
    const bad = orch('note', 'ask', 'x', '--at', 'yesterday');
    assert.deepEqual([bad.status, bad.stderr.trim()], [1, '--at takes "YYYY-MM-DD HH:MM"']);
    assert.match(orch('move', 'nope', 'build').stderr, /topic nope: no such topic/);
    assert.equal(orch('close', 'ask').status, 0);
    const t = parseTopic(readFileSync(join(dir, 'topics', 'ask.json'), 'utf8'))!;
    assert.equal(t.stage, 'check');
    assert.equal(t.line, 'Five repos on Bitbucket.');
    assert.deepEqual(t.match, ['ask-prep', 'agentkit']);
    assert.deepEqual(t.links, [{ label: 'README', url: '/x/README.md' }]);
    assert.ok(t.closed);
    assert.deepEqual(t.events.map(e => [e.who, e.text]), [['you', 'v0.5 is current'], ['orch', 'opened the topic'], ['orch', 'moved to check'], ['you', 'closed the topic']]);
    assert.match(orch('list').stdout, /^no topics$/m, 'a closed topic is in the archive only');
    assert.match(orch('list', '--all').stdout, /^ask\s+closed \S+ \S+\s+ASK handover · Five repos on Bitbucket\.$/m);
    assert.equal(orch('reopen', 'ask').status, 0);
    assert.match(orch('list').stdout, /^ask\s+check\s+ASK handover/m);
    const log = readFileSync(join(dir, 'log.md'), 'utf8').split('\n').filter(Boolean).map(l => l.replace(/^- \S+ \S+ /, ''));
    assert.deepEqual(log, ['topic new ask: ASK handover', 'topic move ask check', 'topic close ask', 'topic reopen ask']);
    writeFileSync(join(dir, 'topics', 'broken.json'), '{');
    mkdirSync(join(dir, 'topics', 'sub'));
    assert.match(orch('list').stdout, /^ask /m, 'a broken file hides nothing else');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

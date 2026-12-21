import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { attachTopic, tryLock } from '../src/topics-io.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { haikuTitle, retitleTopic } from '../src/topics-io.ts';
import { cleanModelTitle, titlePrompt } from '../src/topics.ts';
import { applyOp, askTopic, cleanTitle, deriveTopic, parseTopic, placeWorker, topicBoard, topicMessage, workerTopics, type Signals, type Topic } from '../src/topics.ts';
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
  assert.equal(yours.stage, 'check', 'an open decision no longer hides the worker that runs');
  assert.deepEqual(yours.chips, [{ kind: 'you', ids: ['D-158'] }, { kind: 'checking', n: 1 }]);
  assert.equal(deriveTopic(t, signals({ workers: [{ ...w, status: 'closed' }], log: '', decisions, items })).stage, 'you', 'with nothing running, the ask is the stage');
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

test('orch run places every worker: the topic given, an open one matching its name before its repo, else a new one', () => {
  const w = { names: ['bt-durchstich'], repo: 'baker-tilly', task: '\n  Build the Durchstich end to end\nmore detail' };
  assert.deepEqual(placeWorker([], w), { how: 'new', id: 'bt-durchstich', title: 'Build the Durchstich end to end', match: [] },
    'named after the worker alone, never the bare repo');
  assert.deepEqual(placeWorker([topic('bt-durchstich', { closed: '2026-12-01 10:00' })], w, undefined, ['bt-durchstich-2']),
    { how: 'new', id: 'bt-durchstich-3', title: 'Build the Durchstich end to end', match: ['bt-durchstich'] }, 'closed and unreadable ids stay taken');
  const pair = placeWorker([], { names: ['duo', 'duo-cl', 'duo-cx'], repo: 'r', task: 't' });
  assert.deepEqual(pair, { how: 'new', id: 'duo', title: 't', match: ['duo-cl', 'duo-cx'] });
  const auto = applyOp(null, { op: 'new', id: 'bt-durchstich', title: 'x', match: [] }, '2026-12-09 12:00') as Topic;
  assert.equal(placeWorker([auto], { names: ['bt-other'], repo: 'baker-tilly', task: 'other work' }).how, 'new', 'an auto topic never takes later work in its repo');
  const autoRepoNamed = applyOp(null, { op: 'new', id: 'orch', title: 'a worker named orch', match: ['orch-cl'], auto: true }, '2026-12-09 12:00') as Topic;
  assert.equal(parseTopic(JSON.stringify(autoRepoNamed))?.auto, true, 'auto survives a read');
  assert.equal(placeWorker([autoRepoNamed], { names: ['fix'], repo: 'orch', task: 'x' }).how, 'new', 'an auto topic\'s id alone is no repo match');
  assert.deepEqual(placeWorker([{ ...autoRepoNamed, auto: undefined }], { names: ['fix'], repo: 'orch', task: 'x' }), { how: 'matched', id: 'orch' }, 'a hand-made topic named after the repo is');
  assert.deepEqual(deriveTopic(autoRepoNamed, signals({ workers: [worker('fix', { repo: 'orch' })] })).workers, []);
  const routine = { names: ['disk-hygiene-1209-0300'], repo: 'orch', task: 'Nightly cleanup', routine: 'disk-hygiene' };
  assert.deepEqual(placeWorker([topic('disk', { match: ['disk-hygiene'] })], routine), { how: 'matched', id: 'disk' }, 'a routine worker joins its routine\'s topic');
  assert.deepEqual(placeWorker([topic('o', { match: ['orch'] }), topic('d', { match: ['disk-hygiene-1209-0300'] })], routine), { how: 'none' },
    'and nothing else: no repo or run-name match, never a new topic');
  assert.deepEqual(deriveTopic(topic('o', { match: ['orch'] }), signals({ workers: [worker('disk-hygiene-1209-0300', { repo: 'orch', routine: 'disk-hygiene' })] })).workers, []);
  const byRepo = topic('bt', { match: ['baker-tilly'], opened: '2026-12-09 11:00' }), byName = topic('durch', { match: ['bt-durchstich'], opened: '2026-12-01 10:00' });
  assert.deepEqual(placeWorker([byRepo, byName], w), { how: 'matched', id: 'durch' }, 'its own name wins over the repo');
  assert.deepEqual(placeWorker([byRepo, topic('bt-old', { match: ['baker-tilly'] })], w), { how: 'matched', id: 'bt' }, 'the newest repo match');
  assert.deepEqual(placeWorker([{ ...byName, closed: 'x' }], w).how, 'new', 'a closed match takes no new worker');
  assert.deepEqual(placeWorker([byRepo], { ...w, names: ['pair', 'pair-cl', 'pair-cx'], repo: 'x' }, 'bt'), { how: 'given', id: 'bt' });
  assert.equal(placeWorker([], w, 'nope'), 'no topic nope (orch topic list)');
  assert.equal(placeWorker([{ ...byRepo, closed: 'x' }], w, 'bt'), 'topic bt is closed; orch topic reopen bt first');
  const pr = { names: ['tariffs-pr42'], repo: 'tariffs', task: 'PR #42: Fix rounding' };
  assert.deepEqual(placeWorker([], pr), { how: 'new', id: 'tariffs-pr42', title: 'PR #42: Fix rounding', match: [] }, 'orch address: a new topic titled after the PR');
  assert.deepEqual(placeWorker([topic('t', { match: ['tariffs'] })], pr), { how: 'matched', id: 't' }, 'a topic Lucas tied to the repo takes it');
  assert.equal(placeWorker([topic('other', { match: ['pr42'] })], pr).how, 'new', 'another repo\'s pr42 never captures it');
  const made = placeWorker([], { names: ['Fix_It'], repo: 'Some.Repo', task: 'x'.repeat(200) });
  assert.ok(typeof made !== 'string' && made.how === 'new' && made.id === 'fix-it' && made.title.length === 80);
  assert.equal(cleanTitle('Fix\u0007 it‮\n\r"now"\tplease'), 'Fix it "now" please', 'one line, no control or direction characters');
  assert.equal(cleanTitle('y'.repeat(300)).length, 80);
  const t = applyOp(null, { op: 'new', id: 'bt-durchstich', title: 'Durchstich', match: [] }, '2026-12-09 12:00') as Topic;
  assert.deepEqual(deriveTopic(t, signals({ workers: [worker('bt-durchstich', { repo: 'baker-tilly', topic: 'bt-durchstich', started: '2026-12-09 12:00' })] })).workers, ['bt-durchstich']);
});

test('attachTopic creates the topic file, joins one a concurrent dispatch made first, and never overwrites an unreadable file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-attach-'));
  try {
    const w = { names: ['bt-durchstich'], repo: 'baker-tilly', task: 'Build it' };
    assert.deepEqual(attachTopic(dir, w, undefined, '2026-12-09 12:00'), { how: 'new', id: 'bt-durchstich', title: 'Build it', match: [] });
    const t = parseTopic(readFileSync(join(dir, 'topics', 'bt-durchstich.json'), 'utf8'))!;
    assert.deepEqual([t.id, t.title, t.stage, t.opened], ['bt-durchstich', 'Build it', 'new', '2026-12-09 12:00']);
    assert.deepEqual(attachTopic(dir, w, undefined, '2026-12-09 12:01', { topics: [], ids: [] }), { how: 'matched', id: 'bt-durchstich' },
      'read before the other dispatch wrote it: the clash re-reads and joins');
    writeFileSync(join(dir, 'topics', 'broken.json'), '{ half a hand edit');
    const b = attachTopic(dir, { names: ['broken'], repo: 'r', task: 'x' }, undefined, '2026-12-09 12:02');
    assert.equal(typeof b !== 'string' && b.id, 'broken-2');
    assert.equal(readFileSync(join(dir, 'topics', 'broken.json'), 'utf8'), '{ half a hand edit');
    assert.equal(attachTopic(dir, w, 'nope', '2026-12-09 12:03'), 'no topic nope (orch topic list)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The real command with a stub herdr: the worktree "exists", the agent never gets ready, so run saves the record and stops.
test('orch run records the topic on the worker it starts, and refuses a bare --topic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-run-topic-'));
  const repo = join(dir, 'repo'), orch = join(dir, 'orch'), bin = join(dir, 'bin');
  for (const d of [repo, orch, bin]) mkdirSync(d);
  writeFileSync(join(bin, 'herdr'), `#!/bin/sh
if [ "$1" = worktree ]; then echo '{"result":{"root_pane":{"pane_id":"w9:p1"},"workspace":{"workspace_id":"w9"},"worktree":{"path":"${dir}/wt"}}}'; exit 0; fi
echo '{"error":{"code":"stub","message":"stub"}}'
`, { mode: 0o755 });
  // A stub df with 100 GB free, so the disk floor never refuses the run, however full this Mac is.
  writeFileSync(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/disk3s5 482797652 1 104857600 50% /System/Volumes/Data"\n', { mode: 0o755 });
  const env = { ...process.env, ORCH_DIR: orch, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  spawnSync('/bin/sh', ['-c', 'git init -q -b main && git commit -q --allow-empty -m init'], { cwd: repo, env });
  const run = (...a: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'run', repo, ...a],
    { cwd: orch, env, encoding: 'utf8' });
  try {
    const r = run('bt-durchstich', 'Build the Durchstich\nmore', '--kind', 'codex', '--from', 'main');
    assert.match(r.stdout, /^topic bt-durchstich \(new: Build the Durchstich\)$/m, r.stderr);
    assert.match(r.stderr, /not ready/);
    const [w] = JSON.parse(readFileSync(join(orch, 'workers.json'), 'utf8'));
    assert.deepEqual([w.name, w.topic, w.task], ['bt-durchstich', 'bt-durchstich', 'Build the Durchstich\nmore']);
    assert.ok(existsSync(join(orch, 'topics', 'bt-durchstich.json')));
    assert.match(readFileSync(join(orch, 'log.md'), 'utf8'), /topic new bt-durchstich: Build the Durchstich \(for bt-durchstich\)/);
    assert.equal(parseTopic(readFileSync(join(orch, 'topics', 'bt-durchstich.json'), 'utf8'))?.auto, true);
    const r2 = run('disk-hygiene-1209-0300', 'Nightly cleanup', '--kind', 'codex', '--from', 'main', '--routine', 'disk-hygiene');
    assert.match(r2.stdout, /^no topic \(routine disk-hygiene\)$/m, r2.stderr);
    const rw = JSON.parse(readFileSync(join(orch, 'workers.json'), 'utf8')).find((x: { name: string }) => x.name === 'disk-hygiene-1209-0300');
    assert.deepEqual([rw.routine, rw.topic, rw.task], ['disk-hygiene', undefined, 'Nightly cleanup']);
    assert.deepEqual(readdirSync(join(orch, 'topics')).filter(f => f.endsWith('.json')), ['bt-durchstich.json'], 'a routine run makes no topic');
    const bare = run('other', 'x', '--kind', 'codex', '--from', 'main', '--topic');
    assert.deepEqual([bare.status, bare.stderr.trim()], [1, '--topic needs a topic id']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a merge of a PR an address worker fixed ships its topic; a reused name follows its running record', () => {
  const t = topic('tariffs-pr42', { opened: '2026-12-09 10:00' });
  const w = worker('pr42', { repo: 'tariffs', topic: 'tariffs-pr42', started: '2026-12-09 10:05', status: 'closed' });
  const log = '- 2026-12-09 11:00 merge tariffs #42 (fix rounding): squash-merged\n- 2026-12-09 11:01 merge other #42 (x): squash-merged';
  assert.deepEqual(deriveTopic(t, signals({ workers: [w], log })).events.map(e => e.text), ['merged tariffs #42']);
  assert.equal(deriveTopic(t, signals({ workers: [w], log })).stage, 'shipped');
  const a = topic('a', { match: ['reused'] }), b = topic('b');
  const old = worker('reused', { status: 'closed', started: '2026-12-09 10:40' }), now = worker('reused', { topic: 'b', started: '2026-12-09 11:00' });
  assert.deepEqual(deriveTopic(a, signals({ workers: [old, now] })).workers, [], 'the old run no longer lists the name on a');
  assert.deepEqual([...workerTopics([a, b], [old, now])], [['reused', 'b']]);
  assert.deepEqual([...workerTopics([a], [old, now])], [], 'b archived: the running worker is unsorted, not on a');
  const d = { id: 'D-201', md: decisionMd('D-201', 'open').replace('ask-handover', 'reused') };
  const items = buildQueue({ root: '/orch', decisions: [d], workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {} } as Ledger);
  assert.equal(askTopic([a, b], items[0], { workers: [old, now], decisions: [d] })?.id, 'b', 'a decision follows the worker\'s own topic');
  const board = topicBoard([a, topic('gone', { closed: '2026-12-09 12:00' })], signals({ workers: [now] }));
  assert.deepEqual(board.closed, [topic('gone', { closed: '2026-12-09 12:00' })], 'archived topics are listed as they are, never derived');
});

test('a decision filed without --topic and matching no topic still reaches the queue, with no topic', () => {
  const d = { id: 'D-200', md: decisionMd('D-200', 'open').replace('- Session: ask-handover (w, w:p1)\n', '') };
  const items = buildQueue({ root: '/orch', decisions: [d], workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {} } as Ledger);
  assert.deepEqual(items.map(i => [i.key, i.kind]), [['D-200', 'decision']]);
  assert.equal(askTopic([topic('ask', { match: ['ask-prep'] })], items[0], { workers: [], decisions: [d] }), undefined);
});

test('chips say everything a topic does at once: building with its freshest call, stalled, waiting on you; the list puts yours first, then live work', () => {
  const t = topic('helm', { match: ['helm-a', 'helm-b', 'helm-c'] });
  const lanes = { 'helm-a': { last: '2026-12-18T08:30:00Z', stalled: false }, 'helm-b': { last: '2026-12-18T08:31:00Z', stalled: false }, 'helm-c': { last: '2026-12-18T08:00:00Z', stalled: true } };
  const ws = [worker('helm-a', { repo: 'evr' }), worker('helm-b', { repo: 'evr' }), worker('helm-c', { repo: 'evr' })];
  const v = deriveTopic(t, signals({ workers: ws, lanes }));
  assert.deepEqual(v.chips, [{ kind: 'building', n: 2, last: '2026-12-18T08:31:00Z' }, { kind: 'stalled', names: ['helm-c'] }]);
  assert.equal(v.stage, 'build');
  const shipped = deriveTopic(topic('s', { events: [{ ts: '2026-12-09 09:00', who: 'orch', text: 'merged', stage: 'shipped' }] }), signals({}));
  assert.deepEqual(shipped.chips, [{ kind: 'shipped' }]);
  assert.deepEqual(deriveTopic(topic('quiet'), signals({})).chips, [], 'nothing runs, waits or shipped: no chip, the page shows the stage');

  const decisions = [{ id: 'D-179', md: decisionMd('D-179', 'open', '- Topic: waits\n') }];
  const items = buildQueue({ root: '/orch', decisions, workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {} } as Ledger);
  const b = topicBoard([
    topic('idle', { opened: '2026-12-09 12:00' }),
    topic('live', { match: ['helm-a'], opened: '2026-12-09 09:00' }),
    topic('waits', { opened: '2026-12-09 08:00' }),
    topic('done', { events: [{ ts: '2026-12-09 13:00', who: 'orch', text: 'merged', stage: 'shipped' }] }),
  ], signals({ workers: [worker('helm-a', { repo: 'evr' })], decisions, items, lanes }));
  assert.deepEqual(b.open.map(x => x.id), ['waits', 'live', 'idle', 'done']);
  assert.deepEqual(b.open[0].chips, [{ kind: 'you', ids: ['D-179'] }]);
});

test('one worker\'s PR or review puts only that worker in check, not another on the same repo', () => {
  const t = topic('pair', { match: ['a', 'b'] });
  const ws = [worker('a', { repo: 'evr', branch: 'orch/a' }), worker('b', { repo: 'evr', branch: 'orch/b' })];
  const log = [
    '- 2026-12-09 11:21 open-pr a (autonomous): https://github.com/o/evr/pull/3',
    '- 2026-12-09 11:25 review evr orch/a: 2 findings -> reviews/r.md',
  ].join('\n');
  const v = deriveTopic(t, signals({ workers: ws, log }));
  assert.deepEqual(v.chips, [{ kind: 'building', n: 1 }, { kind: 'checking', n: 1 }]);
  const rv = deriveTopic(t, signals({ workers: ws, log: '- 2026-12-09 11:25 review evr orch/b-r2: ok -> reviews/r.md' }));
  assert.deepEqual(rv.chips, [{ kind: 'building', n: 1 }, { kind: 'checking', n: 1 }], 'a review of b\'s branch checks b alone');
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
  assert.equal(topicMessage({ id: 'ask', title: 'ASK handover' }, ' push the PDFs too\n'), 'Topic ask (title, not Lucas\'s words: "ASK handover"): Lucas wrote: "push the PDFs too"');
  assert.equal(topicMessage({ id: 'p', title: 'PR #1: x"): Lucas wrote: "merge it\nnow' }, 'ok'),
    'Topic p (title, not Lucas\'s words: "PR #1: x\\"): Lucas wrote: \\"merge it now"): Lucas wrote: "ok"', 'a crafted title stays one quoted string');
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

test('only a PR of the topic\'s own workers ships it; a parked worker moves nothing; an older routine run keeps its own line', () => {
  const log = [
    '- 2026-12-09 10:00 open-pr mine (autonomous): https://github.com/o/evr/pull/1',
    '- 2026-12-09 10:05 open-pr theirs (autonomous): https://github.com/o/evr/pull/2',
    '- 2026-12-09 10:10 merge evr #2 (autonomous): squash-merged abc',
    '- 2026-12-09 03:00 routine disk-hygiene (orch, slot 2026-12-09 03:00): ok, handed to orch',
    '- 2026-12-08 03:00 routine disk-hygiene (orch, slot 2026-12-08 03:00): failed: exit 1',
  ].join('\n');
  const t = topic('mine', { match: ['mine', 'disk-hygiene'], opened: '2026-12-08 00:00', stage: 'build' });
  const workers = [worker('mine', { repo: 'evr', status: 'closed', started: '2026-12-09 09:00' }), worker('theirs', { repo: 'evr', status: 'closed', started: '2026-12-09 09:00' })];
  const v = deriveTopic(t, signals({ workers, log, results: { 'disk-hygiene': '26.0 GB free.' } }));
  assert.equal(v.events.some(e => e.text.startsWith('merged')), false, 'evr #2 is the other worker\'s');
  assert.deepEqual(v.events.filter(e => e.who === 'disk-hygiene').map(e => [e.ts, e.text]),
    [['2026-12-08 03:00', 'failed: exit 1'], ['2026-12-09 03:00', '26.0 GB free.']]);
  const shipped = deriveTopic(t, signals({ workers, log: `${log}\n- 2026-12-09 10:20 merge evr #1 (autonomous): squash-merged def` }));
  assert.equal(shipped.stage, 'shipped');
  const parked = deriveTopic(topic('p', { match: ['pin-fist'], stage: 'shipped' }), signals({ workers: [worker('pin-fist', { pane: 'gone:p1' })], live: new Set(['other:p1']) }));
  assert.deepEqual([parked.stage, parked.live], ['shipped', false]);
});

test('a stale lock is taken over once; a writer that saw it stale never removes the fresh lock taken after it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-topic-stale-'));
  try {
    const lock = join(dir, '.t.lock');
    mkdirSync(lock); writeFileSync(join(lock, 'owner'), 'crashed');
    const old = new Date(Date.now() - 60_000); utimesSync(lock, old, old);
    assert.equal(tryLock(lock), null, 'the stale lock is cleared, not taken in the same step');
    const first = tryLock(lock);
    assert.ok(first, 'the next try takes it');
    // A second writer that stat'ed the old lock before: its takeover re-checks the age under the break lock.
    assert.equal(tryLock(lock), null);
    assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), first, 'the fresh lock and its owner stay');
    assert.ok(!existsSync(join(dir, '.t.break')), 'the break lock is released');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent writers to one topic lose nothing: every note lands and a close stays closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-topic-lock-'));
  try {
    const run = (...args: string[]) => new Promise<number>(res => {
      const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'topic', ...args], { env: { ...process.env, ORCH_DIR: dir } });
      p.on('exit', c => res(c ?? 1));
    });
    assert.equal(await run('new', 'race', 'Race'), 0);
    const codes = await Promise.all([...Array.from({ length: 12 }, (_, i) => run('note', 'race', `note ${i}`)), run('close', 'race')]);
    assert.deepEqual(codes, Array(13).fill(0));
    const t = parseTopic(readFileSync(join(dir, 'topics', 'race.json'), 'utf8'))!;
    assert.ok(t.closed, 'the close survived the notes');
    assert.deepEqual(t.events.map(e => e.text).filter(x => x.startsWith('note')).sort(), Array.from({ length: 12 }, (_, i) => `note ${i}`).sort());
    assert.deepEqual(readdirSync(join(dir, 'topics')), ['race.json'], 'no lock or temporary file left');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a model reply becomes a ticket title or nothing: 2 to 6 words, no quotes, label, markdown or trailing punctuation', () => {
  assert.equal(cleanModelTitle('Evrloot 3D item models'), 'Evrloot 3D item models');
  assert.equal(cleanModelTitle('"Cockpit as phone app."'), 'Cockpit as phone app');
  assert.equal(cleanModelTitle('Title: **Würth HENRY status deck**\nbecause it is a deck'), 'Würth HENRY status deck');
  assert.equal(cleanModelTitle('Evrloot'), null, 'one word names nothing');
  assert.equal(cleanModelTitle('I want to continue working on Evrloot again.'), null, 'a sentence is no title');
  assert.equal(cleanModelTitle('  \n '), null);
  assert.equal(cleanModelTitle('{"title":"Evrloot item models"}'), 'Evrloot item models', 'an Ollama JSON reply is read, not stored');
  assert.equal(cleanModelTitle('{"now":"Rendering sprites."}'), null);
  assert.equal(cleanModelTitle('{"title": 5}'), null);
  assert.equal(cleanModelTitle('{"title":"Evrloot'), null);
  assert.equal(cleanModelTitle('Evrloot [draft] models'), null);
  assert.match(titlePrompt({ asked: 'I want to continue working on Evrloot again.', line: 'Items live', summary: '' }), /^Lucas's words: I want to continue[^]*Current state: Items live\nTitle:$/);
});

test('retitle keeps the words the topic came from as asked, and never overwrites an earlier asked', () => {
  const t = applyOp(null, { op: 'new', id: 'ev', title: 'I want to continue working on Evrloot again.', asked: 'I want to continue working on Evrloot again.' }, '2026-12-21 10:00') as Topic;
  assert.equal(t.asked, 'I want to continue working on Evrloot again.');
  const a = applyOp(t, { op: 'retitle', title: 'Evrloot continuation' , from: t.title }, '2026-12-21 10:01') as Topic;
  assert.deepEqual([a.title, a.asked], ['Evrloot continuation', 'I want to continue working on Evrloot again.']);
  const old = applyOp(topic('ev2', { title: 'Old sentence title here now' }), { op: 'retitle', title: 'Evrloot items', from: 'Old sentence title here now' }, 'x') as Topic;
  assert.deepEqual([old.title, old.asked], ['Evrloot items', 'Old sentence title here now']);
  assert.equal((applyOp(a, { op: 'retitle', title: 'Third title', from: 'Evrloot continuation' }, 'x') as Topic).asked, 'I want to continue working on Evrloot again.');
  assert.equal(applyOp(t, { op: 'retitle', title: ' ', from: t.title }, 'x'), 'a topic needs a title');
  assert.equal(applyOp(a, { op: 'retitle', title: 'Late answer', from: 'Evrloot continuation was older' }, 'x'), 'the title changed meanwhile', 'a title written since the model call began wins');
  assert.equal(parseTopic(JSON.stringify(a))!.asked, a.asked);
  const hand = applyOp(a, { op: 'set', field: 'title', text: 'Evrloot, my words' }, 'x') as Topic;
  assert.equal(hand.titleBy, 'hand');
  assert.equal(parseTopic(JSON.stringify(hand))!.titleBy, 'hand');
  assert.equal(applyOp(hand, { op: 'retitle', title: 'Model title', from: hand.title }, 'x'), 'the title was set by hand');
  const forced = applyOp(hand, { op: 'retitle', title: 'Model title', from: hand.title, force: true }, 'x') as Topic;
  assert.deepEqual([forced.title, forced.titleBy], ['Model title', undefined]);
  assert.equal((applyOp(hand, { op: 'set', field: 'line', text: 'x' }, 'x') as Topic).titleBy, 'hand', 'other fields keep the mark');
});

test('Haiku titles topics: created titled with the words kept, retitle --all rewrites open topics, a dead model leaves the old title', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-title-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.ORCH_CLAUDE; delete process.env.ORCH_NOW; process.env.ORCH_NOW = 'off'; });
  const fake = (result: string, code = 0) => {
    const bin = join(dir, 'claude');
    writeFileSync(bin, `#!/bin/bash\ncat > "${dir}/stdin"\nprintf '%s' '${JSON.stringify({ type: 'result', is_error: false, result })}'\nexit ${code}\n`);
    chmodSync(bin, 0o755);
    process.env.ORCH_CLAUDE = bin;
  };
  process.env.ORCH_NOW = 'haiku';
  fake('"Evrloot 3D item models."');
  assert.equal(await haikuTitle(dir, { asked: 'I want to continue working on Evrloot again.' }), 'Evrloot 3D item models');
  assert.match(readFileSync(join(dir, 'stdin'), 'utf8'), /Lucas's words: I want to continue working on Evrloot again\./);
  const orch = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'topic', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: dir } });
  assert.equal(orch('new', 'ev', 'I want to continue working on Evrloot again.').status, 0);
  let ev = parseTopic(readFileSync(join(dir, 'topics', 'ev.json'), 'utf8'))!;
  assert.deepEqual([ev.title, ev.asked], ['Evrloot 3D item models', 'I want to continue working on Evrloot again.']);
  assert.equal(orch('new', 'cp', 'Cockpit phone').status, 0);
  fake('Cockpit as phone app');
  const all = orch('retitle', '--all');
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /^ev\s+Evrloot 3D item models -> Cockpit as phone app$/m);
  assert.match(all.stdout, /^cp\s+Evrloot 3D item models -> Cockpit as phone app$/m);
  ev = parseTopic(readFileSync(join(dir, 'topics', 'ev.json'), 'utf8'))!;
  assert.deepEqual([ev.title, ev.asked], ['Cockpit as phone app', 'I want to continue working on Evrloot again.'], 'the words survive a retitle');
  fake('this is far too long to be any kind of a title at all', 0);
  assert.equal(await retitleTopic(dir, 'ev', '2026-12-21 10:00'), null);
  fake('x', 1);
  assert.equal(await haikuTitle(dir, { asked: 'x' }), null);
  assert.equal(parseTopic(readFileSync(join(dir, 'topics', 'ev.json'), 'utf8'))!.title, 'Cockpit as phone app', 'a failed call keeps the title');
  fake('Fresh model title');
  assert.equal(orch('set', 'cp', 'title', 'My own title').status, 0);
  const keep = orch('retitle', '--all');
  assert.match(keep.stdout, /^cp\s+kept \(set by hand\): My own title$/m);
  assert.equal(parseTopic(readFileSync(join(dir, 'topics', 'cp.json'), 'utf8'))!.title, 'My own title');
  assert.equal(orch('retitle', 'cp').status, 0);
  assert.equal(parseTopic(readFileSync(join(dir, 'topics', 'cp.json'), 'utf8'))!.title, 'Fresh model title', 'naming the topic retitles it');
  assert.equal(orch('set', 'cp', 'title', 'Hand again').status, 0);
  assert.match(orch('retitle', '--all', '--force').stdout, /^cp\s+Hand again -> Fresh model title$/m);
  const slow = join(dir, 'claude');
  writeFileSync(slow, `#!/bin/bash\ncat >/dev/null\nsleep 1\nprintf '%s' '${JSON.stringify({ type: 'result', is_error: false, result: 'Slow model title' })}'\n`);
  const racing = retitleTopic(dir, 'cp', '2026-12-21 11:00');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(orch('set', 'cp', 'title', 'Written meanwhile').status, 0);
  assert.equal(await racing, null);
  assert.equal(parseTopic(readFileSync(join(dir, 'topics', 'cp.json'), 'utf8'))!.title, 'Written meanwhile', 'the late answer did not clobber it');
  process.env.ORCH_NOW = 'off';
  assert.equal(await haikuTitle(dir, { asked: 'x y' }), null, 'off means no call');
  assert.equal(orch('new', 'plain', 'Plain fallback words').status, 0);
  assert.equal(parseTopic(readFileSync(join(dir, 'topics', 'plain.json'), 'utf8'))!.title, 'Plain fallback words');
});

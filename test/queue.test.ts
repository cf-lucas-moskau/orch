import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { get, request } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buildQueue, checkAnswer, heldCodexBlocks, mediaPaths, reviewFor, sayText, shortLabel, urls, validAnswer, type Item, type Ledger } from '../src/queue.ts';
import type { Worker } from '../src/dispatch.ts';
import type { Idea } from '../src/ideas.ts';
import { openBrowser } from './fixtures/browser.ts';

const decision = (id: string, status: string, opened: string, extra = '') => ({ id, md: `# ${id}: Push the fix?

- Session: fixer (w1, w1:p1)
- Opened: ${opened}
- Status: ${status}
- Stakes: pushes to main
- Gates: npm test passed

## Facts
- The fix is in /tmp/q/shot.png and clips/run.mp4.${extra}

## Options
1. Push now
2. Wait

## Recommendation
1, the tests pass.

## Outcome
` });

const worker = (name: string, sid: string, extra: Partial<Worker> = {}): Worker =>
  ({ name, sid, repo: 'game', task: `task of ${name}`, branch: `orch/${name}`, worktree: `/w/${name}`, pane: 'w9:p1', status: 'running', ...extra } as Worker);

const idea = (id: string, extra: Partial<Idea>): Idea =>
  ({ id, thread: 't', message: 'm', author: { id: '1', name: 'kingluuu' }, text: `${id} text\nmore`, state: 'talk', created: '', updated: '2026-11-09T10:00:00Z', ...extra } as Idea);

const ledger = (p: Partial<Ledger>): Ledger =>
  ({ root: '/orch', decisions: [], workers: [], feed: [], ideas: [], ideaFiles: {}, log: '', prStates: {}, ...p });

const ev = (sid: string, ts: string, event: string, msg: string, extra: object = {}) => ({ ts, sid, event, cwd: '', prompt: '', msg, ...extra });
const noRev = ({ rev, ...rest }: Item) => rest;

test('open decisions only, with the deck answers, recommendation, links and media', () => {
  const q = buildQueue(ledger({ decisions: [decision('D-2', 'accepted', '2026-11-08 09:00'), decision('D-3', 'open', '2026-11-09 09:00', ' See https://github.com/o/game/pull/7.')] }));
  assert.equal(q.length, 1);
  assert.match(q[0].rev, /^[0-9a-f]{16}$/);
  assert.deepEqual(noRev(q[0]), {
    key: 'D-3', kind: 'decision', title: 'D-3: Push the fix?', who: 'fixer (w1, w1:p1)', since: '2026-11-09 09:00',
    recommendation: '1, the tests pass.',
    detail: 'Stakes: pushes to main\n\nGates: npm test passed\n\nFacts\n- The fix is in /tmp/q/shot.png and clips/run.mp4. See https://github.com/o/game/pull/7.\n\nOptions\n1. Push now\n2. Wait',
    links: [{ label: 'game #7', url: 'https://github.com/o/game/pull/7' }],
    media: ['/tmp/q/shot.png', '/orch/clips/run.mp4'], docs: ['/orch/decisions/D-3.md'],
    answers: { accept: 'D-3: yes, go with your recommendation.', reject: 'D-3: no, ', edit: 'D-3: ', options: [
      { label: 'As orch says', text: 'D-3: yes, go with your recommendation.' },
      { label: 'Push now', text: 'D-3: option 1 (Push now).' }, { label: 'Wait', text: 'D-3: option 2 (Wait).' },
    ] },
  });
});

test('a worker question or permission prompt is queued, keyed by its occurrence, until someone answers it', () => {
  const workers = [worker('asker', 's1'), worker('blocked', 's2'), worker('answered', 's3'), worker('closed', 's4', { status: 'closed' })];
  const feed = [
    ev('s1', '2026-11-09T10:00:00Z', 'Stop', 'Tests pass. Should I add the e2e test too?'),
    ev('s2', '2026-11-09T09:00:00Z', 'Notification', 'Claude needs your permission to use Bash'),
    ev('s3', '2026-11-09T09:00:00Z', 'Stop', 'Should I push?'),
    ev('s3', '2026-11-09T09:01:00Z', 'UserPromptSubmit', ''),
    ev('s4', '2026-11-09T09:00:00Z', 'Stop', 'Should I push?'),
  ];
  const q = buildQueue(ledger({ workers, feed }));
  assert.deepEqual(q.map(i => [i.key, i.kind, i.title]), [
    ['worker:blocked@2026-11-09T09:00:00Z', 'blocked', 'blocked is blocked: Claude needs your permission to use Bash'],
    ['worker:asker@2026-11-09T10:00:00Z', 'question', 'asker asks'],
  ]);
  assert.deepEqual(q[1].answers, { accept: 'Steer asker: yes, go with your recommendation.', reject: 'Steer asker: no, ', edit: 'Steer asker: ',
    options: [{ label: 'Yes, its pick', text: 'Steer asker: yes, go with your recommendation.' }] });
  assert.deepEqual(q[0].answers.options, [{ label: 'Allow', text: 'blocked waits on a permission prompt: allow it.' }, { label: 'Deny', text: 'blocked waits on a permission prompt: deny it.' }]);
  assert.equal(q[1].detail, 'Tests pass. Should I add the e2e test too?');
});

test('a Codex worker has no session id; its events are found by its worktree', () => {
  const q = buildQueue(ledger({
    workers: [worker('cx', '', { worktree: '/w/cx', kind: 'codex' })],
    feed: [ev('codex-sid', '2026-11-09T10:00:00Z', 'Stop', 'Want me to push?', { cwd: '/w/cx', agent: 'codex' }),
      ev('other', '2026-11-09T11:00:00Z', 'Stop', 'Should I merge?', { cwd: '/w/elsewhere', agent: 'codex' })],
  }));
  assert.deepEqual(q.map(i => [i.key, i.detail]), [['worker:cx@2026-11-09T10:00:00Z', 'Want me to push?']]);
});

test('a Codex permission prompt becomes a call only after 3 minutes open, saying orch was told; Claude blocks show at once', () => {
  const t0 = Date.parse('2026-11-09T10:00:00Z');
  const workers = [worker('cx', '', { worktree: '/w/cx', kind: 'codex' }), worker('cl', 'cl-sid')];
  const feed = [ev('codex-sid', '2026-11-09T10:00:00Z', 'Notification', 'Codex needs your permission: run the town perf comparison?', { cwd: '/w/cx', agent: 'codex' }),
    ev('cl-sid', '2026-11-09T10:00:00Z', 'Notification', 'Claude needs your permission to use Bash')];
  const at = (ms: number) => buildQueue(ledger({ workers, feed, now: t0 + ms }));

  assert.deepEqual(at(2 * 60_000 + 59_000).map(i => i.key), ['worker:cl@2026-11-09T10:00:00Z']);
  assert.deepEqual(heldCodexBlocks(workers, feed, t0 + 60_000), ['worker:cx@2026-11-09T10:00:00Z']);

  const due = at(3 * 60_000);
  assert.deepEqual(due.map(i => i.key), ['worker:cl@2026-11-09T10:00:00Z', 'worker:cx@2026-11-09T10:00:00Z']);
  const cx = due.find(i => i.key.startsWith('worker:cx'))!;
  assert.equal(cx.title, 'cx is blocked: Codex needs your permission: run the town perf comparison?');
  assert.match(cx.detail, /^Codex needs your permission: run the town perf comparison\?\n\norch answers Codex prompts and was told at \d\d:\d\d; you only see one still open after 3 minutes\.$/);
  assert.equal(due.find(i => i.key.startsWith('worker:cl'))!.detail, 'Claude needs your permission to use Bash');
  assert.deepEqual(heldCodexBlocks(workers, feed, t0 + 3 * 60_000), []);
});

test('a Codex prompt that cleared within its hold never shows; a Codex question is not held', () => {
  const t0 = Date.parse('2026-11-09T10:00:00Z');
  const workers = [worker('cx', '', { worktree: '/w/cx', kind: 'codex' })];
  const cleared = [ev('x', '2026-11-09T10:00:00Z', 'Notification', 'Codex needs your permission: build?', { cwd: '/w/cx', agent: 'codex' }),
    ev('x', '2026-11-09T10:01:30Z', 'Stop', 'Build finished.', { cwd: '/w/cx', agent: 'codex' })];
  assert.deepEqual(buildQueue(ledger({ workers, feed: cleared, now: t0 + 10 * 60_000 })), []);
  const asks = [ev('x', '2026-11-09T10:00:00Z', 'Stop', 'Want me to push?', { cwd: '/w/cx', agent: 'codex' })];
  assert.deepEqual(buildQueue(ledger({ workers, feed: asks, now: t0 })).map(i => i.kind), ['question']);
});

test('a Codex prompt is resolved by a later Codex tool call from its worktree; nothing after it for 3+ minutes is a call', () => {
  const t0 = Date.parse('2026-11-09T10:00:00Z');
  const workers = [worker('cx', '', { worktree: '/w/cx', kind: 'codex' })];
  const feed = [ev('x', '2026-11-09T10:00:00Z', 'Notification', 'Codex needs your permission: build?', { cwd: '/w/cx', agent: 'codex' })];
  const keys = (s: Partial<Ledger>) => buildQueue(ledger({ workers, feed, now: t0 + 30 * 60_000, ...s })).map(i => i.key);

  assert.deepEqual(keys({ codexCalls: { cx: '2026-11-09T10:00:41Z' } }), [], 'a tool call after the prompt: the reviewer approved it');
  assert.deepEqual(keys({ codexCalls: { cx: '' } }), ['worker:cx@2026-11-09T10:00:00Z'], 'nothing after it for 30 minutes: a call');
  assert.deepEqual(keys({ codexCalls: { cx: '2026-11-09T10:00:00Z' } }), ['worker:cx@2026-11-09T10:00:00Z'], 'a call at or before the prompt does not count');
  assert.deepEqual(keys({}), ['worker:cx@2026-11-09T10:00:00Z'], 'no heartbeat read: nothing clears');
  assert.deepEqual(heldCodexBlocks(workers, feed, t0 + 60_000, { codexCalls: { cx: '2026-11-09T10:00:41Z' } }), [], 'a resolved prompt is not held either');
});

test('an approved long-running Codex command never surfaces: herdr shows its pane working, not blocked', () => {
  const t0 = Date.parse('2026-11-09T10:00:00Z');
  const workers = [worker('cx', '', { worktree: '/w/cx', kind: 'codex', pane: 'wC:p1' }), worker('cl', 'cl-sid', { pane: 'wL:p1' })];
  const feed = [ev('x', '2026-11-09T10:00:00Z', 'Notification', 'Codex needs your permission: render the 10-minute atlas?', { cwd: '/w/cx', agent: 'codex' }),
    ev('cl-sid', '2026-11-09T10:00:00Z', 'Notification', 'Claude needs your permission to use Bash')];
  // A 10-minute render: no tool call lands until it ends, the pane says working the whole time.
  const keys = (panes?: Record<string, string>) => buildQueue(ledger({ workers, feed, now: t0 + 10 * 60_000, codexCalls: { cx: '' }, panes })).map(i => i.key);
  assert.deepEqual(keys({ 'wC:p1': 'working', 'wL:p1': 'working' }), ['worker:cl@2026-11-09T10:00:00Z'], 'approved and running: no call; a Claude block is not touched');
  assert.deepEqual(keys({ 'wC:p1': 'done', 'wL:p1': 'blocked' }), ['worker:cl@2026-11-09T10:00:00Z'], 'the turn ended: no call');
  assert.deepEqual(keys({ 'wC:p1': 'blocked', 'wL:p1': 'blocked' }), ['worker:cl@2026-11-09T10:00:00Z', 'worker:cx@2026-11-09T10:00:00Z'], 'still on screen after 3 minutes: a call');
  assert.deepEqual(keys({ 'wL:p1': 'blocked' }), ['worker:cl@2026-11-09T10:00:00Z', 'worker:cx@2026-11-09T10:00:00Z'], 'pane unknown to herdr: the time rule alone');
  assert.deepEqual(keys(undefined), ['worker:cl@2026-11-09T10:00:00Z', 'worker:cx@2026-11-09T10:00:00Z'], 'herdr not answered yet: the time rule alone');
});

test('the server resolves a Codex prompt from the tool heartbeat (feed/tools), the file the live cards read', async t => {
  const p = await page(t);
  const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const local = new Date(now - 20 * 60_000), pad = (n: number) => String(n).padStart(2, '0');
  const started = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}`;
  const tree = join(p.dir, 'wt-cx'), day = iso(now).slice(0, 10), prompt = iso(now - 10 * 60_000);
  writeFileSync(join(p.dir, 'workers.json'), JSON.stringify([{ name: 'cx', kind: 'codex', repo: 'game', task: 't', branch: 'orch/cx', worktree: tree, pane: 'w9:p1', status: 'running', started }]));
  mkdirSync(join(p.dir, 'feed', 'tools'), { recursive: true });
  writeFileSync(join(p.dir, 'feed', `${day}.jsonl`), `${JSON.stringify({ ts: prompt, sid: 'cx-sid', event: 'Notification', cwd: tree, agent: 'codex', msg: 'Codex needs your permission: run the perf comparison?' })}\n`);
  const cx = async () => (await p.items()).filter(i => i.key === `worker:cx@${prompt}`).length;
  assert.equal(await cx(), 1, 'open 10 minutes with no tool call after it: a call');
  writeFileSync(join(p.dir, 'feed', 'tools', `${day}.jsonl`), `${JSON.stringify({ ts: iso(now - 9 * 60_000), sid: 'cx-sid', event: 'PostToolUse', cwd: tree, agent: 'codex', tool: 'Bash', target: 'npm run perf' })}\n`);
  assert.equal(await cx(), 0, 'a Codex tool call from its worktree after the prompt resolves it');
});

test('an unreadable heartbeat clears no Codex prompt and never stops an answer', async t => {
  const p = await page(t);
  const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const tree = join(p.dir, 'wt-cx'), day = iso(now).slice(0, 10), prompt = iso(now - 10 * 60_000);
  writeFileSync(join(p.dir, 'workers.json'), JSON.stringify([{ name: 'cx', kind: 'codex', repo: 'game', task: 't', branch: 'orch/cx', worktree: tree, pane: 'w9:p1', status: 'running', started: '2026-01-01 00:00' }]));
  mkdirSync(join(p.dir, 'feed'));
  writeFileSync(join(p.dir, 'feed', `${day}.jsonl`), `${JSON.stringify({ ts: prompt, sid: 'cx-sid', event: 'Notification', cwd: tree, agent: 'codex', msg: 'Codex needs your permission: build?' })}\n`);
  // A directory where the day's heartbeat file should be: every read of it fails.
  mkdirSync(join(p.dir, 'feed', 'tools', `${day}.jsonl`), { recursive: true });
  const items = await p.items();
  assert.deepEqual(items.map(i => i.key).sort(), ['D-7', 'D-8', `worker:cx@${prompt}`], 'nothing cleared, the queue still builds');
  const d7 = items.find(i => i.key === 'D-7')!;
  const r = await p.post({ key: 'D-7', rev: d7.rev, text: d7.answers.accept });
  assert.equal(r.status, 200, 'an unrelated answer still goes through');
  assert.match(p.prompts(), /^w1:p1 D-7: /);
});

test('idea asks are open questions keyed by when they were asked; deploys are ideas being put live', () => {
  const q = buildQueue(ledger({
    ideas: [
      idea('I-1', { questions: [{ askedAt: '2026-11-09T08:00:00Z', text: 'Which room?', recommend: 'the north one', wait: true }], title: { title: 'Crafting room' } }),
      idea('I-2', { questions: [{ askedAt: '2026-11-09T08:00:00Z', text: 'Old?', answered: '2026-11-09T08:01:00Z' }] }),
      idea('I-3', { questions: [{ askedAt: '2026-11-09T08:00:00Z', text: 'Gone?' }], state: 'closed' }),
      idea('I-4', { state: 'building', stage: 'deploying', worker: 'idea-4', round: 2 }),
      idea('I-5', { state: 'building', stage: 'checking' }),
    ],
    ideaFiles: { 'I-1': ['/orch/ideas/inbox/I-1/a.png', '/orch/ideas/progress/I-1/b.mp4'] },
  }));
  assert.deepEqual(q.map(i => [i.key, i.title, i.who, i.recommendation]), [
    ['idea:I-1@2026-11-09T08:00:00Z', 'I-1 · Crafting room', 'asks kingluuu, no timeout', 'the north one'],
    ['deploy:I-4@2', 'Deploy I-4 · I-4 text', 'idea-4', ''],
  ]);
  assert.deepEqual(q[0].media, ['/orch/ideas/inbox/I-1/a.png', '/orch/ideas/progress/I-1/b.mp4']);
  assert.deepEqual(q[0].answers, { accept: 'I-1: answer the open question with your recommendation.', reject: 'I-1: not your recommendation, ', edit: 'I-1: ',
    options: [{ label: "orch's pick", text: 'I-1: answer the open question with your recommendation.' }] });
  assert.equal(q[1].answers.accept, 'Deploy I-4 now.');
  assert.deepEqual(q[1].answers.options.map(o => o.text), ['Deploy I-4 now.', 'Hold the deploy of I-4.']);
});

test('a PR is queued for merge until a merge line or GitHub says it is done, with its review from the log', () => {
  const log = [
    '- 2026-11-08 08:00 review game orch/a: 1 agreed, 0 Claude only, 0 Codex only -> reviews/2026-11-08-game-orcha.md',
    '- 2026-11-09 08:50 review game orch/a-apps-packages: 0 agreed, 1 Claude only, 0 Codex only -> reviews/2026-11-09-game-orcha-apps-packages.md',
    '- 2026-11-09 08:55 review game orch/a-2: 0 agreed, 0 Claude only, 0 Codex only -> reviews/2026-11-09-game-orcha-2.md',
    '- 2026-11-09 09:00 open-pr a (autonomous): https://github.com/o/game/pull/5',
    '- 2026-11-09 09:10 open-pr b (by Lucas): https://github.com/o/game/pull/6',
    '- 2026-11-09 09:20 open-pr c (autonomous): https://github.com/o/game/pull/8',
    '- 2026-11-09 09:30 merge game #6 (autonomous): squash-merged abcd1234',
    '- 2026-11-09 09:31 merge game #5 refused: checks pending',
  ].join('\n');
  const q = buildQueue(ledger({
    log, workers: [worker('a', 'sa'), worker('b', 'sb'), worker('c', 'sc'), worker('a-2', 'sa2')],
    prStates: { 'https://github.com/o/game/pull/8': 'MERGED' },
  }));
  assert.deepEqual(q.map(i => [i.key, i.title, i.docs, i.answers.accept]), [
    ['merge:game#5', 'Merge game #5 (a)', ['/orch/reviews/2026-11-09-game-orcha-apps-packages.md'], 'Merge https://github.com/o/game/pull/5 (a).'],
  ]);
});

test('a review belongs to the exact branch, never to a longer branch sharing its prefix', () => {
  const log = [
    '- 2026-11-07 13:36 review evr orch/idea-44: x -> reviews/2026-11-07-evr-orchidea-44.md',
    '- 2026-11-09 09:09 review evr orch/idea-44-2-apps-packages: x -> reviews/2026-11-09-evr-orchidea-44-2-apps-packages.md',
    '- 2026-11-09 09:10 review other orch/idea-44: x -> reviews/2026-11-09-other-orchidea-44.md',
  ].join('\n');
  const branches = ['orch/idea-44', 'orch/idea-44-2'];
  assert.equal(reviewFor(log, 'evr', 'orch/idea-44', branches), '2026-11-07-evr-orchidea-44.md');
  assert.equal(reviewFor(log, 'evr', 'orch/idea-44-2', branches), '2026-11-09-evr-orchidea-44-2-apps-packages.md');
  assert.equal(reviewFor(log, 'evr', 'orch/idea-4', branches), undefined);
});

test('ranked by kind, then oldest first', () => {
  const q = buildQueue(ledger({
    decisions: [decision('D-9', 'open', '2026-11-09 12:00'), decision('D-4', 'open', '2026-11-08 12:00')],
    ideas: [idea('I-1', { questions: [{ askedAt: '2026-11-01T08:00:00Z', text: 'q' }] })],
    workers: [worker('w', 's')],
    feed: [ev('s', '2026-11-07T10:00:00Z', 'Stop', 'Want me to push?')],
  }));
  assert.deepEqual(q.map(i => i.key), ['D-4', 'D-9', 'worker:w@2026-11-07T10:00:00Z', 'idea:I-1@2026-11-01T08:00:00Z']);
});

test('an answer must be the accept text or a finished reject or edit', () => {
  const [d] = buildQueue(ledger({ decisions: [decision('D-1', 'open', '')] }));
  assert.equal(validAnswer(d, 'D-1: yes, go with your recommendation.'), true);
  assert.equal(validAnswer(d, 'D-1: no, wait for the review'), true);
  assert.equal(validAnswer(d, 'D-1: '), false);
  assert.equal(validAnswer(d, 'D-2: yes, go with your recommendation.'), false);
  assert.equal(validAnswer(d, 'Steer x: rm -rf'), false);
  const [m] = buildQueue(ledger({ workers: [worker('a', 'sa')], log: '- 2026-11-09 09:00 open-pr a (autonomous): https://github.com/o/game/pull/5' }));
  assert.equal(validAnswer(m, "Don't merge https://github.com/o/game/pull/5 yet."), true, 'a button of the item, no prefix of its own');
});

test('free text goes out as the user\'s own words, quoted, for that item; empty text is refused', () => {
  const [d] = buildQueue(ledger({ decisions: [decision('D-1', 'open', '2026-11-09 09:00')] }));
  const busy = { sending: new Set<string>(), sent: new Map<string, unknown>() };
  assert.deepEqual(checkAnswer([d], { key: 'D-1', rev: d.rev, say: '  reboot tonight,\nthen clean up  ' }, busy),
    { item: d, text: 'D-1: Lucas wrote: "reboot tonight,\nthen clean up"' });
  assert.deepEqual(checkAnswer([d], { key: 'D-1', rev: d.rev, say: '   ' }, busy), { status: 400, error: 'write something first' });
  assert.deepEqual(checkAnswer([d], { key: 'D-1', rev: 'old', say: 'x' }, busy), { status: 409, error: 'D-1 changed since you opened it; look again' });
  const [w] = buildQueue(ledger({ workers: [worker('asker', 's1')], feed: [ev('s1', '2026-11-09T10:00:00Z', 'Stop', 'Should I push?')] }));
  assert.equal(sayText(w, 'only after the e2e test'), 'Steer asker: Lucas wrote: "only after the e2e test"');
  assert.equal(shortLabel('Reboot spare-mbp when convenient (frees the 12.6 GB swap; then `orch here`).'), 'Reboot spare-mbp when convenient');
  assert.equal(shortLabel('Clean up the three paused evrloot workers and their compose stacks today'), 'Clean up the three paused evrloot…');
});

test('a stale answer is refused: a newer prompt, a changed item, a reused idea, one already sent or sending', () => {
  const busy = { sending: new Set<string>(), sent: new Map<string, unknown>() };
  const workers = [worker('w', 's')];
  const first = buildQueue(ledger({ workers, feed: [ev('s', '2026-11-09T10:00:00Z', 'Notification', 'Claude needs your permission to use Bash')] }));
  const opened = first[0];
  // The first prompt was answered in the pane; a new one came up while the page still showed the old one.
  const later = buildQueue(ledger({ workers, feed: [
    ev('s', '2026-11-09T10:00:00Z', 'Notification', 'Claude needs your permission to use Bash'),
    ev('s', '2026-11-09T10:01:00Z', 'UserPromptSubmit', ''),
    ev('s', '2026-11-09T10:05:00Z', 'Notification', 'Claude needs your permission to use Bash'),
  ] }));
  const allow = 'w waits on a permission prompt: allow it.';
  assert.deepEqual(checkAnswer(later, { key: opened.key, rev: opened.rev, text: allow }, busy),
    { status: 409, error: 'worker:w@2026-11-09T10:00:00Z left the queue; nothing was sent' });
  assert.equal('item' in checkAnswer(later, { key: later[0].key, rev: later[0].rev, text: allow }, busy), true);

  const ask = (text: string, askedAt = '2026-11-09T08:00:00Z') => buildQueue(ledger({ ideas: [idea('I-1', { questions: [{ askedAt, text }] })] }));
  const [q1] = ask('North or south?');
  const accept = 'I-1: answer the open question with your recommendation.';
  assert.deepEqual(checkAnswer(ask('North or south?', '2026-11-09T09:00:00Z'), { key: q1.key, rev: q1.rev, text: accept }, busy),
    { status: 409, error: 'idea:I-1@2026-11-09T08:00:00Z left the queue; nothing was sent' }, 'a new question on the same idea');
  assert.deepEqual(checkAnswer(ask('East or west?'), { key: q1.key, rev: q1.rev, text: accept }, busy),
    { status: 409, error: 'idea:I-1@2026-11-09T08:00:00Z changed since you opened it; look again' });

  busy.sending.add(q1.key);
  assert.deepEqual(checkAnswer([q1], { key: q1.key, rev: q1.rev, text: accept }, busy), { status: 409, error: 'idea:I-1@2026-11-09T08:00:00Z is being answered right now' });
  busy.sending.clear(); busy.sent.set(q1.key, {});
  assert.deepEqual(checkAnswer([q1], { key: q1.key, rev: q1.rev, text: accept }, busy), { status: 409, error: 'idea:I-1@2026-11-09T08:00:00Z was already answered' });
});

test('media paths and links are found in prose', () => {
  assert.deepEqual(mediaPaths('see `/a/b c.png`, ~/shots/x.webp and reviews/clip.mp4. Also left/right and foo.png?', '/orch', '/Users/me'),
    ['/Users/me/shots/x.webp', '/orch/reviews/clip.mp4']);
  assert.deepEqual(urls('PR https://github.com/o/r/pull/3, then https://api.runforit.io.'),
    [{ label: 'r #3', url: 'https://github.com/o/r/pull/3' }, { label: 'api.runforit.io', url: 'https://api.runforit.io' }]);
});

const killPort = (port: number) => {
  const pid = spawnSync('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout.trim();
  for (const p of pid.split('\n').filter(Boolean)) process.kill(Number(p));
};

test('the watcher starts the queue page when its port is down, and it outlives the watcher', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-queue-watch-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const home = join(dir, 'home');
  mkdirSync(join(home, 'Library', 'Logs'), { recursive: true });
  for (const d of ['feed', 'ideas']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'ideas', 'config.json'), '{"adapter":"mock"}');
  const pageUp = () => fetch(`http://127.0.0.1:${port}/api/queue`).then(r => r.ok, () => false);
  const w = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/watch.ts')],
    { env: { ...process.env, ORCH_DIR: dir, ORCH_SID: 'test', ORCH_QUEUE_PORT: String(port), HOME: home } });
  try {
    const line = await new Promise<string>((done, fail) => {
      const t = setTimeout(() => fail(new Error('no QUEUE line in 15 s')), 15_000);
      let out = '';
      w.stdout.on('data', d => { out += d; const m = out.match(/^QUEUE .*$/m); if (m) { clearTimeout(t); done(m[0]); } });
    });
    assert.match(line, new RegExp(`^QUEUE started on http://127\\.0\\.0\\.1:${port} \\(it was down\\)(; tailnet login link \\(one use\\): http://\\S+:${port}/login\\?code=[0-9a-f]{32})?$`));
    w.kill();
    await new Promise(r => w.once('exit', r));
    assert.equal(await pageUp(), true, 'detached: stopping the watcher leaves the page running');
    assert.equal(statSync(join(dir, 'secrets', 'queue-token')).mode & 0o777, 0o600, 'the token is readable by the user only');
  } finally {
    w.kill();
    killPort(port);
    rmSync(dir, { recursive: true, force: true });
  }
});

// A server on an orch folder of its own, with a fake herdr that records what orch would be sent.
// holdMs: how long an answer waits in the outbox before it goes to orch (0: sent within the request).
// tailscale: what the fake `tailscale status --json` prints; without it the fake prints <dir>/tailscale.json once a
// test writes it, and fails until then, as on a Mac whose Tailscale is not up.
async function page(t: { after: (fn: () => void) => void }, holdMs = 0, env: Record<string, string> = {}, tailscale?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-queue-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin); mkdirSync(join(dir, 'decisions'));
  writeFileSync(join(dir, 'decisions', 'D-7.md'), decision('D-7', 'open', '2026-11-09 09:00').md);
  writeFileSync(join(dir, 'decisions', 'D-8.md'), decision('D-8', 'open', '2026-11-09 10:00').md);
  // orch's transcript, where the talk panel reads; the fake orch writes to it only once a test makes its folder.
  const home = join(dir, 'home');
  const transcript = join(home, '.claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'orch-sid.jsonl');
  writeFileSync(join(bin, 'herdr'), `#!/bin/bash
case "$1 $2" in
  "agent list") echo '{"result":{"agents":[{"agent":"claude","terminal_title_stripped":"orch","cwd":"${dir}","pane_id":"w1:p1","agent_status":"idle","name":"orch","agent_session":{"value":"orch-sid"}}]}}';;
  "agent read") printf '\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\n';;
  "agent prompt") sleep 1; printf '%s\\n' "$3 $4" >> "${dir}/prompts.txt"; "${process.execPath}" "${join(import.meta.dirname, 'fixtures', 'fake-orch.mjs')}" "${transcript}" "$4"; echo '{"result":{}}';;
  "agent get") echo '{"result":{"agent":{"agent_status":"working"}}}';;
esac
`);
  writeFileSync(join(bin, 'gh'), '#!/bin/bash\necho OPEN\n');
  writeFileSync(join(bin, 'tailscale'), tailscale ? `#!/bin/bash\ncat <<'JSON'\n${JSON.stringify(tailscale)}\nJSON\n` : `#!/bin/bash\n[ -f "${dir}/tailscale.json" ] && exec cat "${dir}/tailscale.json"\nexit 1\n`);
  for (const f of ['herdr', 'gh', 'tailscale']) chmodSync(join(bin, f), 0o755);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const srv: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/queue-run.ts')], {
    env: { ...process.env, ORCH_DIR: dir, ORCH_QUEUE_PORT: String(port), ORCH_ART_LIVE: 'off', ORCH_NOW: 'off', ORCH_QUEUE_HOLD_MS: String(holdMs), PATH: `${bin}:${process.env.PATH}`, HOME: home, ORCH_SID: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { srv.kill(); rmSync(dir, { recursive: true, force: true }); });
  let out = '', err = '', exited: number | null | undefined;
  srv.stdout!.on('data', d => { out += d; });
  srv.stderr!.on('data', d => { err += d; });
  srv.on('exit', c => { exited = c; });
  await new Promise<void>((res, rej) => { srv.stdout!.on('data', () => out.includes('queue on http://127.0.0.1') && res()); srv.on('exit', c => rej(new Error(`exit ${c}`))); });
  const base = `http://127.0.0.1:${port}`;
  const items = async (): Promise<Item[]> => (await (await fetch(`${base}/api/queue`)).json()).items;
  const post = (body: unknown, headers: Record<string, string> = { 'x-orch': 'queue' }, url = base) =>
    fetch(`${url}/api/answer`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const prompts = () => existsSync(join(dir, 'prompts.txt')) ? readFileSync(join(dir, 'prompts.txt'), 'utf8') : '';
  return { dir, port, base, items, post, prompts, transcript, out: () => out, err: () => err, exited: () => exited };
}

// A request with any Host and headers (fetch may not set Host), as tailscale serve sends them to the 127.0.0.1 listener.
function raw(port: number, path: string, headers: Record<string, string>, method = 'GET', body = ''): Promise<{ status: number; type: string; body: Buffer; headers: Record<string, unknown> }> {
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) } }, m => {
      const parts: Buffer[] = [];
      m.on('data', c => parts.push(c));
      m.on('end', () => res({ status: m.statusCode ?? 0, type: String(m.headers['content-type'] ?? ''), body: Buffer.concat(parts), headers: m.headers }));
    });
    r.on('error', rej);
    r.end(body);
  });
}

test('the home-screen install: manifest, icons, fonts, offline page and worker are served, and the page names them', async t => {
  const p = await page(t);
  const m = await (await fetch(`${p.base}/manifest.webmanifest`)).json();
  assert.deepEqual([m.display, m.start_url, m.scope, m.theme_color], ['standalone', '/', '/', '#131210']);
  const png = async (path: string) => { const r = await fetch(`${p.base}${path}`); const b = Buffer.from(await r.arrayBuffer()); return [r.status, r.headers.get('content-type'), b.readUInt32BE(16), b.readUInt32BE(20)]; };
  for (const i of m.icons) { const [n] = i.sizes.split('x').map(Number); assert.deepEqual(await png(i.src), [200, 'image/png', n, n], i.src); }
  assert.deepEqual(await png('/apple-touch-icon.png'), [200, 'image/png', 180, 180]);
  for (const f of ['inter', 'space-grotesk', 'jetbrains-mono']) {
    const r = await fetch(`${p.base}/fonts/${f}.woff2`);
    assert.deepEqual([r.status, r.headers.get('content-type'), Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString('latin1')], [200, 'font/woff2', 'wOF2'], f);
  }
  assert.match((await fetch(`${p.base}/sw.js`)).headers.get('content-type') ?? '', /javascript/);
  assert.match(await (await fetch(`${p.base}/offline.html`)).text(), /Can't reach the cockpit/);
  const html = await (await fetch(`${p.base}/`)).text();
  for (const tag of ['<link rel="manifest" href="/manifest.webmanifest">', '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
    '<meta name="apple-mobile-web-app-capable" content="yes">', '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    '<meta name="theme-color" content="#131210">', "navigator.serviceWorker.register('/sw.js')", 'viewport-fit=cover'])
    assert.ok(html.includes(tag), tag);
  assert.ok(!html.includes('fonts.googleapis.com'), 'fonts come from the cockpit itself');
});

test('in a browser at phone size the fonts come from the cockpit and the offline worker takes the page', async t => {
  const p = await page(t);
  const b = await openBrowser(p.base, { width: 390, height: 844 });
  if (!b) return t.skip('no Chromium on this machine');
  t.after(() => b.close());
  // clients.claim() hands the open page to the worker once it activates, without a reload.
  assert.equal(await b.until<string>('navigator.serviceWorker.controller?.scriptURL ?? ""', 'the worker controls the page', 10_000), `${p.base}/sw.js`);
  const fonts = await b.evaluate<string[]>(`document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/"/g, '')))`);
  for (const f of ['Inter', 'Space Grotesk']) assert.ok(fonts.includes(f), `${f} loaded from /fonts: ${fonts}`);
  const sources = await b.evaluate<string[]>(`performance.getEntriesByType('resource').map(e => e.name).filter(n => /woff2/.test(n))`);
  assert.ok(sources.length > 0 && sources.every(s => s.startsWith(`${p.base}/fonts/`)), `fonts from the cockpit only: ${sources}`);
  assert.equal(await b.evaluate<number>('document.documentElement.scrollWidth'), 390, 'nothing runs off the side');
});

test('behind tailscale serve: the owner\'s login opens the cockpit and answers; another login, or none, does not', async t => {
  const ts = { Self: { DNSName: 'mac.tail0.ts.net.', UserID: 7 }, User: { 7: { LoginName: 'lucas@example.com' } } };
  const p = await page(t, 0, {}, ts);
  const origin = 'https://mac.tail0.ts.net:8443';
  const served = (login?: string) => ({ host: 'mac.tail0.ts.net:8443', 'x-forwarded-for': '100.101.102.103', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mac.tail0.ts.net:8443', ...(login ? { 'tailscale-user-login': login } : {}) });

  const page1 = await raw(p.port, '/', served('lucas@example.com'));
  assert.equal(page1.status, 200, 'the owner\'s phone gets the page');
  const c = JSON.parse((await raw(p.port, '/api/cockpit', served('lucas@example.com'))).body.toString());
  assert.equal(c.local, false, 'the phone is not this Mac: localhost links stay closed');
  assert.equal((await raw(p.port, '/', served('mallory@example.com'))).status, 401, 'another tailnet user');
  assert.equal((await raw(p.port, '/api/cockpit', served())).status, 401, 'a tagged device: no login from serve');
  assert.equal((await raw(p.port, '/', { host: 'mac.tail0.ts.net:8443' })).status, 401, 'the tailnet name without serve\'s headers');
  assert.equal((await raw(p.port, '/apple-touch-icon.png', served())).status, 200, 'install files hold no data and answer anyone serve lets through');
  assert.equal((await raw(p.port, '/', { ...served('lucas@example.com'), host: 'evil.example' })).status, 421, 'a stray host');

  const d7 = (await p.items()).find(i => i.key === 'D-7')!;
  const answer = JSON.stringify({ key: 'D-7', rev: d7.rev, text: d7.answers.accept });
  assert.equal((await raw(p.port, '/api/answer', { ...served('lucas@example.com'), 'x-orch': 'queue', origin: 'https://evil.example' }, 'POST', answer)).status, 403, 'a foreign origin is refused');
  const ok = await raw(p.port, '/api/answer', { ...served('lucas@example.com'), 'x-orch': 'queue', origin }, 'POST', answer);
  assert.equal(ok.status, 200, `the page's own https origin may answer: ${ok.body}`);
  assert.match(p.prompts(), /^w1:p1 D-7: /);
  assert.equal(JSON.parse(await (await fetch(`${p.base}/api/cockpit`)).text()).local, true, 'a browser on this Mac is still local');
});

test('no other page may frame the cockpit: every response says so, refusals included', async t => {
  const ts = { Self: { DNSName: 'mac.tail0.ts.net.', UserID: 7 }, User: { 7: { LoginName: 'lucas@example.com' } } };
  const p = await page(t, 0, {}, ts);
  const served = { host: 'mac.tail0.ts.net:8443', 'x-forwarded-for': '100.101.102.103', 'tailscale-user-login': 'lucas@example.com' };
  const answers = [
    await raw(p.port, '/', served), await raw(p.port, '/api/cockpit', served), await raw(p.port, '/manifest.webmanifest', served),
    await raw(p.port, '/offline.html', {}), await raw(p.port, '/nothing-here', served),
    await raw(p.port, '/', { ...served, 'tailscale-user-login': 'mallory@example.com' }), await raw(p.port, '/', { host: 'evil.example' }),
  ];
  assert.deepEqual(answers.map(a => a.status), [200, 200, 200, 200, 404, 401, 421]);
  for (const [i, a] of answers.entries()) assert.deepEqual([a.headers['x-frame-options'], a.headers['content-security-policy']], ['DENY', "frame-ancestors 'none'"], `response ${i} (${a.status})`);
});

test('a cockpit started before Tailscale was up reads the tailnet name again when the phone\'s request misses', async t => {
  const p = await page(t, 0, { ORCH_TAILSCALE_TTL_MS: '0' });
  const served = { host: 'mac.tail0.ts.net:8443', 'x-forwarded-for': '100.101.102.103', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mac.tail0.ts.net:8443', 'tailscale-user-login': 'lucas@example.com' };
  assert.equal((await raw(p.port, '/', served)).status, 421, 'Tailscale still down: the name is unknown');
  writeFileSync(join(p.dir, 'tailscale.json'), JSON.stringify({ Self: { DNSName: 'mac.tail0.ts.net.', UserID: 7 }, User: { 7: { LoginName: 'lucas@example.com' } } }));
  assert.equal((await raw(p.port, '/', served)).status, 200, 'Tailscale up: the next request reads it and passes');
  assert.equal((await raw(p.port, '/', { ...served, 'tailscale-user-login': 'mallory@example.com' })).status, 401, 'and the owner check holds');
});

test('the talk panel: orch\'s exchange from its transcript, Just talk and a new topic sent through steer, a screenshot by its path', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ship.json'), JSON.stringify({ id: 'ship', title: 'Ship the fix', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const { talk, until, send, show } = talker(p);

  assert.equal((await talk()).found, false, 'no transcript yet');
  mkdirSync(join(p.transcript, '..'), { recursive: true });
  const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  writeFileSync(p.transcript, [
    { type: 'user', timestamp: at(30), origin: { kind: 'task-notification' }, message: { content: '<task-notification>watcher</task-notification>' } },
    { type: 'assistant', timestamp: at(30), message: { content: [{ type: 'text', text: 'Nothing new.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: at(30) },
    { type: 'user', timestamp: at(20), message: { content: 'Topic ship (title, not Lucas\'s words: "Ship the fix"): Lucas wrote: "is CI green?"' } },
    { type: 'assistant', timestamp: at(20), message: { content: [{ type: 'text', text: 'Green since 09:10.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: at(20) },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const first = await until(d => d.found);
  assert.deepEqual([first.found, first.working, show(first.rows)], [true, false, ['quiet 1', 'you [ship]: is CI green?', 'orch [ship]: Green since 09:10.']]);
  assert.deepEqual(Object.keys(await (await fetch(`${p.base}/api/talk?rev=${first.rev}`)).json()).sort(), ['at', 'rev', 'same']);
  // Tool traffic appended to the transcript changes nothing the panel shows: the same rev.
  appendFileSync(p.transcript, `${JSON.stringify({ type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } })}\n`);
  await new Promise(res => setTimeout(res, 1500));
  assert.equal((await talk()).rev, first.rev);

  const TALK = { kind: 'talk' };
  assert.equal((await send({ target: TALK, text: 'hi' }, {})).status, 403, 'no custom header, nothing sent');
  assert.equal((await send({ target: { kind: 'topic', id: 'Bad Id' }, text: 'hi' })).status, 400);
  assert.equal((await send({ target: 'talk', text: 'hi' })).status, 400, 'a bare string is no target');
  assert.equal((await send({ target: { kind: 'topic', id: 'nope' }, text: 'hi' })).status, 404);
  assert.equal((await send({ target: TALK, text: '  ' })).status, 400);
  assert.equal((await send({ target: TALK, text: 'hi', shot: join(p.dir, 'talk', '..', 'secrets', 'queue-token') })).status, 400, 'only the cockpit\'s own screenshots');
  assert.equal(p.prompts(), '');

  const r = await (await send({ target: TALK, text: 'anything\nfor me?' })).json();
  assert.equal(p.prompts(), 'w1:p1 Cockpit: Lucas wrote: "anything for me?"\n', 'Just talk, one line in orch\'s pane');
  const after = await until(d => !d.pending.length && d.rows.at(-1)?.text === 'Heard you: anything for me?');
  assert.deepEqual(show(after.rows).slice(-2), ['you: anything for me?', 'orch: Heard you: anything for me?']);
  assert.equal(after.rows.at(-2).sent, r.key, 'the transcript row knows the message that became it');

  // A topic whose id is "talk" is a topic, not Just talk.
  writeFileSync(join(p.dir, 'topics', 'talk.json'), JSON.stringify({ id: 'talk', title: 'Talk show', stage: 'new', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  assert.equal((await send({ target: { kind: 'topic', id: 'talk' }, text: 'book it' })).status, 200);
  assert.match(p.prompts(), /^w1:p1 Topic talk \(title, not Lucas.s words: "Talk show"\): Lucas wrote: "book it"$/m);

  // While orch is mid-turn, two identical messages: each is its own row, claimed by its own send.
  writeFileSync(join(p.transcript, '..', 'busy'), '');
  const y1 = await (await send({ target: TALK, text: 'yes' })).json();
  const y2 = await (await send({ target: TALK, text: 'yes' })).json();
  const yes = await until(d => d.rows.filter((x: { text: string; sent?: string }) => x.text === 'yes' && x.sent).length === 2 && !d.pending.length);
  assert.deepEqual(yes.rows.filter((x: { text: string }) => x.text === 'yes').map((x: { sent: string }) => x.sent), [y1.key, y2.key]);
  rmSync(join(p.transcript, '..', 'busy'));

  const made = await send({ target: { kind: 'new' }, text: 'Plan the Warema story for Tobi. Short.' });
  const mk = await made.json();
  assert.match(p.prompts(), /^w1:p1 New Topic plan-warema-story-tobi \(title, not Lucas.s words: "Plan the Warema story for Tobi\."\): Lucas wrote: "Plan the Warema story for Tobi\. Short\."$/m);
  const topic = JSON.parse(readFileSync(join(p.dir, 'topics', 'plan-warema-story-tobi.json'), 'utf8'));
  assert.deepEqual(topic.events.map((e: { who: string; text: string }) => `${e.who}: ${e.text}`), ['orch: opened the topic', 'you: Plan the Warema story for Tobi. Short.']);
  assert.match(readFileSync(join(p.dir, 'log.md'), 'utf8'), /topic new plan-warema-story-tobi: Plan the Warema story for Tobi\.$/m);
  const nt = await until(d => d.rows.some((x: { sent?: string }) => x.sent === mk.key));
  assert.equal(nt.rows.find((x: { sent?: string }) => x.sent === mk.key).made, 'plan-warema-story-tobi', 'the row says which topic its New topic made');
  assert.deepEqual(show(nt.rows).slice(-2), ['you [plan-warema-story-tobi]: Plan the Warema story for Tobi. Short.', 'orch [plan-warema-story-tobi]: Heard you: Plan the Warema story for Tobi. Short.']);

  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const shotPost = (b: Buffer, type: string) => fetch(`${p.base}/api/talk/shot`, { method: 'POST', headers: { 'content-type': type, 'x-orch': 'queue' }, body: b });
  const drop = (path: string) => fetch(`${p.base}/api/talk/shot/drop`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ path }) });
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.equal((await shotPost(Buffer.from('<svg/>'), 'image/png')).status, 415, 'the bytes must be the image they claim');
  const big = await shotPost(Buffer.concat([png, Buffer.alloc(13 << 20)]), 'image/png');
  assert.deepEqual([big.status, (await big.json()).error], [413, 'a screenshot is at most 12 MB'], 'the browser hears why');
  const { path } = await (await shotPost(png, 'image/png')).json();
  assert.match(path, new RegExp(`^${esc(join(p.dir, 'talk', 'tmp'))}/\\d{14}-[0-9a-f]{6}\\.png$`), 'unsent, it waits in tmp/');
  assert.equal((await fetch(`${p.base}/media?p=${encodeURIComponent(path)}`)).status, 200, 'the composer can show it before it is sent');
  assert.equal((await send({ target: { kind: 'topic', id: 'ship' }, text: 'this one', shot: path })).status, 200);
  const kept = join(p.dir, 'talk', basename(path));
  assert.match(p.prompts(), new RegExp(`^w1:p1 Topic ship \\(title, not Lucas.s words: "Ship the fix"\\): Lucas wrote: "this one \\[screenshot: ${esc(kept)}\\]"$`, 'm'), 'sent, it moved out of tmp/');
  assert.deepEqual([existsSync(path), existsSync(kept)], [false, true]);
  assert.equal((await fetch(`${p.base}/media?p=${encodeURIComponent(kept)}`)).status, 200, 'the panel shows the screenshot');
  const gone = (await (await shotPost(png, 'image/png')).json()).path;
  assert.equal((await drop(gone)).status, 200, 'Remove deletes an unsent screenshot');
  assert.deepEqual([existsSync(gone), (await drop(gone)).status, (await drop(kept)).status], [false, 404, 404], 'a sent one is never dropped');
  symlinkSync(join(p.dir, 'secrets', 'queue-token'), join(p.dir, 'talk', '20261210090000-abcdef.png'));
  assert.equal((await fetch(`${p.base}/media?p=${encodeURIComponent(join(p.dir, 'talk', '20261210090000-abcdef.png'))}`)).status, 404, 'a symlink in talk/ is not served');
});

// The talk panel's API on one page: GET, a GET that waits until the panel shows something, POST, and rows as text.
function talker(p: { base: string }) {
  const talk = async () => (await fetch(`${p.base}/api/talk`)).json();
  const until = async (ok: (d: any) => boolean, ms = 8000) => {
    for (const t0 = Date.now(); ; await new Promise(r => setTimeout(r, 150))) {
      const d = await talk();
      if (ok(d)) return d;
      if (Date.now() - t0 > ms) throw new Error(`the talk panel never got there: ${JSON.stringify(d).slice(0, 600)}`);
    }
  };
  const send = (body: unknown, headers: Record<string, string> = { 'x-orch': 'queue' }) =>
    fetch(`${p.base}/api/talk`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const show = (rows: { kind: string; text?: string; topic?: { id: string }; lines?: unknown[] }[]) => rows.map(r => r.kind === 'quiet' ? `quiet ${r.lines!.length}` : `${r.kind}${r.topic ? ` [${r.topic.id}]` : ''}: ${r.text}`);
  return { talk, until, send, show };
}

test('a New topic is made and sent at once with a quick title; Haiku retitles it in the background, once', async t => {
  const fake = mkdtempSync(join(tmpdir(), 'orch-title-claude-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  writeFileSync(join(fake, 'claude'), `#!/bin/bash\ncat >/dev/null\necho x >> "${fake}/calls"\nsleep 3\nprintf '%s' '${JSON.stringify({ is_error: false, result: 'Warema story for Tobi' })}'\n`);
  chmodSync(join(fake, 'claude'), 0o755);
  const p = await page(t, 0, { ORCH_NOW: 'haiku', ORCH_CLAUDE: join(fake, 'claude'), ORCH_NOW_TICK_MS: '60000' });
  const { send } = talker(p);
  const file = join(p.dir, 'topics', 'plan-warema-story-tobi.json');
  const t0 = Date.now();
  assert.equal((await send({ target: { kind: 'new' }, text: 'Plan the Warema story for Tobi. Short.' })).status, 200);
  assert.ok(Date.now() - t0 < 2500, 'the message did not wait for the model');
  const first = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([first.title, first.asked], ['Plan the Warema story for Tobi.', 'Plan the Warema story for Tobi. Short.']);
  for (let i = 0; i < 60 && JSON.parse(readFileSync(file, 'utf8')).title !== 'Warema story for Tobi'; i++) await new Promise(r => setTimeout(r, 200));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).title, 'Warema story for Tobi');
  assert.equal(readFileSync(join(fake, 'calls'), 'utf8').trim().split('\n').length, 1, 'one model call');
});

test('a talk message waits in the outbox: pending until it goes, Undo gives nothing to orch', async t => {
  const p = await page(t, 1500);
  const { talk, send } = talker(p);
  const r = await (await send({ target: { kind: 'talk' }, text: 'wait' })).json();
  assert.deepEqual([r.phase, r.words], ['held', 'wait']);
  const pending = (await talk()).pending;
  assert.deepEqual(pending.map((x: { key: string; phase: string; target: object; words: string }) => [x.key, x.phase, x.target, x.words]), [[r.key, 'held', { kind: 'talk' }, 'wait']]);
  const undo = await fetch(`${p.base}/api/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ key: r.key, id: r.id }) });
  assert.equal(undo.status, 200);
  await new Promise(res => setTimeout(res, 2000));
  assert.equal(p.prompts(), '', 'nothing reached orch');
  assert.deepEqual((await talk()).pending, []);
});

test('a topic note that fails after the message went stays on its row as a warning', async t => {
  const p = await page(t);
  const { until, send } = talker(p);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ship.json'), JSON.stringify({ id: 'ship', title: 'Ship', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  mkdirSync(join(p.transcript, '..'), { recursive: true });
  writeFileSync(p.transcript, '');
  // Another writer holds the topic past the note's 10 s wait.
  mkdirSync(join(p.dir, 'topics', '.ship.lock'));
  writeFileSync(join(p.dir, 'topics', '.ship.lock', 'owner'), 'a CLI writer');
  const r = await (await send({ target: { kind: 'topic', id: 'ship' }, text: 'push it' })).json();
  assert.match(r.warn, /^sent to orch, but the note on the topic failed: topic ship is busy/);
  // Once the outbox lets go of it, the warning lives on the transcript row.
  const d = await until(x => x.rows.some((y: { sent?: string; warn?: string }) => y.sent === r.key && y.warn));
  assert.match(d.rows.find((y: { sent?: string }) => y.sent === r.key).warn, /^sent to orch, but the note on the topic failed/);
  assert.deepEqual(d.pending, []);
});

test('the page answers through orch steer into orch\'s pane, logged in log.md, once', async t => {
  const p = await page(t);
  const [d7] = await p.items();
  assert.deepEqual((await p.items()).map(i => i.key), ['D-7', 'D-8']);
  assert.equal((await fetch(`${p.base}/doc?p=${encodeURIComponent(join(p.dir, 'decisions', 'D-7.md'))}`)).status, 200);
  assert.equal((await fetch(`${p.base}/doc?p=/etc/passwd`)).status, 404, 'only files the queue names');

  const yes = 'D-7: yes, go with your recommendation.';
  assert.equal((await p.post({ key: 'D-7', rev: d7.rev, text: yes }, {})).status, 403, 'no custom header, no answer');
  assert.equal((await p.post({ key: 'D-7', rev: d7.rev, text: yes }, { 'x-orch': 'queue', origin: 'https://evil.example' })).status, 403);
  assert.equal((await p.post({ key: 'D-7', rev: d7.rev, text: 'Steer x: something else' })).status, 400);
  assert.equal((await p.post({ key: 'D-7', rev: 'old', text: yes })).status, 409, 'a revision the page never saw');
  const rebound = await new Promise<number>(res => get({ host: '127.0.0.1', port: p.port, path: '/api/queue', headers: { host: `evil.example:${p.port}` } }, r => { r.resume(); res(r.statusCode!); }));
  assert.equal(rebound, 421, 'rebinding host refused');

  // Two devices answer at once: one goes through, the other is refused, and orch hears it once.
  const [a, b] = await Promise.all([
    p.post({ key: 'D-7', rev: d7.rev, text: 'D-7: no, wait for the review' }),
    new Promise(r => setTimeout(r, 300)).then(() => p.post({ key: 'D-7', rev: d7.rev, text: yes })),
  ]);
  assert.equal(a.status, 200, JSON.stringify(await a.clone().json()));
  assert.deepEqual([b.status, (await b.json()).error], [409, 'D-7 is being answered right now']);
  assert.equal(p.prompts(), 'w1:p1 D-7: no, wait for the review\n');
  assert.match(readFileSync(join(p.dir, 'log.md'), 'utf8'), /^- \S+ \S+ steer orch: D-7: no, wait for the review$/m);
  const after = await p.items() as (Item & { sent?: { text: string } })[];
  assert.equal(after[0].sent?.text, 'D-7: no, wait for the review', 'a second device sees it was answered');
  const again = await p.post({ key: 'D-7', rev: d7.rev, text: yes });
  assert.deepEqual([again.status, (await again.json()).error], [409, 'D-7 was already answered']);
  assert.equal(p.prompts(), 'w1:p1 D-7: no, wait for the review\n', 'nothing more reached orch');
});

test('the cockpit: free text reaches orch quoted, a topic is told, closed into the archive and reopened, all logged', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ship.json'), JSON.stringify({ id: 'ship', title: 'Ship the fix', stage: 'build', line: 'one line', summary: '', links: [{ label: 'shot', url: '/tmp/none.png' }], events: [], opened: '2026-11-01 00:00', match: ['fixer'] }));
  const c = await (await fetch(`${p.base}/api/cockpit`)).json();
  assert.match(await (await fetch(p.base)).text(), /<title>orch cockpit<\/title>/);
  assert.deepEqual(c.asks.map((a: { key: string; topic?: { id: string } }) => [a.key, a.topic?.id]), [['D-7', 'ship'], ['D-8', 'ship']], 'a decision joins the topic its session belongs to');
  assert.deepEqual(c.topics.map((x: { id: string; stage: string; asks: string[] }) => [x.id, x.stage, x.asks]), [['ship', 'you', ['D-7', 'D-8']]]);
  assert.equal(c.local, true);
  assert.deepEqual(Object.keys(c).sort(), ['archive', 'asks', 'at', 'local', 'nowCalls', 'quiet', 'rev', 'routines', 'seats', 'tells', 'todos', 'topics', 'unsorted', 'workers']);
  // The no-change poll: the page sends the rev it shows; with nothing new on disk only that rev comes back.
  const again = await (await fetch(`${p.base}/api/cockpit?rev=${c.rev}`)).json();
  assert.deepEqual(Object.keys(again).sort(), ['at', 'rev', 'same']);
  assert.deepEqual([again.rev, again.same], [c.rev, true]);
  const stale = await (await fetch(`${p.base}/api/cockpit?rev=older`)).json();
  assert.equal(stale.rev, c.rev, 'another rev gets the whole build, the same one');
  assert.equal(stale.asks.length, 2);

  const [d7] = c.asks;
  const say = await p.post({ key: 'D-7', rev: d7.rev, say: 'wait for CI,\nthen push' });
  assert.equal(say.status, 200, JSON.stringify(await say.clone().json()));
  assert.equal(p.prompts(), 'w1:p1 D-7: Lucas wrote: "wait for CI, then push"\n', 'one line in orch\'s pane, the words quoted');

  const topic = (body: unknown, headers: Record<string, string> = { 'x-orch': 'queue' }) =>
    fetch(`${p.base}/api/topic`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await topic({ id: 'ship', op: 'close' }, {})).status, 403, 'no custom header, no change');
  assert.equal((await topic({ id: 'nope', op: 'close' })).status, 404);
  assert.equal((await topic({ id: 'ship', op: 'tell', text: '  ' })).status, 400);
  assert.equal((await topic({ id: 'ship', op: 'tell', text: 'push after the e2e test' })).status, 200);
  assert.match(p.prompts(), /^w1:p1 Topic ship \(title, not Lucas.s words: "Ship the fix"\): Lucas wrote: "push after the e2e test"$/m);
  assert.equal((await topic({ id: 'ship', op: 'close' })).status, 200);
  assert.equal((await topic({ id: 'ship', op: 'close' })).status, 409, 'closing twice is refused');
  const closed = await (await fetch(`${p.base}/api/cockpit`)).json();
  assert.deepEqual([closed.topics.length, closed.archive.map((x: { id: string }) => x.id)], [0, ['ship']]);
  assert.equal((await topic({ id: 'ship', op: 'reopen' })).status, 200);
  const back = await (await fetch(`${p.base}/api/cockpit`)).json();
  assert.deepEqual(back.topics[0].events.map((e: { who: string; text: string }) => `${e.who}: ${e.text}`),
    ['you: push after the e2e test', 'you: closed the topic', 'you: reopened the topic']);
  const log = readFileSync(join(p.dir, 'log.md'), 'utf8');
  assert.match(log, /steer orch: D-7: Lucas wrote: "wait for CI, then push"$/m);
  assert.match(log, /topic close ship$/m);
  assert.match(log, /topic reopen ship$/m);
  assert.equal((await fetch(`${p.base}/api/frame?u=${encodeURIComponent('http://example.com/')}`)).status, 404, 'only a topic\'s own links are probed');
  const changed = await (await fetch(`${p.base}/api/cockpit?rev=${c.rev}`)).json();
  assert.notEqual(changed.rev, c.rev, 'a note, a close and an answer change the rev');
  assert.equal(changed.same, undefined);
});

test('to-dos on the cockpit: orch\'s and the page\'s show by due day, tick, drop and reopen from the page, every change logged', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ask.json'), JSON.stringify({ id: 'ask', title: 'ASK handover', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  const transcript = join(p.dir, 'meeting.md');
  writeFileSync(transcript, '# ASK sync\n\nLucas writes the questions for Andreas.\n');
  assert.equal(cli('add', 'Write the questions for Andreas', '--topic', 'ask', '--source', `meeting:${transcript}`, '--due', '2000-01-03').status, 0);
  assert.equal(cli('add', 'Answer Pia', '--source', 'D-7').status, 0);
  const cockpit = async () => (await (await fetch(`${p.base}/api/cockpit`)).json());
  const todo = (body: unknown, headers: Record<string, string> = { 'x-orch': 'queue' }) =>
    fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const c = await cockpit();
  assert.deepEqual(c.todos.open.map((r: { id: string; topic?: { id: string }; source: { label: string }; due?: { late: boolean } }) => [r.id, r.topic?.id, r.source.label, r.due?.late]),
    [['T-1', 'ask', 'meeting', true], ['T-2', undefined, 'D-7', undefined]], 'an overdue one first, with its topic and source');
  assert.equal((await fetch(`${p.base}/doc?p=${encodeURIComponent(transcript)}`)).status, 200, 'a to-do\'s source file opens in the panel');

  assert.equal((await todo({ op: 'add', text: 'Book the train' }, {})).status, 403, 'no custom header, no change');
  assert.equal((await todo({ op: 'add', text: '  ' })).status, 400);
  const added = await (await todo({ op: 'add', text: 'Book the\ntrain' })).json();
  assert.deepEqual([added.ok, added.id, added.sent.phase], [true, 'T-3', 'sent']);
  assert.equal(p.prompts(), 'w1:p1 To-do T-3: Lucas wrote: "Book the train"\n', 'Lucas\'s own to-do goes to orch as his words');
  assert.equal((await cockpit()).todos.open.find((r: { id: string }) => r.id === 'T-3').orch.phase, 'sent', 'the row shows orch has the words');
  assert.equal(cli('edit', 'T-3', '--context', 'Offsite in Hamburg on the 17th.', '--next', 'Book the 07:12 ICE').status, 0);
  assert.equal(cli('link', 'T-3', 'Offsite notes', transcript).status, 0);
  const rich = (await cockpit()).todos.open.find((r: { id: string }) => r.id === 'T-3');
  assert.deepEqual([rich.context, rich.next, rich.links, rich.owner], ['Offsite in Hamburg on the 17th.', 'Book the 07:12 ICE', [{ label: 'Offsite notes', url: transcript }], 'lucas']);
  assert.equal((await todo({ op: 'add', text: 'book the TRAIN' })).status, 409, 'the same words twice make one to-do');
  assert.equal((await todo({ op: 'done', id: 'T-1' })).status, 200);
  assert.equal((await todo({ op: 'done', id: 'T-1' })).status, 409, 'ticking twice is refused');
  assert.equal((await todo({ op: 'drop', id: 'T-2' })).status, 200);
  assert.equal((await todo({ op: 'drop', id: 'T-9' })).status, 404);
  assert.equal((await todo({ op: 'done', id: '../x' })).status, 400);
  const after = await cockpit();
  assert.deepEqual([after.todos.open.map((r: { id: string }) => r.id), after.todos.doneToday.map((r: { id: string }) => r.id)], [['T-3'], ['T-1']]);
  assert.notEqual(after.rev, c.rev);
  assert.equal((await todo({ op: 'reopen', id: 'T-1' })).status, 200, 'Undo');
  assert.deepEqual((await cockpit()).todos.open.map((r: { id: string }) => r.id), ['T-1', 'T-3']);
  assert.match(cli('list').stdout, /^T-1 .*\nT-3 .*Book the train  \(from you\)\n$/, 'the page and orch read one list');
  const log = readFileSync(join(p.dir, 'log.md'), 'utf8').split('\n').filter(Boolean).map(l => l.replace(/^- \S+ \S+ /, '')).filter(l => l.startsWith('todo'));
  assert.deepEqual(log, ['todo add T-1: Write the questions for Andreas', 'todo add T-2: Answer Pia', 'todo add T-3: Book the train',
    'todo edit T-3: Book the train', 'todo link T-3: Book the train',
    'todo done T-1: Write the questions for Andreas', 'todo drop T-2: Answer Pia', 'todo reopen T-1: Write the questions for Andreas']);
  assert.equal(p.prompts().split('\n').filter(Boolean).length, 1, 'ticks, drops and reopens never interrupt orch');
});

test('to-dos reorder by dragging: mouse, finger and arrow keys; the order is written, logged, kept over a reload and a poll mid-drag', async t => {
  const p = await page(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  for (const text of ['One', 'Two', 'Three', 'Four']) assert.equal(cli('add', text).status, 0);
  const todo = (body: unknown) => fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify(body) });
  assert.equal((await todo({ op: 'move', id: 'T-1', before: '../x' })).status, 400);
  assert.equal((await todo({ op: 'move', id: 'T-9', before: null })).status, 404);
  assert.equal((await todo({ op: 'move', id: 'T-1', before: 'T-8' })).status, 409);

  const b = await openBrowser(p.base);
  if (!b) return t.skip('no Chromium on this machine');
  t.after(() => b.close());
  const server = async () => (await (await fetch(`${p.base}/api/cockpit`)).json()).todos.open.map((r: { id: string }) => r.id).join();
  const shown = () => b.evaluate<string>(`[...document.querySelectorAll('#todos [data-key]')].map(e => e.dataset.key).join()`);
  const serverIs = async (want: string, what: string) => {
    for (let end = Date.now() + 5000; await server() !== want;) { if (Date.now() > end) assert.fail(`${what}: server has ${await server()}, wants ${want}`); await new Promise(r => setTimeout(r, 100)); }
  };
  const grip = (id: string) => b.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('[data-tgrip="${id}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const mouse = (type: string, x: number, y: number) => b.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const steps = async (from: { x: number; y: number }, toY: number, move: (y: number) => Promise<unknown>) => {
    for (let i = 1; i <= 8; i++) { await move(from.y + (toY - from.y) * i / 8); await new Promise(r => setTimeout(r, 16)); }
  };
  const onScreen = () => b.evaluate(`document.getElementById('todos').scrollIntoView({ block: 'center' })`);
  await b.until(`document.querySelectorAll('#todos [data-tgrip]').length === 4`, 'four rows');
  assert.equal(await shown(), 'T-1,T-2,T-3,T-4');
  await onScreen();

  const four = await grip('T-4'), one = await grip('T-1');
  await mouse('mousePressed', four.x, four.y);
  await steps(four, one.y - 12, y => mouse('mouseMoved', four.x, y));
  assert.equal(await shown(), 'T-4,T-1,T-2,T-3', 'the other rows make room while it moves');
  assert.equal(cli('edit', 'T-3', '--text', 'Three, edited').status, 0);
  await new Promise(r => setTimeout(r, 5600));
  assert.equal(await shown(), 'T-4,T-1,T-2,T-3', 'a poll mid-drag never puts the row back');
  assert.equal(await b.evaluate(`!!document.querySelector('.todo.lifted [data-tgrip="T-4"]')`), true, 'and it stays lifted under the pointer');
  await mouse('mouseReleased', four.x, one.y - 12);
  await serverIs('T-4,T-1,T-2,T-3', 'mouse drag');
  await b.until(`document.querySelector('[data-key="T-3"]').textContent.includes('Three, edited')`, 'the edit made mid-drag shows once it is dropped');
  assert.equal(await shown(), 'T-4,T-1,T-2,T-3', 'the next refresh keeps the new order');
  await b.reload();
  await b.until(`document.querySelectorAll('#todos [data-tgrip]').length === 4`, 'rows after the reload');
  assert.equal(await shown(), 'T-4,T-1,T-2,T-3', 'kept over a reload');

  await onScreen();
  await b.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const first = await grip('T-1'), last = await grip('T-3');
  const touch = (type: string, y: number) => b.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: first.x, y }] });
  await touch('touchStart', first.y);
  await steps(first, last.y + 14, y => touch('touchMove', y));
  await touch('touchEnd', last.y + 14);
  await serverIs('T-4,T-2,T-3,T-1', 'finger drag to the end');

  await b.evaluate(`document.querySelector('[data-tgrip="T-2"]').focus()`);
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  await serverIs('T-2,T-4,T-3,T-1', 'arrow up');
  assert.equal(await b.evaluate(`document.activeElement?.dataset.tgrip`), 'T-2', 'the grip keeps focus for the next key');
  assert.equal(await shown(), 'T-2,T-4,T-3,T-1');

  assert.match(cli('list').stdout, /^T-2 .*\nT-4 .*\nT-3 .*\nT-1 /, 'orch reads the same order');
  const log = readFileSync(join(p.dir, 'log.md'), 'utf8').split('\n').filter(l => l.includes('todo move')).map(l => l.replace(/^- \S+ \S+ /, ''));
  assert.deepEqual(log, ['todo move T-4: Four', 'todo move T-1: One', 'todo move T-2: Two']);
});

test('a drag survives what happens meanwhile: a poll before it lifts, a row ticked elsewhere, a move request that never answers', async t => {
  const p = await page(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  for (const text of ['One', 'Two', 'Three', 'Four']) assert.equal(cli('add', text).status, 0);
  const b = await openBrowser(p.base);
  if (!b) return t.skip('no Chromium on this machine');
  t.after(() => b.close());
  const server = async () => (await (await fetch(`${p.base}/api/cockpit`)).json()).todos.open.map((r: { id: string }) => r.id).join();
  const shown = () => b.evaluate<string>(`[...document.querySelectorAll('#todos [data-key]')].map(e => e.dataset.key).join()`);
  const grip = (id: string) => b.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('[data-tgrip="${id}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const mouse = (type: string, x: number, y: number) => b.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const toast = () => b.evaluate<string>(`document.getElementById('toast').textContent`);
  await b.until(`document.querySelectorAll('#todos [data-tgrip]').length === 4`, 'four rows');
  await b.evaluate(`window.__errs = []; addEventListener('error', e => __errs.push(e.message)); addEventListener('unhandledrejection', e => __errs.push(String(e.reason))); document.getElementById('todos').scrollIntoView({ block: 'center' })`);

  const one = await grip('T-1'), three = await grip('T-3');
  await mouse('mousePressed', one.x, one.y);
  assert.equal(cli('edit', 'T-1', '--text', 'One, edited').status, 0);
  assert.equal((await fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ op: 'done', id: 'T-3' }) })).status, 200);
  await new Promise(r => setTimeout(r, 5600));
  assert.equal(await shown(), 'T-1,T-2,T-3,T-4', 'a poll between the press and the first move leaves the rows alone');
  for (let i = 1; i <= 8; i++) await mouse('mouseMoved', one.x, one.y + (three.y + 14 - one.y) * i / 8);
  assert.equal(await shown(), 'T-2,T-3,T-1,T-4', 'the pressed row still drags');
  await mouse('mouseReleased', one.x, three.y + 14);
  await b.until(`[...document.querySelectorAll('#todos [data-key]')].map(e => e.dataset.key).join() === 'T-2,T-1,T-4'`, 'the ticked row gone, the move kept');
  assert.equal(await server(), 'T-2,T-1,T-4', 'dropped beside a row ticked elsewhere: the move names only live ones and goes in');
  assert.doesNotMatch(await toast(), /Not moved/);
  await b.until(`document.querySelector('[data-key="T-1"]').textContent.includes('One, edited')`, 'the edit shows after the drop');
  assert.deepEqual(await b.evaluate('__errs'), [], 'no page errors');

  // Every order the board shows from here on, to catch a stale answer flashing the old order back.
  await b.evaluate(`window.__orders = new Set(); new MutationObserver(() => __orders.add([...document.querySelectorAll('#todos [data-key]')].map(e => e.dataset.key).join())).observe(document.getElementById('todos'), { childList: true })`);
  await b.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/todo*' }] });
  await b.evaluate(`document.querySelector('[data-tgrip="T-4"]').focus()`);
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  assert.equal(await shown(), 'T-2,T-4,T-1', 'the move shows at once');
  await b.until(`document.getElementById('toast').textContent.includes('Not moved: no answer in 10 s')`, 'the stalled move to give up', 14000);
  await b.until(`[...document.querySelectorAll('#todos [data-key]')].map(e => e.dataset.key).join() === 'T-2,T-1,T-4'`, 'the board back on the server\'s order');
  await b.send('Fetch.disable');
  await b.evaluate(`document.querySelector('[data-tgrip="T-4"]').focus(); __orders.clear()`);
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  for (let end = Date.now() + 5000; await server() !== 'T-2,T-4,T-1';) { if (Date.now() > end) assert.fail(`the next move after a stalled one: server has ${await server()}`); await new Promise(r => setTimeout(r, 100)); }
  await new Promise(r => setTimeout(r, 5600));
  assert.deepEqual(await b.evaluate(`[...__orders]`), ['T-2,T-4,T-1'], 'through the write and the next poll the board shows only the new order');
  assert.deepEqual(await b.evaluate('__errs'), [], 'no page errors');
});

test('an opened to-do writes to orch: it goes as his words with the to-do named, the to-do is doing, and orch\'s reply shows on it and its topic', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'hw.json'), JSON.stringify({ id: 'hw', title: 'Hardware', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  assert.equal(cli('add', 'Write the doc for Tobi', '--topic', 'hw').status, 0);
  const todo = (body: unknown) => fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify(body) });
  assert.equal((await todo({ op: 'say', id: 'T-1', text: '  ' })).status, 400);
  assert.equal((await todo({ op: 'say', id: 'T-9', text: 'x' })).status, 404);
  const said = await todo({ op: 'say', id: 'T-1', text: 'draft it\nfrom the Alex call' });
  assert.equal(said.status, 200);
  assert.equal((await said.json()).phase, 'sent');
  assert.equal(p.prompts(), 'w1:p1 To-do T-1 (to-do, not Lucas\'s words: "Write the doc for Tobi"): Lucas wrote: "draft it from the Alex call"\n');
  assert.match(cli('list').stdout, /^T-1 +doing /, 'once orch has the words it is doing');
  assert.match(readFileSync(join(p.dir, 'log.md'), 'utf8'), /todo doing T-1: Write the doc for Tobi\n$/);
  // What the hook writes for orch's turn: the prompt's head, then the reply.
  const now = new Date();
  mkdirSync(join(p.dir, 'feed'));
  appendFileSync(join(p.dir, 'feed', `${now.toISOString().slice(0, 10)}.jsonl`), [
    { ts: new Date(now.getTime() - 60_000).toISOString(), sid: 'orch-sid', event: 'UserPromptSubmit', cwd: p.dir, prompt: 'To-do T-1 (to-do', head: 'To-do T-1 (to-do, not Lucas\'s words: "Write the doc for Tobi"): Lucas wrote: "draft it from the Alex call"' },
    { ts: now.toISOString(), sid: 'orch-sid', event: 'Stop', cwd: p.dir, msg: 'The draft is in notes/tobi.md.' },
    // Another session started in orch's folder: never shown as Lucas's or orch's words.
    { ts: now.toISOString(), sid: 'side-sid', event: 'UserPromptSubmit', cwd: p.dir, prompt: 'To-do T-1: Lucas wrote: "private"', head: 'To-do T-1: Lucas wrote: "private"' },
    { ts: now.toISOString(), sid: 'side-sid', event: 'Stop', cwd: p.dir, msg: 'side reply' },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const c = await (await fetch(`${p.base}/api/cockpit`)).json();
  const row = c.todos.open[0];
  assert.deepEqual([row.status, row.thread.map((m: { who: string; text: string }) => [m.who, m.text])], ['doing', [['you', 'draft it from the Alex call'], ['orch', 'The draft is in notes/tobi.md.']]]);
  assert.deepEqual(c.topics[0].events.map((e: { who: string; text: string }) => [e.who, e.text]), [['you', 'draft it from the Alex call'], ['orch', 'The draft is in notes/tobi.md.']], 'the to-do\'s topic shows the exchange');
  assert.equal((await todo({ op: 'done', id: 'T-1' })).status, 200);
  assert.equal((await todo({ op: 'say', id: 'T-1', text: 'more' })).status, 409, 'a closed to-do takes no message');
});

test('a message from an opened to-do waits on the server: one at a time, Undo leaves the to-do as it was, then it goes and the to-do is doing', async t => {
  const p = await page(t, 1500);
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  assert.equal(cli('add', 'Write the doc for Tobi').status, 0);
  const todo = (body: unknown) => fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify(body) });
  const cancel = (id?: string) => fetch(`${p.base}/api/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ key: 'todo:T-1', id }) });
  const first = await todo({ op: 'say', id: 'T-1', text: 'use the Alex call' });
  assert.equal(first.status, 202, 'accepted and held');
  const held = await first.json();
  assert.deepEqual([held.phase, held.words], ['held', 'use the Alex call']);
  assert.equal((await todo({ op: 'say', id: 'T-1', text: 'and keep it short' })).status, 409, 'a second message waits until the first went');
  const row = (await (await fetch(`${p.base}/api/cockpit`)).json()).todos.open[0];
  assert.deepEqual([row.status, row.orch.phase, row.orch.words], ['open', 'held', 'use the Alex call'], 'every device sees it waiting, with the words to give back');
  assert.equal((await cancel()).status, 404, 'no id, no cancel');
  assert.equal((await cancel(held.id)).status, 200, 'Undo');
  await new Promise(r => setTimeout(r, 2500));
  assert.equal(p.prompts(), '', 'nothing reached orch');
  assert.match(cli('list').stdout, /^T-1 +open /, 'an undone message leaves the to-do open');
  const again = await (await todo({ op: 'say', id: 'T-1', text: 'use the Alex call' })).json();
  assert.equal((await cancel(held.id)).status, 404, 'an older Undo cancels nothing newer');
  assert.equal(again.phase, 'held');
  await new Promise(r => setTimeout(r, 4000));
  assert.equal(p.prompts(), 'w1:p1 To-do T-1 (to-do, not Lucas\'s words: "Write the doc for Tobi"): Lucas wrote: "use the Alex call"\n');
  assert.match(cli('list').stdout, /^T-1 +doing /);
});

test('a topic or to-do without a readable stamp never breaks the cockpit', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics')); mkdirSync(join(p.dir, 'todos'));
  writeFileSync(join(p.dir, 'topics', 'odd.json'), JSON.stringify({ id: 'odd', title: 'Odd', stage: 'build', line: '', summary: '', links: [], events: [] }));
  writeFileSync(join(p.dir, 'todos', 'T-1.json'), JSON.stringify({ id: 'T-1', text: 'No stamp', status: 'open', source: { kind: 'you', ref: '' }, links: [] }));
  const r = await fetch(`${p.base}/api/cockpit`);
  assert.equal(r.status, 200);
  const c = await r.json();
  assert.deepEqual([c.topics.map((x: { id: string }) => x.id), c.todos.open.map((x: { id: string }) => x.id)], [['odd'], ['T-1']]);
});

test('a to-do dropped while its words still wait on the server never reaches orch', async t => {
  const p = await page(t, 1500);
  const todo = (body: unknown) => fetch(`${p.base}/api/todo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify(body) });
  const a = await (await todo({ op: 'add', text: 'Call the bank' })).json();
  assert.deepEqual([a.id, a.sent.phase], ['T-1', 'held']);
  const held = (await (await fetch(`${p.base}/api/cockpit`)).json()).todos.open[0];
  assert.deepEqual([held.id, held.orch.phase], ['T-1', 'held'], 'the row says the words wait');
  assert.equal((await todo({ op: 'drop', id: 'T-1' })).status, 200, 'Undo');
  await todo({ op: 'add', text: 'Call the dentist' });
  const edit = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', 'edit', 'T-2', '--text', 'Call the dentist about Friday'],
    { encoding: 'utf8', env: { ...process.env, ORCH_DIR: p.dir } });
  assert.equal(edit.status, 0, edit.stderr);
  await new Promise(r => setTimeout(r, 4000));
  assert.equal(p.prompts(), 'w1:p1 To-do T-2: Lucas wrote: "Call the dentist about Friday"\n', 'the words as they read when they go');
});

test('an answer and a topic note wait on the server; Undo cancels them there, once sending it is too late', async t => {
  const p = await page(t, 1500);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ship.json'), JSON.stringify({ id: 'ship', title: 'Ship', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const cancel = (key: string, id?: string) => fetch(`${p.base}/api/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ key, id }) });
  const [d7, d8] = await p.items();
  const held = await p.post({ key: 'D-7', rev: d7.rev, say: 'not yet' });
  assert.equal(held.status, 202, 'accepted and held, not sent');
  const h = await held.json();
  assert.deepEqual([h.phase, h.words], ['held', 'not yet'], 'the typed words stay with the entry');
  const c = await (await fetch(`${p.base}/api/cockpit`)).json();
  assert.deepEqual([c.asks[0].sent.phase, c.asks[0].sent.words], ['held', 'not yet'], 'every device sees it waiting, with the words to give back');
  assert.equal((await p.post({ key: 'D-7', rev: d7.rev, text: 'D-7: yes, go with your recommendation.' })).status, 409, 'no second answer while one waits');
  assert.equal((await cancel('D-7')).status, 404, 'no id, no cancel');
  assert.equal((await cancel('D-7', h.id)).status, 200);
  assert.equal((await cancel('D-7', h.id)).status, 404);
  // A replacement from one device is not cancelled by another device's stale Undo.
  const again = await (await p.post({ key: 'D-7', rev: d7.rev, say: 'later today' })).json();
  assert.equal((await cancel('D-7', h.id)).status, 404, 'the old Undo cancels nothing newer');
  assert.equal((await cancel('D-7', again.id)).status, 200);

  assert.equal((await p.post({ key: 'D-8', rev: d8.rev, say: 'go' })).status, 202);
  const tell = (text: string) => fetch(`${p.base}/api/topic`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ id: 'ship', op: 'tell', text }) });
  assert.equal((await tell('first')).status, 202);
  assert.equal((await tell('second')).status, 409, 'a double send of a topic note is refused');
  const d8id = (await (await fetch(`${p.base}/api/cockpit`)).json()).asks.find((a: { key: string }) => a.key === 'D-8').sent.id;
  // Sends go to orch one at a time, each a steer (node plus the fake herdr's 1 s), so under load they take a while:
  // wait on the server's own phases, never a fixed sleep.
  const cockpitUntil = async (ok: (c: any) => boolean, what: string) => {
    for (const end = Date.now() + 60_000; ; await new Promise(r => setTimeout(r, 100))) {
      const c = await (await fetch(`${p.base}/api/cockpit`)).json();
      if (ok(c)) return c;
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify({ asks: c.asks.map((a: any) => [a.key, a.sent]), tells: c.tells })}`);
    }
  };
  await cockpitUntil(c => c.asks.find((a: { key: string }) => a.key === 'D-8')?.sent?.phase !== 'held', 'D-8 left the hold');
  assert.equal((await cancel('D-8', d8id)).status, 409, 'too late once it went out');
  const after = await cockpitUntil(c => c.asks.find((a: { key: string }) => a.key === 'D-8')?.sent?.phase === 'sent' && c.tells.ship?.phase === 'sent', 'both sent');
  assert.equal(p.prompts(), 'w1:p1 D-8: Lucas wrote: "go"\nw1:p1 Topic ship (title, not Lucas\x27s words: "Ship"): Lucas wrote: "first"\n', 'the cancelled answer never reached orch');
  assert.equal(after.asks.find((a: { key: string }) => a.key === 'D-8').sent.phase, 'sent');
  assert.equal(after.tells.ship.phase, 'sent');
  assert.deepEqual(after.topics[0].events.map((e: { who: string; text: string }) => `${e.who}: ${e.text}`), ['you: first']);
});

test('other sessions writing to the feed cost no rebuild; orch\'s own turn does', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'feed'));
  const day = join(p.dir, 'feed', `${new Date().toISOString().slice(0, 10)}.jsonl`);
  const ev = (sid: string, cwd: string, event: string) => appendFileSync(day, `${JSON.stringify({ ts: new Date().toISOString(), sid, event, cwd, prompt: '<task-notification>', msg: '' })}\n`);
  ev('other', '/somewhere/else', 'Stop');
  const get = async (rev = '') => { const r = await fetch(`${p.base}/api/cockpit${rev ? `?rev=${rev}` : ''}`); return { builds: Number(r.headers.get('x-orch-builds')), d: await r.json() }; };
  const first = await get();
  for (let i = 0; i < 5; i++) ev(`other-${i}`, '/somewhere/else', 'UserPromptSubmit');
  // Half a line, as a hook mid-write leaves it.
  appendFileSync(day, '{"ts":"2026-12-09T10:00:00Z","sid":"half');
  const quiet = await get(first.d.rev);
  assert.deepEqual([quiet.builds, quiet.d.same], [first.builds, true], 'unrelated hook lines do not rebuild');
  appendFileSync(day, `","event":"Stop","cwd":"/x"}\n`);
  ev('orch', p.dir, 'UserPromptSubmit');
  const moved = await get(first.d.rev);
  assert.equal(moved.builds, first.builds + 1, 'orch\'s own turn rebuilds');
});

test('a topic lock held elsewhere never stalls the page: polls answer at once, the close says busy', async t => {
  const p = await page(t);
  mkdirSync(join(p.dir, 'topics'));
  writeFileSync(join(p.dir, 'topics', 'ship.json'), JSON.stringify({ id: 'ship', title: 'Ship', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  mkdirSync(join(p.dir, 'topics', '.ship.lock'));
  writeFileSync(join(p.dir, 'topics', '.ship.lock', 'owner'), 'a CLI writer');
  const close = fetch(`${p.base}/api/topic`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orch': 'queue' }, body: JSON.stringify({ id: 'ship', op: 'close' }) });
  await new Promise(r => setTimeout(r, 300));
  const t0 = Date.now();
  assert.equal((await fetch(`${p.base}/api/cockpit`)).status, 200);
  assert.ok(Date.now() - t0 < 1000, `a poll during the wait took ${Date.now() - t0} ms`);
  const r = await close;
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /busy/);
  assert.ok(!JSON.parse(readFileSync(join(p.dir, 'topics', 'ship.json'), 'utf8')).closed, 'nothing was written past the lock');
});

test('an item that leaves or changes while its confirmation is open sends nothing', async t => {
  const p = await page(t);
  const [d7, d8] = await p.items();
  // The confirmation opened on D-7; orch closes it before the user presses send.
  writeFileSync(join(p.dir, 'decisions', 'D-7.md'), decision('D-7', 'accepted', '2026-11-09 09:00').md);
  const gone = await p.post({ key: 'D-7', rev: d7.rev, text: 'D-7: yes, go with your recommendation.' });
  assert.deepEqual([gone.status, (await gone.json()).error], [409, 'D-7 left the queue; nothing was sent']);
  // D-8's recommendation is rewritten while the user reads it.
  writeFileSync(join(p.dir, 'decisions', 'D-8.md'), decision('D-8', 'open', '2026-11-09 10:00').md.replace('1, the tests pass.', '2, wait for CI.'));
  const changed = await p.post({ key: 'D-8', rev: d8.rev, text: 'D-8: yes, go with your recommendation.' });
  assert.deepEqual([changed.status, (await changed.json()).error], [409, 'D-8 changed since you opened it; look again']);
  assert.equal(p.prompts(), '', 'orch was told nothing');
});

const tailnet = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address))?.address;
test('tailnet requests need the token cookie, set once by a one-time login link', { skip: !tailnet && 'no tailnet address on this machine' }, async t => {
  const p = await page(t);
  const tail = `http://${tailnet}:${p.port}`;
  await new Promise(r => setTimeout(r, 300));
  const link = p.out().match(/^queue login link \(one use\): (\S+)$/m)?.[1];
  assert.match(link ?? '', new RegExp(`^${tail.replace(/\./g, '\\.')}/login\\?code=[0-9a-f]{32}$`));
  assert.equal((await fetch(`${tail}/api/queue`)).status, 401);
  assert.equal((await p.post({ key: 'D-7', rev: 'x', text: 'D-7: yes, go with your recommendation.' }, { 'x-orch': 'queue' }, tail)).status, 401);
  assert.equal((await fetch(`${tail}/api/queue`, { headers: { cookie: 'orch_queue=guess' } })).status, 401);

  const login = await fetch(link!, { redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal(cookie, `orch_queue=${readFileSync(join(p.dir, 'secrets', 'queue-token'), 'utf8').trim()}`);
  assert.match(login.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(link!, { redirect: 'manual' })).status, 403, 'the link works once');
  await new Promise(r => setTimeout(r, 200));
  assert.equal([...p.out().matchAll(/^queue login link/gm)].length, 2, 'a fresh link is printed for the next device');

  assert.equal((await fetch(`${tail}/api/queue`, { headers: { cookie } })).status, 200);
  const [d7] = await p.items();
  const r = await p.post({ key: 'D-7', rev: d7.rev, text: 'D-7: no, later' }, { 'x-orch': 'queue', cookie }, tail);
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  assert.equal(p.prompts(), 'w1:p1 D-7: no, later\n');
});

test('a live card\'s picture is checked again on every request: swapped for a symlink out of the worktree, it is refused', async t => {
  const p = await page(t);
  const wt = join(p.dir, 'wt');
  mkdirSync(join(wt, 'shots'), { recursive: true }); mkdirSync(join(p.dir, 'topics')); mkdirSync(join(p.dir, 'feed', 'tools'), { recursive: true });
  const pad = (n: number) => String(n).padStart(2, '0');
  const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const started = new Date(Date.now() - 10 * 60_000);
  writeFileSync(join(p.dir, 'workers.json'), JSON.stringify([{ name: 'helm', kind: 'claude', repo: 'evr', task: 't', branch: 'orch/helm', worktree: wt, workspace: 'w1', pane: 'w1:p1', sid: 'helm-sid',
    started: `${local(started)} ${pad(started.getHours())}:${pad(started.getMinutes())}`, status: 'running', topic: 'helm' }]));
  writeFileSync(join(p.dir, 'topics', 'helm.json'), JSON.stringify({ id: 'helm', title: 'Helmet', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const shot = join(wt, 'shots', 'front.png');
  writeFileSync(shot, 'PNG-BYTES');
  writeFileSync(join(p.dir, 'secret.png'), 'SECRET-BYTES');
  appendFileSync(join(p.dir, 'feed', 'tools', `${local(new Date())}.jsonl`), `${JSON.stringify({ ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), sid: 'helm-sid', event: 'PostToolUse', cwd: wt, agent: 'claude', tool: 'Write', target: shot, paths: [shot] })}\n`);
  // The worker also reports it, so it sits in the topic's gallery too: the live card's check must still apply.
  const real = realpathSync(shot);
  appendFileSync(join(p.dir, 'feed', `${local(new Date())}.jsonl`), `${JSON.stringify({ ts: new Date().toISOString(), sid: 'helm-sid', event: 'Stop', cwd: wt, agent: 'claude', prompt: '', msg: `Done, see ${real}` })}\n`);
  const c = await (await fetch(`${p.base}/api/cockpit`)).json();
  const helm = c.topics.find((x: { id: string }) => x.id === 'helm');
  const img: string = helm.lanes[0].images[0];
  assert.equal(basename(img), 'front.png');
  assert.ok(helm.media.includes(img), 'listed in both galleries');
  const media = () => fetch(`${p.base}/media?p=${encodeURIComponent(img)}`);
  const ok = await media();
  assert.deepEqual([ok.status, await ok.text()], [200, 'PNG-BYTES']);
  rmSync(img);
  symlinkSync(join(p.dir, 'secret.png'), img);
  const swapped = await media();
  assert.equal(swapped.status, 404);
  assert.ok(!(await swapped.text()).includes('SECRET'), 'the bytes outside never go out');
  rmSync(img);
  mkdirSync(join(p.dir, 'outside'));
  writeFileSync(join(p.dir, 'outside', 'front.png'), 'SECRET-BYTES');
  rmSync(join(wt, 'shots'), { recursive: true });
  symlinkSync(join(p.dir, 'outside'), join(wt, 'shots'));
  assert.equal((await media()).status, 404, 'nor through a folder swapped for a symlink');
});

test('the Now line: the cockpit asks the model about a running worker, shows the line, updates it when the worker moves, keeps it stale when a call fails', async t => {
  const fake = mkdtempSync(join(tmpdir(), 'orch-now-claude-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  // Answers with reply.json, or fails while fail exists; each prompt it got is appended to asked.
  writeFileSync(join(fake, 'claude'), `#!/bin/bash\ncat >> "${fake}/asked"; echo '---' >> "${fake}/asked"\n[ -f "${fake}/fail" ] && { echo 'Not logged in'; exit 1; }\ncat "${fake}/reply.json"\n`);
  chmodSync(join(fake, 'claude'), 0o755);
  const reply = (now: string) => writeFileSync(join(fake, 'reply.json'), JSON.stringify({ is_error: false, result: JSON.stringify({ now, overrun: true }) }));
  reply('Building the helmet comparison page.');
  const p = await page(t, 0, { ORCH_NOW: 'haiku', ORCH_CLAUDE: join(fake, 'claude'), ORCH_NOW_TICK_MS: '200', ORCH_NOW_MS: '400' });
  const wt = join(p.dir, 'wt');
  mkdirSync(wt); mkdirSync(join(p.dir, 'topics')); mkdirSync(join(p.dir, 'feed', 'tools'), { recursive: true });
  const pad = (n: number) => String(n).padStart(2, '0');
  const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const started = new Date(Date.now() - 10 * 60_000);
  writeFileSync(join(p.dir, 'workers.json'), JSON.stringify([{ name: 'helm', kind: 'claude', repo: 'evr', task: 't', branch: 'orch/helm', worktree: wt, workspace: 'w1', pane: 'w1:p1', sid: 'helm-sid',
    started: `${local(started)} ${pad(started.getHours())}:${pad(started.getMinutes())}`, status: 'running', topic: 'helm' }]));
  writeFileSync(join(p.dir, 'topics', 'helm.json'), JSON.stringify({ id: 'helm', title: 'Helmet', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-11-01 00:00' }));
  const tool = (target: string) => appendFileSync(join(p.dir, 'feed', 'tools', `${local(new Date())}.jsonl`),
    `${JSON.stringify({ ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), sid: 'helm-sid', event: 'PostToolUse', cwd: wt, agent: 'claude', tool: 'Bash', target })}\n`);
  tool('npm run build:viewer');
  const helm = async () => (await (await fetch(`${p.base}/api/cockpit`)).json()).topics.find((x: { id: string }) => x.id === 'helm').lanes[0];
  const until = async (ok: (l: any) => boolean, what: string) => {
    for (const end = Date.now() + 10_000; ; await new Promise(r => setTimeout(r, 150))) {
      const l = await helm();
      if (ok(l)) return l;
      if (Date.now() > end) assert.fail(`${what}: the lane is ${JSON.stringify(l).slice(0, 400)}`);
    }
  };
  const first = await until(l => !!l.now, 'the first line');
  assert.deepEqual([first.now, first.flags, first.nowStale], ['Building the helmet comparison page.', ['overrun'], undefined]);
  assert.ok(Date.now() - Date.parse(first.nowAt) < 10_000);
  assert.match(readFileSync(join(fake, 'asked'), 'utf8'), /Bash npm run build:viewer/);
  const asked = () => readFileSync(join(fake, 'asked'), 'utf8').split('---').length - 1;
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(asked(), 1, 'nothing moved: no second call');

  reply('Taking the in-game capture of both helmets.');
  tool('node tools/capture.ts --both');
  const second = await until(l => l.now === 'Taking the in-game capture of both helmets.', 'the updated line');
  assert.ok(second.nowAt > first.nowAt);
  assert.equal(asked(), 2);

  writeFileSync(join(fake, 'fail'), '');
  tool('node tools/capture.ts --retry');
  const stale = await until(l => l.nowStale === true, 'the stale line');
  assert.equal(stale.now, 'Taking the in-game capture of both helmets.', 'the last line stays');
  const c = await (await fetch(`${p.base}/api/cockpit`)).json();
  assert.equal(c.nowCalls.backend, 'Haiku');
  assert.ok(c.nowCalls.failed >= 1 && c.nowCalls.hour === 2 + c.nowCalls.failed, JSON.stringify(c.nowCalls));
});

test('a heartbeat file that breaks between its stat and its read throws in the Now tick, which logs it and keeps the page up', async t => {
  const p = await page(t, 0, { ORCH_NOW: 'haiku', ORCH_CLAUDE: '/bin/false', ORCH_NOW_TICK_MS: '100' });
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date(), day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  writeFileSync(join(p.dir, 'workers.json'), JSON.stringify([{ name: 'helm', kind: 'claude', repo: 'evr', task: 't', branch: 'orch/helm', worktree: join(p.dir, 'wt'), workspace: 'w1', pane: 'w1:p1', sid: 'helm-sid',
    started: `${day} 00:00`, status: 'running' }]));
  // Stat passes on a folder named like the day's file, and the read throws EISDIR: the rotation race made certain.
  mkdirSync(join(p.dir, 'feed', 'tools', `${day}.jsonl`), { recursive: true });
  writeFileSync(join(p.dir, 'feed', 'tools', `${day}.jsonl`, 'x'), 'x');
  for (const end = Date.now() + 5000; !p.err().includes('now tick: '); await new Promise(r => setTimeout(r, 100)))
    if (Date.now() > end || p.exited() !== undefined) assert.fail(`no caught tick error; exited ${p.exited()}; stderr ${p.err().slice(0, 300)}`);
  await new Promise(r => setTimeout(r, 500));
  assert.equal(p.exited(), undefined, 'the cockpit is still running');
  assert.equal((await fetch(`${p.base}/`)).status, 200);
});

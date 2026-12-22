import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandHash, look, REPROMPT, underReview, type Watches } from '../src/review-hang.ts';
import { withReviewDeadline } from '../src/dispatch.ts';

// As herdr showed items3d-warborn's pane on 22.12.
const pane = (timer: string, header = 'Reviewing approval request', command = '/bin/bash -lc "cd docs && python3 - <<\'PY\'…') => [
  '• Running cd docs/alpha/img/_run/items3d/warborn-bench && python3 - <<\'PY\' …',
  '    + Show details',
  `• ${header} (${timer} • esc to interrupt)`,
  `  └ ${command}`,
  '  └ Tip: Moving from Claude Code? Use /import to bring over your setup.',
  '› Ask Codex to do anything',
  '  GPT-6.3-Astra default · ~/.herdr/worktrees/evrloot-next/orch-items3d-warborn',
].join('\n');

test('underReview reads the command under the live status line', () => {
  assert.equal(underReview(pane('26m 07s')), '/bin/bash -lc "cd docs && python3 - <<\'PY\'…');
  assert.equal(underReview(pane('1h 02m 07s', 'Reviewing 3 approval requests')), underReview(pane('5s')));
});

test('a quoted or scrolled-up review header is not a review', () => {
  const header = 'Reviewing approval request (8m 01s • esc to interrupt)';
  assert.equal(underReview('• Working (26m 07s • esc to interrupt)\n› Ask Codex to do anything'), null);
  assert.equal(underReview(`• The pane showed:\n  • ${header}\n  └ /bin/bash -lc x\n› Ask Codex`), null, 'indented quote');
  assert.equal(underReview(`• ${header}\n  └ /bin/bash -lc x\n• Working (9m • esc to interrupt)\n› Ask Codex`), null, 'stale, the turn moved on');
  assert.equal(underReview(`• ${header}\n  └ /bin/bash -lc x\n› rerun it\n• Ran ls\n› Ask Codex`), null, 'above an earlier prompt');
  assert.equal(underReview(`› Ask Codex\n• ${header}\n  └ /bin/bash -lc x`), null, 'no input box under it');
});

const MIN = 60_000;
// Looks every 30 s from `from` to `to` minutes; returns the actions with their minute.
function watch(w: Watches, from: number, to: number, command: string | null = 'cmd', over = false) {
  const acts: string[] = [];
  for (let t = from; t <= to; t += 0.5) { const a = look(w, 'p1', command, over, t * MIN); if (a) acts.push(`${a} ${t}`); }
  return acts;
}

test('a review seen for 8 minutes is cancelled twice, then reported once', () => {
  const w: Watches = {};
  assert.deepEqual(watch(w, 0, 7.5), []);
  assert.deepEqual(watch(w, 8, 8), ['cancel 8']);
  assert.deepEqual(watch(w, 8.5, 8.5, null), []);
  assert.deepEqual(watch(w, 9, 17), ['cancel 17'], 'the rerun has its own 8 minutes');
  assert.deepEqual(watch(w, 17.5, 17.5, null), []);
  assert.deepEqual(watch(w, 18, 40), ['stalled 26']);
});

// Two cancels used and STALLED said for 'cmd'; the next hang of a fresh request is cancelled again.
function spent() {
  const w: Watches = {};
  watch(w, 0, 8); watch(w, 8.5, 16.5); watch(w, 17, 25);
  assert.deepEqual([w.p1.retries, w.p1.said], [2, true]);
  return w;
}

test('a review that clears by itself resets the retry count and said', () => {
  const w = spent();
  watch(w, 25.5, 25.5, null);
  assert.deepEqual(watch(w, 26, 34), ['cancel 34']);
  assert.deepEqual([w.p1.retries, w.p1.said], [1, false]);
});

test('another command under review resets the retry count and said', () => {
  const w = spent();
  watch(w, 25.5, 25.5, 'df -h');
  assert.deepEqual(watch(w, 26, 34), ['cancel 34']);
  assert.deepEqual([w.p1.retries, w.p1.said], [1, false]);
});

test('a turn that ends after a cancel resets too', () => {
  const w: Watches = {};
  watch(w, 0, 8);
  watch(w, 8.5, 8.5, null, true);
  assert.deepEqual(w, {});
});

test('a gap in the looks starts the age again', () => {
  const w: Watches = {};
  watch(w, 0, 5);
  assert.deepEqual(watch(w, 10, 17.5), [], 'the watcher was away 5 min');
  assert.deepEqual(watch(w, 18, 18), ['cancel 18']);
});

test('only Codex gets the longer review deadline', () => {
  const c = ['-c', 'auto_review.timeout_ms=420000'];
  assert.deepEqual(withReviewDeadline('codex', []), ['--', ...c]);
  assert.deepEqual(withReviewDeadline('codex', ['--', '--approve-for-me']), ['--', '--approve-for-me', ...c]);
  assert.deepEqual(withReviewDeadline('claude', ['--', '--model', 'sonnet']), ['--', '--model', 'sonnet']);
});

// The real watcher and the real orch steer, against a herdr that keeps one Codex pane in files.
const SECRET = 'hunter2secret';
const COMMAND = `API_TOKEN=${SECRET} scripts/heavy-run bench`;
const spawned: ChildProcess[] = [];
after(() => { for (const p of spawned) p.kill(); });

function fixture(mode = '') {
  const root = mkdtempSync(join(tmpdir(), 'orch-review-'));
  for (const d of ['feed', 'leads', 'ideas']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'ideas', 'off'), '');
  writeFileSync(join(root, 'ideas', 'config.json'), '{"adapter":"mock"}');
  writeFileSync(join(root, 'workers.json'), JSON.stringify([{ name: 'cx', kind: 'codex', pane: 'cx:p1', repo: 'orch', status: 'running', worktree: join(root, 'cx') }]));
  const now = Date.now();
  writeFileSync(join(root, 'review-hang.json'), JSON.stringify({ watches: { 'cx:p1': { command: commandHash(COMMAND), since: now - 9 * MIN, seen: now, open: true, cancelled: false, retries: 0, said: false } } }));
  const stub = mkdtempSync(join(tmpdir(), 'herdr-review-'));
  writeFileSync(join(stub, 'status'), 'blocked');
  writeFileSync(join(stub, 'screen'), pane('26m 07s', 'Reviewing approval request', COMMAND));
  writeFileSync(join(stub, 'mode'), mode);
  writeFileSync(join(stub, 'herdr'), `#!${process.execPath}
const fs = require('fs'), dir = __dirname + '/', a = process.argv.slice(2), cmd = a[0] + ' ' + a[1];
const get = f => fs.readFileSync(dir + f, 'utf8'), put = (f, t) => fs.writeFileSync(dir + f, t);
const agent = () => ({ name: 'cx', pane_id: 'cx:p1', agent_status: get('status'), state_change_seq: 1 });
const reply = r => console.log(JSON.stringify({ result: r }));
fs.appendFileSync(dir + 'calls', JSON.stringify(a) + '\\n');
if (cmd === 'agent get') reply({ agent: agent() });
else if (cmd === 'agent list') reply({ agents: [agent()] });
else if (cmd === 'agent read') console.log(a.includes('--ansi') ? '› ' : get('screen'));
else if (cmd === 'agent send-keys') { put('status', 'idle'); put('screen', '■ Conversation interrupted\\n› Ask Codex to do anything'); }
else if (cmd === 'agent wait') { if (get('mode') === 'hang-wait') setTimeout(() => {}, 30000); else reply({ agent: agent() }); }
else if (cmd === 'agent prompt') { put('status', 'working'); reply({ agent: agent() }); }
else console.log('{"error":{"code":"stub"}}');
`, { mode: 0o755 });
  const calls = () => existsSync(join(stub, 'calls')) ? readFileSync(join(stub, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]) : [];
  return {
    root, stub,
    keys: () => calls().filter(c => c[1] === 'send-keys').map(c => c.slice(2)),
    reads: () => calls().filter(c => c[1] === 'read').length,
    prompts: () =>calls().filter(c => c[1] === 'prompt').map(c => c[3]),
    state: () => JSON.parse(readFileSync(join(root, 'review-hang.json'), 'utf8')),
    log: () => existsSync(join(root, 'log.md')) ? readFileSync(join(root, 'log.md'), 'utf8') : '',
    watcher() {
      const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'watch.ts')], {
        stdio: 'ignore',
        env: { ...process.env, ORCH_DIR: root, ORCH_SID: 'orch0001', ORCH_QUEUE: 'off', ORCH_REVIEW_CHECK_MS: '300', ORCH_HERDR_VERSION: '0.9.5', PATH: `${stub}:${process.env.PATH}` },
      });
      spawned.push(p);
      return p;
    },
  };
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(ok: () => boolean, what: string) {
  for (const end = Date.now() + 20_000; !ok(); await pause(100)) if (Date.now() > end) assert.fail(`never: ${what}`);
}
const kill = (p: ChildProcess) => new Promise(r => { p.on('exit', r); p.kill(); });

test('the watcher sends Escape and the re-prompt to a hung review, and keeps the command out of its files', async () => {
  const f = fixture();
  const p = f.watcher();
  await until(() => f.log().includes('cx: re-prompted'), 're-prompted');
  await pause(1000);
  await kill(p);
  assert.deepEqual(f.keys(), [['cx:p1', 'esc']]);
  assert.deepEqual(f.prompts(), [REPROMPT]);
  assert.deepEqual(f.state().pending, {});
  assert.match(f.log(), /API_TOKEN=… scripts\/heavy-run/);
  assert.doesNotMatch(f.log() + JSON.stringify(f.state()), new RegExp(SECRET));
});

test('a watcher that exits between Escape and the re-prompt sends it on the next start, once', async () => {
  const f = fixture('hang-wait');
  const first = f.watcher();
  await until(() => f.keys().length === 1, 'Escape');
  await kill(first);
  assert.deepEqual(f.prompts(), []);
  assert.deepEqual(f.state().pending, { 'cx:p1': { name: 'cx', command: commandHash(COMMAND) } });
  writeFileSync(join(f.stub, 'mode'), '');
  const second = f.watcher();
  await until(() => f.log().includes('cx: re-prompted'), 're-prompted');
  await pause(1000);
  await kill(second);
  assert.deepEqual(f.prompts(), [REPROMPT]);
  assert.equal(f.keys().length, 1, 'no second Escape');
});

test('a review header left on screen after the turn ended gets no Escape', async () => {
  const f = fixture();
  writeFileSync(join(f.stub, 'status'), 'idle');
  const p = f.watcher();
  await pause(2500);
  await kill(p);
  assert.ok(f.reads() > 0, 'the watcher did look at the pane');
  assert.deepEqual([f.keys(), f.prompts()], [[], []]);
});

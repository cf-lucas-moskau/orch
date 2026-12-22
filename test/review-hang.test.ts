import { test } from 'node:test';
import assert from 'node:assert/strict';
import { look, underReview, type Watches } from '../src/review-hang.ts';
import { withReviewDeadline } from '../src/dispatch.ts';

// As herdr showed items3d-warborn's pane on 22.12.
const pane = (timer: string, header = 'Reviewing approval request') => [
  '• Running cd docs/alpha/img/_run/items3d/warborn-bench && python3 - <<\'PY\' …',
  '    + Show details',
  `• ${header} (${timer} • esc to interrupt)`,
  '  └ /bin/bash -lc "cd docs/alpha/img/_run/items3d/warborn-bench && python3 - <<\'PY\'…',
  '  └ Tip: Moving from Claude Code? Use /import to bring over your setup.',
  '› Ask Codex to do anything',
  '  GPT-6.3-Astra default · ~/.herdr/worktrees/evrloot-next/orch-items3d-warborn',
].join('\n');

test('underReview reads the command under the live status line', () => {
  assert.equal(underReview(pane('26m 07s')), '/bin/bash -lc "cd docs/alpha/img/_run/items3d/warborn-bench && python3 - <<\'PY\'…');
  assert.equal(underReview(pane('1h 02m 07s', 'Reviewing 3 approval requests')), underReview(pane('5s')));
});

test('underReview ignores a working pane and a review quoted in text', () => {
  assert.equal(underReview('• Working (26m 07s • esc to interrupt)\n› Ask Codex to do anything'), null);
  assert.equal(underReview('  "Reviewing approval request (Nm …)" is what it showed\n› Ask Codex to do anything'), null);
  assert.equal(underReview('    • Reviewing approval request (8m 01s • esc to interrupt)\n› Ask Codex'), null, 'indented output');
});

const MIN = 60_000;
// Looks every 30 s from `from` to `to` minutes; returns the actions with their minute.
function watch(w: Watches, from: number, to: number, command: string | null = 'cmd') {
  const acts: string[] = [];
  for (let t = from; t <= to; t += 0.5) { const a = look(w, 'p1', command, t * MIN); if (a) acts.push(`${a} ${t}`); }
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

test('reviews that end are never cancelled, however long the turn', () => {
  const w: Watches = {};
  for (let t = 0; t < 40; t++) assert.deepEqual([...watch(w, t, t + 0.4), ...watch(w, t + 0.5, t + 0.5, null)], []);
});

test('another command in between keeps the retry count', () => {
  const w: Watches = {};
  assert.deepEqual(watch(w, 0, 8), ['cancel 8']);
  assert.deepEqual(watch(w, 8.5, 9, 'df -h'), []);
  assert.deepEqual(watch(w, 9.5, 17.5), ['cancel 17.5']);
  assert.deepEqual(watch(w, 18, 26), ['stalled 26']);
});

test('a gap in the looks starts the age again, and an old request is forgotten', () => {
  const w: Watches = {};
  watch(w, 0, 5);
  assert.deepEqual(watch(w, 10, 17.5), [], 'the watcher was away 5 min');
  assert.deepEqual(watch(w, 18, 18), ['cancel 18']);
  assert.deepEqual(watch(w, 60, 68), ['cancel 68']);
  assert.equal(w['p1\ncmd'].retries, 1);
});

test('only Codex gets the longer review deadline', () => {
  const c = ['-c', 'auto_review.timeout_ms=420000'];
  assert.deepEqual(withReviewDeadline('codex', []), ['--', ...c]);
  assert.deepEqual(withReviewDeadline('codex', ['--', '--approve-for-me']), ['--', '--approve-for-me', ...c]);
  assert.deepEqual(withReviewDeadline('claude', ['--', '--model', 'sonnet']), ['--', '--model', 'sonnet']);
});

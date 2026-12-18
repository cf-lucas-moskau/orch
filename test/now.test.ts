import { test } from 'node:test';
import assert from 'node:assert/strict';
import { due, emptyCache, FLAG_MS, flagLines, laneNow, NOW_MS, nowInput, nowKey, nowPrompt, parseNowConfig, parseReply, readCache, record, trying, usage } from '../src/now.ts';
import { lane, type ToolCall } from '../src/progress.ts';
import type { Worker } from '../src/dispatch.ts';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const call = (ms: number, tool: string, target: string): ToolCall => ({ ts: iso(ms), sid: 's1', cwd: '/w/a', tool, target });
const worker = { name: 'helm', kind: 'claude', repo: 'evr', task: 't', branch: 'orch/helm', worktree: '/w/a', workspace: 'w', pane: 'w1:p2', sid: 's1', started: '2026-12-18 09:00', status: 'running', steps: ['Study the card', 'Model the helmet', 'Socket on 28 poses'] } as Worker;
const helmLane = (calls: ToolCall[]) => lane(worker, {
  calls, images: [], since: 0,
  marks: [{ ts: iso(T0 - 30 * 60_000), step: '3', text: 'putting both helmets on all 28 poses', eta: 10 }],
}, T0);

test('local.md picks the model: Haiku by default, Ollama with its model and address, or off; ORCH_NOW wins', () => {
  assert.deepEqual(parseNowConfig(''), { backend: 'haiku', model: 'haiku' });
  assert.deepEqual(parseNowConfig('# local\n\nNow line: ollama llama3.2:3b\n'), { backend: 'ollama', model: 'llama3.2:3b', url: 'http://127.0.0.1:11434' });
  assert.deepEqual(parseNowConfig('now line: Ollama'), { backend: 'ollama', model: 'qwen3:4b', url: 'http://127.0.0.1:11434' });
  assert.deepEqual(parseNowConfig('Now line: ollama qwen3:8b http://10.0.0.5:11434/'), { backend: 'ollama', model: 'qwen3:8b', url: 'http://10.0.0.5:11434' });
  assert.deepEqual(parseNowConfig('Now line: off'), { backend: 'off' });
  assert.deepEqual(parseNowConfig('Now line: haiku claude-haiku-5-5'), { backend: 'haiku', model: 'claude-haiku-5-5' });
  assert.deepEqual(parseNowConfig('Now line: ollama', 'off'), { backend: 'off' });
});

test('the model reads the step with how far past its estimate, the last 30 calls and the pane, and nothing else', () => {
  const calls = Array.from({ length: 35 }, (_, i) => call(T0 - (35 - i) * 10_000, i % 2 ? 'Bash' : 'Edit', `npm test ${i}`));
  const input = nowInput(helmLane(calls), calls, ['❯ npm test', '✗ 3 failing']);
  assert.equal(input.calls.length, 30);
  assert.equal(input.calls[0].target, 'npm test 5');
  assert.equal(input.step, '3 of 3, Socket on 28 poses: putting both helmets on all 28 poses');
  const p = nowPrompt(input, T0);
  assert.match(p, /^Worker: helm\nCurrent step: 3 of 3, Socket on 28 poses: putting both helmets on all 28 poses \(its own estimate ran out 20 min ago, 30 min into the step\)\nTime now: 10:00:00 UTC\n/);
  assert.ok(p.includes('\n09:59:50 Edit npm test 34\n'), 'each call as time, tool, target');
  assert.ok(p.endsWith('The last lines of its terminal:\n❯ npm test\n✗ 3 failing'));
  const bare = nowPrompt(nowInput({ ...helmLane([]), step: undefined, eta: undefined }, [], []), T0);
  assert.match(bare, /Current step: not reported\n/);
  assert.match(bare, /\(none yet\)[\s\S]*\(not readable\)$/);
});

test('the key moves with a new call or new words on the pane, not with a spinner or a timer', () => {
  const calls = [call(T0 - 60_000, 'Bash', 'npm test')];
  const l = helmLane(calls);
  const k = nowKey(nowInput(l, calls, ['✻ Running tests… (1m 12s · ↓ 2.1k tokens)', 'esc to interrupt']));
  assert.equal(nowKey(nowInput(l, calls, ['✽ Running tests… (1m 47s · ↓ 3.4k tokens)', 'esc to interrupt'])), k);
  assert.notEqual(nowKey(nowInput(l, calls, ['Do you want to proceed?', '❯ 1. Yes'])), k);
  const more = [...calls, call(T0, 'Edit', 'src/a.ts')];
  assert.notEqual(nowKey(nowInput(helmLane(more), more, ['✻ Running tests… (1m 12s · ↓ 2.1k tokens)', 'esc to interrupt'])), k);
});

test('a reply: the sentence and the flags set true, from bare JSON, a fence or words around it; nothing usable is undefined', () => {
  assert.deepEqual(parseReply('{"now": "Putting both helmets on all 28 poses.", "looping": false, "overrun": true, "waiting": false}'),
    { text: 'Putting both helmets on all 28 poses.', flags: ['overrun'] });
  assert.deepEqual(parseReply('Sure:\n```json\n{"now":"Rerunning the  failing   test.","looping":true,"waiting":"yes"}\n```'), { text: 'Rerunning the failing test.', flags: ['looping'] });
  assert.equal(parseReply('{"now": "   "}'), undefined);
  assert.equal(parseReply('I cannot tell.'), undefined);
  assert.equal(parseReply('{"now": broken'), undefined);
  assert.equal(parseReply(JSON.stringify({ now: 'x'.repeat(300) }))!.text.length, 200);
});

test('one call per worker per 90 s, and only when its input moved; a failure keeps the line, stale, and retries later', () => {
  let c = emptyCache();
  assert.equal(due(c, 'helm', T0, 'k1'), true, 'never asked');
  c = trying(c, 'helm', T0);
  assert.equal(due(c, 'helm', T0 + 1000, 'k1'), false, 'a call is out');
  c = record(c, 'helm', 'k1', { text: 'Modelling the helmet.', flags: [] }, T0 + 2000, ['helm']);
  assert.deepEqual(c.workers.helm, { key: 'k1', tried: iso(T0 + 2000), text: 'Modelling the helmet.', flags: [], at: iso(T0 + 2000) });
  assert.equal(due(c, 'helm', T0 + 2000 + NOW_MS - 1, 'k2'), false, 'within 90 s');
  assert.equal(due(c, 'helm', T0 + 2000 + NOW_MS, 'k1'), false, 'nothing moved');
  assert.equal(due(c, 'helm', T0 + 2000 + NOW_MS, 'k2'), true);
  assert.equal(due(c, 'helm', T0 + 2000 + 20_000, 'k2', 10_000), true, 'a shorter gap (tests)');
  c = record(c, 'helm', 'k2', { error: 'no answer in 20 s' }, T0 + NOW_MS * 2, ['helm']);
  assert.deepEqual(c.workers.helm, { key: 'k1', tried: iso(T0 + NOW_MS * 2), text: 'Modelling the helmet.', flags: [], at: iso(T0 + 2000), stale: true, error: 'no answer in 20 s' });
  assert.equal(due(c, 'helm', T0 + NOW_MS * 3, 'k2'), true, 'the failed input is tried again');
  assert.deepEqual(laneNow(c.workers.helm), { now: 'Modelling the helmet.', nowAt: iso(T0 + 2000), nowStale: true });
  c = record(c, 'visor', 'k9', { text: 'Starting.', flags: ['overrun'] }, T0 + NOW_MS * 3, ['visor']);
  assert.deepEqual(Object.keys(c.workers), ['visor'], 'a worker no longer running is dropped');
  assert.deepEqual(laneNow(c.workers.visor), { now: 'Starting.', nowAt: iso(T0 + NOW_MS * 3), flags: ['overrun'] });
  assert.deepEqual(laneNow(undefined), {});
  assert.deepEqual(laneNow({ key: '', tried: iso(T0), flags: [], stale: true, error: 'x' }), {}, 'never a line yet');
});

test('the counts the cockpit shows: calls and failures in the last hour, calls in the last day', () => {
  let c = { workers: {}, calls: [{ at: iso(T0 - 25 * 36e5), ok: true }, { at: iso(T0 - 2 * 36e5), ok: true }] };
  c = record(c, 'a', 'k', { text: 'x', flags: [] }, T0 - 60_000, ['a']);
  c = record(c, 'a', 'k', { error: 'boom' }, T0, ['a']);
  assert.equal(c.calls.length, 3, 'a call over a day old is dropped');
  assert.deepEqual(usage(c, { backend: 'haiku', model: 'haiku' }, T0), { backend: 'Haiku', hour: 2, failed: 1, day: 3 });
  assert.equal(usage(c, { backend: 'ollama', model: 'qwen3:4b', url: '' }, T0).backend, 'Ollama qwen3:4b');
});

test('the cache file: a broken or foreign one reads as empty, never throws', () => {
  assert.deepEqual(readCache(''), emptyCache());
  assert.deepEqual(readCache('{"workers": 3, "calls": {}}'), emptyCache());
  assert.deepEqual(readCache('{"workers": {"a": {"key": "k", "tried": "t", "flags": []}}, "calls": []}').workers.a.key, 'k');
});

test('looping and waiting reach orch as STALLED lines: fresh lines only, once per worker per 30 min, never twice for one line', () => {
  const workers = [{ name: 'helm', pane: 'w1:p2', status: 'running' }, { name: 'gone', pane: 'w1:p3', status: 'done' }];
  let c = emptyCache();
  c = record(c, 'helm', 'k1', { text: 'Rerunning the same failing sprite test.', flags: ['overrun', 'looping'] }, T0, ['helm', 'gone']);
  c = record(c, 'gone', 'k1', { text: 'Waiting on a question.', flags: ['waiting'] }, T0, ['helm', 'gone']);
  const lines = flagLines(c, workers, {}, T0 + 60_000);
  assert.deepEqual(lines, [{ key: 'now:helm', line: 'STALLED worker helm [w1:p2] looping (Now line): Rerunning the same failing sprite test.' }]);
  assert.deepEqual(flagLines(c, workers, { 'now:helm': T0 + 60_000 }, T0 + 2 * 60_000), [], 'said already');
  assert.deepEqual(flagLines(c, workers, { 'now:helm': T0 + 60_000 }, T0 + FLAG_MS + 2 * 60_000), [], 'the same line is not said again');
  const later = record(c, 'helm', 'k2', { text: 'Waiting on a permission dialog.', flags: ['waiting'] }, T0 + 25 * 60_000, ['helm']);
  assert.deepEqual(flagLines(later, workers, { 'now:helm': T0 + 60_000 }, T0 + 26 * 60_000), [], 'a new line within 30 min waits');
  assert.deepEqual(flagLines(later, workers, { 'now:helm': T0 + 60_000 }, T0 + 60_000 + FLAG_MS).map(l => l.line),
    ['STALLED worker helm [w1:p2] waiting (Now line): Waiting on a permission dialog.']);
  assert.deepEqual(flagLines(later, workers, {}, T0 + 25 * 60_000 + 11 * 60_000), [], 'a line over 10 min old is not news');
  const stale = record(later, 'helm', 'k3', { error: 'timeout' }, T0 + 26 * 60_000, ['helm']);
  assert.deepEqual(flagLines(stale, workers, {}, T0 + 26 * 60_000), [], 'a stale line says nothing');
  const overrun = record(emptyCache(), 'helm', 'k', { text: 'Still socketing.', flags: ['overrun'] }, T0, ['helm']);
  assert.deepEqual(flagLines(overrun, workers, {}, T0), [], 'overrun shows on the card only');
});

test('the live card carries the line, its age, staleness and flags', () => {
  const l = lane(worker, { calls: [], marks: [], images: [], now: { now: 'Socketing the helmet.', nowAt: iso(T0), nowStale: true, flags: ['overrun'] } }, T0);
  assert.deepEqual([l.now, l.nowAt, l.nowStale, l.flags], ['Socketing the helmet.', iso(T0), true, ['overrun']]);
  assert.equal(lane(worker, { calls: [], marks: [], images: [] }, T0).now, undefined);
});

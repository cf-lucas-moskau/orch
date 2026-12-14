import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTail } from '../src/transcript-io.ts';
import { claim, newTopicFrom, parseEntry, parseTarget, promptSource, talkMessage, talkRows, turns, working, type Entry } from '../src/talk.ts';

// Transcript lines as Claude Code writes them.
const user = (ts: string, content: unknown, extra: object = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
const said = (ts: string, ...blocks: object[]) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content: blocks } });
const text = (t: string) => ({ type: 'text', text: t });
const tool = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm run board' } };
const end = (ts: string) => JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: ts });
const watcher = (ts: string) => user(ts, '<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: "orch watcher"</summary>', { origin: { kind: 'task-notification' } });
// A message sent while orch is mid-turn, the shape of orch's transcript on 09.12. (attachment, not user).
const queued = (ts: string, prompt: string, kind = 'human') => JSON.stringify({
  parentUuid: 'c0562085', isSidechain: false, type: 'attachment', uuid: 'c67b2ef6', timestamp: ts,
  attachment: { type: 'queued_command', prompt, source_uuid: '096f698f', delivery_id: '6087f48a', commandMode: kind === 'human' ? 'prompt' : kind, origin: { kind }, timestamp: ts, ...(kind === 'human' ? { humanTurn: true } : {}) },
  rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${prompt}\n</system-reminder>` }],
});

// Lines at their byte offsets in a file, as the reader hands them over.
const entries = (lines: string[]) => {
  let off = 0;
  return lines.flatMap(l => { const e = parseEntry(l, off); off += Buffer.byteLength(l) + 1; return e ? [e] : []; });
};
const show = (rows: ReturnType<typeof talkRows>) => rows.map(r => r.kind === 'quiet' ? `quiet ${r.lines.length}: ${r.lines.map(l => l.text).join(' | ')}` : `${r.kind}${r.topic ? ` [${r.topic.title}]` : ''}: ${r.text}`);

test('a transcript line becomes a prompt, what orch said, or a turn end; tool traffic, thinking, meta and subagents are dropped', () => {
  assert.deepEqual(parseEntry(user('2026-12-10T08:00:00Z', 'Cockpit: Lucas wrote: "hi"', { origin: { kind: 'human' } }), 40), { kind: 'prompt', off: 40, ts: '2026-12-10T08:00:00Z', text: 'Cockpit: Lucas wrote: "hi"', origin: 'human' });
  assert.deepEqual(parseEntry(said('2026-12-10T08:00:01Z', { type: 'thinking', thinking: 'hm' }, text('Looking.'), tool, text('Done.'))), { kind: 'say', off: 0, ts: '2026-12-10T08:00:01Z', text: 'Looking.\n\nDone.' });
  assert.deepEqual(parseEntry(user('2026-12-10T08:00:02Z', [text('pasted'), { type: 'image', source: {} }])), { kind: 'prompt', off: 0, ts: '2026-12-10T08:00:02Z', text: 'pasted' });
  assert.deepEqual(parseEntry(end('2026-12-10T08:00:03Z')), { kind: 'end', off: 0, ts: '2026-12-10T08:00:03Z' });
  assert.deepEqual([
    parseEntry(user('2026-12-10T08:00:04Z', [{ type: 'tool_result', tool_use_id: 't1', content: 'board' }])),
    parseEntry(said('2026-12-10T08:00:05Z', tool)),
    parseEntry(user('2026-12-10T08:00:06Z', '<command-name>/clear</command-name>', { isMeta: true })),
    parseEntry(JSON.stringify({ type: 'assistant', isSidechain: true, timestamp: '2026-12-10T08:00:07Z', message: { content: [text('subagent')] } })),
    parseEntry(JSON.stringify({ type: 'queue-operation', timestamp: '2026-12-10T08:00:08Z', operation: 'enqueue', content: 'x' })),
    parseEntry(JSON.stringify({ type: 'attachment', timestamp: '2026-12-10T08:00:09Z', attachment: { type: 'deferred_tools_record' } })),
    parseEntry('{"type":"user","timestamp":"2026-12-10T08:0'),
  ], [null, null, null, null, null, null, null]);
});

test('a message sent while orch is mid-turn is read from its queued_command attachment, Lucas\'s or the watcher\'s', () => {
  const ask = 'Topic ask (ASK handover): Lucas wrote: "Is this still running? Do you need input from me?"';
  assert.deepEqual(parseEntry(queued('2026-12-09T13:37:25.611Z', ask), 7), { kind: 'prompt', off: 7, ts: '2026-12-09T13:37:25.611Z', text: ask, queued: true, origin: 'human' });
  assert.deepEqual(parseEntry(queued('2026-12-09T13:40:28.585Z', '<task-notification>\n<task-id>b5</task-id>', 'task-notification'), 9)?.kind, 'prompt');
  // A watcher turn Lucas writes into: what orch says after his message answers him, tagged with his topic.
  const rows = talkRows(turns(entries([
    watcher('2026-12-09T13:37:00Z'), said('2026-12-09T13:37:10Z', text('Gating the ASK repos.'), tool),
    user('2026-12-09T13:37:24Z', [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]),
    queued('2026-12-09T13:37:25.611Z', ask),
    said('2026-12-09T13:37:58Z', text('No, I need nothing from you; the review fixes land within the hour.')), end('2026-12-09T13:37:58Z'),
    queued('2026-12-09T13:40:28Z', '<task-notification>\n<task-id>b5</task-id>', 'task-notification'),
  ])), [{ id: 'ask', title: 'ASK handover' }]);
  assert.deepEqual(show(rows), ['quiet 1: watcher: Gating the ASK repos.', 'you [ASK handover]: Is this still running? Do you need input from me?', 'orch [ASK handover]: No, I need nothing from you; the review fixes land within the hour.']);
});

test('who a prompt is from: Lucas from the pane or the cockpit (topic, new topic, decision, just talk), the watcher, a routine', () => {
  assert.deepEqual(promptSource('Cockpit: Lucas wrote: "is the "build" green?"'), { from: 'lucas', words: 'is the "build" green?', how: 'talk' });
  assert.deepEqual(promptSource('Topic cockpit (title, not Lucas\'s words: "orch \\"cockpit\\""): Lucas wrote: "where is the input?"'), { from: 'lucas', words: 'where is the input?', topic: 'cockpit', how: 'topic' });
  assert.deepEqual(promptSource('New Topic warema-story (title, not Lucas\'s words: "Warema story"): Lucas wrote: "plan it"'), { from: 'lucas', words: 'plan it', topic: 'warema-story', how: 'new' });
  assert.deepEqual(promptSource('D-157: Lucas wrote: "reboot tonight"'), { from: 'lucas', words: 'reboot tonight', decision: 'D-157', how: 'decision' });
  assert.deepEqual(promptSource('To-do T-12: Lucas wrote: "questions for Andreas"'), { from: 'lucas', words: 'questions for Andreas', todo: 'T-12', how: 'todo' });
  assert.deepEqual(promptSource('D-157: yes, go with your recommendation.'), { from: 'lucas', words: 'D-157: yes, go with your recommendation.', decision: 'D-157', how: 'decision' });
  assert.deepEqual(promptSource('what is going on?'), { from: 'lucas', words: 'what is going on?', how: 'pane' });
  assert.deepEqual(promptSource('<task-notification>…'), { from: 'watcher' });
  assert.deepEqual(promptSource('anything', 'task-notification'), { from: 'watcher' });
  assert.deepEqual(promptSource('<pasted_content id="7">\nRoutine pipeline-ki (weekdays 07:30): Run it\n</pasted_content>'), { from: 'routine', name: 'pipeline-ki' });
  assert.deepEqual(promptSource('Routine tempo-book failed, why?', 'human'), { from: 'lucas', words: 'Routine tempo-book failed, why?', how: 'pane' }, 'Lucas asking about a routine');
  assert.deepEqual(promptSource('<div class="tile">cut off</div> why is this clipped?', 'human'), { from: 'lucas', words: '<div class="tile">cut off</div> why is this clipped?', how: 'pane' }, 'pasted HTML');
});

test('the panel shows Lucas and orch tagged by topic; watcher and routine turns fold into one quiet row unless orch spoke to Lucas', () => {
  const brief = `Morning brief: ${'two decisions wait, the disk is fine, kurswert ran. '.repeat(5)}`.trim();
  const lines = [
    watcher('2026-12-10T07:20:00Z'), said('2026-12-10T07:20:05Z', text('Nothing new.')), end('2026-12-10T07:20:06Z'),
    user('2026-12-10T07:30:00Z', 'Routine pipeline-ki (weekdays 07:30): Run it'), said('2026-12-10T07:30:01Z', tool), said('2026-12-10T07:31:00Z', text('pipeline-ki: 0 errors.')), end('2026-12-10T07:31:01Z'),
    watcher('2026-12-10T07:50:00Z'), said('2026-12-10T07:50:30Z', text('Checking the board.'), tool), said('2026-12-10T07:51:00Z', text(brief)), end('2026-12-10T07:51:01Z'),
    user('2026-12-10T08:03:08Z', 'Topic cockpit (title, not Lucas\'s words: "orch cockpit"): Lucas wrote: "Where is the input?"', { origin: { kind: 'human' } }),
    said('2026-12-10T08:03:20Z', text('Reading the queue page.'), tool), user('2026-12-10T08:03:21Z', [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]),
    said('2026-12-10T08:03:41Z', text('It does not exist yet.')), end('2026-12-10T08:03:42Z'),
    user('2026-12-10T08:10:00Z', 'D-166: Lucas wrote: "reboot tonight"'), said('2026-12-10T08:10:05Z', text('Noted, tonight.')), end('2026-12-10T08:10:06Z'),
    watcher('2026-12-10T08:20:00Z'), said('2026-12-10T08:20:05Z', text('Nothing new.')), end('2026-12-10T08:20:06Z'),
    watcher('2026-12-10T08:50:00Z'), said('2026-12-10T08:50:05Z', text('Gated fix-runtime.')), end('2026-12-10T08:50:06Z'),
    user('2026-12-10T09:00:00Z', 'Cockpit: Lucas wrote: "anything for me?"'),
  ];
  const es = entries(lines);
  const ts = turns(es);
  const topics = [{ id: 'cockpit', title: 'orch cockpit' }, { id: 'disk', title: 'Disk space' }];
  const rows = talkRows(ts, topics, id => id === 'D-166' ? 'disk' : undefined);
  assert.deepEqual(show(rows), [
    'quiet 2: watcher: Nothing new. | routine pipeline-ki: pipeline-ki: 0 errors.',
    `orch: Checking the board.\n\n${brief}`,
    'you [orch cockpit]: Where is the input?',
    'orch [orch cockpit]: Reading the queue page.\n\nIt does not exist yet.',
    'you [Disk space]: reboot tonight',
    'orch [Disk space]: Noted, tonight.',
    'quiet 2: watcher: Nothing new. | watcher: Gated fix-runtime.',
    'you: anything for me?',
  ]);
  assert.equal(rows[1].kind === 'orch' && rows[1].unasked, true, 'the brief came without a question from Lucas');
  const at = (i: number) => lines.slice(0, i).reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
  assert.deepEqual(rows.map(r => r.key).slice(0, 3), [`q:${at(0)}`, `o:${at(7)}`, `y:${at(11)}`], 'keys are transcript offsets, the same on every poll');
  assert.equal(working(ts, Date.parse('2026-12-10T09:00:10Z')), true, 'orch has not answered the last message yet');
  assert.equal(working(ts, Date.parse('2026-12-10T09:30:00Z')), false, 'a turn silent for 20 minutes is not shown as working');
  assert.equal(working(turns(entries(lines.slice(0, -1))), Date.parse('2026-12-10T09:00:10Z')), false);
});

test('a running watcher turn shows nothing until it ends; prompts queued while orch was busy share one turn and keep their own keys', () => {
  const ts = turns(entries([
    user('2026-12-10T08:03:44Z', 'Routine disk-hygiene (daily 03:00): Run it'),
    user('2026-12-10T08:03:44Z', 'Cockpit: Lucas wrote: "and the reboot?"'),
    user('2026-12-10T08:03:44Z', 'Cockpit: Lucas wrote: "and the reboot?"'),
    said('2026-12-10T08:03:46Z', text('Both ran already. Reboot tonight.')), end('2026-12-10T08:03:47Z'),
    watcher('2026-12-10T08:20:00Z'), said('2026-12-10T08:20:05Z', text('Gating fix-runtime.')),
  ]));
  const rows = talkRows(ts, []);
  assert.deepEqual(show(rows), ['you: and the reboot?', 'you: and the reboot?', 'orch: Both ran already. Reboot tonight.']);
  assert.equal(new Set(rows.map(r => r.key)).size, 3, 'two messages in the same millisecond get two keys');
  assert.equal(working(ts, Date.parse('2026-12-10T08:20:10Z')), true);
});

test('a message from the panel: its target, the words orch gets, and a new topic made from them', () => {
  assert.deepEqual([parseTarget({ kind: 'new' }), parseTarget({ kind: 'talk' }), parseTarget({ kind: 'topic', id: 'talk' }), parseTarget({ kind: 'topic', id: 'Bad Id' }), parseTarget('talk'), parseTarget(null)],
    [{ kind: 'new' }, { kind: 'talk' }, { kind: 'topic', id: 'talk' }, null, null, null], 'a topic called talk is a topic');
  assert.equal(talkMessage({ kind: 'talk' }, ' hi there '), 'Cockpit: Lucas wrote: "hi there"');
  assert.equal(talkMessage({ kind: 'topic', id: 'talk' }, 'where?', { id: 'talk', title: 'Talk' }), 'Topic talk (title, not Lucas\'s words: "Talk"): Lucas wrote: "where?"');
  const now = new Date(2026, 11, 10, 15, 2);
  const t = newTopicFrom('Plan the Warema story for Tobi, 15:30 call. Keep it short.\nMore later', ['plan-warema-story-tobi'], now);
  assert.deepEqual(t, { id: 'plan-warema-story-tobi-2', title: 'Plan the Warema story for Tobi, 15:30 call.' });
  assert.equal(talkMessage({ kind: 'new' }, 'Plan it', t), 'New Topic plan-warema-story-tobi-2 (title, not Lucas\'s words: "Plan the Warema story for Tobi, 15:30 call."): Lucas wrote: "Plan it"');
  assert.deepEqual(promptSource(talkMessage({ kind: 'new' }, 'Plan it', t)), { from: 'lucas', words: 'Plan it', topic: 'plan-warema-story-tobi-2', how: 'new' }, 'the panel reads back what it sent');
  assert.deepEqual(newTopicFrom('Können wir über Käse reden', [], now), { id: 'konnen-wir-uber-kase', title: 'Können wir über Käse reden' });
  assert.deepEqual(newTopicFrom('🙂 ??', [], now), { id: 'talk-1210-1502', title: '🙂 ??' });
  assert.deepEqual(newTopicFrom('', ['talk-1210-1502'], now), { id: 'talk-1210-1502-2', title: 'Talk 10.12. 15:02' }, 'a screenshot alone');
});

test('the transcript is read from its tail with offsets: whole lines only, at most max bytes a call, a far-behind reader starts over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-tail-'));
  try {
    const f = join(dir, 's.jsonl');
    writeFileSync(f, 'one\ntwo\nthree\n');
    let r = readTail(null, f, 8);
    assert.deepEqual([r.lines, r.fresh], [[{ off: 8, text: 'three' }], true], 'starts 8 bytes back and drops the partial "two"');
    appendFileSync(f, 'four\nfi');
    r = readTail(r.tail, f, 8);
    assert.deepEqual([r.lines, r.fresh], [[{ off: 14, text: 'four' }], false], 'a line still being written waits');
    appendFileSync(f, 've\nsix\n');
    r = readTail(r.tail, f, 100, 3);
    assert.deepEqual([r.lines, r.behind], [[{ off: 19, text: 'five' }], 4], 'three bytes this call finish "five"; "six" waits');
    r = readTail(r.tail, f, 100, 3);
    r = readTail(r.tail, f, 100, 3);
    assert.deepEqual([r.lines, r.behind], [[{ off: 24, text: 'six' }], 0]);
    appendFileSync(f, 'a long run of tool output\nseven\n');
    r = readTail(r.tail, f, 8);
    assert.deepEqual([r.lines, r.fresh], [[{ off: 54, text: 'seven' }], true], 'more than back bytes behind: jump to the end');
    writeFileSync(f, 'new\n');
    r = readTail(r.tail, f, 8);
    assert.deepEqual([r.lines, r.fresh], [[{ off: 0, text: 'new' }], true], 'a replaced file starts over');
    assert.deepEqual(readTail(r.tail, join(dir, 'gone.jsonl'), 8), { tail: null, lines: [], fresh: true, behind: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a sent message claims the first matching transcript line after steer began, never an earlier one or one another message took', () => {
  const es = entries([
    user('2026-12-10T08:59:58Z', 'Cockpit: Lucas wrote: "yes"'),
    user('2026-12-10T09:00:03Z', 'Cockpit: Lucas wrote: "yes"'),
    queued('2026-12-10T09:00:09Z', 'Cockpit: Lucas wrote: "line one line two"'),
  ]);
  const [first, second, third] = es.map(e => e.off);
  const taken = new Set<number>();
  assert.equal(claim({ text: 'Cockpit: Lucas wrote: "yes"', from: first + 1 }, es, taken), second, 'the same words sent earlier are not this message');
  taken.add(second);
  assert.equal(claim({ text: 'Cockpit: Lucas wrote: "yes"', from: first + 1 }, es, taken), undefined, 'a second "yes" waits for its own line');
  assert.equal(claim({ text: 'Cockpit: Lucas wrote: "line one\n  line two"', from: third }, es, taken), third, 'steer flattens newlines; a mid-turn message counts');
});

test('orch\'s [topic:<id>] tags a reply no prefix placed, and the panel shows the tag instead of the text', () => {
  const rows = talkRows(turns(entries([
    user('2026-12-14T09:00:00Z', 'how is the hub test env?'),
    said('2026-12-14T09:00:10Z', text('It runs main. [topic:hub]')),
    end('2026-12-14T09:00:11Z'),
    watcher('2026-12-14T09:10:00Z'),
    said('2026-12-14T09:10:10Z', text(`${'The disk deep dive is through; Docker holds most of it. '.repeat(5)}[topic:disk]`)),
    end('2026-12-14T09:10:11Z'),
  ])), [{ id: 'hub', title: 'TIKI Hub' }, { id: 'disk', title: 'Disk' }]);
  assert.deepEqual(rows.map(r => [r.kind, r.topic?.id, r.kind === 'quiet' ? '' : r.text.endsWith('Docker holds most of it.') ? '…' : r.text]), [
    ['you', undefined, 'how is the hub test env?'], ['orch', 'hub', 'It runs main.'], ['orch', 'disk', '…'],
  ]);
});

test('a long steer arrives pasted, its closing tag repeating the id: it is still the cockpit message, tagged and claimed (14.12.)', () => {
  const sent = 'New Topic want-adjust (title, not Lucas\'s words: "I want to adjust"): Lucas wrote: "I want to adjust the "todo" board"';
  const es = entries([queued('2026-12-14T07:53:16Z', `<pasted_content id="7111">\n${sent}\n</pasted_content id="7111">`)]);
  assert.deepEqual(promptSource((es[0] as { text: string }).text), { from: 'lucas', words: 'I want to adjust the "todo" board', topic: 'want-adjust', how: 'new' });
  assert.equal(claim({ text: sent, from: 0 }, es, new Set()), es[0].off, 'the pending message clears once orch has it');
  assert.equal(talkRows(turns(es), [{ id: 'want-adjust', title: 'I want to adjust' }])[0].topic?.id, 'want-adjust');
});

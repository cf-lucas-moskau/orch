import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedTurns, promptRefs, todoThread } from '../src/tags.ts';
import { deriveTopic, type Signals, type Topic } from '../src/topics.ts';
import type { FeedEvent } from '../src/board.ts';
import type { Worker } from '../src/dispatch.ts';

process.env.TZ = 'UTC';
const ev = (ts: string, event: string, extra: Partial<FeedEvent> = {}): FeedEvent => ({ ts, sid: 'orch', event, cwd: '/orch', prompt: '', msg: '', ...extra });
const ask = (ts: string, head: string) => ev(ts, 'UserPromptSubmit', { head, prompt: head.split('\n')[0] });
const reply = (ts: string, msg: string) => ev(ts, 'Stop', { msg });
const topic = (id: string, extra: Partial<Topic> = {}): Topic =>
  ({ id, title: `${id} title`, stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-12-14 07:00', ...extra });
const worker = (name: string, extra: Partial<Worker> = {}): Worker =>
  ({ name, sid: `sid-${name}`, repo: 'tiki-place', task: 't', branch: `orch/${name}`, worktree: `/w/${name}`, pane: 'w:p1', started: '2026-12-14 07:00', status: 'running', ...extra } as Worker);
const signals = (s: Partial<Signals>): Signals => ({ root: '/orch', workers: [], items: [], decisions: [], log: '', routines: {}, ...s });

test('every form a prompt reaches orch in names what it is about', () => {
  assert.deepEqual(promptRefs('Topic hub (title, not Lucas\'s words: "TIKI Hub"): Lucas wrote: "ready?"'), [{ kind: 'topic', id: 'hub' }]);
  assert.deepEqual(promptRefs('<pasted_content id="7111"> New Topic want-adjust (title, not Lucas\'s words: "x"): Lucas wrote: "long'), [{ kind: 'topic', id: 'want-adjust' }], 'cut before its closing quote by the 1000-character head: the prefix still places it');
  assert.deepEqual(promptRefs('To-do T-3 (to-do, not Lucas\'s words: "Reply to Pia [topic:hub]"): Lucas wrote: "done?"'), [{ kind: 'todo', id: 'T-3' }], 'a tag inside the quoted to-do text is data');
  assert.deepEqual(promptRefs('Topic ask (title, not Lucas\'s words: "PR [topic:hub]"): Lucas wrote: "ship it [topic:tempo]"'), [{ kind: 'topic', id: 'ask' }, { kind: 'topic', id: 'tempo' }], 'only his own words tag');
  assert.deepEqual(promptRefs('<task-notification> <event>OVERLAP tariffs: [topic:hub]</event> </task-notification>'), [], 'a watcher line never tags');
  assert.deepEqual(promptRefs('To-do T-13 (to-do, not Lucas\'s words: "Write the doc"): Lucas wrote: "draft it"'), [{ kind: 'todo', id: 'T-13' }]);
  assert.deepEqual(promptRefs('To-do T-4: Lucas wrote: "Book the train"'), [{ kind: 'todo', id: 'T-4' }]);
  assert.deepEqual(promptRefs('D-169: yes, go with your recommendation.'), [{ kind: 'decision', id: 'D-169' }]);
  assert.deepEqual(promptRefs('Steer hub-previews: Lucas wrote: "you push all of it"'), [{ kind: 'name', id: 'hub-previews' }]);
  assert.deepEqual(promptRefs('audit-cx waits on a permission prompt: allow it.'), [{ kind: 'name', id: 'audit-cx' }]);
  assert.deepEqual(promptRefs('Merge https://github.com/o/r/pull/7 (fix-login).'), [{ kind: 'name', id: 'fix-login' }]);
  assert.deepEqual(promptRefs('<task-notification> <task-id>b1</task-id> <event>DONE worker todo-open [w:p1] ab: done</event> </task-notification>'), [{ kind: 'name', id: 'todo-open' }]);
  assert.deepEqual(promptRefs('<task-notification> <event>QUESTION ask-infra [w:p1] ab: which db?</event> </task-notification>'), [{ kind: 'name', id: 'ask-infra' }]);
  assert.deepEqual(promptRefs('<task-notification> <event>[Monitor expired after 30m with no events delivered.]</event> </task-notification>'), []);
  assert.deepEqual(promptRefs('Routine housekeeping (weekdays 08:30): Housekeeping'), [{ kind: 'name', id: 'housekeeping' }]);
  assert.deepEqual(promptRefs('how is the disk? [topic:disk-deepdive]'), [{ kind: 'topic', id: 'disk-deepdive' }], 'a pane message tagged by hand');
  assert.deepEqual(promptRefs('How are so many sessions idling?'), []);
});

test('the feed folds into turns: prompts since the last reply, queued ones included, and the reply that ends them', () => {
  const turns = feedTurns([
    ask('2026-12-14T07:42:36Z', 'D-168: Lucas wrote: "deep dive the disk"'),
    ask('2026-12-14T07:42:46Z', 'D-169: yes, go with your recommendation.'),
    ev('2026-12-14T07:43:00Z', 'Notification', { msg: 'waiting' }),
    reply('2026-12-14T07:54:10Z', 'Three things:\n- D-169 booked [topic:tempo]'),
    ev('2026-12-14T07:55:00Z', 'Stop', { msg: 'no prompt before it' }),
    ask('2026-12-14T08:10:00Z', 'Topic hub (title, not Lucas\'s words: "TIKI Hub"): Lucas wrote: "ready?"'),
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].refs, [{ kind: 'decision', id: 'D-168' }, { kind: 'decision', id: 'D-169' }, { kind: 'topic', id: 'tempo' }]);
  assert.equal(turns[0].reply, 'Three things: - D-169 booked', 'tags leave the reply; it reads on one line');
  assert.deepEqual(turns[0].prompts.map(p => p.lucas), [{ words: 'deep dive the disk', how: 'decision' }, { words: 'D-169: yes, go with your recommendation.', how: 'decision' }]);
  assert.deepEqual([turns[1].end, turns[1].reply, turns[1].refs], [undefined, undefined, [{ kind: 'topic', id: 'hub' }]], 'a running turn has no reply yet');
  const long = 'The deep dive is through. '.repeat(30);
  const [pane] = feedTurns([ask('2026-12-14T09:00:00Z', 'what eats the disk?'), reply('2026-12-14T09:05:00Z', long.slice(0, 400))].map((e, i) => i ? { ...e, tail: `${long.slice(-280)} [topic:disk-deepdive]` } : e));
  assert.deepEqual(pane.refs, [{ kind: 'topic', id: 'disk-deepdive' }], 'a tag past the first 400 characters is read from the tail');
});

test('a topic\'s timeline gets orch\'s reply to each turn about it, and Lucas\'s words the cockpit did not note already (hub 14.12.)', () => {
  const t = topic('hub', { match: ['pulse-hub'], events: [{ ts: '2026-12-14 07:59', who: 'you', text: 'ready to test?' }] });
  const turns = feedTurns([
    ask('2026-12-14T07:59:12Z', 'Topic hub (title, not Lucas\'s words: "TIKI Hub"): Lucas wrote: "ready to test?"'),
    reply('2026-12-14T08:01:46Z', 'Yes, the test env is ready.'),
    ask('2026-12-14T08:20:00Z', '<task-notification> <event>DONE worker pulse-hub [w:p1] ab: deployed</event> </task-notification>'),
    reply('2026-12-14T08:20:30Z', 'pulse-hub deployed main.'),
    ask('2026-12-14T08:30:00Z', 'D-170: option 2 (Wait).'),
    reply('2026-12-14T08:30:20Z', 'Waiting then.'),
    ask('2026-12-14T08:40:00Z', 'Topic tempo (title, not Lucas\'s words: "Tempo"): Lucas wrote: "book it"'),
    reply('2026-12-14T08:40:20Z', 'Booked.'),
    ask('2026-12-13T08:00:00Z', 'Topic hub (title, not Lucas\'s words: "TIKI Hub"): Lucas wrote: "old"'),
    reply('2026-12-13T08:00:20Z', 'Before the topic opened.'),
  ]);
  const d = deriveTopic(t, signals({ turns, workers: [worker('pulse-hub')], decisions: [{ id: 'D-170', md: '# D-170: Ship?\n\n- Topic: hub\n- Opened: 2026-12-14 08:25\n- Status: open\n' }] }));
  assert.deepEqual(d.events.map(e => [e.ts, e.who, e.text]), [
    ['2026-12-14 07:59', 'you', 'ready to test?'],
    ['2026-12-14 08:01', 'orch', 'Yes, the test env is ready.'],
    ['2026-12-14 08:20', 'orch', 'pulse-hub deployed main.'],
    ['2026-12-14 08:30', 'you', 'D-170: option 2 (Wait).'],
    ['2026-12-14 08:30', 'orch', 'Waiting then.'],
  ]);
  assert.equal(d.moved, '2026-12-14 08:30', 'a reply counts as the topic moving');
});

test('a to-do\'s thread: the add, every message from the opened to-do, and orch\'s replies; a to-do on a topic joins its timeline', () => {
  const turns = feedTurns([
    ask('2026-12-14T09:00:00Z', 'To-do T-13: Lucas wrote: "Write the doc for Tobi"'),
    reply('2026-12-14T09:01:00Z', 'Linked the Alex transcript.'),
    ask('2026-12-14T09:10:00Z', 'To-do T-13 (to-do, not Lucas\'s words: "Write the doc for Tobi"): Lucas wrote: "draft it now"'),
    ask('2026-12-14T09:10:05Z', 'To-do T-2: Lucas wrote: "Other"'),
    reply('2026-12-14T09:12:00Z', 'Draft is in /notes/tobi.md.'),
  ]);
  assert.deepEqual(todoThread('T-13', turns), [
    { ts: '2026-12-14T09:00:00Z', who: 'you', text: 'Write the doc for Tobi' },
    { ts: '2026-12-14T09:01:00Z', who: 'orch', text: 'Linked the Alex transcript.' },
    { ts: '2026-12-14T09:10:00Z', who: 'you', text: 'draft it now' },
    { ts: '2026-12-14T09:12:00Z', who: 'orch', text: 'Draft is in /notes/tobi.md.' },
  ]);
  const d = deriveTopic(topic('hardware'), signals({ turns, todoTopic: id => id === 'T-13' ? 'hardware' : undefined }));
  assert.deepEqual(d.events.map(e => [e.who, e.text]), [['you', 'Write the doc for Tobi'], ['orch', 'Linked the Alex transcript.'], ['you', 'draft it now'], ['orch', 'Draft is in /notes/tobi.md.']]);
});

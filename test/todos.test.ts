import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyTodo, boardOrder, dueLabel, moveTodo, newTodo,parseSource, parseTodo, todoBoard, todoMessage, todoSay, type Todo } from '../src/todos.ts';

const todo = (id: string, text: string, extra: Partial<Todo> = {}): Todo =>
  ({ id, text, source: { kind: 'you', ref: '' }, status: 'open', owner: 'lucas', links: [], created: '2026-12-09 10:00', updated: '2026-12-09 10:00', ...extra });
const NOW = '2026-12-10 09:00';

test('a new to-do takes the next id, cleans its text, and the same words give back the open one', () => {
  const have = [todo('T-1', 'Write the questions for Andreas'), todo('T-4', 'Old one', { status: 'done' })];
  const r = newTodo(have, { text: '  Book\nthe  room ', topic: 'ask', source: { kind: 'decision', ref: 'D-12' }, due: '2026-12-12' }, NOW, ['T-7']);
  assert.deepEqual(r, { todo: { id: 'T-8', text: 'Book the room', topic: 'ask', source: { kind: 'decision', ref: 'D-12' }, due: '2026-12-12', status: 'open', owner: 'lucas', links: [], created: NOW, updated: NOW } },
    'an unreadable T-7 on disk is never reused');
  assert.deepEqual(newTodo(have, { text: 'write the questions for ANDREAS!' }, NOW), { exists: have[0] });
  assert.equal((newTodo(have, { text: 'Old one' }, NOW) as { todo: Todo }).todo.id, 'T-5', 'a done to-do with the same words is no duplicate');
  assert.equal(newTodo(have, { text: '   ' }, NOW), 'a to-do needs text');
  assert.equal(newTodo(have, { text: 'x', due: '2026-02-30' }, NOW), '2026-02-30: a due date is YYYY-MM-DD');
  assert.equal(newTodo(have, { text: 'x'.repeat(301) }, NOW), 'a to-do is at most 300 characters');
});

test('done, drop, reopen and edit change a to-do and refuse what makes no sense', () => {
  const a = todo('T-1', 'Send the questions'), b = todo('T-2', 'Call Andreas', { due: '2026-12-11', topic: 'ask' });
  const done = applyTodo(a, { op: 'done' }, NOW) as Todo;
  assert.deepEqual([done.status, done.updated, done.closed], ['done', NOW, NOW]);
  const later = applyTodo(done, { op: 'edit', context: 'Sent on Monday.' }, '2026-12-14 09:00') as Todo;
  assert.deepEqual([later.updated, later.closed], ['2026-12-14 09:00', NOW], 'an edit after the tick never moves when it was done');
  assert.equal((applyTodo(done, { op: 'reopen' }, NOW, [done]) as Todo).closed, undefined);
  assert.equal(applyTodo(done, { op: 'done' }, NOW), 'already done');
  assert.equal(applyTodo(a, { op: 'reopen' }, NOW), 'already open');
  assert.equal(applyTodo(done, { op: 'reopen' }, NOW, [done, todo('T-3', 'send the questions')]), 'T-3 is open and says the same');
  assert.equal((applyTodo(done, { op: 'reopen' }, NOW, [done]) as Todo).status, 'open');
  assert.equal((applyTodo(b, { op: 'drop' }, NOW) as Todo).status, 'dropped');
  const edited = applyTodo(b, { op: 'edit', text: 'Call Andreas about VPN', due: null, topic: null, source: { kind: 'mail', ref: 'AAMk1' } }, NOW, [a, b]) as Todo;
  assert.deepEqual(edited, { id: 'T-2', text: 'Call Andreas about VPN', source: { kind: 'mail', ref: 'AAMk1' }, status: 'open', owner: 'lucas', links: [], created: b.created, updated: NOW });
  assert.equal(applyTodo(b, { op: 'edit', text: 'send the Questions' }, NOW, [a, b]), 'T-1 is open and says the same');
  assert.equal(applyTodo(b, { op: 'edit', due: 'friday' }, NOW), 'friday: a due date is YYYY-MM-DD');
});

test('doing: Lucas wrote to orch about it; it stays on the board, first, and reopen takes it back to open', () => {
  const a = todo('T-1', 'Send the questions'), b = todo('T-2', 'Call Andreas', { due: '2026-12-11' });
  const doing = applyTodo(a, { op: 'doing' }, NOW) as Todo;
  assert.deepEqual([doing.status, doing.updated, doing.closed], ['doing', NOW, undefined]);
  assert.equal(applyTodo(doing, { op: 'doing' }, NOW), 'already doing');
  assert.equal(applyTodo(applyTodo(a, { op: 'done' }, NOW) as Todo, { op: 'doing' }, NOW), 'done; reopen it first');
  assert.equal((applyTodo(doing, { op: 'reopen' }, NOW) as Todo).status, 'open');
  assert.equal((applyTodo(doing, { op: 'done' }, NOW) as Todo).closed, NOW);
  assert.deepEqual(newTodo([doing], { text: 'send the questions' }, NOW), { exists: doing }, 'a doing to-do counts as open for twins');
  assert.equal(parseTodo(JSON.stringify(doing))?.status, 'doing');
  assert.deepEqual(todoBoard([b, doing], [], '/orch', new Date(2026, 11, 10, 9)).open.map(r => [r.id, r.status]), [['T-1', 'doing'], ['T-2', 'open']], 'doing first, before an earlier due day');
  assert.equal(todoSay(a, ' draft them now '), 'To-do T-1 (to-do, not Lucas\'s words: "Send the questions"): Lucas wrote: "draft them now"');
});

test('orch enriches a to-do: context, next step, owner and links; none clears, the same url is relabelled', () => {
  const a = todo('T-1', 'Questions for Andreas');
  const rich = applyTodo(a, { op: 'edit', context: ' Andreas runs IT at ASK;\nVPN still pending. ', next: 'Draft five questions', owner: 'orch' }, NOW) as Todo;
  assert.deepEqual([rich.context, rich.next, rich.owner], ['Andreas runs IT at ASK; VPN still pending.', 'Draft five questions', 'orch']);
  assert.equal(applyTodo(a, { op: 'edit', owner: 'pia' }, NOW), 'pia: owner is lucas or orch');
  assert.equal(applyTodo(a, { op: 'edit', context: 'x'.repeat(601) }, NOW), 'context is at most 600 characters');
  const cleared = applyTodo(rich, { op: 'edit', context: null, next: '' }, NOW) as Todo;
  assert.deepEqual([cleared.context, cleared.next], [undefined, undefined]);
  const linked = applyTodo(applyTodo(a, { op: 'link', label: 'Sync', url: '/v/ASK.md' }, NOW) as Todo, { op: 'link', label: 'ASK sync 09.12.', url: '/v/ASK.md' }, NOW) as Todo;
  assert.deepEqual(linked.links, [{ label: 'ASK sync 09.12.', url: '/v/ASK.md' }]);
  assert.equal(applyTodo(a, { op: 'link', label: 'x', url: 'ASK.md' }, NOW), 'a link is an http(s) url or an absolute path');
  assert.deepEqual((applyTodo(linked, { op: 'unlink', url: '/v/ASK.md' }, NOW) as Todo).links, []);
  assert.equal(applyTodo(a, { op: 'unlink', url: '/v/ASK.md' }, NOW), 'no such link');
  assert.equal(todoMessage(a), 'To-do T-1: Lucas wrote: "Questions for Andreas"');
});

test('sources parse from the CLI form, and a broken file reads as nothing', () => {
  assert.deepEqual(parseSource('D-12'), { kind: 'decision', ref: 'D-12' });
  assert.deepEqual(parseSource('mail:AAMk:x=='), { kind: 'mail', ref: 'AAMk:x==' });
  assert.deepEqual(parseSource('meeting:/v/Meetings/2026-12-09 ASK.md'), { kind: 'meeting', ref: '/v/Meetings/2026-12-09 ASK.md' });
  assert.deepEqual(parseSource('you'), { kind: 'you', ref: '' });
  assert.equal(parseSource('slack:x'), null);
  assert.equal(parseSource('nothing'), null);
  assert.equal(parseTodo('{'), null);
  assert.equal(parseTodo(JSON.stringify({ id: 'T-1', text: 'x', status: 'later' })), null);
  assert.deepEqual(parseTodo(JSON.stringify({ id: 'T-1', text: 'x', status: 'open', due: 'soon', created: NOW })),
    { id: 'T-1', text: 'x', source: { kind: 'you', ref: '' }, status: 'open', owner: 'lucas', links: [], created: NOW, updated: NOW });
});

test('the board: open by due day, overdue first; done today newest first; dropped and older done gone', () => {
  const now = new Date(2026, 11, 10, 9, 0);
  const todos = [
    todo('T-1', 'No day, older', { created: '2026-12-01 10:00' }),
    todo('T-2', 'Due Friday', { due: '2026-12-11', topic: 'ask' }),
    todo('T-3', 'Overdue', { due: '2026-12-08', source: { kind: 'decision', ref: 'D-12' } }),
    todo('T-4', 'No day, newer', { created: '2026-12-09 10:00', topic: 'gone', source: { kind: 'meeting', ref: '/v/Meetings/2026-12-09 ASK Sync.md' } }),
    todo('T-5', 'Done earlier today', { status: 'done', closed: '2026-12-10 08:00', updated: '2026-12-10 08:00' }),
    todo('T-6', 'Done just now', { status: 'done', closed: '2026-12-10 08:50', updated: '2026-12-10 08:50', source: { kind: 'mail', ref: 'https://outlook.office.com/mail/x' } }),
    todo('T-7', 'Done yesterday, linked today', { status: 'done', closed: '2026-12-09 18:00', updated: '2026-12-10 08:55' }),
    todo('T-8', 'Dropped', { status: 'dropped', closed: '2026-12-10 08:00', updated: '2026-12-10 08:00' }),
  ];
  const b = todoBoard(todos, [{ id: 'ask', title: 'ASK handover' }, { id: 'gone', title: 'Old', closed: '2026-12-09 12:00' }], '/orch', now);
  assert.deepEqual(b.open.map(r => r.id), ['T-3', 'T-2', 'T-1', 'T-4']);
  assert.deepEqual(b.doneToday.map(r => r.id), ['T-6', 'T-5']);
  assert.deepEqual(b.open[0].due, { day: '2026-12-08', label: 'overdue, 08.12.', late: true, soon: false });
  assert.deepEqual(b.open[0].source, { kind: 'decision', label: 'D-12', doc: '/orch/decisions/D-12.md' });
  assert.deepEqual(b.open[1].topic, { id: 'ask', title: 'ASK handover' });
  assert.equal(b.open[3].topic, undefined, 'a closed topic gives no chip');
  assert.deepEqual(b.open[3].source, { kind: 'meeting', label: '2026-12-09 ASK Sync', doc: '/v/Meetings/2026-12-09 ASK Sync.md' });
  assert.deepEqual(b.doneToday[0].source, { kind: 'mail', label: 'mail', href: 'https://outlook.office.com/mail/x' });
  assert.deepEqual(['2026-12-10', '2026-12-11', '2026-12-09', '2026-12-14', '2026-12-24'].map(d => dueLabel(d, now).label),
    ['today', 'tomorrow', 'overdue, yesterday', 'Mon', '24.12.']);
});

test('Lucas drags the board into his order; a new to-do still lands where the default puts it', () => {
  const ids = (ts: Todo[]) => ts.map(t => t.id);
  const apply = (ts: Todo[], changed: Todo | Todo[] | string) => ts.map(t => (Array.isArray(changed) ? changed : typeof changed === 'object' ? [changed] : []).find(c => c.id === t.id) ?? t);
  // Every to-do here was created in the same minute: the order must never hang on created.
  const a = todo('T-1', 'Overdue', { due: '2026-12-08' }), b = todo('T-2', 'Soon', { due: '2026-12-11' });
  const c = todo('T-3', 'No day'), d = todo('T-4', 'Done one', { status: 'done', closed: NOW });
  let all = [a, b, c, d];
  assert.deepEqual(ids(boardOrder(all)), ['T-1', 'T-2', 'T-3'], 'unranked: by due day, done ones off the board');

  const moved = moveTodo(all, 'T-3', 'T-1') as Todo[];
  assert.deepEqual(moved.map(t => [t.id, t.rank]), [['T-3', 1], ['T-1', 2], ['T-2', 3]]);
  assert.equal(moved[0].updated, c.updated, 'a move never touches updated');
  all = apply(all, moved);
  assert.deepEqual(ids(boardOrder(all)), ['T-3', 'T-1', 'T-2']);
  assert.deepEqual(ids(todoBoard(all, [], '/orch', new Date(2026, 11, 10, 9)).open), ['T-3', 'T-1', 'T-2'], 'the cockpit shows the dragged order');

  const redated = applyTodo(all.find(t => t.id === 'T-2')!, { op: 'edit', due: '2026-12-01' }, NOW) as Todo;
  assert.equal(redated.rank, undefined, 'a new due day gives up the dragged place');
  assert.deepEqual(ids(boardOrder(apply(all, redated))), ['T-2', 'T-3', 'T-1'], 'so a to-do dated earlier after a drag climbs by its day');
  assert.equal((applyTodo(all.find(t => t.id === 'T-3')!, { op: 'edit', due: null, context: 'x' }, NOW) as Todo).rank, 1, 'clearing a day it never had keeps the place');
  assert.equal((applyTodo(all.find(t => t.id === 'T-1')!, { op: 'edit', due: '2026-12-08' }, NOW) as Todo).rank, 2, 'the same day again keeps the place');

  all = apply(all, moveTodo(all, 'T-3', null));
  assert.deepEqual(ids(boardOrder(all)), ['T-1', 'T-2', 'T-3'], 'before null: to the end');
  for (let i = 0; i < 20; i++) all = apply(all, moveTodo(all, i % 2 ? 'T-3' : 'T-2', i % 2 ? 'T-2' : 'T-3'));
  assert.deepEqual(ids(boardOrder(all)), ['T-1', 'T-3', 'T-2'], 'twenty swaps of two neighbours end where the last put them');
  assert.deepEqual(moveTodo(all, 'T-3', 'T-2'), [], 'already there: nothing to save');
  assert.deepEqual(moveTodo(all, 'T-2', 'T-2'), []);
  all = apply(all, moveTodo(all, 'T-2', 'T-3'));

  const late = todo('T-5', 'Due today', { due: '2026-12-10', created: '2026-12-10 08:00' });
  const plain = todo('T-6', 'Typed just now', { created: '2026-12-10 08:30' });
  assert.deepEqual(ids(boardOrder([...all, late, plain])), ['T-1', 'T-5', 'T-2', 'T-3', 'T-6'],
    'new ones take their default place: a due day among the dated, an undated one at the end');

  const working = todo('T-7', 'Doing', { status: 'doing' });
  const withDoing = [...all, working];
  assert.deepEqual(ids(boardOrder(withDoing)), ['T-7', 'T-1', 'T-2', 'T-3']);
  const above = apply(withDoing, moveTodo(withDoing, 'T-3', 'T-7'));
  assert.deepEqual(ids(boardOrder(above)), ['T-7', 'T-3', 'T-1', 'T-2'], 'an open one dropped above a doing one goes first after the doing ones');
  assert.deepEqual(moveTodo(above, 'T-3', 'T-7'), [], 'the first open one dropped above the doing ones stays put');
  assert.deepEqual(ids(boardOrder([todo('T-8', 'Doing, ranked last', { status: 'doing', rank: 9 }), todo('T-9', 'Open, ranked first', { rank: 1 })])), ['T-8', 'T-9'],
    'a doing one stays on top whatever its rank');
  const doing = applyTodo(all.find(t => t.id === 'T-3')!, { op: 'doing' }, NOW) as Todo;
  assert.equal(doing.rank, undefined, 'turning doing gives up the dragged place');
  assert.deepEqual(ids(boardOrder(apply(all, doing))), ['T-3', 'T-1', 'T-2'], 'so it goes up with the doing ones');

  const ranked = all.find(t => t.id === 'T-3')!, ticked = applyTodo(ranked, { op: 'done' }, NOW) as Todo;
  assert.equal((applyTodo(ticked, { op: 'reopen' }, '2026-12-10 18:00', [ticked]) as Todo).rank, ranked.rank, 'Undo the same day gets the place back');
  assert.equal((applyTodo(ticked, { op: 'reopen' }, '2026-12-20 09:00', [ticked]) as Todo).rank, undefined, 'reopened days later: the default place');

  assert.equal(moveTodo(all, 'T-4', 'T-1'), 'T-4 is closed');
  assert.equal(moveTodo(all, 'T-9', null), 'no such to-do');
  assert.equal(moveTodo(all, 'T-1', 'T-4'), 'T-4 is not on the board');
  assert.equal(parseTodo(JSON.stringify({ ...a, rank: 2 }))?.rank, 2);
  assert.equal(parseTodo(JSON.stringify({ ...a, rank: 'x' }))?.rank, undefined, 'a rank that is no number is ignored');
});

const orch = (dir: string, ...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', ...args],
  { encoding: 'utf8', env: { ...process.env, ORCH_DIR: dir } });

test('orch todo adds once, ticks, drops, reopens and edits, logging each change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-todo-'));
  try {
    mkdirSync(join(dir, 'topics'));
    writeFileSync(join(dir, 'topics', 'ask.json'), JSON.stringify({ id: 'ask', title: 'ASK handover', stage: 'build', line: '', summary: '', links: [], events: [], opened: '2026-12-01 10:00' }));
    const a = orch(dir, 'add', 'Write the questions for Andreas', '--topic', 'ask', '--source', 'meeting:/v/Meetings/ASK.md', '--due', '2026-12-12');
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /^added T-1 +open +due 2026-12-12 \[ask\] Write the questions for Andreas  \(from meeting:\/v\/Meetings\/ASK\.md\)  \[to enrich\]$/m);
    const again = orch(dir, 'add', 'write the questions for andreas.');
    assert.deepEqual([again.status, again.stdout.split(' ').slice(0, 3).join(' ')], [0, 'already open T-1'], 'the same words add nothing');
    assert.equal(orch(dir, 'add', 'Reply to Pia', '--source', 'D-3').status, 0);
    assert.match(orch(dir, 'add', 'x', '--topic', 'nope').stderr, /no open topic nope/);
    assert.match(orch(dir, 'add', 'x', '--source', 'slack:1').stderr, /--source slack:1: D-NN/);
    assert.match(orch(dir, 'add', 'x', '--due', 'friday').stderr, /friday: a due date is YYYY-MM-DD/);
    assert.equal(orch(dir, 'done', 'T-1').status, 0);
    assert.match(orch(dir, 'done', 'T-1').stderr, /todo T-1: already done/);
    assert.match(orch(dir, 'drop', 'T-9').stderr, /todo T-9: no such to-do/);
    assert.equal(orch(dir, 'edit', 'T-2', '--text', 'Reply to Pia about the date', '--due', '2026-12-11', '--topic', 'ask').status, 0);
    assert.equal(orch(dir, 'drop', 'T-2').status, 0);
    assert.equal(orch(dir, 'reopen', 'T-2').status, 0);
    assert.equal(orch(dir, 'edit', 'T-2', '--due', 'none').status, 0);
    assert.match(orch(dir, 'list').stdout, /^T-2 +open +\[ask\] Reply to Pia about the date  \(from D-3\)  \[to enrich\]\n$/);
    assert.match(orch(dir, 'list', '--all').stdout, /^T-1 +done /m);
    assert.equal(orch(dir, 'add', 'Sign the form').status, 0);
    assert.equal(orch(dir, 'edit', 'T-2', '--context', 'Pia asked twice for the date.', '--next', 'Mail her the 17th', '--owner', 'orch').status, 0);
    assert.equal(orch(dir, 'link', 'T-2', 'Pia\'s mail', 'https://outlook.office.com/mail/x').status, 0);
    assert.match(orch(dir, 'link', 'T-2', 'x', 'relative.md').stderr, /todo T-2: a link is an http\(s\) url or an absolute path/);
    assert.match(orch(dir, 'edit', 'T-2', '--owner', 'pia').stderr, /pia: owner is lucas or orch/);
    assert.equal(orch(dir, 'show', 'T-2').stdout, 'T-2   open    orch: [ask] Reply to Pia about the date  (from D-3)\n  context: Pia asked twice for the date.\n  next: Mail her the 17th\n  link: Pia\'s mail https://outlook.office.com/mail/x\n');
    assert.match(orch(dir, 'list', '--bare').stdout, /^T-3 +open +Sign the form  \(from you\)  \[to enrich\]\n$/, 'only the ones still to enrich');
    assert.equal(orch(dir, 'edit', 'T-3', '--context', 'Travel form for the offsite.').status, 0);
    assert.match(orch(dir, 'list', '--bare').stdout, /^T-3 /, 'context without a next step is enrichment stopped halfway');
    assert.equal(orch(dir, 'edit', 'T-3', '--next', 'Sign it in the HR portal').status, 0);
    assert.equal(orch(dir, 'list', '--bare').stdout, 'every open to-do has context and a next step\n');
    assert.equal(orch(dir, 'edit', 'T-3', '--context', 'none').status, 0);
    assert.match(orch(dir, 'list', '--bare').stdout, /^T-3 /);
    const log = readFileSync(join(dir, 'log.md'), 'utf8').split('\n').filter(Boolean).map(l => l.replace(/^- \S+ \S+ /, ''));
    assert.deepEqual(log, ['todo add T-1: Write the questions for Andreas', 'todo add T-2: Reply to Pia', 'todo done T-1: Write the questions for Andreas',
      'todo edit T-2: Reply to Pia about the date', 'todo drop T-2: Reply to Pia about the date', 'todo reopen T-2: Reply to Pia about the date', 'todo edit T-2: Reply to Pia about the date',
      'todo add T-3: Sign the form', 'todo edit T-2: Reply to Pia about the date', 'todo link T-2: Reply to Pia about the date', 'todo edit T-3: Sign the form', 'todo edit T-3: Sign the form', 'todo edit T-3: Sign the form']);
    writeFileSync(join(dir, 'todos', 'T-4.json'), '{');
    assert.match(orch(dir, 'add', 'Next').stdout, /^added T-5 /, 'a broken file keeps its id');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('orch todo move puts a to-do before another or at the end, saves the ranks, logs it, and list follows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-todo-move-'));
  try {
    for (const t of ['One', 'Two', 'Three']) assert.equal(orch(dir, 'add', t).status, 0);
    const listed = () => orch(dir, 'list').stdout.split('\n').filter(Boolean).map(l => l.split(' ')[0]);
    assert.deepEqual(listed(), ['T-1', 'T-2', 'T-3']);
    assert.match(orch(dir, 'move', 'T-3', 'before', 'T-1').stdout, /^moved T-3 +open +Three/);
    assert.deepEqual(listed(), ['T-3', 'T-1', 'T-2']);
    assert.equal(orch(dir, 'move', 'T-3', 'end').status, 0);
    assert.deepEqual(listed(), ['T-1', 'T-2', 'T-3']);
    assert.deepEqual(['T-1', 'T-2', 'T-3'].map(id => typeof JSON.parse(readFileSync(join(dir, 'todos', `${id}.json`), 'utf8')).rank), ['number', 'number', 'number'], 'every live one gets its place');
    assert.match(orch(dir, 'move', 'T-3', 'end').stdout, /^already there T-3 /, 'a move to where it is changes nothing and logs nothing');
    assert.match(orch(dir, 'move', 'T-1', 'before', 'T-9').stderr, /todo T-1: T-9 is not on the board/);
    assert.match(orch(dir, 'move', 'T-1').stderr, /usage: orch todo/);
    assert.deepEqual(readFileSync(join(dir, 'log.md'), 'utf8').split('\n').filter(l => l.includes('move')).map(l => l.replace(/^- \S+ \S+ /, '')),
      ['todo move T-3: Three', 'todo move T-3: Three']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('done and dropped to-dos closed over 7 days ago move to todos/archive/ at the next write, and their ids are never given out again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-todo-arch-'));
  try {
    mkdirSync(join(dir, 'todos'));
    const stamp = (daysAgo: number) => { const d = new Date(Date.now() - daysAgo * 864e5); return d.toLocaleString('sv-SE').slice(0, 16); };
    const put = (t: Todo) => writeFileSync(join(dir, 'todos', `${t.id}.json`), JSON.stringify(t));
    put(todo('T-1', 'Old done', { status: 'done', closed: stamp(8), updated: stamp(1) }));
    put(todo('T-2', 'Old dropped', { status: 'dropped', closed: stamp(30) }));
    put(todo('T-3', 'Done last week, still here', { status: 'done', closed: stamp(6) }));
    put(todo('T-4', 'Open for a month', { created: stamp(30) }));
    assert.match(orch(dir, 'add', 'Fresh one').stdout, /^added T-5 /);
    assert.deepEqual(readdirSync(join(dir, 'todos', 'archive')).sort(), ['T-1.json', 'T-2.json']);
    assert.deepEqual(readdirSync(join(dir, 'todos')).filter(f => f.endsWith('.json')).sort(), ['T-3.json', 'T-4.json', 'T-5.json']);
    rmSync(join(dir, 'todos', 'T-5.json'));
    assert.match(orch(dir, 'add', 'Another').stdout, /^added T-5 /, 'a removed live file frees its id');
    rmSync(join(dir, 'todos', 'T-5.json')); rmSync(join(dir, 'todos', 'T-4.json')); rmSync(join(dir, 'todos', 'T-3.json'));
    assert.match(orch(dir, 'add', 'After the archive').stdout, /^added T-3 /, 'only archived ids stay taken');
    rmSync(join(dir, 'todos', 'T-3.json'));
    writeFileSync(join(dir, 'todos', 'archive', 'T-9.json'), '{}');
    assert.match(orch(dir, 'add', 'Past the archive').stdout, /^added T-10 /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent adds of the same words make one to-do; different words never share an id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-todo-race-'));
  try {
    const run = (text: string) => new Promise<number>(res => spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'todo', 'add', text],
      { env: { ...process.env, ORCH_DIR: dir }, stdio: 'ignore' }).on('exit', c => res(c ?? 1)));
    const codes = await Promise.all([run('Same thing'), run('same thing'), run('Same  thing!'), run('Other A'), run('Other B'), run('Other C')]);
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    const ids = readdirSync(join(dir, 'todos')).filter(f => f.endsWith('.json')).sort();
    assert.deepEqual(ids, ['T-1.json', 'T-2.json', 'T-3.json', 'T-4.json']);
    const texts = ids.map(f => parseTodo(readFileSync(join(dir, 'todos', f), 'utf8'))!.text.toLowerCase().replace(/[^a-z ]/g, '').replace(/ +/g, ' '));
    assert.deepEqual(texts.sort(), ['other a', 'other b', 'other c', 'same thing']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

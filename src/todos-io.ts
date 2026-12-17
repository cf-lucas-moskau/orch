// `orch todo`: the to-do ledger in todos/T-<n>.json (src/todos.ts). Every add, done, drop, reopen and edit is logged
// to log.md, from the CLI and from the cockpit alike. Writes go under the same lock directories as topics.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyTodo, bare, boardOrder, live, moveTodo, newTodo, parseSource, parseTodo, renderTodo, showSource, stale, validTodoId, type NewTodo, type Todo, type TodoOp } from './todos.ts';
import { loadTopics, lockIn, locked, lockedAsync } from './topics-io.ts';

export const todosDir = (root: string) => join(root, 'todos');
const archiveDir = (root: string) => join(todosDir(root), 'archive');
const named = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(f => /^T-\d+\.json$/.test(f)) : [];
const files = (root: string) => named(todosDir(root));
// Every id ever used, archived ones too, so a new to-do never takes one.
const taken = (root: string) => [...files(root), ...named(archiveDir(root))].map(f => f.slice(0, -5));
// Under the list lock: done or dropped to-dos past ARCHIVE_DAYS move to todos/archive/, so polls never read them.
function archive(root: string, todos: Todo[]): Todo[] {
  const now = new Date(), old = todos.filter(t => stale(t, now));
  if (old.length) mkdirSync(archiveDir(root), { recursive: true });
  for (const t of old) renameSync(join(todosDir(root), `${t.id}.json`), join(archiveDir(root), `${t.id}.json`));
  return todos.filter(t => !old.includes(t));
}
export function loadTodos(root: string): Todo[] {
  return files(root).flatMap(f => {
    try { const t = parseTodo(readFileSync(join(todosDir(root), f), 'utf8')); return t && `${t.id}.json` === f ? [t] : []; } catch { return []; }
  });
}
function save(root: string, t: Todo) {
  const file = join(todosDir(root), `${t.id}.json`);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, renderTodo(t));
  renameSync(tmp, file);
}

// One writer for the whole list at a time (todos/.list.lock): the list is short, and an add, an edit or a reopen
// each check every open to-do for the same words, so two of them side by side never make a duplicate or share an id.
const listLock = (root: string) => lockIn(todosDir(root), 'list');
const LIST = 'the to-do list';

export type Added = { todo: Todo; made: boolean };
// The same words as an open to-do give that one back, made false: housekeeping can add what it finds every hour.
const add = (root: string, n: NewTodo, now: string) => (): Added | string => {
  const r = newTodo(archive(root, loadTodos(root)), n, now, taken(root));
  if (typeof r === 'string') return r;
  if ('exists' in r) return { todo: r.exists, made: false };
  save(root, r.todo);
  return { todo: r.todo, made: true };
};
export const addTodo = (root: string, n: NewTodo, now: string) => locked(listLock(root), LIST, add(root, n, now));
export async function addTodoAsync(root: string, n: NewTodo, now: string): Promise<Added | string> {
  try { return await lockedAsync(listLock(root), LIST, add(root, n, now)); } catch (e) { return (e as Error).message; }
}

const change = (root: string, id: string, op: TodoOp, now: string) => (): Todo | string => {
  const all = archive(root, loadTodos(root)), t = all.find(x => x.id === id);
  if (!t) return 'no such to-do';
  const next = applyTodo(t, op, now, all);
  if (typeof next !== 'string') save(root, next);
  return next;
};
export const changeTodo = (root: string, id: string, op: TodoOp, now: string) => locked(listLock(root), LIST, change(root, id, op, now));
export async function changeTodoAsync(root: string, id: string, op: TodoOp, now: string): Promise<Todo | string> {
  try { return await lockedAsync(listLock(root), LIST, change(root, id, op, now)); } catch (e) { return (e as Error).message; }
}

// Dragged on the board: every rank the move changed is saved. moved false: it was there already, nothing written.
export type Moved = { todo: Todo; moved: boolean };
const move = (root: string, id: string, before: string | null) => (): Moved | string => {
  const all = archive(root, loadTodos(root)), r = moveTodo(all, id, before);
  if (typeof r === 'string') return r;
  for (const t of r) save(root, t);
  return { todo: all.find(t => t.id === id)!, moved: r.length > 0 };
};
export const moveTodoTo = (root: string, id: string, before: string | null) => locked(listLock(root), LIST, move(root, id, before));
export async function moveTodoAsync(root: string, id: string, before: string | null): Promise<Moved | string> {
  try { return await lockedAsync(listLock(root), LIST, move(root, id, before)); } catch (e) { return (e as Error).message; }
}

// The log line for a change: "todo done T-3: Send Andreas the questions".
export const todoLog = (verb: string, t: Pick<Todo, 'id' | 'text'>) => `todo ${verb} ${t.id}: ${t.text.length > 120 ? `${t.text.slice(0, 119)}…` : t.text}`;

const USAGE = `usage: orch todo add "<text>" [--topic <id>] [--source D-NN|mail:<id or link>|meeting:<path>|note:<path>|topic:<id>|you] [--due YYYY-MM-DD]
       orch todo done <T-n> | drop <T-n> | doing <T-n> | reopen <T-n>   (reopen: back to open, from doing too)
       orch todo edit <T-n> [--text "<text>"] [--topic <id>|none] [--due YYYY-MM-DD|none] [--source ...]
                            [--context "<what orch knows>"|none] [--next "<the step it proposes>"|none] [--owner lucas|orch]
       orch todo link <T-n> "<label>" <url|path> | unlink <T-n> <url|path>
       orch todo move <T-n> before <T-m> | end   (the board's order, as Lucas drags it on the cockpit)
       orch todo show <T-n>
       orch todo list [--all|--bare]   (in the board's order; --bare: open ones missing context or a next step, still to enrich)`;

function flags(args: string[], known: string[]) {
  const rest: string[] = [], got: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i].replace(/^--/, '');
    if (args[i].startsWith('--') && known.includes(k)) { got[k] = args[i + 1] ?? ''; i++; } else rest.push(args[i]);
  }
  return { rest, got };
}

const line = (t: Todo) => `${t.id.padEnd(5)} ${t.status.padEnd(7)} ${t.owner === 'orch' ? 'orch: ' : ''}${t.due ? `due ${t.due} ` : ''}${t.topic ? `[${t.topic}] ` : ''}${t.text}  (from ${showSource(t.source)})${bare(t) ? '  [to enrich]' : ''}`;
const detail = (t: Todo) => [line(t), ...(t.context ? [`  context: ${t.context}`] : []), ...(t.next ? [`  next: ${t.next}`] : []),
  ...t.links.map(l => `  link: ${l.label} ${l.url}`)].join('\n');

export function todo(root: string, [sub, ...args]: string[], io: { log: (m: string) => void; die: (m: string) => never; now: string }) {
  const { rest, got } = flags(args, ['topic', 'source', 'due', 'text', 'context', 'next', 'owner']);
  const source = got.source !== undefined ? parseSource(got.source) ?? io.die(`--source ${got.source}: D-NN, mail:<id>, meeting:<path>, note:<path>, topic:<id> or you`) : undefined;
  const topic = got.topic;
  if (topic && topic !== 'none' && !loadTopics(root).some(t => t.id === topic && !t.closed)) io.die(`no open topic ${topic} (orch topic list)`);
  if (sub === 'list') {
    const todos = loadTodos(root);
    const all = [...boardOrder(todos), ...todos.filter(t => !live(t)).sort((a, b) => a.created.localeCompare(b.created))]
      .filter(t => rest[0] === '--all' || (live(t) && (rest[0] !== '--bare' || bare(t))));
    if (!all.length) return console.log(rest[0] === '--all' ? 'no to-dos' : rest[0] === '--bare' ? 'every open to-do has context and a next step' : 'no open to-dos');
    for (const t of all) console.log(line(t));
    return;
  }
  if (sub === 'show') {
    const t = loadTodos(root).find(x => x.id === rest[0]) ?? io.die(`no to-do ${rest[0] ?? ''}`);
    return console.log(detail(t));
  }
  if (sub === 'add') {
    const r = addTodo(root, { text: rest.join(' '), ...(topic && topic !== 'none' ? { topic } : {}), ...(source ? { source } : {}), ...(got.due ? { due: got.due } : {}) }, io.now);
    if (typeof r === 'string') return io.die(`todo: ${r}`);
    if (r.made) io.log(todoLog('add', r.todo));
    return console.log(`${r.made ? 'added' : 'already open'} ${line(r.todo)}`);
  }
  const id = rest[0];
  if (sub === 'move' && id && validTodoId(id) && (rest[1] === 'end' || (rest[1] === 'before' && validTodoId(rest[2] ?? '')))) {
    const r = moveTodoTo(root, id, rest[1] === 'end' ? null : rest[2]);
    if (typeof r === 'string') return io.die(`todo ${id}: ${r}`);
    if (r.moved) io.log(todoLog('move', r.todo));
    return console.log(`${r.moved ? 'moved' : 'already there'} ${line(r.todo)}`);
  }
  if (!id || !validTodoId(id) || !['done', 'drop', 'doing', 'reopen', 'edit', 'link', 'unlink'].includes(sub)) return io.die(USAGE);
  // none clears a field.
  const field = (k: 'topic' | 'due' | 'context' | 'next') => got[k] === undefined ? {} : { [k]: got[k] === 'none' ? null : got[k] };
  const op: TodoOp = sub === 'edit'
    ? { op: 'edit', ...(got.text !== undefined ? { text: got.text } : {}), ...field('topic'), ...field('due'), ...field('context'), ...field('next'),
      ...(source ? { source } : {}), ...(got.owner !== undefined ? { owner: got.owner } : {}) }
    : sub === 'link' ? { op: 'link', label: rest[1] ?? '', url: rest.slice(2).join(' ') }
    : sub === 'unlink' ? { op: 'unlink', url: rest.slice(1).join(' ') }
    : { op: sub as 'done' | 'drop' | 'doing' | 'reopen' };
  const next = changeTodo(root, id, op, io.now);
  if (typeof next === 'string') return io.die(`todo ${id}: ${next}`);
  io.log(todoLog(sub, next));
  console.log(sub === 'edit' || sub === 'link' || sub === 'unlink' ? detail(next) : line(next));
}

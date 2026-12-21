// `orch topic`: the topic ledger in topics/<id>.json (src/topics.ts). new, move, close and reopen are logged to log.md;
// notes, links and fields are the topic's own record.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ask } from './now-io.ts';
import { parseNowConfig } from './now.ts';
import { applyOp, cleanModelTitle, parseTopic, placeWorker, renderTopic, TITLE_SYSTEM, titlePrompt, validTopicId, type Op, type Placement, type Topic, type TitleInput } from './topics.ts';

export const topicsDir = (root: string) => join(root, 'topics');
export function loadTopics(root: string): Topic[] {
  const dir = topicsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.json')).flatMap(f => {
    try { const t = parseTopic(readFileSync(join(dir, f), 'utf8')); return t && `${t.id}.json` === f ? [t] : []; } catch { return []; }
  });
}
function loadTopic(root: string, id: string): Topic | null {
  try { return parseTopic(readFileSync(join(topicsDir(root), `${id}.json`), 'utf8')); } catch { return null; }
}
// Written to a temporary name of this process's own and renamed, so a reader never sees half a file.
function saveTopic(root: string, t: Topic) {
  const file = join(topicsDir(root), `${t.id}.json`);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, renderTopic(t));
  renameSync(tmp, file);
}

// One writer per topic at a time: a lock directory (mkdir is atomic) held for the read, the change and the write, so
// a note orch adds and a close from the cockpit never overwrite each other. A lock left by a crashed writer is taken
// over after 30 s, and only under a second lock (`.<id>.break`) that re-checks the age: two writers that both saw the
// old lock can't both remove it, so the second never removes the fresh lock the first just took. Each lock holds its
// owner's token and is released only by that owner.
const STALE_MS = 30_000;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const age = (p: string) => { try { return Date.now() - statSync(p).mtimeMs; } catch { return -1; } };
// One try: the owner token if the lock was taken, else null (held, or a stale one was just cleared: try again).
export function tryLock(lock: string): string | null {
  const token = `${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), token);
    return token;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  if (age(lock) > STALE_MS) {
    const brk = `${lock.slice(0, -'.lock'.length)}.break`;
    // A breaker that crashed inside its few lines is cleared after twice the stale time.
    if (age(brk) > 2 * STALE_MS) rmSync(brk, { recursive: true, force: true });
    try {
      mkdirSync(brk);
      try { if (age(lock) > STALE_MS) rmSync(lock, { recursive: true, force: true }); } finally { rmSync(brk, { recursive: true, force: true }); }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  return null;
}
function unlock(lock: string, token: string) {
  let owner = '';
  try { owner = readFileSync(join(lock, 'owner'), 'utf8'); } catch { /* taken over, or gone */ }
  if (owner === token) rmSync(lock, { recursive: true, force: true });
}
// The lock of one record in dir: dir/.<id>.lock. what names it in errors ("topic ask", "to-do T-3").
export const lockIn = (dir: string, id: string) => { mkdirSync(dir, { recursive: true }); return join(dir, `.${id}.lock`); };

// The CLI waits up to 10 s; it is its own process, so blocking it stops nothing else.
export function locked<T>(lock: string, what: string, fn: () => T): T {
  let token: string | null;
  for (const start = Date.now(); !(token = tryLock(lock));) {
    if (Date.now() - start > 10_000) throw new Error(`${what} stayed locked for 10 s`);
    sleepSync(10 + Math.random() * 30);
  }
  try { return fn(); } finally { unlock(lock, token); }
}
// The cockpit server never blocks its event loop on a lock: it retries on timers for up to waitMs, then says busy.
export async function lockedAsync<T>(lock: string, what: string, fn: () => T, waitMs = 2000): Promise<T> {
  let token: string | null;
  for (const start = Date.now(); !(token = tryLock(lock));) {
    if (Date.now() - start > waitMs) throw new Error(`${what} is busy (another write holds it); try again`);
    await new Promise(r => setTimeout(r, 15 + Math.random() * 35));
  }
  try { return fn(); } finally { unlock(lock, token); }
}

// Read, change and write one topic under its lock: the new topic, or why not.
// A ticket title from the model the Now line uses; null when it is off, fails or answers with something that is no title.
export async function haikuTitle(root: string, input: TitleInput, ms = 20_000): Promise<string | null> {
  let local = '';
  try { local = readFileSync(join(root, 'local.md'), 'utf8'); } catch { /* no overrides */ }
  const cfg = parseNowConfig(local, process.env.ORCH_NOW);
  if (cfg.backend === 'off') return null;
  try { return cleanModelTitle(await ask(cfg, TITLE_SYSTEM, titlePrompt(input), ms)); } catch { return null; }
}
// Retitle one topic from its own words, line and summary; the old title is kept as `asked` when nothing else is.
// The new title, or null when the topic stayed as it was.
export async function retitleTopic(root: string, id: string, now: string, ms?: number, force = false): Promise<string | null> {
  const t = loadTopic(root, id);
  if (!t || (t.titleBy === 'hand' && !force)) return null;
  const title = await haikuTitle(root, { asked: t.asked || t.title, line: t.line, summary: t.summary }, ms);
  if (!title) return null;
  const next = await changeTopicAsync(root, id, { op: 'retitle', title, from: t.title, force }, now, 10_000);
  return typeof next === 'string' ? null : next.title;
}

const change = (root: string, id: string, op: Op, now: string) => () => {
  // A file that is there but does not parse is never overwritten by a new topic.
  if (op.op === 'new' && existsSync(join(topicsDir(root), `${id}.json`))) return `topic ${id} exists already`;
  const next = applyOp(loadTopic(root, id), op, now);
  if (typeof next !== 'string') saveTopic(root, next);
  return next;
};
export function changeTopic(root: string, id: string, op: Op, now: string): Topic | string {
  return locked(lockIn(topicsDir(root), id), `topic ${id}`, change(root, id, op, now));
}
// The same for the server: a busy lock comes back as the reason, never as a wait on the event loop.
export async function changeTopicAsync(root: string, id: string, op: Op, now: string, waitMs?: number): Promise<Topic | string> {
  try { return await lockedAsync(lockIn(topicsDir(root), id), `topic ${id}`, change(root, id, op, now), waitMs); } catch (e) { return (e as Error).message; }
}

// The topic a new worker joins (placeWorker), made when none fits. A concurrent dispatch that made the same topic
// first wins: the topics are read again and the worker joins what is there. seen: the topics and the ids of every
// topic file (readable or not) as first read; a test passes an older read to stand for the race.
export type Attached = Exclude<Placement, string>;
const snapshot = (root: string) => ({
  topics: loadTopics(root),
  ids: existsSync(topicsDir(root)) ? readdirSync(topicsDir(root)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [],
});
export function attachTopic(root: string, w: { names: string[]; repo: string; task: string; routine?: string }, given: string | undefined, now: string,
  seen: { topics: Topic[]; ids: string[] } = snapshot(root)): Attached | string {
  let last = '';
  for (let i = 0; i < 3; i++, seen = snapshot(root)) {
    const placed = placeWorker(seen.topics, w, given, seen.ids);
    if (typeof placed === 'string' || placed.how !== 'new') return placed;
    const made = changeTopic(root, placed.id, { op: 'new', id: placed.id, title: placed.title, asked: placed.title, match: placed.match, auto: true }, now);
    if (typeof made !== 'string') return placed;
    if (!/exists already/.test(made)) return `topic ${placed.id}: ${made}`;
    last = made;
  }
  return last;
}

const USAGE = `usage: orch topic new <id> "<what it is about>" [--match name,repo,...]   (titled by Haiku)
       orch topic retitle --all [--force] | <id>
       orch topic move <id> <new|plan|build|check|you|shipped> [--who you]
       orch topic note <id> "<text>" [--who you|orch|<worker>] [--at "YYYY-MM-DD HH:MM"] [--ref <url|path>]
       orch topic link <id> "<label>" <url|path>
       orch topic set <id> title|line|summary "<text>"
       orch topic match <id> <worker|repo|routine|idea> ...
       orch topic close <id> | reopen <id>
       orch topic list [--all]`;

// Flags out of the arguments: --name value.
function flags(args: string[], known: string[]) {
  const rest: string[] = [], got: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i].replace(/^--/, '');
    if (args[i].startsWith('--') && known.includes(k)) { got[k] = args[i + 1] ?? ''; i++; } else rest.push(args[i]);
  }
  return { rest, got };
}

export async function topic(root: string, [sub, id, ...args]: string[], io: { log: (m: string) => void; die: (m: string) => never; now: string }) {
  if (sub === 'list') {
    const all = loadTopics(root).filter(t => id === '--all' || !t.closed).sort((a, b) => a.id.localeCompare(b.id));
    if (!all.length) return console.log('no topics');
    for (const t of all) console.log(`${t.id.padEnd(16)} ${t.closed ? `closed ${t.closed}` : t.stage.padEnd(8)}  ${t.title}${t.line ? ` · ${t.line}` : ''}`);
    return;
  }
  if (sub === 'retitle' && id === '--all') {
    const force = args.includes('--force');
    for (const t of loadTopics(root).filter(x => !x.closed).sort((a, b) => a.id.localeCompare(b.id))) {
      if (t.titleBy === 'hand' && !force) { console.log(`${t.id.padEnd(16)} kept (set by hand): ${t.title}`); continue; }
      const title = await retitleTopic(root, t.id, io.now, undefined, force);
      console.log(`${t.id.padEnd(16)} ${title ? `${t.title} -> ${title}` : `unchanged: ${t.title}`}`);
    }
    return;
  }
  if (!sub || !id || !validTopicId(id)) io.die(USAGE);
  const { rest, got } = flags(args, ['who', 'at', 'ref', 'match']);
  const text = rest.join(' ');
  if (sub === 'retitle') {
    const title = await retitleTopic(root, id, io.now, undefined, true);
    return console.log(title ? `${id}: ${title}` : `${id}: unchanged (no topic, or no title from the model)`);
  }
  const titled = sub === 'new' && text ? await haikuTitle(root, { asked: text }) : null;
  const op: Op | null =
    sub === 'new' ? { op: 'new', id, title: titled ?? text, asked: text, ...(got.match ? { match: got.match.split(',').map(s => s.trim()).filter(Boolean) } : {}) }
    : sub === 'move' ? { op: 'move', stage: rest[0] ?? '', who: got.who }
    : sub === 'note' ? { op: 'note', text, who: got.who, at: got.at, ref: got.ref }
    : sub === 'link' ? { op: 'link', label: rest[0] ?? '', url: rest.slice(1).join(' ') }
    : sub === 'set' ? { op: 'set', field: rest[0] ?? '', text: rest.slice(1).join(' ') }
    : sub === 'match' ? { op: 'match', names: rest }
    : sub === 'close' ? { op: 'close' } : sub === 'reopen' ? { op: 'reopen' } : null;
  if (!op) return io.die(USAGE);
  if (op.op === 'note' && op.at && !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(op.at)) io.die('--at takes "YYYY-MM-DD HH:MM"');
  const next = changeTopic(root, id, op, io.now);
  if (typeof next === 'string') return io.die(`topic ${id}: ${next}`);
  if (['new', 'move', 'close', 'reopen'].includes(op.op))
    io.log(`topic ${sub} ${id}${op.op === 'move' ? ` ${next.stage}` : ''}${op.op === 'new' ? `: ${next.title}` : ''}`);
  console.log(`${id}: ${next.closed ? `closed ${next.closed}` : next.stage} · ${next.title}`);
}

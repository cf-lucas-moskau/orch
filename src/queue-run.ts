// The cockpit (the decision queue page): npm run -s queue. Serves on 127.0.0.1 and the tailnet address only
// (ORCH_QUEUE_PORT, default 7390). It only reads the ledger; an answer goes to orch's own pane through `orch steer`,
// which logs it to log.md, and a topic's × and Reopen go through `orch topic`, which writes the topic and logs.
// Tailnet requests need a token cookie (secrets/queue-token), set by a one-time login link printed to stdout; localhost needs none.
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, constants as fsConstants, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns';
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from 'node:http';
import { get as httpsGet } from 'node:https';
import { homedir, networkInterfaces } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import type { FeedEvent } from './board.ts';
import type { Worker } from './dispatch.ts';
import type { Idea } from './ideas.ts';
import { artProgress, BODIES, type Targets } from './art.ts';
import { buildQueue, checkAnswer, heldCodexBlocks, openedPrs, type Item, type Ledger } from './queue.ts';
import { orchPane, parseRoutine, type Routine, type RoutineState } from './routines.ts';
import { access, cockpitRev, inFolder, localStamp, manifest, tailnetLookup, tailscaleSelf, probeAllowed, quietEvents, requestOrigins, routineResult, routineRows, sameOrigin, seats, topicFiles, unsorted, workerCards, workerNow, workersBar } from './cockpit.ts';
import { iconPng, ICONS } from './icons.ts';
import { askTopic, decisionOf, topicBoard, topicMessage, workerTopics, type Signals } from './topics.ts';
import { changeTopicAsync, loadTopics, retitleTopic } from './topics-io.ts';
import { live, todoBoard, todoMessage, todoSay, validTodoId, type TodoRow } from './todos.ts';
import { feedTurns, todoThread, type Turn } from './tags.ts';
import { addTodoAsync, changeTodoAsync, loadTodos, moveTodoAsync, todoLog } from './todos-io.ts';
import { claim, newTopicFrom, parseEntry, parseTarget, talkMessage, talkRows, turns, working, type Entry, type Target } from './talk.ts';
import { readTail, type Tail } from './transcript-io.ts';
import { addCalls, callsOf, imageCandidates, inside, isCall, isMark, jsonLines, lane, newestCodexCall, newIndex, pulseOf, type CallIndex, type Lane, type Mark, type ToolCall } from './progress.ts';
import { entryOf, laneNow, NOW_MS, parseNowConfig, usage as nowUsage, workerId } from './now.ts';
import { loadCache as loadNow, nowRound } from './now-io.ts';
import { parseCap } from './dispatch.ts';
import type { Account, AccountsState } from './accounts.ts';

const root = process.env.ORCH_DIR ?? join(import.meta.dirname, '..');
const port = Number(process.env.ORCH_QUEUE_PORT ?? 7390);
const read = (p: string, fallback = '') => { try { return readFileSync(join(root, p), 'utf8'); } catch { return fallback; } };
const list = (dir: string) => { try { return readdirSync(join(root, dir)); } catch { return []; } };
const json = <T>(p: string, fallback: T): T => { try { return JSON.parse(read(p)) as T; } catch { return fallback; } };
const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return null; } };
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|mp4|webm|mov)$/i;

// The last two days, and every day since the oldest running worker started, so a question left unanswered for days stays.
// Only running workers' events and orch's own are kept: the queue reads the first, the quiet events the second.
function feed(workers: Worker[]): FeedEvent[] {
  const running = workers.filter(w => w.status === 'running');
  const sids = new Set(running.map(w => w.sid).filter(Boolean)), trees = new Set(running.map(w => w.worktree));
  const files = list('feed').filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort();
  const since = running.map(w => (w.started ?? '').slice(0, 10)).filter(Boolean).sort()[0] ?? '9999';
  const roots = rootsOf();
  const out: FeedEvent[] = [];
  for (const f of files.filter((f, i) => i >= files.length - 2 || f.slice(0, 10) >= since))
    for (const e of feedFile(f)) if (sids.has(e.sid) || trees.has(e.cwd) || inFolder(e.cwd, roots) || (!!orchSid && e.sid === orchSid)) out.push(e);
  return out;
}
const rootsOf = () => { try { return [root, realpathSync(root)]; } catch { return [root]; } };

// orch's own turns (src/tags.ts) from the day the oldest open topic or live to-do began, at most TURN_DAYS back: the
// topics' timelines and the to-dos' threads come from them. Only orch's session counts (its id as herdr shows it), not
// every session started in this folder: another session's prompts never show as Lucas's or orch's words. Its own cache
// keeps only those prompts and replies, per day, and lets go of the days that fell out of the window.
const TURN_DAYS = 14;
const turnFiles: FeedCache = new Map();
let turnSid = '';
const TURN_EVENTS = new Set(['UserPromptSubmit', 'Stop', 'StopFailure']);
function orchTurns(since: string): Turn[] {
  const sid = orchSid || process.env.ORCH_SID || '';
  if (sid !== turnSid) { turnSid = sid; turnFiles.clear(); }
  if (!sid) return [];
  const floor = new Date(Date.now() - TURN_DAYS * 864e5).toISOString().slice(0, 10);
  const from = since > floor ? since : floor;
  const days = list('feed').filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f) && f.slice(0, 10) >= from).sort();
  for (const k of turnFiles.keys()) if (!days.includes(k)) turnFiles.delete(k);
  return feedTurns(days.flatMap(f => readFeed(turnFiles, f, e => e.sid === sid && TURN_EVENTS.has(e.event), sid)));
}

// Every session's hook appends to feed/<date>.jsonl many times a minute. Each file is parsed once and then only its
// new bytes (a partial last line waits for the rest); a file that shrank or was replaced is read again from the start.
// keep: which events the cache holds; mark: a string every kept line contains, so the others are never parsed.
type FeedCache = Map<string, { ino: number; size: number; rest: Buffer; events: FeedEvent[] }>;
const feedFiles: FeedCache = new Map();
const feedFile = (f: string) => readFeed(feedFiles, f, () => true);
function readFeed(cache: FeedCache, f: string, keep: (e: FeedEvent) => boolean, mark = '', dir = 'feed'): FeedEvent[] {
  const p = join(root, dir, f);
  let s: ReturnType<typeof statSync>;
  try { s = statSync(p); } catch { cache.delete(f); return []; }
  let c = cache.get(f);
  if (!c || c.ino !== s.ino || s.size < c.size) cache.set(f, c = { ino: s.ino, size: 0, rest: Buffer.alloc(0), events: [] });
  if (s.size > c.size) {
    const fd = openSync(p, 'r');
    try {
      const buf = Buffer.alloc(s.size - c.size);
      const n = readSync(fd, buf, 0, buf.length, c.size);
      c.size += n;
      // Cut at the last newline byte, so a line (or a character) split across two reads is parsed whole.
      const all = Buffer.concat([c.rest, buf.subarray(0, n)]), end = all.lastIndexOf(0x0a) + 1;
      c.rest = Buffer.from(all.subarray(end));
      const lines = all.subarray(0, end).toString('utf8').split('\n');
      for (const line of lines) {
        if (mark && !line.includes(mark)) continue;
        try {
          const e = JSON.parse(line);
          if (e?.sid && e?.event) { const ev = { ...e, msg: e.msg ?? '', prompt: e.prompt ?? '', cwd: e.cwd ?? '' }; if (keep(ev)) c.events.push(ev); }
        } catch { /* not an event */ }
      }
    } finally { closeSync(fd); }
  }
  for (const k of cache.keys()) if (!existsSync(join(root, dir, k))) cache.delete(k);
  return c.events;
}

// The heartbeat (feed/tools/<date>.jsonl, a line per tool call of every session): the last two days and every day
// since the oldest running worker started, read like the feed, once and then only new bytes.
// Each file's events are indexed once as they arrive (src/progress.ts addCalls); a file that was replaced or left the
// window rebuilds the index.
const toolFiles: FeedCache = new Map();
let toolIdx = newIndex();
const indexed = new Map<string, { events: unknown[]; n: number }>();
function toolIndex(workers: Worker[]): CallIndex {
  const files = list(join('feed', 'tools')).filter(f => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort();
  const since = workers.filter(w => w.status === 'running').map(w => (w.started ?? '').slice(0, 10)).filter(Boolean).sort()[0] ?? '9999';
  const days = files.filter((f, i) => i >= files.length - 2 || f.slice(0, 10) >= since);
  for (const k of toolFiles.keys()) if (!days.includes(k)) toolFiles.delete(k);
  const now = days.map(f => [f, readFeed(toolFiles, f, isCall, '"PostToolUse"', join('feed', 'tools')) as unknown as ToolCall[]] as const);
  if ([...indexed.keys()].some(f => !days.includes(f)) || now.some(([f, evs]) => indexed.has(f) && indexed.get(f)!.events !== evs)) {
    toolIdx = newIndex(); indexed.clear();
  }
  for (const [f, evs] of now) {
    const n = indexed.get(f)?.n ?? 0;
    if (evs.length > n) addCalls(toolIdx, evs.slice(n));
    indexed.set(f, { events: evs, n: evs.length });
  }
  return toolIdx;
}
// What clears an approved Codex permission prompt (src/queue.ts): herdr's pane states, and each running worker's newest
// Codex call from the live cards' index. A heartbeat that cannot be read clears nothing and never stops an answer.
function codexSignals(workers: Worker[], idx?: CallIndex): Pick<Ledger, 'codexCalls' | 'panes'> {
  const panes = livePanes ? Object.fromEntries(livePanes) : undefined;
  try {
    const i = idx ?? toolIndex(workers);
    return { panes, codexCalls: Object.fromEntries(workers.filter(w => w.status === 'running').map(w => [w.name, newestCodexCall(i, w)])) };
  } catch (e) {
    console.error(`heartbeat: ${(e as Error).message}`);
    return { panes };
  }
}
const startedMs = (w: Worker) => { const t = new Date((w.started ?? '').replace(' ', 'T')).getTime(); return isNaN(t) ? 0 : t; };
const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
// The one place a running worker's live state is put together (src/progress.ts lane): its calls, its own marks since
// it started, the images it named that still exist inside its worktree (by the real path, so a symlink can't lead
// out), newest first. A worker whose inputs break its lane shows no card; the cockpit goes on.
function lanes(workers: Worker[], idx: CallIndex, now: number): Record<string, Lane> {
  const out: Record<string, Lane> = {};
  const said = loadNow(root);
  for (const w of workers.filter(x => x.status === 'running')) {
    try {
      const mine = callsOf(idx, w, startedMs(w));
      const marks = jsonLines<Mark>(read(join('progress', `${w.name}.jsonl`)), isMark);
      const tree = real(w.worktree);
      const images = tree ? imageCandidates(mine, w.worktree).slice(0, 200).flatMap(p => {
        const r = real(p);
        const t = r && inside(r, tree) && MEDIA_EXT.test(r) ? mtime(r) : null;
        return t === null ? [] : [{ p: r!, t }];
      }).sort((a, b) => b.t - a.t).map(x => x.p) : [];
      out[w.name] = lane(w, { calls: mine, marks, images: [...new Set(images)], status: livePanes?.get(w.pane), since: startedMs(w), now: laneNow(entryOf(said, w.name, workerId(w))) }, now);
    } catch (e) { console.error(`lane ${w.name}: ${(e as Error).message}`); }
  }
  return out;
}

// The Now line (src/now.ts): every ORCH_NOW_TICK_MS this process looks for running workers that are due and asks the
// model local.md names (ORCH_NOW overrides it) about each, in the background; the answers land in progress/now.json,
// which the fingerprint already watches. A round never blocks a request.
const nowConfig = () => parseNowConfig(read('local.md'), process.env.ORCH_NOW);
const NOW_GAP = Number(process.env.ORCH_NOW_MS ?? NOW_MS);
// It runs from a timer, so whatever it throws (a heartbeat file rotated between its stat and its open) is caught and
// logged here: the next tick tries again, the page never goes down for it.
function nowTick() {
  try {
    const cfg = nowConfig();
    if (cfg.backend === 'off') return;
    const workers = json<Worker[]>('workers.json', []), idx = toolIndex(workers), at = Date.now();
    const laneOf = lanes(workers, idx, at);
    const due = workers.filter(w => w.status === 'running' && laneOf[w.name])
      .map(w => ({ name: w.name, id: workerId(w), pane: w.pane, lane: laneOf[w.name], calls: callsOf(idx, w, startedMs(w)) }));
    const running = () => json<Worker[]>('workers.json', []).filter(w => w.status === 'running').map(w => w.name);
    void nowRound(root, cfg, due, running, Date.now, NOW_GAP).catch(e => console.error(`now: ${(e as Error).message}`));
  } catch (e) { console.error(`now tick: ${(e as Error).message}`); }
}

// Never loadIdeas: it migrates and writes. This page only reads.
function ideas(): { ideas: Idea[]; files: Record<string, string[]> } {
  const all = list('ideas').filter(f => /^I-\d+\.json$/.test(f)).map(f => json<Idea | null>(join('ideas', f), null)).filter((i): i is Idea => !!i?.id);
  const files: Record<string, string[]> = {};
  for (const i of all) {
    const found = ['progress', 'inbox'].flatMap(d => list(join('ideas', d, i.id)).filter(f => MEDIA_EXT.test(f)).map(f => join(root, 'ideas', d, i.id, f)));
    // A file can vanish between the listing and the stat (an idea closing deletes its inbox).
    files[i.id] = found.map(p => ({ p, t: mtime(p) })).filter((x): x is { p: string; t: number } => x.t !== null).sort((a, b) => a.t - b.t).map(x => x.p);
  }
  return { ideas: all, files };
}

// GitHub's PR states, refreshed in the background every minute and never asked for in a request.
const prStates: Record<string, string> = {};
let prRefreshing = false;
async function refreshPrs() {
  if (prRefreshing) return;
  prRefreshing = true;
  try {
    const opened = openedPrs(read('log.md'));
    const urls = json<Worker[]>('workers.json', []).filter(w => w.status === 'running').map(w => opened.get(w.name)?.url).filter((u): u is string => !!u);
    await Promise.all(urls.filter(u => !['MERGED', 'CLOSED'].includes(prStates[u] ?? '')).map(async u => {
      const r = await run('gh', ['pr', 'view', u, '--json', 'state', '-q', '.state'], 15_000);
      // A failed lookup leaves the state unknown, which shows the PR.
      prStates[u] = r.code === 0 ? r.out.trim() : prStates[u] ?? '';
    }));
  } finally { prRefreshing = false; }
}

// Citizen art progress (the Art tab): the live atlases' item keys, refreshed in the background every 5 minutes, against
// evrloot-next's targets.json. A body whose index fails keeps its last good keys; never read is undefined.
const ART_LIVE = process.env.ORCH_ART_LIVE ?? 'https://api.runforit.io/anim';
const ART_TARGETS = process.env.ORCH_ART_TARGETS ?? join(homedir(), 'code/evrloot-next/data/citizen/targets.json');
const artLive: Record<string, string[] | undefined> = {};
let artAt = '';
async function refreshArt() {
  await Promise.all(BODIES.map(async b => {
    try {
      const r = await fetch(`${ART_LIVE}/${b}-8-512/index.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return;
      const items = (await r.json() as { items?: Record<string, unknown> }).items ?? {};
      artLive[b] = Object.keys(items);
    } catch { /* keep the last good keys */ }
  }));
  artAt = new Date().toISOString();
  // One line per change of the live totals, so the tab can show the pace.
  const totals = Object.fromEntries(BODIES.map(b => [b, artLive[b]?.length ?? null]));
  const hist = json<{ at: string; live: Record<string, number | null> }[]>('art-history.json', []);
  if (JSON.stringify(hist.at(-1)?.live) !== JSON.stringify(totals)) {
    hist.push({ at: artAt, live: totals });
    writeFileSync(join(root, 'art-history.json'), `${JSON.stringify(hist.slice(-2000))}\n`);
  }
}
function art() {
  let targets: Targets = {}, generated = '', targetsOk = false;
  try {
    const t = JSON.parse(readFileSync(ART_TARGETS, 'utf8')) as Targets & { generated?: string };
    generated = String(t.generated ?? '');
    delete (t as { generated?: string }).generated;
    targets = t; targetsOk = true;
  } catch { /* not written yet */ }
  const history = json<{ at: string; live: Record<string, number | null> }[]>('art-history.json', []);
  return { bodies: artProgress(targets, artLive), targetsOk, generated, liveAt: artAt, history: history.slice(-500) };
}

// The files and links the last build named; /media and /doc serve only these, /api/frame probes only these urls.
// lane: a live card's pictures, each with its worker's worktree; checked again on every request (laneFile).
let allowed: { media: Set<string>; docs: Set<string>; urls: Set<string>; lane: Map<string, string> } | null = null;
function ledger(): Ledger {
  const id = ideas();
  const workers = json<Worker[]>('workers.json', []);
  return {
    root, ...codexSignals(workers),
    decisions: list('decisions').filter(f => /^D-\d+\.md$/.test(f)).map(f => ({ id: f.slice(0, -3), md: read(join('decisions', f)) })),
    workers, feed: feed(workers), ideas: id.ideas, ideaFiles: id.files, log: read('log.md'), prStates,
  };
}
const present = (i: Item) => ({ ...i, media: i.media.filter(p => existsSync(p)), docs: i.docs.filter(p => existsSync(p)) });
function queue(): Item[] {
  return buildQueue(ledger()).map(present);
}

function routines(): Routine[] {
  return list('routines').filter(f => f.endsWith('.md') && f !== 'README.md').flatMap(f => {
    const r = parseRoutine(read(join('routines', f)), f.slice(0, -3));
    return r ? [r] : [];
  });
}

// What the cockpit is built from, as one string: the size and mtime of every ledger file it reads, herdr's panes,
// GitHub's PR states, the outbox and a 10-minute clock (the quiet window and the next routine move with time). The
// same fingerprint serves the last build, so a poll that brings nothing new costs a few hundred stats.
function fingerprint(): string {
  const st = (p: string) => { try { const s = statSync(join(root, p)); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } };
  const parts: string[] = ['workers.json', 'log.md', 'local.md', 'policies.md', 'routines/state.json', 'accounts/state.json', 'accounts/config.json'].map(st);
  for (const d of ['decisions', 'topics', 'routines', 'notes', 'ideas', 'ideas/progress', 'ideas/inbox', 'progress'])
    for (const f of list(d)) parts.push(`${d}/${f}=${st(join(d, f))}`);
  // Only live to-do files: not todos/archive/, not the list's lock.
  for (const f of list('todos').filter(f => /^T-\d+\.json$/.test(f))) parts.push(`todos/${f}=${st(join('todos', f))}`);
  // From the feed only what the page shows: each running worker's newest event (its question, what it last said, its
  // screenshots) and orch's own turns (the quiet events). Other sessions' hooks write there all the time; they don't count.
  const workers = json<Worker[]>('workers.json', []), ev = feed(workers), roots = rootsOf();
  const newest = new Map<string, string>();
  for (const e of ev) { const k = inFolder(e.cwd, roots) || e.sid === orchSid ? `orch:${e.sid}` : e.sid || e.cwd; if ((newest.get(k) ?? '') < e.ts) newest.set(k, e.ts); }
  parts.push(JSON.stringify([...newest].sort()));
  // Running workers' heartbeat each (count, newest call, quiet past the stall threshold), so their live cards move;
  // other sessions' calls change nothing.
  const idx = toolIndex(workers), at = Date.now();
  parts.push(JSON.stringify(workers.filter(w => w.status === 'running').map(w => pulseOf(idx, w, at))));
  // A Codex prompt leaving its hold becomes a call without any file changing.
  parts.push(JSON.stringify(heldCodexBlocks(workers, ev, at, codexSignals(workers, idx))));
  parts.push(JSON.stringify([...(livePanes ?? [])]), JSON.stringify(prStates), activeOrg ?? '', String(outboxStamp), String(Math.floor(Date.now() / 600_000)));
  return parts.join('|');
}
let built: { fp: string; value: ReturnType<typeof build> } | null = null, builds = 0;
function cockpit() {
  const fp = fingerprint();
  if (built?.fp !== fp) { built = { fp, value: build() }; builds++; }
  return built.value;
}

// Everything the cockpit shows, built from the ledger.
function build() {
  const l = ledger();
  const items = buildQueue(l).map(present);
  const now = new Date();
  const state = json<Record<string, RoutineState>>('routines/state.json', {});
  const rs = routines();
  const days = [...new Set(Object.values(state).map(s => s.last ? localStamp(new Date(s.last)).slice(0, 10) : '').filter(Boolean))];
  const notesByDay = Object.fromEntries(days.map(d => [d, read(join('notes', `${d}.md`))]));
  const open = new Set(items.filter(i => i.kind === 'decision').map(i => i.key));
  const results = Object.fromEntries(rs.flatMap(r => {
    const last = state[r.name]?.last;
    const day = last ? localStamp(new Date(last)).slice(0, 10) : '';
    const res = day ? routineResult(r.name, notesByDay[day] ?? '', l.log.split('\n').filter(x => x.startsWith(`- ${day} `)).join('\n')) : undefined;
    return res ? [[r.name, res]] : [];
  }));
  const topics = loadTopics(root), allTodos = loadTodos(root);
  // The day before the oldest, so a UTC feed file never misses a local morning.
  // A file without a readable stamp counts as today, never as a date that breaks the build.
  const day = (s: string) => /^\d{4}-\d\d-\d\d/.test(s) && !isNaN(Date.parse(`${s.slice(0, 10)}T00:00:00Z`)) ? s.slice(0, 10) : localStamp(now).slice(0, 10);
  const oldest = [...topics.filter(t => !t.closed).map(t => day(t.opened)), ...allTodos.filter(live).map(t => day(t.created))].sort()[0] ?? day('');
  const turns = orchTurns(new Date(Date.parse(`${oldest}T00:00:00Z`) - 864e5).toISOString().slice(0, 10));
  const laneOf = lanes(l.workers, toolIndex(l.workers), now.getTime());
  const signals: Signals = { root, workers: l.workers, items, decisions: l.decisions, log: l.log, routines: state, results, live: livePanes,
    turns, todoTopic: id => allTodos.find(t => t.id === id)?.topic, lanes: laneOf };
  const board = topicBoard(topics, signals);
  const stops = l.feed.filter(e => e.event === 'Stop');
  const views = board.open.map(t => {
    const f = topicFiles(t, items, l.decisions, stops, l.workers, root, homedir());
    return { ...t, media: f.media.filter(p => existsSync(p)), docs: f.docs.filter(p => existsSync(p)), lanes: t.workers.flatMap(n => laneOf[n] ? [laneOf[n]] : []) };
  });
  // The archive only lists and reopens: no timelines or files.
  const archive = board.closed.map(t => ({ id: t.id, title: t.title, line: t.line, closed: t.closed }));
  const asks = items.map(i => {
    const t = askTopic(topics, i, signals);
    return { ...i, topic: t ? { id: t.id, title: t.title } : undefined, sent: outboxView(i.key) };
  });
  const accounts = json<{ accounts?: Account[] }>('accounts/config.json', {}).accounts ?? [];
  const roots = rootsOf();
  const orchEvents = l.feed.filter(e => inFolder(e.cwd, roots));
  // A to-do whose source file is gone shows its source as a plain label, a local link that is gone is left out. orch:
  // where Lucas's words for orch stand (held, sending, sent, failed).
  // thread: the exchange about it, Lucas's messages and orch's replies, newest 12.
  const listed = todoBoard(allTodos, topics, root, now);
  const local = (u: string) => u.startsWith('/');
  const shape = (r: TodoRow) => {
    const o = outboxView(`todo:${r.id}`);
    return { ...r, ...(r.source.doc && !existsSync(r.source.doc) ? { source: { ...r.source, doc: undefined } } : {}),
      links: r.links.filter(l => !local(l.url) || existsSync(l.url)), ...(o ? { orch: o } : {}), thread: todoThread(r.id, turns).slice(-12) };
  };
  const todos = { open: listed.open.map(shape), doneToday: listed.doneToday.map(shape) };
  const todoFiles = [...todos.open, ...todos.doneToday].flatMap(r => [...(r.source.doc ? [r.source.doc] : []), ...r.links.map(l => l.url).filter(local)]);
  allowed = {
    media: new Set([...items.flatMap(i => i.media), ...views.flatMap(v => v.media), ...todoFiles.filter(p => MEDIA_EXT.test(p))]),
    lane: new Map(l.workers.filter(w => w.status === 'running' && laneOf[w.name]).flatMap(w => laneOf[w.name].images.map(p => [p, w.worktree] as [string, string]))),
    docs: new Set([...items.flatMap(i => i.docs), ...views.flatMap(v => v.docs), ...todoFiles.filter(p => /\.(md|markdown|txt)$/i.test(p))]),
    // Only topic links, never event refs or ask links: the probe's allowlist.
    urls: new Set(views.flatMap(v => v.links.map(k => k.url))),
  };
  const topicOf = Object.fromEntries(workerTopics(board.open, l.workers));
  const askers = new Set(items.flatMap(i => i.kind === 'blocked' || i.kind === 'question' || i.kind === 'merge' ? [i.who.split(/[\s(]/)[0]] : []));
  const openIds = new Set(items.filter(i => i.kind === 'decision').map(i => i.key));
  const parkedOn = Object.fromEntries(l.ideas.flatMap(i => i.worker && i.parked && openIds.has(i.parked) ? [[i.worker, i.parked]] : []));
  const nowOf = Object.fromEntries(l.workers.filter(w => w.status === 'running').map(w =>
    [w.name, workerNow(l.feed.filter(e => (w.sid ? e.sid === w.sid : e.cwd === w.worktree)))]));
  const cards = workerCards(l.workers, livePanes, { log: l.log, now: nowOf, topicOf, asks: askers, parkedOn });
  const shown = {
    asks, todos,
    topics: views, archive, unsorted: unsorted(cards),
    tells: Object.fromEntries(views.flatMap(v => { const o = outboxView(`topic:${v.id}`); return o ? [[v.id, o]] : []; })),
    workers: { ...workersBar(l.workers, livePanes, parseCap(read('local.md') + read('policies.md'))), cards },
    seats: seats(accounts, json<Pick<AccountsState, 'usage'>>('accounts/state.json', { usage: {} }), activeOrg),
    nowCalls: nowUsage(loadNow(root), nowConfig(), now.getTime()),
    routines: routineRows(rs, state, notesByDay, l.log, open, now),
    quiet: quietEvents(orchEvents, l.log, new Date(now.getTime() - 24 * 36e5).toISOString()),
  };
  return { ...shown, rev: cockpitRev(shown), at: now.toISOString() };
}

// Which herdr panes are up, for the workers bar; refreshed in the background, null until herdr answered once.
let livePanes: Map<string, string> | null = null;
// orch's session id as herdr shows it on orch's pane (the pane steer types into), for the talk panel's transcript.
let orchSid = '';
async function refreshPanes() {
  const r = await run('herdr', ['agent', 'list'], 10_000);
  try {
    const agents = JSON.parse(r.out).result?.agents ?? [];
    livePanes = new Map(agents.map((a: { pane_id: string; agent_status?: string }) => [a.pane_id, a.agent_status ?? 'unknown']));
    orchSid = (orchPane(agents, root) as { agent_session?: { value?: string } } | undefined)?.agent_session?.value ?? orchSid;
  } catch { /* keep the last */ }
}
// The live login's organization, from ~/.claude.json (no token there); the keychain is never read here.
let activeOrg: string | undefined;
function refreshOrg() {
  try { activeOrg = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).oauthAccount?.organizationUuid; } catch { /* keep the last */ }
}

// Whether a topic link may sit in an iframe here: no X-Frame-Options and no CSP frame-ancestors that shuts it out.
// probeAllowed has already limited it to a tailnet host; a redirect is not followed and counts as no.
// The name is resolved at connect time and the connection refused unless the address is a tailnet one (isTailnetIp):
// a *.ts.net name that resolves to loopback or the LAN is never reached.
function frameable(u: string): Promise<boolean> {
  return new Promise(done => {
    const url = new URL(u);
    const lookup = tailnetLookup((host, cb) => dnsLookup(host, { all: true }, cb));
    const req = (url.protocol === 'https:' ? httpsGet : httpGet)(url, { lookup: lookup as never, timeout: 5000 }, r => {
      r.destroy();
      const xfo = r.headers['x-frame-options'], csp = String(r.headers['content-security-policy'] ?? '');
      const anc = csp.match(/frame-ancestors([^;]*)/i)?.[1]?.trim();
      done((r.statusCode ?? 0) >= 200 && (r.statusCode ?? 0) < 300 && !xfo && (!anc || anc === '*'));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(false));
  });
}

// The outbox: every answer and topic note waits here HOLD_MS before it goes to orch, so Undo is a cancel on the
// server (POST /api/cancel) and a closed tab or a locked phone loses nothing (a server restart inside the hold does:
// the outbox lives in memory). One entry per item, which is also the
// guard against two answers from two devices: held or sending refuses another, sent stays until the item leaves the
// queue, failed can be tried again. Keys: an ask's key, or topic:<id> for "Tell orch about this topic".
const HOLD_MS = Number(process.env.ORCH_QUEUE_HOLD_MS ?? 6000);
// id: this entry, so an Undo from a device that still shows an older entry cancels nothing newer. words: the free text
// as typed, so Undo or a failure gives it back to whichever device shows the box. warn: sent, with a problem after.
// talk: a talk panel message's target (new, talk or a topic id) and, once made or known, its topic.
// talk.from: the transcript's size when steer began typing it; talk.off: the transcript line it became (claim()).
type Out = { id: string; text: string; words?: string; phase: 'held' | 'sending' | 'sent' | 'failed'; until: number; at: string; error?: string; warn?: string; timer?: NodeJS.Timeout; talk?: { target: Target; topic?: string; from?: number; off?: number } };
const outbox = new Map<string, Out>();
let outboxStamp = 0;
const touch = () => { outboxStamp++; };
const hhmm = () => new Date().toLocaleTimeString('sv-SE').slice(0, 5);
function outboxView(key: string) {
  const o = outbox.get(key);
  return o && { id: o.id, text: o.text, phase: o.phase, until: o.until, at: o.at, ...(o.words ? { words: o.words } : {}), ...(o.error ? { error: o.error } : {}), ...(o.warn ? { warn: o.warn } : {}) };
}
// Queue text for key; fire runs after the hold and says whether it reached orch. With a hold of 0 (tests) it runs at
// once and the answer waits for it.
async function hold(key: string, text: string, fire: () => Promise<{ ok: boolean; msg: string; warn?: string }>, words?: string, talk?: Out['talk']) {
  const o: Out = { id: randomBytes(4).toString('hex'), text, words, phase: 'held', until: Date.now() + HOLD_MS, at: '', ...(talk ? { talk } : {}) };
  outbox.set(key, o); touch();
  const go = async () => {
    if (outbox.get(key) !== o) return;
    o.phase = 'sending'; touch();
    let r: { ok: boolean; msg: string; warn?: string };
    try { r = await fire(); } catch (e) { r = { ok: false, msg: String((e as Error)?.message ?? e) }; }
    Object.assign(o, r.ok ? { phase: 'sent', at: hhmm(), warn: r.warn } : { phase: 'failed', error: r.msg }); touch();
    return r;
  };
  if (HOLD_MS <= 0) return go();
  o.timer = setTimeout(() => void go(), HOLD_MS);
  return undefined;
}
// Answers to items that left the queue go; a topic note sent or failed goes after 10 minutes. True if any went.
function pruneOutbox(keys: string[]): boolean {
  const live = new Set(keys);
  let gone = false;
  for (const [k, o] of outbox) {
    // The talk panel's messages leave when orch's transcript has them (talk()).
    if (k.startsWith('talk:')) continue;
    const old = k.startsWith('topic:') || k.startsWith('todo:') ? o.phase !== 'held' && o.phase !== 'sending' && Date.now() - o.until > 10 * 60_000 : !live.has(k) && o.phase !== 'held' && o.phase !== 'sending';
    if (old) { outbox.delete(k); gone = true; }
  }
  if (gone) touch();
  return gone;
}
const stamp = () => new Date().toLocaleString('sv-SE').slice(0, 16);
const logLine = (msg: string) => appendFileSync(join(root, 'log.md'), `- ${stamp()} ${msg}\n`);
const busy = () => ({
  sending: new Set([...outbox].filter(([, o]) => o.phase === 'held' || o.phase === 'sending').map(([k]) => k)),
  sent: new Map([...outbox].filter(([, o]) => o.phase === 'sent').map(([k, o]) => [k, o])),
});

function run(cmd: string, args: string[], timeout: number) {
  return new Promise<{ code: number; out: string }>(res =>
    execFile(cmd, args, { cwd: root, encoding: 'utf8', timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
      res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}`.trim() })));
}

// The same path the deck's keys take: the text lands in orch's pane as the user's own words. `orch steer` refuses
// while the user has a draft in that pane and logs every send to log.md.
// One send at a time, in the order they were due: two steers typing into one pane at once would interleave. stale:
// asked at this send's turn, why it must not go any more (undefined: send it).
let line: Promise<unknown> = Promise.resolve();
// text: the words, or a function that makes them at their turn to go (a to-do edited meanwhile goes as it reads now).
function tellOrch(text: string | (() => string), stale?: () => string | undefined): Promise<{ ok: boolean; msg: string }> {
  const next = line.then(() => { const why = stale?.(); return why ? { ok: false, msg: why } : steerOrch(typeof text === 'string' ? text : text()); });
  line = next.catch(() => undefined);
  return next;
}
async function steerOrch(text: string): Promise<{ ok: boolean; msg: string }> {
  const l = await run('herdr', ['agent', 'list'], 10_000);
  let agents = [];
  try { agents = JSON.parse(l.out).result?.agents ?? []; } catch { return { ok: false, msg: `herdr agent list failed: ${l.out.slice(0, 200)}` }; }
  const o = orchPane(agents, root);
  if (!o) return { ok: false, msg: 'orch is not running' };
  const r = await run(process.execPath, [...process.execArgv, join(import.meta.dirname, 'orch.ts'), 'steer', o.pane_id, text.replace(/\s*\n\s*/g, ' ')], 120_000);
  return { ok: r.code === 0, msg: r.out };
}

// The talk panel (src/talk.ts): orch's transcript read from its tail by a timer, off the request path and at most
// TALK_CHUNK bytes a tick, folded into Lucas's and orch's exchange, plus the panel's messages still in the outbox. Only
// lines the panel uses (prompts, orch's text, turn ends) move talkVersion; tool traffic changes nothing it shows.
const TALK_BACK = Number(process.env.ORCH_TALK_BACK ?? 8 << 20);
const TALK_CHUNK = 2 << 20;
const TALK_KEEP = 6000;
const transcriptOf = (sid: string) => join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`);
let talkTail: Tail | null = null, talkEntries: Entry[] = [], talkSid = '', talkVersion = 0;
// The transcript lines the panel's own messages became (by claim()), with what the row should still say: the message
// that went (key), the topic a New topic made, a warning such as a failed topic note.
const claims = new Map<number, { key: string; topic?: string; warn?: string }>();
const talkSize = () => { try { return statSync(transcriptOf(talkSid)).size; } catch { return 0; } };
function readTalk() {
  const sid = orchSid || process.env.ORCH_SID || '';
  if (sid !== talkSid) { talkSid = sid; talkTail = null; talkEntries = []; claims.clear(); talkVersion++; }
  if (!sid) return;
  const had = !!talkTail;
  const r = readTail(talkTail, transcriptOf(sid), TALK_BACK, TALK_CHUNK);
  if (r.fresh) { talkEntries = []; claims.clear(); talkVersion++; }
  if (had !== !!r.tail) talkVersion++;
  talkTail = r.tail;
  for (const l of r.lines) { const e = parseEntry(l.text, l.off); if (e) { talkEntries.push(e); talkVersion++; } }
  if (talkEntries.length > TALK_KEEP * 2) {
    talkEntries = talkEntries.slice(-TALK_KEEP);
    for (const off of claims.keys()) if (off < talkEntries[0].off) claims.delete(off);
  }
  // Each message steer started typing claims the first matching prompt after that point; once it is sent, its transcript
  // row stands for it and it leaves the outbox. One that failed, or went and never showed, leaves after 30 min.
  for (const [k, o] of outbox) {
    if (!k.startsWith('talk:') || !o.talk || o.phase === 'held') continue;
    if (o.talk.off === undefined && o.talk.from !== undefined) {
      const off = claim({ text: o.text, from: o.talk.from }, talkEntries, claims);
      if (off !== undefined) { o.talk.off = off; claims.set(off, { key: k }); talkVersion++; }
    }
    const c = o.talk.off !== undefined ? claims.get(o.talk.off) : undefined;
    if (o.phase === 'sent' && c) { Object.assign(c, o.talk.topic ? { topic: o.talk.topic } : {}, o.warn ? { warn: o.warn } : {}); outbox.delete(k); touch(); talkVersion++; }
    else if (o.phase !== 'sending' && Date.now() - o.until > 30 * 60_000) { outbox.delete(k); touch(); }
  }
  // Behind after this chunk: the next one comes at once instead of a second later.
  if (r.behind > 0) setImmediate(readTalk);
}
let talkBuilt: { fp: string; value: ReturnType<typeof buildTalk> } | null = null;
function talk() {
  const st = (p: string) => { try { return String(statSync(join(root, p)).mtimeMs); } catch { return '-'; } };
  const fp = [talkSid, talkVersion, outboxStamp, st('topics'), Math.floor(Date.now() / 60_000)].join('|');
  if (talkBuilt?.fp !== fp) talkBuilt = { fp, value: buildTalk() };
  return talkBuilt.value;
}
function buildTalk() {
  const topics = loadTopics(root), workers = json<Worker[]>('workers.json', []);
  const known = new Map<string, string | undefined>();
  const decisionTopic = (id: string) => {
    if (!known.has(id)) { const md = read(join('decisions', `${id}.md`)); known.set(id, md ? topics.find(t => decisionOf(t, { id, md }, workers))?.id : undefined); }
    return known.get(id);
  };
  const ts = turns(talkEntries);
  const rows = talkRows(ts, topics, decisionTopic).slice(-300).map(r => {
    const c = r.kind === 'you' ? claims.get(r.off) : undefined;
    return c ? { ...r, sent: c.key, ...(c.topic ? { made: c.topic } : {}), ...(c.warn ? { warn: c.warn } : {}) } : r;
  });
  // A message is pending until its transcript line is claimed; then that row shows it (with the key that sent it).
  const pending = [...outbox].filter(([k, o]) => k.startsWith('talk:') && o.talk && o.talk.off === undefined)
    .map(([k, o]) => ({ key: k, ...outboxView(k)!, target: o.talk!.target, ...(o.talk!.topic ? { topic: o.talk!.topic } : {}) }));
  const shown = { found: !!talkSid && !!talkTail, rows, working: working(ts, Date.now()), pending };
  return { ...shown, rev: cockpitRev(shown) };
}

// A screenshot pasted into the panel waits in talk/tmp/ until its message goes, then moves to talk/ (kept: orch and the
// transcript name it). Unsent ones are deleted on Remove or Discard, and after a day by the hourly sweep.
const SHOTS = join(root, 'talk'), SHOT_TMP = join(SHOTS, 'tmp');
const SHOT_NAME = /^\d{14}-[0-9a-f]{6}\.(png|jpg|webp|gif)$/;
// A path the cockpit gave a screenshot: its own name in talk/ or talk/tmp/, a plain file, no symlink on the way.
function isShot(p: string): boolean {
  if (!SHOT_NAME.test(basename(p)) || ![SHOTS, SHOT_TMP].includes(dirname(p))) return false;
  try { return lstatSync(p).isFile() && lstatSync(dirname(p)).isDirectory() && lstatSync(SHOTS).isDirectory(); } catch { return false; }
}
const shotIn = (s: string) => s.match(/\[screenshot: (\/[^\]\s]+)\]$/)?.[1];
const heldShots = () => new Set([...outbox.values()].flatMap(o => { const p = shotIn(o.words ?? ''); return p ? [p] : []; }));
function sweepShots() {
  const keep = heldShots();
  let names: string[] = [];
  try { names = readdirSync(SHOT_TMP); } catch { return; }
  for (const n of names) {
    const p = join(SHOT_TMP, n);
    try { if (isShot(p) && !keep.has(p) && Date.now() - statSync(p).mtimeMs > 24 * 36e5) unlinkSync(p); } catch { /* gone */ }
  }
}
// A screenshot's message goes: it moves out of tmp/, and the words name its new place.
function settleShot(words: string): string {
  const p = shotIn(words);
  if (!p || dirname(p) !== SHOT_TMP || !isShot(p)) return words;
  const to = join(SHOTS, basename(p));
  renameSync(p, to);
  return words.replace(p, to);
}
const SHOT_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', magic: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  'image/gif': { ext: 'gif', magic: b => b.subarray(0, 4).toString('latin1') === 'GIF8' },
};
const SHOT_MAX = 12 << 20;

function tailnetIps(): string[] {
  return Object.values(networkInterfaces()).flat()
    .filter(a => a && a.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address))
    .map(a => a!.address);
}
const LOCAL = '127.0.0.1';
const hosts = [LOCAL, ...tailnetIps()];
// This Mac's tailnet name, and the login of the tailnet user it belongs to: the one whose devices `tailscale serve`
// lets in (ORCH_COCKPIT_LOGIN overrides it). Read at start; a request refused for its host or its identity reads it
// again, at most every ORCH_TAILSCALE_TTL_MS, so a cockpit started before Tailscale was up still lets the phone in.
let { magicDns, owner } = tailscaleSelf(spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 }).stdout ?? '', process.env.ORCH_COCKPIT_LOGIN);
const TAILSCALE_TTL = Number(process.env.ORCH_TAILSCALE_TTL_MS ?? 10_000);
let tailscaleAt = Date.now();
async function rereadTailscale(): Promise<boolean> {
  if (Date.now() - tailscaleAt < TAILSCALE_TTL) return false;
  tailscaleAt = Date.now();
  const now = tailscaleSelf((await run('tailscale', ['status', '--json'], 5000)).out, process.env.ORCH_COCKPIT_LOGIN);
  const moved = now.magicDns !== magicDns || now.owner !== owner;
  ({ magicDns, owner } = now);
  return moved;
}

// The tailnet token: random, kept in secrets/ (gitignored), the same across restarts so a set cookie keeps working.
const token = (() => {
  const file = join(root, 'secrets', 'queue-token');
  const have = (() => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } })();
  if (/^[0-9a-f]{64}$/.test(have)) return have;
  const t = randomBytes(32).toString('hex');
  mkdirSync(join(root, 'secrets'), { recursive: true });
  writeFileSync(file, `${t}\n`, { mode: 0o600 });
  return t;
})();
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const COOKIE = 'orch_queue';
const cookieOf = (req: IncomingMessage) => req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
// One login code at a time; used once, then a new one is printed for the next device.
let loginCode = '';
function newLoginLink() {
  loginCode = randomBytes(16).toString('hex');
  const host = magicDns || hosts.find(h => h !== LOCAL);
  if (host) console.log(`queue login link (one use): http://${host}:${port}/login?code=${loginCode}`);
}

// The page and its modules as this process read them at start (docs/cockpit.md On the phone): a running cockpit serves
// the page its own code answers, never a newer one from disk that asks for a module or a field it does not have. The
// version, in the page's module URLs and in every /api/cockpit answer, tells an open page that the server changed.
const PAGE_MODULES = new Set(['/cockpit-patch.js', '/cockpit-links.js', '/cockpit-shell.js']);
const pageFiles = new Map(['/queue.html', ...PAGE_MODULES].map(p => [p, readFileSync(join(import.meta.dirname, p.slice(1)), 'utf8')]));
const PAGE_VERSION = createHash('sha256').update([...pageFiles.values(), readFileSync(import.meta.filename, 'utf8')].join('\0')).digest('hex').slice(0, 12);
const PAGE_HTML = pageFiles.get('/queue.html')!.replaceAll('__COCKPIT_VERSION__', PAGE_VERSION);
const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };

// A live card's picture, as it is now: a plain file, no symlink at any point of its path, inside its worker's worktree.
// The build's check is not trusted: the file may have been swapped since.
function laneFile(p: string, worktree: string): boolean {
  const tree = real(worktree);
  try { if (!lstatSync(p).isFile()) return false; } catch { return false; }
  return !!tree && real(p) === p && inside(p, tree) && MEDIA_EXT.test(p);
}

// noFollow: refuse a symlink that appears between the check and the open.
function sendFile(req: IncomingMessage, res: ServerResponse, path: string, type: string, noFollow = false) {
  let size: number;
  try { size = statSync(path).size; } catch { return reply(res, 404, { error: 'gone' }); }
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0, end = size - 1, code = 200;
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    code = 206;
  }
  const stream = createReadStream(path, { ...(size ? { start, end } : {}), ...(noFollow ? { flags: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW } : {}) });
  stream.on('error', () => res.headersSent ? res.destroy() : reply(res, 404, { error: 'gone' }));
  res.on('close', () => stream.destroy());
  stream.once('open', () => {
    res.writeHead(code, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': size ? end - start + 1 : 0, ...(code === 206 ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    stream.pipe(res);
  });
}

const body = (req: IncomingMessage) => new Promise<string>((res, rej) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 20_000) { rej(new Error('too large')); req.destroy(); } });
  req.on('end', () => res(s));
  req.on('error', rej);
});
// The body's bytes, or null when it passes max: the rest is read and dropped, so the client still gets the 413.
const bytes = (req: IncomingMessage, max: number) => new Promise<Buffer | null>((res, rej) => {
  const parts: Buffer[] = [];
  let n = 0;
  req.on('data', (c: Buffer) => { n += c.length; if (n <= max) parts.push(c); });
  req.on('end', () => res(n > max ? null : Buffer.concat(parts)));
  req.on('error', rej);
});
function reply(res: ServerResponse, code: number, data: unknown) {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

// The home-screen install (docs/cockpit.md, On the phone): manifest, icons, the offline page and its service worker,
// the fonts. They hold no data, so they answer before the identity check: iOS fetches icons on its own.
const icons = new Map(Object.entries(ICONS).map(([p, n]) => [p, iconPng(n)]));
const FONTS: Record<string, string> = { '/fonts/inter.woff2': 'inter.woff2', '/fonts/space-grotesk.woff2': 'space-grotesk.woff2', '/fonts/jetbrains-mono.woff2': 'jetbrains-mono.woff2' };
function install(path: string, res: ServerResponse): boolean {
  const send = (type: string, body: Buffer | string, cache = 'no-cache') => { res.writeHead(200, { 'content-type': type, 'cache-control': cache }); res.end(body); return true; };
  if (path === '/manifest.webmanifest') return send('application/manifest+json', JSON.stringify(manifest(ICONS)));
  if (icons.has(path)) return send('image/png', icons.get(path)!, 'max-age=86400');
  if (FONTS[path]) return send('font/woff2', readFileSync(join(import.meta.dirname, 'fonts', FONTS[path])), 'max-age=604800');
  if (path === '/sw.js') return send('text/javascript; charset=utf-8', readFileSync(join(import.meta.dirname, 'sw.js')));
  if (path === '/offline.html') return send('text/html; charset=utf-8', readFileSync(join(import.meta.dirname, 'offline.html')));
  return false;
}
const header = (req: IncomingMessage, name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };

async function handle(local: boolean, req: IncomingMessage, res: ServerResponse) {
  const cookie = same(cookieOf(req), token), host = req.headers.host ?? '', login = header(req, 'tailscale-user-login');
  const forwarded = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(h => header(req, h) !== undefined);
  const check = () => access({ listener: local ? 'local' : 'tailnet', host, port, hosts, magicDns, owner, cookie, login, forwarded });
  let gate = check();
  if (gate !== 'ok' && await rereadTailscale()) gate = check();
  // The browser runs on this Mac itself (not the phone through serve): only then do localhost links open.
  const onMac = local && !forwarded && login === undefined && /^(127\.0\.0\.1|localhost):\d+$/i.test(host);
  if (gate === 'host') return reply(res, 421, { error: 'unknown host' });
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && install(url.pathname, res)) return;
  if (req.method === 'GET' && url.pathname === '/login') {
    const code = url.searchParams.get('code') ?? '';
    if (!loginCode || !same(code, loginCode)) return reply(res, 403, { error: 'that login link was used already or is old; ask orch for the new one in ~/Library/Logs/orch.queue.log' });
    newLoginLink();
    res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
    return res.end();
  }
  // Tailnet requests carry the token, serve's carry the owner's login; this Mac's own need neither.
  if (gate === 'auth') return reply(res, 401, { error: local ? `only ${owner || 'the tailnet owner'}'s devices open this cockpit` : 'open the one-time login link from ~/Library/Logs/orch.queue.log first' });
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(PAGE_HTML);
  }
  if (req.method === 'GET' && PAGE_MODULES.has(url.pathname)) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(pageFiles.get(url.pathname));
  }
  if (req.method === 'GET' && url.pathname === '/art') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(readFileSync(join(import.meta.dirname, 'art.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/art') return reply(res, 200, art());
  if (req.method === 'GET' && url.pathname === '/api/queue') {
    const items = queue();
    pruneOutbox(items.map(i => i.key));
    return reply(res, 200, { items: items.map(i => ({ ...i, sent: outboxView(i.key) })), at: new Date().toISOString() });
  }
  // ?rev=<the rev the page shows>: when nothing changed, only { rev, same: true } goes back.
  if (req.method === 'GET' && url.pathname === '/api/cockpit') {
    let c = cockpit();
    if (pruneOutbox(c.asks.map(i => i.key))) c = cockpit();
    res.setHeader('x-orch-builds', String(builds));
    if (url.searchParams.get('rev') === c.rev) return reply(res, 200, { rev: c.rev, same: true, version: PAGE_VERSION, at: new Date().toISOString() });
    return reply(res, 200, { ...c, version: PAGE_VERSION, at: new Date().toISOString(), local: onMac });
  }
  // The talk panel's exchange; ?rev= as for the cockpit.
  if (req.method === 'GET' && url.pathname === '/api/talk') {
    const t = talk();
    if (url.searchParams.get('rev') === t.rev) return reply(res, 200, { rev: t.rev, same: true, at: new Date().toISOString() });
    return reply(res, 200, { ...t, at: new Date().toISOString() });
  }
  // Only files the current build named, and the talk panel's own screenshots, so the page can't be turned into a file reader.
  if (req.method === 'GET' && (url.pathname === '/media' || url.pathname === '/doc')) {
    const p = url.searchParams.get('p') ?? '';
    cockpit();
    // A live card's picture is checked as one even when a report or decision lists it too.
    if (url.pathname === '/media' && allowed!.lane.has(p)) {
      if (!laneFile(p, allowed!.lane.get(p)!)) return reply(res, 404, { error: 'not inside the worktree' });
      return sendFile(req, res, p, TYPES[extname(p).toLowerCase()] ?? 'application/octet-stream', true);
    }
    if (!(url.pathname === '/media' ? allowed!.media.has(p) || isShot(p) : allowed!.docs.has(p))) return reply(res, 404, { error: 'not in the queue' });
    return sendFile(req, res, p, url.pathname === '/media' ? TYPES[extname(p).toLowerCase()] ?? 'application/octet-stream' : 'text/plain; charset=utf-8');
  }
  if (req.method === 'GET' && url.pathname === '/api/frame') {
    const u = url.searchParams.get('u') ?? '';
    cockpit();
    if (!probeAllowed(u, allowed!.urls)) return reply(res, 404, { error: 'only a topic link on a tailnet host is checked' });
    return reply(res, 200, { frameable: await frameable(u) });
  }
  // A custom header forces a CORS preflight this server never grants, so no other site can post here.
  const forged = () => req.headers['x-orch'] !== 'queue' || (!!req.headers.origin && !sameOrigin(req.headers.origin, requestOrigins(host, header(req, 'x-forwarded-host'), header(req, 'x-forwarded-proto'))));
  if (req.method === 'POST' && url.pathname === '/api/topic') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { id?: string; op?: string; text?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const t = loadTopics(root).find(x => x.id === a.id);
    if (!t) return reply(res, 404, { error: `no topic ${String(a.id)}` });
    if (a.op === 'close' || a.op === 'reopen') {
      const r = await changeTopicAsync(root, t.id, { op: a.op }, stamp());
      if (typeof r === 'string') return reply(res, 409, { error: `topic ${t.id}: ${r}` });
      logLine(`topic ${a.op} ${t.id}`);
      return reply(res, 200, { ok: true });
    }
    if (a.op === 'tell') {
      const words = String(a.text ?? '').trim();
      if (!words) return reply(res, 400, { error: 'write something first' });
      const key = `topic:${t.id}`, o = outbox.get(key);
      if (o && (o.phase === 'held' || o.phase === 'sending')) return reply(res, 409, { error: 'a note on this topic is already on its way' });
      const r = await hold(key, topicMessage(t, words), async () => {
        const sent = await tellOrch(topicMessage(t, words));
        if (!sent.ok) return sent;
        // The note goes in by the library, not the CLI: no flag parsing of the user's words, and its result counts.
        // orch has the words now: a failed note is a warning on a sent entry, so a retry never sends them twice.
        const noted = await changeTopicAsync(root, t.id, { op: 'note', text: words, who: 'you' }, stamp(), 10_000);
        return typeof noted === 'string' ? { ...sent, warn: `sent to orch, but the note on the topic failed: ${noted}` } : sent;
      }, words);
      if (r && !r.ok) return reply(res, 502, { error: r.msg });
      return reply(res, r ? 200 : 202, { ok: true, ...outboxView(key) });
    }
    return reply(res, 400, { error: 'op is close, reopen or tell' });
  }
  // A to-do on the page. Added: written at once under the list's lock and logged, so it shows on every device, then
  // sent to orch as Lucas's words through the outbox like a topic note (`To-do T-<n>: Lucas wrote: "..."`), so orch
  // links it to what it knows and proposes the next step. Dropped while its words still wait: nothing goes to orch.
  // Ticked, dropped or reopened: written and logged, as `orch todo` does; orch is not interrupted for those.
  if (req.method === 'POST' && url.pathname === '/api/todo') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { op?: string; id?: string; text?: string; before?: string | null };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    if (a.op === 'add') {
      const r = await addTodoAsync(root, { text: String(a.text ?? '') }, stamp());
      if (typeof r === 'string') return reply(res, 400, { error: r });
      if (!r.made) return reply(res, 409, { error: `${r.todo.id} is open and says the same` });
      logLine(todoLog('add', r.todo));
      // The words are read again at their turn to go: an edit meanwhile goes as it reads then, a closed one not at all.
      // The to-do is saved either way, so a failed send is a state on its row (housekeeping enriches it), never an error.
      const t = r.todo, key = `todo:${t.id}`;
      const now = () => loadTodos(root).find(x => x.id === t.id);
      await hold(key, todoMessage(t), () => tellOrch(() => todoMessage(now() ?? t), () =>
        now() && live(now()!) ? undefined : `${t.id} is no longer open`), t.text);
      return reply(res, 200, { ok: true, id: t.id, sent: outboxView(key) });
    }
    // Lucas wrote in an opened to-do: his words wait in the outbox like a topic note, then go to orch with the to-do
    // named; once orch has them an open to-do is doing. Undo while they wait leaves it as it was.
    if (a.op === 'say') {
      if (!validTodoId(String(a.id))) return reply(res, 400, { error: 'id is T-<n>' });
      const id = String(a.id), words = String(a.text ?? '').trim();
      if (!words) return reply(res, 400, { error: 'write something first' });
      const t = loadTodos(root).find(x => x.id === id);
      if (!t) return reply(res, 404, { error: `no to-do ${id}` });
      if (!live(t)) return reply(res, 409, { error: `${id} is ${t.status}; reopen it first` });
      const key = `todo:${id}`, o = outbox.get(key);
      if (o && (o.phase === 'held' || o.phase === 'sending')) return reply(res, 409, { error: 'a message on this to-do is already on its way' });
      const now = () => loadTodos(root).find(x => x.id === id);
      const r = await hold(key, todoSay(t, words), async () => {
        const sent = await tellOrch(() => todoSay(now() ?? t, words), () => now() && live(now()!) ? undefined : `${id} is no longer open`);
        if (!sent.ok || now()?.status !== 'open') return sent;
        const doing = await changeTodoAsync(root, id, { op: 'doing' }, stamp());
        if (typeof doing === 'string') return { ...sent, warn: `sent to orch, but it did not move to doing: ${doing}` };
        logLine(todoLog('doing', doing));
        return sent;
      }, words);
      if (r && !r.ok) return reply(res, 502, { error: r.msg });
      return reply(res, r ? 200 : 202, { ok: true, ...outboxView(key) });
    }
    // Dragged on the board: before another to-do, or to the end (before null).
    if (a.op === 'move') {
      const before = a.before === null || a.before === undefined ? null : String(a.before);
      if (!validTodoId(String(a.id)) || (before !== null && !validTodoId(before))) return reply(res, 400, { error: 'id and before are T-<n>' });
      const r = await moveTodoAsync(root, String(a.id), before);
      if (typeof r === 'string') return reply(res, /no such/.test(r) ? 404 : 409, { error: `${a.id}: ${r}` });
      if (r.moved) logLine(todoLog('move', r.todo));
      return reply(res, 200, { ok: true });
    }
    if (a.op !== 'done' && a.op !== 'drop' && a.op !== 'reopen') return reply(res, 400, { error: 'op is add, say, move, done, drop or reopen' });
    if (!validTodoId(String(a.id))) return reply(res, 400, { error: 'id is T-<n>' });
    const r = await changeTodoAsync(root, String(a.id), { op: a.op }, stamp());
    if (typeof r === 'string') return reply(res, /no such/.test(r) ? 404 : 409, { error: `${a.id}: ${r}` });
    logLine(todoLog(a.op, r));
    const o = outbox.get(`todo:${r.id}`);
    if (a.op !== 'reopen' && o?.phase === 'held') { clearTimeout(o.timer); outbox.delete(`todo:${r.id}`); touch(); }
    return reply(res, 200, { ok: true });
  }
  // A screenshot for the next talk message: the image bytes as the body, its type as content-type.
  if (req.method === 'POST' && url.pathname === '/api/talk/shot') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    const type = SHOT_TYPES[String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()];
    if (!type) return reply(res, 415, { error: 'a screenshot is png, jpeg, webp or gif' });
    const b = await bytes(req, SHOT_MAX);
    if (!b) return reply(res, 413, { error: `a screenshot is at most ${SHOT_MAX >> 20} MB` });
    if (!type.magic(b)) return reply(res, 415, { error: 'that is not the image it says it is' });
    mkdirSync(SHOT_TMP, { recursive: true });
    const path = join(SHOT_TMP, `${new Date().toLocaleString('sv-SE').replace(/\D/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}.${type.ext}`);
    writeFileSync(path, b);
    return reply(res, 200, { path });
  }
  // A screenshot taken off the composer or discarded with its message: deleted unless a waiting message still names it.
  if (req.method === 'POST' && url.pathname === '/api/talk/shot/drop') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { path?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const p = String(a.path ?? '');
    if (!isShot(p) || dirname(p) !== SHOT_TMP) return reply(res, 404, { error: 'no unsent screenshot there' });
    if (heldShots().has(p)) return reply(res, 409, { error: 'a waiting message still has it' });
    unlinkSync(p);
    return reply(res, 200, { ok: true });
  }
  // A talk message: to a new topic (made first, at its turn to go), an open topic, or no topic. It waits in the outbox
  // like an answer (Undo) and reaches orch through the same steer.
  if (req.method === 'POST' && url.pathname === '/api/talk') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { target?: unknown; text?: string; shot?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const target = parseTarget(a.target);
    if (!target) return reply(res, 400, { error: 'target is { kind: new | talk } or { kind: topic, id }' });
    const shot = String(a.shot ?? '');
    if (shot && !isShot(shot)) return reply(res, 400, { error: 'that screenshot is not one the cockpit saved' });
    const words = String(a.text ?? '').trim();
    if (!words && !shot) return reply(res, 400, { error: 'write something first' });
    const typed = shot ? `${words}${words ? ' ' : ''}[screenshot: ${shot}]` : words;
    const topic = target.kind === 'topic' ? loadTopics(root).find(t => t.id === target.id && !t.closed) : undefined;
    if (target.kind === 'topic' && !topic) return reply(res, 404, { error: `no open topic ${target.id}` });
    const key = `talk:${randomBytes(4).toString('hex')}`;
    const r = await hold(key, talkMessage(target, typed, topic), async () => {
      const o = outbox.get(key);
      let t = topic;
      // The topic is made when the message goes, so an Undo leaves none behind. An id taken meanwhile takes the next.
      if (target.kind === 'new') {
        const taken = existsSync(join(root, 'topics')) ? readdirSync(join(root, 'topics')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];
        for (let i = 0; !t && i < 3; i++) {
          const n = newTopicFrom(words, taken, new Date());
          const made = await changeTopicAsync(root, n.id, { op: 'new', id: n.id, title: n.title, asked: words }, stamp());
          if (typeof made !== 'string') {
            t = made; logLine(`topic new ${made.id}: ${made.title}`);
            // Titled by the model in the background, once: the message does not wait for it.
            void retitleTopic(root, made.id, stamp(), 12_000).then(x => { if (x) logLine(`topic retitle ${made.id}: ${x}`); }, () => undefined);
          }
          else if (/exists already/.test(made)) taken.push(n.id);
          else return { ok: false, msg: `the new topic: ${made}` };
        }
        if (!t) return { ok: false, msg: 'no free id for the new topic' };
        if (o?.talk) o.talk.topic = t.id;
      }
      // From here on the words name the screenshot where it is kept; a failure gives back those words.
      const full = settleShot(typed);
      if (o) o.words = full;
      const text = talkMessage(target, full, t);
      if (o) o.text = text;
      // At its turn in the send line, just before steer types it: the point its transcript line comes after.
      const sent = await tellOrch(text, () => { if (o?.talk) o.talk.from = talkSize(); return undefined; });
      if (!sent.ok || !t) return sent;
      const noted = await changeTopicAsync(root, t.id, { op: 'note', text: full, who: 'you' }, stamp(), 10_000);
      return typeof noted === 'string' ? { ...sent, warn: `sent to orch, but the note on the topic failed: ${noted}` } : sent;
    }, typed, { target, ...(topic ? { topic: topic.id } : {}) });
    if (r && !r.ok) return reply(res, 502, { error: r.msg, key, ...outboxView(key) });
    // Sent within the request (no hold): the transcript may have claimed it already, so the result says what happened.
    return reply(res, r ? 200 : 202, { ok: true, key, ...outboxView(key), ...(r?.warn ? { phase: 'sent', warn: r.warn } : {}) });
  }
  if (req.method === 'POST' && url.pathname === '/api/answer') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { key?: string; rev?: string; text?: string; say?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const c = checkAnswer(buildQueue(ledger()), a, busy());
    if ('error' in c) return reply(res, c.status, { error: c.error });
    const { key, rev } = c.item;
    const r = await hold(key, c.text, async () => {
      // Checked again at its turn in the send line (after the hold and any slower send before it): an item that
      // changed or left meanwhile gets nothing.
      return tellOrch(c.text, () => {
        const now = buildQueue(ledger()).find(i => i.key === key);
        return !now || now.rev !== rev ? `${key} changed or left the queue while the answer waited; nothing was sent` : undefined;
      });
    }, a.say?.trim() || undefined);
    if (r && !r.ok) return reply(res, 502, { error: r.msg });
    return reply(res, r ? 200 : 202, { ok: true, ...outboxView(key) });
  }
  // Undo: only while the answer or note is still held; once sending, it is orch's.
  if (req.method === 'POST' && url.pathname === '/api/cancel') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { key?: string; id?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const o = outbox.get(String(a.key));
    // Without the entry's id, or with an older one, nothing newer is cancelled.
    if (!o || o.id !== a.id) return reply(res, 404, { error: 'nothing of yours waits for that' });
    if (o.phase !== 'held') return reply(res, 409, { error: o.phase === 'failed' ? 'it failed; nothing was sent' : 'too late: it is on its way to orch' });
    clearTimeout(o.timer);
    outbox.delete(String(a.key)); touch();
    return reply(res, 200, { ok: true });
  }
  reply(res, 404, { error: 'not found' });
}

for (const h of hosts) {
  const server = createServer((req, res) => {
    // No other page may frame the cockpit: serve's login comes with every request, so a frame could click its buttons.
    // The cockpit frames other pages (topic links), never itself.
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    void handle(h === LOCAL, req, res).catch(e => reply(res, 500, { error: String(e?.message ?? e) }));
  });
  // Without localhost the page is useless and the watcher must see it down; a tailnet address that fails is logged and skipped.
  server.on('error', e => {
    console.error(`Error: queue cannot listen on ${h}:${port}: ${e.message}`);
    if (h === LOCAL) process.exit(1);
  });
  server.listen(port, h, () => console.log(`queue on http://${h}:${port}`));
}
newLoginLink();
void refreshPrs();
setInterval(() => void refreshPrs(), 60_000);
// orch's session id comes from herdr's first answer; the talk panel's transcript is read from then on, once a second.
void refreshPanes().then(() => { readTalk(); setInterval(readTalk, 1000); }); refreshOrg();
sweepShots();
setInterval(nowTick, Number(process.env.ORCH_NOW_TICK_MS ?? 15_000));
setInterval(sweepShots, 36e5);
setInterval(() => { void refreshPanes(); refreshOrg(); }, 30_000);
// ORCH_ART_LIVE=off (tests): no network reads of the live atlases.
if (ART_LIVE !== 'off') {
  void refreshArt();
  setInterval(() => void refreshArt(), 5 * 60_000);
}

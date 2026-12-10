// The cockpit (the decision queue page): npm run -s queue. Serves on 127.0.0.1 and the tailnet address only
// (ORCH_QUEUE_PORT, default 7390). It only reads the ledger; an answer goes to orch's own pane through `orch steer`,
// which logs it to log.md, and a topic's × and Reopen go through `orch topic`, which writes the topic and logs.
// Tailnet requests need a token cookie (secrets/queue-token), set by a one-time login link printed to stdout; localhost needs none.
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns';
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from 'node:http';
import { get as httpsGet } from 'node:https';
import { homedir, networkInterfaces } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import type { FeedEvent } from './board.ts';
import type { Worker } from './dispatch.ts';
import type { Idea } from './ideas.ts';
import { artProgress, BODIES, type Targets } from './art.ts';
import { buildQueue, checkAnswer, openedPrs, type Item, type Ledger } from './queue.ts';
import { orchPane, parseRoutine, type Routine, type RoutineState } from './routines.ts';
import { cockpitRev, inFolder, localStamp, tailnetLookup, probeAllowed, quietEvents, routineResult, routineRows, seats, topicFiles, unsorted, workerCards, workerNow, workersBar } from './cockpit.ts';
import { askTopic, decisionOf, topicBoard, topicMessage, workerTopics, type Signals } from './topics.ts';
import { changeTopicAsync, loadTopics } from './topics-io.ts';
import { arrived, newTopicFrom, parseEntry, parseTarget, talkMessage, talkRows, turns, working, type Entry } from './talk.ts';
import { readTail, type Tail } from './transcript-io.ts';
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
    for (const e of feedFile(f)) if (sids.has(e.sid) || trees.has(e.cwd) || inFolder(e.cwd, roots)) out.push(e);
  return out;
}
const rootsOf = () => { try { return [root, realpathSync(root)]; } catch { return [root]; } };

// Every session's hook appends to feed/<date>.jsonl many times a minute. Each file is parsed once and then only its
// new bytes (a partial last line waits for the rest); a file that shrank or was replaced is read again from the start.
const feedFiles = new Map<string, { ino: number; size: number; rest: Buffer; events: FeedEvent[] }>();
function feedFile(f: string): FeedEvent[] {
  const p = join(root, 'feed', f);
  let s: ReturnType<typeof statSync>;
  try { s = statSync(p); } catch { feedFiles.delete(f); return []; }
  let c = feedFiles.get(f);
  if (!c || c.ino !== s.ino || s.size < c.size) feedFiles.set(f, c = { ino: s.ino, size: 0, rest: Buffer.alloc(0), events: [] });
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
        try {
          const e = JSON.parse(line);
          if (e?.sid && e?.event) c.events.push({ ...e, msg: e.msg ?? '', prompt: e.prompt ?? '', cwd: e.cwd ?? '' });
        } catch { /* not an event */ }
      }
    } finally { closeSync(fd); }
  }
  for (const k of feedFiles.keys()) if (!existsSync(join(root, 'feed', k))) feedFiles.delete(k);
  return c.events;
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
let allowed: { media: Set<string>; docs: Set<string>; urls: Set<string> } | null = null;
function ledger(): Ledger {
  const id = ideas();
  const workers = json<Worker[]>('workers.json', []);
  return {
    root,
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
  for (const d of ['decisions', 'topics', 'routines', 'notes', 'ideas', 'ideas/progress', 'ideas/inbox'])
    for (const f of list(d)) parts.push(`${d}/${f}=${st(join(d, f))}`);
  // From the feed only what the page shows: each running worker's newest event (its question, what it last said, its
  // screenshots) and orch's own turns (the quiet events). Other sessions' hooks write there all the time; they don't count.
  const workers = json<Worker[]>('workers.json', []), ev = feed(workers), roots = rootsOf();
  const newest = new Map<string, string>();
  for (const e of ev) { const k = inFolder(e.cwd, roots) ? `orch:${e.sid}` : e.sid || e.cwd; if ((newest.get(k) ?? '') < e.ts) newest.set(k, e.ts); }
  parts.push(JSON.stringify([...newest].sort()));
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
  const topics = loadTopics(root);
  const signals: Signals = { root, workers: l.workers, items, decisions: l.decisions, log: l.log, routines: state, results, live: livePanes };
  const board = topicBoard(topics, signals);
  const stops = l.feed.filter(e => e.event === 'Stop');
  const views = board.open.map(t => {
    const f = topicFiles(t, items, l.decisions, stops, l.workers, root, homedir());
    return { ...t, media: f.media.filter(p => existsSync(p)), docs: f.docs.filter(p => existsSync(p)) };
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
  allowed = {
    media: new Set([...items.flatMap(i => i.media), ...views.flatMap(v => v.media)]),
    docs: new Set([...items.flatMap(i => i.docs), ...views.flatMap(v => v.docs)]),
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
    asks,
    topics: views, archive, unsorted: unsorted(cards),
    tells: Object.fromEntries(views.flatMap(v => { const o = outboxView(`topic:${v.id}`); return o ? [[v.id, o]] : []; })),
    workers: { ...workersBar(l.workers, livePanes, parseCap(read('local.md') + read('policies.md'))), cards },
    seats: seats(accounts, json<Pick<AccountsState, 'usage'>>('accounts/state.json', { usage: {} }), activeOrg),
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
type Out = { id: string; text: string; words?: string; phase: 'held' | 'sending' | 'sent' | 'failed'; until: number; at: string; error?: string; warn?: string; timer?: NodeJS.Timeout; talk?: { target: string; topic?: string } };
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
    const old = k.startsWith('topic:') ? o.phase !== 'held' && o.phase !== 'sending' && Date.now() - o.until > 10 * 60_000 : !live.has(k) && o.phase !== 'held' && o.phase !== 'sending';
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
function tellOrch(text: string, stale?: () => string | undefined): Promise<{ ok: boolean; msg: string }> {
  const next = line.then(() => { const why = stale?.(); return why ? { ok: false, msg: why } : steerOrch(text); });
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

// The talk panel (src/talk.ts): orch's transcript read from its tail, folded into Lucas's and orch's exchange, plus
// the panel's messages still in the outbox or not yet in the transcript. Rebuilt only when the transcript grew, the
// outbox or the topics moved, or a minute passed (working ends after 20 silent minutes).
const TALK_BACK = Number(process.env.ORCH_TALK_BACK ?? 8 << 20);
const SHOTS = join(root, 'talk');
const transcriptOf = (sid: string) => join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`);
// Only names the cockpit gave its own screenshots, so no path can climb out of talk/.
const shotsIn = (s: string) => [...s.matchAll(/\[screenshot: (\/[^\]\s]+)\]/g)].map(m => m[1])
  .filter(p => dirname(p) === SHOTS && /^\d{14}-[0-9a-f]{6}\.(png|jpg|webp|gif)$/.test(basename(p)));
let talkTail: Tail | null = null, talkEntries: Entry[] = [], talkSid = '';
let talkBuilt: { fp: string; value: ReturnType<typeof buildTalk> } | null = null;
// The screenshots the panel shows; /media serves these too.
const talkMedia = new Set<string>();
function talk() {
  const sid = orchSid || process.env.ORCH_SID || '';
  if (sid !== talkSid) { talkSid = sid; talkTail = null; talkEntries = []; }
  const r = sid ? readTail(talkTail, transcriptOf(sid), TALK_BACK) : { tail: null, lines: [], fresh: false };
  if (r.fresh) talkEntries = [];
  talkTail = r.tail;
  for (const l of r.lines) { const e = parseEntry(l); if (e) talkEntries.push(e); }
  if (talkEntries.length > 20_000) talkEntries = talkEntries.slice(-10_000);
  // A message leaves the outbox once orch's transcript has it (until: when its hold ended and it went); one that failed,
  // or went and never showed, after 30 min.
  let gone = false;
  for (const [k, o] of outbox) {
    if (!k.startsWith('talk:') || o.phase === 'held' || o.phase === 'sending') continue;
    if ((o.phase === 'sent' && arrived({ text: o.text, at: o.until }, talkEntries)) || Date.now() - o.until > 30 * 60_000) { outbox.delete(k); gone = true; }
  }
  if (gone) touch();
  const st = (p: string) => { try { return String(statSync(join(root, p)).mtimeMs); } catch { return '-'; } };
  const fp = [sid, talkTail?.size ?? 0, outboxStamp, st('topics'), Math.floor(Date.now() / 60_000)].join('|');
  if (talkBuilt?.fp !== fp) talkBuilt = { fp, value: buildTalk(sid) };
  return talkBuilt.value;
}
function buildTalk(sid: string) {
  const topics = loadTopics(root), workers = json<Worker[]>('workers.json', []);
  const decisionTopic = (id: string) => {
    const md = read(join('decisions', `${id}.md`));
    return md ? topics.find(t => decisionOf(t, { id, md }, workers))?.id : undefined;
  };
  const ts = turns(talkEntries);
  const rows = talkRows(ts, topics, decisionTopic).slice(-300);
  // One still sending can be in the transcript already (steer returns after orch took it): the transcript row shows it.
  const pending = [...outbox].filter(([k, o]) => k.startsWith('talk:') && !(o.phase === 'sending' && arrived({ text: o.text, at: o.until }, talkEntries))).map(([k, o]) => ({ key: k, ...outboxView(k)!, target: o.talk?.target ?? 'talk', ...(o.talk?.topic ? { topic: o.talk.topic } : {}) }));
  talkMedia.clear();
  for (const s of [...rows.map(r => r.kind === 'you' ? r.text : ''), ...pending.map(p => p.words ?? '')]) for (const p of shotsIn(s)) if (existsSync(p)) talkMedia.add(p);
  const shown = { found: !!sid && !!talkTail, rows, working: working(ts, Date.now()), pending };
  return { ...shown, rev: cockpitRev(shown) };
}

// A screenshot pasted into the panel, saved under talk/ so orch can read it by its path.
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
const magicDns = (() => {
  const r = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 });
  try { return String(JSON.parse(r.stdout).Self?.DNSName ?? '').replace(/\.$/, ''); } catch { return ''; }
})();
// A Host header we serve; anything else is a rebinding attempt or a stray proxy.
const okHost = (h = '') => {
  const name = h.replace(/:\d+$/, '');
  return h.endsWith(`:${port}`) && (hosts.includes(name) || name === 'localhost' || (!!magicDns && (name === magicDns || name === magicDns.split('.')[0])));
};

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

const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };

function sendFile(req: IncomingMessage, res: ServerResponse, path: string, type: string) {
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
  const stream = createReadStream(path, size ? { start, end } : {});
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
const bytes = (req: IncomingMessage, max: number) => new Promise<Buffer>((res, rej) => {
  const parts: Buffer[] = [];
  let n = 0;
  req.on('data', (c: Buffer) => { n += c.length; if (n > max) { rej(new Error('too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => res(Buffer.concat(parts)));
  req.on('error', rej);
});
function reply(res: ServerResponse, code: number, data: unknown) {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function handle(local: boolean, req: IncomingMessage, res: ServerResponse) {
  if (!okHost(req.headers.host)) return reply(res, 421, { error: 'unknown host' });
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/login') {
    const code = url.searchParams.get('code') ?? '';
    if (!loginCode || !same(code, loginCode)) return reply(res, 403, { error: 'that login link was used already or is old; ask orch for the new one in ~/Library/Logs/orch.queue.log' });
    newLoginLink();
    res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
    return res.end();
  }
  // Tailnet requests carry the token; localhost needs none.
  if (!local && !same(cookieOf(req), token)) return reply(res, 401, { error: 'open the one-time login link from ~/Library/Logs/orch.queue.log first' });
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(readFileSync(join(import.meta.dirname, 'queue.html')));
  }
  if (req.method === 'GET' && url.pathname === '/cockpit-patch.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(readFileSync(join(import.meta.dirname, 'cockpit-patch.js')));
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
    if (url.searchParams.get('rev') === c.rev) return reply(res, 200, { rev: c.rev, same: true, at: new Date().toISOString() });
    return reply(res, 200, { ...c, at: new Date().toISOString(), local });
  }
  // The talk panel's exchange; ?rev= as for the cockpit.
  if (req.method === 'GET' && url.pathname === '/api/talk') {
    // orch's session id comes from herdr's first answer after a start.
    await panesRead;
    const t = talk();
    if (url.searchParams.get('rev') === t.rev) return reply(res, 200, { rev: t.rev, same: true, at: new Date().toISOString() });
    return reply(res, 200, { ...t, at: new Date().toISOString() });
  }
  // Only files the current build named, so the page can't be turned into a file reader.
  if (req.method === 'GET' && (url.pathname === '/media' || url.pathname === '/doc')) {
    const p = url.searchParams.get('p') ?? '';
    cockpit();
    if (!(url.pathname === '/media' ? allowed!.media.has(p) || talkMedia.has(p) : allowed!.docs.has(p))) return reply(res, 404, { error: 'not in the queue' });
    return sendFile(req, res, p, url.pathname === '/media' ? TYPES[extname(p).toLowerCase()] ?? 'application/octet-stream' : 'text/plain; charset=utf-8');
  }
  if (req.method === 'GET' && url.pathname === '/api/frame') {
    const u = url.searchParams.get('u') ?? '';
    cockpit();
    if (!probeAllowed(u, allowed!.urls)) return reply(res, 404, { error: 'only a topic link on a tailnet host is checked' });
    return reply(res, 200, { frameable: await frameable(u) });
  }
  // A custom header forces a CORS preflight this server never grants, so no other site can post here.
  const forged = () => req.headers['x-orch'] !== 'queue' || (!!req.headers.origin && !okHost(req.headers.origin.replace(/^https?:\/\//, '')));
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
  // A screenshot for the next talk message: the image bytes as the body, its type as content-type.
  if (req.method === 'POST' && url.pathname === '/api/talk/shot') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    const type = SHOT_TYPES[String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()];
    if (!type) return reply(res, 415, { error: 'a screenshot is png, jpeg, webp or gif' });
    let b: Buffer;
    try { b = await bytes(req, SHOT_MAX); } catch { return reply(res, 413, { error: `a screenshot is at most ${SHOT_MAX >> 20} MB` }); }
    if (!type.magic(b)) return reply(res, 415, { error: 'that is not the image it says it is' });
    mkdirSync(SHOTS, { recursive: true });
    const path = join(SHOTS, `${new Date().toLocaleString('sv-SE').replace(/\D/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}.${type.ext}`);
    writeFileSync(path, b);
    talkMedia.add(path);
    return reply(res, 200, { path });
  }
  // A talk message: to a new topic (made first, at its turn to go), an open topic, or no topic. It waits in the outbox
  // like an answer (Undo) and reaches orch through the same steer.
  if (req.method === 'POST' && url.pathname === '/api/talk') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { target?: string; text?: string; shot?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const target = parseTarget(a.target);
    if (!target) return reply(res, 400, { error: 'target is new, talk or an open topic' });
    const shot = String(a.shot ?? '');
    if (shot && !(shotsIn(`[screenshot: ${shot}]`).length && existsSync(shot))) return reply(res, 400, { error: 'that screenshot is not one the cockpit saved' });
    const words = String(a.text ?? '').trim();
    if (!words && !shot) return reply(res, 400, { error: 'write something first' });
    const full = shot ? `${words}${words ? ' ' : ''}[screenshot: ${shot}]` : words;
    const topic = target.kind === 'topic' ? loadTopics(root).find(t => t.id === target.id && !t.closed) : undefined;
    if (target.kind === 'topic' && !topic) return reply(res, 404, { error: `no open topic ${target.id}` });
    const key = `talk:${randomBytes(4).toString('hex')}`;
    const r = await hold(key, talkMessage(target, full, topic), async () => {
      const o = outbox.get(key);
      let t = topic;
      // The topic is made when the message goes, so an Undo leaves none behind. A same id made meanwhile takes the next.
      for (let i = 0; target.kind === 'new' && !t && i < 3; i++) {
        const ids = existsSync(join(root, 'topics')) ? readdirSync(join(root, 'topics')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];
        const n = newTopicFrom(words, ids, new Date());
        const made = await changeTopicAsync(root, n.id, { op: 'new', id: n.id, title: n.title }, stamp());
        if (typeof made !== 'string') { t = made; logLine(`topic new ${made.id}: ${made.title}`); }
        else if (!/exists already/.test(made)) return { ok: false, msg: `the new topic: ${made}` };
      }
      if (target.kind === 'new' && !t) return { ok: false, msg: 'no free id for the new topic' };
      if (o?.talk && t) o.talk.topic = t.id;
      const text = talkMessage(target, full, t);
      if (o) o.text = text;
      const sent = await tellOrch(text);
      if (!sent.ok || !t) return sent;
      const noted = await changeTopicAsync(root, t.id, { op: 'note', text: full, who: 'you' }, stamp(), 10_000);
      return typeof noted === 'string' ? { ...sent, warn: `sent to orch, but the note on the topic failed: ${noted}` } : sent;
    }, full, { target: target.kind === 'topic' ? target.id : target.kind, ...(topic ? { topic: topic.id } : {}) });
    if (r && !r.ok) return reply(res, 502, { error: r.msg, key, ...outboxView(key) });
    return reply(res, r ? 200 : 202, { ok: true, key, ...outboxView(key) });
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
  const server = createServer((req, res) => void handle(h === LOCAL, req, res).catch(e => reply(res, 500, { error: String(e?.message ?? e) })));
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
const panesRead = refreshPanes(); refreshOrg();
setInterval(() => { void refreshPanes(); refreshOrg(); }, 30_000);
// ORCH_ART_LIVE=off (tests): no network reads of the live atlases.
if (ART_LIVE !== 'off') {
  void refreshArt();
  setInterval(() => void refreshArt(), 5 * 60_000);
}

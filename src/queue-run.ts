// The cockpit (the decision queue page): npm run -s queue. Serves on 127.0.0.1 and the tailnet address only
// (ORCH_QUEUE_PORT, default 7390). It only reads the ledger; an answer goes to orch's own pane through `orch steer`,
// which logs it to log.md, and a topic's × and Reopen go through `orch topic`, which writes the topic and logs.
// Tailnet requests need a token cookie (secrets/queue-token), set by a one-time login link printed to stdout; localhost needs none.
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { extname, join } from 'node:path';
import type { FeedEvent } from './board.ts';
import type { Worker } from './dispatch.ts';
import type { Idea } from './ideas.ts';
import { artProgress, BODIES, type Targets } from './art.ts';
import { buildQueue, checkAnswer, openedPrs, type Item, type Ledger } from './queue.ts';
import { orchPane, parseRoutine, type Routine, type RoutineState } from './routines.ts';
import { localStamp, quietEvents, routineResult, routineRows, seats, topicFiles, workersBar } from './cockpit.ts';
import { askTopic, topicBoard, topicMessage, type Signals } from './topics.ts';
import { loadTopics } from './topics-io.ts';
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
  const out: FeedEvent[] = [];
  for (const f of files.filter((f, i) => i >= files.length - 2 || f.slice(0, 10) >= since))
    for (const line of read(join('feed', f)).split('\n')) {
      try {
        const e = JSON.parse(line);
        if (e?.sid && e?.event && (sids.has(e.sid) || trees.has(e.cwd) || e.cwd === root)) out.push({ ...e, msg: e.msg ?? '', prompt: e.prompt ?? '', cwd: e.cwd ?? '' });
      } catch { /* partial line */ }
    }
  return out;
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
  const items = buildQueue(ledger()).map(present);
  allowed = { media: new Set(items.flatMap(i => i.media)), docs: new Set(items.flatMap(i => i.docs)), urls: new Set() };
  return items;
}

const MD_EXT = /\.(md|markdown|txt)$/i;
function routines(): Routine[] {
  return list('routines').filter(f => f.endsWith('.md') && f !== 'README.md').flatMap(f => {
    const r = parseRoutine(read(join('routines', f)), f.slice(0, -3));
    return r ? [r] : [];
  });
}

// Everything the cockpit shows, built from the ledger on each poll.
function cockpit() {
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
  const signals: Signals = { root, workers: l.workers, items, decisions: l.decisions, log: l.log, routines: state, results };
  const board = topicBoard(topics, signals);
  const views = [...board.open, ...board.closed].map(t => {
    const f = topicFiles(t, items, l.decisions, l.feed, l.workers, root, homedir());
    return { ...t, media: f.media.filter(p => existsSync(p)), docs: f.docs.filter(p => existsSync(p)) };
  });
  const asks = items.map(i => {
    const t = askTopic(topics, i, signals);
    return { ...i, topic: t ? { id: t.id, title: t.title } : undefined, sent: sent.get(i.key) };
  });
  const accounts = json<{ accounts?: Account[] }>('accounts/config.json', {}).accounts ?? [];
  const orchEvents = l.feed.filter(e => e.cwd === root);
  allowed = {
    media: new Set([...items.flatMap(i => i.media), ...views.flatMap(v => v.media)]),
    docs: new Set([...items.flatMap(i => i.docs), ...views.flatMap(v => v.docs)]),
    urls: new Set(views.flatMap(v => [...v.links.map(k => k.url), ...v.events.map(e => e.ref ?? '')]).filter(u => /^https?:\/\//.test(u))),
  };
  return {
    at: now.toISOString(),
    asks,
    topics: views.filter(v => !v.closed), archive: views.filter(v => v.closed),
    workers: workersBar(l.workers, livePanes, parseCap(read('local.md') + read('policies.md'))),
    seats: seats(accounts, json<Pick<AccountsState, 'usage'>>('accounts/state.json', { usage: {} }), activeOrg),
    routines: routineRows(rs, state, notesByDay, l.log, open, now),
    quiet: quietEvents(orchEvents, l.log, new Date(now.getTime() - 24 * 36e5).toISOString()),
  };
}

// Which herdr panes are up, for the workers bar; refreshed in the background, null until herdr answered once.
let livePanes: Set<string> | null = null;
async function refreshPanes() {
  const r = await run('herdr', ['agent', 'list'], 10_000);
  try { livePanes = new Set((JSON.parse(r.out).result?.agents ?? []).map((a: { pane_id: string }) => a.pane_id)); } catch { /* keep the last */ }
}
// The live login's organization, from ~/.claude.json (no token there); the keychain is never read here.
let activeOrg: string | undefined;
function refreshOrg() {
  try { activeOrg = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).oauthAccount?.organizationUuid; } catch { /* keep the last */ }
}

// Whether a link may sit in an iframe here: no X-Frame-Options and no CSP frame-ancestors that shuts it out.
async function frameable(u: string): Promise<boolean> {
  try {
    const r = await fetch(u, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(5000) });
    void r.body?.cancel();
    const xfo = r.headers.get('x-frame-options'), csp = r.headers.get('content-security-policy') ?? '';
    const anc = csp.match(/frame-ancestors([^;]*)/i)?.[1]?.trim();
    return r.ok && !xfo && (!anc || anc === '*');
  } catch { return false; }
}

// What this server sent, so a second device sees it and nobody answers twice; cleared once the item leaves the queue.
// sending: answers on their way, so two at once for one item are refused.
const sent = new Map<string, { text: string; at: string }>();
const sending = new Set<string>();

function run(cmd: string, args: string[], timeout: number) {
  return new Promise<{ code: number; out: string }>(res =>
    execFile(cmd, args, { cwd: root, encoding: 'utf8', timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
      res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}`.trim() })));
}

// The same path the deck's keys take: the text lands in orch's pane as the user's own words. `orch steer` refuses
// while the user has a draft in that pane and logs every send to log.md.
async function tellOrch(text: string): Promise<{ ok: boolean; msg: string }> {
  const l = await run('herdr', ['agent', 'list'], 10_000);
  let agents = [];
  try { agents = JSON.parse(l.out).result?.agents ?? []; } catch { return { ok: false, msg: `herdr agent list failed: ${l.out.slice(0, 200)}` }; }
  const o = orchPane(agents, root);
  if (!o) return { ok: false, msg: 'orch is not running' };
  const r = await run(process.execPath, [...process.execArgv, join(import.meta.dirname, 'orch.ts'), 'steer', o.pane_id, text.replace(/\s*\n\s*/g, ' ')], 120_000);
  return { ok: r.code === 0, msg: r.out };
}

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
  if (req.method === 'GET' && url.pathname === '/art') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(readFileSync(join(import.meta.dirname, 'art.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/art') return reply(res, 200, art());
  if (req.method === 'GET' && url.pathname === '/api/queue') {
    const items = queue();
    for (const k of sent.keys()) if (!items.some(i => i.key === k)) sent.delete(k);
    return reply(res, 200, { items: items.map(i => ({ ...i, sent: sent.get(i.key) })), at: new Date().toISOString() });
  }
  if (req.method === 'GET' && url.pathname === '/api/cockpit') {
    const c = cockpit();
    for (const k of sent.keys()) if (!c.asks.some(i => i.key === k)) sent.delete(k);
    return reply(res, 200, { ...c, local });
  }
  // Only files the last build named, so the page can't be turned into a file reader.
  if (req.method === 'GET' && (url.pathname === '/media' || url.pathname === '/doc')) {
    const p = url.searchParams.get('p') ?? '';
    const named = () => !!allowed && (url.pathname === '/media' ? allowed.media : allowed.docs).has(p);
    // A file named since the last build (or by the other endpoint) is found by building once more.
    if (!named() && (cockpit(), !named())) return reply(res, 404, { error: 'not in the queue' });
    return sendFile(req, res, p, url.pathname === '/media' ? TYPES[extname(p).toLowerCase()] ?? 'application/octet-stream' : 'text/plain; charset=utf-8');
  }
  if (req.method === 'GET' && url.pathname === '/api/frame') {
    const u = url.searchParams.get('u') ?? '';
    if (!allowed?.urls.has(u) && (cockpit(), !allowed!.urls.has(u))) return reply(res, 404, { error: 'not a topic link' });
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
    const orch = (args: string[]) => run(process.execPath, [...process.execArgv, join(import.meta.dirname, 'orch.ts'), 'topic', ...args], 30_000);
    if (a.op === 'close' || a.op === 'reopen') {
      const r = await orch([a.op, t.id]);
      return r.code === 0 ? reply(res, 200, { ok: true }) : reply(res, 409, { error: r.out });
    }
    if (a.op === 'tell') {
      const words = String(a.text ?? '').trim();
      if (!words) return reply(res, 400, { error: 'write something first' });
      const r = await tellOrch(topicMessage(t, words));
      if (!r.ok) return reply(res, 502, { error: r.msg });
      await orch(['note', t.id, words, '--who', 'you']);
      return reply(res, 200, { ok: true });
    }
    return reply(res, 400, { error: 'op is close, reopen or tell' });
  }
  if (req.method === 'POST' && url.pathname === '/api/answer') {
    if (forged()) return reply(res, 403, { error: 'forbidden' });
    let a: { key?: string; rev?: string; text?: string; say?: string };
    try { a = JSON.parse(await body(req)); } catch { return reply(res, 400, { error: 'bad body' }); }
    const c = checkAnswer(buildQueue(ledger()), a, { sending, sent });
    if ('error' in c) return reply(res, c.status, { error: c.error });
    sending.add(c.item.key);
    try {
      const r = await tellOrch(c.text);
      if (!r.ok) return reply(res, 502, { error: r.msg });
      sent.set(c.item.key, { text: c.text, at: new Date().toLocaleTimeString('sv-SE').slice(0, 5) });
      return reply(res, 200, { ok: true, msg: r.msg });
    } finally { sending.delete(c.item.key); }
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
void refreshPanes(); refreshOrg();
setInterval(() => { void refreshPanes(); refreshOrg(); }, 30_000);
// ORCH_ART_LIVE=off (tests): no network reads of the live atlases.
if (ART_LIVE !== 'off') {
  void refreshArt();
  setInterval(() => void refreshArt(), 5 * 60_000);
}

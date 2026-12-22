// Tails today's feed and prints one line per event that might need the user. Run under Monitor.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync,readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { FeedEvent } from './board.ts';
import { classify, feedLine, screenTail, workerFor, workerIn } from './triage.ts';
import { due, finishKey, step as stepFinish, type Finishes } from './finish.ts';
import { follow as followWorker, herdrFollowed, holdLine, sweepHeld, type ReviewGate, type Followed, type HerdrReply } from './herdr-watch.ts';
import { loadConfig, loadIdeas, openDecisions } from './ideas-io.ts';
import { bridgeShouldStart, pendingLines } from './ideas.ts';
import { LEADS, leadAgent, leadNotice, leadUp, ownerOf, parsePane, shows, type LeadPane } from './lead.ts';
import { post, prune, read, readBeat } from './lead-inbox.ts';
import { replay as replayStalls, stallLine, step as stepStall, tick as tickStalls, type Stall } from './stall.ts';
import { flagLines } from './now.ts';
import { commandHash, hungLine, look, REPROMPT, underReview, type Pending, type Watches } from './review-hang.ts';
import { redactLines } from './now-io.ts';
import { loadCache as loadNow } from './now-io.ts';
import { parseDiskFloor } from './dispatch.ts';
import { afterThin, CHECK_MS, CLONE_SWEEP_MS, cloneLine, logLine, NEVER, parseDfFreeGb, parseDiskThin, sizeLines, THIN_ARGS, thinDue, type DiskState } from './disk.ts';
import { capLogs, ownKb, swapGb, sweepChromeClones } from './disk-io.ts';
import { decide, errorLine, loginLines, pollDue, usageMiss } from './accounts.ts';
import { activeName, expiries, loadAccounts, loadState, readUsage, saveState, swap } from './accounts-io.ts';
import { buildLimit, building, EMPTY, idleDue, idleLine, mergedNotCleaned, noteDone, prune as pruneDone, unshipped, unshippedDue, waitingWork, type CapacityState } from './capacity.ts';

const root = process.env.ORCH_DIR ?? join(import.meta.dirname, '..');
const self = process.env.ORCH_SID ?? '';
const day = () => new Date().toLocaleDateString('sv-SE');

const json = (f: string, fallback: any) => { try { return JSON.parse(readFileSync(join(root, f), 'utf8')); } catch { return fallback; } };

// ORCH_LEAD=<name>: this watcher runs for that lead (src/lead.ts) and prints only its lines. Unset: orch's own watcher.
const me = process.env.ORCH_LEAD || undefined;
if (me && !LEADS[me]) { console.log(`LEAD error: ORCH_LEAD=${me} is no lead (${Object.keys(LEADS).join(', ')})`); process.exit(1); }
const leadPath = (name: string, ext: string) => join(root, 'leads', `${name}.${ext}`);
const record = (name: string) => json(`leads/${name}.json`, undefined);
// Each lead's pane as herdr last showed it, refreshed every 30 s off the line path (pollLeadPanes); up() only reads it.
// A failed herdr call stores nothing, and an answer older than 90 s reads as unknown, so a herdr hiccup never downs a lead.
const leadPanes = new Map<string, { ms: number; pane: LeadPane }>();
const leadPane = (name: string): LeadPane => {
  const hit = leadPanes.get(name);
  return hit && Date.now() - hit.ms < 90_000 ? hit.pane : 'unknown';
};
function storePane(name: string, out: string) {
  const pane = parsePane(out);
  if (pane === 'unknown') leadPanes.delete(name); else leadPanes.set(name, { ms: Date.now(), pane });
}
const runningLeads = () => Object.keys(LEADS).filter(name => record(name)?.status === 'running');
// Once at start, before anything asks up(): without an answer a dead lead's stale beat would read as up until the first poll.
const pollLeadPanesNow = () => {
  for (const name of runningLeads()) {
    const r = spawnSync('herdr', ['agent', 'get', leadAgent(name)], { encoding: 'utf8', timeout: 10_000 });
    storePane(name, r.stdout || r.stderr || '');
  }
};
// herdr writes its errors, agent_not_found included, to stderr.
function pollLeadPanes() {
  for (const name of runningLeads()) {
    const c = spawn('herdr', ['agent', 'get', leadAgent(name)]);
    let out = '', err = '';
    const kill = setTimeout(() => c.kill(), 10_000);
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    c.on('error', () => clearTimeout(kill));
    c.on('close', () => { clearTimeout(kill); storePane(name, out || err); });
  }
}
const up = (name: string) => leadUp(readBeat(root, name), record(name), Date.now(), () => leadPane(name));
const workerRepo = (name: string) => json('workers.json', []).find((w: any) => w.status === 'running' && w.name === name)?.repo;
// orch's watcher makes every line, a lead's included, and never drops one: a line of a lead that is up goes to that
// lead's inbox, which only its watcher prints. A lead's watcher prints only its own lines.
// Codex auto-review holds (src/herdr-watch.ts), kept in review-hold.json so a watcher re-arm keeps them.
const reviews: ReviewGate = new Map(Object.entries(json('review-hold.json', {})));
const saveReviews = () => writeFileSync(join(root, 'review-hold.json'), JSON.stringify(Object.fromEntries(reviews), null, 2) + '\n');
// Async herdr call with a timeout; null when it fails or hangs.
function herdrText(args: string[]): Promise<string | null> {
  return new Promise(resolve => {
    const c = spawn('herdr', args);
    let out = '';
    const kill = setTimeout(() => { c.kill(); resolve(null); }, 10_000);
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => { clearTimeout(kill); resolve(null); });
    c.on('close', code => { clearTimeout(kill); resolve(code === 0 ? out : null); });
  });
}
async function paneNow(pane: string) {
  const r = await herdrText(['agent', 'get', pane]);
  return r === null ? 'failed' as const : /"agent_status":"blocked"/.test(r) ? 'blocked' as const : 'unblocked' as const;
}
const sweepReviews = () => sweepHeld(reviews, Date.now(), paneNow, l => emit(l)).finally(saveReviews);
// A BLOCKED worker line goes through the hold; every other line, and a line without a pane, is said at once.
function say(line: string) {
  const pane = me ? undefined : /^BLOCKED worker \S+ \[([^\]]+)\]/.exec(line)?.[1];
  if (!pane || pane === '?') return emit(line);
  void herdrText(['agent', 'read', pane, '--source', 'visible']).then(screen => {
    if (!holdLine(reviews, pane, line, screen, Date.now())) emit(line);
    saveReviews();
  });
}
function emit(line: string) {
  if (!me && line.startsWith('DONE worker ')) saveCapacity(noteDone(capacity(), line, Date.now()));
  const owner = ownerOf(line, workerRepo);
  if (shows(owner, me, up)) return console.log(line);
  if (me) return;
  // An inbox that cannot be written must not lose the line: orch prints it itself.
  try { post(root, owner, line); } catch (e) { inboxError(e); console.log(line); }
}
// Inbox errors never stop a watcher; each different one is said once.
let lastInboxError = '';
function inboxError(e: unknown) {
  const msg = `LEAD error: inbox: ${e instanceof Error ? e.message : e}`;
  if (msg !== lastInboxError) console.log(msg);
  lastInboxError = msg;
}
const safeRead = (name: string, emit: (l: string) => void) => { try { read(root, name, emit); } catch (e) { inboxError(e); } };
// Sessions that are leads: their turns end all day and they escalate through decisions/, so orch skips their DONE lines.
const leadSids = () => new Set(Object.keys(LEADS).flatMap(n => json(`leads/${n}.json`, null)?.sid ?? []));

// Every tail this watcher runs, killed when it exits so no tail outlives it.
const tails = new Set<ChildProcess>();
// from: the byte offset to start at, so no line written since the file was last read is missed.
function tailF(file: string, from: number) {
  const t = spawn('tail', ['-c', `+${from + 1}`, '-F', file]);
  tails.add(t);
  t.on('exit', () => tails.delete(t));
  return t;
}

function follow(d: string, from: number) {
  const file = join(root, 'feed', `${d}.jsonl`);
  if (!existsSync(file)) writeFileSync(file, '', { flag: 'a' });
  const tail = tailF(file, from);
  let pos = from;
  createInterface({ input: tail.stdout }).on('line', line => {
    pos += Buffer.byteLength(line) + 1;
    let e: FeedEvent; try { e = JSON.parse(line); } catch { return; }
    if (!e.sid || e.sid === self) return;
    // The idea bridge writes its watcher lines ready-made: IDEA <id> <kind> <author>: <text>, TEAM <kind> <author>: <text>.
    if (e.event === 'Idea' || e.event === 'Team') return say(e.msg);
    sayStalls(stepStall(stalls, e));
    stepFinish(finishes, e, line);
    if (e.cwd && !hooked.has(e.cwd)) { hooked.add(e.cwd); syncFollowers(); }
    const l = feedLine(e, json('workers.json', []), json('sessions.json', {}), leadSids());
    if (l) say(l);
    if (l && (e.event === 'Stop' || e.event === 'Notification')) remember('done.json', [finishKey(line)]);
  });
  // Switch files at midnight; if tail dies for any other reason, follow again so the watcher never goes deaf.
  let switching = false;
  const t = setInterval(() => { if (day() !== d) { switching = true; clearInterval(t); tail.kill(); follow(day(), 0); } }, 60_000);
  tail.on('exit', () => { if (!switching) { clearInterval(t); setTimeout(() => day() === d ? follow(d, pos) : follow(day(), 0), 1000); } });
}

// herdr follows the workers that send no hook events (herdrFollowed), one follower per pane. hooked holds every
// folder a hook event came from, today's and yesterday's feed at start, then each new line.
// Stalled workers (src/stall.ts) are rebuilt from the same two days of feed on every arm; only the stalls still current
// after the whole replay are said. stalled.json holds the turns already said, so a re-arm says each stall once; entries
// older than three days are dropped.
const hooked = new Set<string>();
// The feed's tail starts where this read of today's file ended (its last whole line), so nothing falls between them.
const startDay = day();
let startBytes = 0;
const finishes: Finishes = new Map();
const { stalls, current: startStalls } = (() => {
  const feed: FeedEvent[] = [];
  for (const d of [new Date(Date.now() - 864e5).toLocaleDateString('sv-SE'), startDay]) {
    let text = '';
    try { text = readFileSync(join(root, 'feed', `${d}.jsonl`), 'utf8'); } catch {}
    text = text.slice(0, text.lastIndexOf('\n') + 1);
    if (d === startDay) startBytes = Buffer.byteLength(text);
    for (const line of text.split('\n')) {
      try { const e = JSON.parse(line); if (e.event !== 'Idea' && e.event !== 'Team') { if (e.sid !== self) { feed.push(e); stepFinish(finishes, e, line); } if (e.cwd) hooked.add(e.cwd); } } catch {}
    }
  }
  return replayStalls(feed, Date.now());
})();
// stalled.json and done.json: the keys already said, each with when; entries older than three days are dropped.
function remember(file: string, keys: string[]) {
  const said: Record<string, number> = json(file, {});
  const now = Date.now();
  for (const k of Object.keys(said)) if (now - said[k] > 3 * 864e5) delete said[k];
  for (const k of keys) said[k] = now;
  writeFileSync(join(root, file), JSON.stringify(said, null, 2) + '\n');
}
function sayStalls(found: Stall[]) {
  for (const st of found) {
    const w = workerFor(json('workers.json', []), st.sid, st.cwd);
    if (!w || json('stalled.json', {})[st.key]) continue;
    remember('stalled.json', [st.key]);
    say(stallLine(w.name, w.pane, st));
  }
}
// The Now line's looping and waiting flags (src/now.ts flagLines, written by the cockpit to progress/now.json): a
// STALLED line each, at most once per worker per 30 minutes, remembered in stalled.json as now:<worker>.
function sayNowFlags() {
  try {
    for (const f of flagLines(loadNow(root), json('workers.json', []), json('stalled.json', {}), Date.now())) {
      remember('stalled.json', [f.key]);
      say(f.line);
    }
  } catch (e) { console.log(`STALLED error: Now flags: ${e instanceof Error ? e.message : e}`); }
}
// A worker's finished or blocked turn that got no line: missed between two watchers, or read as progress and quiet
// since (src/finish.ts). Said once, on arm and every minute. Without done.json (the first run) the finishes so far count as said.
// Some stand only on what herdr shows now: a replayed BLOCKED whose pane is no longer blocked was answered and is
// dropped; a quiet worker whose pane is not idle or done is still busy and checked again next minute; another session's
// DONE in a worker's worktree is the worker's only while the pane runs that session (the worker after a /clear), and
// is dropped otherwise. No answer from herdr (an error, a timeout, a pane it does not know) is unknown: checked again
// next minute, never said.
const HERDR_GET_MS = Number(process.env.ORCH_HERDR_MS ?? 10_000);
let finishing = false;
async function sayFinishes() {
  if (finishing) return;
  finishing = true;
  try {
    const owed = due(finishes, Date.now());
    if (!existsSync(join(root, 'done.json'))) return remember('done.json', owed.map(o => o.key));
    const workers = json('workers.json', []);
    for (const { e, key } of owed) {
      const own = workerFor(workers, e.sid, e.cwd), w = own ?? workerIn(workers, e.cwd);
      if (!w || json('done.json', {})[key]) continue;
      const kind = classify(e), quiet = kind === 'skip', foreignDone = !own && kind !== 'blocked' && kind !== 'question';
      if (kind === 'blocked' || quiet || foreignDone) {
        const a = (await herdrCall(new Set(), ['agent', 'get', w.pane], HERDR_GET_MS)).result?.agent;
        if (!a?.agent_status || json('done.json', {})[key]) continue;
        if (foreignDone && a.agent_session?.value !== e.sid) { remember('done.json', [key]); continue; }
        if (kind === 'blocked' && a.agent_status !== 'blocked') { remember('done.json', [key]); continue; }
        if (quiet && a.agent_status !== 'idle' && a.agent_status !== 'done') continue;
      }
      remember('done.json', [key]);
      // A session its worker's pane runs (the worker after a /clear) speaks as the worker.
      const as = own ? workers : workers.map((x: typeof w) => x === w ? { ...x, sid: e.sid } : x);
      const l = quiet ? feedLine({ ...e, msg: `quiet 30 min after: ${e.msg}` }, as, json('sessions.json', {}), leadSids(), 'done')
        : feedLine(e, as, json('sessions.json', {}), leadSids());
      if (l) say(l);
    }
  } finally { finishing = false; }
}
// Each follower's live herdr processes, by pane, killed when its worker is no longer followed or the watcher exits.
const followers = new Map<string, Set<ChildProcess>>();
// Bounded, so a wait the watcher left behind when it died ends on its own; a timeout just starts the next round.
// ms: a call that takes longer is killed and answers hung, so one stuck herdr never holds up what comes after it.
function herdrCall(procs: Set<ChildProcess>, args: string[], ms?: number): Promise<HerdrReply> {
  return new Promise(resolve => {
    const c = spawn('herdr', args);
    procs.add(c);
    let out = '';
    const hung = ms ? setTimeout(() => { resolve({ error: { code: 'hung' } }); c.kill('SIGKILL'); }, ms) : undefined;
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => { clearTimeout(hung); resolve({ error: { code: 'spawn' } }); });
    c.on('close', () => { clearTimeout(hung); procs.delete(c); try { resolve(JSON.parse(out)); } catch { resolve({ error: { code: 'unparsed' } }); } });
  });
}
function followPane(w: Followed, seed: boolean) {
  const procs = new Set<ChildProcess>();
  followers.set(w.pane, procs);
  followWorker({
    get: () => herdrCall(procs, ['agent', 'get', w.pane]),
    wait: until => herdrCall(procs, ['agent', 'wait', w.pane, ...until.flatMap(u => ['--until', u]), '--timeout', String(30 * 60_000)]),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    emit: (kind, a) => {
      const screen = spawnSync('herdr', ['agent', 'read', w.pane, '--source', 'visible'], { encoding: 'utf8' }).stdout ?? '';
      say(`${kind.toUpperCase()} worker ${w.name} [${w.pane}] -: (herdr: ${a.agent_status}) ${screenTail(screen)}`);
    },
  }, () => followers.get(w.pane) === procs, seed).finally(() => { if (followers.get(w.pane) === procs) followers.delete(w.pane); });
}
// At start the followed panes' states are known already: a watcher re-arm must not report them again.
let seeding = true;
function syncFollowers() {
  const want = herdrFollowed(json('workers.json', []) as Followed[], hooked);
  for (const w of want) if (!followers.has(w.pane)) followPane(w, seeding);
  seeding = false;
  for (const [pane, procs] of followers) if (!want.some(w => w.pane === pane)) { followers.delete(pane); for (const c of procs) c.kill(); }
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
  process.on(sig, () => { for (const c of [...tails, ...[...followers.values()].flatMap(p => [...p])]) c.kill(); process.exit(0); });

// Ideas still waiting on orch or a lead, replayed on every arm so nothing posted while the watcher was down is missed,
// each by the watcher whose it is.
const pending = (owner?: string) => {
  try { return pendingLines(loadIdeas(root)).filter(l => owner === undefined || ownerOf(l, workerRepo) === owner); }
  catch (e) { return [`IDEA - error: ideas/ could not be read: ${e instanceof Error ? e.message : e}`]; }
};

// A lead's watcher: a heartbeat with its session id every minute and its inbox, read on arm and every second.
// Feed, herdr followers, bridge, queue page, overlap and board stay with orch's watcher alone, so nothing runs twice.
function startLeadSide(name: string) {
  mkdirSync(join(root, 'leads'), { recursive: true });
  try { prune(root, name); } catch (e) { inboxError(e); }
  const touch = () => writeFileSync(leadPath(name, 'beat'), self + '\n');
  touch();
  setInterval(touch, 60_000);
  const replayed = new Set(pending(name));
  for (const l of replayed) console.log(l);
  safeRead(name, l => { if (!replayed.has(l)) console.log(l); });
  setInterval(() => safeRead(name, l => console.log(l)), 1000);
}

// orch's side: says once when a started lead goes down or comes back, and prints what a lead that is not up left in its
// inbox. Taking over, it replays that lead's waiting ideas too, once: an inbox line the replay already showed is skipped.
// A running lead whose record has no session id yet (lead start gave up waiting) gets it from herdr, so its beat can match.
function syncLeadSid(name: string) {
  const rec = record(name);
  if (rec?.status !== 'running' || rec.sid) return;
  const r = spawnSync('herdr', ['agent', 'get', leadAgent(name)], { encoding: 'utf8', timeout: 10_000 });
  let sid = '';
  try { sid = JSON.parse(r.stdout).result?.agent?.agent_session?.value ?? ''; } catch {}
  if (sid) writeFileSync(leadPath(name, 'json'), JSON.stringify({ ...rec, sid }, null, 2) + '\n');
}

function checkLeads(starting = false) {
  for (const lead of Object.values(LEADS)) {
    syncLeadSid(lead.name);
    const marker = leadPath(lead.name, 'down'), was = existsSync(marker), isUp = up(lead.name);
    const n = leadNotice(lead, isUp, json(`leads/${lead.name}.json`, null)?.status === 'running', was);
    if (n.down && !was) writeFileSync(marker, '');
    if (!n.down && was) rmSync(marker, { force: true });
    if (n.line) console.log(n.line);
    if (isUp) continue;
    // Starting, the watcher has just replayed every idea it owns, this lead's included.
    const replay = !!n.line && !starting;
    const shown = new Set(replay || starting ? pending(lead.name) : []);
    if (replay) for (const l of shown) console.log(l);
    safeRead(lead.name, l => { if (!shown.has(l)) console.log(l); });
  }
}

function startOrchSide() {
  pollLeadPanesNow();
  setInterval(pollLeadPanes, 30_000);
  for (const l of pending()) { const o = ownerOf(l, workerRepo); if (o === 'orch' || !up(o)) console.log(l); }
  checkLeads(true);
  setInterval(() => { try { checkLeads(); } catch (e) { inboxError(e); } }, Number(process.env.ORCH_LEAD_CHECK_MS ?? 60_000));
  syncFollowers();
  setInterval(syncFollowers, 30_000);
  void sweepReviews();
  setInterval(() => void sweepReviews(), 30_000);
  void checkReviewHangs();
  setInterval(() => void checkReviewHangs(), Number(process.env.ORCH_REVIEW_CHECK_MS ?? 30_000));
  sayStalls(startStalls);
  setInterval(() => sayStalls(tickStalls(stalls, Date.now())), Number(process.env.ORCH_STALL_CHECK_MS ?? 60_000));
  sayNowFlags();
  setInterval(sayNowFlags, Number(process.env.ORCH_STALL_CHECK_MS ?? 60_000));
  void sayFinishes();
  setInterval(() => void sayFinishes(),Number(process.env.ORCH_STALL_CHECK_MS ?? 60_000));
  follow(startDay, startBytes);
  refresh();
  setInterval(refresh, 10 * 60_000);
  checkOverlap();
  setInterval(checkOverlap, 10 * 60_000);
  ensureBridge();
  setInterval(ensureBridge, 60_000);
  void ensureQueue();
  setInterval(() => void ensureQueue(), 60_000);
  setInterval(checkDisk, Number(process.env.ORCH_DISK_CHECK_MS ?? CHECK_MS));
  setInterval(() => void checkSizes(), Number(process.env.ORCH_DISK_CHECK_MS ?? CHECK_MS));
  setInterval(() => void sweepClones(), Number(process.env.ORCH_CLONE_SWEEP_MS ?? CLONE_SWEEP_MS));
  void checkCapacity();
  setInterval(() => void checkCapacity(), Number(process.env.ORCH_CAPACITY_CHECK_MS ?? 60_000));
  void checkAccounts();
  setInterval(() => void checkAccounts(), Number(process.env.ORCH_ACCOUNT_CHECK_MS ?? 60_000));
}

// Claude seats (src/accounts.ts): every minute, read the numbers that are due (active seat every 3 min, others every
// 15), switch the live login at 95% to the seat with room, warn 5 days before a login ends. The watcher switches by
// itself, since a switch cannot wait for orch's turn; orch only hears ACCOUNT lines. Needs two seats in
// accounts/config.json, so a fresh install or a test watcher does nothing.
let accountsBusy = false;
async function checkAccounts() {
  if (accountsBusy) return;
  accountsBusy = true;
  try {
    const accounts = loadAccounts(root);
    if (accounts.length < 2) return;
    let s = loadState(root);
    const fail = (text: string) => { const r = errorLine(text, s, Date.now()); s = { ...s, errorSaid: r.said }; if (r.line) say(r.line); };
    const active = activeName(accounts);
    if (!active) { fail('the live login is none of the seats in accounts/config.json (orch account status)'); return saveState(root, s); }
    for (const a of accounts) {
      if (!pollDue(a.name, active, s, Date.now())) continue;
      const r = await readUsage(a, active);
      if (r.usage) s = { ...s, usage: { ...s.usage, [a.name]: r.usage }, missed: { ...s.missed, [a.name]: 0 } };
      else if (r.error) { const m = usageMiss(a.name, s); s = { ...s, missed: m.missed }; if (m.report) fail(r.error); }
    }
    const v = decide(accounts, active, s, Date.now());
    if (v.kind === 'switch') {
      const err = await swap(accounts.find(a => a.name === active)!, accounts.find(a => a.name === v.to)!);
      if (err) fail(`switch ${active} -> ${v.to} failed: ${err}`);
      else { s = { ...s, lastSwitch: Date.now() }; say(v.line); }
    } else if (v.kind === 'full') { s = { ...s, fullSaid: Date.now() }; say(v.line); }
    const l = loginLines(expiries(accounts, activeName(accounts)), s, Date.now(), day());
    s = { ...s, loginSaid: l.said };
    for (const line of l.lines) say(line);
    saveState(root, s);
  } catch (e) { console.log(`ACCOUNT error: check failed: ${e instanceof Error ? e.message : e}`); }
  finally { accountsBusy = false; }
}

// IDLE and UNSHIPPED lines (src/capacity.ts), checked every minute. capacity.json keeps when each was last said and
// when each worker last said DONE, so a re-arm neither repeats nor forgets them.
const capacity = (): CapacityState => ({ ...EMPTY, ...json('capacity.json', {}) });
const saveCapacity = (s: CapacityState) => {
  const f = join(root, 'capacity.json'), tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
  renameSync(tmp, f);
};
// A command off the event loop: its exit code and stdout, or undefined when it did not start or ran past ms (killed).
function run(cmd: string, args: string[], cwd: string, ms = 30_000): Promise<{ code: number; out: string } | undefined> {
  return new Promise(resolve => {
    const c = spawn(cmd, args, { cwd });
    let out = '';
    const kill = setTimeout(() => { c.kill('SIGKILL'); resolve(undefined); }, ms);
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => { clearTimeout(kill); resolve(undefined); });
    c.on('close', code => { clearTimeout(kill); resolve(code === null ? undefined : { code, out }); });
  });
}
// Merged when a merged PR's head (on prHead or branch) contains the worktree's HEAD, as orch's overlap check decides.
// Anything that cannot tell (gh failed or timed out, no worktree, a PR head git cannot read even after a fetch) is
// unknown, and the worker is skipped this round.
async function mergedState(w: any): Promise<'merged' | 'unmerged' | 'unknown'> {
  if (!w.repoPath || !w.worktree || !existsSync(w.worktree)) return 'unknown';
  const gh = await run('gh', ['pr', 'list', '--head', w.prHead ?? w.branch, '--state', 'merged', '--json', 'headRefOid', '-q', '.[].headRefOid'], w.repoPath);
  if (gh?.code !== 0) return 'unknown';
  let unknown = false;
  for (const h of gh.out.trim().split('\n').filter(Boolean)) {
    const has = async () => (await run('git', ['-C', w.worktree, 'cat-file', '-e', `${h}^{commit}`], w.worktree))?.code === 0;
    if (!(await has()) && !((await run('git', ['-C', w.worktree, 'fetch', '-q', 'origin', h], w.worktree, 60_000))?.code === 0 && await has())) { unknown = true; continue; }
    const r = await run('git', ['-C', w.worktree, 'merge-base', '--is-ancestor', 'HEAD', h], w.worktree);
    if (r?.code === 0) return 'merged';
    if (r?.code !== 1) unknown = true;
  }
  return unknown ? 'unknown' : 'unmerged';
}
let capacityBusy = false;
async function checkCapacity() {
  if (capacityBusy) return;
  capacityBusy = true;
  try {
    const now = Date.now();
    const running = json('workers.json', []).filter((w: any) => w.status === 'running');
    let s = pruneDone(capacity(), new Set(running.map((w: any) => w.name)));
    const free = freeGb(), floor = parseDiskFloor(text('local.md') + text('policies.md'));
    for (const lead of Object.values(LEADS)) {
      // Ideas are read only when an IDLE line could be said: at most once a minute, never within 30 minutes of the last.
      if (!idleDue(s, lead.name, now)) continue;
      let config, ideas: ReturnType<typeof loadIdeas> = [];
      try { config = loadConfig(root); if (config.repo === lead.repo) ideas = loadIdeas(root); } catch { continue; }
      const mine = running.filter((w: any) => w.repo === lead.repo).map((w: any) => w.name);
      const busy = building(mine, ideas, openDecisions(ideas, root));
      const r = idleLine(s, lead.name, busy.length, buildLimit(config.building, free, floor), waitingWork(ideas, text(`plans/${lead.repo}.md`), mine), now);
      s = r.state;
      if (r.line) { saveCapacity(s); say(r.line); }
    }
    saveCapacity(s);
    for (const name of unshippedDue(s, now)) {
      const w = running.find((x: any) => x.name === name);
      // A worker that works again was prompted after its DONE; its next DONE restarts the clock. Asked before gh, so
      // a working worker never costs a gh call.
      if (w.pane && (await herdrCall(new Set(), ['agent', 'get', w.pane], HERDR_GET_MS)).result?.agent?.agent_status === 'working') continue;
      const merged = await mergedState(w);
      if (merged === 'unknown') continue;
      const cur = capacity();
      if (!cur.done[name] || !unshippedDue(cur, Date.now()).includes(name)) continue;
      const u = merged === 'merged' ? mergedNotCleaned(cur, name, Date.now()) : unshipped(cur, name, Date.now());
      saveCapacity(u.state);
      say(u.line);
    }
  } catch (e) { console.log(`CAPACITY error: ${e instanceof Error ? e.message : e}`); }
  finally { capacityBusy = false; }
}

// Under the Disk thin threshold (local.md, default 30 GB) on the home folder's volume, thin local Time Machine
// snapshots (src/disk.ts). The first check waits one interval, so a watcher that lives only for a test never runs
// tmutil. disk.json gets the thin's start before tmutil runs, so a watcher that dies mid-thin still counts it.
let thinning = false, diskError = '';
const freeGb = () => parseDfFreeGb(spawnSync('df', ['-k', homedir()], { encoding: 'utf8', timeout: 10_000 }).stdout ?? '');
const text = (f: string) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
function checkDisk() {
  const before = freeGb(), now = Date.now();
  const s: DiskState = { ...NEVER, ...json('disk.json', {}) };
  if (thinning || before === undefined || !thinDue(s, now, before, parseDiskThin(text('local.md')))) return;
  thinning = true;
  writeFileSync(join(root, 'disk.json'), JSON.stringify({ ...s, thinned: now }) + '\n');
  let err = '', ended = false;
  const end = (failure: string) => {
    if (ended) return;
    ended = true;
    thinning = false;
    if (failure && failure !== diskError) say(`DISK error: tmutil thinlocalsnapshots ${failure}`);
    diskError = failure;
    const r = afterThin(s, now, before, freeGb() ?? before, parseDiskFloor(text('local.md') + text('policies.md')));
    // Read again: checkSizes may have written its own keys during the thin.
    writeFileSync(join(root, 'disk.json'), JSON.stringify({ ...json('disk.json', {}), thinned: r.state.thinned, lowSaid: r.state.lowSaid }) + '\n');
    for (const l of r.lines) say(l);
  };
  const c = spawn('tmutil', THIN_ARGS, { timeout: 10 * 60_000, killSignal: 'SIGKILL' });
  c.stderr.on('data', d => { err += d; });
  c.on('error', e => end(`did not start: ${e.message}`));
  c.on('close', (code, signal) => end(code === 0 ? '' : `${signal ? `killed (${signal})` : `exited ${code}`}: ${err.trim().slice(0, 200)}`));
}

// DISK worktree and DISK swap FYI lines (sizeLines in src/disk.ts), on the thin check's interval. Sizes are measured
// with du off the event loop; one check at a time.
let sizing = false;
async function checkSizes() {
  if (sizing) return;
  sizing = true;
  try {
    const running = json('workers.json', []).filter((w: any) => w.status === 'running' && w.worktree && existsSync(w.worktree));
    const [worktrees, swap] = await Promise.all([
      Promise.all(running.map(async (w: any) => ({ name: w.name, kb: await ownKb(w.worktree, w.cloned) }))),
      swapGb(),
    ]);
    const cur = json('disk.json', {});
    const r = sizeLines(cur, Date.now(), worktrees, swap);
    writeFileSync(join(root, 'disk.json'), JSON.stringify({ ...json('disk.json', {}), ...r.state }) + '\n');
    for (const l of r.lines) say(l);
  } catch (e) { console.log(`DISK error: size check ${e instanceof Error ? e.message : e}`); }
  finally { sizing = false; }
}

// Chrome's leftover code-sign clones and oversized logs (src/disk.ts), hourly. DISK chrome and DISK log are FYI; one sweep at a time.
let sweeping = false;
async function sweepClones() {
  if (sweeping) return;
  sweeping = true;
  try {
    for (const l of capLogs()) say(logLine(l.path, l.kb));
    const r = await sweepChromeClones();
    const line = cloneLine(r.removed, r.kb);
    if (line) say(line);
  } catch (e) { console.log(`DISK error: chrome sweep ${e instanceof Error ? e.message : e}`); }
  finally { sweeping = false; }
}

// Codex approval reviews that never end (src/review-hang.ts): every 30 s look at each running Codex worker's pane, cancel
// a hung review with Escape and re-prompt, and say STALLED once it hung again after that. review-hang.json keeps the
// ages, retry counts and owed re-prompts over a re-arm, commands as hashes. Every action is logged.
const logAction = (msg: string) => appendFileSync(join(root, 'log.md'), `- ${new Date().toLocaleString('sv-SE').slice(0, 16)} review-hang ${msg}\n`);
type ReviewState = { watches: Watches; pending: Pending };
const reviewState = (): ReviewState => ({ watches: {}, pending: {}, ...json('review-hang.json', {}) });
const saveReviewState = (s: ReviewState) => {
  const f = join(root, 'review-hang.json');
  writeFileSync(`${f}.tmp`, JSON.stringify(s, null, 2) + '\n');
  renameSync(`${f}.tmp`, f);
};
// What the pane shows: its turn's status and the command under review while that turn runs. null: herdr can't tell.
async function reviewPane(pane: string) {
  const status = (await herdrCall(new Set(), ['agent', 'get', pane], HERDR_GET_MS)).result?.agent?.agent_status;
  const screen = await herdrText(['agent', 'read', pane, '--source', 'visible']);
  if (!status || screen === null) return null;
  // herdr shows a pane under review as blocked.
  const running = status === 'working' || status === 'blocked';
  return { status, over: !running, command: running ? underReview(screen) : null };
}
const stuck = (name: string, pane: string, why: string) => { logAction(`${name}: ${why}`); say(hungLine(name, pane, why)); };
// Sends the re-prompt a cancelled review is owed and forgets the debt, whichever way it went.
async function reprompt(s: ReviewState, pane: string, name: string) {
  // orch steer refuses a pane with a dialog or a draft in the box, and confirms the prompt landed.
  const r = await run(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'orch.ts'), 'steer', pane, REPROMPT], root, 60_000);
  delete s.pending[pane];
  saveReviewState(s);
  if (r?.code !== 0) return stuck(name, pane, 'cancelled, but the re-prompt did not land');
  logAction(`${name}: re-prompted`);
}
async function cancelReview(s: ReviewState, name: string, pane: string, command: string) {
  // Look again right before the key: Escape must hit that review and nothing else.
  if ((await reviewPane(pane))?.command !== command) {
    delete s.watches[pane];
    saveReviewState(s);
    return logAction(`${name}: the review ended by itself, nothing sent`);
  }
  // Owed from before the key, so a watcher that dies here sends it on its next start.
  s.pending[pane] = { name, command: commandHash(command) };
  saveReviewState(s);
  if (await herdrText(['agent', 'send-keys', pane, 'esc']) === null) {
    delete s.pending[pane];
    saveReviewState(s);
    return stuck(name, pane, 'Escape could not be sent');
  }
  const [shown = ''] = await redactLines([command.split('\n')[0]]);
  logAction(`${name}: sent Escape to a review open for 8 min: ${shown.slice(0, 60)}`);
  await herdrText(['agent', 'wait', pane, '--until', 'idle', '--until', 'done', '--timeout', '8000']);
  await reprompt(s, pane, name);
}
// A re-prompt still owed was cut off by a watcher exit. It is sent unless the Escape never arrived (the review is still
// there) or the turn runs again (it got through).
async function settlePending(s: ReviewState, workers: any[]) {
  for (const [pane, p] of Object.entries(s.pending)) {
    const now = workers.some(w => w.pane === pane && w.name === p.name) ? await reviewPane(pane) : undefined;
    if (now === null) continue;
    const reviewing = !!now?.command && commandHash(now.command) === p.command;
    if (now && !reviewing && now.status !== 'working') await reprompt(s, pane, p.name);
    else {
      delete s.pending[pane];
      if (reviewing) delete s.watches[pane];
      saveReviewState(s);
    }
  }
}
let reviewBusy = false;
async function checkReviewHangs() {
  if (reviewBusy) return;
  reviewBusy = true;
  try {
    const s = reviewState();
    const workers = json('workers.json', []).filter((w: any) => w.status === 'running' && w.kind === 'codex' && w.pane);
    await settlePending(s, workers);
    for (const w of workers) {
      const now = s.pending[w.pane] ? null : await reviewPane(w.pane);
      if (!now) continue;
      const act = look(s.watches, w.pane, now.command, now.over, Date.now());
      saveReviewState(s);
      if (act === 'cancel') await cancelReview(s, w.name, w.pane, now.command!);
      if (act === 'stalled') stuck(w.name, w.pane, 'hung again after two cancels');
    }
  } catch (e) { console.log(`STALLED error: review check: ${e instanceof Error ? e.message : e}`); }
  finally { reviewBusy = false; }
}

// Keep board.md and sessions.json fresh so new sessions get names (the plan's 10-minute refresh).
const refresh = () => spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'cli.ts')], { stdio: 'ignore' })
  .on('error', () => {});

// Workers on one repo that change the same files, reported once per pair (again when files join), so the later one merges the default branch in early.
// One run at a time: a slow fetch must not stack runs that race on overlap.json. A hung one is killed after 5 minutes.
let overlapRunning = false;
function checkOverlap() {
  if (overlapRunning) return;
  overlapRunning = true;
  let out = '', err = '';
  const c = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, 'orch.ts'), 'overlap', '--new'],
    { cwd: root, timeout: 5 * 60_000, killSignal: 'SIGKILL' });
  c.stdout.on('data', d => { out += d; });
  c.stderr.on('data', d => { err += d; });
  c.on('close', (code, signal) => {
    overlapRunning = false;
    for (const l of out.split('\n')) if (l.startsWith('OVERLAP ')) say(l);
    // A crash prints a stack; its Error: line says what went wrong. orch's own refusals are one line.
    const lines = err.trim().split('\n');
    const why = (lines.find(l => /\w*Error: /.test(l)) ?? lines.at(-1) ?? '').trim().slice(0, 200);
    if (code !== 0) console.log(`OVERLAP error: check ${signal ? `killed (${signal}, over 5 minutes)` : `exited ${code}`}: ${why}`);
  });
  c.on('error', e => { overlapRunning = false; console.log(`OVERLAP error: check did not start: ${e.message}`); });
}

// The idea bridge must always run while it is live: start it when it is down, check every minute.
// Detached, so re-arming the watcher never takes it down; launchd's copy counts as running too.
function ensureBridge() {
  let adapter: 'mock' | 'discord';
  try { adapter = loadConfig(root).adapter; } catch (e) { say(`BRIDGE error: ideas/config.json: ${e instanceof Error ? e.message : e}`); return; }
  const running = spawnSync('pgrep', ['-f', 'src/ideas-run.ts'], { encoding: 'utf8' }).stdout.trim() !== '';
  if (!bridgeShouldStart(adapter, existsSync(join(root, 'ideas', 'off')), running)) return;
  // Double fork through sh, so the bridge's parent is launchd and stopping the watcher's process tree leaves it running.
  const log = join(homedir(), 'Library', 'Logs', 'orch.ideas.log');
  const r = spawnSync('/bin/sh', ['-c', `nohup npm run -s ideas >> '${log}' 2>&1 < /dev/null &`], { cwd: root, encoding: 'utf8' });
  say(r.status === 0 ? 'BRIDGE started (it was down)' : `BRIDGE error: could not start: ${r.stderr.trim()}`);
}

// The decision queue page (src/queue-run.ts) the same way, checked every minute. Its port answering counts as running,
// not a process match: workers run their own copies on other ports. A repeated error is printed once until it changes.
const queuePort = Number(process.env.ORCH_QUEUE_PORT ?? 7390);
const queueUp = () => fetch(`http://127.0.0.1:${queuePort}/api/queue`, { signal: AbortSignal.timeout(20_000) })
  .then(r => r.ok, () => false);
let queueBusy = false, queueError = '';
async function ensureQueue() {
  // ORCH_QUEUE=off: tests and second copies of the watcher must not start a page that outlives them.
  if (queueBusy || process.env.ORCH_QUEUE === 'off') return;
  queueBusy = true;
  try {
    if (await queueUp()) { queueError = ''; return; }
    const log = join(homedir(), 'Library', 'Logs', 'orch.queue.log');
    const script = join(import.meta.dirname, 'queue-run.ts');
    const r = spawnSync('/bin/sh', ['-c', `nohup '${process.execPath}' --experimental-strip-types --no-warnings '${script}' >> '${log}' 2>&1 < /dev/null &`], { cwd: root, encoding: 'utf8' });
    let up = false;
    for (let i = 0; i < 10 && !up && r.status === 0; i++) { await new Promise(res => setTimeout(res, 500)); up = await queueUp(); }
    // A crash ends with node's version banner; its Error: line says what went wrong.
    const tail = () => {
      try { const ls = readFileSync(log, 'utf8').trim().split('\n').slice(-30); return (ls.findLast(l => /\w*Error: /.test(l)) ?? ls.at(-1) ?? '').trim().slice(0, 200); }
      catch { return ''; }
    };
    const msg = up ? '' : r.status !== 0 ? `could not start: ${r.stderr.trim()}` : `did not come up on port ${queuePort}: ${tail()}`;
    // The page prints a one-time tailnet login link on start; orch relays it to the user's phone.
    const login = () => { try { return [...readFileSync(log, 'utf8').matchAll(/^queue login link \(one use\): (\S+)$/gm)].at(-1)?.[1] ?? ''; } catch { return ''; } };
    if (up) console.log(`QUEUE started on http://127.0.0.1:${queuePort} (it was down)${login() ? `; tailnet login link (one use): ${login()}` : ''}`);
    else if (msg !== queueError) console.log(`QUEUE error: ${msg}`);
    queueError = msg;
  } finally { queueBusy = false; }
}
if (me) startLeadSide(me); else startOrchSide();

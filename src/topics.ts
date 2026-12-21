// Topics: what orch is working on, one file each in topics/<id>.json, and where each one stands. Pure; the CLI is
// src/topics-io.ts (`orch topic`), the cockpit page reads them through src/queue-run.ts.
import type { Worker } from './dispatch.ts';
import type { Item } from './queue.ts';
import type { RoutineState } from './routines.ts';
import type { Ref, Turn } from './tags.ts';

export const STAGES = ['new', 'plan', 'build', 'check', 'you', 'shipped'] as const;
export type Stage = typeof STAGES[number];
export const isStage = (s: string): s is Stage => (STAGES as readonly string[]).includes(s);
// who: 'you' (Lucas), 'orch', or a worker's name. stage: the event moved the topic there. ref: what the event is
// about, a url or a local file (a review, a decision), opened from the timeline.
// worker: the worker a log.md event belongs to (derived only, never stored), so its PR or review puts only that
// worker in check.
export type TopicEvent = { ts: string; who: string; text: string; stage?: Stage; ref?: string; worker?: string };
// url: an http(s) link or an absolute local path (a markdown file, a screenshot, a clip).
export type TopicLink = { label: string; url: string };
export type Topic = {
  id: string; title: string; stage: Stage; line: string; summary: string; links: TopicLink[]; events: TopicEvent[];
  opened: string; closed?: string;
  // Worker names, repos, routine names and idea ids that belong to this topic besides its own id.
  match?: string[];
  // Made by `orch run` or `orch address` for one worker: its id is a worker's name, never a repo match.
  auto?: true;
  // Lucas's own words (or the task) the topic was opened from, kept when title is rewritten as a ticket title.
  asked?: string;
  // Set when a person wrote the title (`topic set title`): the model's retitle --all leaves it alone.
  titleBy?: 'hand';
};

export const validTopicId = (id: string) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);

// A topic file as read from disk; anything malformed is null, so one broken file never hides the others.
export function parseTopic(raw: string): Topic | null {
  try {
    const t = JSON.parse(raw);
    if (!t || !validTopicId(String(t.id)) || typeof t.title !== 'string' || !isStage(String(t.stage))) return null;
    const events = Array.isArray(t.events) ? t.events.filter((e: TopicEvent) => e && typeof e.ts === 'string' && typeof e.text === 'string') : [];
    const links = Array.isArray(t.links) ? t.links.filter((l: TopicLink) => l && typeof l.url === 'string') : [];
    return {
      id: t.id, title: t.title, stage: t.stage, line: String(t.line ?? ''), summary: String(t.summary ?? ''),
      links: links.map((l: TopicLink) => ({ label: String(l.label || l.url), url: l.url })),
      events: events.map((e: TopicEvent) => ({ ts: e.ts, who: String(e.who || 'orch'), text: e.text, ...(e.stage && isStage(e.stage) ? { stage: e.stage } : {}), ...(typeof e.ref === 'string' && e.ref ? { ref: e.ref } : {}) })),
      opened: String(t.opened ?? ''), ...(t.closed ? { closed: String(t.closed) } : {}),
      ...(Array.isArray(t.match) && t.match.length ? { match: t.match.map(String) } : {}),
      ...(t.auto === true ? { auto: true as const } : {}),
      ...(typeof t.asked === 'string' && t.asked ? { asked: t.asked } : {}),
      ...(t.titleBy === 'hand' ? { titleBy: 'hand' as const } : {}),
    };
  } catch { return null; }
}
export const renderTopic = (t: Topic) => `${JSON.stringify(t, null, 2)}\n`;

// The CLI's changes, each a new topic or the reason it can't be made.
export type Op =
  | { op: 'new'; id: string; title: string; match?: string[]; auto?: boolean; asked?: string }
  | { op: 'retitle'; title: string; from: string; force?: boolean }
  | { op: 'move'; stage: string; who?: string }
  | { op: 'note'; text: string; who?: string; at?: string; ref?: string }
  | { op: 'link'; label: string; url: string }
  | { op: 'set'; field: string; text: string }
  | { op: 'match'; names: string[] }
  | { op: 'close' } | { op: 'reopen' };

export function applyOp(t: Topic | null, o: Op, now: string): Topic | string {
  if (o.op === 'new') {
    if (t) return `topic ${o.id} exists already`;
    if (!validTopicId(o.id)) return `${o.id}: an id is lowercase letters, digits and dashes, at most 40`;
    if (!o.title.trim()) return 'a topic needs a title';
    return { id: o.id, title: o.title.trim(), stage: 'new', line: '', summary: '', links: [], events: [{ ts: now, who: 'orch', text: 'opened the topic', stage: 'new' }], opened: now, ...(o.match?.length ? { match: o.match } : {}), ...(o.auto ? { auto: true as const } : {}), ...(o.asked?.trim() ? { asked: o.asked.trim() } : {}) };
  }
  if (!t) return 'no such topic';
  switch (o.op) {
    case 'move':
      if (!isStage(o.stage)) return `${o.stage} is not a stage (${STAGES.join(', ')})`;
      return { ...t, stage: o.stage, events: [...t.events, { ts: now, who: o.who || 'orch', text: `moved to ${o.stage}`, stage: o.stage }] };
    case 'note':
      if (!o.text.trim()) return 'a note needs text';
      return { ...t, events: [...t.events, { ts: o.at || now, who: o.who || 'orch', text: o.text.trim(), ...(o.ref ? { ref: o.ref } : {}) }].sort((a, b) => a.ts.localeCompare(b.ts)) };
    case 'link': {
      if (!o.url.trim()) return 'a link needs a url or a path';
      const links = t.links.filter(l => l.url !== o.url);
      return { ...t, links: [...links, { label: o.label.trim() || o.url, url: o.url.trim() }] };
    }
    case 'set':
      if (!['title', 'line', 'summary'].includes(o.field)) return `${o.field}: set title, line or summary`;
      return { ...t, [o.field]: o.text.trim(), ...(o.field === 'title' ? { titleBy: 'hand' as const } : {}) };
    case 'retitle': {
      if (!o.title.trim()) return 'a topic needs a title';
      // The model answers seconds after it read the topic: a title written meanwhile, or by hand, is not overwritten.
      if (t.title !== o.from) return 'the title changed meanwhile';
      if (t.titleBy === 'hand' && !o.force) return 'the title was set by hand';
      const { titleBy: _, ...rest } = t;
      return { ...rest, title: o.title.trim(), ...(t.asked || !o.from.trim() ? {} : { asked: o.from.trim() }) };
    }
    case 'match':
      return { ...t, match: [...new Set([...(t.match ?? []), ...o.names.filter(Boolean)])] };
    case 'close':
      return t.closed ? 'already closed' : { ...t, closed: now, events: [...t.events, { ts: now, who: 'you', text: 'closed the topic' }] };
    case 'reopen': {
      if (!t.closed) return 'not closed';
      const { closed: _, ...open } = t;
      return { ...open, events: [...t.events, { ts: now, who: 'you', text: 'reopened the topic' }] };
    }
  }
}

// Where `orch run` and `orch address` put a worker, so no work is invisible: the open topic given, else the newest open
// topic that matches one of its names (its own name before its repo), else a new topic named after the worker alone:
// id and match from its names, never the bare repo, so it never swallows later unrelated work in that repo. names: the
// worker's name (a pair's name and both halves; an address worker's repo-pr<n>). taken: ids on disk that did not
// parse, so a new topic never overwrites one. routine: a routine's worker joins only a topic that names the routine,
// else none (how 'none'): the cockpit's routines section shows it, and it never makes a topic.
export type Placement = { how: 'given' | 'matched'; id: string } | { how: 'new'; id: string; title: string; match: string[] } | { how: 'none' };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
// Text from outside (a task, a PR title) as a topic title: one line, no control or direction characters, at most n.
export const cleanTitle = (s: string, n = 80) =>
  short(s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim(), n);
export function placeWorker(topics: Topic[], w: { names: string[]; repo: string; task: string; routine?: string }, given?: string, taken: string[] = []): Placement | string {
  const open = topics.filter(t => !t.closed);
  if (given) {
    const t = topics.find(x => x.id === given);
    if (!t) return `no topic ${given} (orch topic list)`;
    return t.closed ? `topic ${given} is closed; orch topic reopen ${given} first` : { how: 'given', id: given };
  }
  const newest = (ts: Topic[]) => [...ts].sort((a, b) => b.opened.localeCompare(a.opened))[0];
  if (w.routine) {
    const t = newest(open.filter(x => names(x).has(w.routine!)));
    return t ? { how: 'matched', id: t.id } : { how: 'none' };
  }
  const hit = newest(open.filter(t => w.names.some(n => names(t).has(n)))) ?? newest(open.filter(t => repoNames(t).has(w.repo)));
  if (hit) return { how: 'matched', id: hit.id };
  const used = new Set([...topics.map(t => t.id), ...taken]);
  const base = slug(w.names[0]);
  if (!validTopicId(base)) return `no topic id from ${w.names[0]}; give one with --topic`;
  const id = [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `${base.slice(0, 37)}-${n}`)].find(b => !used.has(b));
  if (!id) return `no free topic id for ${w.names[0]}; give one with --topic`;
  const title = cleanTitle(w.task.split('\n').find(l => l.trim()) ?? '') || w.names[0];
  return { how: 'new', id, title, match: [...new Set(w.names)].filter(n => n !== id) };
}

// Everything the ledger says about the topics besides their own files.
export type Signals = {
  // orch's folder, for the files events point at.
  root: string;
  workers: Worker[];
  // Open asks (src/queue.ts), the decision files (open or not), and log.md.
  items: Item[];
  decisions: { id: string; md: string }[];
  log: string;
  routines: Record<string, RoutineState>;
  // Each routine's result line by name, from notes (routineResult).
  results?: Record<string, string>;
  // herdr's live panes; a running worker whose pane is gone is parked and moves no topic. Absent: all count.
  live?: { has(pane: string): boolean } | null;
  // orch's own turns from the feed, each with the refs its prompts and reply carry (src/tags.ts), and each to-do's
  // topic, so a to-do's messages join its topic.
  turns?: Turn[];
  todoTopic?: (id: string) => string | undefined;
  // Each running worker's heartbeat (src/progress.ts): its newest tool call and whether it went quiet while working.
  lanes?: Record<string, { last?: string; stalled: boolean }>;
};

const field = (md: string, k: string) => md.match(new RegExp(`^- ${k}: (.*)$`, 'm'))?.[1]?.trim() ?? '';
export const names = (t: Topic) => new Set([t.id, ...(t.match ?? [])]);
// The names that match a repo: an auto topic's id is a worker's name, so only its match list counts.
const repoNames = (t: Topic) => t.auto ? new Set(t.match ?? []) : names(t);
// A worker without a topic field: a routine's by the routine name alone, others by name or repo.
const workerOf = (t: Topic, w: Worker) => w.topic ? w.topic === t.id
  : w.routine ? names(t).has(w.routine) : names(t).has(w.name) || repoNames(t).has(w.repo);
// A name's current worker: its running record, else its newest; older records under a reused name are history and
// never place it.
export const currentWorker = (workers: Worker[], name: string): Worker | undefined =>
  workers.find(w => w.name === name && w.status === 'running')
  ?? workers.filter(w => w.name === name).sort((a, b) => (b.started ?? '').localeCompare(a.started ?? ''))[0];
const shadowed = (w: Worker, workers: Worker[]) => w.status !== 'running' && workers.some(x => x.name === w.name && x.status === 'running');
// The topic's workers: running ones, and closed ones started since it opened (a repo match would pull in its history)
// unless a running worker has taken over the name.
const workersOf = (t: Topic, workers: Worker[]) =>
  workers.filter(w => workerOf(t, w) && !shadowed(w, workers) && (w.status === 'running' || (w.started ?? '') >= t.opened.slice(0, 16)));
// The open topic each running worker belongs to, by its own record, first in the order given (the board's).
export function workerTopics(open: Topic[], workers: Worker[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const w of workers.filter(x => x.status === 'running')) {
    const t = open.find(x => !x.closed && workerOf(x, w));
    if (t && !out.has(w.name)) out.set(w.name, t.id);
  }
  return out;
}
// A decision names its topic (`- Topic: <id>`), or the topic lists it, or its session is one of the topic's workers
// or routines; by session only while it is open or when it was opened since the topic was, so a repo or routine match
// doesn't pull in its whole history.
export function decisionOf(t: Topic, d: { id: string; md: string }, workers: Worker[]): boolean {
  const topic = field(d.md, 'Topic');
  if (topic) return topic === t.id;
  if (names(t).has(d.id)) return true;
  const open = (field(d.md, 'Status').split(/\s/)[0] || 'open') === 'open';
  if (!open && field(d.md, 'Opened').slice(0, 16) < t.opened.slice(0, 16)) return false;
  const session = field(d.md, 'Session').split(/[\s(]/)[0];
  if (!session) return false;
  // A worker placed on a topic belongs there alone, even when another topic still lists its name.
  const w = currentWorker(workers, session);
  if (w?.topic) return w.topic === t.id;
  return names(t).has(session) || (!!w && workerOf(t, w));
}

// The topic an ask belongs to: by its decision, its worker, or its idea.
export function askTopic(topics: Topic[], item: Item, s: Pick<Signals, 'workers' | 'decisions'>): Topic | undefined {
  const open = topics.filter(t => !t.closed);
  if (item.kind === 'decision') {
    const d = s.decisions.find(x => x.id === item.key);
    return d && open.find(t => decisionOf(t, d, s.workers));
  }
  const name = item.key.match(/^(?:worker:|idea:|deploy:)([^@]+)@/)?.[1] ?? item.who.split(/[\s(]/)[0];
  const w = currentWorker(s.workers, name);
  return open.find(t => (w ? workerOf(t, w) : names(t).has(name)));
}

const LOG_LINE = /^- (\d{4}-\d\d-\d\d \d\d:\d\d) (\S+) (.*)$/gm;
const short = (s: string, n = 90) => s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;

// log.md's orch lines, parsed once per log text (every topic reads the same log), with the PR each open-pr line
// opened and each routine's newest run.
type LogEntry = { ts: string; verb: string; rest: string; name: string };
let parsed: { log: string; entries: LogEntry[]; prOf: Map<string, string>; lastRun: Map<string, string> } | null = null;
function parseLog(log: string) {
  if (parsed?.log === log) return parsed;
  const entries: LogEntry[] = [], prOf = new Map<string, string>(), lastRun = new Map<string, string>();
  for (const [, ts, verb, rest] of log.matchAll(LOG_LINE)) {
    const name = rest.split(/[\s:(]/)[0];
    entries.push({ ts, verb, rest, name });
    const pr = verb === 'open-pr' ? rest.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/) : null;
    if (pr) prOf.set(`${pr[1]}#${pr[2]}`, name);
    if (verb === 'routine' && ts > (lastRun.get(name) ?? '')) lastRun.set(name, ts);
  }
  return (parsed = { log, entries, prOf, lastRun });
}

// The events log.md holds for a topic: its workers' runs, gates, reviews, PRs, merges and cleanups, its decisions and
// its routines' runs, from the topic's opening on.
export function logEvents(t: Topic, s: Signals): TopicEvent[] {
  const mine = workersOf(t, s.workers);
  const workerNames = new Set(mine.map(w => w.name));
  const repos = new Set([...mine.map(w => w.repo), ...repoNames(t)]);
  const branches = new Set(mine.flatMap(w => [w.branch, w.prHead].filter(Boolean).map(b => String(b))));
  const decisions = new Set(s.decisions.filter(d => decisionOf(t, d, s.workers)).map(d => d.id));
  const out: TopicEvent[] = [];
  const log = parseLog(s.log);
  const since = t.opened.slice(0, 16);
  for (const { ts, verb, rest, name } of log.entries) {
    if (ts < since) continue;
    let e: TopicEvent | null = null;
    if (verb === 'run' && workerNames.has(name)) e = { ts, who: 'orch', text: `started ${name}: ${short(rest.split(/\): /).slice(1).join('): ') || rest, 80)}`, stage: 'build' };
    else if (verb === 'gates' && workerNames.has(name.replace(/:$/, ''))) e = { ts, who: name.replace(/:$/, ''), text: `gates: ${rest.split(': ').slice(1).join(': ')}`, ...(/all passed/.test(rest) ? { stage: 'check' as const } : {}) };
    else if (verb === 'review') {
      const r = rest.match(/^(\S+) (\S+): (.*) -> reviews\/(\S+)$/);
      if (r && (repos.has(r[1]) && (branches.has(r[2]) || [...branches].some(b => r[2].startsWith(`${b}-`)) || repoNames(t).has(r[1])))) {
        const by = mine.find(w => w.repo === r[1] && [w.branch, w.prHead].some(b => b && (r[2] === b || r[2].startsWith(`${b}-`))));
        e = { ts, who: 'orch', text: `review of ${r[1]}: ${r[3]}`, stage: 'check', ref: `${s.root}/reviews/${r[4]}`, ...(by ? { worker: by.name } : {}) };
      }
    } else if (verb === 'open-pr' && workerNames.has(name)) {
      const url = rest.match(/https:\S+/)?.[0];
      e = { ts, who: 'orch', text: `opened ${url?.match(/\/([^/]+)\/pull\/(\d+)/)?.slice(1).join(' #') ?? 'a PR'}`, stage: 'check', worker: name, ...(url ? { ref: url } : {}) };
    }
    else if (verb === 'merge') {
      const r = rest.match(/^(\S+) #(\d+) \(([^)]*)\): squash-merged/);
      // Only a PR one of the topic's own workers opened or addressed (pr<n> on that repo) ships it; another topic's
      // merge in the same repo does not.
      if (r && (workerNames.has(log.prOf.get(`${r[1]}#${r[2]}`) ?? '') || mine.some(w => w.name === `pr${r[2]}` && w.repo === r[1]))) e = { ts, who: 'orch', text: `merged ${r[1]} #${r[2]}`, stage: 'shipped' };
    } else if (verb === 'cleanup' && workerNames.has(name)) e = { ts, who: 'orch', text: `${name} closed` };
    else if (verb === 'decision') {
      const r = rest.match(/^new (D-\d+): (.*)$/);
      if (r && decisions.has(r[1])) e = { ts, who: 'orch', text: `${r[1]} asks you: ${short(r[2])}`, ref: `${s.root}/decisions/${r[1]}.md` };
    } else if (verb === 'routine' && names(t).has(name)) {
      // The notes' result belongs to the newest run only; older runs keep their own log line.
      const result = log.lastRun.get(name) === ts ? s.results?.[name] : undefined;
      e = { ts, who: name, text: result ?? rest.split(': ').slice(1).join(': ') };
    }
    if (e) out.push(e);
  }
  return out;
}

// Whether a ref points at this topic: its id, a to-do on it, a decision of it, or a worker, routine or idea it has.
export function refersTo(t: Topic, r: Ref, s: Signals): boolean {
  if (r.kind === 'topic') return r.id === t.id;
  if (r.kind === 'todo') return s.todoTopic?.(r.id) === t.id;
  if (r.kind === 'decision') { const d = s.decisions.find(x => x.id === r.id); return !!d && decisionOf(t, d, s.workers); }
  const w = currentWorker(s.workers, r.id);
  return w ? workerOf(t, w) : names(t).has(r.id);
}
const stampOf = (iso: string) => {
  const d = new Date(iso), p = (n: number) => String(n).padStart(2, '0');
  return isNaN(d.getTime()) ? iso.slice(0, 16).replace('T', ' ') : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
// The events orch's tagged turns give a topic, from its opening on: Lucas's words that are not on it yet (a decision
// answer, a to-do message, an answer to a worker; a topic note from the cockpit is stored already) and orch's reply.
// A stored event with the same words stands for it.
export function turnEvents(t: Topic, s: Signals): TopicEvent[] {
  const out: TopicEvent[] = [];
  const since = t.opened.slice(0, 16);
  const stored = new Set(t.events.map(e => `${e.who}\n${e.text}`));
  const add = (e: TopicEvent) => { if (e.ts >= since && !stored.has(`${e.who}\n${e.text}`)) out.push(e); };
  for (const turn of s.turns ?? []) {
    if (!turn.refs.some(r => refersTo(t, r, s))) continue;
    for (const p of turn.prompts)
      if (p.lucas && p.lucas.how !== 'topic' && p.lucas.how !== 'new' && p.refs.some(r => refersTo(t, r, s))) add({ ts: stampOf(p.ts), who: 'you', text: short(p.lucas.words, 300) });
    if (turn.reply && turn.end) add({ ts: stampOf(turn.end), who: 'orch', text: short(turn.reply, 300) });
  }
  return out;
}

// What a topic is doing now, several at once: its workers building (last: the newest tool call among them, so the page
// pulses while one is fresh), in check, gone quiet while working; asks waiting on Lucas; or shipped with nothing left.
export type Chip =
  | { kind: 'building'; n: number; last?: string }
  | { kind: 'checking'; n: number }
  | { kind: 'you'; ids: string[] }
  | { kind: 'stalled'; names: string[] }
  | { kind: 'shipped' };

export type TopicView = Topic & {
  // The stage derived from what runs and waits now, else the latest move. chips: the live state the page shows.
  stage: Stage; chips: Chip[]; live: boolean; moved: string; asks: string[]; workers: string[]; decisions: string[];
};

// A running worker builds the topic or is in check (its gates passed, a review ran or a PR opened since it started),
// or has stalled (its heartbeat says so). An open ask makes it wait on you beside that, never instead of it. Without
// either, the newest event that moved the topic, stored or from the log.
export function deriveTopic(t: Topic, s: Signals): TopicView {
  const events = [...t.events, ...logEvents(t, s), ...turnEvents(t, s)].sort((a, b) => a.ts.localeCompare(b.ts));
  const mine = s.items.filter(i => askTopic([t], i, s)?.id === t.id);
  const asks = mine.map(i => i.key);
  const running = s.workers.filter(w => w.status === 'running' && (!s.live || s.live.has(w.pane)) && workerOf(t, w));
  const inCheck = (w: Worker) => events.some(e => e.stage === 'check' && e.ts >= (w.started ?? '').slice(0, 16)
    && (e.worker ? e.worker === w.name : e.who === w.name || e.text.includes(w.name)));
  const stalled = running.filter(w => s.lanes?.[w.name]?.stalled);
  const checking = running.filter(w => !stalled.includes(w) && inCheck(w));
  const building = running.filter(w => !stalled.includes(w) && !checking.includes(w));
  const moved = events.filter(e => e.stage).at(-1);
  const stage: Stage = running.length ? (checking.length && !building.length ? 'check' : 'build') : asks.length ? 'you' : moved?.stage ?? t.stage;
  const last = building.map(w => s.lanes?.[w.name]?.last ?? '').sort().at(-1);
  const chips: Chip[] = [
    ...mine.length ? [{ kind: 'you' as const, ids: [...new Set(mine.map(i => i.kind === 'decision' ? i.key : i.key.match(/^\w+:([^@]+)@/)?.[1] || i.kind))] }] : [],
    ...building.length ? [{ kind: 'building' as const, n: building.length, ...(last ? { last } : {}) }] : [],
    ...checking.length ? [{ kind: 'checking' as const, n: checking.length }] : [],
    ...stalled.length ? [{ kind: 'stalled' as const, names: stalled.map(w => w.name) }] : [],
    ...!running.length && stage === 'shipped' ? [{ kind: 'shipped' as const }] : [],
  ];
  return {
    ...t, stage, chips, events, live: running.length > 0, moved: events.at(-1)?.ts ?? t.opened, asks,
    workers: [...new Set(workersOf(t, s.workers).map(w => w.name))],
    decisions: s.decisions.filter(d => decisionOf(t, d, s.workers)).map(d => d.id),
  };
}

// The order the cockpit lists them: waiting on you, then live work, then the rest, shipped last; inside each, most
// recently moved first.
const rank = (t: TopicView) => t.chips.some(c => c.kind === 'you') || t.stage === 'you' ? 0 : t.live ? 1 : t.stage === 'shipped' ? 3 : 2;
// Archived topics are only listed, so their timelines are never derived.
export function topicBoard(topics: Topic[], s: Signals): { open: TopicView[]; closed: Topic[] } {
  const byMove = (a: TopicView, b: TopicView) => rank(a) - rank(b) || b.moved.localeCompare(a.moved);
  return {
    open: topics.filter(t => !t.closed).map(t => deriveTopic(t, s)).sort(byMove),
    closed: topics.filter(t => t.closed).sort((a, b) => String(b.closed).localeCompare(String(a.closed))),
  };
}

// What the cockpit's "Tell orch about this topic" box sends: the topic named, its title quoted as data (it may come
// from a PR title someone else wrote), then the user's words.
export const topicMessage = (t: Pick<Topic, 'id' | 'title'>, words: string) =>
  `Topic ${t.id} (title, not Lucas's words: ${JSON.stringify(cleanTitle(t.title, 120))}): Lucas wrote: "${words.trim()}"`;

// Titles written by the model (Now line config): a ticket title of 2 to 6 words naming the work, never Lucas's sentence.
export const TITLE_SYSTEM = 'You name work items for a project board. Reply with only a title: a noun phrase of 2 to 6 words that names the work, like a ticket title. Examples: "Evrloot 3D item models", "Cockpit as phone app", "Würth HENRY status deck". Never a sentence, no verb phrase like "I want to", no trailing punctuation, no quotes. Use the language of the input.';
export type TitleInput = { asked: string; line?: string; summary?: string };
export const titlePrompt = (i: TitleInput) =>
  [`Lucas's words: ${cleanTitle(i.asked, 400)}`, i.line?.trim() && `Current state: ${cleanTitle(i.line, 200)}`, i.summary?.trim() && `Summary: ${cleanTitle(i.summary, 400)}`, 'Title:'].filter(Boolean).join('\n');
// The model's reply as a title, or null when it is not one (empty, more than 6 words, a single word, too long).
export function cleanModelTitle(raw: string): string | null {
  // An Ollama reply comes as JSON ({"title": "..."}): take the title; any other JSON or brackets is no title.
  if (/^\s*[{[]/.test(raw)) {
    try { const o = JSON.parse(raw); raw = o && typeof o === 'object' && !Array.isArray(o) && typeof o.title === 'string' ? o.title : ''; } catch { return null; }
  }
  if (/[{}[\]]/.test(raw)) return null;
  const line = raw.split('\n').map(l => l.trim()).find(Boolean) ?? '';
  const t = cleanTitle(line.replace(/^(title|titel)\s*:\s*/i, '').replace(/^[\s"'`*#_“”‘’„«»]+|[\s"'`*_“”‘’„«»]+$/g, '').replace(/[\s.!?:;,\u2013\u2014-]+$/u, ''), 200);
  const words = t.split(' ').filter(Boolean).length;
  return t && words >= 2 && words <= 6 && t.length <= 60 ? t : null;
}

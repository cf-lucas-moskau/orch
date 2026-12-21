// Live progress of a running worker, for the cockpit's topic card. Pure; src/queue-run.ts reads the heartbeat
// (feed/tools/<date>.jsonl, one line per tool call, written by hooks/orch-feed.sh), the worker's own marks
// (progress/<name>.jsonl, written by `orch progress`) and the files, and calls lane() once per worker: the one place a
// worker's live state is assembled.
import { isAbsolute, join, normalize } from 'node:path';
import type { Worker } from './dispatch.ts';

export type PlanStatus = 'pending' | 'in_progress' | 'completed';
export type PlanItem = { text: string; status: PlanStatus };
// One heartbeat line. target: the command's first words or the file, redacted. paths: files the call named (an image
// it wrote, rendered or opened). plan: a whole checklist (Claude's TodoWrite, Codex's update_plan). task: one entry of
// Claude's task list (TaskCreate has a subject, TaskUpdate an id and a status).
export type ToolCall = {
  ts: string; sid: string; cwd: string; tool: string; target: string; agent?: string;
  paths?: string[]; plan?: PlanItem[]; task?: { id?: string; subject?: string; status?: string };
};
// What `orch progress <step> "<line>" [--eta 10m]` appends. step: a number or the step's words.
export type Mark = { ts: string; step: string; text: string; eta?: number };

export type StepState = 'done' | 'current' | 'todo';
export type Lane = {
  name: string; kind: string; repo: string; started: string;
  // The newest tool call (ISO) and how many since the worker started.
  last?: string; calls: number;
  // Tool calls per SPARK_MS bucket; at: the first bucket's start (epoch ms), so the page can slide it as time passes.
  spark: { at: number; counts: number[] };
  // brief: its numbered steps, unticked; progress: ticked by orch progress; plan: the worker's own checklist.
  source: 'progress' | 'plan' | 'brief' | 'none';
  steps: { text: string; state: StepState }[];
  step?: { n: number; of: number; text: string; line?: string; at: string };
  eta?: string;
  // herdr says it works, yet no tool call for STALL_MS.
  stalled: boolean;
  images: string[];
  recent: { ts: string; tool: string; target: string }[];
  // The plain-words line a small model wrote (src/now.ts), when (nowAt), whether the latest try failed (nowStale), and
  // its flags: overrun shows amber here, looping and waiting also reach orch as STALLED lines.
  now?: string; nowAt?: string; nowStale?: boolean; flags?: ('looping' | 'overrun' | 'waiting')[];
};

export const SPARK_MS = 2 * 60_000;
export const SPARK_N = 15;
export const STALL_MS = 15 * 60_000;
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const cut = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;

// The brief's top-level numbered steps, "1. Heartbeat. Make the feed hook ..." -> "Heartbeat": the run 1, 2, 3 ...
// from the first 1 on, each named by its first sentence. A list that restarts at 1 (a nested one) ends the run.
export function parseSteps(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^ ?(\d{1,2})[.)]\s+(\S.*)$/);
    if (!m) continue;
    const n = Number(m[1]);
    if (n === out.length + 1) out.push(cut(m[2].split(/(?<=[^\s.]{2}[.!?:])\s/)[0].replace(/[.:]$/, '').trim(), 70));
    else if (n === 1 && out.length) break;
  }
  return out;
}

// The worker's own checklist as its heartbeat built it: a whole TodoWrite or update_plan list replaces it, TaskCreate
// adds an entry (Claude numbers them 1, 2, 3 in order), TaskUpdate changes one's status or drops a deleted one.
export function planOf(calls: ToolCall[]): PlanItem[] {
  let plan: (PlanItem & { id?: string })[] = [];
  let next = 1;
  for (const c of calls) {
    if (c.plan) { plan = c.plan.map(p => ({ ...p })); continue; }
    if (!c.task) continue;
    if (c.tool === 'TaskCreate' && c.task.subject) plan.push({ id: String(next++), text: cut(c.task.subject, 80), status: 'pending' });
    else if (c.tool === 'TaskUpdate' && c.task.id) {
      if (c.task.status === 'deleted') plan = plan.filter(p => p.id !== c.task!.id);
      else plan = plan.map(p => p.id !== c.task!.id ? p : {
        ...p, ...(isStatus(c.task!.status) ? { status: c.task!.status } : {}), ...(c.task!.subject ? { text: cut(c.task!.subject, 80) } : {}),
      });
    }
  }
  return plan.map(({ text, status }) => ({ text, status }));
}
const isStatus = (s?: string): s is PlanStatus => s === 'pending' || s === 'in_progress' || s === 'completed';

// Bounds a mark must keep, in the CLI and again when the cockpit reads one.
export const MAX_STEP = 99;
export const MAX_ETA = 24 * 60;
const stepNo = (s: string) => /^\d{1,2}$/.test(s) && +s >= 1 && +s <= MAX_STEP ? +s : undefined;

type Checklist = Pick<Lane, 'source' | 'steps' | 'step' | 'eta'>;
// The marks win, then the worker's own plan, then the brief's steps unticked. Marks tick the brief's list in order: a
// number or the words of a brief step make it current; a step the brief doesn't have is put in after the current one,
// so a verification step joins the list and the brief's remaining steps stay.
export function checklist(brief: string[], marks: Mark[], plan: PlanItem[]): Checklist {
  const ms = [...marks].sort((a, b) => a.ts.localeCompare(b.ts));
  const last = ms.at(-1);
  if (last) {
    const list = brief.map(text => ({ text, key: text.toLowerCase() }));
    let cur = -1;
    for (const m of ms) {
      const n = stepNo(m.step);
      const w = m.step.toLowerCase().trim();
      let i = n !== undefined ? (n <= brief.length ? list.findIndex(x => x.key === brief[n - 1].toLowerCase()) : list.findIndex(x => x.key === `#${n}`))
        : list.findIndex(x => x.key === w || x.key.includes(w) || w.includes(x.key));
      if (i < 0) {
        // A number past the brief goes at the end; words go right after the current step.
        i = n !== undefined ? list.length : cur + 1;
        list.splice(i, 0, n !== undefined ? { text: m.text, key: `#${n}` } : { text: m.step, key: w });
      }
      cur = i;
    }
    const due = last.eta && last.eta > 0 && last.eta <= MAX_ETA ? Date.parse(last.ts) + last.eta * 60_000 : NaN;
    const eta = Number.isFinite(due) ? new Date(due).toISOString() : undefined;
    return {
      source: 'progress', steps: list.map((x, i) => ({ text: x.text, state: i < cur ? 'done' : i === cur ? 'current' : 'todo' })),
      step: { n: cur + 1, of: list.length, text: list[cur].text, line: last.text, at: last.ts }, ...(eta ? { eta } : {}),
    };
  }
  if (plan.length) {
    const steps = plan.map(p => ({ text: p.text, state: (p.status === 'completed' ? 'done' : p.status === 'in_progress' ? 'current' : 'todo') as StepState }));
    const cur = steps.findIndex(s => s.state === 'current');
    return { source: 'plan', steps, ...(cur >= 0 ? { step: { n: cur + 1, of: steps.length, text: steps[cur].text, at: '' } } : {}) };
  }
  if (brief.length) return { source: 'brief', steps: brief.map(text => ({ text, state: 'todo' })) };
  return { source: 'none', steps: [] };
}

// A path inside dir, never dir itself and never one that climbs out of it.
export const inside = (p: string, dir: string) => {
  const d = normalize(dir).replace(/\/+$/, '');
  return !!d && normalize(p).startsWith(`${d}/`);
};

// The images the worker's calls named inside its worktree, newest call first, each once. The caller keeps those that
// exist and still resolve inside the worktree.
export function imageCandidates(calls: ToolCall[], worktree: string): string[] {
  const out: string[] = [];
  for (const c of [...calls].reverse())
    for (const p of c.paths ?? []) {
      if (!IMAGE.test(p)) continue;
      const abs = normalize(isAbsolute(p) ? p : join(c.cwd || worktree, p));
      if (inside(abs, worktree) && !out.includes(abs)) out.push(abs);
    }
  return out;
}

// Every session's calls by session id and by folder, filled as lines arrive, so finding a worker's calls looks at its
// own buckets and the folder names, never at every call of every session.
export type CallIndex = { bySid: Map<string, ToolCall[]>; byCwd: Map<string, ToolCall[]> };
export const newIndex = (): CallIndex => ({ bySid: new Map(), byCwd: new Map() });
export function addCalls(idx: CallIndex, calls: ToolCall[]) {
  for (const c of calls) {
    if (c.sid) (idx.bySid.get(c.sid) ?? idx.bySid.set(c.sid, []).get(c.sid)!).push(c);
    if (c.cwd) (idx.byCwd.get(c.cwd) ?? idx.byCwd.set(c.cwd, []).get(c.cwd)!).push(c);
  }
}
// A worker's calls since it started, in time order: its session's, or any made in its worktree (a Codex worker's record
// has no session id).
export function callsOf(idx: CallIndex, w: Pick<Worker, 'sid' | 'worktree'>, startedMs: number): ToolCall[] {
  const mine = new Set<ToolCall>(w.sid ? idx.bySid.get(w.sid) ?? [] : []);
  for (const [cwd, cs] of idx.byCwd) if (cwd === w.worktree || inside(cwd, w.worktree)) for (const c of cs) mine.add(c);
  const since = new Date(startedMs).toISOString();
  return [...mine].filter(c => c.ts >= since.slice(0, 19)).sort((a, b) => a.ts.localeCompare(b.ts));
}

// The newest Codex tool call made in a worker's worktree, or '' (src/queue.ts: it clears an approved permission prompt).
// Cheap for every poll: each matching bucket is read from its end to its newest Codex call, nothing is copied or sorted.
export function newestCodexCall(idx: CallIndex, w: Pick<Worker, 'worktree'>): string {
  let best = '';
  for (const [cwd, cs] of idx.byCwd) {
    if (cwd !== w.worktree && !inside(cwd, w.worktree)) continue;
    for (let i = cs.length - 1; i >= 0; i--) if (cs[i].agent === 'codex') { if (cs[i].ts > best) best = cs[i].ts; break; }
  }
  return best;
}

// What changes a worker's card, cheaply, for the cockpit's fingerprint: how many calls its buckets hold, the newest
// one, and whether it has been quiet past STALL_MS. Two calls in the same second still change the count.
export function pulseOf(idx: CallIndex, w: Pick<Worker, 'sid' | 'worktree'>, now: number): string {
  const buckets = [...(w.sid ? [idx.bySid.get(w.sid) ?? []] : []),
    ...[...idx.byCwd].filter(([cwd]) => cwd === w.worktree || inside(cwd, w.worktree)).map(([, cs]) => cs)];
  const n = buckets.reduce((a, b) => a + b.length, 0);
  const last = buckets.map(b => b.at(-1)?.ts ?? '').sort().at(-1) ?? '';
  return `${n}:${last}:${last && now - Date.parse(last) > STALL_MS ? 'quiet' : ''}`;
}

export type LaneInput = {
  // Its calls in time order (callsOf), its marks, the images that exist (newest first), and herdr's status for its pane.
  // since: when it started (epoch ms); marks from before are an earlier worker's under the same name.
  calls: ToolCall[]; marks: Mark[]; images: string[]; status?: string; since?: number;
  // The Now line's fields as src/now.ts laneNow gives them.
  now?: Pick<Lane, 'now' | 'nowAt' | 'nowStale' | 'flags'>;
};
// Everything the live card shows for one worker.
export function lane(w: Worker, input: LaneInput, now: number): Lane {
  const { calls } = input;
  const end = Math.floor(now / SPARK_MS) * SPARK_MS + SPARK_MS, at = end - SPARK_N * SPARK_MS;
  const counts = Array(SPARK_N).fill(0);
  for (const c of calls) {
    const t = Date.parse(c.ts);
    if (t >= at && t < end) counts[Math.floor((t - at) / SPARK_MS)]++;
  }
  const last = calls.at(-1)?.ts;
  return {
    name: w.name, kind: w.kind ?? 'claude', repo: w.repo, started: w.started,
    ...(last ? { last } : {}), calls: calls.length, spark: { at, counts },
    ...checklist(w.steps ?? [], input.marks.filter(m => !input.since || Date.parse(m.ts) >= input.since), planOf(calls)),
    stalled: input.status === 'working' && !!last && now - Date.parse(last) > STALL_MS,
    images: input.images.slice(0, 5),
    recent: calls.slice(-20).reverse().map(c => ({ ts: c.ts, tool: c.tool, target: c.target })),
    ...input.now,
  };
}

// A mark line from `orch progress`, or why not. eta: "10m", "10", "1h".
export function parseMark(args: string[], now: string): Mark | string {
  const usage = 'usage: orch progress <step-number|step words> "<one line>" [--eta <minutes>m]';
  const at = args.indexOf('--eta');
  const etaArg = at >= 0 ? args[at + 1] : undefined;
  const rest = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  const [step, ...words] = rest;
  const text = words.join(' ').replace(/\s+/g, ' ').trim();
  if (!step?.trim() || !text) return usage;
  if (/^\d+$/.test(step.trim()) && stepNo(step.trim()) === undefined) return `a step number is 1 to ${MAX_STEP}`;
  let eta: number | undefined;
  if (at >= 0) {
    const m = etaArg?.match(/^(\d{1,4})\s*(m|min|h)?$/i);
    if (!m) return `--eta takes minutes, like 10m or 1h (${usage})`;
    eta = Number(m[1]) * (m[2]?.toLowerCase() === 'h' ? 60 : 1);
    if (eta < 1 || eta > MAX_ETA) return `--eta is 1 minute to ${MAX_ETA / 60} hours`;
  }
  return { ts: now, step: cut(step.trim(), 70), text: cut(text, 200), ...(eta !== undefined ? { eta } : {}) };
}

// Lines of a jsonl file that parse as T, the rest skipped.
export function jsonLines<T>(text: string, ok: (x: any) => boolean): T[] {
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { const x = JSON.parse(line); if (x && ok(x)) out.push(x); } catch { /* a partial or foreign line */ }
  }
  return out;
}
// A mark the CLI could have written; anything else (a hand edit, an older format) is left out, never thrown on.
export const isMark = (x: any) => typeof x.ts === 'string' && Number.isFinite(Date.parse(x.ts))
  && typeof x.step === 'string' && !!x.step.trim() && x.step.length <= 70 && (!/^\d+$/.test(x.step) || stepNo(x.step) !== undefined)
  && typeof x.text === 'string' && x.text.length <= 200
  && (x.eta === undefined || (Number.isInteger(x.eta) && x.eta >= 1 && x.eta <= MAX_ETA));
export const isCall = (x: any) => x.event === 'PostToolUse' && typeof x.ts === 'string' && typeof x.tool === 'string';

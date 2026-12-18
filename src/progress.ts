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
  ts: string; sid: string; cwd: string; tool: string; target: string;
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
  // PR 2's plain-words line from a small model goes here.
  now?: string;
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

// Which brief step a mark names: its number, or the step whose words it shares.
function stepNumber(step: string, steps: string[]): number | undefined {
  if (/^\d+$/.test(step)) return Number(step) || undefined;
  const w = step.toLowerCase().trim();
  const i = steps.findIndex(s => s.toLowerCase().includes(w) || w.includes(s.toLowerCase()));
  return i >= 0 ? i + 1 : undefined;
}

type Checklist = Pick<Lane, 'source' | 'steps' | 'step' | 'eta'>;
// The marks win, then the worker's own plan, then the brief's steps unticked.
export function checklist(brief: string[], marks: Mark[], plan: PlanItem[]): Checklist {
  const ms = [...marks].sort((a, b) => a.ts.localeCompare(b.ts));
  const last = ms.at(-1);
  if (last) {
    const eta = last.eta ? new Date(Date.parse(last.ts) + last.eta * 60_000).toISOString() : undefined;
    const n = stepNumber(last.step, brief);
    if (brief.length && n) {
      const of = Math.max(brief.length, n);
      const names = Array.from({ length: of }, (_, i) => brief[i] ?? (i + 1 === n ? last.text : `Step ${i + 1}`));
      return {
        source: 'progress', steps: names.map((text, i) => ({ text, state: i + 1 < n ? 'done' : i + 1 === n ? 'current' : 'todo' })),
        step: { n, of, text: names[n - 1], line: last.text, at: last.ts }, ...(eta ? { eta } : {}),
      };
    }
    // No brief steps to tick, or a step they don't name: the marks are the list, in the order they came.
    const keys: string[] = [], names: string[] = [];
    for (const m of ms) {
      const k = m.step.toLowerCase();
      const i = keys.indexOf(k);
      if (i >= 0) { keys.splice(i, 1); names.splice(i, 1); }
      keys.push(k); names.push(/^\d+$/.test(m.step) ? m.text : m.step);
    }
    return {
      source: 'progress', steps: names.map((text, i) => ({ text, state: i === names.length - 1 ? 'current' : 'done' })),
      step: { n: names.length, of: names.length, text: names.at(-1)!, line: last.text, at: last.ts }, ...(eta ? { eta } : {}),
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

// A worker's calls: its session's, or any made in its worktree (a Codex worker's record has no session id).
export const callsOf = (w: Pick<Worker, 'sid' | 'worktree' | 'started'>, calls: ToolCall[], startedMs: number) =>
  calls.filter(c => (!!w.sid && c.sid === w.sid) || c.cwd === w.worktree || inside(c.cwd, w.worktree))
    .filter(c => Date.parse(c.ts) >= startedMs);

export type LaneInput = {
  // Its calls in time order (callsOf), its marks, the images that exist (newest first), and herdr's status for its pane.
  calls: ToolCall[]; marks: Mark[]; images: string[]; status?: string;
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
    ...checklist(w.steps ?? [], input.marks, planOf(calls)),
    stalled: input.status === 'working' && !!last && now - Date.parse(last) > STALL_MS,
    images: input.images.slice(0, 5),
    recent: calls.slice(-20).reverse().map(c => ({ ts: c.ts, tool: c.tool, target: c.target })),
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
  let eta: number | undefined;
  if (at >= 0) {
    const m = etaArg?.match(/^(\d+)\s*(m|min|h)?$/i);
    if (!m) return `--eta takes minutes, like 10m or 1h (${usage})`;
    eta = Number(m[1]) * (m[2]?.toLowerCase() === 'h' ? 60 : 1);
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
export const isMark = (x: any) => typeof x.ts === 'string' && typeof x.step === 'string' && typeof x.text === 'string';
export const isCall = (x: any) => x.event === 'PostToolUse' && typeof x.ts === 'string' && typeof x.tool === 'string';

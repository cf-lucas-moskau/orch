// The live card's "Now" line: one plain sentence a small model writes about what a running worker is doing, with
// flags rules can't see (going in circles, far past its own estimate, waiting on a question). Pure; src/now-io.ts
// reads the pane, calls the model and keeps the cache (progress/now.json), the cockpit (src/queue-run.ts) runs it every
// NOW_MS and the watcher says the looping and waiting flags as STALLED lines.
import { createHash } from 'node:crypto';
import type { Lane, ToolCall } from './progress.ts';

export type Flag = 'looping' | 'overrun' | 'waiting';
const FLAGS: Flag[] = ['looping', 'overrun', 'waiting'];

// Which model writes the line. `Now line: haiku` (the default), `Now line: ollama [model] [url]` or `Now line: off`
// in local.md; ORCH_NOW takes the same words and wins (tests, a quick switch).
export type NowConfig = { backend: 'haiku'; model: string } | { backend: 'ollama'; model: string; url: string } | { backend: 'off' };
export const OLLAMA_URL = 'http://127.0.0.1:11434';
export const OLLAMA_MODEL = 'qwen3:4b';
export function parseNowConfig(local: string, env?: string): NowConfig {
  const words = (env?.trim() || local.match(/^\s*now line:\s*(.+)$/im)?.[1] || 'haiku').trim().split(/\s+/);
  const [kind, model, url] = [words[0].toLowerCase(), words[1], words[2]];
  if (kind === 'off') return { backend: 'off' };
  if (kind === 'ollama') return { backend: 'ollama', model: model || OLLAMA_MODEL, url: (url || OLLAMA_URL).replace(/\/+$/, '') };
  return { backend: 'haiku', model: kind === 'haiku' && model ? model : 'haiku' };
}

// One call per worker per NOW_MS at most, each given NOW_TIMEOUT_MS; a flag is said at most once per worker per FLAG_MS.
export const NOW_MS = 90_000;
export const NOW_TIMEOUT_MS = 20_000;
export const FLAG_MS = 30 * 60_000;
export const CALLS = 30;
export const PANE_LINES = 40;

// What the model reads about one worker. calls: its last CALLS tool calls, oldest first, already redacted by the hook;
// pane: the last PANE_LINES lines of its terminal, redacted by src/now-io.ts before they get here.
export type NowInput = {
  name: string; step?: string; stepSince?: string; eta?: string;
  calls: Pick<ToolCall, 'ts' | 'tool' | 'target'>[]; pane: string[];
};
export function nowInput(l: Lane, calls: ToolCall[], pane: string[]): NowInput {
  const s = l.step;
  return {
    name: l.name,
    ...(s ? { step: `${s.n} of ${s.of}, ${s.text}${s.line && s.line !== s.text ? `: ${s.line}` : ''}` } : {}),
    ...(s?.at ? { stepSince: s.at } : {}), ...(l.eta ? { eta: l.eta } : {}),
    calls: calls.slice(-CALLS).map(c => ({ ts: c.ts, tool: c.tool, target: c.target })), pane: pane.slice(-PANE_LINES),
  };
}

// What changed since the last line. A working pane redraws every second (a spinner, an elapsed timer, a token count),
// so its digits and symbols are left out: only its words count.
export function nowKey(i: NowInput): string {
  const words = i.pane.map(l => l.replace(/[^\p{L}]+/gu, ' ').trim()).filter(Boolean);
  return createHash('sha1').update(JSON.stringify([i.step, i.eta, i.calls.length, i.calls.at(-1)?.ts, words])).digest('hex').slice(0, 16);
}

const clock = (iso: string) => new Date(iso).toISOString().slice(11, 19);
const mins = (ms: number) => Math.round(ms / 60_000);
export const NOW_SYSTEM = [
  'You watch one coding agent at work for its owner and tell him, in one plain sentence, what it is doing right now.',
  'Write it the way a colleague would say it out loud: the goal of the current work, not the mechanics. Never name tools',
  '(Bash, Read, Edit, Grep, TodoWrite), commands, flags or file paths unless a file name is the point. At most 20 words,',
  'present tense, no "the agent", start with a verb, English.',
  'Also set three flags, each true only when the evidence is clear:',
  'looping: it runs the same failing command or test again and again, or undoes and redoes the same change.',
  'overrun: it is far past its own estimate for the current step (the input says how far).',
  'waiting: its terminal shows a question, a menu or a permission dialog it waits on.',
  'Answer with JSON only: {"now": "...", "looping": false, "overrun": false, "waiting": false}',
].join('\n');
export function nowPrompt(i: NowInput, now: number): string {
  const due = i.eta ? Date.parse(i.eta) : NaN, since = i.stepSince ? Date.parse(i.stepSince) : NaN;
  const est = Number.isFinite(due)
    ? (now > due ? `its own estimate ran out ${mins(now - due)} min ago` : `its own estimate says ${mins(due - now)} min left`)
      + (Number.isFinite(since) ? `, ${mins(now - since)} min into the step` : '')
    : '';
  return [
    `Worker: ${i.name}`,
    `Current step: ${i.step ?? 'not reported'}${est ? ` (${est})` : ''}`,
    `Time now: ${clock(new Date(now).toISOString())} UTC`,
    '',
    `Its last ${i.calls.length} tool calls, oldest first:`,
    ...(i.calls.length ? i.calls.map(c => `${clock(c.ts)} ${c.tool} ${c.target}`) : ['(none yet)']),
    '',
    'The last lines of its terminal:',
    ...(i.pane.length ? i.pane : ['(not readable)']),
  ].join('\n');
}

// The model's answer, or undefined when it holds no usable sentence. Tolerates a code fence or words around the JSON.
export type NowReply = { text: string; flags: Flag[] };
export function parseReply(raw: string): NowReply | undefined {
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a < 0 || b <= a) return undefined;
  let o: any;
  try { o = JSON.parse(raw.slice(a, b + 1)); } catch { return undefined; }
  const text = typeof o?.now === 'string' ? o.now.replace(/\s+/g, ' ').trim() : '';
  if (!text) return undefined;
  return { text: text.length > 200 ? `${text.slice(0, 199).trimEnd()}…` : text, flags: FLAGS.filter(f => o[f] === true) };
}

// progress/now.json. Per worker name: which worker it is (id, workerId: a later worker under the same name has another,
// and an entry of an earlier one counts as none), key and tried for the next call, the last line that came back (text,
// flags, at) and whether the latest call failed (stale, with why). calls: every call of the last day, for the counts.
export type NowEntry = { id?: string; key: string; tried: string; text?: string; flags: Flag[]; at?: string; stale?: boolean; error?: string };
export const workerId = (w: { started?: string; sid?: string; pane?: string }) => [w.started ?? '', w.sid ?? '', w.pane ?? ''].join('|');
// The entry of this worker, never one a namesake before it left.
export const entryOf = (c: NowCache, name: string, id: string): NowEntry | undefined => c.workers[name]?.id === id ? c.workers[name] : undefined;
export type NowCache = { workers: Record<string, NowEntry>; calls: { at: string; ok: boolean }[] };
export const emptyCache = (): NowCache => ({ workers: {}, calls: [] });
export function readCache(text: string): NowCache {
  try {
    const o = JSON.parse(text);
    return { workers: o?.workers && typeof o.workers === 'object' ? o.workers : {}, calls: Array.isArray(o?.calls) ? o.calls : [] };
  } catch { return emptyCache(); }
}

// Whether a worker gets a call now: never twice within NOW_MS, and only when its input moved since the last line that
// came back (a failed call keeps the old key, so the next tick tries again once NOW_MS has passed).
export function due(c: NowCache, name: string, id: string, now: number, key?: string, gap = NOW_MS): boolean {
  const e = entryOf(c, name, id);
  if (!e) return true;
  if (now - Date.parse(e.tried) < gap) return false;
  return key === undefined || e.key !== key;
}

// The cache after a call: a good answer replaces the line, a failure keeps it and marks it stale. Entries of names
// not in keep (the workers running when it is written, not when the call began, so a worker started meanwhile keeps
// its line) and calls over a day old are dropped.
export function record(c: NowCache, name: string, id: string, key: string, r: NowReply | { error: string }, now: number, keep: string[]): NowCache {
  const at = new Date(now).toISOString(), old = entryOf(c, name, id);
  const entry: NowEntry = 'error' in r
    ? { ...(old ?? { key: '', flags: [] }), id, tried: at, stale: true, error: r.error.slice(0, 200) }
    : { id, key, tried: at, text: r.text, flags: r.flags, at };
  const workers = Object.fromEntries(Object.entries({ ...c.workers, [name]: entry }).filter(([n]) => keep.includes(n)));
  const calls = [...c.calls.filter(x => now - Date.parse(x.at) < 864e5), { at, ok: !('error' in r) }];
  return { workers, calls };
}
// A call about to go out: its try is noted first, so a crash or a hang mid-call still holds the next one back NOW_MS.
export function trying(c: NowCache, name: string, id: string, now: number): NowCache {
  const old = entryOf(c, name, id);
  return { ...c, workers: { ...c.workers, [name]: { ...(old ?? { key: '', flags: [] }), id, tried: new Date(now).toISOString() } } };
}

// The counts the cockpit shows: calls in the last hour, how many of those failed, calls in the last day.
export type NowUsage = { backend: string; hour: number; failed: number; day: number };
export function usage(c: NowCache, cfg: NowConfig, now: number): NowUsage {
  const hour = c.calls.filter(x => now - Date.parse(x.at) < 36e5);
  const backend = cfg.backend === 'off' ? 'off' : cfg.backend === 'haiku' ? 'Haiku' : `Ollama ${cfg.model}`;
  return { backend, hour: hour.length, failed: hour.filter(x => !x.ok).length, day: c.calls.filter(x => now - Date.parse(x.at) < 864e5).length };
}

// What the live card shows from a worker's entry (entryOf: never a namesake's).
export const laneNow = (e?: NowEntry): Pick<Lane, 'now' | 'nowAt' | 'nowStale' | 'flags'> =>
  e?.text && e.at ? { now: e.text, nowAt: e.at, ...(e.stale ? { nowStale: true } : {}), ...(e.flags.length ? { flags: e.flags } : {}) } : {};

// The STALLED lines the looping and waiting flags give orch (the orch-dispatch skill): only the flag, never the
// model's sentence (it read a pane that may hold anyone's text, so none of it reaches orch as a watcher line); only
// from a fresh line (under FRESH_MS old and not stale) of the running worker itself, never a namesake's; at most once
// per worker per FLAG_MS and never twice for the same line. said: stalled.json's keys, flagKey holding when its last
// flag was said; it names the worker by its id too, so a later namesake starts with no cooldown.
export const FRESH_MS = 10 * 60_000;
export const flagKey = (name: string, id: string) => `now:${name}:${id}`;
type Running = { name: string; pane: string; status: string; started?: string; sid?: string };
export function flagLines(c: NowCache, workers: Running[], said: Record<string, number>, now: number): { key: string; line: string }[] {
  const out: { key: string; line: string }[] = [];
  for (const w of workers.filter(x => x.status === 'running')) {
    const id = workerId(w), e = entryOf(c, w.name, id);
    const flag = e?.flags.find(f => f === 'looping' || f === 'waiting');
    if (!flag || !e?.text || !e.at || e.stale || now - Date.parse(e.at) > FRESH_MS) continue;
    const last = said[flagKey(w.name, id)];
    if (last !== undefined && (now - last < FLAG_MS || last >= Date.parse(e.at))) continue;
    out.push({ key: flagKey(w.name, id), line: `STALLED worker ${w.name} [${w.pane}] ${flag} (Now line flag; read the pane)` });
  }
  return out;
}

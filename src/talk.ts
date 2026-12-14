// The cockpit's talk panel (docs/cockpit.md): the exchange between Lucas and orch, read from orch's session transcript,
// with the turns orch spent on watcher lines, task notifications and routines folded away. Pure; src/queue-run.ts reads
// the transcript and sends through the outbox.
import { cleanTitle, topicMessage, validTopicId, type Topic } from './topics.ts';

// One transcript line, reduced to what the panel needs: a prompt that starts or joins a turn, a text block orch said,
// or the end of a turn. Tool calls, tool results, thinking and subagent lines are none of these. off: the line's byte
// offset in the transcript, unique, so it keys the row and tells a message sent after a point from one sent before.
export type Entry =
  | { kind: 'prompt'; off: number; ts: string; text: string; origin?: string; queued?: true }
  | { kind: 'say'; off: number; ts: string; text: string }
  | { kind: 'end'; off: number; ts: string };

const textOf = (c: unknown) => typeof c === 'string' ? c
  : Array.isArray(c) && !c.some((b: any) => b?.type === 'tool_result') ? c.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n') : '';

export function parseEntry(line: string, off = 0): Entry | null {
  let e: any;
  try { e = JSON.parse(line); } catch { return null; }
  const ts = typeof e?.timestamp === 'string' ? e.timestamp : '';
  if (!ts || e.isSidechain) return null;
  if (e.type === 'system') return e.subtype === 'turn_duration' || e.subtype === 'stop_hook_summary' ? { kind: 'end', off, ts } : null;
  // A message sent while orch is mid-turn: Claude Code hands it to the running turn and records only this attachment.
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
    const a = e.attachment, text = String(a.prompt ?? '');
    if (!text.trim()) return null;
    const origin = typeof a.origin?.kind === 'string' ? a.origin.kind : typeof a.commandMode === 'string' && a.commandMode !== 'prompt' ? a.commandMode : undefined;
    return { kind: 'prompt', off, ts: typeof a.timestamp === 'string' ? a.timestamp : ts, text, queued: true, ...(origin ? { origin } : {}) };
  }
  const c = e.message?.content;
  if (e.type === 'user' && !e.isMeta) {
    const text = textOf(c);
    if (!text.trim()) return null;
    return { kind: 'prompt', off, ts, text, ...(typeof e.origin?.kind === 'string' ? { origin: e.origin.kind } : {}) };
  }
  if (e.type === 'assistant' && Array.isArray(c)) {
    const text = c.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n\n').trim();
    return text ? { kind: 'say', off, ts, text } : null;
  }
  return null;
}

// Who a prompt is from. Lucas: typed in orch's pane, or sent from the cockpit as "<prefix>Lucas wrote: ..." (a topic,
// a decision, Just talk). watcher: a task notification (watcher lines, finished background tasks) or a harness tag.
// routine: "Routine <name> (<schedule>): ...", as launchd hands it over (sometimes inside a pasted_content block).
export type Source =
  | { from: 'lucas'; words: string; topic?: string; decision?: string; todo?: string; how: 'talk' | 'topic' | 'new' | 'decision' | 'todo' | 'pane' }
  | { from: 'watcher' }
  | { from: 'routine'; name: string };

// The closing tag may repeat the id (`</pasted_content id="7111">`, as long steers arrive); a missed one made the
// message read as typed in the pane and its pending row never cleared (14.12.).
const unpaste = (s: string) => s.replace(/^\s*<pasted_content[^>]*>\s*/, '').replace(/\s*<\/pasted_content[^>]*>\s*$/, '');
// Tags the harness wraps its own prompts in; any other text starting with "<" (pasted HTML) is Lucas's.
const HARNESS = /^<(task-notification|command-name|command-message|command-args|local-command-|teammate-message|bash-input|bash-stdout|system-reminder)/;
export function promptSource(text: string, origin?: string): Source {
  const t = unpaste(text).trim();
  if (origin === 'task-notification' || HARNESS.test(t)) return { from: 'watcher' };
  const routine = t.match(/^Routine ([\w.-]+) \([^)]*\):/);
  if (routine) return { from: 'routine', name: routine[1] };
  // The prefix decides; the closing quote may be cut off (the feed keeps a prompt's first 1000 characters).
  let m = t.match(/^Cockpit: Lucas wrote: "([\s\S]*?)"?$/);
  if (m) return { from: 'lucas', words: m[1], how: 'talk' };
  // The title in brackets is data: "title, not Lucas's words: "...""; older messages carry it bare.
  m = t.match(/^(New Topic|Topic) ([a-z0-9][a-z0-9-]*) \(.*?\): Lucas wrote: "([\s\S]*?)"?$/);
  if (m) return { from: 'lucas', words: m[3], topic: m[2], how: m[1] === 'Topic' ? 'topic' : 'new' };
  // A message from an opened to-do carries the to-do's text as data in brackets; the add sends it bare.
  m = t.match(/^To-do (T-\d+)(?: \(to-do, not Lucas's words: .*?\))?: Lucas wrote: "([\s\S]*?)"?$/);
  if (m) return { from: 'lucas', words: m[2], todo: m[1], how: 'todo' };
  m = t.match(/^(D-\d+): (?:Lucas wrote: "([\s\S]*?)"?$|([\s\S]*))$/);
  if (m) return { from: 'lucas', words: m[2] ?? t, decision: m[1], how: 'decision' };
  return { from: 'lucas', words: t, how: 'pane' };
}

// A turn, or the part of one after a prompt that arrived mid-turn: the prompts that started it (prompts queued while
// orch was busy arrive back to back), what orch said, and whether it ended. What orch says after a mid-turn prompt
// answers it, so a prompt after something was said starts a new part, and the part before it counts as ended.
export type Turn = { off: number; ts: string; prompts: { off: number; ts: string; source: Source }[]; says: { ts: string; text: string }[]; done: boolean };
export function turns(entries: Entry[]): Turn[] {
  const out: Turn[] = [];
  let cur: Turn | null = null;
  const start = (e: Entry) => { cur = { off: e.off, ts: e.ts, prompts: [], says: [], done: false }; out.push(cur); return cur; };
  for (const e of entries) {
    if (e.kind === 'prompt') {
      const t: Turn = !cur || cur.done || cur.says.length ? start(e) : cur;
      t.prompts.push({ off: e.off, ts: e.ts, source: promptSource(e.text, e.origin) });
    } else if (e.kind === 'say') {
      const t: Turn = !cur || cur.done ? start(e) : cur;
      t.says.push({ ts: e.ts, text: e.text });
    } else if (cur) (cur as Turn).done = true;
  }
  for (let i = 0; i < out.length - 1; i++) out[i].done = true;
  return out;
}

// A turn nobody but the watcher started still talks to Lucas when what orch said at its end is a report (long), a
// question, or names a decision: the morning brief, a finished run, "two decisions are in the cockpit".
export function addressesLucas(said: string): boolean {
  const s = said.trim();
  return s.length > 200 || /\?\s*$/m.test(s) || /\bD-\d+\b/.test(s);
}

export type TopicRef = { id: string; title: string };
export type Row =
  | { key: string; kind: 'you'; off: number; ts: string; text: string; how: Extract<Source, { from: 'lucas' }>['how']; topic?: TopicRef; decision?: string; todo?: string }
  | { key: string; kind: 'orch'; ts: string; text: string; topic?: TopicRef; unasked?: boolean }
  | { key: string; kind: 'quiet'; ts: string; until: string; lines: { ts: string; text: string }[] };

const firstLine = (s: string) => s.split('\n').map(l => l.replace(/[*_`#>]/g, '').trim()).find(Boolean) ?? '';
const cut = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;

// The panel's rows, oldest first: Lucas's messages and orch's replies, each with the topic it belongs to (its own, or
// its decision's), and runs of quiet turns folded into one row. Keys are transcript offsets, unique and stable. topics:
// every topic, closed ones too, so an old message keeps its tag. decisionTopic: a decision's topic id.
export function talkRows(ts: Turn[], topics: Pick<Topic, 'id' | 'title'>[], decisionTopic: (id: string) => string | undefined = () => undefined): Row[] {
  const byId = new Map(topics.map(t => [t.id, t.title]));
  const ref = (id?: string): TopicRef | undefined => id ? { id, title: byId.get(id) ?? id } : undefined;
  const rows: Row[] = [];
  const quiet = (t: Turn, text: string) => {
    const last = rows.at(-1);
    const line = { ts: t.ts, text };
    if (last?.kind === 'quiet') { last.lines.push(line); last.until = t.ts; } else rows.push({ key: `q:${t.off}`, kind: 'quiet', ts: t.ts, until: t.ts, lines: [line] });
  };
  for (const t of ts) {
    const lucas = t.prompts.filter(p => p.source.from === 'lucas');
    // orch names the topic of a turn no prefix placed with [topic:<id>] (src/tags.ts); the panel shows the tag, not the text.
    const raw = t.says.map(s => s.text).join('\n\n');
    const tag = ref(raw.match(/\[topic:([a-z0-9][a-z0-9-]{0,39})\]/)?.[1]);
    const said = raw.replace(/[ \t]*\[topic:[a-z0-9][a-z0-9-]{0,39}\]/g, '').trim();
    if (!lucas.length) {
      // A watcher turn still running shows nothing until it ends: it may yet address Lucas.
      if (!t.done) continue;
      const what = t.prompts[0]?.source;
      const label = what?.from === 'routine' ? `routine ${what.name}` : 'watcher';
      if (said && addressesLucas(t.says.at(-1)!.text)) rows.push({ key: `o:${t.off}`, kind: 'orch', ts: t.says[0].ts, text: said, unasked: true, ...(tag ? { topic: tag } : {}) });
      else quiet(t, `${label}: ${said ? cut(firstLine(t.says.at(-1)!.text), 120) : 'nothing to say'}`);
      continue;
    }
    let topic: TopicRef | undefined;
    for (const p of lucas) {
      const s = p.source as Extract<Source, { from: 'lucas' }>;
      topic = ref(s.topic ?? (s.decision ? decisionTopic(s.decision) : undefined));
      rows.push({ key: `y:${p.off}`, kind: 'you', off: p.off, ts: p.ts, text: s.words, how: s.how, ...(topic ? { topic } : {}), ...(s.decision ? { decision: s.decision } : {}), ...(s.todo ? { todo: s.todo } : {}) });
    }
    if (said) rows.push({ key: `o:${t.off}`, kind: 'orch', ts: t.says[0].ts, text: said, ...(topic ?? tag ? { topic: topic ?? tag } : {}) });
  }
  return rows;
}

// Whether orch is in a turn now: the last turn has not ended and its newest line is under 20 minutes old (a turn a
// crash cut off never ends, and must not show working forever).
export function working(ts: Turn[], now: number): boolean {
  const t = ts.at(-1);
  if (!t || t.done) return false;
  const newest = [...t.prompts.map(p => p.ts), ...t.says.map(s => s.ts)].sort().at(-1) ?? t.ts;
  return now - Date.parse(newest) < 20 * 60_000;
}

// Where a message from the panel goes: a new topic made from the words first, no topic, or an open topic. Always an
// object, so a topic whose id is "new" or "talk" is never mistaken for the other two.
export type Target = { kind: 'new' } | { kind: 'talk' } | { kind: 'topic'; id: string };
export function parseTarget(v: unknown): Target | null {
  const o = v as { kind?: unknown; id?: unknown } | null;
  if (!o || typeof o !== 'object') return null;
  if (o.kind === 'new' || o.kind === 'talk') return { kind: o.kind };
  return o.kind === 'topic' && typeof o.id === 'string' && validTopicId(o.id) ? { kind: 'topic', id: o.id } : null;
}

// The words as orch gets them: Just talk as "Cockpit: Lucas wrote", a topic as the topic note does, a new topic named
// "New topic" so orch knows the cockpit just made it and titled it from the words.
export function talkMessage(target: Target, words: string, t?: Pick<Topic, 'id' | 'title'>): string {
  if (target.kind === 'talk' || !t) return `Cockpit: Lucas wrote: "${words.trim()}"`;
  const msg = topicMessage(t, words);
  return target.kind === 'new' ? `New ${msg}` : msg;
}

// A new topic from the first words of a message: the title is its first line (sentence-cut at 60), the id its first
// few words, made unique against every topic id there is (closed ones too).
const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'to', 'of', 'for', 'in', 'on', 'at', 'with', 'can', 'we', 'i', 'you', 'please', 'let', 'lets', 'let\'s', 'is', 'it', 'be', 'new', 'der', 'die', 'das', 'und', 'ein', 'eine']);
export function newTopicFrom(words: string, taken: string[], now: Date): { id: string; title: string } {
  const line = words.split('\n').map(l => l.trim()).find(Boolean) ?? '';
  const sentence = line.split(/(?<=[.!?:])\s/)[0];
  const title = cleanTitle(sentence.length >= 12 ? sentence : line, 60);
  const slugWords = title.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z0-9\s-]+/g, ' ').split(/\s+/).filter(w => w && !STOP.has(w));
  let base = slugWords.slice(0, 4).join('-').slice(0, 30);
  if (base.length === 30 && base.includes('-')) base = base.slice(0, base.lastIndexOf('-'));
  base = base.replace(/-+$/, '');
  const pad = (n: number) => String(n).padStart(2, '0');
  if (!validTopicId(base)) base = `talk-${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const used = new Set(taken);
  const id = [base, ...Array.from({ length: 98 }, (_, i) => `${base.slice(0, 36)}-${i + 2}`)].find(x => !used.has(x)) ?? `${base.slice(0, 30)}-${now.getTime().toString(36)}`;
  return { id, title: title || `Talk ${pad(now.getDate())}.${pad(now.getMonth() + 1)}. ${pad(now.getHours())}:${pad(now.getMinutes())}` };
}

// The transcript line a sent message became: the first prompt at or after from (the transcript's size when steer
// started typing it) with the same words, that no other message claimed. steer types one line, so whitespace is folded.
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
export function claim(sent: { text: string; from: number }, entries: Entry[], taken: { has(off: number): boolean }): number | undefined {
  const want = norm(sent.text);
  return entries.find(e => e.kind === 'prompt' && e.off >= sent.from && !taken.has(e.off) && norm(unpaste(e.text)) === want)?.off;
}

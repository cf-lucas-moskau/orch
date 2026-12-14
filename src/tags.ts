// Topic tags (docs/cockpit.md): which topic or to-do a turn of orch's belongs to, by rule instead of by orch
// remembering to run `orch topic note`. Every prompt orch gets names what it is about in a fixed form: the cockpit's
// prefixes (Topic <id>, New Topic <id>, To-do T-<n>, D-NN, Steer <worker>, <worker> waits on a permission prompt,
// Merge <url> (<worker>)), the watcher's lines (DONE worker <name>, QUESTION, BLOCKED, STALLED, UNSHIPPED), a
// routine's name, or an explicit [topic:<id>] in the prompt or in orch's reply. The hook writes each prompt's head
// and each reply to feed/<date>.jsonl, so the tags survive restarts; src/topics.ts resolves them against the ledger.
// Pure.
import type { FeedEvent } from './board.ts';
import { promptSource } from './talk.ts';

// name: a worker, routine or idea name, resolved through workers.json and the topics' match lists.
export type Ref = { kind: 'topic' | 'todo' | 'decision' | 'name'; id: string };

const WATCH = /^(?:DONE|QUESTION|BLOCKED|STALLED|UNSHIPPED) (?:worker )?([\w.-]+)/;
const ANSWER = [/^Steer ([\w.-]+): /, /^([\w.-]+) waits on a permission prompt: /, /^Merge \S+ \(([\w.-]+)\)\.$/];
export const TAG = /\[topic:([a-z0-9][a-z0-9-]{0,39})\]/g;

export function promptRefs(text: string): Ref[] {
  const out: Ref[] = [];
  const s = promptSource(text);
  if (s.from === 'routine') out.push({ kind: 'name', id: s.name });
  if (s.from === 'lucas') {
    if (s.topic) out.push({ kind: 'topic', id: s.topic });
    if (s.todo) out.push({ kind: 'todo', id: s.todo });
    if (s.decision) out.push({ kind: 'decision', id: s.decision });
    const answer = s.how === 'pane' ? ANSWER.map(r => s.words.match(r)?.[1]).find(Boolean) : undefined;
    if (answer) out.push({ kind: 'name', id: answer });
  }
  if (s.from === 'watcher') for (const m of text.matchAll(/<event>([\s\S]*?)<\/event>/g)) {
    const w = m[1].trim().match(WATCH);
    if (w) out.push({ kind: 'name', id: w[1] });
  }
  // A hand tag counts only in Lucas's own words, never in a quoted title, to-do text or watcher line.
  if (s.from === 'lucas') for (const m of s.words.matchAll(TAG)) out.push({ kind: 'topic', id: m[1] });
  return uniq(out);
}

// One turn of a session as the feed has it: the prompts since its last reply, and the reply that ended them (absent
// while it runs). Prompts that arrive mid-turn join it: orch answers them all in that one reply. A prompt's refs are
// its own; the turn's are all of them and the reply's tags. lucas: his words and how they came, when the prompt is his.
// reply: without its tags, on one line.
export type Prompt = { ts: string; text: string; refs: Ref[]; lucas?: { words: string; how: string } };
export type Turn = { sid: string; prompts: Prompt[]; end?: string; reply?: string; refs: Ref[] };

const uniq = (refs: Ref[]) => refs.filter((r, i) => refs.findIndex(x => x.kind === r.kind && x.id === r.id) === i);
const oneLine = (s: string) => s.replace(TAG, '').replace(/\s+/g, ' ').trim();

// events: one or more sessions' feed lines, in file order. A prompt's text is its head (the hook's first 1000
// characters), else the first line older lines kept.
export function feedTurns(events: FeedEvent[]): Turn[] {
  const out: Turn[] = [], open = new Map<string, Turn>();
  for (const e of events) {
    if (e.event === 'UserPromptSubmit') {
      const text = e.head || e.prompt || '';
      if (!text) continue;
      let t = open.get(e.sid);
      if (!t) { t = { sid: e.sid, prompts: [], refs: [] }; open.set(e.sid, t); out.push(t); }
      const s = promptSource(text);
      t.prompts.push({ ts: e.ts, text, refs: promptRefs(text), ...(s.from === 'lucas' ? { lucas: { words: s.words, how: s.how } } : {}) });
    } else if (e.event === 'Stop' || e.event === 'StopFailure') {
      const t = open.get(e.sid);
      if (!t) continue;
      open.delete(e.sid);
      t.end = e.ts;
      if (oneLine(e.msg ?? '')) t.reply = oneLine(e.msg);
      // orch ends a reply with its tag; msg keeps the reply's first 400 characters, tail its last 300.
      const tags = [...`${e.msg ?? ''}\n${e.tail ?? ''}`.matchAll(TAG)].map(m => ({ kind: 'topic' as const, id: m[1] }));
      t.refs = uniq([...t.prompts.flatMap(p => p.refs), ...tags]);
    }
  }
  for (const t of open.values()) t.refs = uniq(t.prompts.flatMap(p => p.refs));
  return out;
}

// The exchange about one to-do: Lucas's messages (the add and every message from the opened to-do) and orch's reply
// to each turn that carried one, oldest first.
export type Said = { ts: string; who: 'you' | 'orch'; text: string };
export function todoThread(id: string, turns: Turn[]): Said[] {
  const out: Said[] = [];
  for (const t of turns) {
    if (!t.refs.some(r => r.kind === 'todo' && r.id === id)) continue;
    for (const p of t.prompts) if (p.lucas && p.refs.some(r => r.kind === 'todo' && r.id === id)) out.push({ ts: p.ts, who: 'you', text: p.lucas.words });
    if (t.reply && t.end) out.push({ ts: t.end, who: 'orch', text: t.reply });
  }
  return out;
}

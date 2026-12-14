// Replays orch's last days and counts how many of its turns about a topic show on that topic's timeline, with the
// old logic (stored notes and log.md events) and with topic tags (src/tags.ts) added. Read-only; prints counts and
// topic ids, never prompt text (prompts can hold tokens).
//
//   node --experimental-strip-types --no-warnings scripts/topic-replay.ts [--days 7] [--transcript <orch session .jsonl>] [--list]
//
// ORCH_DIR (default ~/orch) gives the ledger: topics/, todos/, decisions/, workers.json, log.md. The transcript
// defaults to the newest in ~/.claude/projects/<orch folder>/. A turn is about a topic when what Lucas or the watcher
// sent names it (a cockpit prefix, a decision, a to-do, a worker line) or when orch's own commands in that turn touch
// it (topic note/set/move/link/new, --topic, steer/run/cleanup of a worker, todo edit, decision --topic). The second
// part never feeds the tags, so "orch's commands only" is the independent check.
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FeedEvent } from '../src/board.ts';
import type { Worker } from '../src/dispatch.ts';
import { parseEntry } from '../src/talk.ts';
import { feedTurns, promptRefs, type Ref, type Turn } from '../src/tags.ts';
import { logEvents, parseTopic, refersTo, turnEvents, type Signals, type Topic } from '../src/topics.ts';
import { parseTodo } from '../src/todos.ts';

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const root = process.env.ORCH_DIR ?? join(homedir(), 'orch');
const days = Number(arg('days') ?? 7);
const dir = join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
const since = new Date(Date.now() - days * 864e5).toISOString();
// orch's own session is the largest transcript written to in the window; side sessions in its folder are small.
const transcript = arg('transcript') ?? readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => ({ p: join(dir, f), s: statSync(join(dir, f)) }))
  .filter(x => x.s.mtimeMs >= Date.parse(since)).sort((a, b) => b.s.size - a.s.size)[0]?.p;
if (!transcript) throw new Error(`no transcript in ${dir} written to in the last ${days} days`);
const files = (d: string, re: RegExp) => { try { return readdirSync(join(root, d)).filter(f => re.test(f)); } catch { return []; } };
const read = (p: string) => { try { return readFileSync(join(root, p), 'utf8'); } catch { return ''; } };

const topics = files('topics', /\.json$/).map(f => parseTopic(read(join('topics', f)))).filter((t): t is Topic => !!t);
const todos = files('todos', /^T-\d+\.json$/).map(f => parseTodo(read(join('todos', f)))).filter(t => !!t);
const workers: Worker[] = JSON.parse(read('workers.json') || '[]');
const decisions = files('decisions', /^D-\d+\.md$/).map(f => ({ id: f.slice(0, -3), md: read(join('decisions', f)) }));
const base: Signals = { root, workers, items: [], decisions, log: read('log.md'), routines: {}, todoTopic: id => todos.find(t => t!.id === id)?.topic };

// The transcript as the hook would have written it: a prompt's head, and the reply that ends each turn.
const feed: FeedEvent[] = [], commands: { ts: string; cmd: string }[] = [];
let said = '';
for await (const line of createInterface({ input: createReadStream(transcript), crlfDelay: Infinity })) {
  if (!line.includes('"timestamp"')) continue;
  const ts = line.match(/"timestamp":"([^"]+)"/)?.[1] ?? '';
  if (ts < since) continue;
  const e = parseEntry(line);
  if (e?.kind === 'prompt') feed.push({ ts: e.ts, sid: 'orch', event: 'UserPromptSubmit', cwd: root, prompt: e.text.split('\n')[0], msg: '', head: e.text.replace(/\s+/g, ' ').slice(0, 1000) });
  else if (e?.kind === 'say') said = e.text;
  else if (e?.kind === 'end') { feed.push({ ts: e.ts, sid: 'orch', event: 'Stop', cwd: root, prompt: '', msg: said.slice(0, 400) }); said = ''; }
  else if (line.includes('"tool_use"') && !line.includes('"isSidechain":true')) {
    try {
      for (const b of JSON.parse(line).message?.content ?? []) if (b?.type === 'tool_use' && typeof b.input?.command === 'string') commands.push({ ts, cmd: b.input.command });
    } catch { /* not a line */ }
  }
}

// What orch's own commands in a turn touched.
const NAME = '([a-z0-9][\\w.-]*)';
function actionRefs(cmd: string): Ref[] {
  const out: Ref[] = [];
  for (const m of cmd.matchAll(new RegExp(`orch -- topic (?:note|set|move|link|match|new|close|reopen) ${NAME}`, 'g'))) out.push({ kind: 'topic', id: m[1] });
  for (const m of cmd.matchAll(new RegExp(`--topic ${NAME}`, 'g'))) out.push({ kind: 'topic', id: m[1] });
  for (const m of cmd.matchAll(new RegExp(`orch -- (?:steer|run|cleanup|gates?|review|address) ${NAME}`, 'g'))) if (!/^w\w*:p\w+$/.test(m[1])) out.push({ kind: 'name', id: m[1] });
  for (const m of cmd.matchAll(/orch -- todo (?:edit|link|done|drop|doing) (T-\d+)/g)) out.push({ kind: 'todo', id: m[1] });
  return out;
}
const stamp = (iso: string) => { const d = new Date(iso), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
// Only topics open by the end of the turn: one made later can show nothing from it under any logic.
const about = (refs: Ref[], at: string) => topics.filter(t => t.opened.slice(0, 16) <= at && (!t.closed || t.closed >= at) && refs.some(r => refersTo(t, r, base))).map(t => t.id);

const turns = feedTurns(feed).filter(t => t.end);
const old = new Map(topics.map(t => [t.id, [...t.events, ...logEvents(t, base)].filter(e => e.who !== 'you')]));
const rows = turns.map((turn: Turn) => {
  const from = stamp(turn.prompts[0].ts), to = stamp(new Date(Date.parse(turn.end!) + 2 * 60_000).toISOString());
  const acts = about(commands.filter(c => c.ts >= turn.prompts[0].ts && c.ts <= turn.end!).flatMap(c => actionRefs(c.cmd)), stamp(turn.end!));
  const named = about(turn.prompts.flatMap(p => promptRefs(p.text)), stamp(turn.end!));
  const tagged = topics.filter(t => turnEvents(t, { ...base, turns: [turn] }).some(e => e.who === 'orch')).map(t => t.id);
  const truth = [...new Set([...named, ...acts])];
  const before = truth.filter(id => old.get(id)!.some(e => e.ts >= from && e.ts <= to));
  const after = truth.filter(id => before.includes(id) || tagged.includes(id));
  return { ts: from, truth, acts, named, tagged, before, after };
});

const about1 = rows.filter(r => r.truth.length), byActs = rows.filter(r => r.acts.length);
const pairs = (rs: typeof rows, k: 'truth' | 'acts') => rs.reduce((n, r) => n + r[k].length, 0);
const hits = (rs: typeof rows, k: 'truth' | 'acts', when: 'before' | 'after') => rs.reduce((n, r) => n + r[k].filter(id => r[when].includes(id)).length, 0);
const pct = (a: number, b: number) => b ? `${(100 * a / b).toFixed(0)}%` : '-';
const wrong = rows.filter(r => r.acts.length).reduce((n, r) => n + r.tagged.filter(id => !r.acts.includes(id) && !r.named.includes(id)).length, 0);
const taggedPairs = rows.reduce((n, r) => n + r.tagged.length, 0);
const agree = byActs.filter(r => r.tagged.length).reduce((n, r) => n + r.tagged.filter(id => r.acts.includes(id)).length, 0);
const taggedWithActs = byActs.reduce((n, r) => n + r.tagged.length, 0);

if (process.argv.includes('--list')) for (const r of about1) console.log(`${r.ts}  truth ${r.truth.join(',')}  acts ${r.acts.join(',') || '-'}  tagged ${r.tagged.join(',') || '-'}  before ${r.before.join(',') || '-'}  after ${r.after.join(',') || '-'}`);
console.log(`replay of ${days} days: ${turns.length} finished turns of orch, ${about1.length} about at least one of ${topics.length} topics`);
console.log(`turn and topic pairs shown on the topic's timeline, before -> after:`);
console.log(`  all pairs (named in the prompt or touched by orch): ${hits(about1, 'truth', 'before')}/${pairs(about1, 'truth')} (${pct(hits(about1, 'truth', 'before'), pairs(about1, 'truth'))}) -> ${hits(about1, 'truth', 'after')}/${pairs(about1, 'truth')} (${pct(hits(about1, 'truth', 'after'), pairs(about1, 'truth'))})`);
console.log(`  orch's commands only (independent of the tags): ${hits(byActs, 'acts', 'before')}/${pairs(byActs, 'acts')} (${pct(hits(byActs, 'acts', 'before'), pairs(byActs, 'acts'))}) -> ${hits(byActs, 'acts', 'after')}/${pairs(byActs, 'acts')} (${pct(hits(byActs, 'acts', 'after'), pairs(byActs, 'acts'))})`);
console.log(`tags placed ${taggedPairs} replies; in turns where orch's commands touched a topic, ${agree}/${taggedWithActs} tags agree with them, ${wrong} name a topic neither the prompt nor the commands touched`);

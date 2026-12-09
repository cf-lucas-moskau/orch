// `orch topic`: the topic ledger in topics/<id>.json (src/topics.ts). new, move, close and reopen are logged to log.md;
// notes, links and fields are the topic's own record.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyOp, parseTopic, renderTopic, validTopicId, type Op, type Topic } from './topics.ts';

export const topicsDir = (root: string) => join(root, 'topics');
export function loadTopics(root: string): Topic[] {
  const dir = topicsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.json')).flatMap(f => {
    try { const t = parseTopic(readFileSync(join(dir, f), 'utf8')); return t && `${t.id}.json` === f ? [t] : []; } catch { return []; }
  });
}
function loadTopic(root: string, id: string): Topic | null {
  try { return parseTopic(readFileSync(join(topicsDir(root), `${id}.json`), 'utf8')); } catch { return null; }
}
// Written to a temporary name and renamed, so the page never reads half a file.
function saveTopic(root: string, t: Topic) {
  mkdirSync(topicsDir(root), { recursive: true });
  const file = join(topicsDir(root), `${t.id}.json`);
  writeFileSync(`${file}.tmp`, renderTopic(t));
  renameSync(`${file}.tmp`, file);
}

const USAGE = `usage: orch topic new <id> "<title>" [--match name,repo,...]
       orch topic move <id> <new|plan|build|check|you|shipped> [--who you]
       orch topic note <id> "<text>" [--who you|orch|<worker>] [--at "YYYY-MM-DD HH:MM"] [--ref <url|path>]
       orch topic link <id> "<label>" <url|path>
       orch topic set <id> title|line|summary "<text>"
       orch topic match <id> <worker|repo|routine|idea> ...
       orch topic close <id> | reopen <id>
       orch topic list [--all]`;

// Flags out of the arguments: --name value.
function flags(args: string[], known: string[]) {
  const rest: string[] = [], got: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i].replace(/^--/, '');
    if (args[i].startsWith('--') && known.includes(k)) { got[k] = args[i + 1] ?? ''; i++; } else rest.push(args[i]);
  }
  return { rest, got };
}

export function topic(root: string, [sub, id, ...args]: string[], io: { log: (m: string) => void; die: (m: string) => never; now: string }) {
  if (sub === 'list') {
    const all = loadTopics(root).filter(t => id === '--all' || !t.closed).sort((a, b) => a.id.localeCompare(b.id));
    if (!all.length) return console.log('no topics');
    for (const t of all) console.log(`${t.id.padEnd(16)} ${t.closed ? `closed ${t.closed}` : t.stage.padEnd(8)}  ${t.title}${t.line ? ` · ${t.line}` : ''}`);
    return;
  }
  if (!sub || !id || !validTopicId(id)) io.die(USAGE);
  const { rest, got } = flags(args, ['who', 'at', 'ref', 'match']);
  const text = rest.join(' ');
  const op: Op | null =
    sub === 'new' ? { op: 'new', id, title: text, ...(got.match ? { match: got.match.split(',').map(s => s.trim()).filter(Boolean) } : {}) }
    : sub === 'move' ? { op: 'move', stage: rest[0] ?? '', who: got.who }
    : sub === 'note' ? { op: 'note', text, who: got.who, at: got.at, ref: got.ref }
    : sub === 'link' ? { op: 'link', label: rest[0] ?? '', url: rest.slice(1).join(' ') }
    : sub === 'set' ? { op: 'set', field: rest[0] ?? '', text: rest.slice(1).join(' ') }
    : sub === 'match' ? { op: 'match', names: rest }
    : sub === 'close' ? { op: 'close' } : sub === 'reopen' ? { op: 'reopen' } : null;
  if (!op) return io.die(USAGE);
  if (op.op === 'note' && op.at && !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(op.at)) io.die('--at takes "YYYY-MM-DD HH:MM"');
  const next = applyOp(loadTopic(root, id), op, io.now);
  if (typeof next === 'string') return io.die(`topic ${id}: ${next}`);
  saveTopic(root, next);
  if (['new', 'move', 'close', 'reopen'].includes(op.op))
    io.log(`topic ${sub} ${id}${op.op === 'move' ? ` ${next.stage}` : ''}${op.op === 'new' ? `: ${next.title}` : ''}`);
  console.log(`${id}: ${next.closed ? `closed ${next.closed}` : next.stage} · ${next.title}`);
}

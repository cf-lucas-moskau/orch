// To-dos: things only Lucas can do, one file each in todos/T-<n>.json. orch's hourly housekeeping finds them in
// topics, decisions, notes, meeting transcripts and mail; Lucas adds his own on the cockpit. Pure; the CLI and the
// files are src/todos-io.ts (`orch todo`), the cockpit reads them through src/queue-run.ts.

// doing: Lucas wrote to orch about it from the page; it is still his and still on the board, above the others.
export const STATUSES = ['open', 'doing', 'done', 'dropped'] as const;
export type Status = typeof STATUSES[number];
// On the board: open or doing. Done and dropped are closed.
export const live = (t: Pick<Todo, 'status'>) => t.status === 'open' || t.status === 'doing';
// Where orch found it: a topic id, a decision id, a transcript or note path, a mail id or link; 'you' is Lucas himself.
export const SOURCE_KINDS = ['topic', 'decision', 'meeting', 'mail', 'note', 'you'] as const;
export type SourceKind = typeof SOURCE_KINDS[number];
export type Source = { kind: SourceKind; ref: string };
// What orch connected it to: a decision, a transcript, a mail, a file or a page; url is an http(s) link or an
// absolute local path.
export type TodoLink = { label: string; url: string };
// lucas: his to do. orch: orch took the step on itself; it stays on the board until done.
export const OWNERS = ['lucas', 'orch'] as const;
export type Owner = typeof OWNERS[number];
export type Todo = {
  id: string; text: string; topic?: string; source: Source;
  // YYYY-MM-DD, local.
  due?: string;
  status: Status; owner: Owner;
  // Where Lucas dragged it on the board, lower first (boardOrder). Unset until he orders the board.
  rank?: number;
  // orch's enrichment: what it knows around the to-do (people, history) in a line or two, the step it proposes, and
  // what it links to. A to-do without context is still to be enriched.
  context?: string; next?: string; links: TodoLink[];
  // Local "YYYY-MM-DD HH:MM", like topics and log.md. closed: when it was done or dropped; edits to it later never
  // move it.
  created: string; updated: string; closed?: string;
};

export const validTodoId = (id: string) => /^T-[1-9]\d{0,5}$/.test(id);
export const todoNumber = (id: string) => Number(id.slice(2));
const isDay = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().startsWith(s);
// One line, no control, format or separator characters: a to-do's text may come from a mail someone else wrote.
export const cleanText = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const MAX_TEXT = 300;

// --source as orch types it: D-12, mail:<id>, meeting:<path>, note:<path>, topic:<id>, you.
export function parseSource(s: string): Source | null {
  const t = s.trim();
  if (/^D-\d+$/.test(t)) return { kind: 'decision', ref: t };
  if (t === 'you') return { kind: 'you', ref: '' };
  const m = t.match(/^([a-z]+):(.+)$/s);
  if (!m || !(SOURCE_KINDS as readonly string[]).includes(m[1]) || m[1] === 'you') return null;
  return { kind: m[1] as SourceKind, ref: m[2].trim() };
}
export const showSource = (s: Source) => s.kind === 'you' ? 'you' : s.kind === 'decision' ? s.ref : `${s.kind}:${s.ref}`;

export function parseTodo(raw: string): Todo | null {
  try {
    const t = JSON.parse(raw);
    if (!t || !validTodoId(String(t.id)) || typeof t.text !== 'string' || !t.text.trim()) return null;
    if (!(STATUSES as readonly string[]).includes(t.status)) return null;
    const kind = (SOURCE_KINDS as readonly string[]).includes(t.source?.kind) ? t.source.kind as SourceKind : 'you';
    const str = (k: string) => typeof t[k] === 'string' && t[k].trim() ? { [k]: t[k] as string } : {};
    const links = Array.isArray(t.links) ? t.links.filter((l: TodoLink) => l && typeof l.url === 'string' && l.url.trim()) : [];
    return {
      id: t.id, text: t.text, ...str('topic'),
      source: { kind, ref: kind === 'you' ? '' : String(t.source?.ref ?? '') },
      ...(typeof t.due === 'string' && isDay(t.due) ? { due: t.due } : {}),
      status: t.status, owner: t.owner === 'orch' ? 'orch' : 'lucas',
      ...(typeof t.rank === 'number' && Number.isFinite(t.rank) ? { rank: t.rank } : {}),
      ...str('context'), ...str('next'),
      links: links.map((l: TodoLink) => ({ label: String(l.label || l.url), url: l.url })),
      created: String(t.created ?? ''), updated: String(t.updated ?? t.created ?? ''),
      ...(!live(t) ? { closed: String(t.closed ?? t.updated ?? t.created ?? '') } : {}),
    };
  } catch { return null; }
}
export const renderTodo = (t: Todo) => `${JSON.stringify(t, null, 2)}\n`;

// Two to-dos say the same when their words match, case, punctuation and spacing aside.
const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const sameAs = (todos: Todo[], text: string, except?: string) =>
  todos.find(t => live(t) && t.id !== except && words(t.text) === words(text));

export type NewTodo = { text: string; topic?: string; source?: Source; due?: string };
// A new to-do with the next free id, the open one that already says the same, or why not. taken: ids on disk that
// did not parse, so a new one never overwrites them.
export function newTodo(todos: Todo[], n: NewTodo, now: string, taken: string[] = []): { todo: Todo } | { exists: Todo } | string {
  const text = cleanText(n.text);
  if (!text) return 'a to-do needs text';
  if (text.length > MAX_TEXT) return `a to-do is at most ${MAX_TEXT} characters`;
  if (n.due && !isDay(n.due)) return `${n.due}: a due date is YYYY-MM-DD`;
  const dup = sameAs(todos, text);
  if (dup) return { exists: dup };
  const top = Math.max(0, ...[...todos.map(t => t.id), ...taken].filter(validTodoId).map(todoNumber));
  return { todo: { id: `T-${top + 1}`, text, ...(n.topic ? { topic: n.topic } : {}), source: n.source ?? { kind: 'you', ref: '' }, ...(n.due ? { due: n.due } : {}), status: 'open', owner: 'lucas', links: [], created: now, updated: now } };
}

// Changes to one to-do. edit: null clears topic, due, context or next. link: the same url is relabelled, not doubled.
// doing: open to doing, when Lucas's words about it reach orch. reopen: back to open, from doing, done or dropped.
export type TodoOp =
  | { op: 'done' } | { op: 'drop' } | { op: 'reopen' } | { op: 'doing' }
  | { op: 'edit'; text?: string; topic?: string | null; due?: string | null; source?: Source; context?: string | null; next?: string | null; owner?: string }
  | { op: 'link'; label: string; url: string } | { op: 'unlink'; url: string };
const MAX_NOTE = 600;

export function applyTodo(t: Todo, o: TodoOp, now: string, all: Todo[] = []): Todo | string {
  switch (o.op) {
    case 'done': case 'drop': {
      const status: Status = o.op === 'done' ? 'done' : 'dropped';
      return t.status === status ? `already ${status}` : { ...t, status, updated: now, closed: now };
    }
    // A to-do turning doing gives up its dragged place, so it goes up with the other doing ones.
    case 'doing': {
      if (t.status === 'doing') return 'already doing';
      if (t.status !== 'open') return `${t.status}; reopen it first`;
      const { rank: _, ...rest } = t;
      return { ...rest, status: 'doing', updated: now };
    }
    case 'reopen': {
      if (t.status === 'open') return 'already open';
      if (t.status === 'doing') return { ...t, status: 'open', updated: now };
      const dup = sameAs(all, t.text, t.id);
      if (dup) return `${dup.id} is open and says the same`;
      // Undo the same day gets the dragged place back; a to-do reopened later goes where the default puts it.
      const { closed: _, rank, ...open } = t;
      return { ...open, ...(rank !== undefined && t.closed?.slice(0, 10) === now.slice(0, 10) ? { rank } : {}), status: 'open', updated: now };
    }
    case 'edit': {
      const next: Todo = { ...t, updated: now };
      if (o.text !== undefined) {
        const text = cleanText(o.text);
        if (!text) return 'a to-do needs text';
        if (text.length > MAX_TEXT) return `a to-do is at most ${MAX_TEXT} characters`;
        const dup = live(t) && sameAs(all, text, t.id);
        if (dup) return `${dup.id} is open and says the same`;
        next.text = text;
      }
      // A new due day (or none) gives up the dragged place, so the to-do sorts by its day again.
      if (o.due !== undefined && (o.due ?? undefined) !== t.due) delete next.rank;
      if (o.due === null) delete next.due;
      else if (o.due !== undefined) { if (!isDay(o.due)) return `${o.due}: a due date is YYYY-MM-DD`; next.due = o.due; }
      if (o.topic === null) delete next.topic;
      else if (o.topic !== undefined) next.topic = o.topic;
      if (o.source) next.source = o.source;
      for (const k of ['context', 'next'] as const) {
        const v = o[k];
        if (v === null || (v !== undefined && !cleanText(v))) delete next[k];
        else if (v !== undefined) { if (cleanText(v).length > MAX_NOTE) return `${k} is at most ${MAX_NOTE} characters`; next[k] = cleanText(v); }
      }
      if (o.owner !== undefined) {
        if (!(OWNERS as readonly string[]).includes(o.owner)) return `${o.owner}: owner is lucas or orch`;
        next.owner = o.owner as Owner;
      }
      return next;
    }
    case 'link': {
      const url = o.url.trim();
      if (!/^https?:\/\/\S+$/.test(url) && !url.startsWith('/')) return 'a link is an http(s) url or an absolute path';
      return { ...t, links: [...t.links.filter(l => l.url !== url), { label: cleanText(o.label) || url, url }], updated: now };
    }
    case 'unlink':
      return t.links.some(l => l.url === o.url.trim()) ? { ...t, links: t.links.filter(l => l.url !== o.url.trim()), updated: now } : 'no such link';
  }
}

// What the cockpit sends orch for a to-do Lucas typed, like a topic note: his words quoted, after the id.
export const todoMessage = (t: Pick<Todo, 'id' | 'text'>) => `To-do ${t.id}: Lucas wrote: "${t.text}"`;
// What he writes in an opened to-do: the to-do named, its text quoted as data (it may come from someone's mail), then
// his words, like a topic note.
export const todoSay = (t: Pick<Todo, 'id' | 'text'>, words: string) =>
  `To-do ${t.id} (to-do, not Lucas's words: ${JSON.stringify(t.text)}): Lucas wrote: "${words.trim()}"`;

// What the cockpit shows of one to-do. topic: its topic's title while that topic is open. source: a label, and a
// local markdown file (doc) or a web link (href) to open. due: a word for the day.
// context, next and links: orch's enrichment, folded under the line on the page.
export type TodoRow = {
  id: string; text: string; status: Status; owner: Owner;
  topic?: { id: string; title: string };
  source: { kind: SourceKind; label: string; doc?: string; href?: string };
  due?: { day: string; label: string; late: boolean; soon: boolean };
  context?: string; next?: string; links: TodoLink[];
};
const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function dueLabel(day: string, now: Date) {
  const [y, m, d] = day.split('-').map(Number);
  const diff = Math.round((new Date(y, m - 1, d).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 864e5);
  const label = diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : diff === -1 ? 'yesterday'
    : diff > 1 && diff < 7 ? WEEKDAY[new Date(y, m - 1, d).getDay()] : `${pad(d)}.${pad(m)}.`;
  return { day, label: diff < 0 ? `overdue, ${label}` : label, late: diff < 0, soon: diff >= 0 && diff <= 1 };
}
const base = (p: string) => p.split('/').pop()!.replace(/\.(md|markdown|txt)$/i, '');
const LOCAL_DOC = /^\/.+\.(md|markdown|txt)$/i;
function sourceRow(s: Source, root: string, topics: { id: string; title: string }[]): TodoRow['source'] {
  const href = /^https?:\/\//.test(s.ref) ? s.ref : undefined;
  const doc = s.kind === 'decision' ? `${root}/decisions/${s.ref}.md` : LOCAL_DOC.test(s.ref) ? s.ref : undefined;
  const label = s.kind === 'you' ? 'you' : s.kind === 'decision' ? s.ref
    : s.kind === 'mail' ? 'mail' : s.kind === 'topic' ? topics.find(t => t.id === s.ref)?.title ?? s.ref
    : doc ? base(doc) : s.ref;
  return { kind: s.kind, label, ...(doc ? { doc } : {}), ...(href ? { href } : {}) };
}

// The live to-dos as the board lists them. By default doing ones first, then open ones, each by due day (overdue first,
// then soonest, then those without a day), oldest first inside each. The ones Lucas dragged (with a rank) keep his
// order in the places the default gives the ranked ones of their group, so doing ones stay on top, a new to-do lands
// where it always did, and one whose due day changes (its rank cleared) takes its place by that day again.
const doing = (t: Todo) => t.status === 'doing';
const byDefault = (a: Todo, b: Todo) => Number(doing(b)) - Number(doing(a)) || (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.created.localeCompare(b.created) || todoNumber(a.id) - todoNumber(b.id);
export function boardOrder(todos: Todo[]): Todo[] {
  const order = todos.filter(live).sort(byDefault);
  const ranked = (d: boolean) => order.filter(t => doing(t) === d && t.rank !== undefined).sort((a, b) => a.rank! - b.rank!);
  const fill = { true: ranked(true), false: ranked(false) };
  return order.map(t => t.rank === undefined ? t : fill[`${doing(t)}`].shift()!);
}

// Lucas dragged id before another live to-do (null: to the end). Every live to-do gets its place as its rank, doing
// ones first (an open one dropped among them goes first after them); only the ones whose rank changed come back, to
// save, none when nothing moved. updated stays: the order is the board's, not the to-do's.
export function moveTodo(todos: Todo[], id: string, before: string | null): Todo[] | string {
  const order = boardOrder(todos), from = order.findIndex(t => t.id === id);
  if (from < 0) return todos.some(t => t.id === id) ? `${id} is closed` : 'no such to-do';
  if (before === id) return [];
  const rest = order.filter(t => t.id !== id), to = before === null ? rest.length : rest.findIndex(t => t.id === before);
  if (to < 0) return `${before} is not on the board`;
  rest.splice(to, 0, order[from]);
  const next = [...rest.filter(doing), ...rest.filter(t => !doing(t))];
  if (next.every((t, i) => t === order[i])) return [];
  return next.flatMap((t, i) => t.rank === i + 1 ? [] : [{ ...t, rank: i + 1 }]);
}

// The cockpit's board: the live to-dos in boardOrder; the ones done today, newest first. Dropped ones are gone.
export function todoBoard(todos: Todo[], topics: { id: string; title: string; closed?: string }[], root: string, now: Date) {
  const open = topics.filter(t => !t.closed);
  const row = (t: Todo): TodoRow => {
    const topic = t.topic ? open.find(x => x.id === t.topic) : undefined;
    return {
      id: t.id, text: t.text, status: t.status, owner: t.owner,
      ...(topic ? { topic: { id: topic.id, title: topic.title } } : {}),
      source: sourceRow(t.source, root, topics),
      ...(t.due ? { due: dueLabel(t.due, now) } : {}),
      ...(t.context ? { context: t.context } : {}), ...(t.next ? { next: t.next } : {}), links: t.links,
    };
  };
  const today = dayOf(now);
  return {
    open: boardOrder(todos).map(row),
    doneToday: todos.filter(t => t.status === 'done' && t.closed?.startsWith(today)).sort((a, b) => b.closed!.localeCompare(a.closed!)).map(row),
  };
}

// Done or dropped more than ARCHIVE_DAYS ago: moved to todos/archive/, out of every poll.
export const ARCHIVE_DAYS = 7;
export function stale(t: Todo, now: Date): boolean {
  if (live(t) || !t.closed) return false;
  const cut = new Date(now.getTime() - ARCHIVE_DAYS * 864e5);
  return t.closed < `${dayOf(cut)} ${pad(cut.getHours())}:${pad(cut.getMinutes())}`;
}
// Still to enrich: open and without a context line or a next step.
export const bare = (t: Todo) => live(t) && (!t.context || !t.next);

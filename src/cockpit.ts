// The cockpit's side panels: routines and what came out of them, the quiet events kept out of the way, the workers
// bar, the Claude seats and the files a topic's detail opens. Pure; src/queue-run.ts reads the ledger.
import { createHash } from 'node:crypto';
import type { FeedEvent } from './board.ts';
import type { Account, AccountsState } from './accounts.ts';
import type { Worker } from './dispatch.ts';
import type { Item } from './queue.ts';
import { mediaPaths } from './queue.ts';
import { nextRun, parseSchedule, type Routine, type RoutineState } from './routines.ts';
import type { TopicView } from './topics.ts';

const pad = (n: number) => String(n).padStart(2, '0');
export const localStamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

// A routine's result line for one day: the last note line that names it (or sits under a heading that does), cut to
// the sentence that names it; else its log.md line of that day. Notes write "kurswert nightly" for kurswert-nightly.
export function routineResult(name: string, notes: string, log = ''): string | undefined {
  const variants = [name.toLowerCase(), name.toLowerCase().replace(/-/g, ' ')];
  const names = (s: string) => variants.some(v => s.toLowerCase().includes(v));
  let heading = '', found: string | undefined;
  for (const line of notes.split('\n')) {
    if (/^#+\s/.test(line)) { heading = line; continue; }
    if (!/^\s*-\s/.test(line)) continue;
    const text = line.replace(/^\s*-\s+(\d\d:\d\d\s+)?/, '');
    if (names(text)) {
      const sentence = text.split(/(?<=[.!?])\s+(?=[A-Z])/).find(names) ?? text;
      found = sentence;
    // Under its heading, unless the line starts with a name of its own ("pipeline-ki 07:30: ...").
    } else if (names(heading) && !/^[a-z][\w-]*(?: [a-z][\w-]*)?(?: \d\d:\d\d)?: /i.test(text)) found = text;
  }
  if (!found) {
    const own = [...log.matchAll(/^- \d{4}-\d\d-\d\d \d\d:\d\d (\S+): (.*)$/gm)].filter(m => variants.includes(m[1].toLowerCase())).at(-1);
    found = own?.[2];
  }
  if (!found) return undefined;
  const strip = new RegExp(`^(?:${variants.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:\\s+\\d\\d:\\d\\d)?:\\s*`, 'i');
  const out = found.replace(strip, '').trim();
  return out.charAt(0).toUpperCase() + out.slice(1);
}

export type Tag = { kind: 'ok' | 'look' | 'ask' | 'paused'; label: string };
// D-NN still open in the line: it waits on you. A failure, a warning or "needs a look": look at it. Else OK.
export function routineTag(result: string, open: Set<string>): Tag {
  const d = [...result.matchAll(/\bD-\d+\b/g)].map(m => m[0]).find(id => open.has(id));
  if (d) return { kind: 'ask', label: d };
  if (/needs a look|\bexit [1-9]|\b[1-9]\d* (?:errors?|failed|failures?)\b|\bfail(?:ed|s|ure)?\b(?! 0)|\bwarning\b|\bslower\b|\bnot signed in\b/i.test(result)) return { kind: 'look', label: 'LOOK' };
  return { kind: 'ok', label: 'OK' };
}

export type RoutineRow = { name: string; at: string; result: string } & Tag;
// One row per routine that ran, newest first, and the next one due.
export function routineRows(routines: Routine[], state: Record<string, RoutineState>, notesByDay: Record<string, string>,
  log: string, open: Set<string>, now: Date): { rows: RoutineRow[]; next?: { name: string; at: string } } {
  const rows = routines.flatMap(r => {
    const last = state[r.name]?.last;
    if (!last) return [];
    const at = localStamp(new Date(last));
    const day = at.slice(0, 10);
    const dayLog = log.split('\n').filter(l => l.startsWith(`- ${day} `)).join('\n');
    const result = routineResult(r.name, notesByDay[day] ?? '', dayLog) ?? state[r.name]?.result?.replace(/^\S+ \S+ /, '') ?? '';
    const tag = r.paused ? { kind: 'paused' as const, label: 'PAUSED' } : routineTag(result, open);
    return [{ name: r.name, at, result, ...tag }];
  }).sort((a, b) => b.at.localeCompare(a.at));
  const next = routines.filter(r => !r.paused).flatMap(r => {
    const s = parseSchedule(r.schedule);
    const last = state[r.name]?.last;
    return s ? [{ name: r.name, at: localStamp(nextRun(s, last ? new Date(last) : now, now)) }] : [];
  }).sort((a, b) => a.at.localeCompare(b.at))[0];
  return { rows, ...(next ? { next } : {}) };
}

export type Quiet = { ts: string; text: string };
const firstLine = (s: string) => s.split('\n').map(l => l.replace(/[*_`#>]/g, '').trim()).find(Boolean) ?? '';
const cut = (s: string, n = 100) => s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
// What orch handled without anyone: turns a watcher line started (a <task-notification> prompt) and what orch said
// at their end, and routine handoffs from log.md. Newest first, from since (ISO) on. orch is the feed's events in
// orch's own folder.
export function quietEvents(orch: FeedEvent[], log: string, since: string): Quiet[] {
  const evs = orch.filter(e => e.ts >= since).sort((a, b) => a.ts.localeCompare(b.ts));
  const out: Quiet[] = [];
  // One pass; each session's open watcher turn ends at that session's next Stop (a lead in the same folder has its
  // own). A turn with no Stop yet is still running and not counted.
  const open = new Map<string, FeedEvent | null>();
  for (const e of evs) {
    if (e.event === 'UserPromptSubmit') open.set(e.sid, String(e.prompt ?? '').startsWith('<task-notification') ? e : null);
    else if (e.event === 'Stop') {
      const turn = open.get(e.sid);
      open.delete(e.sid);
      if (!turn) continue;
      // A report or a question for the user was not quiet: orch spoke to them.
      const said = (e.msg ?? '').trim();
      if (said.length > 200 || /\?\s*$/.test(said)) continue;
      out.push({ ts: localStamp(new Date(turn.ts)), text: said ? cut(firstLine(said)) : 'watcher line, nothing new' });
    }
  }
  const sinceLocal = localStamp(new Date(since));
  for (const m of log.matchAll(/^- (\d{4}-\d\d-\d\d \d\d:\d\d) routine (\S+) \([^)]*\): (.*)$/gm))
    if (m[1] >= sinceLocal) out.push({ ts: m[1], text: `routine ${m[2]}: ${m[3]}` });
  return out.sort((a, b) => b.ts.localeCompare(a.ts));
}

// orch's own feed events: those in its folder, however the hook spelled the path (a trailing slash, /private/var
// for /var, the symlink or its target).
export function inFolder(cwd: string, roots: string[]): boolean {
  const norm = (p: string) => p.replace(/\/+$/, '').replace(/^\/private(?=\/(var|tmp|etc)\/)/, '');
  return roots.some(r => norm(r) === norm(cwd ?? ''));
}

// The preview probe fetches a link only when it is one of the topics' own links and points at a tailnet host
// (MagicDNS *.ts.net or a 100.64.0.0/10 address) on a port the link names or its scheme's default: never loopback,
// never the LAN, never a redirect (the caller fetches with redirect: 'manual').
// A Tailscale address: 100.64.0.0/10, or fd7a:115c:a1e0::/48. The probe connects only to one, whatever a name resolves to.
export function isTailnetIp(addr: string): boolean {
  const a = addr.toLowerCase().replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) { const [x, y] = a.split('.').map(Number); return x === 100 && y >= 64 && y <= 127; }
  return /^fd7a:115c:a1e0:/.test(a);
}

// A socket lookup for the probe: it resolves through resolve and fails unless every address is a tailnet one, so the
// check and the connection use the same answer (no second lookup an attacker's DNS could change in between).
type Addr = { address: string; family: number };
export const tailnetLookup = (resolve: (host: string, cb: (e: Error | null, list: Addr[]) => void) => void) =>
  (host: string, opts: { all?: boolean }, cb: (e: Error | null, addr?: string | Addr[], fam?: number) => void) =>
    resolve(host, (e, list) => {
      if (e) return cb(e);
      if (!list.length || !list.every(a => isTailnetIp(a.address))) return cb(new Error(`${host} resolves outside the tailnet`));
      return opts?.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });

export function probeAllowed(url: string, links: Set<string>): boolean {
  if (!links.has(url)) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  const tailIp = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(h);
  return tailIp || /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(h);
}

// Running workers whose pane herdr still shows run; the others are parked (kept, not working). live null: herdr
// could not be asked, so every running worker counts as running.
export function workersBar(workers: Worker[], live: { has(pane: string): boolean } | null, cap: number) {
  const on = workers.filter(w => w.status === 'running');
  return {
    cap, running: on.filter(w => !live || live.has(w.pane)).map(w => w.name),
    parked: on.filter(w => live && !live.has(w.pane)).map(w => w.name),
  };
}

export type WorkerCard = {
  name: string; repo: string; task: string; now: string; stage: 'build' | 'check' | 'you' | 'parked';
  started: string; status: string; topic?: string; why?: string; routine?: string;
};
// Why a worker is parked: the decision its idea waits on, else the newest log line that names it and stops, ends,
// pauses or parks it.
export function parkedWhy(name: string, log: string, parkedOn?: string): string {
  if (parkedOn) return `waits on ${parkedOn}`;
  const word = new RegExp(`(^|[\\s,(])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([\\s,.:;)]|$)`);
  const line = log.split('\n').filter(l => word.test(l) && /\b(idle|halt|stop|end|paus|park)/i.test(l)).at(-1);
  if (!line) return 'its pane is gone in herdr; the worktree is kept';
  // log.md lines are "- 2026-12-08 13:06 ...", "- 04.12. 11:34 ..." or a milestone without the dash.
  const m = line.match(/^-?\s*(?:\d{4}-(\d\d)-(\d\d)|(\d\d)\.(\d\d)\.) (\d\d:\d\d) (.*)$/);
  return m ? `${m[2] ?? m[3]}.${m[1] ?? m[4]}. ${m[5]}: ${cut(m[6], 140)}` : cut(line, 140);
}

// One card per running worker for the header squares: what it does now, its stage, its topic; parked ones with why.
// live: herdr's pane status by pane id (null: herdr unread). now: what each worker last said or was told.
export function workerCards(workers: Worker[], live: Map<string, string> | null, s: {
  log: string; now: Record<string, string>; topicOf: Record<string, string>; asks: Set<string>; parkedOn?: Record<string, string>;
}): WorkerCard[] {
  return workers.filter(w => w.status === 'running').map(w => {
    const parked = !!live && !live.has(w.pane);
    const since = (w.started ?? '').slice(0, 16);
    const checked = [...s.log.matchAll(/^- (\d{4}-\d\d-\d\d \d\d:\d\d) (gates|open-pr) (\S+?):? (.*)$/gm)]
      .some(m => m[1] >= since && m[3] === w.name && (m[2] === 'open-pr' || /all passed/.test(m[4])));
    const stage = parked ? 'parked' as const : s.asks.has(w.name) ? 'you' as const : checked ? 'check' as const : 'build' as const;
    return {
      name: w.name, repo: w.repo, task: cut(w.task.split('\n')[0], 160), now: s.now[w.name] ?? '', stage, started: w.started ?? '',
      status: parked ? 'parked' : live?.get(w.pane) ?? 'unknown',
      ...(Object.hasOwn(s.topicOf, w.name) ? { topic: s.topicOf[w.name] } : {}),
      ...(w.routine ? { routine: w.routine } : {}),
      ...(parked ? { why: parkedWhy(w.name, s.log, s.parkedOn?.[w.name]) } : {}),
    };
  });
}

// The workers no open topic claims, running or finished and not cleaned up: the cockpit lists them under Unsorted, so
// a worker without a topic is never invisible. A routine's worker shows in the routines section instead.
export const unsorted = (cards: WorkerCard[]) => cards.filter(c => !c.topic && !c.routine);

// What a worker does now, from its newest feed event: its last report's first line, or the last prompt it got.
export function workerNow(events: FeedEvent[]): string {
  const e = [...events].sort((a, b) => a.ts.localeCompare(b.ts)).filter(x => (x.event === 'Stop' && x.msg) || (x.event === 'UserPromptSubmit' && x.prompt && !x.prompt.startsWith('<'))).at(-1);
  if (!e) return '';
  return e.event === 'Stop' ? `said: ${cut(firstLine(e.msg), 140)}` : `told: ${cut(firstLine(e.prompt), 140)}`;
}

// The revision of what the page shows: the same ledger gives the same rev, so a poll that brings nothing new changes
// nothing on the page. The caller leaves out what changes on every build (the build time).
export const cockpitRev = (shown: unknown) => createHash('sha256').update(JSON.stringify(shown)).digest('hex').slice(0, 16);

export type Seat = { name: string; active: boolean; week: number | null; fiveHour: number | null; at: number | null };
// Each seat's last usage as the watcher read it; active: the seat the live login belongs to (by organization).
export function seats(accounts: Pick<Account, 'name' | 'orgId'>[], state: Pick<AccountsState, 'usage'>, activeOrg?: string): Seat[] {
  return accounts.map(a => {
    const u = state.usage?.[a.name];
    return { name: a.name, active: !!activeOrg && a.orgId === activeOrg, week: u?.sevenDay?.pct ?? null, fiveHour: u?.fiveHour?.pct ?? null, at: u?.at ?? null };
  });
}

const MEDIA_EXT = /\.(png|jpe?g|gif|webp|mp4|webm|mov)$/i;
// The files a topic's detail opens inline: screenshots and clips (its links, its asks, its decisions, its workers'
// reports) and markdown files (its links, its decisions, its events' files, its workers' briefs).
export function topicFiles(t: TopicView, items: Item[], decisions: { id: string; md: string }[], feed: FeedEvent[], workers: Worker[], root: string, home = '') {
  const local = (p: string) => p.startsWith('/');
  const mine = workers.filter(w => t.workers.includes(w.name));
  const media = [
    ...t.links.map(l => l.url).filter(u => local(u) && MEDIA_EXT.test(u)),
    ...items.filter(i => t.asks.includes(i.key)).flatMap(i => i.media),
    ...decisions.filter(d => t.decisions.includes(d.id)).flatMap(d => mediaPaths(d.md, root, home)),
    ...feed.filter(e => e.event === 'Stop' && mine.some(w => (w.sid ? e.sid === w.sid : e.cwd === w.worktree))).flatMap(e => mediaPaths(`${e.msg}\n${e.tail ?? ''}`, root, home)),
  ];
  const docs = [
    ...t.links.map(l => l.url).filter(u => local(u) && /\.md$/i.test(u)),
    ...t.decisions.map(id => `${root}/decisions/${id}.md`),
    ...t.events.map(e => e.ref ?? '').filter(r => local(r) && /\.md$/i.test(r)),
    ...mine.map(w => `${root}/briefs/${w.name}.md`),
  ];
  return { media: [...new Set(media)], docs: [...new Set(docs)] };
}

// Who may open the cockpit (docs/cockpit.md, On the phone). The 127.0.0.1 listener hears this Mac's own processes,
// which are trusted, and `tailscale serve`, which proxies the phone's HTTPS requests there: a proxied request carries
// the X-Forwarded headers or the machine's tailnet name, and passes only with Tailscale-User-Login naming the owner
// (serve sets it and drops any copy a client sent) or the login cookie. The tailnet listener (100.x:<port>) is reached
// straight from other devices, so identity headers there could be forged: only the cookie counts.
// host: the request's Host; 'host' is a stray name (421), 'auth' a request without a valid identity (401).
export type Access = 'ok' | 'host' | 'auth';
export type AccessInput = {
  listener: 'local' | 'tailnet'; host: string; port: number; hosts: string[]; magicDns: string;
  login?: string; forwarded: boolean; owner: string; cookie: boolean;
};
export function access(a: AccessInput): Access {
  const m = a.host.match(/^(.*?)(?::(\d+))?$/)!, name = m[1].toLowerCase(), p = m[2] ? Number(m[2]) : undefined;
  const dns = a.magicDns.toLowerCase(), magic = !!dns && (name === dns || name === dns.split('.')[0]);
  const ours = p === a.port && (a.hosts.includes(name) || name === 'localhost' || magic);
  if (a.listener === 'tailnet') return !ours ? 'host' : a.cookie ? 'ok' : 'auth';
  const proxied = a.forwarded || a.login !== undefined || (magic && p !== a.port);
  if (!proxied) return ours ? 'ok' : 'host';
  if (!ours && !magic) return 'host';
  return (!!a.owner && a.login === a.owner) || a.cookie ? 'ok' : 'auth';
}

// This Mac's tailnet name and the login of the tailnet user it belongs to, from `tailscale status --json`; login
// overrides the owner (ORCH_COCKPIT_LOGIN). Output that does not parse (Tailscale not up yet) gives empty strings.
export function tailscaleSelf(statusJson: string, login?: string): { magicDns: string; owner: string } {
  try {
    const s = JSON.parse(statusJson);
    return { magicDns: String(s.Self?.DNSName ?? '').replace(/\.$/, ''), owner: login ?? String(s.User?.[s.Self?.UserID]?.LoginName ?? '') };
  } catch { return { magicDns: '', owner: login ?? '' }; }
}

// A POST's Origin must be exactly the page's own: scheme, host and port of one of the origins this request was made
// to (http://<Host> on a listener, <X-Forwarded-Proto>://<X-Forwarded-Host> through serve). A default port written
// out or left off is the same origin; anything else, or an Origin that does not parse, is not.
export function sameOrigin(origin: string, own: string[]): boolean {
  const parse = (u: string) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.host ? x.origin : null; } catch { return null; } };
  const o = parse(origin);
  return !!o && own.some(u => parse(u) === o);
}

// The origins a request was made to, for sameOrigin: the listener's own (always plain http), and what serve says the
// browser asked for when it forwarded the request.
export function requestOrigins(host: string, forwardedHost?: string, forwardedProto?: string): string[] {
  return [host ? `http://${host}` : '', forwardedHost ? `${forwardedProto === 'http' ? 'http' : 'https'}://${forwardedHost}` : ''].filter(Boolean);
}

// The web app manifest: a home-screen install opens standalone, without browser bars, on the calls (docs/cockpit.md).
export function manifest(icons: Record<string, number>) {
  return {
    name: 'orch cockpit', short_name: 'orch', id: '/', start_url: '/', scope: '/', display: 'standalone',
    background_color: '#131210', theme_color: '#131210',
    icons: Object.entries(icons).filter(([p]) => p.startsWith('/icons/')).flatMap(([src, n]) => {
      const icon = { src, sizes: `${n}x${n}`, type: 'image/png' };
      return n >= 512 ? [{ ...icon, purpose: 'any' }, { ...icon, purpose: 'maskable' }] : [{ ...icon, purpose: 'any' }];
    }),
  };
}

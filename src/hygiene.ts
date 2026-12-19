// What scripts/disk-hygiene.sh frees beyond Docker and caches, decided here; src/hygiene-io.ts measures and deletes.
// The 14.12. deep dive (D-170): evrloot-next/data runs, orphan worktrees and the folders that grow were never looked at.

export const GB = 1048576;
export const DAY = 86_400_000;
export const gb = (kb: number) => (kb / GB).toFixed(1);
const row = (kb: number, what: string) => `${gb(kb).padStart(6)} GB  ${what}`;

// Whether a process uses a path: a cwd is it or lies under it, or an argument names it or something under it. A shared
// prefix (/a/orch-x vs /a/orch-xy) does not count.
export function inUse(path: string, cwds: string[], args: string[]): boolean {
  const under = (p: string) => p === path || p.startsWith(`${path}/`);
  if (cwds.some(under)) return true;
  const esc = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[\\s=:'"])${esc}(/|[\\s'"]|$)`);
  return args.some(a => re.test(a));
}
// lsof -d cwd -Fn: "p<pid>", "fcwd", "n<path>" lines.
export const parseLsofCwds = (out: string) => out.split('\n').filter(l => l.startsWith('n/')).map(l => l.slice(1));

// 1. Top consumers. du -k -d N gives "<kb>\t<path>" per folder. A folder of EXPAND_GB or more whose biggest child holds
// EXPAND_SHARE of it is shown as its children instead, so the report names rig-pilot, not ~/code.
export const EXPAND_GB = 10, EXPAND_SHARE = 0.4, TOP = 10, KEEP_GB = 1;
// Folders under home that macOS privacy (TCC) guards: du on them ran into its 10 minute timeout on 14.12. without a
// size. Skipped and named; Docker.raw, inside Library/Containers, is measured on its own.
export const PRIVATE = ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Library/Containers', 'Library/Group Containers',
  'Library/Mobile Documents', 'Library/Photos', 'Library/Mail', 'Library/Messages', 'Library/Safari', 'Library/Calendars', 'Library/Reminders'];
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export type Sizes = Record<string, number>;
export function parseDu(out: string): Sizes {
  const s: Sizes = {};
  for (const l of out.split('\n')) {
    const m = l.match(/^(\d+)\t(.+)$/);
    if (m) s[m[2]] = Number(m[1]);
  }
  return s;
}

export function consumers(sizes: Sizes, roots: string[]): { path: string; kb: number }[] {
  const kids = new Map<string, string[]>();
  for (const p of Object.keys(sizes)) {
    const parent = p.slice(0, p.lastIndexOf('/')) || '/';
    if (parent === p) continue;
    const ks = kids.get(parent);
    if (ks) ks.push(p); else kids.set(parent, [p]);
  }
  const leaves = (p: string): string[] => {
    const ks = kids.get(p) ?? [];
    const big = ks.reduce((m, k) => Math.max(m, sizes[k]), 0);
    return sizes[p] >= EXPAND_GB * GB && big >= EXPAND_SHARE * sizes[p] ? ks.flatMap(leaves) : [p];
  };
  return roots.filter(r => r in sizes).flatMap(leaves).map(path => ({ path, kb: sizes[path] }))
    .sort((a, b) => b.kb - a.kb).slice(0, TOP);
}

// State kept between nights: every measured folder of KEEP_GB or more, so tonight's top 10 has last night's sizes.
export type ConsumerState = { at: string; kb: Sizes };
export const keepSizes = (sizes: Sizes): Sizes =>
  Object.fromEntries(Object.entries(sizes).filter(([, kb]) => kb >= KEEP_GB * GB));

export function renderConsumers(top: { path: string; kb: number }[], prev: ConsumerState | undefined, home: string): string[] {
  const short = (p: string) => p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
  const growth = (p: string, kb: number) => {
    if (!prev) return 'first night';
    const was = prev.kb[p];
    if (was === undefined) return `new, under ${KEEP_GB} GB on ${prev.at}`;
    const d = kb - was;
    return `${d >= 0 ? '+' : '-'}${gb(Math.abs(d))} GB`;
  };
  return [`top ${top.length} folders${prev ? ` (growth since ${prev.at})` : ''}:`, ...top.map(t => `  ${row(t.kb, `${short(t.path)}  ${growth(t.path, t.kb)}`)}`)];
}

// 2. Orphan worktrees: a folder under ~/.herdr/worktrees/<repo>/ that is not a running worker's, untouched for
// WORKTREE_DAYS and in no process's cwd or arguments. Its uncommitted and untracked files go to saved/ first; one with
// more than SAVE_CAP_GB of them is left for a look by hand.
export const WORKTREE_DAYS = 7, SAVE_CAP_GB = 1;
export type WorktreeFacts = {
  path: string; label: string; kb: number;
  gitWorktree: boolean; locked: boolean; runningWorker: boolean; busy: boolean | 'unknown';
  newestMs: number; unsavedKb: number; unsaved: number;
  // git status, diff, diff --cached or ls-files failed or timed out: what the worktree holds is unknown.
  gitOk: boolean;
  // A detached HEAD whose commit no branch or remote branch contains: removal would leave it to gc.
  orphanCommits: boolean;
};
export type Verdict = { remove: true } | { remove: false; why: string };
export function judgeWorktree(f: WorktreeFacts, now: number): Verdict {
  const keep = (why: string): Verdict => ({ remove: false, why });
  if (f.runningWorker) return keep('running worker');
  if (!f.gitWorktree) return keep('not a git worktree');
  if (f.locked) return keep('locked');
  if (now - f.newestMs < WORKTREE_DAYS * DAY) return keep(`touched ${plural(Math.max(0, Math.floor((now - f.newestMs) / DAY)), 'day')} ago`);
  if (f.busy === 'unknown') return keep('busy check failed');
  if (f.busy) return keep('in use by a process');
  if (!f.gitOk) return keep('git status or diff failed; look by hand');
  if (f.orphanCommits) return keep('detached HEAD with commits on no branch; look by hand');
  if (f.unsavedKb > SAVE_CAP_GB * GB) return keep(`${gb(f.unsavedKb)} GB uncommitted or gitignored, over the ${SAVE_CAP_GB} GB save cap; look by hand`);
  return { remove: true };
}

// git status --porcelain=v1 -z --untracked-files=all: what saved/ must get. Renames carry the old name as a second
// field. Deleted files have nothing to copy; diff.patch beside the copies records them.
export function unsavedFiles(statusZ: string): string[] {
  const parts = statusZ.split('\0');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1], path = e.slice(3);
    if (x === 'R' || x === 'C') i++;
    if (x === 'D' || y === 'D') continue;
    out.push(path);
  }
  return out;
}

// 3. evrloot-next data runs: under data/citizen/<run>, the largest folders with nothing modified for DATA_DAYS, no
// path a ledger names or git tracks (live item sources) inside or above them, and no process using them. A run with a
// live item keeps that item's folders; its old rest goes. Symlinks are never followed: a run that holds one, or that
// any symlink under data/ or a worktree's data/ points into, is left whole (two review rounds found alias holes).
export const DATA_DAYS = 14;
export type DataNode = { path: string; kb: number; newestMs: number; dir: boolean; link: boolean; children: DataNode[] };
export const hasLink = (n: DataNode): boolean => n.link || n.children.some(hasLink);

// Runs a symlink target touches: the target is the run, lies inside it, or is a folder above it (data/, the repo).
// roots are the spellings of the repo's path (as configured, and real).
export function linkedRuns(units: string[], roots: string[], targets: string[]): Set<string> {
  const touched = new Set<string>();
  const ts = targets.map(t => t.replace(/\/+$/, ''));
  for (const u of units) for (const root of roots) {
    const abs = `${root}/${u}`;
    if (ts.some(t => t === abs || t.startsWith(`${abs}/`) || abs.startsWith(`${t}/`))) touched.add(u);
  }
  return touched;
}

// Paths a ledger names, relative to the repo: "data/…" alone, or inside an absolute path to any checkout.
// The ledger is parsed and every string walked, so a path with spaces stays whole. undefined when it is not JSON (a
// ledger being written): the caller then deletes nothing.
export function ledgerRefs(text: string): string[] | undefined {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return undefined; }
  const refs: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      for (let i = v.indexOf('data/'); i >= 0; i = v.indexOf('data/', i + 1))
        if (i === 0 || v[i - 1] === '/') refs.push(v.slice(i).replace(/\/+$/, ''));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(json);
  return refs;
}

export function protectedSet(refs: Iterable<string>): (p: string) => boolean {
  const exact = new Set<string>(), above = new Set<string>();
  for (const r of refs) {
    exact.add(r);
    for (let i = r.indexOf('/'); i > 0; i = r.indexOf('/', i + 1)) above.add(r.slice(0, i));
  }
  return (p: string) => {
    if (exact.has(p) || above.has(p)) return true;
    for (let i = p.lastIndexOf('/'); i > 0; i = p.lastIndexOf('/', i - 1)) if (exact.has(p.slice(0, i))) return true;
    return false;
  };
}

// Runs that tracked source names by path (18.12.: tests read yield-ship pages and walkers-sm layers that were deleted).
// Any "citizen/<run>" counts, so data/citizen/x and ../../citizen/x both do. A template right after a run's start
// widens it: "yield-${id}" is every run starting "yield-"; "${body}/held/mended" is every run with a held/mended in
// it; a template with nothing literal after it is every run. A <placeholder> in prose names no path code reads.
export type RunRef = { run: string } | { prefix: string } | { within: string };
const SEG = /[A-Za-z0-9._@+-]/, TEMPLATE = /^(\$\{[^}]*\}?|\$[A-Za-z_]\w*|\{[^}]*\}?|\*|%[sd])/;
export function sourceRunRefs(text: string): RunRef[] {
  const refs: RunRef[] = [];
  for (let i = text.indexOf('citizen/'); i >= 0; i = text.indexOf('citizen/', i + 1)) {
    if (i > 0 && SEG.test(text[i - 1])) continue;
    let j = i + 8;
    while (j < text.length && SEG.test(text[j])) j++;
    const name = text.slice(i + 8, j), t = text.slice(j).match(TEMPLATE);
    if (!t) { if (name) refs.push({ run: name }); continue; }
    if (name) { refs.push({ prefix: name }); continue; }
    const tail = text.slice(j + t[0].length).match(/^\/?((?:[A-Za-z0-9._@+-]+\/?)*)/)![1].replace(/\/+$/, '');
    refs.push(tail ? { within: tail } : { prefix: '' });
  }
  return refs;
}
export function namedRuns(units: DataNode[], refs: RunRef[]): Set<string> {
  const exact = new Set<string>(), prefixes = new Set<string>(), within = new Set<string>();
  for (const r of refs) if ('run' in r) exact.add(r.run); else if ('prefix' in r) prefixes.add(r.prefix); else within.add(r.within);
  const holds = (n: DataNode, top: boolean): boolean =>
    (!top && [...within].some(w => n.path.endsWith(`/${w}`))) || n.children.some(c => holds(c, false));
  return new Set(units.filter(u => {
    const name = u.path.slice(u.path.lastIndexOf('/') + 1);
    return exact.has(name) || [...prefixes].some(p => name.startsWith(p)) || (within.size > 0 && holds(u, true));
  }).map(u => u.path));
}

// Which runs a process blocks: a run is busy when a process's cwd or an open file lies inside it, or an argument
// names it or a path inside it. The whole run, not just the folder: a job in a run reads its siblings by relative
// path. A cwd at the repo root or elsewhere in data/ (a pane shell, a mockup server) blocks no run.
export function busyRuns(units: string[], root: string, touched: string[], args: string[]): (p: string) => boolean {
  const blocked = units.filter(u => inUse(`${root}/${u}`, touched, args));
  return p => blocked.some(u => p === u || p.startsWith(`${u}/`));
}

export function staleData(units: DataNode[], now: number, isProtected: (p: string) => boolean, busy: (p: string) => boolean): DataNode[] {
  const pick = (n: DataNode): DataNode[] => {
    if (!n.dir) return [];
    if (!isProtected(n.path) && !busy(n.path) && now - n.newestMs >= DATA_DAYS * DAY) return [n];
    return n.children.flatMap(pick);
  };
  return units.flatMap(pick).sort((a, b) => b.kb - a.kb);
}

// The summary gets one line per run (3327 folders on the first dry run); the full list goes to a file.
export function byUnit(picked: { path: string; kb: number }[], units: string[]): { kb: number; what: string }[] {
  const groups = new Map<string, { kb: number; n: number; only: string }>();
  for (const p of picked) {
    const u = units.find(u => p.path === u || p.path.startsWith(`${u}/`)) ?? p.path;
    const g = groups.get(u) ?? { kb: 0, n: 0, only: p.path };
    groups.set(u, { kb: g.kb + p.kb, n: g.n + 1, only: g.only });
  }
  return [...groups].map(([u, g]) => ({ kb: g.kb, what: g.n === 1 ? g.only : `${u} (${g.n} folders)` })).sort((a, b) => b.kb - a.kb);
}

// 4. One line each night for what the deletes cannot reach.
export const vmLine = (dockerKb: number | undefined, swapGb: number | undefined) =>
  `Docker.raw ${dockerKb === undefined ? 'not found' : `${gb(dockerKb)} GB on disk`}, swap ${swapGb === undefined ? '?' : swapGb.toFixed(1)} GB used`;

export const listed = (items: { kb: number; what: string }[]) => items.map(i => `  ${row(i.kb, i.what)}`);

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

// 3. evrloot-next data runs: report only. Each folder in data/citizen with nothing modified for DATA_DAYS is listed
// with its size and age; nothing under data/ is deleted. Deleting went wrong (14.-18.12. it removed runs tests read)
// and three review rounds of protection rules still found holes (D-170, 19.12.).
export const DATA_DAYS = 14, DATA_SHOWN = 10;
export type DataRun = { path: string; kb: number; newestMs: number };
export const staleRuns = (runs: DataRun[], now: number): DataRun[] =>
  runs.filter(r => now - r.newestMs >= DATA_DAYS * DAY).sort((a, b) => b.kb - a.kb || a.path.localeCompare(b.path));
export const runRows = (runs: DataRun[], now: number) =>
  runs.map(r => ({ kb: r.kb, what: `${r.path}  untouched ${plural(Math.floor((now - r.newestMs) / DAY), 'day')}` }));

// 4. One line each night for what the deletes cannot reach.
export const vmLine = (dockerKb: number | undefined, swapGb: number | undefined) =>
  `Docker.raw ${dockerKb === undefined ? 'not found' : `${gb(dockerKb)} GB on disk`}, swap ${swapGb === undefined ? '?' : swapGb.toFixed(1)} GB used`;

export const listed = (items: { kb: number; what: string }[]) => items.map(i => `  ${row(i.kb, i.what)}`);

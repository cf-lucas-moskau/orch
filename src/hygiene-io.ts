// The measuring and deleting behind src/hygiene.ts, run nightly by scripts/disk-hygiene.sh through src/hygiene-run.ts.
import { execFile, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import {
  consumers, DATA_DAYS, DATA_SHOWN, DAY, gb, inUse, judgeWorktree, keepSizes, listed, parseDu, parseLsofCwds, plural, PRIVATE, renderConsumers,
  runRows, staleRuns, unsavedFiles, vmLine, WORKTREE_DAYS, type ConsumerState, type DataRun, type Sizes, type WorktreeFacts,
} from './hygiene.ts';
import { parseSwapGb } from './disk.ts';
import { parseProjects, projectFor, unsavedIgnored, type Project } from './dispatch.ts';

const sh = (cmd: string, args: string[], timeout = 120_000, input?: string) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 30, input });
  return { ok: r.status === 0, out: r.stdout ?? '' };
};
// git status on a big worktree can take minutes; a timeout counts as a failure, never as an empty answer.
const git = (dir: string, ...args: string[]) => sh('git', ['-C', dir, ...args], 10 * 60_000);
const dirs = (p: string) => { try { return readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(p, d.name)); } catch { return []; } };
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
// Exists as a directory entry: a dangling symlink counts (existsSync follows it and says no).
const present = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const step = (name: string, text: string) => `${name.padEnd(22)} ${text}`;

// Every process's cwd and command line. ok is false when lsof or ps failed or lsof listed nothing: then everything
// counts as busy.
export type Procs = { ok: boolean; cwds: string[]; args: string[] };
export function processes(): Procs {
  const lsof = sh('lsof', ['-n', '-P', '-d', 'cwd', '-Fn'], Number(process.env.DISK_HYGIENE_LSOF_TIMEOUT ?? 120) * 1000);
  const ps = sh('ps', ['-axww', '-o', 'command=']);
  const cwds = parseLsofCwds(lsof.out);
  return { ok: lsof.ok && ps.ok && cwds.length > 0, cwds, args: ps.out.split('\n') };
}
const busyIn = (procs: Procs) => (p: string) => [p, real(p)].some(q => inUse(q, procs.cwds, procs.args));

// Allocated KB of a tree, symlinks not followed, and its newest mtime (folders count: a delete inside touches them).
// newest stops early once it passes `stopAt`, so a busy worktree is not walked to the end.
function walk(p: string, skip = new Set<string>(), stopAt = Infinity): { kb: number; newestMs: number } {
  let kb = 0, newestMs = 0;
  const go = (q: string) => {
    let st;
    try { st = lstatSync(q); } catch { return; }
    kb += st.blocks / 2;
    newestMs = Math.max(newestMs, st.mtimeMs);
    if (!st.isDirectory() || newestMs > stopAt) return;
    let names: string[] = [];
    try { names = readdirSync(q); } catch {}
    for (const n of names) if (!skip.has(n)) go(join(q, n));
  };
  go(p);
  return { kb, newestMs };
}

// 1. One du per folder inside each root, DU_PARALLEL at a time, each stopped after DU_TIMEOUT_MS: one du over all of
// home ran past 30 minutes (~/Library alone over 9) and named nothing. A root that is itself inside another root
// (~/Library in ~) is split too. A root's size is the sum of its folders; the ones that timed out are named.
const DU_PARALLEL = 6, DU_TIMEOUT_MS = Number(process.env.DISK_HYGIENE_DU_TIMEOUT ?? 600) * 1000;
export async function measure(roots: string[], depth: number, skip: string[] = []): Promise<{ sizes: Sizes; timedOut: string[] }> {
  const targets = roots.flatMap(dirs).filter(t => !roots.includes(t) && !skip.includes(t));
  const sizes: Sizes = {}, timedOut: string[] = [];
  const queue = [...targets];
  const du = (t: string) => new Promise<void>(res => execFile('du', ['-k', '-x', '-d', String(depth), t],
    { encoding: 'utf8', timeout: DU_TIMEOUT_MS, maxBuffer: 1 << 28 }, (e, out) => {
      const s = parseDu(out ?? '');
      if (e && (e as any).killed) timedOut.push(t);
      else if (t in s) Object.assign(sizes, s);
      res();
    }));
  await Promise.all(Array.from({ length: DU_PARALLEL }, async () => { for (let t; (t = queue.shift());) await du(t); }));
  for (const r of [...roots].sort((a, b) => b.length - a.length)) sizes[r] = dirs(r).reduce((s, c) => s + (sizes[c] ?? 0), 0);
  return { sizes, timedOut: timedOut.sort() };
}

// 2. Orphan worktrees. What a removal must save: uncommitted and untracked files (symlinks too), gitignored files that
// are not build output or the repo's scratch (unsavedIgnored, as orch cleanup decides, `!path` exceptions included), the
// unstaged and the staged diff, and HEAD. undefined when any git command failed or timed out.
type Rescue = { paths: string[]; kb: number; diff: string; staged: string; head: string; branch: string; orphanCommits: boolean };
function rescue(path: string, projects: Project[]): Rescue | undefined {
  const status = git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const ignored = git(path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory');
  const diff = git(path, 'diff', '--binary', 'HEAD'), staged = git(path, 'diff', '--cached', '--binary'), head = git(path, 'rev-parse', 'HEAD');
  if (![status, ignored, diff, staged, head].every(r => r.ok)) return undefined;
  const common = git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common.ok) return undefined;
  const proj = projectFor(projects.map(p => ({ ...p, path: real(p.path) })), { path: real(dirname(common.out.trim())) });
  const branch = git(path, 'symbolic-ref', '-q', '--short', 'HEAD');
  let orphanCommits = false;
  if (!branch.ok) {
    const c = git(path, 'for-each-ref', '--count=1', '--contains', head.out.trim(), 'refs/heads', 'refs/remotes');
    if (!c.ok) return undefined;
    orphanCommits = !c.out.trim();
  }
  // An exception reached through a symlinked folder would save, and size, what lies outside the worktree: look by hand.
  const top = real(path);
  const outside = (e: string) => { const d = real(dirname(join(path, e))); return d !== top && !d.startsWith(`${top}/`); };
  if ((proj?.scratchKeep ?? []).some(e => present(join(path, e)) && outside(e))) return undefined;
  const paths = [...unsavedFiles(status.out), ...unsavedIgnored(ignored.out, [], proj?.scratch, proj?.scratchKeep, rel => present(join(path, rel)), rel => isLink(join(path, rel))).map(p => p.replace(/\/+$/, ''))];
  return {
    paths, kb: paths.reduce((s, p) => s + walk(join(path, p)).kb, 0), diff: diff.out, staged: staged.out,
    head: head.out.trim(), branch: branch.ok ? branch.out.trim() : '(detached)', orphanCommits,
  };
}

// The facts per worktree folder, and the rescue of each candidate. The rescue runs once, and only for a worktree
// that passed the cheap checks (worker, git, age, lock, busy): it can take minutes on a big one.
type Worker = { worktree?: string; status?: string; name?: string };
export function worktreeFacts(root: string, workers: Worker[], procs: Procs, now: number, projects: Project[] = []): { facts: WorktreeFacts; rescue?: Rescue }[] {
  const owned = new Set(workers.filter(w => w.worktree && w.status !== 'closed').map(w => real(w.worktree!)));
  const busy = busyIn(procs);
  return dirs(root).flatMap(dirs).map(path => {
    const label = `${basename(dirname(path))}/${basename(path)}`;
    const gitWorktree = (() => { try { return lstatSync(join(path, '.git')).isFile(); } catch { return false; } })();
    const runningWorker = owned.has(real(path));
    const base: WorktreeFacts = {
      path, label, kb: 0, gitWorktree, runningWorker, locked: false, busy: false, newestMs: now, unsavedKb: 0, unsaved: 0, gitOk: true, orphanCommits: false,
    };
    if (runningWorker || !gitWorktree) return { facts: base };
    const { newestMs } = walk(path, new Set(['node_modules', '.git']), now - WORKTREE_DAYS * DAY);
    if (now - newestMs < WORKTREE_DAYS * DAY) return { facts: { ...base, newestMs } };
    const list = git(path, 'worktree', 'list', '--porcelain');
    const locked = !list.ok || list.out.split('\n\n').some(e => e.split('\n').some(l => l === `worktree ${real(path)}` || l === `worktree ${path}`) && /\nlocked/.test(e));
    const b = procs.ok ? busy(path) : 'unknown';
    const checked = { ...base, newestMs, locked, busy: b };
    if (locked || b !== false) return { facts: checked };
    const r = rescue(path, projects);
    return { facts: { ...checked, gitOk: !!r, orphanCommits: r?.orphanCommits ?? false, unsavedKb: r?.kb ?? 0, unsaved: r?.paths.length ?? 0 }, rescue: r };
  });
}

// Saves the rescue to <saved>/files/ (paths as in the worktree, symlinks as symlinks) and <saved>/meta/ (diff.patch,
// staged.patch, HEAD.txt; apart, so a worktree's own diff.patch is not overwritten), then removes the worktree. Any
// failure leaves the worktree. Returns an error or ''.
export function removeWorktree(path: string, r: Rescue, saved: string): string {
  try {
    // cpSync refuses a dangling symlink, so one is recreated as the link it is.
    for (const p of r.paths) {
      if (existsSync(join(path, p))) cpSync(join(path, p), join(saved, 'files', p), { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
      else { mkdirSync(dirname(join(saved, 'files', p)), { recursive: true }); symlinkSync(readlinkSync(join(path, p)), join(saved, 'files', p)); }
    }
    mkdirSync(join(saved, 'meta'), { recursive: true });
    if (r.diff) writeFileSync(join(saved, 'meta', 'diff.patch'), r.diff);
    if (r.staged) writeFileSync(join(saved, 'meta', 'staged.patch'), r.staged);
    writeFileSync(join(saved, 'meta', 'HEAD.txt'), `${r.branch} ${r.head}\n`);
  } catch (e: any) { return `saving to ${saved} failed, worktree left: ${e.message}`; }
  const common = git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common.ok || !common.out.trim()) return 'no main repo found, worktree left';
  const rm = spawnSync('git', ['--git-dir', common.out.trim(), 'worktree', 'remove', '--force', path], { encoding: 'utf8', timeout: 10 * 60_000 });
  return rm.status === 0 ? '' : `git worktree remove failed: ${(rm.stderr ?? '').trim()}`;
}

// 3. evrloot-next data runs, report only: each folder directly in data/citizen, sized and aged by walk (symlinks not
// followed). Nothing under data/ is read for deleting or deleted.
export function dataRuns(evrloot: string): DataRun[] | undefined {
  const citizen = join(evrloot, 'data', 'citizen');
  if (!existsSync(citizen)) return undefined;
  return dirs(citizen).map(p => ({ path: relative(evrloot, p), ...walk(p) }));
}

export type HygieneOpts = { apply: boolean; now: number; home: string; orch: string; worktrees: string; evrloot: string; duRoots: string[]; duDepth: number; dockerRaw: string };

export async function runHygiene(o: HygieneOpts): Promise<string[]> {
  const verb = o.apply ? 'freed' : 'would free';
  const procs = processes();
  const lines: string[] = [];
  const stamp = new Date(o.now).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

  // A half-written or missing workers.json would make every worker's worktree look orphaned.
  let workers: Worker[] | undefined;
  try { const w = JSON.parse(readFileSync(join(o.orch, 'workers.json'), 'utf8')); if (Array.isArray(w)) workers = w; } catch {}
  if (!workers) lines.push(step('orphan worktrees', `ERROR: ${join(o.orch, 'workers.json')} unreadable; removed nothing`));
  else {
    const gone: { kb: number; what: string }[] = [], kept: string[] = [];
    // Without projects.md no path is scratch, so everything ignored is saved.
    let projects: Project[] = [];
    try { projects = parseProjects(readFileSync(join(o.orch, 'projects.md'), 'utf8')); } catch {}
    for (const { facts: f, rescue: r } of worktreeFacts(o.worktrees, workers, procs, o.now, projects)) {
      const v = judgeWorktree(f, o.now);
      if (!v.remove || !r) { kept.push(`${f.label} (${v.remove ? 'no rescue' : v.why})`); continue; }
      f.kb = walk(f.path).kb;
      const saved = join(o.orch, 'saved', `${basename(dirname(f.path))}__${basename(f.path)}-${stamp}`);
      const err = o.apply ? removeWorktree(f.path, r, saved) : '';
      if (err) { kept.push(`${f.label} (${err})`); continue; }
      gone.push({ kb: f.kb, what: `${f.label}${f.unsaved ? ` (${plural(f.unsaved, 'unsaved path')}, ${gb(f.unsavedKb)} GB, to saved/${basename(saved)})` : ''}` });
    }
    gone.sort((a, b) => b.kb - a.kb);
    lines.push(step('orphan worktrees', `${verb} ${gb(gone.reduce((s, g) => s + g.kb, 0))} GB (${gone.length} untouched ${WORKTREE_DAYS}+ days, no running worker's, not in use)`),
      ...listed(gone), ...kept.length ? [`  kept: ${kept.join(', ')}`] : []);
  }

  const runs = dataRuns(o.evrloot);
  if (!runs) lines.push(step('evrloot data runs', `skipped, ${join(o.evrloot, 'data', 'citizen')} not found`));
  else {
    const stale = runRows(staleRuns(runs, o.now), o.now);    const list = join(o.orch, 'notes', 'disk-hygiene', `${stamp}-${o.apply ? 'apply' : 'dry-run'}.txt`);
    mkdirSync(dirname(list), { recursive: true });
    writeFileSync(list, listed(stale).join('\n') + '\n');
    lines.push(step('evrloot data runs', `report only, deleted nothing: ${plural(stale.length, 'run')} untouched ${DATA_DAYS}+ days, ${gb(stale.reduce((s, r) => s + r.kb, 0))} GB (all in ${list})`),
      ...listed(stale.slice(0, DATA_SHOWN)), ...stale.length > DATA_SHOWN ? [`  and ${stale.length - DATA_SHOWN} more`] : []);
  }

  const docker = (() => { try { return statSync(o.dockerRaw).blocks / 2; } catch { return undefined; } })();
  lines.push(step('vm', vmLine(docker, parseSwapGb(sh('sysctl', ['vm.swapusage'], 10_000).out))));

  const statePath = join(o.orch, 'disk-hygiene.json');
  let prev: ConsumerState | undefined;
  try { prev = JSON.parse(readFileSync(statePath, 'utf8')); } catch {}
  const { sizes, timedOut } = await measure(o.duRoots, o.duDepth, PRIVATE.map(p => join(o.home, p)));
  const tops = o.duRoots.filter(r => !o.duRoots.some(q => r.startsWith(`${q}/`)));
  lines.push(...renderConsumers(consumers(sizes, tops), prev, o.home), `  not measured (macOS privacy): ${PRIVATE.join(', ')}`,
    ...timedOut.length ? [`  not measured, du over ${DU_TIMEOUT_MS / 60_000} min: ${timedOut.join(', ')}`] : []);
  if (o.apply) {
    const at = new Date(o.now);
    const p2 = (n: number) => String(n).padStart(2, '0');
    writeFileSync(statePath, JSON.stringify({ at: `${at.getFullYear()}-${p2(at.getMonth() + 1)}-${p2(at.getDate())} ${p2(at.getHours())}:${p2(at.getMinutes())}`, kb: keepSizes(sizes) }, null, 1));
  }
  return lines;
}

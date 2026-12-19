// The measuring and deleting behind src/hygiene.ts, run nightly by scripts/disk-hygiene.sh through src/hygiene-run.ts.
import { execFile, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  busyRuns, byUnit, consumers, DATA_DAYS, DAY, gb, hasLink, inUse, judgeWorktree, keepSizes, ledgerRefs, linkedRuns, listed, namedRuns, parseDu, parseLsofCwds,
  plural, PRIVATE, protectedSet, renderConsumers, isSource, sourcePatterns, sourceRunRefs, staleData, unsavedFiles, vmLine, WORKTREE_DAYS,
  type ConsumerState, type DataNode, type RunRef, type Sizes, type WorktreeFacts,
} from './hygiene.ts';
import { parseSwapGb } from './disk.ts';
import { unsavedIgnored } from './dispatch.ts';

const sh = (cmd: string, args: string[], timeout = 120_000, input?: string) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 30, input });
  return { ok: r.status === 0, out: r.stdout ?? '' };
};
// git status on a big worktree can take minutes; a timeout counts as a failure, never as an empty answer.
const git = (dir: string, ...args: string[]) => sh('git', ['-C', dir, ...args], 10 * 60_000);
const dirs = (p: string) => { try { return readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(p, d.name)); } catch { return []; } };
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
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
// Files any process holds open under dir, from a full lsof. undefined when lsof failed or listed nothing. -n -P skip
// the DNS and port lookups of network files: 0.3 s instead of 20 on this Mac.
export function openFilesUnder(dir: string): string[] | undefined {
  const r = sh('lsof', ['-n', '-P', '-Fn'], Number(process.env.DISK_HYGIENE_LSOF_TIMEOUT ?? 120) * 1000);
  if (!r.ok || !r.out) return undefined;
  return r.out.split('\n').filter(l => l.startsWith(`n${dir}/`)).map(l => l.slice(1));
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
// are not build output (unsavedIgnored, as orch cleanup decides), the unstaged and the staged diff, and HEAD.
// undefined when any git command failed or timed out.
type Rescue = { paths: string[]; kb: number; diff: string; staged: string; head: string; branch: string; orphanCommits: boolean };
function rescue(path: string): Rescue | undefined {
  const status = git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const ignored = git(path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory');
  const diff = git(path, 'diff', '--binary', 'HEAD'), staged = git(path, 'diff', '--cached', '--binary'), head = git(path, 'rev-parse', 'HEAD');
  if (![status, ignored, diff, staged, head].every(r => r.ok)) return undefined;
  const branch = git(path, 'symbolic-ref', '-q', '--short', 'HEAD');
  let orphanCommits = false;
  if (!branch.ok) {
    const c = git(path, 'for-each-ref', '--count=1', '--contains', head.out.trim(), 'refs/heads', 'refs/remotes');
    if (!c.ok) return undefined;
    orphanCommits = !c.out.trim();
  }
  const paths = [...unsavedFiles(status.out), ...unsavedIgnored(ignored.out).map(p => p.replace(/\/+$/, ''))];
  return {
    paths, kb: paths.reduce((s, p) => s + walk(join(path, p)).kb, 0), diff: diff.out, staged: staged.out,
    head: head.out.trim(), branch: branch.ok ? branch.out.trim() : '(detached)', orphanCommits,
  };
}

// The facts per worktree folder, and the rescue of each candidate. The rescue runs once, and only for a worktree
// that passed the cheap checks (worker, git, age, lock, busy): it can take minutes on a big one.
type Worker = { worktree?: string; status?: string; name?: string };
export function worktreeFacts(root: string, workers: Worker[], procs: Procs, now: number): { facts: WorktreeFacts; rescue?: Rescue }[] {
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
    const r = rescue(path);
    return { facts: { ...checked, gitOk: !!r, orphanCommits: r?.orphanCommits ?? false, unsavedKb: r?.kb ?? 0, unsaved: r?.paths.length ?? 0 }, rescue: r };
  });
}

// Saves the rescue to <saved>/files/ (paths as in the worktree, symlinks as symlinks) and <saved>/meta/ (diff.patch,
// staged.patch, HEAD.txt; apart, so a worktree's own diff.patch is not overwritten), then removes the worktree. Any
// failure leaves the worktree. Returns an error or ''.
export function removeWorktree(path: string, r: Rescue, saved: string): string {
  try {
    for (const p of r.paths) cpSync(join(path, p), join(saved, 'files', p), { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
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

// 3. evrloot-next data runs. Live refs: ledgers and tracked data files in the checkout, in every worktree of the repo
// (read from disk, uncommitted edits included), on origin/main (the checkout can lag) and on every orch/* branch not
// merged into it (an open item PR). undefined when anything cannot be read, a ledger on disk that is not valid JSON
// included: then nothing in data/ goes. Also the target of every symlink under the checkout's and each worktree's
// data/. All of it is read before the worktree step removes anything, so a removed worktree's ledger still counts.
const isLedger = (name: string) => /^ledger.*\.json$/.test(name);
// Each blob's text, from git cat-file --batch. false when cat-file failed or a blob is missing, or `each` said stop.
function eachBlob(repo: string, shas: Iterable<string>, each: (text: string) => boolean): boolean {
  const input = [...shas];
  if (!input.length) return true;
  const cat = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: input.join('\n') + '\n', maxBuffer: 1 << 30, timeout: 10 * 60_000 });
  if (cat.status !== 0) return false;
  const buf = cat.stdout;
  for (let at = 0; at < buf.length;) {
    const nl = buf.indexOf(10, at);
    const size = Number(buf.subarray(at, nl).toString().split(' ')[2]);
    if (!Number.isFinite(size) || !each(buf.subarray(nl + 1, nl + 1 + size).toString())) return false;
    at = nl + 1 + size + 1;
  }
  return true;
}

// Source that names runs (sourceRunRefs, isSource; ledgers directly in assets/ stay out: they keep an item's folders,
// not its whole run). origin/main by git grep: as text whatever the attributes say (-a), never coloured
// (color.grep=always hid every match). It exits 1 on no match, which is an answer; a blob it cannot read only shows on
// stderr. A grep over all 845 unmerged branches ran for hours (git greps each tree whole); a branch adds only the
// source blobs it holds unlike origin/main, 6080 of them on 19.12., read in seconds.
const SOURCES = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.json', '*.md', '*.sh', ':(exclude,glob)assets/ledger*.json'];
function mainRefs(repo: string, names: string[]): RunRef[] | undefined {
  const { fixed, continued } = sourcePatterns(names);
  const grep = (flags: string[], pats: string[]) => spawnSync('git', ['-c', 'color.ui=never', '-c', 'color.grep=never', '-C', repo, 'grep',
    '--no-color', '-a', '-h', ...flags, ...pats.flatMap(p => ['-e', p]), 'origin/main', '--', ...SOURCES], { encoding: 'utf8', timeout: 10 * 60_000, maxBuffer: 1 << 30 });
  const out: string[] = [];
  for (const r of [grep(['-i', '-F'], fixed), grep(['-E'], [continued])]) {
    if ((r.status !== 0 && r.status !== 1) || r.stderr) return undefined;
    out.push(r.stdout);
  }
  return sourceRunRefs(out.join('\n'), names);
}
function branchRefs(repo: string, branches: string[], names: string[]): RunRef[] | undefined {
  if (!branches.length) return [];
  // diff-tree --stdin takes object ids only; a ref name it skips without a word.
  const main = git(repo, 'rev-parse', 'origin/main^{commit}'), ids = git(repo, 'rev-parse', ...branches.map(b => `${b}^{commit}`));
  if (!main.ok || !ids.ok) return undefined;
  branches = ids.out.split('\n').filter(Boolean);
  // 270 MB of entries on 19.12., past what one string can hold: read field by field from the buffer.
  const dt = spawnSync('git', ['-C', repo, 'diff-tree', '--stdin', '-r', '-z', '--no-renames', '--no-commit-id', '--', ...SOURCES],
    { input: branches.map(b => `${b} ${main.out.trim()}`).join('\n') + '\n', maxBuffer: 1 << 30, timeout: 10 * 60_000 });
  if (dt.status !== 0) return undefined;
  const buf = dt.stdout, shas = new Set<string>();
  for (let at = 0; at < buf.length;) {
    const end = buf.indexOf(0, at), meta = buf.subarray(at, end < 0 ? buf.length : end).toString();
    at = end < 0 ? buf.length : end + 1;
    if (!meta.startsWith(':')) continue;
    const pathEnd = buf.indexOf(0, at), path = buf.subarray(at, pathEnd < 0 ? buf.length : pathEnd).toString();
    at = pathEnd < 0 ? buf.length : pathEnd + 1;
    const sha = meta.split(' ')[3];
    if (isSource(path) && !/^0+$/.test(sha)) shas.add(sha);
  }
  const refs: RunRef[] = [];
  return eachBlob(repo, shas, text => { for (const r of sourceRunRefs(text, names)) refs.push(r); return true; }) ? refs : undefined;
}
// A worktree adds only what it holds beyond origin/main, read from disk: source files that differ from it (uncommitted
// edits included) and untracked ones. A file the diff names that is gone was deleted and names nothing.
function worktreeRefs(wt: string, names: string[]): RunRef[] | undefined {
  const diff = git(wt, 'diff', '--name-only', '-z', 'origin/main', '--'), others = git(wt, 'ls-files', '-z', '--others', '--exclude-standard');
  if (!diff.ok || !others.ok) return undefined;
  const refs: RunRef[] = [];
  for (const f of new Set([...diff.out.split('\0'), ...others.out.split('\0')].filter(f => f && isSource(f)))) {
    let text: string;
    try { text = readFileSync(join(wt, f), 'utf8'); } catch (e: any) { if (e.code === 'ENOENT') continue; return undefined; }
    for (const r of sourceRunRefs(text, names)) refs.push(r);
  }
  return refs;
}
export type Live = { refs: string[]; targets: string[]; runRefs: RunRef[] };
export function liveState(repo: string, names: string[]): Live | undefined {
  const refs = new Set<string>(), targets: string[] = [], runRefs: RunRef[] = [];
  const addRuns = (rs: RunRef[] | undefined) => { if (!rs) return false; for (const r of rs) runRefs.push(r); return true; };
  const add = (rs: string[] | undefined) => { if (!rs) return false; for (const r of rs) refs.add(r); return true; };
  const wts = git(repo, 'worktree', 'list', '--porcelain');
  if (!wts.ok) return undefined;
  for (const entry of wts.out.split('\n\n')) {
    const wt = entry.match(/^worktree (.+)$/m)?.[1];
    if (!wt || !existsSync(wt)) continue;
    if (existsSync(join(wt, 'data'))) {
      const links = sh('find', [join(wt, 'data'), '-type', 'l', '-print0'], 10 * 60_000);
      if (!links.ok) return undefined;
      for (const l of links.out.split('\0').filter(Boolean)) {
        if (!existsSync(l)) continue;
        let t: string;
        try { t = resolve(dirname(l), readlinkSync(l)); } catch { return undefined; }
        targets.push(t, real(t));
      }
    }
    // Prunable: the folder is there but git lost it (a scratch copy whose .git went), so only its ledgers on disk count.
    const prunable = /^prunable/m.test(entry);
    let ledgers: string[];
    try { ledgers = readdirSync(join(wt, 'assets')).filter(isLedger); } catch { ledgers = []; }
    if (real(wt) === real(repo) && !ledgers.length) return undefined;
    for (const n of ledgers) {
      let text: string;
      try { text = readFileSync(join(wt, 'assets', n), 'utf8'); } catch { return undefined; }
      if (!add(ledgerRefs(text))) return undefined;
    }
    if (prunable) continue;
    const tracked = git(wt, 'ls-files', '-z', 'data');
    if (!tracked.ok) return undefined;
    add(tracked.out.split('\0').filter(Boolean));
    if (!addRuns(worktreeRefs(wt, names))) return undefined;
  }
  const branches = git(repo, 'for-each-ref', '--no-merged', 'origin/main', '--format=%(refname)', 'refs/heads/orch', 'refs/remotes/origin/orch');
  if (!branches.ok) return undefined;
  const orch = branches.out.split('\n').filter(Boolean), revs = ['origin/main', ...orch];
  if (!addRuns(mainRefs(repo, names)) || !addRuns(branchRefs(repo, orch, names))) return undefined;
  const blobs = new Set<string>();
  for (const b of revs) {
    const assets = git(repo, 'ls-tree', b, 'assets/'), data = git(repo, 'ls-tree', '-r', '-z', '--name-only', b, 'data');
    if (!assets.ok || !data.ok) return undefined;
    for (const l of assets.out.split('\n')) { const m = l.match(/^\d+ blob ([0-9a-f]+)\tassets\/(.+)$/); if (m && isLedger(m[2])) blobs.add(m[1]); }
    add(data.out.split('\0').filter(Boolean));
  }
  // A committed ledger that is not JSON cannot be fixed by waiting; its data/ paths still count, by text.
  if (!eachBlob(repo, blobs, text => add(ledgerRefs(text) ?? [...text.matchAll(/(?:^|["'\s/])(data\/[^"'\s]+)/g)].map(m => m[1])))) return undefined;
  return { refs: [...refs], targets, runRefs };
}

// The runs: each folder directly in data/citizen, walked without following any symlink (a symlink is a leaf marked
// link). A file that vanishes mid-walk is left out. undefined when data/ or data/citizen is itself a symlink.
export function dataUnits(repo: string): DataNode[] | undefined {
  const citizen = join(repo, 'data', 'citizen');
  try { if (lstatSync(join(repo, 'data')).isSymbolicLink() || lstatSync(citizen).isSymbolicLink()) return undefined; } catch { return []; }
  const node = (abs: string): DataNode | undefined => {
    let st;
    try { st = lstatSync(abs); } catch { return undefined; }
    const path = relative(repo, abs);
    // existsSync follows the link: a dangling one aliases nothing and goes with its run like a file.
    if (!st.isDirectory()) return { path, kb: st.blocks / 2, newestMs: st.mtimeMs, dir: false, link: st.isSymbolicLink() && existsSync(abs), children: [] };
    let names: string[] = [];
    try { names = readdirSync(abs); } catch {}
    const children = names.map(n => node(join(abs, n))).filter((c): c is DataNode => !!c);
    return {
      path, dir: true, link: false, children,
      kb: children.reduce((s, c) => s + c.kb, st.blocks / 2),
      newestMs: children.reduce((m, c) => Math.max(m, c.newestMs), st.mtimeMs),
    };
  };
  return dirs(citizen).map(node).filter((n): n is DataNode => !!n);
}

export type HygieneOpts = { apply: boolean; now: number; home: string; orch: string; worktrees: string; evrloot: string; duRoots: string[]; duDepth: number; dockerRaw: string };

export async function runHygiene(o: HygieneOpts): Promise<string[]> {
  const verb = o.apply ? 'freed' : 'would free';
  const procs = processes();
  const lines: string[] = [];
  const stamp = new Date(o.now).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');

  // Read before any worktree goes: their ledgers and symlinks protect runs tonight too.
  const repo = real(o.evrloot);
  const hasData = existsSync(join(repo, 'data'));
  const units = hasData ? dataUnits(repo) : undefined;
  const live = hasData ? liveState(repo, (units ?? []).map(u => basename(u.path))) : undefined;

  // A half-written or missing workers.json would make every worker's worktree look orphaned.
  let workers: Worker[] | undefined;
  try { const w = JSON.parse(readFileSync(join(o.orch, 'workers.json'), 'utf8')); if (Array.isArray(w)) workers = w; } catch {}
  if (!workers) lines.push(step('orphan worktrees', `ERROR: ${join(o.orch, 'workers.json')} unreadable; removed nothing`));
  else {
    const gone: { kb: number; what: string }[] = [], kept: string[] = [];
    for (const { facts: f, rescue: r } of worktreeFacts(o.worktrees, workers, procs, o.now)) {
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

  const open = hasData ? openFilesUnder(join(repo, 'data')) : undefined;
  if (!hasData) lines.push(step('evrloot data runs', `skipped, ${o.evrloot}/data not found`));
  else if (!procs.ok || !open) lines.push(step('evrloot data runs', 'skipped, busy check failed (lsof or ps)'));
  else if (!live) lines.push(step('evrloot data runs', 'ERROR: ledgers, tracked files, source refs or symlinks unreadable; deleted nothing'));
  else if (!units) lines.push(step('evrloot data runs', 'ERROR: data/ or data/citizen is a symlink; deleted nothing'));
  else {
    const linked = linkedRuns(units.map(u => u.path), [...new Set([o.evrloot, repo])], live.targets);
    const linkedOut = units.filter(u => linked.has(u.path) || hasLink(u)).map(u => u.path).sort();
    const { runs: named, all } = namedRuns(units, live.runRefs);
    const namedOut = units.filter(u => named.has(u.path) && !linkedOut.includes(u.path)).map(u => u.path).sort();
    const runs = units.filter(u => !linkedOut.includes(u.path) && !named.has(u.path));
    const busy = busyRuns(runs.map(u => u.path), repo, [...procs.cwds, ...open], procs.args);
    const stale = staleData(runs, o.now, protectedSet(live.refs), busy);
    const done: { kb: number; path: string }[] = [], failed: string[] = [];
    for (const n of stale) {
      const abs = join(repo, n.path);
      if (o.apply) {
        if (real(abs) !== abs) { failed.push(`${n.path} (not a real path)`); continue; }
        try { rmSync(abs, { recursive: true }); } catch (e: any) { failed.push(`${n.path} (${e.code ?? e.message})`); continue; }
      }
      done.push({ kb: n.kb, path: n.path });
    }
    const list = join(o.orch, 'notes', 'disk-hygiene', `${stamp}-${o.apply ? 'apply' : 'dry-run'}.txt`);
    mkdirSync(dirname(list), { recursive: true });
    writeFileSync(list, listed(done.map(d => ({ kb: d.kb, what: d.path }))).join('\n') + '\n');
    lines.push(step('evrloot data runs', `${verb} ${gb(done.reduce((s, d) => s + d.kb, 0))} GB (${done.length} folders untouched ${DATA_DAYS}+ days, in no ledger, not tracked; each named in ${list})`),
      ...listed(byUnit(done, units.map(u => u.path))),
      ...linkedOut.length ? [`  kept whole, symlinks in or into them: ${linkedOut.join(', ')}`] : [],
      ...all.length ? [`  WARNING: every run kept, a template right after citizen/ names any run: ${all[0].trim()}`]
        : namedOut.length ? [`  kept whole, named by tracked source: ${namedOut.join(', ')}`] : [],
      ...failed.length ? [`  ERROR: not deleted: ${failed.join(', ')}`] : []);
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { busyRuns, byUnit, consumers, GB, hasLink, inUse, linkedRuns, judgeWorktree, ledgerRefs, namedRuns, protectedSet, renderConsumers, isSource, sourceRunRefs, staleData, unsavedFiles, type DataNode, type WorktreeFacts } from '../src/hygiene.ts';
import { dataUnits, runHygiene } from '../src/hygiene-io.ts';

const NOW = Date.parse('2026-12-14T03:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 864e5);
const age = (p: string, d: number) => lutimesSync(p, daysAgo(d), daysAgo(d));
const put = (p: string, d: number, bytes = 8192) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, 'x'.repeat(bytes)); age(p, d); };
const ageTree = (root: string, d: number) => { for (const l of spawnSync('find', [root], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).reverse()) age(l, d); };
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('top consumers drill into a big folder that one child dominates, and keep spread-out ones whole', () => {
  const sizes = {
    '/Users/l': 200 * GB,
    '/Users/l/code': 120 * GB, '/Users/l/code/evrloot-next': 80 * GB, '/Users/l/code/evrloot-next/data': 60 * GB,
    '/Users/l/code/evrloot-next/data/citizen': 35 * GB, '/Users/l/code/evrloot-next/data/art-cache': 2 * GB,
    '/Users/l/code/evrloot-next/node_modules': 3 * GB, '/Users/l/code/tariffs': 5 * GB,
    '/Users/l/Library': 50 * GB, '/Users/l/Library/Caches': 9 * GB, '/Users/l/Library/Mail': 8 * GB,
    '/Applications': 61 * GB, '/Applications/Xcode.app': 30 * GB,
  };
  assert.deepEqual(consumers(sizes, ['/Users/l', '/Applications']).map(c => [c.path, c.kb / GB]), [
    ['/Users/l/Library', 50], ['/Users/l/code/evrloot-next/data/citizen', 35], ['/Applications/Xcode.app', 30],
    ['/Users/l/code/tariffs', 5], ['/Users/l/code/evrloot-next/node_modules', 3], ['/Users/l/code/evrloot-next/data/art-cache', 2],
  ]);
});

test('the report shows growth since last night, and says when a folder was too small to be kept', () => {
  const top = [{ path: '/Users/l/code/x', kb: 12 * GB }, { path: '/Users/l/new', kb: 3 * GB }, { path: '/Applications', kb: 61 * GB }];
  assert.deepEqual(renderConsumers(top, { at: '2026-12-13 03:00', kb: { '/Users/l/code/x': 10.5 * GB, '/Applications': 62 * GB } }, '/Users/l'), [
    'top 3 folders (growth since 2026-12-13 03:00):',
    '    12.0 GB  ~/code/x  +1.5 GB',
    '     3.0 GB  ~/new  new, under 1 GB on 2026-12-13 03:00',
    '    61.0 GB  /Applications  -1.0 GB',
  ]);
  assert.deepEqual(renderConsumers(top.slice(0, 1), undefined, '/Users/l'), ['top 1 folders:', '    12.0 GB  ~/code/x  first night']);
});

test('a path counts as in use by cwd or argument under it, never by a shared prefix', () => {
  const p = '/w/evrloot-next/orch-x';
  assert.deepEqual([
    inUse(p, ['/w/evrloot-next/orch-x/src'], []), inUse(p, ['/w/evrloot-next/orch-xy'], []),
    inUse(p, [], ['node run.ts --out=/w/evrloot-next/orch-x/data']), inUse(p, [], ['node run.ts /w/evrloot-next/orch-xy/data']),
  ], [true, false, true, false]);
});

const facts = (over: Partial<WorktreeFacts>): WorktreeFacts => ({
  path: '/w/r/a', label: 'r/a', kb: 0, gitWorktree: true, locked: false, runningWorker: false, busy: false,
  newestMs: NOW - 10 * 864e5, unsavedKb: 0, unsaved: 0, gitOk: true, orphanCommits: false, ...over,
});
test('orphan worktree verdicts', () => {
  const cases: [Partial<WorktreeFacts>, string][] = [
    [{}, 'remove'],
    [{ runningWorker: true }, 'running worker'],
    [{ gitWorktree: false }, 'not a git worktree'],
    [{ locked: true }, 'locked'],
    [{ newestMs: NOW - 3 * 864e5 }, 'touched 3 days ago'],
    [{ newestMs: NOW - 1.5 * 864e5 }, 'touched 1 day ago'],
    [{ busy: true }, 'in use by a process'],
    [{ busy: 'unknown' }, 'busy check failed'],
    [{ gitOk: false }, 'git status or diff failed; look by hand'],
    [{ orphanCommits: true }, 'detached HEAD with commits on no branch; look by hand'],
    [{ unsavedKb: 1.5 * GB }, '1.5 GB uncommitted or gitignored, over the 1 GB save cap; look by hand'],
  ];
  assert.deepEqual(cases.map(([f]) => { const v = judgeWorktree(facts(f), NOW); return v.remove ? 'remove' : v.why; }), cases.map(c => c[1]));
});

test('unsaved files: modified, added, untracked and the new name of a rename; deletions have nothing to copy', () => {
  assert.deepEqual(unsavedFiles(' M src/a.ts\0A  b.ts\0?? data/new.png\0R  c2.ts\0c.ts\0 D gone.ts\0D  gone2.ts\0'), ['src/a.ts', 'b.ts', 'data/new.png', 'c2.ts']);
});

test('ledger refs come whole out of relative and absolute paths, spaces included; a ledger that is not JSON gives none', () => {
  const refs = ledgerRefs(JSON.stringify({ a: 'data/citizen/run1/item/card.png', b: ['/Users/l/.herdr/worktrees/evrloot-next/orch-x/data/citizen/run2/judge/'], c: 'assets/x.png', d: { e: 'data/citizen/my run/x.png' }, f: 'metadata/x' }));
  assert.deepEqual(refs, ['data/citizen/run1/item/card.png', 'data/citizen/run2/judge', 'data/citizen/my run/x.png']);
  assert.equal(ledgerRefs('{"a":"data/citizen/run1/'), undefined);
  const isP = protectedSet(refs!);
  assert.deepEqual(['data/citizen/run1', 'data/citizen/run1/item', 'data/citizen/run1/other', 'data/citizen/run2/judge/r5', 'data/citizen/run20', 'data/citizen/my run', 'data/citizen/my'].map(isP),
    [true, true, false, true, false, true, false]);
});

// evrloot-next/data: run old has a live item and old rest, run dead nothing live, run fresh a file from yesterday,
// tracked has a git-tracked file, busy one a process will sit in; runs mainlive, branchlive, wtlive, prunelive and
// orphanlive are live only through origin/main, an unmerged orch/* branch, an open worktree's uncommitted ledger, a
// prunable worktree's ledger and an orphan worktree's ledger. Run contains holds a symlink; a symlink in
// data/concepts points into run pointed, one in a worktree's data/ (night) into run linked. data/yield-eval-x is no run.
function dataFixture() {
  const repo = mkdtempSync(join(tmpdir(), 'hygiene-data-'));
  const c = (p: string) => join(repo, 'data', 'citizen', p);
  put(c('old/live-item/card.png'), 30); put(c('old/rounds/r1/page.png'), 30); put(c('old/rounds/r2/page.png'), 30); put(c('old/notes.md'), 30);
  put(c('dead/a/x.png'), 20); put(c('dead/b.png'), 20);
  put(c('fresh/a/x.png'), 30); put(c('fresh/b/y.png'), 1);
  put(c('tracked/keep.json'), 30); put(c('tracked/scratch/z.png'), 30);
  put(c('busy/x.png'), 30);
  for (const r of ['mainlive', 'branchlive', 'wtlive', 'prunelive', 'orphanlive', 'contains', 'pointed', 'linked']) put(c(`${r}/x.png`), 30);
  symlinkSync('x.png', c('contains/l.png'));
  mkdirSync(join(repo, 'data', 'concepts'));
  symlinkSync('../citizen/pointed/x.png', join(repo, 'data', 'concepts', 'ptr'));
  put(c('dangling/x.png'), 30); symlinkSync('/nonexistent/scratchpad/atlas-512', c('dangling/atlas'));
  put(c('ghost/x.png'), 30); symlinkSync('../citizen/ghost/gone.png', join(repo, 'data', 'concepts', 'stale-ptr'));
  put(c('loose.patch'), 30);
  put(join(repo, 'data', 'yield-eval-x', 'art-cache', 'e1', 'f.png'), 30);
  const settle = () => { ageTree(join(repo, 'data'), 30); age(c('fresh/b/y.png'), 1); };
  settle();
  return { repo, c, settle };
}

test('stale data: the largest old folders with nothing live, tracked, busy or recent inside; only data/citizen runs', () => {
  const { repo, c } = dataFixture();
  try {
    const live = ['old/live-item/card.png', 'tracked/keep.json', 'mainlive', 'branchlive', 'wtlive', 'prunelive', 'orphanlive', 'contains', 'pointed', 'linked'];
    const busy = (p: string) => p === 'data/citizen/busy';
    assert.deepEqual(staleData(dataUnits(repo)!, NOW, protectedSet(live.map(l => `data/citizen/${l}`)), busy).map(n => n.path).sort(), [
      'data/citizen/dangling', 'data/citizen/dead', 'data/citizen/fresh/a', 'data/citizen/ghost', 'data/citizen/old/rounds', 'data/citizen/tracked/scratch',
    ]);
    assert.ok(existsSync(c('old/notes.md')), 'selection deletes nothing');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('a run that holds a symlink, or that a symlink points into or above, is left whole', () => {
  const { repo } = dataFixture();
  try {
    assert.deepEqual(dataUnits(repo)!.filter(hasLink).map(u => u.path), ['data/citizen/contains']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
  const units = ['data/citizen/a', 'data/citizen/b', 'data/citizen/c', 'data/citizen/ab'];
  assert.deepEqual([...linkedRuns(units, ['/x/r', '/real/r'], ['/real/r/data/citizen/a/frames/1.png', '/x/r/data/citizen/b'])].sort(), ['data/citizen/a', 'data/citizen/b']);
  assert.deepEqual(linkedRuns(units, ['/x/r'], ['/x/r/data']).size, 4, 'a link to data/ covers every run');
  assert.deepEqual(linkedRuns(units, ['/x/r'], ['/x/r/data/concepts', '/x/r/data/citizen/abc']).size, 0);
});

test('source names a run by its name as a path token or join segment, by a prefix a template continues, or by what follows a template after citizen/', () => {
  const node = (path: string, ...children: DataNode[]): DataNode => ({ path, kb: 1, newestMs: 0, dir: true, link: false, children });
  const bf = 'data/citizen/behemoth-f';
  const units = [
    node(bf, node(`${bf}/held`, node(`${bf}/held/mended`)), node(`${bf}/frames`, { ...node(`${bf}/frames/frame-1.png`), dir: false })),
    ...['yield-ship', 'yield-eval-cut', 'yield-a', 'walkers-sm', 'sandshaper-m', 'guard-pass', 'my run', 'foo', 'dead', 'held', 'v1', 'ab-x'].map(r => node(`data/citizen/${r}`)),
  ];
  const names = units.map(u => u.path.slice('data/citizen/'.length));
  const named = (src: string) => {
    const { runs, all } = namedRuns(units, sourceRunRefs(src, names));
    return all.length ? 'every run' : [...runs].map(p => p.slice('data/citizen/'.length)).sort().join(' ');
  };
  const cases: [string, string][] = [
    ["const PAGE = join(homedir(), 'code/evrloot-next/data/citizen/yield-ship/behemoth-m-x-p3s/page-down.png');", 'yield-ship'],
    ["'ipfs://../../citizen/walkers-sm/ff-mss-foot-epic-derived-comp.png': {", 'walkers-sm'],
    ["join(env.EVR_ANIM_DATA ?? join(homedir(), 'code/evrloot-next/data'), 'citizen', 'guard-pass')", 'guard-pass'],
    ["const HELD = join(dataOf('citizen'), 'behemoth-f', 'held');", 'behemoth-f held'],
    ['readFileSync("data/citizen/my run/page.png")', 'my run'],
    ['see data/citizen/foo.', 'foo'],
    ["const P = 'citizen/Yield-Ship/page.png';", 'yield-ship'],
    ['const dir = `data/citizen/yield-${round}/card.png`;', 'yield-a yield-eval-cut yield-ship'],
    ["const dir = 'data/citizen/yield-' + id;", 'yield-a yield-eval-cut yield-ship'],
    ['only `card.png` in `data/citizen/sandshaper-{f,m}/items/`', 'sandshaper-m'],
    ['copy data/citizen/${body}/held/mended/ from the data folder', 'behemoth-f held'],
    ['const m = `data/citizen/${body}/x/mended`;', ''],
    ['const f = `data/citizen/${body}/frames/frame-${n}.png`;', 'behemoth-f'],
    ['const items = `data/citizen/${body}-f/items`;', 'behemoth-f'],
    ['const x = `data/citizen/${a}-eval${b}`;', 'yield-eval-cut'],
    ["const run = 'data/citizen/' + name;", 'every run'],
    ["const k = 's' + n, w = `/fo${x}`, y = `yie${z}`;", 'yield-a yield-eval-cut yield-ship'],
    ['const p = `data/citizen/v${n}/x.png`;', 'v1'],
    ["const p = 'citizen/ab-' + id;", 'ab-x'],
    ["const dir = 'data/citizen/yield-'\n  + id;", 'yield-a yield-eval-cut yield-ship'],
    ["const dir = 'data/citizen/' +\n  body + '/held';", 'behemoth-f held'],
    ["mkdirSync(join(data, 'citizen/' + body + '/held'), { recursive: true });", 'behemoth-f held'],
    ["const f = 'data/citizen/' + body + '-f/items';", 'behemoth-f'],
    ['ls data/citizen/$RUN', 'every run'],
    ['State lives in data/citizen/<body>/items/<item>/state.json; mycitizen/dead-x, the dead run, a deadline, public/anim-citizen/foo-bar.', ''],
  ];
  for (const [src, want] of cases) assert.equal(named(src), want, src);
  assert.deepEqual(namedRuns(units, sourceRunRefs('ls data/citizen/$RUN', names)).all, ['ls data/citizen/$RUN'], 'the report names the line');
  assert.equal(named(''), '');
});

test('source is these extensions in any case; ledgers directly in assets/ are not', () => {
  assert.deepEqual(['a/b.ts', 'x.JSON', 'docs/a.md', 'run.sh', 'assets/ledger-x.json', 'assets/Ledger-y.JSON', 'assets/ledger-tools/fixtures.json', 'img.png', 'notes.txt'].filter(isSource),
    ['a/b.ts', 'x.JSON', 'docs/a.md', 'run.sh', 'assets/ledger-tools/fixtures.json']);
});

// A whole night. Repo r has worktrees: orphan (an unstaged edit, a staged edit undone on disk, untracked files, an
// untracked symlink, its own diff.patch, a gitignored note and node_modules), a running worker's, one touched
// yesterday, one a process sits in, one whose index is corrupt, one on a detached HEAD with a commit no branch has.
// The data fixture is evrloot-next, with its live refs spread over checkout, origin/main, orch/feat and a worktree.
function night() {
  const base = mkdtempSync(join(tmpdir(), 'hygiene-night-'));
  const main = join(base, 'code', 'r'), wts = join(base, 'worktrees'), orch = join(base, 'orch');
  const wt = (n: string) => join(wts, 'r', n);
  mkdirSync(main, { recursive: true }); mkdirSync(join(wts, 'r'), { recursive: true }); mkdirSync(orch);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'a.txt'), 'a\n'); writeFileSync(join(main, 'b.txt'), 'b\n'); writeFileSync(join(main, '.gitignore'), '*.local\nnode_modules/\n');
  git(main, 'add', '.'); git(main, 'commit', '-qm', 'init');
  for (const n of ['orphan', 'worker', 'recent', 'sat', 'corrupt']) git(main, 'worktree', 'add', '-q', '-b', n, wt(n));
  git(main, 'worktree', 'add', '-q', '--detach', wt('detached'));
  git(wt('detached'), 'commit', '-q', '--allow-empty', '-m', 'only here');
  writeFileSync(join(wt('orphan'), 'a.txt'), 'changed\n');
  writeFileSync(join(wt('orphan'), 'b.txt'), 'staged\n'); git(wt('orphan'), 'add', 'b.txt'); writeFileSync(join(wt('orphan'), 'b.txt'), 'b\n');
  put(join(wt('orphan'), 'notes', 'idea.md'), 10, 100);
  symlinkSync('a.txt', join(wt('orphan'), 'link'));
  writeFileSync(join(wt('orphan'), 'diff.patch'), 'mine\n');
  writeFileSync(join(wt('orphan'), 'cfg.local'), 'secret-ish\n');
  put(join(wt('orphan'), 'node_modules', 'dep', 'index.js'), 10, 100);
  writeFileSync(join(main, '.git', 'worktrees', 'corrupt', 'index'), 'garbage');
  for (const n of ['orphan', 'worker', 'sat', 'corrupt', 'detached', 'recent']) ageTree(wt(n), 10);
  put(join(wt('recent'), 'new.txt'), 1, 10); age(wt('recent'), 1);
  writeFileSync(join(orch, 'workers.json'), JSON.stringify([{ name: 'w', worktree: wt('worker'), status: 'running' }, { name: 'o', worktree: wt('orphan'), status: 'closed' }]));

  const { repo, settle } = dataFixture();
  const ledger = (name: string, ...refs: string[]) => writeFileSync(join(repo, 'assets', name), JSON.stringify({ items: refs.map(src => ({ src })) }));
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-f', 'data/citizen/tracked/keep.json');
  mkdirSync(join(repo, 'assets'));
  ledger('ledger-x.json', `${repo}/data/citizen/old/live-item/card.png`);
  writeFileSync(join(repo, 'notes.md'), 'nothing yet\n'); writeFileSync(join(repo, 'dead.txt'), 'data/citizen/dead/a/x.png\n');
  writeFileSync(join(repo, '.gitattributes'), '*.json -diff\n');
  git(repo, 'add', 'assets', 'notes.md', 'dead.txt', '.gitattributes'); git(repo, 'commit', '-qm', 'ledger');
  git(repo, 'checkout', '-q', '-b', 'orch/feat'); ledger('ledger-feat.json', 'data/citizen/branchlive/x.png');
  writeFileSync(join(repo, 'pick.ts'), 'const dir = join(DATA, `../citizen/yield-${id}/page.png`);\n');
  writeFileSync(join(repo, 'extra.JSON'), JSON.stringify({ p: 'data/citizen/upperrun/x.png' }));
  git(repo, 'add', 'assets', 'pick.ts', 'extra.JSON'); git(repo, 'commit', '-qm', 'feat');
  git(repo, 'checkout', '-q', 'main');
  ledger('ledger-main.json', 'data/citizen/mainlive/x.png'); mkdirSync(join(repo, 'test'));
  writeFileSync(join(repo, 'test', 'recut.test.ts'), "const PAGE = join(homedir(), 'code/evrloot-next/data/citizen/yship/item/page-down.png');\n"
    + "const HELD = join(dataOf('citizen'), 'joinrun', 'held');\nconst CASE = 'citizen/CaseRun/x.png';\n"
    + "const ML = 'data/citizen/' +\n  body + '/mlheld';\n");
  writeFileSync(join(repo, 'layers.json'), JSON.stringify({ walkers: 'ipfs://../../citizen/walkers/foot.png' }));
  writeFileSync(join(repo, 'manifest.json'), JSON.stringify({ pages: ['data/citizen/jsonrun/p.png'] }));
  mkdirSync(join(repo, 'assets', 'ledger-tools'));
  writeFileSync(join(repo, 'assets', 'ledger-tools', 'fixtures.json'), JSON.stringify({ src: 'data/citizen/nestrun/x.png' }));
  git(repo, 'add', 'assets', 'test', 'layers.json', 'manifest.json'); git(repo, 'commit', '-qm', 'main moves on');
  git(repo, 'config', 'color.ui', 'always'); git(repo, 'config', 'color.grep', 'always');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); git(repo, 'reset', '-q', '--hard', 'HEAD~1');
  const evwt = join(base, 'evwt');
  git(repo, 'worktree', 'add', '-q', '-b', 'wtb', evwt);
  writeFileSync(join(evwt, 'assets', 'ledger-wt.json'), JSON.stringify({ src: 'data/citizen/wtlive/x.png' }));
  writeFileSync(join(evwt, 'notes.md'), 'see data/citizen/wtsrc/x.png\n');
  writeFileSync(join(evwt, 'scratch.test.ts'), "const U = join(DATA, 'citizen', 'untrackedrun');\n");
  for (const r of NAMED) put(join(repo, 'data', 'citizen', r, 'x.png'), 30);
  symlinkSync(`${repo}/data/citizen/linked`, join(evwt, 'data', 'linkout'));
  const orphanEv = join(wts, 'ev', 'orphanled');
  mkdirSync(join(wts, 'ev'));
  git(repo, 'worktree', 'add', '-q', '-b', 'orphanled', orphanEv);
  writeFileSync(join(orphanEv, 'assets', 'ledger-o.json'), JSON.stringify({ src: 'data/citizen/orphanlive/x.png' }));
  ageTree(orphanEv, 10);
  const pruned = join(base, 'pruned');
  git(repo, 'worktree', 'add', '-q', '-b', 'prb', pruned);
  writeFileSync(join(pruned, 'assets', 'ledger-p.json'), JSON.stringify({ src: 'data/citizen/prunelive/x.png' }));
  rmSync(join(pruned, '.git'));
  settle();
  const opts = (apply: boolean) => ({ apply, now: NOW, home: base, orch, worktrees: wts, evrloot: repo, duRoots: [join(base, 'code')], duDepth: 3, dockerRaw: join(base, 'Docker.raw') });
  const done = () => { rmSync(base, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); };
  return { base, main, wt, orch, repo, evwt, opts, done };
}

test('the summary gets one line per run, a lone folder by its own path', () => {
  assert.deepEqual(byUnit([{ path: 'data/citizen/rig/a', kb: GB }, { path: 'data/citizen/rig/b/c', kb: 2 * GB }, { path: 'data/citizen/dead', kb: 0.5 * GB }, { path: 'data/citizen/old/x', kb: 0.1 * GB }],
    ['data/citizen/rig', 'data/citizen/dead', 'data/citizen/old']), [
    { kb: 3 * GB, what: 'data/citizen/rig (2 folders)' }, { kb: 0.5 * GB, what: 'data/citizen/dead' }, { kb: 0.1 * GB, what: 'data/citizen/old/x' },
  ]);
});

// Runs only source names: on origin/main as a path, a join segment, another case, in a -diff JSON, in a JSON under
// assets/ledger-tools/ and by a + across two lines (mlrun holds mlheld); on orch/feat by a template and in a .JSON; in a
// worktree's uncommitted edit and its untracked file.
const NAMED = ['yship/item', 'yship/other', 'yield-a', 'yield-b', 'walkers', 'wtsrc', 'joinrun', 'caserun', 'jsonrun', 'nestrun', 'untrackedrun', 'upperrun', 'mlrun/mlheld'];
const STALE = ['data/citizen/busy', 'data/citizen/dangling', 'data/citizen/dead', 'data/citizen/fresh/a', 'data/citizen/ghost', 'data/citizen/old/rounds', 'data/citizen/tracked/scratch'];

test('a dry night names every delete with its size and touches nothing; an apply night deletes exactly those and saves first', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  const sitter = spawn('sleep', ['60'], { cwd: n.wt('sat') });
  try {
    const dry = (await runHygiene(n.opts(false))).join('\n');
    assert.match(dry, /^orphan worktrees +would free \d+\.\d GB \(2 untouched 7\+ days, no running worker's, not in use\)$/m);
    assert.match(dry, /^ +\d+\.\d GB  r\/orphan \(6 unsaved paths, 0\.0 GB, to saved\/r__orphan-20261214-0300\)$/m);
    assert.match(dry, /^ +\d+\.\d GB  ev\/orphanled \(1 unsaved path, 0\.0 GB, to saved\/ev__orphanled-20261214-0300\)$/m);
    for (const k of ['r/worker (running worker)', 'r/recent (touched 1 day ago)', 'r/sat (in use by a process)',
      'r/corrupt (git status or diff failed; look by hand)', 'r/detached (detached HEAD with commits on no branch; look by hand)'])
      assert.ok(dry.includes(k), k);
    const list = dry.match(/each named in (\S+\/notes\/disk-hygiene\/20261214-0300-dry-run\.txt)\)$/m)?.[1];
    assert.match(dry, /^  kept whole, symlinks in or into them: data\/citizen\/contains, data\/citizen\/linked, data\/citizen\/pointed$/m);
    assert.equal(dry.match(/^  kept whole, named by tracked source: .*$/m)?.[0], `  kept whole, named by tracked source: ${[...new Set(NAMED.map(r => `data/citizen/${r.split('/')[0]}`))].sort().join(', ')}`);
    assert.match(dry, /^evrloot data runs +would free \d+\.\d GB \(7 folders untouched 14\+ days, in no ledger, not tracked; each named in /m);
    for (const p of STALE) {
      assert.match(dry, new RegExp(`^ +\\d+\\.\\d GB  ${p}$`, 'm'), p);
      assert.match(readFileSync(list!, 'utf8'), new RegExp(`^ +\\d+\\.\\d GB  ${p}$`, 'm'), `${p} in the list file`);
    }
    assert.equal(readFileSync(list!, 'utf8').trim().split('\n').length, STALE.length);
    assert.match(dry, /^vm +Docker\.raw not found, swap [\d.]+ GB used$/m);
    assert.match(dry, /^top 1 folders:\n +\d+\.\d GB  ~\/code  first night$/m);
    assert.ok(existsSync(n.wt('orphan')) && existsSync(join(n.repo, 'data', 'citizen', 'dead')), 'dry run deleted nothing');
    assert.ok(!existsSync(join(n.orch, 'disk-hygiene.json')), 'dry run writes no state');

    await runHygiene(n.opts(true));
    assert.deepEqual(['orphan', 'worker', 'recent', 'sat', 'corrupt', 'detached'].map(w => existsSync(n.wt(w))), [false, true, true, true, true, true]);
    assert.ok(!existsSync(join(n.base, 'worktrees', 'ev', 'orphanled')), 'the orphan evrloot worktree went');
    assert.ok(existsSync(join(n.orch, 'saved', 'ev__orphanled-20261214-0300', 'files', 'assets', 'ledger-o.json')), 'its ledger was saved');
    assert.doesNotMatch(git(n.main, 'worktree', 'list'), /orphan/);
    assert.match(git(n.main, 'branch', '--list', 'orphan'), /orphan/, 'the branch stays');
    const saved = join(n.orch, 'saved', 'r__orphan-20261214-0300');
    const f = (p: string) => join(saved, 'files', p);
    assert.deepEqual(readdirSync(join(saved, 'files')).sort(), ['a.txt', 'b.txt', 'cfg.local', 'diff.patch', 'link', 'notes']);
    assert.deepEqual([readFileSync(f('a.txt'), 'utf8'), readFileSync(f('notes/idea.md'), 'utf8').length, readFileSync(f('cfg.local'), 'utf8'), readFileSync(f('diff.patch'), 'utf8')],
      ['changed\n', 100, 'secret-ish\n', 'mine\n']);
    assert.deepEqual([lstatSync(f('link')).isSymbolicLink(), readlinkSync(f('link'))], [true, 'a.txt'], 'the symlink is saved as a symlink');
    assert.match(readFileSync(join(saved, 'meta', 'diff.patch'), 'utf8'), /^\+changed$/m);
    assert.match(readFileSync(join(saved, 'meta', 'staged.patch'), 'utf8'), /^\+staged$/m, 'the staged edit undone on disk is saved');
    assert.match(readFileSync(join(saved, 'meta', 'HEAD.txt'), 'utf8'), /^orphan [0-9a-f]{40}\n$/);
    const c = (p: string) => existsSync(join(n.repo, 'data', 'citizen', p));
    const kept = ['old/live-item/card.png', 'old/notes.md', 'fresh/b/y.png', 'tracked/keep.json', 'loose.patch', 'mainlive/x.png', 'branchlive/x.png', 'wtlive/x.png', 'prunelive/x.png', 'orphanlive/x.png', 'contains/x.png', 'pointed/x.png', 'linked/x.png',
      ...NAMED.map(r => `${r}/x.png`)];
    assert.deepEqual([...STALE.map(p => existsSync(join(n.repo, p))), ...kept.map(c)], [...STALE.map(() => false), ...kept.map(() => true)]);
    assert.ok(existsSync(join(n.repo, 'data', 'yield-eval-x', 'art-cache', 'e1', 'f.png')), 'nothing outside data/citizen goes');
    assert.equal(JSON.parse(readFileSync(join(n.orch, 'disk-hygiene.json'), 'utf8')).at, new Date(NOW).toLocaleString('sv').slice(0, 16));
  } finally { sitter.kill(); n.done(); }
});

test('a workers.json that does not parse removes no worktree', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  try {
    writeFileSync(join(n.orch, 'workers.json'), '[{"name": "w", "worktree": ');
    const out = (await runHygiene(n.opts(true))).join('\n');
    assert.match(out, /^orphan worktrees +ERROR: \S+\/workers\.json unreadable; removed nothing$/m);
    assert.ok(existsSync(n.wt('orphan')));
  } finally { n.done(); }
});

test('a process blocks only the run its cwd, an open file or an argument lies in', () => {
  const units = ['data/citizen/a', 'data/citizen/b', 'data/citizen/c', 'data/citizen/d', 'data/citizen/ab'];
  const busy = busyRuns(units, '/r', ['/r', '/r/data/concepts/mock', '/r/data/citizen/a/frames', '/r/data/citizen/b/x/f.png'], ['node pilot.ts --in /r/data/citizen/c/round2', 'bash']);
  assert.deepEqual(['data/citizen/a', 'data/citizen/a/old', 'data/citizen/b/y', 'data/citizen/c', 'data/citizen/d', 'data/citizen/d/z', 'data/citizen/ab'].map(busy),
    [true, true, true, true, false, false, false]);
});

test('a pane shell at the repo root and a server elsewhere in data/ block nothing; a cwd or an open file in a run keeps that run', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  mkdirSync(join(n.repo, 'data', 'concepts', 'mock'), { recursive: true });
  const fd = openSync(join(n.repo, 'data', 'citizen', 'dead', 'b.png'), 'r');
  const sitters = [
    spawn('sleep', ['60'], { cwd: n.repo }),
    spawn('sleep', ['60'], { cwd: join(n.repo, 'data', 'concepts', 'mock') }),
    spawn('sleep', ['60'], { cwd: join(n.repo, 'data', 'citizen', 'busy') }),
    spawn('sleep', ['60'], { cwd: n.base, stdio: [fd, 'ignore', 'ignore'] }),
  ];
  try {
    const out = (await runHygiene(n.opts(true))).join('\n');
    assert.match(out, /^evrloot data runs +freed \d+\.\d GB \(5 folders untouched 14\+ days/m);
    assert.deepEqual(STALE.map(p => existsSync(join(n.repo, p))), STALE.map(p => p === 'data/citizen/busy' || p === 'data/citizen/dead'));
  } finally { for (const s of sitters) s.kill(); closeSync(fd); n.done(); }
});

test('without readable ledgers nothing in data/ goes; a half-written one counts as unreadable', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  try {
    writeFileSync(join(n.repo, 'assets', 'ledger-x.json'), '{"items": [{"src": "data/cit');
    const half = (await runHygiene(n.opts(true))).join('\n');    assert.match(half, /^evrloot data runs +ERROR: ledgers, tracked files, source refs or symlinks unreadable; deleted nothing$/m);
    rmSync(join(n.repo, 'assets'), { recursive: true });
    const none = (await runHygiene(n.opts(true))).join('\n');
    assert.match(none, /^evrloot data runs +ERROR: ledgers, tracked files, source refs or symlinks unreadable; deleted nothing$/m);
    assert.ok(STALE.every(p => existsSync(join(n.repo, p))));
  } finally { n.done(); }
});

test('a worktree source over the cap, a link to /dev/zero and a FIFO are named and skipped, and the night goes on', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  try {
    writeFileSync(join(n.evwt, 'big.json'), Buffer.alloc(17 * 1048576, 32));
    symlinkSync('/dev/zero', join(n.evwt, 'zero.ts'));
    assert.equal(spawnSync('mkfifo', [join(n.evwt, 'pipe.ts')]).status, 0);
    const out = (await runHygiene(n.opts(false))).join('\n');
    assert.match(out, /^evrloot data runs +would free /m);
    const line = out.match(/^  not read for run names \(over 16 MB or not a regular file\): (.*)$/m)?.[1] ?? '';
    assert.deepEqual(line.split(', ').map(s => s.slice(s.lastIndexOf('/') + 1)).sort(), ['big.json (17 MB)', 'zero.ts (not a regular file)'],
      'git lists no FIFO, so pipe.ts is never opened');
  } finally { n.done(); }
});

test('a source scan that fails deletes nothing in data/',{ skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  try {
    const blob = git(n.repo, 'rev-parse', 'origin/main:test/recut.test.ts').trim();
    rmSync(join(n.repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const out = (await runHygiene(n.opts(true))).join('\n');
    assert.match(out, /^evrloot data runs +ERROR: ledgers, tracked files, source refs or symlinks unreadable; deleted nothing$/m);
    assert.ok(STALE.every(p => existsSync(join(n.repo, p))));
  } finally { n.done(); }
});

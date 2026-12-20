import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumers, GB, inUse, judgeWorktree, renderConsumers, runRows, staleRuns, unsavedFiles, type WorktreeFacts } from '../src/hygiene.ts';
import { runHygiene } from '../src/hygiene-io.ts';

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
// Every path under dir with its size and mtime, symlinks as links: what "nothing in data/ changed" compares.
const snapshot = (dir: string) => spawnSync('find', [dir, '-exec', 'stat', '-f', '%N %z %m %HT', '{}', '+'], { encoding: 'utf8' }).stdout.split('\n').sort();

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

test('data runs untouched 14+ days are the candidates, largest first, each with its age', () => {
  const run = (path: string, kb: number, days: number) => ({ path, kb, newestMs: NOW - days * 864e5 });
  const stale = staleRuns([run('data/citizen/a', GB, 20), run('data/citizen/b', 3 * GB, 14), run('data/citizen/c', 9 * GB, 13.9), run('data/citizen/d', GB, 400)], NOW);
  assert.deepEqual(runRows(stale, NOW), [
    { kb: 3 * GB, what: 'data/citizen/b  untouched 14 days' },
    { kb: GB, what: 'data/citizen/a  untouched 20 days' },
    { kb: GB, what: 'data/citizen/d  untouched 400 days' },
  ]);
});

// A whole night. Repo r has worktrees: orphan (an unstaged edit, a staged edit undone on disk, untracked files, an
// untracked symlink, its own diff.patch, a gitignored note and node_modules), a running worker's, one touched
// yesterday, one a process sits in, one whose index is corrupt, one on a detached HEAD with a commit no branch has.
// evrloot-next has an orphan worktree too, and data/citizen runs: old and dead stale, fresh with a file from
// yesterday, linked holding a symlink; data/yield-eval-x is no run.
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

  const repo = mkdtempSync(join(tmpdir(), 'hygiene-data-'));
  const c = (p: string) => join(repo, 'data', 'citizen', p);
  writeFileSync(join(repo, 'README.md'), 'evrloot\n'); writeFileSync(join(repo, '.gitignore'), 'docs/alpha/img/_run/\n');
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const orphanEv = join(wts, 'ev', 'orphanled');
  mkdirSync(join(wts, 'ev'));
  git(repo, 'worktree', 'add', '-q', '-b', 'orphanled', orphanEv);
  writeFileSync(join(orphanEv, 'scratch.md'), 'notes\n');
  put(join(orphanEv, 'docs', 'alpha', 'img', '_run', 'items3d', 'fit.blend'), 10, 100);
  put(join(orphanEv, 'docs', 'alpha', 'img', '_run', 'citizen', 'shot.png'), 10, 100);
  symlinkSync('/nonexistent/latest', join(orphanEv, 'docs', 'alpha', 'img', '_run', 'latest'));
  writeFileSync(join(orch, 'projects.md'), `| Repo | Path | Scratch |\n|---|---|---|\n| ev | ${repo} | \`docs/alpha/img/_run\`, \`!docs/alpha/img/_run/items3d\`, \`!docs/alpha/img/_run/latest\` |\n`);
  ageTree(orphanEv, 10);
  const escaped = join(wts, 'ev', 'escaped'), outside = join(base, 'outside');
  git(repo, 'worktree', 'add', '-q', '-b', 'escaped', escaped);
  put(join(outside, 'items3d', 'private.blend'), 10, 100);
  mkdirSync(join(escaped, 'docs', 'alpha', 'img'), { recursive: true });
  symlinkSync(outside, join(escaped, 'docs', 'alpha', 'img', '_run'));
  ageTree(escaped, 10);
  put(c('old/rounds/r1/page.png'), 30, 40000); put(c('old/notes.md'), 30);
  put(c('dead/a/x.png'), 20); put(c('dead/b.png'), 20);
  put(c('fresh/a/x.png'), 30); put(c('linked/x.png'), 30); symlinkSync('x.png', c('linked/l.png'));
  put(join(repo, 'data', 'yield-eval-x', 'art-cache', 'e1', 'f.png'), 30);
  ageTree(join(repo, 'data'), 30); age(c('dead/a/x.png'), 20); age(c('dead/b.png'), 20); age(c('dead/a'), 20); age(c('dead'), 20);
  put(c('fresh/b/y.png'), 1); age(c('fresh/b'), 1); age(c('fresh'), 1);
  const opts = (apply: boolean) => ({ apply, now: NOW, home: base, orch, worktrees: wts, evrloot: repo, duRoots: [join(base, 'code')], duDepth: 3, dockerRaw: join(base, 'Docker.raw') });
  const done = () => { rmSync(base, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); };
  return { base, main, wt, orch, repo, opts, done };
}

test('a night removes orphan worktrees; the data step lists stale runs with size and age and deletes nothing, dry or apply', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  const sitter = spawn('sleep', ['60'], { cwd: n.wt('sat') });
  try {
    const data = snapshot(join(n.repo, 'data'));
    const dry = (await runHygiene(n.opts(false))).join('\n');
    assert.match(dry, /^orphan worktrees +would free \d+\.\d GB \(2 untouched 7\+ days, no running worker's, not in use\)$/m);
    assert.match(dry, /^ +\d+\.\d GB  r\/orphan \(6 unsaved paths, 0\.0 GB, to saved\/r__orphan-20261214-0300\)$/m);
    assert.match(dry, /^ +\d+\.\d GB  ev\/orphanled \(3 unsaved paths, 0\.0 GB, to saved\/ev__orphanled-20261214-0300\)$/m);
    for (const k of ['r/worker (running worker)', 'r/recent (touched 1 day ago)', 'r/sat (in use by a process)',
      'r/corrupt (git status or diff failed; look by hand)', 'r/detached (detached HEAD with commits on no branch; look by hand)',
      'ev/escaped (git status or diff failed; look by hand)'])
      assert.ok(dry.includes(k), k);
    const runs = ['     0.0 GB  data/citizen/old  untouched 30 days', '     0.0 GB  data/citizen/dead  untouched 20 days', '     0.0 GB  data/citizen/linked  untouched 30 days'];
    const step = dry.match(/^evrloot data runs +report only, deleted nothing: 3 runs untouched 14\+ days, 0\.0 GB \(all in (\S+\/notes\/disk-hygiene\/20261214-0300-dry-run\.txt)\)\n((?:  .*\n)*)/m);
    assert.ok(step, dry);
    assert.deepEqual(step[2].trimEnd().split('\n'), runs);
    assert.deepEqual(readFileSync(step[1], 'utf8').trimEnd().split('\n'), runs);
    assert.match(dry, /^vm +Docker\.raw not found, swap [\d.]+ GB used$/m);
    assert.match(dry, /^top 1 folders:\n +\d+\.\d GB  ~\/code  first night$/m);
    assert.ok(readdirSync(n.wt('orphan')).length, 'dry run removed no worktree');
    assert.deepEqual(snapshot(join(n.repo, 'data')), data, 'dry run changed nothing in data/');

    const apply = (await runHygiene(n.opts(true))).join('\n');
    assert.match(apply, /^evrloot data runs +report only, deleted nothing: 3 runs untouched 14\+ days, 0\.0 GB \(all in \S+20261214-0300-apply\.txt\)$/m);
    assert.deepEqual(snapshot(join(n.repo, 'data')), data, 'apply changed nothing in data/');
    assert.deepEqual(['orphan', 'worker', 'recent', 'sat', 'corrupt', 'detached'].map(w => { try { lstatSync(n.wt(w)); return true; } catch { return false; } }), [false, true, true, true, true, true]);
    const ev = join(n.orch, 'saved', 'ev__orphanled-20261214-0300', 'files');
    assert.ok(readdirSync(ev).includes('scratch.md'), 'the orphan evrloot worktree went, saved first');
    assert.deepEqual(readdirSync(join(ev, 'docs', 'alpha', 'img', '_run')).sort(), ['items3d', 'latest'], 'the scratch exceptions are saved, the rest of _run goes');
    assert.equal(readlinkSync(join(ev, 'docs', 'alpha', 'img', '_run', 'latest')), '/nonexistent/latest', 'a dangling link exception is saved as a link');
    assert.equal(readFileSync(join(ev, 'docs', 'alpha', 'img', '_run', 'items3d', 'fit.blend'), 'utf8').length, 100);
    assert.doesNotMatch(git(n.main, 'worktree', 'list'), /orphan/);
    assert.match(git(n.main, 'branch', '--list', 'orphan'), /orphan/, 'the branch stays');
    assert.ok(lstatSync(join(n.wt('x'), '..', '..', 'ev', 'escaped')).isDirectory(), 'an exception through a link out of the worktree keeps it');
    assert.ok(!readdirSync(join(n.orch, 'saved')).some(s => s.includes('escaped')), 'nothing outside the worktree is saved');
    const saved = join(n.orch, 'saved', 'r__orphan-20261214-0300');
    const f = (p: string) => join(saved, 'files', p);
    assert.deepEqual(readdirSync(join(saved, 'files')).sort(), ['a.txt', 'b.txt', 'cfg.local', 'diff.patch', 'link', 'notes']);
    assert.deepEqual([readFileSync(f('a.txt'), 'utf8'), readFileSync(f('notes/idea.md'), 'utf8').length, readFileSync(f('cfg.local'), 'utf8'), readFileSync(f('diff.patch'), 'utf8')],
      ['changed\n', 100, 'secret-ish\n', 'mine\n']);
    assert.deepEqual([lstatSync(f('link')).isSymbolicLink(), readlinkSync(f('link'))], [true, 'a.txt'], 'the symlink is saved as a symlink');
    assert.match(readFileSync(join(saved, 'meta', 'diff.patch'), 'utf8'), /^\+changed$/m);
    assert.match(readFileSync(join(saved, 'meta', 'staged.patch'), 'utf8'), /^\+staged$/m, 'the staged edit undone on disk is saved');
    assert.match(readFileSync(join(saved, 'meta', 'HEAD.txt'), 'utf8'), /^orphan [0-9a-f]{40}\n$/);
    assert.equal(JSON.parse(readFileSync(join(n.orch, 'disk-hygiene.json'), 'utf8')).at, new Date(NOW).toLocaleString('sv').slice(0, 16));
  } finally { sitter.kill(); n.done(); }
});

test('a workers.json that does not parse removes no worktree; without data/citizen the data step says so', { skip: process.platform !== 'darwin' }, async () => {
  const n = night();
  try {
    writeFileSync(join(n.orch, 'workers.json'), '[{"name": "w", "worktree": ');
    rmSync(join(n.repo, 'data'), { recursive: true });
    const out = (await runHygiene(n.opts(true))).join('\n');
    assert.match(out, /^orphan worktrees +ERROR: \S+\/workers\.json unreadable; removed nothing$/m);
    assert.ok(readdirSync(n.wt('orphan')).length);
    assert.match(out, /^evrloot data runs +skipped, \S+\/data\/citizen not found$/m);
  } finally { n.done(); }
});

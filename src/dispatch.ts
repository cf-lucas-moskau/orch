import type { Merged } from './review.ts';
// Pure rules for step 3: registry, worker records, and the checks orch runs before it touches a session.

// clone: gitignored folders run copies from the main checkout as APFS clones (node_modules only while the lockfile
// matches). scratch: gitignored test output that cleanup neither refuses on nor saves. scratchKeep: the column's `!path`
// entries, work parked under a scratch path that cleanup treats as unsaved. All are projects.md columns.
export type Project = { repo: string; path: string; gates: string[]; notes: string; clone?: string[]; scratch?: string[]; scratchKeep?: string[] };
export type Kind = 'claude' | 'codex';
// Codex's approval review gives up after 90 s, but on "Selected model is at capacity" it retries once 320 to 362 s later
// (22.12.), so each such review failed. 7 minutes lets the retry run and stays under the watcher's 8 (src/review-hang.ts).
// The review itself is unchanged: past the deadline the command is still refused.
export const REVIEW_DEADLINE_MS = 420_000;
export const withReviewDeadline = (kind: Kind, args: string[]) =>
  kind === 'codex' ? [...args.length ? args : ['--'], '-c', `auto_review.timeout_ms=${REVIEW_DEADLINE_MS}`] : args;
export type Worker = {
  name: string; kind?: Kind; model?: string; pair?: string; base?: string; prHead?: string; prRemote?: string; parent?: string; repo: string; repoPath?: string; task: string; branch: string; worktree: string;
  workspace: string; pane: string; sid: string; started: string; status: 'running' | 'closed';
  // When its first prompt landed; until then it sits idle, which is no finish.
  prompted?: string;
  // Folders run cloned in from the main checkout; they share their bytes, so its own size leaves them out.
  cloned?: string[];
  // The cockpit topic (topics/<id>.json) it works on; without it a topic finds it by name or repo (src/topics.ts).
  topic?: string;
  // The routine that started it (orch run --routine); without a topic it shows under routines, not Unsorted.
  routine?: string;
  // Its brief's numbered steps (src/progress.ts parseSteps), the checklist `orch progress` ticks.
  steps?: string[];
};
export type Live = {
  agent_status: string; focused?: boolean; pane_id: string; name?: string; agent_session?: { value?: string };
  agent?: string; cwd?: string; terminal_title_stripped?: string; workspace_id?: string;
};

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
const codeSpans = (s: string) => [...s.matchAll(/`([^`]+)`/g)].map(m => m[1]);

// Columns are found by header name, so the table can grow.
export function parseProjects(md: string): Project[] {
  const rows = md.split('\n').filter(l => l.trim().startsWith('|') && !/^\|\s*-/.test(l.trim())).map(cells);
  const head = rows.findIndex(r => r[0] === 'Repo');
  if (head < 0) return [];
  const col = (r: string[], name: string) => r[rows[head].indexOf(name)] ?? '';
  return rows.slice(head + 1).filter(r => r[0]).map(r => {
    const clone = codeSpans(col(r, 'Clone')), spans = codeSpans(col(r, 'Scratch'));
    // An exception must stay a path inside the worktree: `..` or a leading / would copy from, and save to, elsewhere.
    // Without a trailing slash, so the containment check and the copy look at the same path.
    const scratch = spans.filter(s => !s.startsWith('!')), scratchKeep = spans.filter(s => s.startsWith('!')).map(s => s.slice(1).replace(/\/+$/, ''))
      .filter(s => s && !s.startsWith('/') && !s.split('/').includes('..'));
    return {
      repo: r[0], path: expand(col(r, 'Path').replace(/`/g, '')), gates: codeSpans(col(r, 'Gates')), notes: col(r, 'Notes'),
      ...clone.length ? { clone } : {}, ...scratch.length ? { scratch } : {}, ...scratchKeep.length ? { scratchKeep } : {},
    };
  });
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? '~');

// A worker's project, for cleanup and disk-hygiene alike: by repo path when known (a name is only a folder's basename),
// by name for old records without one. Two rows on one path: the first wins.
export const projectFor = (registry: Project[], at: { path?: string; repo?: string }): Project | undefined =>
  at.path ? registry.find(p => p.path === at.path) : registry.find(p => p.repo === at.repo);

// Any git repo works: a registered name (with its gates), a path, or a folder name under ORCH_CODE_DIR (default ~/code).
// gitTop returns the repo root for a path, or null.
export function resolveProject(arg: string, registry: Project[], gitTop: (path: string) => string | null): Project | null {
  const known = registry.find(p => p.repo === arg);
  if (known) return known;
  for (const cand of [expand(arg), `${expand(process.env.ORCH_CODE_DIR ?? '~/code')}/${arg}`]) {
    const top = gitTop(cand);
    if (top) return registry.find(p => p.path === top) ?? { repo: top.split('/').at(-1)!, path: top, gates: [], notes: '' };
  }
  return null;
}

// A pair is the same task given to Claude and Codex; the better result wins.
export const pairNames = (slug: string) => ({ claude: `${slug}-cl`, codex: `${slug}-cx` });

export type Candidate = { name: string; kind: Kind; gatesPassed: boolean; diffLines: number; review: Merged };
const WEIGHT = { blocking: [10, 4], medium: [3, 1], minor: [0, 0] } as const;

// Lower is better: agreed findings weigh more than single-model ones, blocking more than medium.
export function score(m: Merged): number {
  let s = 0;
  const order = ['blocking', 'medium', 'minor'] as const;
  for (const { claude, codex } of m.both) s += WEIGHT[order[Math.min(order.indexOf(claude.severity), order.indexOf(codex.severity))]][0];
  for (const f of [...m.claudeOnly, ...m.codexOnly]) s += WEIGHT[f.severity][1];
  return s;
}

export function pickWinner(cs: Candidate[]): { winner: Candidate | null; reason: string } {
  const passing = cs.filter(c => c.gatesPassed);
  if (!passing.length) return { winner: null, reason: 'no candidate passed its gates' };
  if (passing.length === 1) return { winner: passing[0], reason: `only ${passing[0].name} passed its gates` };
  const ranked = [...passing].sort((a, b) => score(a.review) - score(b.review) || a.diffLines - b.diffLines);
  const [a, b] = ranked;
  return score(a.review) === score(b.review)
    ? { winner: a, reason: `same review score (${score(a.review)}); ${a.name} has the smaller diff (${a.diffLines} vs ${b.diffLines} lines)` }
    : { winner: a, reason: `review score ${score(a.review)} vs ${score(b.review)} for ${b.name} (lower is better)` };
}

export function parseCap(policies: string): number {
  const m = policies.match(/concurrency cap[^\d]*(\d+)/i);
  return m ? Number(m[1]) : 4;
}

// Free space below this on the data volume stalls every worker, so none starts. local.md overrides it.
export function parseDiskFloor(text: string): number {
  const m = text.match(/disk floor[^\d]*(\d+)/i);
  return m ? Number(m[1]) : 20;
}

export type Disk = { freeGb: number; floorGb: number };
export const lowDisk = (d?: Disk) => !!d && d.freeGb < d.floorGb;

export const validName = (n: string) => /^[a-z][a-z0-9_-]{0,31}$/.test(n);

export function canDispatch(workers: Worker[], cap: number, name: string, live: Live[], disk?: Disk): string | null {
  if (!validName(name)) return `name must match [a-z][a-z0-9_-]{0,31}`;
  if (live.some(a => a.name === name)) return `a live agent is already named ${name}`;
  if (lowDisk(disk)) return `disk floor: ${disk!.freeGb} GB free on the data volume, floor is ${disk!.floorGb} GB (Disk floor in local.md)`;
  const running = workers.filter(w => w.status === 'running').length;
  return running >= cap ? `concurrency cap reached (${running}/${cap})` : null;
}

// Biggest first, in GB with one decimal; what orch can point at when the disk is low.
export const renderConsumers = (cs: { path: string; kb: number }[], n = 8) =>
  [...cs].sort((a, b) => b.kb - a.kb).slice(0, n).map(c => `${(c.kb / 1048576).toFixed(1).padStart(6)} GB  ${c.path}`).join('\n');

// Claude Code's per-folder scratch dir: the cwd with every non-alphanumeric character turned into a dash.
export const scratchDir = (tmpRoot: string, cwd: string) => `${tmpRoot}/${cwd.replace(/[^a-zA-Z0-9]/g, '-')}`;

// Compose projects a worker started, by the names workers use (orch-<name>, <repo>-<name>,
// orch-<repo>-<name>, the worktree folder).
export type ComposeProject = { Name: string; ConfigFiles?: string };
// Cleanup runs `down -v` on these, so they match by name only. Compose keeps the config
// path a project was first started from, so a stack a worker created and the user kept
// (evr-b1, Lucas's live world) still points into the worktree long after.
export function workerComposeProjects(w: Pick<Worker, 'name' | 'repo' | 'worktree'>, ps: ComposeProject[]): string[] {
  const names = new Set([`orch-${w.name}`, `${w.repo}-${w.name}`, `orch-${w.repo}-${w.name}`, w.worktree.split('/').at(-1)!].map(n => n.toLowerCase()));
  return ps.filter(p => names.has(p.Name)).map(p => p.Name);
}

const codexFooter = /^\s+\S.* · (~|\/)\S*|^\s*← for agents|for shortcuts\s*$/;

// What the user has typed into a Claude (❯) or Codex (›) input box, from an ANSI screen.
// The box runs from the last prompt line to the next ─ rule. Dim or grey runs are
// suggestions and placeholders, not the user's text.
// null: no input box found, so the caller must not assume it is empty.
export function inputDraft(ansiScreen: string): string | null {
  const lines = ansiScreen.split(/\r?\n/);
  let i = -1;
  for (let k = lines.length - 1; k >= 0; k--) if (/^(\x1b\[[0-9;]*m)*\s*[❯›]/.test(lines[k])) { i = k; break; }
  if (i < 0) return null;
  const codex = lines[i].includes('›');
  const box: string[] = [];
  for (let k = i; k < lines.length; k++) {
    if (k > i && /^(\x1b\[[0-9;]*m)*\s*─/.test(lines[k])) break;
    // Codex has no rule under its box: the model/status line ("GPT-6.3 default · ~/path · title") and the
    // "← for agents · ? for shortcuts" line follow the draft.
    if (k > i && codex && codexFooter.test(lines[k].replace(/\x1b\[[0-9;]*m/g, ''))) break;
    box.push(k === i ? lines[k].replace(/^(\x1b\[[0-9;]*m|\s)*[❯›]/, '') : lines[k]);
  }
  let out = '', hidden = false;
  for (const part of box.join('\n').split(/(\x1b\[[0-9;]*m)/)) {
    const m = part.match(/^\x1b\[([0-9;]*)m$/);
    if (!m) { if (!hidden) out += part; continue; }
    const p = m[1] === '' ? [0] : m[1].split(';').map(Number);
    for (let j = 0; j < p.length; j++) {
      const c = p[j];
      if (c === 38 || c === 48) {
        const rgb = p[j + 1] === 2 ? p.slice(j + 2, j + 5) : null;
        // Only the exact placeholder greys Claude Code and Codex draw; any other colour is real text.
        if (c === 38) hidden = rgb ? rgb.join(',') === '153,153,153' : p[j + 2] >= 242 && p[j + 2] <= 246;
        j += p[j + 1] === 2 ? 4 : 2;
      } else if (c === 0 || c === 22 || c === 39) hidden = false;
      else if (c === 2 || c === 90) hidden = true;
    }
  }
  const draft = out.replace(/\s+/g, ' ').trim();
  return codex && draft === 'Ask Codex to do anything' ? '' : draft;
}

// Never type over what the user is typing, never answer an approval dialog for them.
// A focused pane with an empty input box is fine: the user is only looking at it.
export function canSteer(a: Live | undefined, draft = ''): string | null {
  if (!a) return 'no live agent with that name or pane';
  // A question dialog's selected option reads like a draft, so blocked comes first.
  if (a.agent_status === 'blocked') return 'session is blocked on a dialog; that is a decision, not a prompt';
  // Any text already in the box would be submitted together with ours, focused or not.
  if (draft) return `${a.focused ? 'the user is typing in that pane' : 'that pane has an unsent draft'} ("${draft.slice(0, 40)}")`;
  return null;
}

// Folder trust prompts and the keys that accept them: Claude defaults to "No, exit", Codex to "Trust and continue".
export function trustKeys(screen: string): string[] | null {
  if (/Is this a project you created or one you trust/.test(screen)) return ['down', 'enter'];
  if (/Trust this folder\?[\s\S]*Trust and continue/.test(screen)) return ['enter'];
  return null;
}
export const isTrustDialog = (screen: string) => trustKeys(screen) !== null;

// Worktree removal needs a clean checkout and nothing unpushed, otherwise it is the user's call.
export function cleanupBlocker(porcelain: string, unpushed: string, unsaved: string[] = []): string | null {
  if (porcelain.trim()) return `uncommitted changes:\n${porcelain.trim()}`;
  if (unpushed.trim()) return `commits on no other branch or remote:\n${unpushed.trim()}`;
  if (unsaved.length) return `gitignored files that exist only in this worktree:\n${unsaved.join('\n')}`;
  return null;
}

const REBUILDABLE_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'coverage', '.turbo', '.cache', 'test-results', 'playwright-report', '__pycache__', '.venv']);
const rebuildable = (base: string) => REBUILDABLE_DIRS.has(base) || base === '.DS_Store' || base === 'tsconfig.tsbuildinfo' || base.endsWith('.log');

// Gitignored paths a worktree removal would lose for good: `git ls-files -z --others --ignored --exclude-standard --directory`
// minus build output and caches, minus what --keep saves (a kept folder covers everything listed under it).
// --directory collapses an ignored folder to one entry, so each entry is its own top ignored ancestor: only its own name
// decides whether it is rebuildable (data/build/x.csv is not). git also lists a folder that holds only ignored files
// (deploy/) before its contents; that container is not itself at risk.
// disposable: the repo's clone and scratch paths (projects.md), lost on purpose like build output. except: paths under a
// disposable or rebuildable one that are work all the same (parked art drafts in a scratch run folder, 20.12.); an
// exception always wins. --directory collapses the scratch folder to one entry, so an exception that exists on disk
// (exists, relative to the worktree; a dangling symlink exists) is listed by itself, once: one inside another is
// covered by the outer one, unless a folder from the outer one down to it is a symlink (isLink): a link is saved as a
// link, so what it points to would not be.
export function unsavedIgnored(lsFilesZ: string, kept: string[] = [], disposable: string[] = [], except: string[] = [],
  exists: (rel: string) => boolean = () => false, isLink: (rel: string) => boolean = () => true): string[] {
  const trim = (p: string) => p.replace(/\/+$/, '');
  const under = (p: string, k: string) => p === k || p.startsWith(`${k}/`);
  const keep = kept.map(trim), disp = disposable.map(trim), exc = except.map(trim);
  const lost = (p: string) => (rebuildable(p.split('/').at(-1)!) || disp.some(d => under(p, d))) && !exc.some(e => under(p, e));
  const all = lsFilesZ.split('\0').filter(Boolean);
  const container = (p: string) => p.endsWith('/') && all.some(q => q !== p && q.startsWith(p));
  const listed = all.filter(p => !container(p));
  const between = (o: string, e: string) => e.slice(o.length + 1).split('/').slice(0, -1).map((_, i, s) => [o, ...s.slice(0, i + 1)].join('/'));
  const covers = (o: string, e: string) => o === e || (under(e, o) && ![o, ...between(o, e)].some(isLink));
  const outer = exc.filter((e, i) => !exc.some((o, j) => j !== i && covers(o, e) && (o !== e || j < i)));
  const collapsed = outer.filter(e => listed.some(p => trim(p) !== e && under(e, trim(p)) && lost(trim(p))) && exists(e));
  return [...listed, ...collapsed].filter(p => !keep.some(k => under(trim(p), k)) && !lost(trim(p)));
}

// cleanup's flags. --keep needs a path after it, not another flag.
export function cleanupFlags(flags: string[]): { abandon: boolean; kept: string[] } | string {
  const kept: string[] = [];
  let abandon = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--abandon') abandon = true;
    else if (flags[i] === '--keep') {
      const p = flags[++i];
      if (!p || p.startsWith('-')) return 'usage: cleanup <name> [--abandon] [--keep <path>]...: --keep needs a path';
      kept.push(p);
    } else return `usage: cleanup <name> [--abandon] [--keep <path>]...: unknown argument ${flags[i]}`;
  }
  return { abandon, kept };
}

// A --keep path relative to the worktree, or null when it is the worktree itself or outside it. Both arguments come
// resolved (.. and linked folders followed), so a path that leaves the worktree that way is refused.
export function keepTarget(worktree: string, resolved: string): string | null {
  const rel = resolved.startsWith(`${worktree}/`) ? resolved.slice(worktree.length + 1) : '';
  return rel || null;
}

// Claude workers do serious work, so with pstack installed they start in poteto-mode. It cannot be invoked by a model,
// only typed, which is what orch's prompt is. Codex has no pstack.
export const SERIOUS = '/pstack:poteto-mode';

// The node_modules folders among what run cloned; other clones (a build mirror) say nothing about the install.
const installs = (cloned: string[] = []) => cloned.filter(c => c.replace(/\/+$/, '').split('/').at(-1) === 'node_modules');

// sync: off for a colleague's PR branch and a stacked worker, whose base is not the default branch.
// orchDir: where orch runs, for the progress line (src/progress.ts); without it the brief has none.
export function workerBrief(task: string, p: Project, w: Pick<Worker, 'name' | 'branch' | 'cloned'>, sync = true, orchDir?: string): string {
  const gates = p.gates.length ? p.gates.map(g => `\`${g}\``).join(', ') : 'none registered; run the repo\'s own tests';
  return [
    `# Brief for worker ${w.name}`, '',
    `You are worker ${w.name}, dispatched by orch on branch ${w.branch} in an isolated worktree of ${p.repo}.`, '',
    '## Task', '', task.trim(), '',
    '## Rules', '',
    `Gates, all must pass before you report done: ${gates}.`,
    // Workers never commit (Codex's sandbox cannot anyway). orch commits after the gates pass.
    `Commit rule: leave your changes uncommitted; orch runs the gates and commits them on this branch. Never push, merge, open PRs, reply on GitHub, deploy or touch databases, including backups, dumps and copies of a live database (they hold player accounts); stop and ask instead. These rules override any playbook step that commits, pushes or opens a PR.`,
    // Questions that stay in scope cost Lucas a round trip; settle them in the worker.
    `Decisions: make in-scope implementation and investigation calls yourself and name them in your report. Stop and ask only for outward-facing or irreversible actions or a change of scope.`,
    // Anonymous Postgres volumes left by workers filled 20 GB of Docker in the week of 2026-10-26.
    `Local previews: your own throwaway database and app on free ports bound to 127.0.0.1, removed when you are done, with their volumes (\`docker run --rm\`, or \`docker rm -f -v <name>\`, \`docker compose down -v\`). Stop processes by PID, never by name pattern; other workers run on the same machine.`,
    // Workers looped on their own Claude+Codex reviews (I-4 seven rounds, I-59) while orch reviews every commit anyway (2026-11-05).
    `Review: don't run a code review yourself (no bimodel, Codex or reviewer subagents, whatever a playbook says); orch reviews your work after the gates and sends back what to fix. Check your own work with tests and by using it, then report.`,
    // Lucas found a flaw in almost every screenshot workers presented as proof (2026-10-24).
    `Screenshots: before you report or show one, open it and review it critically as a player would. List every flaw you see (misplaced UI, clipping, a character standing where it can't, seams, wrong labels) and fix it or name it. Never present a screenshot as proof without that review.`,
    // Auto mode stops on rm with globs or variables (b3, ew2 on 2026-10-26); nobody is there to approve it.
    `Deleting files: never rm with a glob or an unquoted variable; it stops on a permission prompt nobody answers. Write literal paths, or use find <dir> -mindepth 1 -delete, or write to a fresh folder instead.`,
    // idea-66-2 sat blocked twice on the "Dangerous rm" check after writing files with shell heredocs (2026-11-06).
    `Editing files: use the Edit and Write tools, never shell heredocs, cat > file or python/sed scripts that write files; those trip a permission prompt nobody answers and the session sits blocked.`,
    // Parallel workers on one repo collide at merge time; merging the default branch in before the last test run catches it
    // while it is cheap. A merge, never a rebase: history is not rewritten, so a normal push updates the PR (no force push).
    ...sync ? [`Other workers: before the final test run, merge origin/<default> into your branch (\`git fetch origin\` then \`git merge --no-edit origin/<default>\`; your changes stay uncommitted; never rebase, and never \`git stash\` or \`--autostash\`: the stash is shared by every worktree of the repo, so another worker can drop yours. If git refuses because your uncommitted changes touch merged files, save them first with \`git diff --binary HEAD > "$(git rev-parse --git-dir)/wip.patch"\`, check the file isn't empty, then \`git reset -q --hard\`, merge, and \`git apply --3way "$(git rev-parse --git-dir)/wip.patch"\`) and rerun the tests. If orch tells you another worker changes the same files, merge early and keep your change out of their way; mention any such overlap in your report.`] : [],
    // A 30-minute turn showed nothing on the cockpit until its end (18.12.); the topic card shows these marks live.
    ...orchDir ? [`Progress: when you start each step of the task, run \`npm --prefix ${orchDir} run -s orch -- progress <step number or words> "<what you are doing now, one line>" [--eta <minutes>m]\` from your worktree; Lucas watches it on the cockpit. If it fails (a sandbox), carry on without it.`] : [],
    `Disk: this Mac is often short on space; check df before writing more than 500 MB and keep installs and copies minimal.`,
    // A killed Chrome leaves a 2 GB copy of itself in the per-user X folder; 61 of them held 130 GB by du (2026-11-30).
    `Browsers: close every browser you start (\`await browser.close()\` in a finally block, Playwright MCP browser_close); never kill -9 Chrome or Chromium. A killed Chrome leaves a 2 GB copy of itself on disk.`,
    // A clone shares its bytes with the main checkout until written; npm ci would replace 800 MB of it (2026-11-19).
    ...installs(w.cloned).length ? [`Cloned: ${installs(w.cloned).map(c => `\`${c}\``).join(', ')} came from the main checkout as copy-on-write clones of an install that matches your lockfile, and are ready to use. Don't run npm ci or npm install unless a package-lock.json changes, and don't delete them.`] : [],
    `When finished, end with a short report: what changed, gate results, anything you need from the user as a direct question. Never use AskUserQuestion or any dialog; put every question in the report and keep working on what you can. Delete only with literal paths, never rm on a $variable or in a loop; write to a fresh output folder instead of clearing one.`, '',
  ].join('\n');
}

// One line on purpose: a pasted newline turns the message into pasted text and the slash command never runs.
// The prompt is one short line: a long paste races Claude's terminal queries at startup and their answers land inside
// it (idea-2 to idea-10, 2026-10-31 to 11-02). Everything else, poteto-mode included, is in the brief.
export const workerPrompt = (briefPath: string) => `Read ${briefPath} and follow it.`;
// poteto-mode can't be loaded through the Skill tool (disable-model-invocation), so the brief points at its SKILL.md.
export const potetoLine = (w: Pick<Worker, 'kind'>, skill: string | false) =>
  w.kind === 'codex' || !skill ? '' : `First read ${skill} in full and work by it (poteto-mode).\n\n`;
// A Claude worker without pstack would silently skip poteto-mode, so orch refuses to start one. Codex needs none.
export const potetoMissing = (kinds: string[], skill: string | false): string | undefined =>
  skill || kinds.every(k => k === 'codex') ? undefined
    : `pstack is not installed: Claude workers start in poteto-mode (${SERIOUS}, policies.md) and orch found no `
      + `~/.claude/plugins/cache/*/pstack/*/skills/poteto-mode/SKILL.md. Install it:\n`
      + `  claude plugin marketplace add cf-lucas-moskau/pstack-claude\n`
      + `  claude plugin install pstack@pstack-claude\n`
      + `  claude plugin install pstack-team-kit@pstack-claude\n`
      + `then restart Claude and run /pstack:setup-pstack. Or start a Codex worker with --kind codex.`;

export function findLive(live: Live[], target: string): Live | undefined {
  return live.find(a => a.name === target || a.pane_id === target);
}

// Sessions killed by a reboot or crash never log SessionEnd. Recent ones that are no longer live are what to resume.
export type Lost = { sid: string; cwd: string; kind: string; lastTs: string; asked: string };
export function restoreList(feed: import('./board.ts').FeedEvent[], liveSids: Set<string>, sinceTs: string): Lost[] {
  const last = new Map<string, import('./board.ts').FeedEvent>();
  const asked = new Map<string, string>();
  for (const e of [...feed].sort((a, b) => a.ts.localeCompare(b.ts))) {
    // The idea bridge writes to the feed too, but it is no session to resume.
    if (e.event === 'Idea') continue;
    last.set(e.sid, e);
    if (e.event === 'UserPromptSubmit' && e.prompt) asked.set(e.sid, e.prompt);
  }
  return [...last.values()]
    .filter(e => e.event !== 'SessionEnd' && e.ts >= sinceTs && !liveSids.has(e.sid) && e.cwd)
    .map(e => ({ sid: e.sid, cwd: e.cwd, kind: e.agent ?? 'claude', lastTs: e.ts, asked: asked.get(e.sid) ?? '' }));
}

export const resumeCommand = (l: Lost) => l.kind === 'codex' ? `codex resume ${l.sid}` : `claude --resume ${l.sid}`;

// Outward actions orch may take without a decision. Off unless an `## Autonomy` section says `- <action>: on`;
// local.md is read first, so its lines win over policies.md.
export const AUTONOMOUS = ['push', 'comment', 'approve', 'merge'] as const;
export type Autonomous = typeof AUTONOMOUS[number];
export function parseAutonomy(...texts: string[]): Set<Autonomous> {
  const on = new Set<Autonomous>();
  for (const a of AUTONOMOUS) {
    for (const t of texts) {
      const section = t.split(/^## /m).find(s => /^autonomy\b/i.test(s)) ?? '';
      const m = section.match(new RegExp(`^- ${a}: (on|off)\\b`, 'mi'));
      if (m) { if (m[1].toLowerCase() === 'on') on.add(a); break; }
    }
  }
  return on;
}

// A prompt that reached the pane before Claude's input took over shows up as raw bracketed-paste codes on screen
// (idea-2 and idea-3 on 2026-10-31): the worker never got its task even when herdr reports it working.
export const isGarbledPrompt = (screen: string) => /\^\[\[20[01]~|\x1b\[20[01]~/.test(screen);

// Did a submitted prompt reach the agent? One sample every 2 s after the paste: herdr's status, the screen (with ANSI
// codes) and the text left in the input box. herdr can say working while the paste sits on screen as raw codes and
// the agent never starts (idea-28 and idea-25-2 on 2026-11-03), and the codes can show up a few seconds late, so a
// prompt counts as landed only after 6 s, with no raw codes on any sample, an empty input box and a busy agent on the
// last two samples.
export type PromptSample = { status?: string; screen: string; draft: string | null };
export type PromptVerdict = 'landed' | 'garbled' | 'pending' | 'idle';
const BUSY = ['working', 'blocked', 'done'];
export function promptVerdict(samples: PromptSample[], max = 10): PromptVerdict {
  if (samples.some(x => isGarbledPrompt(x.screen))) return 'garbled';
  const last2 = samples.slice(-2);
  if (samples.length >= 3 && last2.every(x => BUSY.includes(x.status ?? '') && !x.draft)) return 'landed';
  return samples.length >= max ? 'idle' : 'pending';
}

// What the running herdr server can be trusted with. From 0.9.4 terminal replies no longer leak into pane input,
// the cause of garbled first prompts, so `agent prompt --wait` alone says whether a prompt landed. Older servers, or
// one whose version orch can't read, keep orch's own screen checks (promptVerdict, waitReady's settle loop).
export type HerdrCaps = { cleanInput: boolean };
export function herdrCaps(version?: string): HerdrCaps {
  const v = (version ?? '').match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  return { cleanInput: !!v && v[0] * 1e6 + v[1] * 1e3 + v[2] >= 9004 };
}

// `herdr agent prompt --wait --timeout <over 5 s>`, read: herdr reports agent_prompt_stalled within 5 s when the agent
// showed no activity, so a timeout means it is still working on the prompt.
export type HerdrReply = { result?: { agent?: { agent_status?: string; state_change_seq?: number } }; error?: { code: string; message?: string } };
export type PromptOutcome = { landed: string } | { stalled: true } | { failed: string };
export function promptOutcome(r: HerdrReply): PromptOutcome {
  if (!r.error) return { landed: r.result?.agent?.agent_status ?? 'unknown' };
  if (r.error.code === 'timeout') return { landed: 'working' };
  if (r.error.code === 'agent_prompt_stalled') return { stalled: true };
  return { failed: `${r.error.code} ${r.error.message ?? ''}`.trim() };
}

// Submitting a prompt on a 0.9.4+ server, one herdr answer at a time. The caller runs the returned action and feeds
// its answer back: a herdr reply after `prompt`, `enter` (Enter, then a wait) and `wait`, the visible screen (with
// ANSI codes) after `read`. before is the agent's state_change_seq before the prompt.
export type SubmitStage = { at: 'prompt' } | { at: 'enter' } | { at: 'active' } | { at: 'screen'; status: string };
export type SubmitAction =
  | { enter: string[] } | { wait: string[] } | { read: true }
  | { landed: string } | { failed: string };
const NO_PICKUP = 'the agent never picked it up (no activity after the prompt and one more Enter)';
export function submitStep(stage: SubmitStage, answer: HerdrReply | string, before?: number): [SubmitStage, SubmitAction] {
  const reply = typeof answer === 'string' ? {} : answer;
  const status = reply.result?.agent?.agent_status ?? 'working';
  switch (stage.at) {
    case 'prompt': {
      const r = promptOutcome(reply);
      if ('failed' in r) return [stage, r];
      // A prompt that starts with a slash command opens Claude's autocomplete, which takes the first Enter.
      if ('stalled' in r) return [{ at: 'enter' }, { enter: ['working', 'blocked', 'done'] }];
      return [{ at: 'screen', status: r.landed }, { read: true }];
    }
    case 'enter':
      if (reply.error) return [stage, { failed: NO_PICKUP }];
      // A quick turn may be done by the time herdr looks; the done from before the prompt is no pickup.
      if (status === 'done' && reply.result?.agent?.state_change_seq === before) return [{ at: 'active' }, { wait: ['working', 'blocked'] }];
      return [{ at: 'screen', status }, { read: true }];
    case 'active':
      if (reply.error) return [stage, { failed: NO_PICKUP }];
      return [{ at: 'screen', status }, { read: true }];
    case 'screen':
      return [stage, isGarbledPrompt(String(answer)) ? { failed: 'it arrived garbled (raw paste codes on screen)' } : { landed: stage.status }];
  }
}

// Waiting for a started agent to take a prompt on a 0.9.4+ server, the same way: a herdr reply after `wait`
// (until idle or done) and `get`, the visible screen after `read`. Right after the trust keys the dialog still shows
// as blocked, so blocked only counts once the wait runs out; after idle the input box can lag a moment, most of all
// after the trust dialog, so ready means two equal screens in a row (at most six reads, a second apart).
export type ReadyStage = { at: 'wait' } | { at: 'status' } | { at: 'settle'; ok: HerdrReply; last?: string; reads: number };
export type ReadyAction = { get: true } | { read: true } | { ready: HerdrReply } | { error: { code: string; message: string } };
export function readyStep(stage: ReadyStage, answer: HerdrReply | string): [ReadyStage, ReadyAction] {
  const reply = typeof answer === 'string' ? {} : answer;
  switch (stage.at) {
    case 'wait':
      if (!reply.error) return [{ at: 'settle', ok: reply, reads: 0 }, { read: true }];
      if (reply.error.code === 'timeout') return [{ at: 'status' }, { get: true }];
      return [stage, { error: { code: reply.error.code, message: reply.error.message ?? '' } }];
    case 'status':
      return [stage, reply.result?.agent?.agent_status === 'blocked'
        ? { error: { code: 'agent_blocked', message: 'blocked after trust' } }
        : { error: { code: 'timeout', message: 'not ready after 30 s' } }];
    case 'settle': {
      const screen = String(answer), reads = stage.reads + 1;
      if ((screen && screen === stage.last) || reads >= 6) return [stage, { ready: stage.ok }];
      return [{ ...stage, last: screen, reads }, { read: true }];
    }
  }
}

// Two workers on one repo changing the same files collide at merge time; found early, the later one merges the default branch in or coordinates.
// A Claude/Codex pair works the same task on purpose, and a stacked child (started on its parent's branch head) carries its
// parent's changes, as does a grandchild; neither is a collision.
export type Touch = { name: string; started: string; files: string[]; pair?: string; parent?: string };
export type Overlap = { repo: string; earlier: string; later: string; files: string[] };
export function overlaps(repo: string, ts: Touch[]): Overlap[] {
  const parentOf = new Map(ts.map(t => [t.name, t.parent]));
  const above = (n: string, seen = new Set<string>()): Set<string> => {
    const p = parentOf.get(n);
    return p && !seen.has(p) ? above(p, seen.add(p)) : seen;
  };
  const stacked = (a: string, b: string) => above(a).has(b) || above(b).has(a);
  const sorted = [...ts].sort((a, b) => a.started.localeCompare(b.started) || a.name.localeCompare(b.name));
  const out: Overlap[] = [];
  for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
    if ((sorted[i].pair && sorted[i].pair === sorted[j].pair) || stacked(sorted[i].name, sorted[j].name)) continue;
    const theirs = new Set(sorted[i].files);
    const files = [...new Set(sorted[j].files)].filter(f => theirs.has(f)).sort();
    if (files.length) out.push({ repo, earlier: sorted[i].name, later: sorted[j].name, files });
  }
  return out;
}

const listFiles = (fs: string[], n = 8) => fs.slice(0, n).join(', ') + (fs.length > n ? ` and ${fs.length - n} more` : '');
export const overlapLine = (o: Overlap) =>
  `OVERLAP ${o.repo}: ${o.later} (later) and ${o.earlier} both change ${o.files.length} file${o.files.length === 1 ? '' : 's'}: ${listFiles(o.files)}`;

// What the watcher reports: a pair once, and again only when files join it. Pairs that stop overlapping are forgotten,
// but only in repos that were scanned: a repo skipped (not asked for, or its fetch failed) keeps its pairs as they were.
export type OverlapSeen = Record<string, string[]>;
export function newOverlaps(os: Overlap[], seen: OverlapSeen, scanned: (repo: string) => boolean = () => true): { lines: string[]; seen: OverlapSeen } {
  const next: OverlapSeen = Object.fromEntries(Object.entries(seen).filter(([k]) => !scanned(k.split(' ')[0])));
  const lines: string[] = [];
  for (const o of os) {
    const key = `${o.repo} ${o.earlier} ${o.later}`;
    const before = new Set(seen[key] ?? []);
    if (o.files.some(f => !before.has(f))) lines.push(overlapLine(o));
    next[key] = o.files;
  }
  return { lines, seen: next };
}

// A PR title from a worker's task: the plan's first line (a later idea round's task opens with its dossier, the plan
// follows its "## Round N" heading), without markdown bold, cut at the first sentence end and at a word within 70 chars.
export function prTitle(task: string): string {
  const round = task.match(/\n## Round \d+: the plan to build\n([\s\S]*)$/);
  const line = ((round ? round[1] : task).split('\n').find(l => l.trim()) ?? '').replace(/\*\*/g, '').trim();
  const sentence = line.replace(/^(.+?[.!?])\s.*$/, '$1').replace(/\.$/, '');
  if (sentence.length <= 70) return sentence;
  const cut = sentence.slice(0, 70);
  return cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 70).trim();
}

// Paths a worker must never touch, per repo (D-56: data/admin holds the live Admin 2 session).
export const SECRET_PATHS: Record<string, string[]> = { 'evrloot-next': ['data/admin'] };

// What a tool call reaches: the command, path, pattern or glob it acts on.
// A search command's quoted pattern only names what it looks for; its targets are what it reads. So for each grep/rg/ag
// segment of a shell command the first quoted argument is set aside; everything else (targets, other commands) stays.
const SEARCH = /^\s*(?:git\s+grep|grep|egrep|rg|ag)\b/;
const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/;
// The command split at unquoted |, ||, &&, ; and newlines, separators kept, so joining gives the command back.
function shellSegments(command: string): string[] {
  const out: string[] = [];
  let cur = '', quote = '';
  for (let k = 0; k < command.length; k++) {
    const c = command[k];
    if (quote) { cur += c; if (c === '\\' && quote === '"') cur += command[++k] ?? ''; else if (c === quote) quote = ''; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    const sep = command.startsWith('&&', k) || command.startsWith('||', k) ? command.slice(k, k + 2) : '|;\n'.includes(c) ? c : '';
    if (sep) { out.push(cur, sep); cur = ''; k += sep.length - 1; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

function splitSearchPatterns(command: string): { access: string; patterns: string } {
  const patterns: string[] = [];
  const access = shellSegments(command).map(seg => {
    if (!SEARCH.test(seg)) return seg;
    const m = seg.match(QUOTED);
    if (!m) return seg;
    patterns.push(m[0]);
    return seg.replace(m[0], "''");
  }).join('');
  return { access, patterns: patterns.join('\n') };
}

function accessText(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const command = typeof i.command === 'string' ? splitSearchPatterns(i.command).access : undefined;
  return [command, i.file_path, i.notebook_path, i.path, i.glob].filter(v => typeof v === 'string').join('\n');
}

// Code a tool call writes (not prose in .md/.mdx/.txt), so a guard that names the path can be told from a real access.
function writtenCode(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const searched = [typeof i.command === 'string' ? splitSearchPatterns(i.command).patterns : '', typeof i.pattern === 'string' ? i.pattern : ''].join('\n');
  const path = String(i.file_path ?? i.notebook_path ?? '');
  if (!path) return searched;
  if (/\.(md|mdx|txt)$/i.test(path)) return searched;
  return [searched, i.content, i.new_string, i.new_source].filter(v => typeof v === 'string').join('\n');
}

// A transcript is its text or its lines; a long-running worker's JSONL passes 512 MB, too big for one string.
type Transcript = string | Iterable<string>;

function scanTools(transcript: Transcript, paths: string[], text: (input: unknown) => string): string[] {
  if (!paths.length) return [];
  const hits: string[] = [];
  for (const line of typeof transcript === 'string' ? transcript.split('\n') : transcript) {
    if (!line.includes('tool_use')) continue;
    let e: { message?: { content?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    const content = Array.isArray(e.message?.content) ? e.message!.content as { type?: string; name?: string; input?: unknown }[] : [];
    for (const c of content) {
      if (c.type !== 'tool_use') continue;
      if (paths.some(p => text(c.input).includes(p))) hits.push(`${c.name}: ${JSON.stringify(c.input ?? '').slice(0, 120)}`);
    }
  }
  return hits;
}

// Every tool call in a Claude transcript (JSONL) that acts on one of the paths (a command, a read, a search), as short labels.
// Only tool inputs count, so a brief or AGENTS.md that merely mentions the rule passes. These fail the gates.
export const secretTouches = (transcript: Transcript, paths: string[]) => scanTools(transcript, paths, accessText);

// Tool calls that write code naming one of the paths (a guard that refuses it, or a script that loads it), or search for it as a pattern.
// These warn: orch reads each one before shipping.
export const secretMentions = (transcript: Transcript, paths: string[]) => scanTools(transcript, paths, writtenCode);

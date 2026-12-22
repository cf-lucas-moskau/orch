// orch's hands: run, steer, gates, cleanup, workers, continue, brief, review, judge, restore, the PR commands, routines and ideas.
// Usage: npm run -s orch -- <command> [args]. Every action that changes a session is logged to log.md.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { FeedEvent } from './board.ts';
import { buildBrief, decisionSkeleton, nextDecisionNumber, parseDecision, parseLearned } from './brief.ts';
import { LEADS, leadAgent, leadPrompt, leadUp, ownerOf, parsePane, type LeadRecord } from './lead.ts';
import { read as readInbox, readBeat } from './lead-inbox.ts';
import { SECRET_PATHS, secretMentions, secretTouches, herdrCaps, readyStep, submitStep, type HerdrCaps, type HerdrReply, potetoLine, potetoMissing, prTitle, promptVerdict, type PromptSample, newOverlaps, overlapLine, overlaps, type OverlapSeen, type Touch,
  canDispatch, canSteer, cleanupBlocker, cleanupFlags, keepTarget, unsavedIgnored, projectFor, parseDiskFloor, renderConsumers, scratchDir, workerComposeProjects, inputDraft, findLive, isTrustDialog, pairNames, parseAutonomy, parseCap, parseProjects, pickWinner, resolveProject,
  restoreList, resumeCommand, trustKeys, withReviewDeadline, workerBrief, workerPrompt, type Autonomous, type Candidate, type Disk, type Kind, type Live, type Project, type Worker,
} from './dispatch.ts';
import { nextTasks, parsePlan, setTaskState } from './plan.ts';
import { addressTask, mergeBlocker, prHeadTarget, renderTriage, triagePrs, type Pr, type PrState } from './prs.ts';
import { due, nextRun, orchPane, parseRoutine, parseSchedule, renderRoutine, runName, validRoutineName, type Mode, type Routine, type RoutineState } from './routines.ts';
import { idea as ideaCmd, loadIdeas } from './ideas-io.ts';
import { pendingLines } from './ideas.ts';
import { cloneLine, parseDfFreeGb, renderDisk, SAVED_DAYS, snapshotCount, staleSaved, type SavedEntry } from './disk.ts';
import { chromeClones, cloneFromMain, DOCKER_RAW, duKb, ownKb, swapGb, sweepChromeClones } from './disk-io.ts';
import { failingTests } from './gate-output.ts';
import { transcriptLines } from './transcript-io.ts';
import { isMerged, mergedHeads } from './merged.ts';
import { impl as implCmd, team as teamCmd } from './team-io.ts';
import { account as accountCmd } from './accounts-cli.ts';
import { tempo as tempoCmd } from './tempo-io.ts';
import { attachTopic, retitleTopic, topic as topicCmd } from './topics-io.ts';
import { todo as todoCmd } from './todos-io.ts';
import { cleanTitle } from './topics.ts';
import { inside, parseMark, parseSteps } from './progress.ts';
import { statusLines } from './accounts.ts';
import { activeName, expiries, loadAccounts, loadState as loadSeats } from './accounts-io.ts';
import { FINDINGS_SCHEMA, mergeFindings, parseFindings, renderReview, reviewPrompt, type Finding, type Merged } from './review.ts';

const root = process.env.ORCH_DIR ?? join(import.meta.dirname, '..');
// Exists as a directory entry: a dangling symlink counts (existsSync follows it and says no).
const present = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const read = (p: string, fallback = '') => { try { return readFileSync(join(root, p), 'utf8'); } catch { return fallback; } };
const die = (msg: string): never => { console.error(msg); process.exit(1); };
const stamp = () => new Date().toLocaleString('sv-SE').slice(0, 16);
const log = (msg: string) => appendFileSync(join(root, 'log.md'), `- ${stamp()} ${msg}\n`);

function herdr(...args: string[]): any {
  const r = spawnSync('herdr', args, { encoding: 'utf8' });
  const out = (r.stdout || r.stderr).trim();
  try { return JSON.parse(out); } catch { return { error: { code: 'unparsed', message: out } }; }
}
const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 }); }
  catch (e: any) { return die(`git ${args.join(' ')} failed in ${cwd}: ${e.stderr ?? e.message}`); }
};
const ok = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args]).status === 0;

const workersFile = 'workers.json';
const loadWorkers = (): Worker[] => JSON.parse(read(workersFile, '[]'));
const saveWorkers = (ws: Worker[]) => writeFileSync(join(root, workersFile), JSON.stringify(ws, null, 2) + '\n');
const live = (): Live[] => herdr('agent', 'list').result?.agents ?? [];
const projects = () => parseProjects(read('projects.md'));
const gitTop = (path: string) => {
  const r = spawnSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
const projectOf = (w: Worker): Project =>
  projectFor(projects(), { path: w.repoPath, repo: w.repo }) ?? { repo: w.repo, path: w.repoPath ?? '', gates: [], notes: '' };
const project = (arg: string) => resolveProject(arg, projects(), gitTop) ?? die(`${arg} is not a registered repo, a git path, or a repo under ORCH_CODE_DIR (default ~/code)`);
// local.md holds the user's own overrides, including the cap.
const cap = () => parseCap(read('local.md') + read('policies.md'));

// Free space on the volume orch (and the user's data) lives on; on macOS that is the Data volume, not /.
function disk(): Disk | undefined {
  const freeGb = parseDfFreeGb(spawnSync('df', ['-k', root], { encoding: 'utf8' }).stdout ?? '');
  return freeGb === undefined ? undefined : { freeGb, floorGb: parseDiskFloor(read('local.md') + read('policies.md')) };
}
const CLAUDE_TMP = `/private/tmp/claude-${process.getuid?.() ?? 501}`;
const sizeKb = (path: string) => Number(spawnSync('du', ['-sk', path], { encoding: 'utf8', timeout: 60_000 }).stdout?.split('\t')[0]) || 0;
// What orch knows takes space: running workers' worktrees, Claude's scratch folders, Docker's disk image.
function topConsumers(): string {
  const paths = [...loadWorkers().filter(w => w.status === 'running').map(w => w.worktree), CLAUDE_TMP,
    join(homedir(), 'Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw')].filter(p => existsSync(p));
  return renderConsumers(paths.map(path => ({ path, kb: sizeKb(path) })));
}
function dispatchable(workers: Worker[], name: string) {
  const blocker = canDispatch(workers, cap(), name, live(), disk());
  if (blocker) die(blocker.startsWith('disk floor')
    ? `${blocker}\ntop consumers orch knows about:\n${topConsumers()}\nfree space first: scripts/disk-hygiene.sh --dry-run`
    : blocker);
}
// The newest installed pstack's poteto-mode SKILL.md, or false. Without it Claude workers do not start (potetoMissing).
const potetoSkill = (): string | false => {
  const r = spawnSync('/bin/sh', ['-c', `ls -t ${join(homedir(), '.claude/plugins/cache')}/*/pstack/*/skills/poteto-mode/SKILL.md 2>/dev/null | head -1`], { encoding: 'utf8' });
  return r.stdout.trim() || false;
};
const worker = (name: string) => loadWorkers().find(w => w.name === name && w.status === 'running') ?? die(`no running worker ${name}`);

// The running server's version from its ping, which `herdr` itself does not print. The binary can be newer than the
// server: every session lives in the server, so it is never restarted for an upgrade.
function serverVersion(): string | undefined {
  const sock = process.env.HERDR_SOCKET_PATH ?? join(homedir(), '.config/herdr/herdr.sock');
  const r = spawnSync('nc', ['-U', '-w', '2', sock], { input: '{"id":"orch:ping","method":"ping","params":{}}\n', encoding: 'utf8', timeout: 4000 });
  try { return JSON.parse(r.stdout.split('\n')[0]).result?.version; } catch { return undefined; }
}
let capsMemo: HerdrCaps | undefined;
// ORCH_HERDR_VERSION pretends another server version, to try either path. A fallback says so once per run.
const caps = () => {
  if (capsMemo) return capsMemo;
  const version = process.env.ORCH_HERDR_VERSION || serverVersion();
  capsMemo = herdrCaps(version);
  if (!capsMemo.cleanInput) console.error(`herdr server ${version ?? '(version unreadable)'} is before 0.9.4: watching the screen for prompts`);
  return capsMemo;
};

// Submits a prompt and confirms the session picked it up, without waiting out a long turn. Returns the agent's
// status, or the reason it did not land.
function trySubmit(target: string, text: string): { status: string } | { failed: string } {
  if (!caps().cleanInput) return trySubmitWatched(target, text);
  const before = herdr('agent', 'get', target).result?.agent?.state_change_seq;
  const until = (states: string[]) => states.flatMap(s => ['--until', s]);
  let [stage, action] = submitStep({ at: 'prompt' }, herdr('agent', 'prompt', target, text, '--wait', '--timeout', '10000'), before);
  for (;;) {
    if ('landed' in action) return { status: action.landed };
    if ('failed' in action) return action;
    let answer: HerdrReply | string;
    if ('read' in action) answer = spawnSync('herdr', ['agent', 'read', target, '--source', 'visible', '--ansi'], { encoding: 'utf8' }).stdout ?? '';
    else {
      if ('enter' in action) herdr('agent', 'send-keys', target, 'enter');
      answer = herdr('agent', 'wait', target, ...until('enter' in action ? action.enter : action.wait), '--timeout', '10000');
    }
    [stage, action] = submitStep(stage, answer, before);
  }
}

// For servers before 0.9.4: pastes the prompt and watches the screen until it lands (promptVerdict).
// A fresh pane sometimes swallows the first paste as terminal noise (agent_prompt_stalled, three times on 2026-10-27/28).
function trySubmitWatched(target: string, text: string): { status: string } | { failed: string } {
  const send = () => herdr('agent', 'prompt', target, text, '--wait', '--until', 'working', '--until', 'blocked', '--until', 'done', '--timeout', '20000');
  const r = send();
  // A prompt that starts with a slash command opens Claude's autocomplete, which takes the first Enter: the text sits in
  // the box. Press Enter once more instead of pasting again; a second paste on top garbled idea-2/3/4/followups.
  if (r.error?.code === 'agent_prompt_stalled') {
    spawnSync('sleep', ['2']);
    herdr('agent', 'send-keys', target, 'enter');
  } else if (r.error) return { failed: `${r.error.code} ${r.error.message}` };
  const samples: PromptSample[] = [];
  for (;;) {
    spawnSync('sleep', ['2']);
    const screen = spawnSync('herdr', ['agent', 'read', target, '--source', 'visible', '--ansi'], { encoding: 'utf8' }).stdout ?? '';
    const status = herdr('agent', 'get', target).result?.agent?.agent_status;
    samples.push({ status, screen, draft: inputDraft(screen) });
    const v = promptVerdict(samples);
    if (v === 'landed') return { status };
    if (v === 'garbled') return { failed: 'it arrived garbled (raw paste codes on screen)' };
    if (v === 'idle') return { failed: 'the agent never picked it up (idle or the text still in the input box after 20 s)' };
  }
}

function submit(target: string, text: string) {
  const r = trySubmit(target, text);
  if ('failed' in r) die(`prompt to ${target} did not land: ${r.failed}. Read the pane; clean up and run again if it never started.`);
  return r.status;
}

// Quits the agent in a pane and starts it again, for a first prompt that did not land. Ctrl+C clears the box, a second
// one quits Claude; the shell prompt is back once herdr no longer sees an agent there.
function relaunch(name: string, kind: Kind, pane: string, model?: string) {
  herdr('agent', 'send-keys', name, 'ctrl+c'); spawnSync('sleep', ['1']);
  herdr('agent', 'send-keys', name, 'ctrl+c');
  for (let i = 0; i < 15 && herdr('agent', 'get', name).result?.agent?.agent_status; i++) spawnSync('sleep', ['1']);
  const started = herdr('agent', 'start', name, '--kind', kind, '--pane', pane, '--timeout', '60000', ...withReviewDeadline(kind, modelArgs(kind, model)));
  return started.error ? started : waitReady(name);
}

// Claude workers never get AskUserQuestion: a dialog blocks the worker until someone presses a key, and lead and orch
// may not answer it (held-b, 24.11.). Questions go in the report instead. --model picks a cheaper model (orch run --model sonnet).
// D-119: hooks/worker-rm-guard.sh refuses rm on a variable path at once instead of a prompt that stalls the worker.
const workerSettings = () => JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: join(root, 'hooks', 'worker-rm-guard.sh') }] }] } });
const modelArgs = (kind: Kind, model?: string) =>
  kind === 'claude' ? ['--', '--disallowedTools', 'AskUserQuestion', '--settings', workerSettings(), ...model ? ['--model', model] : []] : [];

// Ready for a prompt (readyStep). herdr's own wait, plus a short settle, is enough from 0.9.4 on.
function waitReady(name: string): HerdrReply {
  if (!caps().cleanInput) return waitReadyWatched(name);
  let [stage, action] = readyStep({ at: 'wait' }, herdr('agent', 'wait', name, '--until', 'idle', '--until', 'done', '--timeout', '30000'));
  for (;;) {
    if ('ready' in action) return action.ready;
    if ('error' in action) return action;
    let answer: HerdrReply | string;
    if ('get' in action) answer = herdr('agent', 'get', name);
    else {
      if (stage.at === 'settle' && stage.reads > 0) spawnSync('sleep', ['1']);
      answer = spawnSync('herdr', ['agent', 'read', name, '--source', 'visible'], { encoding: 'utf8' }).stdout ?? '';
    }
    [stage, action] = readyStep(stage, answer);
  }
}

// A keystroke first lets Claude send its terminal queries and take their answers before the paste arrives, on servers
// that leak those answers into pane input.
function nudge(name: string) {
  if (caps().cleanInput) return;
  herdr('agent', 'send-keys', name, 'space'); spawnSync('sleep', ['2']);
  herdr('agent', 'send-keys', name, 'backspace'); spawnSync('sleep', ['1']);
}

// For servers before 0.9.4, which report ready a moment before Claude's input box takes pastes, also after the trust dialog.
function waitReadyWatched(name: string) {
  let last = '', before = '';
  for (let i = 0; i < 60; i++) {
    spawnSync('sleep', ['1']);
    const a = herdr('agent', 'get', name).result?.agent;
    const screen = spawnSync('herdr', ['agent', 'read', name, '--source', 'visible'], { encoding: 'utf8' }).stdout;
    if (a?.agent_status === 'blocked') return { error: { code: 'agent_blocked', message: 'blocked after trust' } };
    // Claude queries the terminal while it boots; a paste before those answers land comes out as raw codes. Ready means
    // the mode line is drawn and the screen stayed the same for three reads in a row.
    const settled = screen === last && screen === before;
    [before, last] = [last, screen];
    if (['idle', 'done'].includes(a?.agent_status) && a.interactive_ready && /❯|›/.test(screen) && /shift\+tab|auto mode|bypass permissions/.test(screen) && settled && !isTrustDialog(screen)) {
      spawnSync('sleep', ['3']);
      return { result: a };
    }
  }
  return { error: { code: 'timeout', message: 'not ready after trust' } };
}

function run([repoArg, name, ...args]: string[]) {
  if (!repoArg || !name) die('usage: orch run <repo> <name> [task] [--kind claude|codex|both] [--from <ref>] [--model <claude model, e.g. sonnet>] [--topic <id>]');
  const flag = (f: string) => args.includes(f) ? args[args.indexOf(f) + 1] : undefined;
  const k = args.indexOf('--kind');
  const FLAGS = ['--kind', '--from', '--model', '--topic', '--routine'];
  const rest = args.filter((a, i) => !FLAGS.includes(a) && !FLAGS.includes(args[i - 1]));
  const given = topicArg(args);
  const p = project(repoArg);
  // Without --from, start from the remote's default branch: a stale local checkout put two audit workers 395 commits behind (2026-10-27).
  // With --from nothing is fetched; the default branch as known locally only tells whether the worker is stacked.
  const dflt = defaultRef(p.path, !flag('--from'));
  const from = flag('--from') ?? dflt;
  const planFile = `plans/${p.repo}.md`;
  const plan = parsePlan(read(planFile));
  const planned = plan.tasks.find(t => t.slug === name);
  const task = rest.join(' ').trim() || (planned?.text ?? die(`no task given and no ${name} task in ${planFile}`));
  const kind = k >= 0 ? args[k + 1] : planned?.kind ?? 'claude';
  if (!['claude', 'codex', 'both'].includes(kind)) die('kind must be claude, codex or both');

  const workers = loadWorkers();
  const blocked = potetoMissing([kind === 'both' ? 'claude' : kind], potetoSkill());
  if (blocked) die(blocked);
  const names = kind === 'both' ? [pairNames(name).claude, pairNames(name).codex] : [name];
  if (kind === 'both' && name.length > 29) die('pair names add -cl/-cx; keep the name to 29 characters');
  for (let i = 0; i < names.length; i++) dispatchable([...workers, ...names.slice(0, i).map(() => ({ status: 'running' }) as Worker)], names[i]);
  const sha = (ref: string) => git(p.path, 'rev-parse', `${ref}^{commit}`).trim();
  const base = sha(from ?? 'HEAD');
  // Stacked: started somewhere other than the default branch's commit, however the ref was spelled (main, origin/main, a sha).
  const stacked = !!dflt && base !== sha(dflt);
  // Its parent is the running worker whose branch head it starts on, with commits of its own beyond the default branch
  // (a worker with none is just an older base); overlap never reports the two against each other.
  const parent = stacked ? workers.find(w => w.status === 'running' && w.repo === p.repo && ok(p.path, 'rev-parse', '-q', '--verify', w.branch)
    && sha(w.branch) === base && git(p.path, 'rev-list', '--count', `${dflt}..${w.branch}`).trim() !== '0')?.name : undefined;
  const model = flag('--model');
  if (model && kind !== 'claude') die('--model is for Claude workers only');
  // A routine's worker (execRoutine passes --routine) joins only a topic naming the routine, and never makes one.
  const routine = flag('--routine');
  const topic = placeOnTopic({ names: kind === 'both' ? [name, ...names] : names, repo: p.repo, task, ...(routine ? { routine } : {}) }, given);
  const extra = { base, ...(parent ? { parent } : {}), ...(model ? { model } : {}), ...(topic ? { topic } : {}), ...(routine ? { routine } : {}) };
  if (kind === 'both') {
    startWorker(p, names[0], 'claude', task, { pair: name, ...extra }, from, stacked);
    startWorker(p, names[1], 'codex', task, { pair: name, ...extra }, from, stacked);
  } else startWorker(p, name, kind as Kind, task, extra, from, stacked);
  if (planned) writeFileSync(join(root, planFile), setTaskState(read(planFile), name, 'running'));
}


// The topic a new worker joins (attachTopic), printed, and logged when new.
function topicArg(args: string[]): string | undefined {
  const at = args.indexOf('--topic');
  const given = at >= 0 ? args[at + 1] : undefined;
  if (at >= 0 && (!given || given.startsWith('--'))) die('--topic needs a topic id');
  return given;
}
const pendingTitles: Promise<void>[] = [];
function placeOnTopic(w: { names: string[]; repo: string; task: string; routine?: string }, given: string | undefined): string | undefined {
  const placed = attachTopic(root, w, given, stamp());
  if (typeof placed === 'string') die(placed);
  if (placed.how === 'none') { console.log(`no topic (routine ${w.routine})`); return undefined; }
  if (placed.how === 'new') {
    log(`topic new ${placed.id}: ${placed.title} (for ${w.names[0]})`);
    // The title Haiku writes replaces the task's first line once the worker has started; the dispatcher waits for it.
    pendingTitles.push(retitleTopic(root, placed.id, stamp()).then(t => { if (t) log(`topic retitle ${placed.id}: ${t}`); }, () => undefined));
  }
  console.log(`topic ${placed.id} (${placed.how === 'new' ? `new: ${placed.title}` : placed.how})`);
  return placed.id;
}

// The default branch: origin/<default>, or the local one when it is strictly ahead (unpushed commits, as in kurswert on 2026-10-28).
// fetch: from a fresh fetch; when that fails, the local default branch, with a warning. Every fallback warns; none is silent.
function defaultRef(path: string, fetch = true, warn = (m: string) => console.error(`warning: ${m}`)): string | undefined {
  const fetched = fetch && ok(path, 'fetch', '-q', 'origin');
  if (fetch && !fetched) warn(`git fetch origin failed in ${path}; using the local default branch, which may be stale`);
  // A clone made without origin/HEAD (orch and evrloot-next on 2026-10-30) learns it from the remote, once.
  const head = () => spawnSync('git', ['-C', path, 'symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (!head() && (fetched || !fetch)) spawnSync('git', ['-C', path, 'remote', 'set-head', 'origin', '-a']);
  const has = (ref: string) => ok(path, 'rev-parse', '-q', '--verify', `${ref}^{commit}`);
  let remote = head();
  if (!remote) {
    remote = 'origin/main';
    if (!has(remote)) { warn(`origin/HEAD is unknown in ${path} and there is no origin/main${has('main') ? '; using main' : ''}`); return has('main') ? 'main' : undefined; }
    warn(`origin/HEAD is unknown in ${path} (git remote set-head origin -a failed); using origin/main`);
  }
  const local = remote.replace(/^origin\//, '');
  const hasLocal = ok(path, 'rev-parse', '-q', '--verify', `refs/heads/${local}`);
  if (fetch && !fetched) return hasLocal ? local : remote;
  const ahead = hasLocal && ok(path, 'merge-base', '--is-ancestor', remote, local) && git(path, 'rev-list', '--count', `${remote}..${local}`).trim() !== '0';
  return ahead ? local : remote;
}

// The worktree exists by now, so nothing here may stop startWorker before the worker's record is saved.
function cloneInto(p: Project, wt: string): string[] {
  if (!p.clone?.length) return [];
  try {
    const r = cloneFromMain(p.path, wt, p.clone);
    for (const f of r.failed) console.error(`warning: cloning ${f} into ${wt} failed`);
    const skipped = r.skipped.map(s => `${s.path}: ${s.why}`).join('; ');
    log(`run: cloned ${r.done.join(', ') || 'nothing'} into ${wt}${skipped ? ` (skipped ${skipped})` : ''}${r.failed.length ? ` (failed ${r.failed.join(', ')})` : ''}`);
    return r.done;
  } catch (e: any) {
    console.error(`warning: cloning into ${wt} failed: ${e.message}`);
    return [];
  }
}

function startWorker(p: Project, name: string, kind: Kind, task: string, extra: { pair?: string; base: string; prHead?: string; parent?: string; model?: string; topic?: string; routine?: string }, from?: string, stacked = false) {
  const branch = `orch/${name}`;
  const wt = herdr('worktree', 'create', '--cwd', p.path, '--branch', branch, ...(from ? ['--base', from] : []), '--label', name, '--no-focus');
  if (wt.error) die(`worktree create failed: ${wt.error.message}`);
  const pane = wt.result.root_pane.pane_id, workspace = wt.result.workspace.workspace_id, path = wt.result.worktree.path;
  const cloned = cloneInto(p, path);

  let started = herdr('agent', 'start', name, '--kind', kind, '--pane', pane, '--timeout', '60000', ...withReviewDeadline(kind, modelArgs(kind, extra.model)));
  const screen = spawnSync('herdr', ['agent', 'read', name, '--source', 'visible'], { encoding: 'utf8' }).stdout;
  // The worktree is a fresh folder orch just created, so its folder trust prompt is answered.
  if (started.error?.code === 'agent_not_ready') for (const key of trustKeys(screen) ?? []) herdr('agent', 'send-keys', name, key);
  if (!started.error || isTrustDialog(screen)) started = waitReady(name);
  const rec: Worker = {
    name, kind, ...extra, repo: p.repo, repoPath: p.path, task, branch, worktree: path, workspace, pane,
    sid: herdr('agent', 'get', name).result?.agent?.agent_session?.value ?? '', started: stamp(), status: 'running',
    ...cloned.length ? { cloned } : {}, ...briefSteps(task),
  };
  saveWorkers([...loadWorkers(), rec]);
  if (started.error) {
    log(`run ${name} on ${p.repo}: started but not ready (${started.error.code}), pane ${pane}. Needs a decision.`);
    die(`worker ${name} is not ready (${started.error.code}); read pane ${pane} and file a decision`);
  }
  const brief = join(root, 'briefs', `${name}.md`);
  mkdirSync(join(root, 'briefs'), { recursive: true });
  writeFileSync(brief, potetoLine(rec, potetoSkill()) + workerBrief(task, p, rec, !extra.prHead && !stacked, root));
  nudge(name);
  const prompt = workerPrompt(brief);
  let sent = trySubmit(name, prompt);
  // One fresh start when the first prompt did not land: idea-28 and idea-25-2 sat idle for hours with it garbled.
  if ('failed' in sent && kind !== 'codex') {
    log(`run ${name}: first prompt did not land (${sent.failed}); restarting the agent in ${pane} and sending it again`);
    const again = relaunch(name, kind, pane, extra.model);
    if (!again.error) {
      saveWorkers(loadWorkers().map(w => w.name === name && w.status === 'running' ? { ...w, sid: herdr('agent', 'get', name).result?.agent?.agent_session?.value ?? w.sid } : w));
      nudge(name);
      sent = trySubmit(name, prompt);
    }
  }
  if ('failed' in sent) {
    log(`run ${name} on ${p.repo}: the brief never reached the agent (${sent.failed}), pane ${pane}. Needs a decision.`);
    die(`worker ${name} never got its brief: ${sent.failed}. Read pane ${pane}, then clean up and run it again.`);
  }
  const status = sent.status;
  saveWorkers(loadWorkers().map(w => w.name === name && w.status === 'running' ? { ...w, prompted: stamp() } : w));
  log(`run ${name} (${kind}${extra.pair ? `, pair ${extra.pair}` : ''}) on ${p.repo} (${branch}, pane ${pane}): ${task.slice(0, 120)}`);
  console.log(`${name} (${kind}) ${status} in ${pane}, worktree ${path}`);
}

// The task's numbered steps, or those of the first markdown file it points at ("Read /…/x-task.md and do what it says").
function briefSteps(task: string): { steps?: string[] } {
  let steps = parseSteps(task);
  for (const f of task.match(/\/[^\s"'`]+\.md\b/g) ?? []) {
    if (steps.length) break;
    try { steps = parseSteps(readFileSync(f, 'utf8')); } catch { /* not there */ }
  }
  return steps.length ? { steps } : {};
}

// orch progress <step> "<line>" [--eta 10m] [--worker <name>]: a worker ticks its step. The worker is the running one
// whose worktree holds the folder it ran from (npm keeps that in INIT_CWD). Each worker appends to its own
// progress/<name>.jsonl, so no two writers share a file.
function progress(args: string[]) {
  const at = args.indexOf('--worker');
  const named = at >= 0 ? args[at + 1] : undefined;
  const mark = parseMark(args.filter((_, i) => at < 0 || (i !== at && i !== at + 1)), new Date().toISOString());
  if (typeof mark === 'string') die(mark);
  const cwd = process.env.INIT_CWD || process.cwd();
  const running = loadWorkers().filter(w => w.status === 'running');
  const w = named ? running.find(x => x.name === named) : running.find(x => cwd === x.worktree || inside(cwd, x.worktree));
  if (!w) die(named ? `no running worker ${named}` : `no running worker has its worktree at ${cwd}; pass --worker <name>`);
  mkdirSync(join(root, 'progress'), { recursive: true });
  appendFileSync(join(root, 'progress', `${w!.name}.jsonl`), `${JSON.stringify(mark)}\n`);
  const steps = w!.steps ?? [];
  const n = /^\d+$/.test(mark.step) ? Number(mark.step) : 0;
  console.log(`${w!.name}: ${n && steps.length ? `step ${n} of ${steps.length}${steps[n - 1] ? ` (${steps[n - 1]})` : ''}` : mark.step}: ${mark.text}${mark.eta ? `, about ${mark.eta} min` : ''}`);
}

// Why orch must not type into this agent now (canSteer), from its live state and what sits in its input box.
function steerBlocker(a: Live | undefined): string | null {
  let draft = '';
  if (a) {
    const r = spawnSync('herdr', ['agent', 'read', a.pane_id, '--source', 'visible', '--ansi'], { encoding: 'utf8' });
    // Can't see the input box: assume someone is typing rather than risk typing over them.
    const d = r.status === 0 && r.stdout?.trim() ? inputDraft(r.stdout) : null;
    draft = d ?? '(no input box visible)';
  }
  return canSteer(a, draft);
}

function steer([target, ...rest]: string[]) {
  const text = rest.join(' ').trim();
  if (!target || !text) die('usage: orch steer <name|pane> <text>');
  const a = findLive(live(), target);
  const blocker = steerBlocker(a);
  if (blocker) die(`not sent: ${blocker}`);
  const status = submit(a!.pane_id, text);
  log(`steer ${a!.name ?? a!.pane_id}: ${text.slice(0, 160)}`);
  console.log(`sent to ${a!.name ?? a!.pane_id}, now ${status}`);
}

// Runs the repo's gates in the worker's worktree and, on a pass, makes the worker's one local commit.
// Art-only branches (D-art, Lucas 24.11., rule 4) gate on the repo's own art:gate plus typecheck instead of the full set.
export const ART_GATES = ['npm run art:gate', 'npm run typecheck'];

function runGates(w: Worker, title?: string, art = false): { passed: boolean; report: string } {
  const proj = projectOf(w);
  if (art && !(() => { try { return JSON.parse(readFileSync(join(w.worktree, 'package.json'), 'utf8')).scripts?.['art:gate']; } catch { return false; } })()) die(`gates --art: ${w.repo} has no art:gate script`);
  const p = art ? { ...proj, gates: ART_GATES } : proj;
  const lines: string[] = [];
  let failed = 0;
  if (!p.gates.length) lines.push(`no gates registered for ${w.repo}; the worker's own report is all there is`);
  // D-56: a worker that touched a secret path fails, whatever its tests say.
  const secret = SECRET_PATHS[w.repo] ?? [];
  if (secret.length) {
    const tx = readdirSync(join(homedir(), '.claude', 'projects')).map(d => join(homedir(), '.claude', 'projects', d, `${w.sid}.jsonl`)).find(f => w.sid && existsSync(f));
    const mentions = secretMentions(transcriptLines(tx), secret);
    if (mentions.length) lines.push(`WARN worker wrote code naming ${secret.join(', ')}: orch reads each before shipping (a guard is fine, a loader is a D-56 touch)`, ...mentions.slice(0, 5));
    const found = [...secretTouches(transcriptLines(tx), secret),
      ...git(w.worktree, 'diff', '--name-only', 'HEAD').split('\n').concat(git(w.worktree, 'ls-files', '--others', '--exclude-standard').split('\n')).filter(f => secret.some(s => f.startsWith(s)))];
    // Hits orch already read and accepted (accept-touches) stay in the transcript; they warn instead of failing again.
    const accepted = new Set((JSON.parse(read('accepted-touches.json', '{}')) as Record<string, string[]>)[w.name] ?? []);
    const touches = found.filter(t => !accepted.has(t));
    if (found.length > touches.length) lines.push(`WARN ${found.length - touches.length} ${secret.join(', ')} hit(s) accepted earlier by orch (accepted-touches.json)`);
    if (!tx) lines.push(`WARN no transcript found for ${w.name} (${w.sid}); secret-path check covered the diff only`);
    if (touches.length) { failed++; lines.push(`FAIL worker touched ${secret.join(', ')} (D-56): tell Lucas, rotate the Admin 2 session if a value could have leaked`, ...touches.slice(0, 5)); }
    else lines.push(`PASS no touch of ${secret.join(', ')}`);
  }
  for (const g of p.gates) {
    // 30 min: evrloot's art:gate runs ~56 test files plus the citizen e2e and passed 15 min under swap (26.11.).
    // Through scripts/heavy-run, so a gate takes a slot in the same queue as the workers' heavy test and cut runs
    // instead of doubling up on them (load 57 on 3.12.); the queue wait gets its own hour on top of the gate's time.
    const heavy = join(root, 'scripts', 'heavy-run');
    // Gates run on this Mac with the data folder, so data-backed checks must not pass as "unverified" (evrloot 3.12.).
    const env = { ...process.env, EVR_DATA_REQUIRED: '1' };
    const r = existsSync(heavy)
      ? spawnSync(heavy, [`gate-${w.name}`, '--', '/bin/bash', '-lc', g], { cwd: w.worktree, encoding: 'utf8', env, timeout: GATE_TIMEOUT_MS + 60 * 60_000 })
      : spawnSync('/bin/bash', ['-lc', g], { cwd: w.worktree, encoding: 'utf8', env, timeout: GATE_TIMEOUT_MS });
    const ok = r.status === 0;
    if (!ok) failed++;
    lines.push(`${ok ? 'PASS' : 'FAIL'} ${g}${r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? ` (killed after ${GATE_TIMEOUT_MS / 60_000} min, no verdict)` : ''}`);
    if (!ok) {
      const output = (r.stdout ?? '') + (r.stderr ?? '');
      const named = failingTests(output);
      if (named.length) lines.push(`failing tests (${named.length}${named.length === 20 ? '+' : ''}):`, ...named.map(n => `  - ${n}`));
      lines.push(output.trim().split('\n').slice(-15).join('\n'));
    }
  }
  if (!failed && git(w.worktree, 'status', '--porcelain').trim()) {
    git(w.worktree, 'add', '-A');
    git(w.worktree, 'commit', '-q', '-m', `${(title ?? w.task.split('\n')[0]).slice(0, 72)}\n\nWritten by ${w.kind ?? 'claude'} worker ${w.name}, committed by orch after the gates passed.`);
    lines.push(`committed: ${git(w.worktree, 'log', '--oneline', '-1').trim()}`);
  }
  log(`gates ${w.name}: ${failed ? `${failed} failed` : p.gates.length ? 'all passed' : 'none registered'}`);
  return { passed: !failed, report: lines.join('\n') };
}

// gates <worker> [--art] [-m "<commit title>"]: reused workers keep their first brief, so name the round. --art runs
// ART_GATES for an art-only branch; art:gate itself fails a branch that holds code.
function gates([name, ...args]: string[]) {
  const m = args.indexOf('-m');
  const r = runGates(worker(name), m >= 0 ? args[m + 1] : undefined, args.includes('--art'));
  console.log(r.report);
  process.exit(r.passed ? 0 : 1);
}

const GATE_TIMEOUT_MS = 30 * 60_000;

// accept-touches <worker> "<why>": orch read every current D-56 hit of this worker and found no access; later gates skip exactly these.
function acceptTouches([name, why]: string[]) {
  if (!why) throw new Error('accept-touches <worker> "<why: what orch read and why it is no access>"');
  const w = worker(name);
  const secret = SECRET_PATHS[w.repo] ?? [];
  const tx = readdirSync(join(homedir(), '.claude', 'projects')).map(d => join(homedir(), '.claude', 'projects', d, `${w.sid}.jsonl`)).find(f => w.sid && existsSync(f));
  const hits = secretTouches(transcriptLines(tx), secret);
  const all = JSON.parse(read('accepted-touches.json', '{}')) as Record<string, string[]>;
  all[w.name] = [...new Set([...(all[w.name] ?? []), ...hits])];
  writeFileSync(join(root, 'accepted-touches.json'), JSON.stringify(all, null, 2) + '\n');
  log(`accept-touches ${w.name}: ${hits.length} D-56 hit(s) accepted: ${why}`);
  console.log(`${hits.length} hit(s) accepted for ${w.name}:\n${hits.join('\n')}`);
}

// cleanup <name> [--abandon] [--keep <path>]...: --keep copies a gitignored path to saved/<name>-<stamp>/ before the worktree goes.
function cleanup([name, ...args]: string[]) {
  const w = worker(name);
  const flags = cleanupFlags(args);
  if (typeof flags === 'string') return die(flags);
  const { abandon } = flags;
  let kept: string[] = [];
  // A fresh folder per cleanup, so a rerun never overwrites an earlier backup.
  const saved = join(root, 'saved', `${name}-${stamp().replace(/[-:]/g, '').replace(' ', '-')}`);
  if (existsSync(w.worktree)) {
    const top = realpathSync(w.worktree);
    kept = flags.kept.map(k => {
      const p = resolve(w.worktree, k);
      if (!present(p)) return die(`not cleaned: --keep ${k} does not exist in ${w.worktree}`);
      // The parent's real path plus the leaf's own name: a kept symlink keeps its name and is copied as the file it points to.
      return keepTarget(top, join(realpathSync(dirname(p)), basename(p))) ?? die(`not cleaned: --keep ${k} is not a path inside ${w.worktree}`);
    });
    // What run cloned in and the repo's scratch paths (test captures, projects.md) go with the worktree: saved/ grew to
    // 8 GB of them by 2026-11-19. A configured clone path run did not clone is the worker's own and still refuses, and so
    // does a scratch exception (`!path`) that exists.
    const proj = projectOf(w);
    const unsaved = unsavedIgnored(git(w.worktree, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'), kept,
      [...w.cloned ?? [], ...proj.scratch ?? []], proj.scratchKeep, rel => present(join(w.worktree, rel)), rel => isLink(join(w.worktree, rel)));
    const blocker = cleanupBlocker(
      git(w.worktree, 'status', '--porcelain'),
      git(w.worktree, 'rev-list', '--oneline', w.branch, '--not', `--exclude=${w.branch}`, '--branches', '--remotes'),
      unsaved);
    if (blocker && !abandon) die(`not cleaned: ${blocker}\n${blocker.startsWith('gitignored')
      ? `Copy them out, or rerun with --keep <path> for each to save it to ${saved}/.`
      : 'File a decision; after the user agrees, rerun with --abandon.'}`);
    for (const k of kept) {
      // A dangling symlink has nothing to copy through, so it is saved as the link itself (cpSync refuses one).
      try { if (existsSync(join(top, k))) cpSync(join(top, k), join(saved, k), { recursive: true, dereference: true, force: false, errorOnExist: true });
      else { mkdirSync(dirname(join(saved, k)), { recursive: true }); symlinkSync(readlinkSync(join(top, k)), join(saved, k)); } }
      catch (e: any) { die(`not cleaned: copying ${k} to ${saved} failed, worktree left as it was: ${e.message}`); }
    }
  }
  if (findLive(live(), w.pane)) herdr('pane', 'close', w.pane);
  if (existsSync(w.worktree)) {
    const r = herdr('worktree', 'remove', '--workspace', w.workspace, ...(abandon ? ['--force'] : []));
    if (r.error) git(w.worktree, 'worktree', 'remove', ...(abandon ? ['--force'] : []), w.worktree);
  }
  // A worker's local stack and scratch folder die with it. Docker being down is not an error.
  const ls = spawnSync('docker', ['compose', 'ls', '-a', '--format', 'json'], { encoding: 'utf8', timeout: 20_000 });
  let stacks: string[] = [];
  try { stacks = ls.status === 0 ? workerComposeProjects(w, JSON.parse(ls.stdout || '[]')) : []; } catch {}
  const downed = stacks.filter(s => spawnSync('docker', ['compose', '-p', s, 'down', '-v'], { cwd: homedir(), encoding: 'utf8', timeout: 120_000 }).status === 0);
  const scratch = scratchDir(CLAUDE_TMP, w.worktree);
  const hadScratch = existsSync(scratch);
  rmSync(scratch, { recursive: true, force: true });
  // Its step marks go with it, so a later worker under the same name starts with none (the cockpit also skips marks
  // older than a worker's start).
  rmSync(join(root, 'progress', `${name}.jsonl`), { force: true });
  saveWorkers(loadWorkers().map(x => x.name === name && x.status === 'running' ? { ...x, status: 'closed' } : x));
  const extra = [kept.length ? `${kept.join(', ')} saved to ${saved}` : '', downed.length ? `compose ${downed.join(', ')} down -v` : '', hadScratch ? 'scratch folder deleted' : ''].filter(Boolean).join(', ');
  log(`cleanup ${name}${abandon ? ' (abandoned, the user decided)' : ''}: pane ${w.pane} closed, worktree removed${extra ? `, ${extra}` : ''}, branch ${w.branch} kept`);
  console.log(`${name} cleaned up${extra ? ` (${extra})` : ''}; branch ${w.branch} kept`);
  // The worker's killed browsers leave Chrome code-sign clones (src/disk.ts); sweep them now, not at the next hourly pass.
  void sweepChromeClones().then(r => { if (r.removed) { log(`cleanup ${name}: ${cloneLine(r.removed, r.kb)}`); console.log(cloneLine(r.removed, r.kb)); } }).catch(() => {});
}

// Files a worker's branch would change if merged into the default branch now, plus uncommitted and untracked ones.
// Measured against the merge result, not the merge-base: what already landed (a squash-merged parent) does not count.
function touched(w: Worker, base: string): string[] {
  const out = (...a: string[]) => { const r = spawnSync('git', ['-C', w.worktree, ...a], { encoding: 'utf8' }); return r.status === 0 || r.status === 1 ? r.stdout.trim() : ''; };
  // Line one is the merged tree; on a conflict the conflicted paths follow, up to a blank line. They count as touched too.
  const [merged, ...rest] = out('merge-tree', '--write-tree', '--name-only', base, 'HEAD').split('\n');
  if (!merged) return [];
  const conflicted = rest.slice(0, rest.indexOf('') < 0 ? rest.length : rest.indexOf('')).join('\n');
  return [...new Set([out('diff', '--name-only', base, merged), conflicted, out('diff', '--name-only', 'HEAD'), out('ls-files', '--others', '--exclude-standard')]
    .join('\n').split('\n').filter(Boolean))];
}


// overlap [<repo>]: pairs of running workers on one repo that change the same files.
// --new (the watcher, every 10 minutes): only pairs not reported before, or that gained files, as OVERLAP lines.
function overlap(args: string[]) {
  const fresh = args.includes('--new');
  const repoArg = args.find(a => a !== '--new');
  const only = repoArg ? project(repoArg).repo : undefined;
  const byRepo = new Map<string, Worker[]>();
  for (const w of loadWorkers()) {
    if (w.status !== 'running' || !existsSync(w.worktree) || (only && w.repo !== only)) continue;
    byRepo.set(w.repo, [...(byRepo.get(w.repo) ?? []), w]);
  }
  // A repo whose fetch fails is skipped with an error line; the others are still checked.
  const failed = new Set<string>();
  const found = [...byRepo].filter(([, ws]) => ws.length > 1).flatMap(([repo, ws]) => {
    const path = projectOf(ws[0]).path;
    if (!ok(path, 'fetch', '-q', 'origin')) { failed.add(repo); console.log(`OVERLAP error: ${repo}: git fetch origin failed in ${path}; skipped`); return []; }
    const base = defaultRef(path, false, m => console.log(`OVERLAP warning: ${repo}: ${m}`));
    if (!base) { failed.add(repo); console.log(`OVERLAP error: ${repo}: no default branch to compare against; skipped`); return []; }
    // A squash merge leaves no trace in git history, so a merged worker is found by its PR. A gh failure is said, and the
    // worker is still checked.
    const open = ws.filter(w => {
      const m = mergedHeads(path, w.prHead ?? w.branch);
      if ('error' in m) { console.log(`OVERLAP error: ${repo}: gh pr list for ${w.name} failed: ${m.error}`); return true; }
      return !isMerged(w.worktree, 'HEAD', m.heads);
    });
    return overlaps(repo, open.map((w): Touch => ({ name: w.name, started: w.started, files: touched(w, base), pair: w.pair, parent: w.parent })));
  });
  if (fresh) {
    const file = join(root, 'overlap.json');
    const r = newOverlaps(found, JSON.parse(read('overlap.json', '{}')) as OverlapSeen, repo => !failed.has(repo) && (!only || repo === only));
    writeFileSync(file, JSON.stringify(r.seen, null, 2) + '\n');
    for (const l of r.lines) console.log(l);
    return;
  }
  console.log(found.length ? found.map(overlapLine).join('\n') : 'no overlap');
}

function workers() {
  const agents = live();
  const ws = loadWorkers().filter(w => w.status === 'running');
  console.log(`${ws.length}/${cap()} workers`);
  for (const w of ws) console.log(`${w.name} [${w.pane}] ${findLive(agents, w.pane)?.agent_status ?? 'gone'} on ${w.repo}: ${w.task.slice(0, 80)}`);
}

function cont([project]: string[]) {
  if (!project) die('usage: orch continue <project>');
  const plan = parsePlan(read(`plans/${project}.md`) || die(`no plans/${project}.md`));
  const ws = loadWorkers();
  const mine = ws.filter(w => w.status === 'running' && w.repo === project);
  console.log(`# ${plan.project}\nGoal: ${plan.goal}\nMilestone: ${plan.milestone}`);
  for (const s of ['running', 'blocked', 'open', 'done'] as const)
    console.log(`${s}: ${plan.tasks.filter(t => t.state === s).map(t => t.slug).join(', ') || '-'}`);
  console.log(`workers on ${project}: ${mine.map(w => w.name).join(', ') || '-'}`);
  console.log(`dispatch next: ${nextTasks(plan, ws, cap()).map(t => t.slug).join(', ') || 'nothing (cap reached or no open tasks)'}`);
}

function restore() {
  const now = Date.now();
  const feed: FeedEvent[] = [2, 1, 0].map(o => new Date(now - o * 864e5).toLocaleDateString('sv-SE'))
    .flatMap(d => read(`feed/${d}.jsonl`).split('\n'))
    .flatMap(l => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
  const liveSids = new Set(live().map(a => a.agent_session?.value ?? ''));
  const names: Record<string, { name: string }> = JSON.parse(read('sessions.json', '{}'));
  const lost = restoreList(feed, liveSids, new Date(now - 48 * 36e5).toISOString())
    .filter(l => !l.cwd.includes('/.herdr/worktrees/') || loadWorkers().some(w => w.sid === l.sid && w.status === 'running'));
  if (!lost.length) return console.log('nothing to restore');
  // A lead comes back through lead start: its own workspace, the same conversation, its watcher re-armed.
  const leads = Object.keys(LEADS).map(leadRecord).filter((r): r is LeadRecord => r?.status === 'running');
  for (const l of lost) {
    const lead = leads.find(r => r.sid === l.sid);
    if (lead) { console.log(`${leadAgent(lead.name)} (lead, last ${l.lastTs.slice(0, 16)}): npm run -s orch -- lead start ${lead.name}`); continue; }
    console.log(`${names[l.sid]?.name ?? l.sid.slice(0, 8)} (${l.kind}, last ${l.lastTs.slice(0, 16)}): cd ${l.cwd} && ${resumeCommand(l)}${l.asked ? `\n  was asked: ${l.asked.slice(0, 100)}` : ''}`);
  }
}

// lead start|stop|status <name>: a long-running session that runs one area (src/lead.ts, the orch-lead skill), in its
// own herdr workspace with cwd in orch's folder so every orch command and skill works there.
const leadFile = (name: string) => join(root, 'leads', `${name}.json`);
function leadRecord(name: string): LeadRecord | undefined {
  try { return JSON.parse(readFileSync(leadFile(name), 'utf8')); } catch { return undefined; }
}

// herdr reuses workspace ids after a server restart, so a recorded id is closed only while it still carries the lead's label.
function closeLeadWorkspace(id: string, agent: string) {
  const label = herdr('workspace', 'get', id).result?.workspace?.label;
  if (label === agent) herdr('workspace', 'close', id);
  else if (label) console.error(`left workspace ${id} open: it is ${label}, not ${agent}`);
}

function lead([sub, name]: string[]) {
  const usage = `usage: orch lead start|stop|status <${Object.keys(LEADS).join('|')}>`;
  if (!name || !LEADS[name]) die(usage);
  const agent = leadAgent(name);
  const save = (r: LeadRecord) => { mkdirSync(join(root, 'leads'), { recursive: true }); writeFileSync(leadFile(name), JSON.stringify(r, null, 2) + '\n'); };
  const la = live().find(x => x.name === agent);
  // A live lead's ids come from herdr: its session id, pane and workspace in the record follow it, so the beat's session
  // id is compared against the session that really runs.
  let rec = leadRecord(name);
  if (rec && la && (sub === 'status' || sub === 'start')) {
    const now = { ...rec, workspace: la.workspace_id ?? rec.workspace, pane: la.pane_id, sid: la.agent_session?.value || rec.sid };
    if (JSON.stringify(now) !== JSON.stringify(rec)) save(rec = now);
  }
  const leadPane = () => { const r = spawnSync('herdr', ['agent', 'get', agent], { encoding: 'utf8', timeout: 10_000 }); return parsePane(r.stdout || r.stderr || ''); };
  const watcherUp = () => leadUp(readBeat(root, name), leadRecord(name), Date.now(), leadPane);
  if (sub === 'status') {
    const beat = readBeat(root, name);
    return console.log(`${agent}: ${la ? `${la.agent_status} in ${la.pane_id}` : 'no live session'}, watcher ${watcherUp() ? 'up' : 'down'}`
      + `${beat ? ` (beat ${Math.round((Date.now() - beat.ms) / 1000)} s ago${rec && beat.sid !== rec.sid ? `, from another session ${beat.sid.slice(0, 8)}` : ''})` : ''}`
      + `, record ${rec ? `${rec.status} since ${rec.started}` : 'none'}`);
  }
  if (sub === 'stop') {
    const workspace = la?.workspace_id ?? rec?.workspace;
    if (workspace) closeLeadWorkspace(workspace, agent);
    // Its watcher counts as down at once, so orch's watcher takes its lines from the next one on.
    rmSync(join(root, 'leads', `${name}.beat`), { force: true });
    if (rec) save({ ...rec, status: 'stopped' });
    log(`lead stop ${name}${workspace ? ` (workspace ${workspace})` : ''}`);
    console.log(`${agent} stopped; orch's watcher handles its lines. Waiting on orch now:`);
    // What the lead had not handled: its waiting ideas, then its unread inbox (lines the ideas already show skipped).
    const ws = loadWorkers();
    const ideas = pendingLines(loadIdeas(root)).filter(l => ownerOf(l, n => ws.find(w => w.name === n && w.status === 'running')?.repo) === name);
    for (const l of ideas) console.log(l);
    readInbox(root, name, l => { if (!ideas.includes(l)) console.log(l); });
    return;
  }
  if (sub !== 'start') die(usage);
  // Idempotent: a live lead is not started twice; one whose watcher stopped beating is told to re-arm it, under the
  // same rules as steer (never over a draft or a dialog).
  if (la) {
    if (rec?.status !== 'running') save(rec = { name, workspace: la.workspace_id ?? '', pane: la.pane_id, sid: la.agent_session?.value ?? '', started: stamp(), ...rec, status: 'running' });
    if (watcherUp()) return console.log(`${agent} already runs in ${la.pane_id}`);
    const blocker = steerBlocker(la);
    if (blocker) die(`${agent} runs in ${la.pane_id} but its watcher is down; re-arm prompt not sent: ${blocker}`);
    const status = submit(agent, leadPrompt(name, true));
    log(`lead start ${name}: live in ${la.pane_id} but its watcher was down; told it to re-arm`);
    return console.log(`${agent} already runs in ${la.pane_id}; its watcher was down, re-arm prompt ${status}`);
  }
  // A workspace left from a lead whose agent quit goes; the lead always starts in a fresh one.
  if (rec?.workspace) closeLeadWorkspace(rec.workspace, agent);
  const ws = herdr('workspace', 'create', '--cwd', root, '--label', agent, '--no-focus');
  if (ws.error) die(`workspace create failed: ${ws.error.message}`);
  const workspace: string = ws.result.workspace.workspace_id, pane: string = ws.result.root_pane.pane_id;
  // Remote Control like orch's own session, so its pushes reach Lucas's phone; --resume keeps the session id.
  const resume = rec?.sid ? ['--resume', rec.sid] : [];
  let started = herdr('agent', 'start', agent, '--kind', 'claude', '--pane', pane, '--timeout', '60000', '--', '-n', agent, '--remote-control', agent, ...resume);
  if (!started.error) started = waitReady(agent);
  const sid = () => herdr('agent', 'get', agent).result?.agent?.agent_session?.value || rec?.sid || '';
  save({ name, workspace, pane, sid: sid(), started: stamp(), status: 'running' });
  if (started.error) {
    log(`lead start ${name}: not ready (${started.error.code}), pane ${pane}. Needs a decision.`);
    die(`${agent} is not ready (${started.error.code}); read pane ${pane}`);
  }
  nudge(agent);
  const status = submit(agent, leadPrompt(name, resume.length > 0));
  // A fresh session's id shows up with its first turn; until the record has it, the lead's beat matches no session and
  // orch keeps its lines. Waited for up to 30 s; orch's watcher fills it in later if it is still empty.
  let id = herdr('agent', 'get', agent).result?.agent?.agent_session?.value ?? '';
  for (let i = 0; i < 30 && !id; i++) { spawnSync('sleep', ['1']); id = herdr('agent', 'get', agent).result?.agent?.agent_session?.value ?? ''; }
  save({ name, workspace, pane, sid: id || rec?.sid || '', started: stamp(), status: 'running' });
  if (!id) console.error(`${agent}: no session id from herdr after 30 s; orch's watcher fills it in once herdr has it`);
  log(`lead start ${name} (${resume.length ? `resumed ${rec!.sid.slice(0, 8)}` : 'fresh'}) in ${pane}, workspace ${workspace}`);
  console.log(`${agent} ${status} in ${pane}${resume.length ? ', resumed' : ''}`);
}

// decision new "<question>" [--session "<name (workspace, pane)>"]: claims the next D-NN by creating its file, so orch and
// the leads never write the same number. Prints the path; fill in the rest with an edit.
function decision([sub, ...all]: string[]) {
  const flag = (name: string) => { const i = all.indexOf(name); if (i < 0) return ''; const v = all[i + 1] ?? ''; all.splice(i, 2); return v; };
  const session = flag('--session'), topic = flag('--topic');
  const question = all.join(' ').trim();
  if (sub !== 'new' || !question) die('usage: orch decision new "<question>" [--session "<name> (<workspace>, <pane>)"] [--topic <topic id>]');
  const dir = join(root, 'decisions');
  for (;;) {
    const n = nextDecisionNumber(readdirSync(dir));
    const file = join(dir, `D-${String(n).padStart(2, '0')}.md`);
    try { writeFileSync(file, decisionSkeleton(n, question, session, stamp(), topic), { flag: 'wx' }); }
    catch (e: any) { if (e.code === 'EEXIST') continue; throw e; }
    log(`decision new D-${String(n).padStart(2, '0')}: ${question.slice(0, 120)}`);
    return console.log(file);
  }
}

// The seats' last numbers, as the watcher read them; nothing is fetched for the brief.
function briefSeats() {
  const accounts = loadAccounts(root);
  if (!accounts.length) return undefined;
  const active = activeName(accounts);
  return statusLines(accounts, active, loadSeats(root), expiries(accounts, active), Date.now());
}

function brief() {
  const now = Date.now();
  const days = [1, 0].map(o => new Date(now - o * 864e5).toLocaleDateString('sv-SE'));
  const feed: FeedEvent[] = days.flatMap(d => read(`feed/${d}.jsonl`).split('\n'))
    .flatMap(l => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
  const dir = (d: string) => existsSync(join(root, d)) ? readdirSync(join(root, d)).filter(f => f.endsWith('.md')) : [];
  console.log(buildBrief({
    date: days[1], feed, since: new Date(now - 14 * 36e5).toISOString(),
    names: JSON.parse(read('sessions.json', '{}')),
    decisions: dir('decisions').filter(f => /^D-\d+\.md$/.test(f)).map(f => parseDecision(read(`decisions/${f}`))),
    plans: dir('plans').filter(f => f !== 'README.md').map(f => parsePlan(read(`plans/${f}`))),
    learned: dir('learned').flatMap(f => parseLearned(read(`learned/${f}`)).map(l => ({ ...l, id: `${f.replace('.md', '')}/${l.id}` }))),
    workers: loadWorkers(),
    ideas: pendingLines(loadIdeas(root)),
    accounts: briefSeats(),
  }));
}


// Runs a model headless and resolves with its stdout; never rejects, failures come back as text.
const headless = (cmd: string, args: string[], input: string, cwd: string) => new Promise<{ ok: boolean; out: string }>(res => {
  const c = spawn(cmd, args, { cwd, env: { ...process.env, ORCH_DIR: '/nonexistent' } });
  let out = '', err = '';
  c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d);
  const t = setTimeout(() => c.kill(), 20 * 60_000);
  c.on('error', e => { clearTimeout(t); res({ ok: false, out: e.message }); });
  c.on('close', code => { clearTimeout(t); res({ ok: code === 0, out: code === 0 ? out : `${out}\n${err}`.trim() }); });
  c.stdin.end(input);
});

// Same diff, same prompt, Claude and Codex in parallel on a throwaway checkout; findings matched across models.
// Generated code is never reviewed; --only narrows a large change to one part.
const NOT_REVIEWED = [':(exclude)**/generated/**', ':(exclude)**/mocks/**', ':(exclude)**/package-lock.json'];

async function bimodel(p: Project, base: string, sha: string, label: string, only: string[] = []): Promise<{ m: Merged; out: string; file: string; diffLines: number }> {
  const mb = git(p.path, 'merge-base', base, sha).trim();
  const diff = git(p.path, 'diff', '--no-color', '--no-ext-diff', `${mb}..${sha}`, '--', ...(only.length ? only : ['.']), ...NOT_REVIEWED);
  if (!diff.trim()) die(`no changes between ${base} and ${label}`);
  if (diff.length > 400_000) die(`diff is ${Math.round(diff.length / 1000)} KB; review it in parts with --base or --only <path>`);
  const diffLines = diff.split('\n').filter(l => /^[+-](?![+-])/.test(l)).length;

  const wt = mkdtempSync(join(tmpdir(), `orch-review-${p.repo}-`));
  git(p.path, 'worktree', 'add', '-q', '--detach', wt, sha);
  const prompt = reviewPrompt({ repo: p.repo, base, head: label, diff });
  const schema = join(wt, '.orch-review-schema.json'), last = join(wt, '.orch-review-codex.txt');
  writeFileSync(schema, JSON.stringify(FINDINGS_SCHEMA));
  const notes: string[] = [];
  try {
    const [c, x] = await Promise.all([
      // After a long tool loop Claude's last message can be empty, so ask for schema-checked output instead of text.
      headless('claude', ['-p', '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob', '--no-session-persistence', '--output-format', 'json', '--json-schema', JSON.stringify(FINDINGS_SCHEMA)], prompt, wt)
        .then(r => { try { const j = JSON.parse(r.out); return j.structured_output ? { ok: true, out: JSON.stringify(j.structured_output) } : { ok: false, out: j.result || r.out }; } catch { return r; } }),
      headless('codex', ['exec', '--disable', 'hooks', '-c', 'model_reasoning_effort="high"', '--sandbox', 'read-only', '--ephemeral', '--output-schema', schema, '-o', last, '-C', wt, '-'], prompt, wt)
        .then(r => { try { return r.ok ? { ok: true, out: readFileSync(last, 'utf8') } : r; } catch { return { ok: false, out: 'no last message written' }; } }),
    ]);
    const take = (name: string, r: { ok: boolean; out: string }): Finding[] => {
      const fs = r.ok ? parseFindings(r.out) : null;
      if (!fs) notes.push(`${name} gave no usable findings: ${r.out.replace(/\s+/g, ' ').slice(-300)}`);
      return fs ?? [];
    };
    const m = mergeFindings(take('Claude', c), take('Codex', x));
    const date = new Date().toLocaleDateString('sv-SE');
    const out = renderReview({ repo: p.repo, base, head: label, date, m, notes });
    mkdirSync(join(root, 'reviews'), { recursive: true });
    const file = join('reviews', `${date}-${p.repo}-${label.replace(/[^a-z0-9-]+/gi, '').slice(0, 30) || sha.slice(0, 8)}.md`);
    writeFileSync(join(root, file), out);
    log(`review ${p.repo} ${label}: ${m.both.length} agreed, ${m.claudeOnly.length} Claude only, ${m.codexOnly.length} Codex only -> ${file}`);
    return { m, out, file, diffLines };
  } finally {
    spawnSync('git', ['-C', p.path, 'worktree', 'remove', '--force', wt]);
  }
}

async function review([repoArg, target, ...rest]: string[]) {
  if (!repoArg || !target) die('usage: orch review <repo> <#pr|branch|sha> [--base <ref>] [--only <path>]...');
  const only = rest.flatMap((a, i) => rest[i - 1] === '--only' ? [a] : []);
  const p = project(repoArg);
  let head = target, base = rest.includes('--base') ? rest[rest.indexOf('--base') + 1] ?? '' : '';
  // PR numbers are short; an all-digit short commit hash (7+ chars) is a commit, not a PR.
  const pr = target.match(/^#?(\d{1,6})$/)?.[1];
  if (pr) {
    const r = spawnSync('gh', ['pr', 'view', pr, '--json', 'headRefOid,baseRefName'], { cwd: p.path, encoding: 'utf8' });
    if (r.status !== 0) die(`gh pr view ${pr} failed: ${r.stderr}`);
    const j = JSON.parse(r.stdout);
    git(p.path, 'fetch', '-q', 'origin', j.baseRefName, `pull/${pr}/head`);
    head = j.headRefOid; base ||= `origin/${j.baseRefName}`;
  }
  base ||= git(p.path, 'symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD').trim() || 'main';
  const part = only.length ? `-${only.join('-').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}` : '';
  const r = await bimodel(p, base, git(p.path, 'rev-parse', head).trim(), `${pr ? `pr${pr}` : /^[0-9a-f]{40}$/.test(head) ? head.slice(0, 8) : head}${part}`, only);
  console.log(r.out);
}

// A pair is done when both workers are: gates on each, a bimodel review of each, and the better one wins.
async function judge([slug]: string[]) {
  if (!slug) die('usage: orch judge <pair>');
  const pair = loadWorkers().filter(w => w.pair === slug && w.status === 'running');
  if (pair.length !== 2) die(`no running pair ${slug}`);
  const agents = live();
  const busy = pair.filter(w => !['idle', 'done'].includes(findLive(agents, w.pane)?.agent_status ?? ''));
  if (busy.length) die(`still working: ${busy.map(w => w.name).join(', ')}`);
  const p = projectOf(pair[0]);
  const cands: Candidate[] = [];
  const sections: string[] = [];
  for (const w of pair) {
    const g = runGates(w);
    const ahead = git(w.worktree, 'rev-list', '--count', `${w.base}..HEAD`).trim() !== '0';
    const r = ahead ? await bimodel(p, w.base!, git(w.worktree, 'rev-parse', 'HEAD').trim(), w.name) : null;
    const review = r?.m ?? { both: [], claudeOnly: [], codexOnly: [] };
    cands.push({ name: w.name, kind: w.kind ?? 'claude', gatesPassed: g.passed && ahead, diffLines: r?.diffLines ?? 0, review });
    sections.push(`## ${w.name} (${w.kind}, branch ${w.branch})\n${ahead ? '' : 'no commits on the branch\n'}${g.report}\n${r ? `review: ${r.file}, ${review.both.length} agreed, ${review.claudeOnly.length + review.codexOnly.length} single-model, ${r.diffLines} changed lines` : ''}`);
  }
  const v = pickWinner(cands);
  const out = `# judge ${slug}\n\nWinner: ${v.winner?.name ?? 'none'}. ${v.reason}.\n\n${sections.join('\n\n')}\n`;
  const file = join('reviews', `${new Date().toLocaleDateString('sv-SE')}-${p.repo}-${slug}-judge.md`);
  mkdirSync(join(root, 'reviews'), { recursive: true });
  writeFileSync(join(root, file), out);
  log(`judge ${slug}: ${v.winner?.name ?? 'no winner'} (${v.reason}) -> ${file}`);
  console.log(out);
}


// The PR routine. `prs` lists; `address` and `review` act. `push`, `open-pr`, `post-review` and `merge` are outward:
// each runs only when `## Autonomy` in local.md or policies.md switches it on, or with `--accepted D-NN` after the user accepted.
function allowed(action: Autonomous, args: string[]): string {
  const i = args.indexOf('--accepted');
  if (i >= 0 && /^D-?\d+$/.test(args[i + 1] ?? '')) return args[i + 1];
  if (parseAutonomy(read('local.md'), read('policies.md')).has(action)) return 'autonomous';
  return die(`${action} needs the user: file a decision and rerun with --accepted D-NN, or switch ${action} on under Autonomy in local.md`);
}

const gh = (cwd: string, ...a: string[]) => {
  const r = spawnSync('gh', a, { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  return r.status === 0 ? r.stdout : die(`gh ${a.slice(0, 2).join(' ')} failed: ${r.stderr.trim()}`);
};

function openPrs(p: Project): { me: string; prs: Pr[] } {
  const [owner, name] = gh(p.path, 'repo', 'view', '--json', 'owner,name', '--jq', '.owner.login + " " + .name').trim().split(' ');
  const query = readFileSync(join(import.meta.dirname, 'prs.graphql'), 'utf8');
  const data = JSON.parse(gh(p.path, 'api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', 'states=OPEN', '-f', `query=${query}`));
  return { me: gh(p.path, 'api', 'user', '--jq', '.login').trim(), prs: data.data.repository.pullRequests.nodes };
}

function prs([repoArg]: string[]) {
  if (!repoArg) die('usage: orch prs <repo>');
  const p = project(repoArg);
  const { me, prs } = openPrs(p);
  const ts = triagePrs(prs, me);
  console.log(renderTriage(p.repo, ts));
  for (const t of ts) {
    if (t.kind === 'address') console.log(`next: orch address ${p.repo} ${t.pr.number}`);
    if (t.kind === 'review') console.log(`next: orch review ${p.repo} ${t.pr.number}`);
    if (t.kind === 'rereview') console.log(`next: orch review ${p.repo} ${t.pr.number} (only what changed since ${t.since.slice(0, 16)}), then approve or comment`);
  }
}

function address([repoArg, n, ...args]: string[]) {
  if (!repoArg || !n) die('usage: orch address <repo> <pr> [--kind codex] [--own <review-file>] [--topic <id>]');
  const given = topicArg(args);
  const p = project(repoArg);
  const kind = (args.includes('--kind') ? args[args.indexOf('--kind') + 1] : 'claude') as Kind;
  const { me, prs } = openPrs(p);
  const found = triagePrs(prs, me).find(x => x.pr.number === Number(n.replace('#', ''))) ?? die(`#${n} is not an open PR in ${p.repo}`);
  // --own: Lucas asked orch to fix a colleague's PR itself; the feedback is orch's own posted review.
  const own = args.includes('--own') ? args[args.indexOf('--own') + 1] : undefined;
  const t = own
    ? { kind: 'address' as const, pr: found.pr, feedback: [{ who: me, where: 'the review', body: readFileSync(join(root, own), 'utf8') }] }
    : found;
  if (t.kind !== 'address') die(`#${t.pr.number} has no colleague feedback to address (${t.kind})`);
  const blocked = potetoMissing([kind], potetoSkill());
  if (blocked) die(blocked);
  dispatchable(loadWorkers(), `pr${t.pr.number}`);
  // The PR's real head (a fork's branch may share a name with one of origin's), and where its branch lives.
  const target = prHeadTarget(t.pr, git(p.path, 'remote', 'get-url', 'origin'));
  if ('error' in target) die(target.error);
  git(p.path, 'fetch', '-q', 'origin', target.ref);
  const from = git(p.path, 'rev-parse', 'FETCH_HEAD').trim();
  // Named repo-pr<n>: a bare pr<n> would match another repo's PR of the same number.
  const topic = placeOnTopic({ names: [`${p.repo}-pr${t.pr.number}`], repo: p.repo, task: `PR #${t.pr.number}: ${cleanTitle(t.pr.title)}` }, given);
  startWorker(p, `pr${t.pr.number}`, kind, addressTask(t.pr, t.feedback),
    { base: from, prHead: target.branch, ...(target.remote ? { prRemote: target.remote } : {}), topic }, from);
}

const OUTWARD = '[--accepted D-NN]';

// --approve approves the PR with the body; without it the body is a comment.
function postReview([repoArg, n, file, ...args]: string[]) {
  if (!repoArg || !n || !file) die(`usage: orch post-review <repo> <pr> <body-file> [--approve] ${OUTWARD}`);
  const approve = args.includes('--approve');
  const by = allowed(approve ? 'approve' : 'comment', args);
  const p = project(repoArg);
  const body = join(root, file);
  if (!existsSync(body)) die(`no ${file}`);
  gh(p.path, 'pr', 'review', n.replace('#', ''), approve ? '--approve' : '--comment', '--body-file', body);
  log(`post-review ${p.repo} #${n} (${by}): ${approve ? 'approved' : 'commented'} with ${file}`);
  console.log(`review ${approve ? 'approved' : 'posted'} on #${n}`);
}

// The worktree's checked-out branch must be the recorded one: a worker that switched branches after a merge
// would otherwise push its new work onto the old, merged branch (#596 on 3.12.).
function onRecordedBranch(name: string, w: { worktree: string; branch: string }) {
  const current = git(w.worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (current !== 'HEAD' && current !== w.branch) die(`${name}'s worktree is on ${current}, but orch recorded ${w.branch}; push or open the PR by hand, or start a new worker for the new branch`);
}

// Never forced: a rejected push comes back as an error for a decision.
function push([name, ...args]: string[]) {
  if (!name) die(`usage: orch push <worker> ${OUTWARD}`);
  const by = allowed('push', args);
  const w = worker(name);
  onRecordedBranch(name, w);
  const target = w.prHead ?? w.branch;
  // A fork PR's branch goes back to the fork it came from (prRemote), never to origin's branch of the same name.
  const remote = w.prRemote ?? 'origin', where = w.prRemote ? `${w.prRemote} ${target}` : `origin/${target}`;
  const r = spawnSync('git', ['-C', w.worktree, 'push', remote, `HEAD:refs/heads/${target}`], { encoding: 'utf8' });
  if (r.status !== 0) die(`push failed: ${r.stderr.trim()}`);
  log(`push ${name} (${by}): HEAD -> ${where}`);
  console.log(`pushed ${name} to ${where}`);
}

// Opens a PR for a pushed worker branch against the branch it started from (the repo default otherwise).
function openPr([name, ...args]: string[]) {
  if (!name) die(`usage: orch open-pr <worker> [--base <branch>] ${OUTWARD}`);
  const by = allowed('push', args);
  const w = worker(name);
  if (w.prHead) die(`${name} works on an existing PR branch (${w.prHead}); push updates it`);
  onRecordedBranch(name, w);
  const p = projectOf(w);
  const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : null;
  const title = prTitle(w.task);
  const body = `${w.task.trim()}\n\nOpened by orch: worker ${name} (${w.kind ?? 'claude'}), gates passed.`;
  const url = gh(p.path, 'pr', 'create', '--head', w.branch, '--title', title, '--body', body, ...(base ? ['--base', base] : [])).trim();
  log(`open-pr ${name} (${by}): ${url}`);
  console.log(url);
}

// Squash-merges once nothing blocks it. Never --admin: branch protection always wins. A PR behind its base is refused: its
// worker merges the base in and reruns its gates, so what merges was tested on top of the current base, and no history is rewritten.
function merge([repoArg, n, ...args]: string[]) {
  if (!repoArg || !n) die(`usage: orch merge <repo> <pr> ${OUTWARD}`);
  const by = allowed('merge', args);
  const p = project(repoArg);
  const pr = n.replace('#', '');
  const read = (): PrState & { headRefName: string; baseRefName: string; headRefOid: string } =>
    JSON.parse(gh(p.path, 'pr', 'view', pr, '--json', 'isDraft,mergeable,reviewDecision,statusCheckRollup,headRefName,baseRefName,headRefOid'));
  let state = read();
  let behind = commitsBehind(p.path, pr, state.baseRefName, state.headRefOid);
  // Right after a push GitHub can still report the old head, which lacks the base merge (#577, #579 on 1.12.): read again before refusing.
  for (let i = 0; i < 3 && behind; i++) {
    spawnSync('sleep', ['5']);
    state = read();
    behind = commitsBehind(p.path, pr, state.baseRefName, state.headRefOid);
  }
  // A stacked child's base is its parent's orch branch until it is retargeted; merged into that, it never reaches main.
  if (state.baseRefName.startsWith('orch/')) {
    const m = mergedHeads(p.path, state.baseRefName);
    if ('error' in m) die(`merge stopped: gh pr list --head ${state.baseRefName} failed, so whether #${pr}'s base is merged is unknown: ${m.error}`);
    if (isMerged(p.path, `origin/${state.baseRefName}`, m.heads))
      die(`not merged: #${pr} targets ${state.baseRefName}, which is already merged. Retarget it first: gh pr edit ${pr} --base <default branch>`);
  }
  if (behind) {
    const w = loadWorkers().find(x => x.status === 'running' && x.repo === p.repo && (x.prHead ?? x.branch) === state.headRefName);
    const what = `#${pr} is ${behind} commit${behind === 1 ? '' : 's'} behind ${state.baseRefName}`;
    log(`merge ${p.repo} #${pr} refused: ${what}`);
    die(`not merged: ${what}. ${w && !w.prHead
      ? `Have ${w.name} merge origin/${state.baseRefName} into its branch and rerun its gates, then push and merge again.`
      : 'Ask its author to update it.'}`);
  }
  const blocker = mergeBlocker(state);
  if (blocker) die(`not merged: #${pr} ${blocker}`);
  // The head checked above is the one merged; a push in between makes GitHub refuse.
  gh(p.path, 'pr', 'merge', pr, '--squash', '--match-head-commit', state.headRefOid);
  log(`merge ${p.repo} #${pr} (${by}): squash-merged ${state.headRefOid.slice(0, 8)}`);
  console.log(`merged #${pr}`);
}

// Commits on the PR's base that its head lacks, from a fresh fetch. A head from a fork is fetched by its PR ref.
function commitsBehind(path: string, pr: string, base: string, head: string): number {
  const fail = (why: string) => die(`not merged: ${why}, so #${pr} could not be checked against ${base}`);
  if (!ok(path, 'fetch', '-q', 'origin')) fail(`git fetch origin failed in ${path}`);
  if (!ok(path, 'cat-file', '-e', `${head}^{commit}`) && !ok(path, 'fetch', '-q', 'origin', `refs/pull/${pr}/head`)) fail(`its head ${head.slice(0, 8)} could not be fetched`);
  if (ok(path, 'merge-base', '--is-ancestor', `origin/${base}`, head)) return 0;
  // Not containing the base can still mean holding all of it: a stacked child carries its parent's original commits, which
  // the base got as one squash. Merging the base in would change nothing, so it needs no update.
  const r = spawnSync('git', ['-C', path, 'merge-tree', '--write-tree', head, `origin/${base}`], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.split('\n')[0] === git(path, 'rev-parse', `${head}^{tree}`).trim()) return 0;
  return Number(git(path, 'rev-list', '--count', `${head}..origin/${base}`).trim());
}

// Routines: routines/<name>.md, due ones started by `tick`, which launchd runs every minute (npm run setup installs it).
const ROUTINE_DIR = join(root, 'routines');
const SCHEDULER = join(homedir(), 'Library', 'LaunchAgents', 'orch.routines.plist');
const DEFAULT_TOOLS = 'Read Grep Glob WebSearch WebFetch';
const loadState = (): Record<string, RoutineState> => JSON.parse(read('routines/state.json', '{}'));
function saveState(name: string, patch: Partial<RoutineState> | null) {
  const all = loadState();
  if (patch) all[name] = { ...all[name], ...patch }; else delete all[name];
  mkdirSync(ROUTINE_DIR, { recursive: true });
  const tmp = join(ROUTINE_DIR, `.state-${process.pid}.json`);
  writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n');
  renameSync(tmp, join(ROUTINE_DIR, 'state.json'));
}
const routineNames = () => existsSync(ROUTINE_DIR) ? readdirSync(ROUTINE_DIR).filter(f => f.endsWith('.md') && f !== 'README.md').map(f => f.slice(0, -3)) : [];
const loadRoutine = (name: string) => parseRoutine(read(`routines/${name}.md`), name);
const alive = (pid?: number) => { try { return !!pid && process.kill(pid, 0); } catch { return false; } };
const self = (...a: string[]) => spawnSync(process.execPath, [...process.execArgv, join(import.meta.dirname, 'orch.ts'), ...a], { cwd: root, encoding: 'utf8' });
const when = (d: Date) => d.toLocaleString('sv-SE').slice(0, 16);
const toOrch = (text: string) => {
  const o = orchPane(live(), root);
  if (!o) return { ok: false, msg: 'orch is not running' };
  const r = self('steer', o.pane_id, text.replace(/\s*\n\s*/g, ' '));
  return { ok: r.status === 0, msg: (r.stdout || r.stderr).trim() };
};

// retry: nothing happened and the same slot is tried again next tick (orch busy, cap full).
function execRoutine(r: Routine, slot: Date): { ok: boolean; retry?: boolean; msg: string } {
  if (r.mode === 'orch') {
    const s = toOrch(`Routine ${r.name} (${r.schedule}): ${r.prompt}`);
    return s.ok ? { ok: true, msg: 'handed to orch' } : { ok: false, retry: true, msg: s.msg };
  }
  const p = r.repo ? resolveProject(r.repo, projects(), gitTop) : null;
  if (r.repo && !p) return { ok: false, msg: `${r.repo} is not a registered repo or a repo under the code dir` };
  if (r.mode === 'worker') {
    const name = runName(r, slot);
    const w = self('run', r.repo, name, r.prompt, '--routine', r.name);
    if (w.status === 0) return { ok: true, msg: `worker ${name}: ${w.stdout.trim()}` };
    return { ok: false, retry: /cap reached/.test(w.stderr), msg: w.stderr.trim().split('\n')[0] };
  }
  const c = spawnSync('claude', ['-p', '--output-format', 'text', '--allowedTools', r.tools || DEFAULT_TOOLS], {
    cwd: p?.path ?? root, input: r.prompt, encoding: 'utf8', timeout: 30 * 60_000, env: { ...process.env, ORCH_DIR: '/nonexistent' },
  });
  if (c.status !== 0 || !c.stdout.trim()) return { ok: false, msg: `claude -p failed (${c.status ?? c.signal}): ${(c.stderr || '').trim().slice(0, 200)}` };
  const note = `notes/routines/${when(slot).replace(' ', '-').replace(':', '')}-${r.name}.md`;
  mkdirSync(join(root, 'notes', 'routines'), { recursive: true });
  writeFileSync(join(root, note), `# Routine ${r.name}, ${when(slot)}\n\n${c.stdout.trim()}\n`);
  toOrch(`Routine ${r.name} ran headless; its result is in ${note}. Read it and tell me what matters, briefly.`);
  return { ok: true, msg: `result in ${note}` };
}

function routineExec(name: string, slotIso?: string) {
  const r = loadRoutine(name) ?? die(`no valid routines/${name}.md`);
  const slot = slotIso ? new Date(slotIso) : new Date();
  let res: ReturnType<typeof execRoutine>;
  try { res = execRoutine(r, slot); } catch (e: any) { res = { ok: false, msg: e.message }; }
  const status = res.ok ? 'ok' : res.retry ? 'waiting' : 'failed';
  const was = loadState()[name]?.result ?? '';
  saveState(name, { running: undefined, result: `${when(new Date())} ${status}: ${res.msg}`, ...(res.retry ? {} : { last: slot.toISOString() }) });
  if (!res.retry || !was.includes('waiting')) log(`routine ${name} (${r.mode}, slot ${when(slot)}): ${status}, ${res.msg.slice(0, 160)}`);
  console.log(`${name}: ${status}, ${res.msg}`);
}

function tick() {
  const now = new Date();
  const state = loadState();
  for (const name of routineNames()) {
    const r = loadRoutine(name), s = state[name] ?? {};
    if (!r) {
      if (s.result !== 'invalid file') { saveState(name, { result: 'invalid file' }); log(`routine ${name}: invalid file, not run`); }
      continue;
    }
    if (r.paused || alive(s.running)) continue;
    // A routine written by hand starts counting from the first tick that sees it.
    if (!s.last) { saveState(name, { last: now.toISOString() }); continue; }
    const d = due(parseSchedule(r.schedule)!, new Date(s.last), now);
    if (!d) continue;
    if ('skip' in d) {
      saveState(name, { last: d.skip.toISOString(), result: `${when(now)} skipped the ${when(d.skip)} run: missed by more than 12h` });
      log(`routine ${name}: skipped the ${when(d.skip)} run, missed by more than 12h (asleep or off)`);
      continue;
    }
    const c = spawn(process.execPath, [...process.execArgv, join(import.meta.dirname, 'orch.ts'), 'routine', 'exec', name, d.run.toISOString()],
      { cwd: root, detached: true, stdio: 'ignore' });
    c.unref();
    saveState(name, { running: c.pid });
  }
}

function routine([sub, name, ...args]: string[]) {
  const usage = 'usage: orch routine add <name> --at "<schedule>" [--mode orch|worker|headless] [--repo <repo>] [--tools "<tools>"] <prompt>\n'
    + '       orch routine list | run <name> | pause <name> | resume <name> | rm <name>';
  if (sub === 'list' || !sub) {
    const state = loadState();
    const names = routineNames();
    if (!names.length) return console.log('no routines');
    for (const n of names) {
      const r = loadRoutine(n), s = state[n] ?? {};
      if (!r) { console.log(`${n}: invalid file`); continue; }
      const next = r.paused ? 'paused' : `next ${when(nextRun(parseSchedule(r.schedule)!, new Date(s.last ?? Date.now()), new Date()))}`;
      console.log(`${n} [${r.schedule}, ${r.mode}${r.repo ? ` on ${r.repo}` : ''}] ${next}; last: ${s.result ?? 'never ran'}`);
    }
    if (process.platform === 'darwin' && !existsSync(SCHEDULER)) console.log('scheduler not installed: run npm run setup');
    return;
  }
  if (!name) die(usage);
  if (sub === 'exec') return routineExec(name, args[0]);
  if (sub === 'add') {
    const flag = (f: string) => args.includes(f) ? args[args.indexOf(f) + 1] : '';
    const flags = ['--at', '--mode', '--repo', '--tools'];
    const prompt = args.filter((a, i) => !flags.includes(a) && !flags.includes(args[i - 1])).join(' ').trim();
    if (!validRoutineName(name)) die('name must match [a-z][a-z0-9_-]{0,21}');
    if (existsSync(join(ROUTINE_DIR, `${name}.md`))) die(`routines/${name}.md exists; edit it or rm it first`);
    if (!parseSchedule(flag('--at'))) die('schedule examples: "weekdays 08:30", "mon,thu 09:00,14:00", "daily 23:00", "every 2h", "every 30m"');
    const repo = flag('--repo');
    if (repo) project(repo);
    const r = parseRoutine(renderRoutine({ name, schedule: flag('--at'), mode: (flag('--mode') || (repo ? 'worker' : 'orch')) as Mode, repo, tools: flag('--tools'), paused: false, prompt }), name)
      ?? die(`${usage}\nworker mode needs --repo; the prompt must not be empty`);
    mkdirSync(ROUTINE_DIR, { recursive: true });
    writeFileSync(join(ROUTINE_DIR, `${name}.md`), renderRoutine(r));
    const now = new Date();
    saveState(name, { last: now.toISOString(), result: undefined, running: undefined });
    log(`routine add ${name} [${r.schedule}, ${r.mode}${r.repo ? ` on ${r.repo}` : ''}]: ${r.prompt.slice(0, 120)}`);
    console.log(`added ${name}, next run ${when(nextRun(parseSchedule(r.schedule)!, now, now))}`);
    if (process.platform === 'darwin' && !existsSync(SCHEDULER)) console.log('the scheduler is not installed yet: run npm run setup');
    return;
  }
  const r = loadRoutine(name) ?? die(`no valid routines/${name}.md`);
  if (sub === 'run') return routineExec(name);
  if (sub === 'pause' || sub === 'resume') {
    writeFileSync(join(ROUTINE_DIR, `${name}.md`), renderRoutine({ ...r, paused: sub === 'pause' }));
    // Resuming starts from now, so paused slots are not made up.
    if (sub === 'resume') saveState(name, { last: new Date().toISOString() });
    log(`routine ${sub} ${name}`);
    return console.log(`${name} ${sub === 'pause' ? 'paused' : 'resumed'}`);
  }
  if (sub === 'rm') {
    rmSync(join(ROUTINE_DIR, `${name}.md`));
    saveState(name, null);
    log(`routine rm ${name}`);
    return console.log(`${name} removed`);
  }
  die(usage);
}

// The Discord idea bridge; `start` dispatches through `orch run` like any other worker, in its own process,
// so a failed run comes back as an error and the idea goes back to approved.
async function idea(args: string[]) {
  const runWorker = (a: string[]) => {
    const r = self('run', ...a);
    if (r.status !== 0) throw new Error(`run failed: ${(r.stderr || r.stdout).trim()}`);
    process.stdout.write(r.stdout);
  };
  try { console.log(await ideaCmd(args, { root, log, run: runWorker })); } catch (e: any) { die(e.message); }
}

// team-general and implementer-discussions, beside the idea channel.
async function team(args: string[]) { try { console.log(await teamCmd(args, { root, log, run: () => die('team never dispatches') })); } catch (e: any) { die(e.message); } }
async function impl(args: string[]) { try { console.log(await implCmd(args, { root, log, run: () => die('impl never dispatches') })); } catch (e: any) { die(e.message); } }

const savedDir = join(root, 'saved');
const savedEntries = (): SavedEntry[] => {
  try { return readdirSync(savedDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => ({ name: d.name, mtimeMs: statSync(join(savedDir, d.name)).mtimeMs })); }
  catch { return []; }
};
const gbOf = (kb: number) => `${(kb / 1048576).toFixed(1)} GB`;

// saved --prune [--yes]: lists saved/ folders older than SAVED_DAYS; deletes them only with --yes. Nothing prunes on its own.
async function saved(args: string[]) {
  if (args[0] !== '--prune' || args.slice(1).some(a => a !== '--yes')) die('usage: orch saved --prune [--yes]');
  const yes = args.includes('--yes');
  const old = staleSaved(savedEntries(), Date.now());
  if (!old.length) return console.log(`nothing in ${savedDir} is older than ${SAVED_DAYS} days`);
  const sized = await Promise.all(old.map(async name => ({ name, kb: await duKb(join(savedDir, name)) })));
  const total = gbOf(sized.reduce((a, s) => a + s.kb, 0));
  if (!yes) {
    console.log(sized.map(s => `${gbOf(s.kb).padStart(8)}  ${s.name}`).join('\n'));
    return console.log(`\n${old.length} folders in ${savedDir} older than ${SAVED_DAYS} days, ${total}. Deleting them needs the user's OK each time (a decision); only then rerun with --yes.`);
  }
  for (const s of sized) rmSync(join(savedDir, s.name), { recursive: true, force: true });
  log(`saved --prune --yes: deleted ${old.length} folders older than ${SAVED_DAYS} days from saved/ (${total}): ${old.join(', ')}`);
  console.log(`deleted ${old.length} folders, ${total}`);
}

// disk: free space, swap, snapshots, running worktrees' own size, saved/, Docker.raw and the top 5, on one screen.
async function diskReport() {
  const running = loadWorkers().filter(w => w.status === 'running' && existsSync(w.worktree));
  const entries = savedEntries();
  const [worktrees, savedKb, dockerKb, scratchKb, swap] = await Promise.all([
    Promise.all(running.map(async w => ({ name: w.name, repo: w.repo, kb: await ownKb(w.worktree, w.cloned) }))),
    duKb(savedDir),
    existsSync(DOCKER_RAW) ? duKb(DOCKER_RAW) : Promise.resolve(undefined),
    existsSync(CLAUDE_TMP) ? duKb(CLAUDE_TMP) : Promise.resolve(undefined),
    swapGb(),
  ]);
  console.log(renderDisk({
    freeGb: disk()?.freeGb, swapGb: swap,
    snapshots: snapshotCount(spawnSync('tmutil', ['listlocalsnapshots', '/'], { encoding: 'utf8', timeout: 30_000 }).stdout ?? ''),
    worktrees, saved: { kb: savedKb, folders: entries.length, stale: staleSaved(entries, Date.now()).length }, dockerKb, scratchKb,
  }));
  const clones = chromeClones().length;
  if (clones > 1) console.log(`\n${clones} Chrome code-sign clones (one per running Chrome is normal); the watcher sweeps leftovers hourly`);
}

const [cmd, ...args] = process.argv.slice(2);
const cmds: Record<string, (a: string[]) => void | Promise<void>> = { run, steer, progress, gates, 'accept-touches': acceptTouches, cleanup, workers, continue: cont, brief, review, judge, restore, prs, address, 'post-review': postReview, push, 'open-pr': openPr, merge, overlap, routine, tick, idea, team, impl, lead, decision, disk: diskReport, saved, account: a => accountCmd(root, a, log, die), tempo: a => tempoCmd(root, a, { log, die }), topic: a => topicCmd(root, a, { log, die, now: stamp() }), todo: a => todoCmd(root, a, { log, die, now: stamp() }) };
await (cmds[cmd] ?? (() => die(`commands: ${Object.keys(cmds).join(', ')}`)))(args);
await Promise.all(pendingTitles);

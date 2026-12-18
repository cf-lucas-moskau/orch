// One-time setup: checks tools, creates the local ledger, installs the feed hook for Claude (and Codex),
// the routine scheduler, and with --nightly the macOS learning jobs. Safe to rerun; it backs up any settings file before changing it.
// Usage: npm run setup [-- --nightly] [-- --state] [-- --dry-run]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const home = homedir();
const dry = process.argv.includes('--dry-run');
const nightly = process.argv.includes('--nightly');
const stateFeed = process.argv.includes('--state');
const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const say = (s: string) => console.log(s);
const write = (path: string, text: string) => { if (!dry) writeFileSync(path, text); };

// 1. Tools
const [major, minor] = process.versions.node.split('.').map(Number);
const tools: [string, boolean, string][] = [
  ['node 22.6+', major > 22 || (major === 22 && minor >= 6), 'https://nodejs.org'],
  ['claude', has('claude'), 'https://claude.com/claude-code'],
  ['herdr', has('herdr'), 'brew install herdr  (https://herdr.dev)'],
  ['jq', has('jq'), 'brew install jq'],
  ['git', has('git'), 'xcode-select --install'],
];
const optional: [string, boolean, string][] = [
  ['gh', has('gh'), 'brew install gh; needed for the PR routine'],
  ['codex', has('codex'), 'npm i -g @openai/codex; needed for Codex workers and bimodel reviews'],
  ['pstack', spawnSync('/bin/sh', ['-c', `ls ${join(home, '.claude/plugins/cache')}/*/pstack/*/skills/poteto-mode/SKILL.md`]).status === 0,
    'claude plugin marketplace add cf-lucas-moskau/pstack-claude && claude plugin install pstack@pstack-claude && claude plugin install pstack-team-kit@pstack-claude; Claude workers refuse to start without it'],
];
say('Tools');
for (const [name, ok, hint] of tools) say(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  -> ${hint}`}`);
for (const [name, ok, hint] of optional) say(`  ${ok ? '✓' : '·'} ${name}${ok ? '' : ` (optional)  -> ${hint}`}`);
if (tools.some(t => !t[1])) { say('\nInstall the missing tools above, then run npm run setup again.'); process.exit(1); }

// 2. Local ledger: never overwrites what exists.
say('\nLedger');
for (const d of ['feed', 'decisions', 'plans', 'notes', 'reviews', 'learned', 'briefs', 'routines']) if (!dry) mkdirSync(join(root, d), { recursive: true });
const seed: [string, () => string][] = [
  ['local.md', () => readFileSync(join(root, 'local.example.md'), 'utf8')],
  ['projects.md', () => readFileSync(join(root, 'projects.example.md'), 'utf8')],
  ['workers.json', () => '[]\n'],
  ['log.md', () => '# log\n\n'],
];
for (const [file, text] of seed) {
  if (existsSync(join(root, file))) { say(`  ✓ ${file} kept`); continue; }
  write(join(root, file), text());
  say(`  + ${file}`);
}

say('\nherdr');
// 3. herdr's own agent-state hooks, so herdr knows when a session works, waits or is blocked.
const herdrStatus = spawnSync('herdr', ['integration', 'status'], { encoding: 'utf8' }).stdout;
for (const agent of ['claude', ...(has('codex') ? ['codex'] : [])]) {
  if (new RegExp(`^${agent}: current`, 'm').test(herdrStatus)) { say(`  ✓ herdr ${agent} integration`); continue; }
  if (!dry) spawnSync('herdr', ['integration', 'install', agent], { stdio: 'inherit' });
  say(`  + herdr ${agent} integration`);
}

// 4. The feed hook, on the turn events and on every tool call (PostToolUse, the heartbeat in feed/tools/). Merged into
// existing settings per event; an event that already runs orch-feed.sh is left alone, other hooks are never touched.
const hook = join(root, 'hooks', 'orch-feed.sh');
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
type Hooks = Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]>;
function installHooks(file: string, events: string[], command: string, label: string) {
  const existed = existsSync(file);
  const settings = existed ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const hooks: Hooks = settings.hooks ?? {};
  const missing = events.filter(e => !(hooks[e] ?? []).some(g => (g.hooks ?? []).some(h => String(h.command ?? '').includes('orch-feed.sh'))));
  if (!missing.length) { say(`  ✓ ${label} feed hook`); return; }
  for (const e of missing) (hooks[e] ??= []).push({ hooks: [{ type: 'command', command, timeout: 5 }] });
  settings.hooks = hooks;
  if (!dry) {
    mkdirSync(join(file, '..'), { recursive: true });
    if (existsSync(file)) copyFileSync(file, `${file}.bak-orch`);
    writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  }
  say(`  + ${label} feed hook on ${missing.join(', ')}${existed ? ` (backup: ${file}.bak-orch)` : ''}`);
}
say('\nHooks');
installHooks(join(home, '.claude', 'settings.json'), ['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'StopFailure', 'SessionEnd', 'PostToolUse'],
  `ORCH_DIR=${q(root)} bash ${q(hook)}; exit 0`, 'Claude');
if (has('codex')) installHooks(join(home, '.codex', 'hooks.json'), ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'SessionEnd', 'PostToolUse'],
  `ORCH_DIR=${q(root)} ORCH_AGENT=codex /bin/bash ${q(hook)}`, 'Codex');

// 5. launchd jobs (macOS): the routine scheduler always, the learning jobs with --nightly.
const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function launchAgent(label: string, cmd: string, when: string) {
  const log = join(home, 'Library', 'Logs', `${label}.log`);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>${x(`cd ${q(root)} && ${cmd}`)}</string></array>
  ${when}
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(process.env.PATH ?? '/usr/bin:/bin')}</string></dict>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict>
</plist>
`;
  const dst = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  if (!dry) {
    mkdirSync(join(dst, '..'), { recursive: true });
    spawnSync('launchctl', ['bootout', `gui/${process.getuid!()}`, dst]);
    writeFileSync(dst, plist);
    spawnSync('launchctl', ['bootstrap', `gui/${process.getuid!()}`, dst], { stdio: 'inherit' });
  }
}

// Routines (routines/<name>.md) need a tick every minute that outlives any Claude session.
say('\nRoutine scheduler');
if (process.platform !== 'darwin') say('  · launchd is macOS only; run `npm run -s orch -- tick` every minute with cron instead.');
else {
  launchAgent('orch.routines', 'npm run -s orch -- tick', '<key>StartInterval</key><integer>60</integer><key>RunAtLoad</key><true/>');
  say('  + orch.routines, checks routines/ every minute');
}

// Nightly learning jobs: reflect at 23:40, weekly memory prune on Sundays at 22:10.
if (nightly) {
  say('\nNightly jobs');
  if (process.platform !== 'darwin') say('  · launchd is macOS only; schedule `npm run -s reflect` (nightly) and `npm run -s reflect -- --weekly` with cron instead.');
  else {
    launchAgent('orch.reflect', 'npm run -s reflect', '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>40</integer></dict>');
    say('  + orch.reflect');
    launchAgent('orch.prune', 'npm run -s reflect -- --weekly', '<key>StartCalendarInterval</key><dict><key>Weekday</key><integer>0</integer><key>Hour</key><integer>22</integer><key>Minute</key><integer>10</integer></dict>');
    say('  + orch.prune');
  }
}

// 6. The state feed for orch companion (launchd/orch.state.plist), kept alive by launchd.
if (stateFeed) {
  say('\nState feed');
  if (process.platform !== 'darwin') say('  · launchd is macOS only; keep `npm run -s state` running with systemd or similar.');
  else {
    const plist = readFileSync(join(root, 'launchd', 'orch.state.plist'), 'utf8')
      .replace('{{ORCH_DIR}}', x(q(root))).replace('{{PATH}}', x(process.env.PATH ?? '/usr/bin:/bin'))
      .replaceAll('{{LOG}}', x(join(home, 'Library', 'Logs', 'orch.state.log')));
    const dst = join(home, 'Library', 'LaunchAgents', 'orch.state.plist');
    if (!dry) {
      mkdirSync(join(dst, '..'), { recursive: true });
      spawnSync('launchctl', ['bootout', `gui/${process.getuid!()}`, dst]);
      writeFileSync(dst, plist);
      spawnSync('launchctl', ['bootstrap', `gui/${process.getuid!()}`, dst], { stdio: 'inherit' });
    }
    say('  + orch.state, writing ~/agent-bus/orch-state.json every 3 s');
  }
}

say(`\nDone${dry ? ' (dry run, nothing written)' : ''}. Next:
  1. Edit local.md (your name, your cap) and projects.md (your repos and their test commands).
  2. Start herdr, add a workspace named orch, and in it run:  cd ${root} && npm start
  3. Say "what's going on". Type /deck for the live pane.
Sessions started before setup are not in the feed until you restart them.`);

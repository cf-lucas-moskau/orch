// A cockpit server (src/queue-run.ts) on an orch folder of its own, for the server tests (test/queue.test.ts) and the
// phone tests (test/phone/). Fake herdr, gh and tailscale on its PATH: herdr records what orch would be sent in
// <dir>/prompts.txt and the fake orch answers in the transcript, so no real session ever gets a word.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const decision = (id: string, status: string, opened: string, extra = '') => ({ id, md: `# ${id}: Push the fix?

- Session: fixer (w1, w1:p1)
- Opened: ${opened}
- Status: ${status}
- Stakes: pushes to main
- Gates: npm test passed

## Facts
- The fix is in /tmp/q/shot.png and clips/run.mp4.${extra}

## Options
1. Push now
2. Wait

## Recommendation
1, the tests pass.

## Outcome
` });

// holdMs: how long an answer waits in the outbox before it goes to orch (0: sent within the request).
// tailscale: what the fake `tailscale status --json` prints; without it the fake prints <dir>/tailscale.json once a
// test writes it, and fails until then, as on a Mac whose Tailscale is not up.
// seed: writes the test's own ledger files into the folder before the server starts; an agents.json there is what the
// fake `herdr agent list` prints instead of orch alone (the panes it names count as live).
// src: the folder the server runs from (default the repo's src/), for a test that changes the page's files under it.
export type CockpitOptions = { holdMs?: number; env?: Record<string, string>; tailscale?: object; seed?: (dir: string) => void; src?: string };
export type Cockpit = Awaited<ReturnType<typeof startCockpit>>;

export async function startCockpit({ holdMs = 0, env = {}, tailscale, seed, src = join(import.meta.dirname, '../../src') }: CockpitOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-queue-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin); mkdirSync(join(dir, 'decisions'));
  writeFileSync(join(dir, 'decisions', 'D-7.md'), decision('D-7', 'open', '2026-11-09 09:00').md);
  writeFileSync(join(dir, 'decisions', 'D-8.md'), decision('D-8', 'open', '2026-11-09 10:00').md);
  // orch's transcript, where the talk panel reads; the fake orch writes to it only once a test makes its folder.
  const home = join(dir, 'home');
  const transcript = join(home, '.claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'orch-sid.jsonl');
  writeFileSync(join(bin, 'herdr'), `#!/bin/bash
case "$1 $2" in
  "agent list") [ -f "${dir}/agents.json" ] && exec cat "${dir}/agents.json"; echo '{"result":{"agents":[{"agent":"claude","terminal_title_stripped":"orch","cwd":"${dir}","pane_id":"w1:p1","agent_status":"idle","name":"orch","agent_session":{"value":"orch-sid"}}]}}';;
  "agent read") printf '\\xe2\\x9d\\xaf \\n\\xe2\\x94\\x80\\xe2\\x94\\x80\\n';;
  "agent prompt") sleep 1; printf '%s\\n' "$3 $4" >> "${dir}/prompts.txt"; "${process.execPath}" "${join(import.meta.dirname, 'fake-orch.mjs')}" "${transcript}" "$4"; echo '{"result":{}}';;
  "agent get") echo '{"result":{"agent":{"agent_status":"working"}}}';;
esac
`);
  writeFileSync(join(bin, 'gh'), '#!/bin/bash\necho OPEN\n');
  writeFileSync(join(bin, 'tailscale'), tailscale ? `#!/bin/bash\ncat <<'JSON'\n${JSON.stringify(tailscale)}\nJSON\n` : `#!/bin/bash\n[ -f "${dir}/tailscale.json" ] && exec cat "${dir}/tailscale.json"\nexit 1\n`);
  for (const f of ['herdr', 'gh', 'tailscale']) chmodSync(join(bin, f), 0o755);
  seed?.(dir);
  // A random port another process holds (other workers run servers on this machine too) is tried again on another.
  let port = 0, srv!: ChildProcess, out = '', err = '', exited: number | null | undefined;
  for (let tries = 1; ; tries++) {
    port = 20000 + Math.floor(Math.random() * 20000);
    out = ''; err = ''; exited = undefined;
    const s: ChildProcess = srv = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(src, 'queue-run.ts')], {
      env: { ...process.env, ORCH_DIR: dir, ORCH_QUEUE_PORT: String(port), ORCH_ART_LIVE: 'off', ORCH_NOW: 'off', ORCH_QUEUE_HOLD_MS: String(holdMs), PATH: `${bin}:${process.env.PATH}`, HOME: home, ORCH_SID: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    s.stdout!.on('data', d => { if (srv === s) out += d; });
    s.stderr!.on('data', d => { if (srv === s) err += d; });
    s.on('exit', c => { if (srv === s) exited = c; });
    try {
      await new Promise<void>((res, rej) => { s.stdout!.on('data', () => out.includes('queue on http://127.0.0.1') && res()); s.on('exit', c => rej(new Error(`exit ${c}: ${err}`))); });
      break;
    } catch (e) { if (tries >= 5 || !/EADDRINUSE/.test((e as Error).message)) throw e; }
  }
  const prompts = () => existsSync(join(dir, 'prompts.txt')) ? readFileSync(join(dir, 'prompts.txt'), 'utf8') : '';
  // Its own process group (detached), so the fake herdr and orch it started die with it and write nothing into a folder
  // being removed; the removal still tries again for a write that was already under way.
  const killAll = () => { try { process.kill(-srv.pid!, 'SIGTERM'); } catch { srv.kill(); } };
  const stop = () => { killAll(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); };
  return { dir, port, base: `http://127.0.0.1:${port}`, prompts, transcript, stop, kill: killAll, out: () => out, err: () => err, exited: () => exited };
}

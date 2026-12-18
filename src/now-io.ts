// The Now line's IO (src/now.ts holds the logic): a worker's pane, redacted; the model call behind one function (ask);
// the cache in progress/now.json; and one round over the running workers (nowRound), which the cockpit runs.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Lane, ToolCall } from './progress.ts';
import { due, nowInput, nowKey, nowPrompt, NOW_MS, NOW_SYSTEM, NOW_TIMEOUT_MS, PANE_LINES, parseReply, readCache, record, trying, type NowCache, type NowConfig } from './now.ts';

const HOOKS = join(import.meta.dirname, '..', 'hooks');

type Run = { code: number | null; out: string; err: string; timedOut: boolean };
// A child that is killed at ms, with everything it started (its own process group: a grandchild holding the pipe
// would otherwise keep the wait going), and never throws; input goes to its stdin.
function run(cmd: string, args: string[], input: string, ms: number, opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Run> {
  return new Promise(resolve => {
    let out = '', err = '', settled = false;
    const done = (r: Run) => { if (!settled) { settled = true; clearTimeout(kill); resolve(r); } };
    const c = spawn(cmd, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const kill = setTimeout(() => {
      try { process.kill(-c.pid!, 'SIGKILL'); } catch { c.kill('SIGKILL'); }
      done({ code: null, out, err, timedOut: true });
    }, ms);
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    c.stdin.on('error', () => { /* it exited before reading */ });
    c.on('error', e => done({ code: null, out, err: err || e.message, timedOut: false }));
    c.on('close', code => done({ code, out, err, timedOut: false }));
    c.stdin.end(input);
  });
}

// Lines redacted by hooks/redact.jq, the heartbeat's own rules, one by one. If jq fails nothing goes out.
export async function redactLines(lines: string[]): Promise<string[]> {
  if (!lines.length) return [];
  const r = await run('jq', ['-R', '-r', '-L', HOOKS, 'include "redact"; red'], lines.join('\n') + '\n', 10_000);
  if (r.code !== 0) return [];
  const out = r.out.split('\n');
  if (out.at(-1) === '') out.pop();
  return out.length === lines.length ? out : [];
}

// The last PANE_LINES lines of a worker's pane with something on them, redacted; none when herdr can't read it.
export async function readPane(pane: string): Promise<string[]> {
  const r = await run('herdr', ['pane', 'read', pane, '--source', 'recent-unwrapped', '--lines', String(PANE_LINES * 2)], '', 10_000);
  if (r.code !== 0) return [];
  // eslint-disable-next-line no-control-regex
  const lines = r.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map(l => l.trimEnd()).filter(l => !/^[\s─━│╭╮╰╯]*$/.test(l));
  return redactLines(lines.slice(-PANE_LINES).map(l => l.slice(0, 300)));
}

// Claude through the seat that is logged in: no tools, no MCP, no session saved, no settings or CLAUDE.md of the user's
// or any folder's (--setting-sources ""; the login still works), and invisible to orch: all hooks off
// (orch-feed.sh never writes a line, so the board and the cockpit never see it) and ORCH_DIR pointed at nothing, in
// case a hook runs anyway. ORCH_CLAUDE is the binary (tests put a fake one there).
export async function askHaiku(model: string, system: string, user: string, ms: number): Promise<string> {
  const r = await run(process.env.ORCH_CLAUDE || 'claude', [
    '-p', '--model', model, '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--system-prompt', system, '--output-format', 'json',
  ], user, ms, { cwd: tmpdir(), env: { ...process.env, ORCH_DIR: '/nonexistent/orch-now' } });
  if (r.timedOut) throw new Error(`no answer in ${ms / 1000} s`);
  let o: { is_error?: boolean; result?: string } | undefined;
  try { o = JSON.parse(r.out); } catch { /* below */ }
  if (r.code !== 0 || !o || o.is_error || typeof o.result !== 'string')
    throw new Error((o?.result || r.err || r.out || `claude exited ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 200));
  return o.result;
}

// An Ollama server's chat endpoint, JSON mode, nothing streamed.
export async function askOllama(url: string, model: string, system: string, user: string, ms: number): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${url}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(ms),
      body: JSON.stringify({ model, stream: false, format: 'json', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    });
  } catch (e) {
    throw new Error((e as Error).name === 'TimeoutError' ? `no answer in ${ms / 1000} s` : `ollama: ${(e as Error).message}`);
  }
  const o = await res.json().catch(() => undefined) as { message?: { content?: string }; error?: string } | undefined;
  if (!res.ok || typeof o?.message?.content !== 'string') throw new Error(`ollama ${res.status}: ${o?.error ?? 'no message'}`.slice(0, 200));
  return o.message.content;
}

// The one place the model is called: the backend local.md names.
export function ask(cfg: NowConfig, system: string, user: string, ms = NOW_TIMEOUT_MS): Promise<string> {
  if (cfg.backend === 'ollama') return askOllama(cfg.url, cfg.model, system, user, ms);
  if (cfg.backend === 'haiku') return askHaiku(cfg.model, system, user, ms);
  return Promise.reject(new Error('the Now line is off'));
}

export const cachePath = (root: string) => join(root, 'progress', 'now.json');
export const loadCache = (root: string): NowCache => { try { return readCache(readFileSync(cachePath(root), 'utf8')); } catch { return readCache(''); } };
// Written whole and renamed, so the cockpit and the watcher never read half of it.
export function saveCache(root: string, c: NowCache) {
  mkdirSync(join(root, 'progress'), { recursive: true });
  const tmp = `${cachePath(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n');
  renameSync(tmp, cachePath(root));
}

// One round: every running worker that is due gets its pane read and, if its input moved, one call. Workers run side
// by side, each at most once at a time; the cache is read again before each write, as rounds can overlap. A failed or
// slow call keeps the last line and marks it stale; nothing here throws.
// id: workerId of the worker's record. running: the names running when the answer is written (workers.json read then),
// so a round that outlived its start never drops a worker started meanwhile.
export type NowWorker = { name: string; id: string; pane: string; lane: Lane; calls: ToolCall[] };
const inFlight = new Set<string>();
export async function nowRound(root: string, cfg: NowConfig, workers: NowWorker[], running: () => string[], clock = Date.now, gap = NOW_MS): Promise<void> {
  if (cfg.backend === 'off') return;
  await Promise.all(workers.map(async w => {
    if (inFlight.has(w.name) || !due(loadCache(root), w.name, w.id, clock(), undefined, gap)) return;
    inFlight.add(w.name);
    try {
      const input = nowInput(w.lane, w.calls, await readPane(w.pane));
      const key = nowKey(input);
      if (!due(loadCache(root), w.name, w.id, clock(), key, gap)) return;
      saveCache(root, trying(loadCache(root), w.name, w.id, clock()));
      let result: Parameters<typeof record>[4];
      try {
        const reply = parseReply(await ask(cfg, NOW_SYSTEM, nowPrompt(input, clock())));
        result = reply ?? { error: 'the answer held no sentence' };
      } catch (e) { result = { error: (e as Error).message }; }
      saveCache(root, record(loadCache(root), w.name, w.id, key, result, clock(), running()));
    } catch (e) {
      console.error(`now ${w.name}: ${(e as Error).message}`);
    } finally { inFlight.delete(w.name); }
  }));
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask, loadCache, nowRound, readPane, redactLines } from '../src/now-io.ts';
import { lane } from '../src/progress.ts';
import type { Worker } from '../src/dispatch.ts';

const body = (req: IncomingMessage) => new Promise<string>(r => { let s = ''; req.on('data', d => { s += d; }); req.on('end', () => r(s)); });

// A fake Ollama: answers /api/chat with `reply`, or never when reply is 'hang'; keeps what it was sent.
async function ollama(t: { after: (fn: () => void) => void }, reply: (req: any) => unknown | 'hang', status = 200) {
  const got: any[] = [];
  const srv = createServer(async (req, res) => {
    const b = JSON.parse(await body(req));
    got.push({ url: req.url, ...b });
    const r = reply(b);
    if (r === 'hang') return;
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(r));
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  t.after(() => srv.closeAllConnections());
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, got };
}

test('Ollama: the chat endpoint in JSON mode, the system and user text as messages, its content back', async t => {
  const o = await ollama(t, () => ({ message: { role: 'assistant', content: '{"now":"Testing the helmet."}' } }));
  const out = await ask({ backend: 'ollama', model: 'qwen3:4b', url: o.url }, 'SYS', 'USER');
  assert.equal(out, '{"now":"Testing the helmet."}');
  assert.deepEqual(o.got, [{ url: '/api/chat', model: 'qwen3:4b', stream: false, format: 'json', messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USER' }] }]);
});

test('Ollama: an error status, a server that never answers and one that is not there all reject, within the timeout', async t => {
  const bad = await ollama(t, () => ({ error: 'model "qwen3:4b" not found' }), 404);
  await assert.rejects(ask({ backend: 'ollama', model: 'qwen3:4b', url: bad.url }, 's', 'u'), /ollama 404: model "qwen3:4b" not found/);
  const slow = await ollama(t, () => 'hang');
  const t0 = Date.now();
  await assert.rejects(ask({ backend: 'ollama', model: 'm', url: slow.url }, 's', 'u', 300), /no answer in 0.3 s/);
  assert.ok(Date.now() - t0 < 2000);
  await assert.rejects(ask({ backend: 'ollama', model: 'm', url: 'http://127.0.0.1:1' }, 's', 'u', 2000), /ollama: /);
  await assert.rejects(ask({ backend: 'off' }, 's', 'u'), /off/);
});

// A folder with a fake claude that records its arguments, stdin and the env a hook would see, and answers `out`.
function fakeClaude(dir: string, out: string, code = 0, sleep = 0) {
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/bash
printf '%s\\n' "$@" > "${dir}/args"
cat > "${dir}/stdin"
printf 'ORCH_DIR=%s\\ncwd=%s\\n' "$ORCH_DIR" "$PWD" > "${dir}/env"
sleep ${sleep}
printf '%s' '${out.replace(/'/g, `'\\''`)}'
exit ${code}
`);
  chmodSync(bin, 0o755);
  return bin;
}

test('Haiku: claude -p on the logged-in seat, no tools, no MCP, no session, no user or project settings or CLAUDE.md, every hook off and orch\'s feed out of reach', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-now-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.ORCH_CLAUDE = fakeClaude(dir, JSON.stringify({ type: 'result', is_error: false, result: '{"now":"Rendering sprites."}' }));
  t.after(() => { delete process.env.ORCH_CLAUDE; });
  assert.equal(await ask({ backend: 'haiku', model: 'haiku' }, 'SYS', 'USER'), '{"now":"Rendering sprites."}');
  assert.deepEqual(readFileSync(join(dir, 'args'), 'utf8').split('\n').slice(0, -1), [
    '-p', '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--system-prompt', 'SYS', '--output-format', 'json',
  ]);
  assert.equal(readFileSync(join(dir, 'stdin'), 'utf8'), 'USER');
  const env = readFileSync(join(dir, 'env'), 'utf8');
  assert.match(env, /^ORCH_DIR=\/nonexistent\/orch-now\n/, 'a hook that ran anyway finds no orch folder');
  assert.doesNotMatch(env, /cwd=\/Users\/[^/]+\/orch\n/, 'not run in orch\'s folder');
});

test('Haiku: an error result, a failed exit and a hang reject with why', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-now-'));
  t.after(() => { delete process.env.ORCH_CLAUDE; rmSync(dir, { recursive: true, force: true }); });
  process.env.ORCH_CLAUDE = fakeClaude(dir, JSON.stringify({ type: 'result', is_error: true, result: 'Credit balance is too low' }));
  await assert.rejects(ask({ backend: 'haiku', model: 'haiku' }, 's', 'u'), /^Error: Credit balance is too low$/);
  process.env.ORCH_CLAUDE = fakeClaude(dir, 'Not logged in', 1);
  await assert.rejects(ask({ backend: 'haiku', model: 'haiku' }, 's', 'u'), /Not logged in/);
  process.env.ORCH_CLAUDE = fakeClaude(dir, '{}', 0, 5);
  const t0 = Date.now();
  await assert.rejects(ask({ backend: 'haiku', model: 'haiku' }, 's', 'u', 300), /no answer in 0.3 s/);
  assert.ok(Date.now() - t0 < 2000, 'killed at the timeout');
});

test('pane lines are redacted by the heartbeat\'s own rules, line by line', async () => {
  const out = await redactLines(['$ curl -H "Authorization: Bearer sk-abc" https://bob:pw@api.x.io/v1', 'export GH_TOKEN=ghp_123', '  ✓ 12 tests passed', '']);
  assert.deepEqual(out, ['$ curl -H "Authorization: … … https://…@api.x.io/v1', 'export GH_TOKEN=…', ' ✓ 12 tests passed', '']);
  assert.deepEqual(await redactLines([]), []);
});

// A fake herdr whose pane read prints `screen`; PATH points at it for this process's children.
function fakeHerdr(dir: string, screen: string) {
  writeFileSync(join(dir, 'herdr'), `#!/bin/bash
[ "$1 $2" = "pane read" ] && printf '%s' '${screen.replace(/'/g, `'\\''`)}'
`);
  chmodSync(join(dir, 'herdr'), 0o755);
}

test('readPane: herdr\'s recent lines, colours, blank and rule lines dropped, redacted, the last 40', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-now-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  fakeHerdr(dir, ['\x1b[32mline 0\x1b[0m', '', '─────', ...Array.from({ length: 50 }, (_, i) => `line ${i + 1}`), 'API_KEY=abc'].join('\n'));
  process.env.PATH = `${dir}:${path}`;
  const lines = await readPane('w1:p2');
  assert.equal(lines.length, 40);
  assert.deepEqual([lines[0], lines.at(-2), lines.at(-1)], ['line 12', 'line 50', 'API_KEY=…']);
});

test('a round: a due worker\'s pane and calls go to the model once, the line lands in the cache; unchanged it is not asked again; a failure keeps the line, stale', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-now-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; delete process.env.ORCH_CLAUDE; rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, 'bin'));
  fakeHerdr(join(dir, 'bin'), 'Running the sprite test\nexport SECRET_TOKEN=hunter2\n');
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  process.env.ORCH_CLAUDE = fakeClaude(join(dir, 'bin'), JSON.stringify({ is_error: false, result: '{"now":"Checking the sprites render.","looping":true}' }));
  const w = { name: 'helm', kind: 'claude', repo: 'evr', worktree: '/w/a', pane: 'w1:p2', sid: 's1', started: '2026-12-18 09:00', status: 'running' } as Worker;
  const calls = [{ ts: '2026-12-18T09:59:00Z', sid: 's1', cwd: '/w/a', tool: 'Bash', target: 'npm test' }];
  const item = { name: 'helm', id: 'helm-1', pane: 'w1:p2', lane: lane(w, { calls, marks: [], images: [] }, Date.now()), calls };
  let now = Date.parse('2026-12-18T10:00:00Z');
  const cfg = { backend: 'haiku' as const, model: 'haiku' };
  await nowRound(dir, cfg, [item], () => ['helm'], () => now);
  const sent = readFileSync(join(dir, 'bin', 'stdin'), 'utf8');
  assert.ok(sent.includes('09:59:00 Bash npm test') && sent.includes('Running the sprite test'));
  assert.ok(sent.includes('SECRET_TOKEN=…') && !sent.includes('hunter2'), 'the pane went out redacted');
  const first = loadCache(dir).workers.helm;
  assert.deepEqual([first.text, first.flags, first.at], ['Checking the sprites render.', ['looping'], '2026-12-18T10:00:00.000Z']);
  rmSync(join(dir, 'bin', 'stdin'));
  now += 91_000;
  await nowRound(dir, cfg, [item], () => ['helm'], () => now);
  assert.throws(() => readFileSync(join(dir, 'bin', 'stdin')), 'nothing moved, so no call');
  fakeHerdr(join(dir, 'bin'), 'Now a different screen\n');
  process.env.ORCH_CLAUDE = fakeClaude(join(dir, 'bin'), 'boom', 1);
  await nowRound(dir, cfg, [item], () => ['helm'], () => now);
  const after = loadCache(dir);
  assert.deepEqual([after.workers.helm.text, after.workers.helm.stale, after.workers.helm.error], ['Checking the sprites render.', true, 'boom']);
  assert.deepEqual(after.calls.map(c => c.ok), [true, false]);
  await nowRound(dir, { backend: 'off' }, [item], () => ['helm'], () => now + 1e6);
  assert.equal(loadCache(dir).calls.length, 2, 'off asks nothing');
});

test('a slow round that began before a worker started keeps that worker\'s line when it writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-now-'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; delete process.env.ORCH_CLAUDE; rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, 'bin'));
  fakeHerdr(join(dir, 'bin'), 'working\n');
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  // helm's call takes 1.5 s, visor's answers at once.
  writeFileSync(join(dir, 'bin', 'claude'), `#!/bin/bash
in=$(cat)
case "$in" in *"Worker: helm"*) sleep 1.5; w=helm ;; *) w=visor ;; esac
printf '{"is_error":false,"result":"{\\\\"now\\\\":\\\\"%s line\\\\"}"}' "$w"
`, { mode: 0o755 });
  process.env.ORCH_CLAUDE = join(dir, 'bin', 'claude');
  const item = (name: string) => {
    const w = { name, kind: 'claude', repo: 'evr', worktree: `/w/${name}`, pane: `w1:${name}`, sid: name, started: '2026-12-18 10:00', status: 'running' } as Worker;
    return { name, id: name, pane: w.pane, lane: lane(w, { calls: [], marks: [], images: [] }, Date.now()), calls: [] };
  };
  const running = ['helm'];
  const cfg = { backend: 'haiku' as const, model: 'haiku' };
  const slow = nowRound(dir, cfg, [item('helm')], () => running);
  await new Promise(r => setTimeout(r, 300));
  running.push('visor');
  await nowRound(dir, cfg, [item('visor')], () => running);
  assert.equal(loadCache(dir).workers.visor?.text, 'visor line');
  await slow;
  const c = loadCache(dir);
  assert.deepEqual([c.workers.helm?.text, c.workers.visor?.text], ['helm line', 'visor line'], 'the slow write kept visor');
  assert.equal(c.calls.length, 2);
});

test('the watcher says a looping or waiting Now line as one STALLED line, remembered across a re-arm', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orch-now-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const d of ['feed', 'leads', 'ideas', 'progress', 'bin']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'ideas', 'off'), '');
  writeFileSync(join(root, 'ideas', 'config.json'), '{"adapter":"mock"}');
  writeFileSync(join(root, 'bin', 'herdr'), '#!/bin/bash\necho \'{"result":{"agents":[]}}\'\n', { mode: 0o755 });
  writeFileSync(join(root, 'workers.json'), JSON.stringify([
    { name: 'helm', repo: 'orch', sid: 'h1', pane: 'w1:p2', worktree: join(root, 'helm'), status: 'running', branch: 'orch/helm', task: 't', workspace: 'w', started: '' },
    { name: 'visor', repo: 'orch', sid: 'v1', pane: 'w1:p3', worktree: join(root, 'visor'), status: 'running', branch: 'orch/visor', task: 't', workspace: 'w', started: '' },
  ]));
  const at = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(join(root, 'progress', 'now.json'), JSON.stringify({ calls: [], workers: {
    helm: { id: '|h1|w1:p2', key: 'k', tried: at, at, text: 'Running the same failing capture test again.', flags: ['looping'] },
    visor: { id: '|v1|w1:p3', key: 'k', tried: at, at, text: 'Socketing the visor, past its estimate.', flags: ['overrun'] },
  } }));
  const arm = async () => {
    const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'watch.ts')], {
      env: { ...process.env, ORCH_DIR: root, ORCH_SID: 'orch0001', ORCH_QUEUE: 'off', ORCH_STALL_CHECK_MS: '200', PATH: `${join(root, 'bin')}:${process.env.PATH}` },
    });
    const lines: string[] = [];
    createInterface({ input: p.stdout }).on('line', l => lines.push(l));
    await new Promise(r => setTimeout(r, 2500));
    await new Promise(r => { p.on('exit', r); p.kill(); });
    return lines.filter(l => l.startsWith('STALLED'));
  };
  assert.deepEqual(await arm(), ['STALLED worker helm [w1:p2] looping (Now line flag; read the pane)']);
  assert.ok(JSON.parse(readFileSync(join(root, 'stalled.json'), 'utf8'))['now:helm:|h1|w1:p2']);
  assert.deepEqual(await arm(), [], 'said once');
});

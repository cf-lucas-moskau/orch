import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hook = join(import.meta.dirname, '..', 'hooks', 'orch-feed.sh');
const run = (dir: string, payload: object | string, env: Record<string, string> = {}) => execFileSync('bash', [hook],
  { input: typeof payload === 'string' ? payload : JSON.stringify(payload), env: { ...process.env, ORCH_DIR: dir, CLAUDE_CODE_ENTRYPOINT: 'cli', ...env } });
const lines = (dir: string) => {
  const f = readdirSync(join(dir, 'feed'));
  return f.flatMap(n => readFileSync(join(dir, 'feed', n), 'utf8').trim().split('\n')).map(l => JSON.parse(l));
};
const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'orch-')); return d; };

test('appends one compact line per event', () => {
  const d = fresh();
  run(d, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/x', prompt: 'first line\nsecond' });
  run(d, { session_id: 's1', hook_event_name: 'Notification', cwd: '/x', message: 'needs permission' });
  const [a, b] = lines(d);
  assert.equal(a.sid, 's1'); assert.equal(a.event, 'UserPromptSubmit'); assert.equal(a.prompt, 'first line');
  assert.match(a.ts, /^\d{4}-\d\d-\d\dT/);
  assert.equal(b.msg, 'needs permission');
  assert.equal(a.head, 'first line second', 'a prompt keeps its head on one line, for its topic tag');
  assert.equal('head' in b, false, 'only prompts have a head');
});

test('a watcher prompt keeps the event its first line hides, cut at 1000 characters', () => {
  const d = fresh();
  run(d, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/x', prompt: `<task-notification>\n<event>DONE worker todo-open [w1:p1] ab: ${'x'.repeat(2000)}</event>` });
  const [a] = lines(d);
  assert.equal(a.prompt, '<task-notification>');
  assert.equal(a.head.length, 1000);
  assert.match(a.head, /^<task-notification> <event>DONE worker todo-open \[w1:p1\]/);
});

test('Stop takes the last assistant text from the transcript', () => {
  const d = fresh();
  const tp = join(d, 't.jsonl');
  writeFileSync(tp, [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'earlier' }] } },
    { type: 'user', message: { content: 'hi' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'All tests green.' }] } },
  ].map(o => JSON.stringify(o)).join('\n') + '\n');
  run(d, { session_id: 's2', hook_event_name: 'Stop', cwd: '/x', transcript_path: tp });
  assert.equal(lines(d)[0].msg, 'All tests green.');
});

test('prefers last_assistant_message when the payload has it', () => {
  const d = fresh();
  run(d, { session_id: 's3', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: 'from payload' });
  assert.equal(lines(d)[0].msg, 'from payload');
});

test('does nothing and exits 0 when the orch dir is missing', () => {
  const d = join(fresh(), 'nope');
  run(d, { session_id: 's4', hook_event_name: 'Stop' });
  assert.ok(!existsSync(d));
});

test('headless claude -p runs leave no line; codex started from one still does', () => {
  const d = fresh();
  run(d, { session_id: 'h1', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: '{"doors": 3}' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  run(d, { session_id: 'h2', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: 'ok' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' });
  run(d, { session_id: 'c1', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: 'codex done' }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', ORCH_AGENT: 'codex' });
  run(d, { session_id: 'i1', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: 'interactive done' });
  assert.deepEqual(lines(d).map(l => l.sid), ['c1', 'i1']);
});

test('exits 0 on garbage input', () => {
  const d = fresh(); mkdirSync(join(d, 'feed'));
  run(d, 'not json');
});

test('keeps the end of long messages in tail, where questions usually are', () => {
  const d = fresh();
  const long = 'x'.repeat(1000) + ' Should I push?';
  run(d, { session_id: 's5', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: long });
  const [e] = lines(d);
  assert.equal(e.msg.length, 400);
  assert.ok(e.tail.endsWith('Should I push?'));
  assert.equal(e.tail.length, 300);
});

test('codex permission requests land as blocked-style notifications tagged codex', () => {
  const d = fresh();
  execFileSync('bash', [hook], {
    input: JSON.stringify({ session_id: 'c1', hook_event_name: 'PermissionRequest', cwd: '/x', turn_id: 't', tool_name: 'Bash', tool_input: { command: 'rm -rf build', description: 'delete build dir' } }),
    env: { ...process.env, ORCH_DIR: d, ORCH_AGENT: 'codex' },
  });
  execFileSync('bash', [hook], {
    input: JSON.stringify({ session_id: 'c1', hook_event_name: 'Stop', cwd: '/x', last_assistant_message: 'Done. Push it?' }),
    env: { ...process.env, ORCH_DIR: d, ORCH_AGENT: 'codex' },
  });
  const [a, b] = lines(d);
  assert.equal(a.event, 'Notification');
  assert.equal(a.msg, 'Codex needs your permission: delete build dir');
  assert.equal(a.agent, 'codex');
  assert.equal(b.msg, 'Done. Push it?');
});

test('a turn that ends on an API error keeps the error, its details and the shown message', () => {
  const d = fresh();
  run(d, { session_id: 's9', hook_event_name: 'StopFailure', cwd: '/x', error: 'unknown', error_details: 'socket hang up', last_assistant_message: 'API Error: Connection lost' });
  run(d, { session_id: 's9', hook_event_name: 'StopFailure', cwd: '/x', error: 'rate_limit' });
  const [a, b] = lines(d);
  assert.equal(a.event, 'StopFailure');
  assert.equal(a.msg, 'API error: unknown | socket hang up | API Error: Connection lost');
  assert.equal(b.msg, 'API error: rate_limit');
  run(d, { session_id: 's9', hook_event_name: 'StopFailure', cwd: '/x', error: 529 });
  assert.equal(lines(d)[2].msg, 'API error: 529', 'an error that is no string still lands');
});

const tools = (dir: string) => {
  const f = join(dir, 'feed', 'tools');
  return existsSync(f) ? readdirSync(f).flatMap(n => readFileSync(join(f, n), 'utf8').trim().split('\n')).map(l => JSON.parse(l)) : [];
};
const turnLines = (dir: string) => existsSync(join(dir, 'feed')) ? readdirSync(join(dir, 'feed')).filter(n => n.endsWith('.jsonl')).length : 0;

test('every tool call is one heartbeat line in feed/tools, apart from the turn events, without its output or secrets', () => {
  const d = fresh();
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Bash',
    tool_input: { command: 'GH_TOKEN=ghp_abc curl -H "Authorization: Bearer xyz" --token=t0k https://x && blender -b x.blend -o shots/front.png' },
    tool_response: { stdout: 'OUTPUT-SHOULD-NOT-LAND' } });
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Write', tool_input: { file_path: '/w/a/out/a.png', content: 'BODY-SHOULD-NOT-LAND' } });
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'TodoWrite',
    tool_input: { todos: [{ content: 'Study', status: 'completed', activeForm: 'Studying' }, { content: 'Model', status: 'in_progress', activeForm: 'Modelling' }] } });
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'TaskUpdate', tool_input: { taskId: '2', status: 'completed' } });
  const [bash, write, todo, task] = tools(d);
  assert.deepEqual(Object.keys(bash), ['ts', 'sid', 'event', 'cwd', 'agent', 'tool', 'target', 'paths']);
  assert.equal(bash.target, 'GH_TOKEN=… curl -H "Authorization: … … --token=… https://x && blender -b x.blend', 'redacted, then cut at 80 characters');
  assert.deepEqual(bash.paths, ['shots/front.png']);
  assert.deepEqual([write.tool, write.target, write.paths], ['Write', '/w/a/out/a.png', ['/w/a/out/a.png']]);
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Edit', tool_input: { file_path: '/private/tmp/claude-501/s/532201965528/scratchpad/x.py' } });
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Bash', tool_input: { command: 'curl https://x?k=sk0123456789012345678901234567890123456789abc' } });
  assert.deepEqual(tools(d).slice(-2).map(l => l.target), ['/private/tmp/claude-501/s/532201965528/scratchpad/x.py', 'curl https://x?…'],'a long path stays, a long opaque string goes');
  assert.deepEqual(todo.plan, [{ text: 'Study', status: 'completed' }, { text: 'Model', status: 'in_progress' }]);
  assert.deepEqual(task.task, { id: '2', status: 'completed' });
  const all = readFileSync(join(d, 'feed', 'tools', readdirSync(join(d, 'feed', 'tools'))[0]), 'utf8');
  assert.ok(!/SHOULD-NOT-LAND|ghp_abc|xyz|t0k/.test(all), 'no output, no file body, no secret');
  assert.equal(turnLines(d), 0, 'the turn feed stays as it was');
});

test('codex tool calls: a shell command as an array, apply_patch\'s files, update_plan given as a JSON string', () => {
  const d = fresh();
  const codex = (p: object) => run(d, p, { ORCH_AGENT: 'codex' });
  codex({ session_id: 'c1', hook_event_name: 'PostToolUse', cwd: '/w/b', tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'npm test'] } });
  codex({ session_id: 'c1', hook_event_name: 'PostToolUse', cwd: '/w/b', tool_name: 'apply_patch', tool_input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: docs/shot.png\n*** End Patch' });
  codex({ session_id: 'c1', hook_event_name: 'PostToolUse', cwd: '/w/b', tool_name: 'update_plan', tool_input: JSON.stringify({ plan: [{ step: 'Read the code', status: 'completed' }, { step: 'Write it', status: 'in_progress' }] }) });
  const [sh, patch, plan] = tools(d);
  assert.deepEqual([sh.agent, sh.target], ['codex', 'bash -lc npm test']);
  assert.deepEqual([patch.target, patch.paths], ['src/a.ts', ['docs/shot.png']]);
  assert.deepEqual(plan.plan, [{ text: 'Read the code', status: 'completed' }, { text: 'Write it', status: 'in_progress' }]);
});

test('a prompt that mentions PostToolUse is still a prompt, and headless runs leave no heartbeat', () => {
  const d = fresh();
  run(d, { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/x', prompt: 'why does PostToolUse fire twice?' });
  run(d, { session_id: 'h1', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Bash', tool_input: { command: 'ls' } }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  assert.deepEqual(tools(d), []);
  assert.equal(lines(d)[0].prompt, 'why does PostToolUse fire twice?');
});

test('the heartbeat blanks every credential form it can see, in the target and in image paths, and leaves plain commands alone', () => {
  const d = fresh();
  const cases: [string, string][] = [
    ['git clone https://lucas:hunter2@github.com/o/r.git', 'git clone https://…@github.com/o/r.git'],
    ['psql postgres://u:s3cret@db:5432/x', 'psql postgres://…@db:5432/x'],
    ['curl --user "alice:top secret" https://x', 'curl --user … https://x'],
    ["curl -u 'bob:pw word' https://x", 'curl -u … https://x'],
    ['curl -u bob:pw https://x', 'curl -u … https://x'],
    ['mysql -pSecret -h db', 'mysql -p… -h db'],
    ['sshpass -p secret ssh host', 'sshpass -p … ssh host'],
    ['tool --password "a b" go', 'tool --password … go'],
    ['aws_secret_access_key=abc123 key=k1 x', 'aws_secret_access_key=… key=… x'],
    ['curl "https://x?a=1&sig=abcd&b=2"', 'curl "https://x?a=1&sig=…&b=2"'],
    ['pwd=zzz my_token: qq api-key=v', 'pwd=… my_token: … api-key=…'],
    ['curl -H "X-Auth-Token: zz9" https://x', 'curl -H "X-Auth-Token: …" https://x'],
    ['GH_TOKEN=abc ls', 'GH_TOKEN=… ls'],
    ['vercel deploy --token abcd1234efgh5678', 'vercel deploy --token …'],
    ['heroku config --api-key 0123abcd', 'heroku config --api-key …'],
    ['tool --secret s3cr3t --app x', 'tool --secret … --app x'],
    ['tool --password hunter2', 'tool --password …'],
    ['tool --auth "user pw" go', 'tool --auth … go'],
    ['tool --client-secret abc --access-token def', 'tool --client-secret … --access-token …'],
    ['tool -password pw1', 'tool -password …'],
    ['gh secret set X --body s3cr3t', 'gh secret set X --body …'],
    ["sshpass -p 'two words' ssh h", 'sshpass -p … ssh h'],
    ['git commit --author "Lucas M" -m x', 'git commit --author "Lucas M" -m x'],
    ['tool --token --verbose', 'tool --token --verbose'],
    ['git push -u origin main', 'git push -u origin main'],
    ['find . -name x -print; mkdir -p dir', 'find . -name x -print; mkdir -p dir'],
    ['echo basicstuff ok', 'echo basicstuff ok'],
  ];
  for (const [command] of cases) run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Bash', tool_input: { command } });
  assert.deepEqual(tools(d).map(l => l.target), cases.map(c => c[1]));
  run(d, { session_id: 's1', hook_event_name: 'PostToolUse', cwd: '/w/a', tool_name: 'Bash', tool_input: { command: 'curl -o shots/a.png https://u:pw@cdn/x.png && cp TOKEN=zz/b.png shots/c.png' } });
  assert.deepEqual(tools(d).at(-1).paths, ['shots/a.png', 'shots/c.png'], 'an image path holding a credential is left out');
  assert.ok(!/hunter2|s3cret|s3cr3t|abcd1234|0123abcd|user pw|two words|pw1|top secret|pw word|bob:pw|Secret|abc123|zzz|zz9|u:pw/.test(readFileSync(join(d, 'feed', 'tools', readdirSync(join(d, 'feed', 'tools'))[0]), 'utf8')));
});

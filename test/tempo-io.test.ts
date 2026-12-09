// orch tempo end to end against a mocked Jira + Tempo server and a throwaway keychain item. The real APIs are never called.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gather } from '../src/tempo-io.ts';
import { join } from 'node:path';

const tag = randomUUID().slice(0, 8);
const SERVICE = `orch-test-tempo-${tag}`;
const TOKEN_T = `tempo-secret-${tag}`, TOKEN_A = `atl-secret-${tag}`;
const DATE = '2026-12-07'; // a Monday
const root = mkdtempSync(join(tmpdir(), 'orch-tempo-'));
const repo = join(root, 'orchrepo');
let server: Server, base = '';
let existing: any[] = [], required = 28800;
let concurrent: any[] = []; // worklogs someone books after the plan was read: shown from the second read on
let worklogReads = 0;
let failOnce: number | null = null; // an issue id whose next POST fails, as a partial booking does
const posted: any[] = [], authHeaders: string[] = [], requests: string[] = [];

const KEYS: Record<string, { id: string }> = { 'INN-1': { id: '101' }, 'INN-9': { id: '109' } };
before(async () => {
  server = createServer((req, res) => {
    authHeaders.push(String(req.headers.authorization));
    requests.push(`${req.method} ${req.url!.split('?')[0]}`);
    const url = new URL(req.url!, base);
    const send = (j: unknown, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (url.pathname === '/rest/api/3/myself') return send({ accountId: 'acc-1' });
    const issue = url.pathname.match(/^\/rest\/api\/3\/issue\/(.+)$/)?.[1];
    if (issue) {
      const byKey = KEYS[issue], byId = Object.entries(KEYS).find(([, v]) => v.id === issue);
      return byKey ? send({ id: byKey.id, key: issue }) : byId ? send({ id: issue, key: byId[0] }) : send({}, 404);
    }
    if (url.pathname === '/tempo/user-schedule/acc-1') return send({ results: [{ date: DATE, requiredSeconds: required }] });
    if (url.pathname === '/tempo/worklogs/user/acc-1') return send({ results: ++worklogReads >= 2 ? [...existing, ...concurrent] : existing, metadata: {} });
    if (url.pathname === '/tempo/worklogs' && req.method === 'POST') {
      let b = ''; req.on('data', d => b += d);
      req.on('end', () => { const j = JSON.parse(b); if (j.issueId === failOnce) { failOnce = null; return send({ errors: [{ message: 'boom' }] }, 500); } posted.push(j); existing.push({ issue: { id: j.issueId }, timeSpentSeconds: j.timeSpentSeconds, startDate: j.startDate, description: j.description }); send({ tempoWorklogId: posted.length }); });
      return;
    }
    send({ error: 'nope' }, 404);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  mkdirSync(join(root, 'tempo'), { recursive: true });
  mkdirSync(join(root, 'feed'), { recursive: true });
  mkdirSync(join(root, 'decisions'), { recursive: true });
  writeFileSync(join(root, 'tempo/config.json'), JSON.stringify({ site: base, email: 'me@example.com', tempoUrl: `${base}/tempo`, sources: ['feed'] }));
  writeFileSync(join(root, 'tempo/rules.json'), JSON.stringify({ rules: [{ match: 'orchrepo', issue: 'INN-1', description: 'Orchestrierung', attributes: { _Account_: 'A1' } }] }));
  mkdirSync(repo);
  spawnSync('git', ['init', '-q', repo]);
  writeFileSync(join(root, 'feed', `${DATE}.jsonl`), ['09:00', '09:10', '09:20'].map(t => JSON.stringify({ ts: `${DATE}T${t}:00Z`, sid: 's', event: 'Stop', cwd: repo })).join('\n') + '\n');
});
after(() => {
  server.close();
  spawnSync('security', ['delete-generic-password', '-a', process.env.USER!, '-s', `${SERVICE}-tempo`]);
  spawnSync('security', ['delete-generic-password', '-a', process.env.USER!, '-s', `${SERVICE}-atlassian`]);
});

const orch = (args: string[], input?: string) => new Promise<{ code: number; out: string }>(res => {
  const c = execFile(process.execPath, [...process.execArgv, '--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '../src/orch.ts'), 'tempo', ...args],
    { env: { ...process.env, ORCH_DIR: root, ORCH_TEMPO_SERVICE: SERVICE } }, (e: any, stdout, stderr) => res({ code: e?.code ?? 0, out: stdout + stderr }));
  c.stdin!.end(input ?? '');
});

test('keys are stored from stdin and never echoed; without them nothing runs', async () => {
  const none = await orch(['book', DATE]);
  assert.notEqual(none.code, 0);
  assert.match(none.out, /missing key: tempo, atlassian/);
  const a = await orch(['key', 'tempo'], `${TOKEN_T}\n`);
  const b = await orch(['key', 'atlassian'], `${TOKEN_A}\n`);
  assert.equal(a.code + b.code, 0);
  for (const o of [a.out, b.out, none.out]) assert.ok(!o.includes(TOKEN_T) && !o.includes(TOKEN_A));
  assert.match((await orch(['status'])).out, /tempo key: stored\natlassian key: stored/);
  assert.ok(!readFileSync(join(root, 'tempo/config.json'), 'utf8').includes(TOKEN_T));
});

test('dry run prints the table and posts nothing; the tokens only travel as headers', async () => {
  const r = await orch(['book', DATE]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /target 8 h, already booked 0 h/);
  assert.match(r.out, /\| INN-1 \| 8 \| Orchestrierung \|/);
  assert.match(r.out, /dry run/);
  assert.deepEqual(posted, []);
  assert.ok(authHeaders.some(h => h === `Bearer ${TOKEN_T}`));
  assert.ok(authHeaders.some(h => h === `Basic ${Buffer.from(`me@example.com:${TOKEN_A}`).toString('base64')}`));
  assert.ok(!r.out.includes(TOKEN_T) && !r.out.includes(TOKEN_A));
});

// Every booking goes through a decision Lucas accepted: file one with run, accept it, return its id.
async function acceptRun(date: string): Promise<string> {
  const r = await orch(['run', date]);
  assert.equal(r.code, 0, r.out);
  const id = r.out.match(/(D-\d+)(\.md| already proposes it)/)?.[1] ?? assert.fail(`no decision filed: ${r.out}`);
  const file = join(root, 'decisions', `${id}.md`);
  writeFileSync(file, readFileSync(file, 'utf8').replace('Status: open', 'Status: accepted'));
  return id;
}

test('--apply without an accepted decision refuses and books nothing', async () => {
  const before = posted.length;
  const r = await orch(['book', DATE, '--apply']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /--apply needs --accepted D-NN/);
  assert.equal(posted.length, before);
});

test('an accepted decision books once; a second run books nothing (idempotent)', async () => {
  const id = await acceptRun(DATE);
  const r = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /booked 1 worklogs/);
  assert.deepEqual(posted.map(p => ({ issueId: p.issueId, sec: p.timeSpentSeconds, date: p.startDate, auth: p.authorAccountId, attr: p.attributes })),
    [{ issueId: 101, sec: 28800, date: DATE, auth: 'acc-1', attr: [{ key: '_Account_', value: 'A1' }] }]);
  const again = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.match(again.out, /nothing left to book|already booked 8 of 8/);
  assert.equal(posted.length, 1);
});

test('a retry after a partial booking posts only the row that failed, never the booked one again', async () => {
  existing = []; posted.length = 0; worklogReads = 0;
  const plan = { date: DATE, targetHours: 8, rows: [{ issue: 'INN-1', hours: 2, description: 'first' }, { issue: 'INN-9', hours: 6, description: 'second' }] };
  writeFileSync(join(root, 'decisions', 'D-90.md'), `# D-90: Book ${DATE} in Tempo?\n\n- Session: tempo (routine)\n- Opened: 2026-12-07 18:00\n- Status: accepted\n\n## Options\n1. Book as shown\n\n<!-- tempo-plan ${JSON.stringify(plan)} -->\n\n## Recommendation\n\n## Outcome\n`);
  failOnce = 109;
  const first = await orch(['book', DATE, '--apply', '--accepted', 'D-90']);
  assert.notEqual(first.code, 0, 'the failed post fails the run');
  assert.deepEqual(posted.map(p => [p.issueId, p.timeSpentSeconds / 3600]), [[101, 2]]);
  const retry = await orch(['book', DATE, '--apply', '--accepted', 'D-90']);
  assert.equal(retry.code, 0, retry.out);
  assert.deepEqual(posted.map(p => [p.issueId, p.timeSpentSeconds / 3600]), [[101, 2], [109, 6]], 'INN-1 not again, INN-9 at its full 6 h');
  assert.match((await orch(['book', DATE, '--apply', '--accepted', 'D-90'])).out, /nothing left to book/);
  assert.equal(posted.length, 2);
  rmSync(join(root, 'decisions', 'D-90.md'));
});

test('only the gap up to the daily target is filled, and a holiday from the schedule is skipped', async () => {
  existing = [{ issue: { id: '109' }, timeSpentSeconds: 5 * 3600, startDate: DATE, description: 'by hand' }];
  posted.length = 0;
  const id = await acceptRun(DATE);
  const r = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.match(r.out, /already booked 5 h/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].timeSpentSeconds, 3 * 3600);
  existing = []; required = 0;
  const hol = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.match(hol.out, /holiday/);
  assert.equal(posted.length, 1);
  required = 28800;
});

test('weekends are skipped without touching the API for bookings', async () => {
  const before = posted.length;
  const r = await orch(['book', '2026-12-06']);
  assert.match(r.out, /nothing to book: weekend/);
  assert.equal(posted.length, before);
});

test('run files one decision with the plan and why; book --accepted needs it accepted, then books exactly that', async () => {
  existing = []; posted.length = 0;
  const run = await orch(['run', DATE]);
  assert.equal(run.code, 0, run.out);
  const id = run.out.match(/(D-\d+)\.md/)![1];
  const file = join(root, 'decisions', `${id}.md`);
  const md = readFileSync(file, 'utf8');
  assert.match(md, /Book 2026-12-07 in Tempo\?/);
  assert.match(md, /\| INN-1 \| 8 \|/);
  assert.match(md, /## Why[\s\S]*\*\*INN-1\*\* \(8 h\)\n- /);
  assert.match((await orch(['run', DATE])).out, new RegExp(`${id} already proposes it`));
  assert.equal(posted.length, 0);

  const early = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.notEqual(early.code, 0);
  assert.match(early.out, /not accepted/);
  writeFileSync(file, md.replace('Status: open', 'Status: accepted'));
  const ok = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.equal(ok.code, 0, ok.out);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].timeSpentSeconds, 28800);
  const twice = await orch(['book', DATE, '--apply', '--accepted', id]);
  assert.match(twice.out, /nothing left to book/);
  assert.equal(posted.length, 1);
});

test('run never books, even with mode auto left in the config', async () => {
  existing = []; posted.length = 0;
  writeFileSync(join(root, 'tempo/config.json'), JSON.stringify({ site: base, email: 'me@example.com', tempoUrl: `${base}/tempo`, sources: ['feed'], mode: 'auto' }));
  const r = await orch(['run', DATE]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /D-\d+\.md/);
  assert.equal(posted.length, 0);
});

test('the day is re-read right before posting: what someone booked meanwhile is trimmed off and shown', async () => {
  existing = []; posted.length = 0; worklogReads = 0;
  const id = await acceptRun(DATE);
  worklogReads = 0;
  concurrent = [{ issue: { id: '109' }, timeSpentSeconds: 3 * 3600, startDate: DATE, description: 'booked meanwhile' }];
  const r = await orch(['book', DATE, '--apply', '--accepted', id]);
  concurrent = [];
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /trimmed to the remaining target[\s\S]*already booked 3 h[\s\S]*\| INN-1 \| 5 \|/);
  assert.deepEqual(posted.map(p => p.timeSpentSeconds), [5 * 3600]);
});

test('a mail sent at 00:30 Berlin time counts for that Berlin day, not the UTC day before', () => {
  const run = (_c: string, a: string[]) => ({ status: 0, stderr: '', stdout: a.includes('mail')
    ? JSON.stringify([{ subject: 'spät', from: { email: 'me@example.com' }, sent: '2026-12-02T23:30:00Z' }, { subject: 'zu früh', from: { email: 'me@example.com' }, sent: '2026-12-03T23:30:00Z' }])
    : '[]' });
  const g = gather(root, { site: base, email: 'me@example.com', sources: ['mail'] }, '2026-12-03', run);
  assert.deepEqual(g.signals.map(s => s.text), ['spät']);
});

test('booking looks up no issues for existing worklogs; learn asks Jira once per issue, not per worklog', async () => {
  const wl = (id: string) => ({ issue: { id }, timeSpentSeconds: 3600, startDate: DATE, description: 'x' });
  existing = [wl('101'), wl('101'), wl('101'), wl('109'), wl('109')];
  requests.length = 0; worklogReads = 0;
  await orch(['book', DATE]);
  assert.deepEqual(requests.filter(q => q.includes('/issue/')), [], 'durations are enough for a day');
  requests.length = 0;
  await orch(['learn', '4']);
  assert.deepEqual(requests.filter(q => q.includes('/issue/')).sort(), ['GET /rest/api/3/issue/101', 'GET /rest/api/3/issue/109']);
});

test('the m365 queries are bounded to the one day, so a past day does not page newer mail', () => {
  const calls: string[][] = [];
  const run = (_c: string, a: string[]) => { calls.push(a); return { status: 0, stdout: '[]', stderr: '' }; };
  gather(root, { site: base, email: 'me@example.com', sources: ['calendar', 'mail'] }, '2026-12-03', run);
  const [cal, mail] = calls.map(a => a.slice(1).join(' '));
  assert.match(cal, /calendar 1 --since 2026-12-03 --until 2026-12-04 --json$/);
  assert.match(mail, /mail --since 2026-12-03 --until 2026-12-04 --json$/);
});

test('learn drafts rules from past worklogs and does not overwrite existing ones', async () => {
  existing = [{ issue: { id: '101' }, timeSpentSeconds: 28800, startDate: DATE, description: 'Orchestrierung Tempo', attributes: { values: [{ key: '_Account_', value: 'A1' }] } }];
  const r = await orch(['learn', '4']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /INN-1: 1 worklogs on 1 days, 8 h\/day/);
  assert.match(r.out, /rules.json exists, not touched/);
});

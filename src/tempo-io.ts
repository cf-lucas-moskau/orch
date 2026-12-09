// orch tempo: book Lucas's work hours in Tempo (Jira Cloud) from what orch already knows about the day.
//   key tempo|atlassian    store a token from stdin in the keychain (never in the repo, logs or output)
//   learn [weeks]          read the last weeks of worklogs and draft tempo/rules.json
//   day [date]             what the day looked like: the signals orch has, by source
//   book [date] [--apply --accepted D-NN]  the plan for the day as a table; --apply posts what accepted decision D-NN showed, never anything else
//   run [date]             the evening routine: files a decision with the plan and why; nothing is booked without Lucas's accept
//   status                 config and keys, no network
// Local files (gitignored): tempo/config.json {site, email, cloudId?, ...}, tempo/rules.json (the mapping, edit freely).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { decisionSkeleton, nextDecisionNumber, parseDecision } from './brief.ts';
import { readItem, writeItem } from './accounts-io.ts';
import {
  absentFrom, absenceDefault, berlinDate, buildPlan, calendarSignals, dropDuplicateTranscripts, feedSignals, learnRules, parsePlanMarker, planMarker, renderPlan, renderWhy, trimToRoom, typicalDay, unbooked,
  type Existing, type PastLog, type Plan, type Rules, type Signal,
} from './tempo.ts';

export type Config = {
  site: string; email: string; tempoUrl?: string; cloudId?: string; codeDir?: string; vaultDir?: string;
  gitAuthors?: string[]; sources?: string[]; m365?: string;
};
const KINDS = ['tempo', 'atlassian'] as const;
type Kind = typeof KINDS[number];
const SERVICE = (k: Kind) => `${process.env.ORCH_TEMPO_SERVICE ?? 'orch-tempo'}-${k}`;
const DEFAULT_SOURCES = ['calendar', 'mail', 'teams', 'feed', 'git', 'transcripts', 'notes'];
const ymd = (d: Date) => d.toLocaleDateString('sv-SE');
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const hours = (sec: number) => sec / 3600;

const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; } };
const dirOf = (root: string) => join(root, 'tempo');
export const loadConfig = (root: string): Config | undefined => readJson(join(dirOf(root), 'config.json'));
export const loadRules = (root: string): Rules => readJson(join(dirOf(root), 'rules.json')) ?? { rules: [] };
function writeLocal(root: string, name: string, v: unknown) {
  mkdirSync(dirOf(root), { recursive: true });
  writeFileSync(join(dirOf(root), name), JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
}

// ---- the two APIs. Tokens are read from the keychain per call and only ever go into a header. ----
class ApiError extends Error {}
async function call(url: string, headers: Record<string, string>, init: { method?: string; body?: unknown } = {}): Promise<any> {
  let r: Response;
  try {
    r = await fetch(url, { method: init.method ?? 'GET', headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: init.body ? JSON.stringify(init.body) : undefined, signal: AbortSignal.timeout(30_000) });
  } catch (e: any) { throw new ApiError(`${init.method ?? 'GET'} ${new URL(url).pathname}: ${e.cause?.code ?? e.message}`); }
  if (!r.ok) throw new ApiError(`${init.method ?? 'GET'} ${new URL(url).pathname}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? undefined : r.json();
}

export function clients(cfg: Config) {
  const tempoTok = readItem(SERVICE('tempo')), atlTok = readItem(SERVICE('atlassian'));
  if (!tempoTok || !atlTok) throw new ApiError(`missing key: ${[!tempoTok && 'tempo', !atlTok && 'atlassian'].filter(Boolean).join(', ')} (orch tempo key <tempo|atlassian>, token on stdin)`);
  const site = cfg.site.replace(/\/$/, ''), tempoUrl = (cfg.tempoUrl ?? 'https://api.tempo.io/4').replace(/\/$/, '');
  const jiraH = { Authorization: `Basic ${Buffer.from(`${cfg.email}:${atlTok}`).toString('base64')}` };
  const tempoH = { Authorization: `Bearer ${tempoTok}` };
  // A scoped API token only works through the gateway (cloudId from <site>/_edge/tenant_info).
  const jiraBase = cfg.cloudId ? `https://api.atlassian.com/ex/jira/${cfg.cloudId}` : site;
  const jira = (path: string) => call(`${jiraBase}/rest/api/3${path}`, jiraH);
  const tempo = (path: string, init?: { method?: string; body?: unknown }) => call(`${tempoUrl}${path}`, tempoH, init);
  const issueIds = new Map<string, Promise<string>>(), issueKeys = new Map<string, Promise<string>>();
  return {
    accountId: async (): Promise<string> => (await jira('/myself')).accountId,
    issueId: (key: string) => {
      if (!issueIds.has(key)) issueIds.set(key, jira(`/issue/${encodeURIComponent(key)}?fields=summary`).then(j => String(j.id)));
      return issueIds.get(key)!;
    },
    issueKey: (id: string) => {
      if (!issueKeys.has(id)) issueKeys.set(id, jira(`/issue/${encodeURIComponent(id)}?fields=summary`).then(j => String(j.key)));
      return issueKeys.get(id)!;
    },
    worklogs: async (accountId: string, from: string, to: string) => {
      const out: any[] = [];
      let next: string | undefined = `/worklogs/user/${accountId}?from=${from}&to=${to}&limit=1000`;
      while (next) {
        const j: any = await tempo(next);
        out.push(...(j.results ?? []));
        const n: string | undefined = j.metadata?.next;
        next = n ? n.replace(tempoUrl, '') : undefined;
      }
      return out;
    },
    schedule: async (accountId: string, from: string, to: string): Promise<{ date: string; requiredSeconds: number }[]> =>
      (await tempo(`/user-schedule/${accountId}?from=${from}&to=${to}`)).results ?? [],
    post: (body: unknown) => tempo('/worklogs', { method: 'POST', body }),
  };
}
type Clients = ReturnType<typeof clients>;

// At most `limit` calls in flight; results keep their order.
async function mapLimit<T, R>(xs: T[], limit: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, xs.length) }, async () => {
    while (next < xs.length) { const i = next++; out[i] = await f(xs[i]); }
  }));
  return out;
}

// Issue keys cost a Jira request per distinct issue, so only `learn` asks for them; booking needs durations only.
async function existingFor(c: Clients, accountId: string, from: string, to: string, withKeys = false): Promise<(Existing & { date: string; attributes?: Record<string, string> })[]> {
  const logs = await c.worklogs(accountId, from, to);
  return mapLimit(logs, 4, async l => ({
    date: l.startDate as string, issue: withKeys ? await c.issueKey(String(l.issue.id)) : String(l.issue.id), hours: hours(l.timeSpentSeconds), description: l.description ?? '',
    attributes: Object.fromEntries((l.attributes?.values ?? []).map((a: any) => [a.key, a.value])),
  }));
}

// ---- the day's signals ----
const sh = (cmd: string, args: string[], cwd?: string) => spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 32 << 20 });
const repoTop = new Map<string, string | undefined>();
function repoName(cwd: string): string | undefined {
  if (!repoTop.has(cwd)) {
    const r = existsSync(cwd) ? sh('git', ['-C', cwd, 'rev-parse', '--show-toplevel']) : undefined;
    // A worker worktree (~/.herdr/worktrees/<repo>/<repo>-<name>) belongs to its repo.
    const top = r?.status === 0 ? r.stdout.trim() : undefined;
    const wt = top?.match(/\/worktrees\/([^/]+)\//)?.[1];
    repoTop.set(cwd, wt ?? top?.split('/').at(-1));
  }
  return repoTop.get(cwd);
}

export type Gathered = { signals: Signal[]; absent: boolean; warnings: string[] };
export function gather(root: string, cfg: Config, date: string, run: (cmd: string, args: string[], cwd?: string) => { status: number | null; stdout: string; stderr: string } = sh): Gathered {
  const want = new Set(cfg.sources ?? DEFAULT_SOURCES);
  const signals: Signal[] = [], warnings: string[] = [];
  let absent = false;
  const m365 = (args: string[]) => {
    const py = cfg.m365 ?? join(homedir(), '.local/share/orch-m365/venv/bin/python');
    const r = run(py, [join(root, 'scripts/m365.py'), ...args, '--json']);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout).trim().split('\n').at(-1) || `exit ${r.status}`);
    return JSON.parse(r.stdout);
  };
  const guard = (name: string, f: () => void) => { if (want.has(name)) try { f(); } catch (e: any) { warnings.push(`${name}: ${e.message}`); } };

  guard('calendar', () => {
    const ev = m365(['calendar', '1', '--since', date, '--until', addDays(date, 1)]);
    signals.push(...calendarSignals(ev, date));
    absent = absentFrom(ev, date, readJson(join(dirOf(root), 'rules.json'))?.absence ?? absenceDefault);
  });
  guard('mail', () => {
    const me = cfg.email.toLowerCase();
    const mails = m365(['mail', '--since', date, '--until', addDays(date, 1)]).filter((m: any) => m.sent && berlinDate(m.sent) === date && JSON.stringify(m.from ?? '').toLowerCase().includes(me));
    for (const m of mails) signals.push({ source: 'mail', text: String(m.subject ?? 'mail'), minutes: 5 });
  });
  guard('teams', () => {
    const chats = m365(['chats', '20', '--since', date]);
    for (const c of chats) {
      const mine = (c.messages ?? []).filter((m: any) => (m.created ?? m.sent) && berlinDate(m.created ?? m.sent) === date && JSON.stringify(m.from ?? '').toLowerCase().includes(cfg.email.toLowerCase())).length;
      if (mine) signals.push({ source: 'teams', text: String(c.topic ?? 'Teams chat'), minutes: Math.min(30, mine * 2) });
    }
  });
  guard('feed', () => {
    const events = [date, addDays(date, 1)].flatMap(d => existsSync(join(root, 'feed', `${d}.jsonl`)) ? readFileSync(join(root, 'feed', `${d}.jsonl`), 'utf8').split('\n') : [])
      .flatMap(l => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } })
      .filter((e: any) => ymd(new Date(e.ts)) === date);
    signals.push(...feedSignals(events, repoName));
  });
  guard('git', () => {
    const codeDir = cfg.codeDir ?? join(homedir(), 'code');
    const mine = ['user.email', 'user.name'].map(k => run('git', ['config', '--global', k]).stdout.trim()).filter(Boolean);
    const authors = cfg.gitAuthors ?? [...new Set([cfg.email, ...mine])];
    const counts = new Map<string, string[]>();
    const dirs = [root, ...(existsSync(codeDir) ? readdirSync(codeDir).map(d => join(codeDir, d)) : [])];
    for (const dir of dirs) {
      const d = dir.split('/').at(-1)!;
      if (!existsSync(join(dir, '.git'))) continue;
      const r = run('git', ['-C', dir, 'log', '--all', '--no-merges', `--since=${date} 00:00`, `--until=${addDays(date, 1)} 00:00`, ...authors.flatMap(a => ['--author', a]), '--pretty=%s'], undefined);
      const subjects = r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
      if (subjects.length) counts.set(d, subjects);
    }
    for (const [repo, subjects] of counts) signals.push({ source: 'commit', repo, text: `${repo}: ${subjects.slice(0, 3).join(', ')}`, minutes: Math.min(120, subjects.length * 15) });
  });
  guard('transcripts', () => {
    const vault = cfg.vaultDir ?? join(homedir(), 'code/audiohh-vault/Meetings');
    const dir = join(vault, date.slice(0, 7));
    const yy = date.slice(2);
    for (const f of existsSync(dir) ? readdirSync(dir).filter(x => x.startsWith(`${yy}-`) && x.endsWith('.md')) : []) {
      const md = readFileSync(join(dir, f), 'utf8');
      const title = md.match(/^title: ['"]?(.+?)['"]?$/m)?.[1] ?? f.replace(/^\d\d-\d\d-\d\d-\d{4}-/, '').replace(/\.md$/, '').replace(/-/g, ' ');
      const mins = Number(md.match(/^duration_minutes: (\d+)/m)?.[1] ?? 0);
      const hm = f.match(/^\d\d-\d\d-\d\d-(\d\d)(\d\d)-/);
      const start = hm ? new Date(`${date}T${hm[1]}:${hm[2]}:00`).getTime() : undefined;
      if (mins) signals.push({ source: 'transcript', text: title, minutes: mins, fixed: true, ...(start ? { start, end: start + mins * 6e4 } : {}) });
    }
  });
  guard('notes', () => {
    const dir = join(root, 'notes');
    for (const f of existsSync(dir) ? readdirSync(dir).filter(x => x === `${date}.md`) : [])
      for (const l of readFileSync(join(dir, f), 'utf8').split('\n').filter(x => x.trim().startsWith('-') || /^\d\d:\d\d/.test(x.trim()))) signals.push({ source: 'note', text: l.replace(/^[-\s]+/, '').slice(0, 140), minutes: 10 });
  });
  return { signals: dropDuplicateTranscripts(signals), absent, warnings };
}

// ---- commands ----
type Out = { log: (m: string) => void; die: (m: string) => never };
const today = () => ymd(new Date());
const isDate = (s?: string): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

async function readStdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s.trim();
}

async function plan(root: string, cfg: Config, date: string, c: Clients): Promise<{ plan: Plan; existing: Existing[]; warnings: string[]; accountId: string }> {
  const accountId = await c.accountId();
  const [existing, schedule] = await Promise.all([existingFor(c, accountId, date, date), c.schedule(accountId, date, date).catch(() => [])]);
  const g = gather(root, cfg, date);
  const day = schedule.find(s => s.date === date);
  const p = buildPlan({ date, signals: g.signals, rules: loadRules(root), existing, absent: g.absent, schedule: day ? { requiredHours: hours(day.requiredSeconds) } : undefined });
  return { plan: p, existing, warnings: g.warnings, accountId };
}

// The day is read again right before posting: someone may have booked since the plan was made.
async function book(c: Clients, accountId: string, p: Plan, planned: Plan['rows'], log: (m: string) => void, accepted?: string) {
  const date = p.date;
  // Read the day again right before posting: rows a former partial run already booked are skipped (matched by issue
  // id and description), the rest fit the room that is left.
  const fresh = await existingFor(c, accountId, date, date);
  const ids = new Map(await Promise.all([...new Set(planned.map(r => r.issue))].map(async k => [k, String(await c.issueId(k))] as const)));
  const rows = trimToRoom(unbooked(planned, fresh, k => ids.get(k) ?? k), p.targetHours, fresh);
  if (JSON.stringify(rows) !== JSON.stringify(planned)) {
    console.log(`\nthe day changed since the plan; trimmed to the remaining target:\n${renderPlan({ ...p, existingHours: fresh.reduce((a, e) => a + e.hours, 0), rows })}`);
  }
  if (!rows.length) return console.log('nothing left to book.');
  const n = await post(c, accountId, date, rows);
  log(`tempo book ${date}: ${n} worklogs, ${rows.reduce((a, r) => a + r.hours, 0)} h${accepted ? ` (${accepted})` : ''}`);
  console.log(`booked ${n} worklogs.`);
}

async function post(c: Clients, accountId: string, date: string, rows: Plan['rows']): Promise<number> {
  let start = 9 * 60, n = 0;
  for (const r of rows) {
    const sec = Math.round(r.hours * 3600);
    await c.post({
      issueId: Number(await c.issueId(r.issue)), timeSpentSeconds: sec, startDate: date,
      startTime: `${String(Math.floor(start / 60) % 24).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}:00`,
      description: r.description, authorAccountId: accountId,
      attributes: Object.entries(r.attributes ?? {}).map(([key, value]) => ({ key, value })),
    });
    start += sec / 60;
    n++;
  }
  return n;
}

export async function tempo(root: string, args: string[], { log, die }: Out) {
  const [sub, ...rest] = args;
  const flags = new Set(rest.filter(a => a.startsWith('--')));
  const accepted = rest.includes('--accepted') ? rest[rest.indexOf('--accepted') + 1] : undefined;
  const pos = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--accepted');
  const cfg = loadConfig(root);

  if (sub === 'key') {
    const kind = rest[0] as Kind;
    if (!KINDS.includes(kind)) die('usage: orch tempo key tempo|atlassian   (the token on stdin)');
    if (process.stdin.isTTY) die(`paste-free: pipe the token in, e.g.  pbpaste | npm run -s orch -- tempo key ${kind}`);
    const tok = await readStdin();
    if (!tok || /\s/.test(tok)) die('stdin must hold exactly one token');
    if (!writeItem(SERVICE(kind), tok)) die('could not write the keychain item');
    log(`tempo key ${kind}: stored in the keychain`);
    return console.log(`${kind} token stored in the keychain (${SERVICE(kind)}).`);
  }

  if (sub === 'status' || !sub) {
    console.log(`config: ${cfg ? `${cfg.site}, ${cfg.email}, books only on an accepted decision` : 'missing (tempo/config.json: {"site":"https://<name>.atlassian.net","email":"..."})'}`);
    for (const k of KINDS) console.log(`${k} key: ${readItem(SERVICE(k)) ? 'stored' : 'missing'}`);
    console.log(`rules: ${existsSync(join(dirOf(root), 'rules.json')) ? `${loadRules(root).rules.length} rules` : 'none yet (orch tempo learn)'}`);
    return;
  }
  const date = sub === 'learn' || isDate(pos[0]) ? pos[0] : pos[0] ? die(`date must be YYYY-MM-DD, got ${pos[0]}`) : today();
  if (!cfg?.site || !cfg.email) die('no tempo/config.json: {"site":"https://<name>.atlassian.net","email":"<atlassian login>"}');

  try {
    if (sub === 'day') {
      const g = gather(root, cfg, date);
      console.log(`${date}: ${g.signals.length} signals${g.absent ? ', ABSENT' : ''}`);
      for (const s of g.signals) console.log(`${s.source.padEnd(10)} ${String(Math.round(s.minutes)).padStart(4)} min  ${s.text}`);
      for (const w of g.warnings) console.log(`(skipped ${w})`);
      return;
    }

    const c = clients(cfg);
    if (sub === 'learn') {
      const weeks = Number(pos[0]) || 6;
      const to = today(), from = addDays(to, -7 * weeks);
      const id = await c.accountId();
      const logs: PastLog[] = (await existingFor(c, id, from, to, true)).map(l => ({ date: l.date, issue: l.issue, hours: l.hours, description: l.description ?? '', attributes: l.attributes }));
      if (!logs.length) die(`no worklogs between ${from} and ${to}`);
      const l = learnRules(logs);
      const target = typicalDay(logs);
      console.log(`${logs.length} worklogs, typical day ${target ?? '?'} h\n${l.summary.join('\n')}`);
      const file = join(dirOf(root), 'rules.json');
      if (existsSync(file) && !flags.has('--force')) return console.log(`\ntempo/rules.json exists, not touched (--force overwrites). Draft rules:\n${JSON.stringify(l.rules, null, 2)}`);
      const top = l.rules[0];
      writeLocal(root, 'rules.json', { targetHours: target ?? 8, fallback: top ? { issue: top.issue, description: top.description, attributes: top.attributes } : undefined, rules: l.rules });
      log('tempo learn: wrote tempo/rules.json');
      return console.log(`\nwrote tempo/rules.json: the first rule's issue is the fallback for work no rule matches; edit the match patterns (regex on meeting titles, repo names, commit subjects).`);
    }

    if (sub === 'book') {
      const { plan: p, warnings, accountId } = await plan(root, cfg, date, c);
      let rows = p.rows;
      if (accepted) {
        const file = join(root, 'decisions', `${accepted}.md`);
        const md = existsSync(file) ? readFileSync(file, 'utf8') : die(`no decisions/${accepted}.md`);
        if (parseDecision(md).status !== 'accepted') die(`${accepted} is not accepted (status: ${parseDecision(md).status || 'unknown'})`);
        const m = parsePlanMarker(md, date) ?? die(`${accepted} carries no tempo plan for ${date}`);
        // A weekend, holiday or absence is never booked, even if a proposal was accepted before it was known.
        // The accepted rows; book() drops what the day already holds and trims to the room left.
        rows = p.skip && !/already booked/.test(p.skip) ? [] : m.rows;
        p.rows = rows;
      }
      console.log(renderPlan(p));
      for (const w of warnings) console.log(`(skipped ${w})`);
      if (!flags.has('--apply')) return console.log('\ndry run, nothing booked (--apply --accepted D-NN books what that decision showed).');
      // Lucas 08.12.: orch never books on its own; every booking is a decision he accepted.
      if (!accepted) die('--apply needs --accepted D-NN: every booking goes through a decision Lucas accepted');
      return book(c, accountId, p, rows, log, accepted);
    }

    if (sub === 'run') {
      const { plan: p, warnings, accountId } = await plan(root, cfg, date, c);
      if (p.skip || !p.rows.length) return console.log(`${date}: nothing to book${p.skip ? ` (${p.skip})` : ''}`);
      const dir = join(root, 'decisions');
      mkdirSync(dir, { recursive: true });
      for (const f of readdirSync(dir)) {
        const md = /^D-\d+\.md$/.test(f) ? readFileSync(join(dir, f), 'utf8') : '';
        if (!md.includes('<!-- tempo-plan ') || parseDecision(md).status !== 'open') continue;
        if (parsePlanMarker(md, date)) return console.log(`${date}: ${f.replace('.md', '')} already proposes it`);
      }
      for (;;) {
        const n = nextDecisionNumber(readdirSync(dir)), id = `D-${String(n).padStart(2, '0')}`;
        const body = decisionSkeleton(n, `Book ${date} in Tempo?`, 'tempo (routine)', new Date().toLocaleString('sv-SE').slice(0, 16))
          .replace('- Stakes: ', '- Stakes: posts worklogs to Tempo for Lucas (outward, hard to undo by hand)')
          .replace('## Options\n1. ', `## Options\n1. Book as shown\n2. Change tempo/rules.json and propose again\n3. Skip the day\n\n${planMarker(p)}\n\n${renderPlan(p)}\n\n## Why\n\n${renderWhy(p)}`)
          .replace('## Recommendation\n', `## Recommendation\nBook as shown. On accept: npm run -s orch -- tempo book ${date} --apply --accepted ${id}\n${warnings.length ? `(skipped sources: ${warnings.join('; ')})\n` : ''}`);
        try { writeFileSync(join(dir, `${id}.md`), body, { flag: 'wx' }); } catch (e: any) { if (e.code === 'EEXIST') continue; throw e; }
        log(`tempo run ${date}: proposed in ${id}`);
        return console.log(`${join(dir, `${id}.md`)}\n${renderPlan(p)}`);
      }
    }
  } catch (e) {
    if (e instanceof ApiError) die(e.message);
    throw e;
  }
  die('usage: orch tempo key tempo|atlassian | status | learn [weeks] | day [date] | book [date] [--apply] [--accepted D-NN] | run [date]');
}

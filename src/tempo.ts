// Pure logic for `orch tempo`: turn what orch knows about a day into worklog rows, never past the daily target.
// IO (keychain, Jira, Tempo, m365, git, the feed) lives in tempo-io.ts.

export type Source = 'calendar' | 'transcript' | 'session' | 'commit' | 'mail' | 'teams' | 'note';
// minutes: the time the signal stands for. fixed: a meeting, its length is not rescaled against other work.
// start and end (epoch ms) are set for meetings and recordings, so a recording can be matched to its calendar event.
export type Signal = { source: Source; text: string; minutes: number; fixed?: boolean; repo?: string; start?: number; end?: number };

export type Rule = { source?: Source; match: string; issue: string; description?: string; attributes?: Record<string, string> };
export type Rules = {
  targetHours?: number;
  fallback?: { issue: string; description?: string; attributes?: Record<string, string> };
  rules: Rule[];
  absence?: string;
};
// why: the signals behind the row, shown to Lucas in the decision (never posted).
export type Row = { issue: string; hours: number; description: string; attributes?: Record<string, string>; why?: string[] };
export type Unmapped = { text: string; hours: number };
export type Plan = { date: string; targetHours: number; existingHours: number; rows: Row[]; unmapped: Unmapped[]; skip?: string };
export type Existing = { issue: string; hours: number; description?: string };
export type DaySchedule = { requiredHours: number };

export const STEP = 0.25;
const round = (h: number) => Math.round(h / STEP) * STEP;
const fmt = (h: number) => h.toFixed(2).replace(/\.?0+$/, '') || '0';
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// The calendar day an ISO instant falls on in Berlin, where Graph's day bounds are drawn (not the UTC date prefix).
export const berlinDate = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

export const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T12:00:00`).getDay());

const ABSENCE = /\b(urlaub|abwesen\w*|ooo|out of office|feiertag|krank\w*|vacation|holiday|sick|elternzeit|brückentag)\b/i;
export const absenceDefault = ABSENCE.source;

// Meeting minutes that day, clipped to the date. An all-day or cancelled event is not a meeting.
export function calendarSignals(events: { subject?: string; start: string; end: string; cancelled?: boolean }[], date: string): Signal[] {
  const out: Signal[] = [];
  for (const e of events) {
    if (e.cancelled) continue;
    const s = Date.parse(e.start), t = Date.parse(e.end);
    if (!(t > s) || e.start.slice(0, 10) !== date) continue;
    const mins = (t - s) / 6e4;
    if (mins >= 20 * 60 || !e.subject) continue;
    out.push({ source: 'calendar', text: e.subject, minutes: mins, fixed: true, start: s, end: t });
  }
  return out;
}

export const absentFrom = (events: { subject?: string; start: string; end: string; cancelled?: boolean }[], date: string, pattern = ABSENCE.source) =>
  events.some(e => !e.cancelled && e.start.slice(0, 10) <= date && e.end.slice(0, 10) >= date && (Date.parse(e.end) - Date.parse(e.start) >= 20 * 36e5) && new RegExp(pattern, 'i').test(e.subject ?? ''));

// A transcript duplicates a calendar meeting when the event covers at least 70% of the recording and the titles share
// a word of four letters or more. A short block inside a long recording, or an unrelated title, leaves it alone;
// without a start time a transcript is never dropped.
const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? []);
export function dropDuplicateTranscripts(signals: Signal[]): Signal[] {
  const cal = signals.filter(s => s.source === 'calendar' && s.start !== undefined && s.end !== undefined).map(s => ({ s, w: words(s.text) }));
  return signals.filter(t => {
    if (t.source !== 'transcript' || t.start === undefined || t.end === undefined) return true;
    const tw = words(t.text), len = t.end - t.start;
    return !cal.some(({ s, w }) => Math.min(t.end!, s.end!) - Math.max(t.start!, s.start!) >= 0.7 * len && [...tw].some(x => w.has(x)));
  });
}

// Sessions in the hook feed: the minutes between a session's events that are under a gap limit, per repo.
export function feedSignals(events: { ts: string; sid: string; cwd: string }[], repoOf: (cwd: string) => string | undefined, gapMin = 15): Signal[] {
  const by = new Map<string, string[]>();
  for (const e of events) {
    const repo = repoOf(e.cwd);
    if (!repo) continue;
    const k = `${e.sid} ${repo}`;
    const list = by.get(k);
    if (list) list.push(e.ts); else by.set(k, [e.ts]);
  }
  const perRepo = new Map<string, number>();
  for (const [k, ts] of by) {
    const t = ts.map(x => Date.parse(x)).sort((a, b) => a - b);
    let mins = 5;
    for (let i = 1; i < t.length; i++) if (t[i] - t[i - 1] <= gapMin * 6e4) mins += (t[i] - t[i - 1]) / 6e4;
    const repo = k.slice(k.indexOf(' ') + 1);
    perRepo.set(repo, (perRepo.get(repo) ?? 0) + mins);
  }
  return [...perRepo].map(([repo, minutes]) => ({ source: 'session' as const, text: `work in ${repo}`, minutes, repo }));
}

// Match a signal's text, source and repo against the rules in order; the first hit wins.
export function ruleFor(s: Signal, rules: Rules): Rule | undefined {
  for (const r of rules.rules) {
    if (r.source && r.source !== s.source) continue;
    let re: RegExp;
    try { re = new RegExp(r.match, 'i'); } catch { continue; }
    if (re.test(s.text) || (s.repo && re.test(s.repo))) return r;
  }
  return undefined;
}

// Largest-remainder rounding to quarter hours so the rows add up to exactly total.
function distribute(weights: number[], total: number): number[] {
  const w = sum(weights);
  if (!w || total <= 0) return weights.map(() => 0);
  const quarters = Math.round(total / STEP);
  const raw = weights.map(x => (x / w) * quarters);
  const base = raw.map(Math.floor);
  let left = quarters - sum(base);
  [...raw.keys()].sort((a, b) => (raw[b] - base[b]) - (raw[a] - base[a])).slice(0, left).forEach(i => { base[i]++; });
  return base.map(q => q * STEP);
}

export function buildPlan(o: {
  date: string; signals: Signal[]; rules: Rules; existing: Existing[]; schedule?: DaySchedule; absent?: boolean; defaultTarget?: number;
}): Plan {
  const target = o.schedule ? o.schedule.requiredHours : isWeekend(o.date) ? 0 : o.rules.targetHours ?? o.defaultTarget ?? 8;
  const existingHours = sum(o.existing.map(e => e.hours));
  const base: Plan = { date: o.date, targetHours: target, existingHours, rows: [], unmapped: [] };
  if (isWeekend(o.date) && !o.schedule?.requiredHours) return { ...base, skip: 'weekend' };
  if (target <= 0) return { ...base, skip: 'no working time (holiday or non-working day)' };
  if (o.absent) return { ...base, skip: 'absence' };
  const room = Math.max(0, target - existingHours);
  if (room < STEP) return { ...base, skip: `already booked ${fmt(existingHours)} of ${fmt(target)} h` };

  // Fixed meetings first; the activity signals share what is left. If meetings alone overflow, they are scaled down.
  const sigs = o.signals.filter(s => s.minutes > 0);
  const fixed = sigs.filter(s => s.fixed), loose = sigs.filter(s => !s.fixed);
  const fixedHours = sum(fixed.map(s => s.minutes / 60));
  const fixedScale = fixedHours > room ? room / fixedHours : 1;
  const looseRoom = Math.max(0, room - fixedHours * fixedScale);
  const hours = [
    ...distribute(fixed.map(s => s.minutes), fixedHours * fixedScale),
    ...distribute(loose.map(s => s.minutes), looseRoom),
  ];
  const all = [...fixed, ...loose];
  const rows = new Map<string, Row & { labels: string[] }>();
  const unmapped: Unmapped[] = [];
  all.forEach((s, i) => {
    const h = hours[i];
    if (h <= 0) return;
    const rule = ruleFor(s, o.rules);
    const target = rule ?? (o.rules.fallback ? { ...o.rules.fallback, match: '', issue: o.rules.fallback.issue } : undefined);
    if (!target?.issue) { unmapped.push({ text: s.text, hours: h }); return; }
    const key = target.issue;
    const cur = rows.get(key) ?? { issue: key, hours: 0, description: '', attributes: target.attributes, labels: [], why: [] };
    cur.hours += h;
    const label = rule?.description ?? target.description ?? s.text;
    if (!cur.labels.includes(label)) cur.labels.push(label);
    cur.why!.push(`${s.source} ${Math.round(s.minutes)} min: ${s.text.replace(/\s+/g, ' ').slice(0, 120)}${rule ? '' : ' (no rule, fallback)'}`);
    rows.set(key, cur);
  });
  const out = [...rows.values()].map(({ labels, ...r }) => ({ ...r, description: labels.slice(0, 4).join('; ') }));
  return { ...base, rows: out, unmapped };
}

// The planned rows the day's worklogs do not already hold. A worklog on the same issue with the same description
// counts for that row once (a retry after a partial booking skips what went through); only what is missing remains.
// idOf maps a row's issue key to the id Tempo reports for a worklog.
export function unbooked(rows: Row[], existing: Existing[], idOf: (issue: string) => string = i => i): Row[] {
  const left = existing.map(e => ({ ...e }));
  return rows.flatMap(r => {
    let need = r.hours;
    for (const e of left) {
      if (need <= 0) break;
      if (e.hours <= 0 || e.issue !== idOf(r.issue) || (e.description ?? '') !== r.description) continue;
      const take = Math.min(need, e.hours);
      need -= take; e.hours -= take;
    }
    const h = round(need);
    return h >= STEP ? [{ ...r, hours: h }] : [];
  });
}

// What may still be posted: never past the target, and never an issue's hours twice.
export function trimToRoom(rows: Row[], targetHours: number, existing: Existing[]): Row[] {
  let room = targetHours - sum(existing.map(e => e.hours));
  const out: Row[] = [];
  for (const r of rows) {
    if (room < STEP) break;
    const h = Math.min(r.hours, round(room));
    if (h >= STEP) out.push({ ...r, hours: h });
    room -= h;
  }
  return out;
}

export function renderPlan(p: Plan): string {
  const head = `${p.date}: target ${fmt(p.targetHours)} h, already booked ${fmt(p.existingHours)} h`;
  if (p.skip) return `${head}\nnothing to book: ${p.skip}`;
  const lines = p.rows.map(r => `| ${noComment(r.issue)} | ${fmt(r.hours)} | ${noComment(r.description).replace(/\|/g, '/')} |`);
  const total = sum(p.rows.map(r => r.hours));
  return [head, '', '| issue | hours | description |', '| --- | --- | --- |', ...lines, `| total | ${fmt(total)} | |`,
    ...(p.unmapped.length ? ['', 'not mapped to an issue (add a rule or a fallback, they are not booked):', ...p.unmapped.map(u => `- ${fmt(u.hours)} h ${noComment(u.text)}`)] : [])].join('\n');
}

// The decision file carries the plan as JSON so accept books exactly what was shown. Text from signals (invite
// titles, mail, Teams: other people's words) must never plant or replace a marker: every line of it that lands in a
// decision has its comment delimiters escaped, the marker's own JSON has no < or >, the marker is written before the
// Why section, and the parser reads only markers on a line of their own outside any Why section.
const MARK = /^<!-- tempo-plan (\{.*\}) -->$/gm;
export const noComment = (s: string) => s.replace(/<!--/g, '&lt;!--').replace(/--!?>/g, '--&gt;').replace(/\n/g, ' ');
export const planMarker = (p: Plan) => `<!-- tempo-plan ${JSON.stringify({ date: p.date, targetHours: p.targetHours, rows: p.rows.map(({ why: _why, ...r }) => r) })
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')} -->`;

// Why each row: the signals that went into it, for the decision Lucas reads before anything is booked.
export const renderWhy = (p: Plan) => p.rows.map(r => [`**${noComment(r.issue)}** (${fmt(r.hours)} h)`, ...(r.why ?? []).map(w => `- ${noComment(w)}`)].join('\n')).join('\n\n');
// The decision without its Why sections (from a "## Why" heading to the next "## " heading).
const withoutWhy = (md: string) => md.replace(/^## Why[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/gm, '');
// A decision may carry several days (one marker each); with a date, the marker for that day.
export function parsePlanMarker(md: string, date?: string): { date: string; targetHours: number; rows: Row[] } | undefined {
  for (const m of withoutWhy(md).matchAll(MARK)) {
    try {
      const j = JSON.parse(m[1]);
      if (typeof j.date !== 'string' || !Array.isArray(j.rows) || typeof j.targetHours !== 'number') continue;
      if (!date || j.date === date) return j;
    } catch { /* not a plan */ }
  }
  return undefined;
}

// Tempo worklogs of past weeks into a first rules draft: per issue, its attributes, typical hours per day and the
// words its descriptions use most (those become the match pattern, for Lucas to edit).
export type PastLog = { date: string; issue: string; hours: number; description: string; attributes?: Record<string, string> };
export function learnRules(logs: PastLog[], minWord = 4, topWords = 3): { rules: Rule[]; summary: string[] } {
  const by = new Map<string, PastLog[]>();
  for (const l of logs) { const list = by.get(l.issue); if (list) list.push(l); else by.set(l.issue, [l]); }
  const rules: Rule[] = [], summary: string[] = [];
  const ranked = [...by].sort((a, b) => b[1].length - a[1].length);
  for (const [issue, ls] of ranked) {
    const freq = new Map<string, number>();
    for (const l of ls) for (const w of words(l.description)) if (w.length >= minWord) freq.set(w, (freq.get(w) ?? 0) + 1);
    const top = [...freq].sort((a, b) => b[1] - a[1]).slice(0, topWords).map(([w]) => w);
    const days = new Set(ls.map(l => l.date)).size;
    const counts = new Map<string, number>();
    for (const l of ls) if (l.description) counts.set(l.description, (counts.get(l.description) ?? 0) + 1);
    const typical = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    const attributes = ls.find(l => l.attributes && Object.keys(l.attributes).length)?.attributes;
    rules.push({ match: top.length ? top.join('|') : issue.toLowerCase(), issue, ...(typical ? { description: typical } : {}), ...(attributes ? { attributes } : {}) });
    summary.push(`${issue}: ${ls.length} worklogs on ${days} days, ${fmt(sum(ls.map(l => l.hours)) / days)} h/day, e.g. "${typical ?? ''}"`);
  }
  return { rules, summary };
}

export function typicalDay(logs: PastLog[]): number | undefined {
  const per = new Map<string, number>();
  for (const l of logs) per.set(l.date, (per.get(l.date) ?? 0) + l.hours);
  const days = [...per.values()].filter(h => h >= 4).sort((a, b) => a - b);
  return days.length ? days[Math.floor(days.length / 2)] : undefined;
}

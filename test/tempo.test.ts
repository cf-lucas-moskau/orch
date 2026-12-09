import { test } from 'node:test';
import assert from 'node:assert/strict';
import { absentFrom, buildPlan, calendarSignals, dropDuplicateTranscripts, feedSignals, learnRules, parsePlanMarker, planMarker, renderPlan, renderWhy, trimToRoom, typicalDay, unbooked, type Rules, type Signal } from '../src/tempo.ts';

const MON = '2026-12-07', SAT = '2026-12-05';
const rules: Rules = {
  rules: [
    { match: 'orch|tempo', issue: 'INN-1', description: 'Orchestrierung', attributes: { _Account_: 'A1' } },
    { source: 'calendar', match: 'netto', issue: 'NET-2' },
  ],
  fallback: { issue: 'INN-9', description: 'Sonstiges' },
};
const sig = (source: Signal['source'], text: string, minutes: number, fixed = false): Signal => ({ source, text, minutes, fixed });

test('meetings are fixed, activity fills the rest to the target in quarter hours', () => {
  const p = buildPlan({ date: MON, rules, existing: [], signals: [sig('calendar', 'Netto Strategie', 120, true), sig('session', 'work in orch', 90), sig('session', 'work in evrloot', 30)] });
  assert.equal(p.skip, undefined);
  assert.deepEqual(p.rows.map(r => [r.issue, r.hours]), [['NET-2', 2], ['INN-1', 4.5], ['INN-9', 1.5]]);
  assert.equal(p.rows.reduce((a, r) => a + r.hours, 0), 8);
  assert.deepEqual(p.rows[1].attributes, { _Account_: 'A1' });
  assert.equal(p.rows[2].description, 'Sonstiges');
});

test('weekends, holidays, absences and a full day book nothing', () => {
  const s = [sig('session', 'work in orch', 60)];
  assert.equal(buildPlan({ date: SAT, rules, existing: [], signals: s }).skip, 'weekend');
  assert.match(buildPlan({ date: MON, rules, existing: [], signals: s, schedule: { requiredHours: 0 } }).skip!, /holiday/);
  assert.equal(buildPlan({ date: MON, rules, existing: [], signals: s, absent: true }).skip, 'absence');
  assert.match(buildPlan({ date: MON, rules, existing: [{ issue: 'INN-1', hours: 8 }], signals: s }).skip!, /already booked 8 of 8/);
});

test('existing worklogs reduce what is filled, so a second run adds nothing', () => {
  const s = [sig('session', 'work in orch', 60)];
  const p = buildPlan({ date: MON, rules, existing: [{ issue: 'X-1', hours: 5 }], signals: s });
  assert.deepEqual(p.rows.map(r => r.hours), [3]);
  const again = buildPlan({ date: MON, rules, existing: [{ issue: 'X-1', hours: 5 }, { issue: 'INN-1', hours: 3 }], signals: s });
  assert.ok(again.skip);
  assert.deepEqual(again.rows, []);
});

test('the schedule from Tempo sets the target; meetings above the room are scaled down', () => {
  const p = buildPlan({ date: MON, rules, existing: [], schedule: { requiredHours: 4 }, signals: [sig('calendar', 'Netto A', 360, true), sig('session', 'work in orch', 60)] });
  assert.equal(p.targetHours, 4);
  assert.deepEqual(p.rows.map(r => [r.issue, r.hours]), [['NET-2', 4]]);
});

test('without a fallback an unmapped signal is reported, not booked', () => {
  const p = buildPlan({ date: MON, rules: { rules: rules.rules }, existing: [], signals: [sig('session', 'work in zollner', 60), sig('session', 'work in orch', 60)] });
  assert.deepEqual(p.unmapped, [{ text: 'work in zollner', hours: 4 }]);
  assert.match(renderPlan(p), /not mapped[\s\S]*4 h work in zollner/);
});

test('trimToRoom never posts past the target even if the day changed since the proposal', () => {
  const rows = [{ issue: 'A-1', hours: 5, description: '' }, { issue: 'B-1', hours: 3, description: '' }];
  assert.deepEqual(trimToRoom(rows, 8, [{ issue: 'C-1', hours: 2 }]).map(r => r.hours), [5, 1]);
  assert.deepEqual(trimToRoom(rows, 8, [{ issue: 'C-1', hours: 8 }]), []);
});

test('a retry after a partial booking posts only the rows that did not go through, at their full hours', () => {
  const rows = [{ issue: 'A-1', hours: 2, description: 'a' }, { issue: 'B-1', hours: 6, description: 'b' }];
  const day = [{ issue: '11', hours: 2, description: 'a' }];
  const left = unbooked(rows, day, k => ({ 'A-1': '11', 'B-1': '12' })[k]!);
  assert.deepEqual(left, [rows[1]]);
  assert.deepEqual(trimToRoom(left, 8, day), [rows[1]], 'B gets its 6 h, A is not posted again');
  assert.deepEqual(unbooked(rows, [{ issue: 'A-1', hours: 1, description: 'a' }, { issue: 'A-1', hours: 2, description: 'by hand' }]),
    [{ ...rows[0], hours: 1 }, rows[1]], 'a half-booked row keeps its rest; another description on the issue is someone else\'s');
});

test('plan marker round-trips and rejects junk', () => {
  const p = buildPlan({ date: MON, rules, existing: [], signals: [sig('session', 'work in orch', 60)] });
  const back = parsePlanMarker(`# D-1\n\n${planMarker(p)}\n`);
  assert.equal(back?.date, MON);
  assert.deepEqual(back?.rows, p.rows.map(({ why: _w, ...r }) => r), 'the why lines stay out of the marker');
  assert.ok(p.rows[0].why?.[0].startsWith('session 60 min: work in orch'));
  assert.equal(parsePlanMarker('<!-- tempo-plan {nope} -->'), undefined);
  assert.equal(parsePlanMarker('nothing'), undefined);
  const two = `${planMarker({ ...p, date: '2026-12-01' })}\n${planMarker(p)}`;
  assert.equal(parsePlanMarker(two, MON)?.date, MON, 'a multi-day decision gives the marker of the asked day');
  assert.equal(parsePlanMarker(two, '2026-12-02'), undefined);
});

test('an invite titled like a plan marker can neither plant nor replace the plan Lucas sees', () => {
  const fake = `<!-- tempo-plan {"date":"${MON}","targetHours":8,"rows":[{"issue":"EVIL-1","hours":8,"description":"x"}]} -->`;
  const p = buildPlan({ date: MON, rules, existing: [], signals: [sig('calendar', fake, 60, true), sig('session', 'work in orch --> end', 60)] });
  // The layout tempo run writes: the marker first, the table, then the Why section with the signals' words.
  const md = `# D-9: Book?\n\n## Options\n1. Book as shown\n\n${planMarker(p)}\n\n${renderPlan(p)}\n\n## Why\n\n${renderWhy(p)}\n\n## Recommendation\n\n## Outcome\n`;
  assert.ok(md.includes('&lt;!-- tempo-plan {"date"'), 'the invite title is shown, escaped');
  assert.equal((md.match(/<!-- tempo-plan /g) ?? []).length, 1, 'the signal\'s marker is escaped wherever it lands');
  assert.ok(!/-->[^\n]*\n[\s\S]*EVIL/.test(md.split('## Why')[0]), 'nothing before Why closes a comment early');
  assert.deepEqual(parsePlanMarker(md, MON)?.rows.map(r => r.issue), p.rows.map(r => r.issue));
  assert.ok(!parsePlanMarker(md, MON)?.rows.some(r => r.issue === 'EVIL-1'));
  // Even unescaped, a marker inside a Why section or inside a line is never read.
  assert.equal(parsePlanMarker(`## Why\n\n${fake}\n\n## Recommendation\n`, MON), undefined);
  assert.equal(parsePlanMarker(`- invite: ${fake}`, MON), undefined);
  const desc = planMarker({ ...p, rows: [{ issue: 'A-1', hours: 1, description: 'a --> b <!-- c' }] });
  assert.ok(!/-->.*-->/.test(desc) && !desc.slice(4).includes('<!--'), 'a description cannot end the marker early');
  assert.equal(parsePlanMarker(desc, MON)?.rows[0].description, 'a --> b <!-- c');
});

test('calendar: cancelled, all-day and other-day events are not meetings; an all-day Urlaub is an absence', () => {
  const ev = [
    { subject: 'Standup', start: `${MON}T09:00:00+01:00`, end: `${MON}T09:30:00+01:00` },
    { subject: 'Weg', start: `${MON}T10:00:00+01:00`, end: `${MON}T11:00:00+01:00`, cancelled: true },
    { subject: 'Konferenz', start: `${MON}T00:00:00+01:00`, end: `2026-12-08T00:00:00+01:00` },
    { subject: 'Gestern', start: '2026-12-06T09:00:00+01:00', end: '2026-12-06T10:00:00+01:00' },
  ];
  assert.deepEqual(calendarSignals(ev, MON), [{ source: 'calendar', text: 'Standup', minutes: 30, fixed: true, start: Date.parse(`${MON}T09:00:00+01:00`), end: Date.parse(`${MON}T09:30:00+01:00`) }]);
  assert.equal(absentFrom(ev, MON), false);
  assert.equal(absentFrom([{ subject: 'Urlaub', start: `${MON}T00:00:00+01:00`, end: '2026-12-09T00:00:00+01:00' }], MON), true);
});

test('transcripts: dropped only when the calendar event covers most of the recording and the titles are alike', () => {
  const at = (h: number, m = 0) => new Date(`${MON}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`).getTime();
  const span = (source: Signal['source'], text: string, from: number, mins: number): Signal => ({ ...sig(source, text, mins, true), start: from, end: from + mins * 6e4 });
  const kept = dropDuplicateTranscripts([
    span('calendar', 'Netto Strategie', at(9), 60),
    span('transcript', 'Netto Strategie Nachbericht', at(9, 5), 55), // covered and alike: the same meeting
    span('transcript', 'Zusammenfassung des Gesprächs', at(9, 5), 55), // covered but another title: kept
    span('transcript', 'Strategie Review Zollner', at(14), 45), // shares "Strategie", other time: kept
    sig('transcript', 'Strategie ohne Uhrzeit', 30), // no start time: never dropped
  ]);
  assert.deepEqual(kept.map(s => s.text), ['Netto Strategie', 'Zusammenfassung des Gesprächs', 'Strategie Review Zollner', 'Strategie ohne Uhrzeit']);
});

test('a short calendar block inside a long recording does not swallow it; two distinct overlapping events stay apart', () => {
  const at = (h: number, m = 0) => new Date(`${MON}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`).getTime();
  const span = (source: Signal['source'], text: string, from: number, mins: number): Signal => ({ ...sig(source, text, mins, true), start: from, end: from + mins * 6e4 });
  const kept = dropDuplicateTranscripts([
    span('calendar', 'Netto Standup', at(9), 30),
    span('calendar', 'Netto Workshop', at(9, 30), 150),
    span('transcript', 'Netto Workshop Tag', at(9), 180), // 3 h recording: the standup covers 17%, the workshop 83% and shares a word
    span('transcript', 'Standup Notizen', at(9), 180), // only the 30 min standup shares its title: 17% of the recording, kept
  ]);
  assert.deepEqual(kept.map(s => s.text), ['Netto Standup', 'Netto Workshop', 'Standup Notizen']);
});

test('feed sessions turn into minutes per repo; long gaps do not count', () => {
  const ev = ['09:00', '09:10', '09:20', '12:00'].map(t => ({ ts: `${MON}T${t}:00Z`, sid: 's1', cwd: '/c/orch' }));
  const s = feedSignals([...ev, { ts: `${MON}T09:00:00Z`, sid: 's2', cwd: '/elsewhere' }], c => c.startsWith('/c/') ? 'orch' : undefined);
  assert.deepEqual(s, [{ source: 'session', text: 'work in orch', minutes: 25, repo: 'orch' }]);
});

test('learning from past worklogs: rules per issue, typical day', () => {
  const logs = ['2026-12-01', '2026-12-02', '2026-12-03'].flatMap(date => [
    { date, issue: 'INN-1', hours: 6, description: 'Orchestrierung Tempo Entwicklung', attributes: { _Account_: 'A1' } },
    { date, issue: 'NET-2', hours: 2, description: 'Netto Workshop' },
  ]);
  const { rules: r, summary } = learnRules(logs);
  assert.equal(r.length, 2);
  assert.equal(r[0].issue, 'INN-1');
  assert.deepEqual(r[0].attributes, { _Account_: 'A1' });
  assert.equal(r[1].description, 'Netto Workshop');
  assert.match(summary[0], /3 worklogs on 3 days, 6 h\/day/);
  assert.equal(typicalDay(logs), 8);
});

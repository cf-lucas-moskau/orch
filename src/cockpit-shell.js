// The phone shell's logic (served to the page as /cockpit-shell.js; tested in test/cockpit.test.ts): which tab a URL
// shows, what each tab's badge says, and what a pull down does. Below PHONE_MAX px wide the cockpit is a tab app
// (docs/cockpit.md, On the phone); the desktop page never reads this.
export const PHONE_MAX = 699;
export const TABS = ['calls', 'todos', 'topics', 'talk', 'status'];

// '#/todos' shows To-dos; anything else, an old anchor included, shows Calls.
export function tabOf(hash) {
  const t = String(hash ?? '').replace(/^#\/?/, '').split('/')[0];
  return TABS.includes(t) ? t : 'calls';
}
// A view pushed on a tab: '#/todos/T-12' is the to-do page of T-12, '#/topics/evrloot-3d' a topic's page (each its own
// history entry, so iOS's edge swipe goes back to the list). Only a well-formed id counts (a topic's as src/topics.ts
// validTopicId).
export function viewOf(hash) {
  const h = String(hash ?? ''), tab = tabOf(h);
  const m = tab === 'todos' ? h.match(/^#\/todos\/(T-\d{1,6})$/) : tab === 'topics' ? h.match(/^#\/topics\/([a-z0-9][a-z0-9-]{0,39})$/) : null;
  return { tab, id: m ? m[1] : null };
}

// The newest orch reply as Talk last showed it: its row key and its text. A reply keeps its key while orch's turn goes
// on and its text grows, so a reply read half-written is unread again once it says more.
export function replyMark(talkRows) {
  const r = [...(talkRows ?? [])].reverse().find(r => r.kind === 'orch');
  if (!r) return '';
  let h = 5381;
  for (const c of String(r.text ?? '')) h = (h * 33 + c.codePointAt(0)) >>> 0;
  return `${r.key}#${String(r.text ?? '').length}.${h.toString(36)}`;
}

// calls: the calls waiting on Lucas. todos: overdue to-dos only, so the number means something. talk: orch said
// something since Talk was last open (seen: replyMark then). status: a routine wants a look.
export function badges({ calls, todos, talkRows, seen, routines }) {
  const mark = replyMark(talkRows);
  return {
    calls,
    todos: (todos ?? []).filter(t => t.due?.late).length,
    talk: !!mark && mark !== seen,
    status: (routines ?? []).some(r => r.kind !== 'ok' && r.kind !== 'paused'),
  };
}

// A pull down from the top of a tab, past PULL_REFRESH, fetches the cockpit and the talk now, in place: never a page
// reload, which would lose what is typed and not yet sent.
export const PULL_REFRESH = 70;
export const pullAction = dy => dy >= PULL_REFRESH ? 'refresh' : 'none';

// A poll that has not answered in POLL_TIMEOUT ms is given up, so a hung connection shows as stale, not live.
export const POLL_TIMEOUT = 8000;

// Calls on the phone. A finger on a call row decides its axis once it moved SWIPE_LOCK px: sideways swipes the row,
// up or down scrolls the page. Let go past SWIPE_LATER px to the left and the call moves to Later; nothing that
// answers a call works by swipe.
export const SWIPE_LOCK = 10, SWIPE_LATER = 80;
export function swipeLock(dx, dy) {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK) return null;
  return Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
}
export const swipeLater = dx => dx <= -SWIPE_LATER;
// Held this long, an option button shows the words orch will get; let go on it to answer, anywhere else to cancel.
// Moving the finger more than PRESS_SLOP px first means it was a scroll, not a press.
export const LONG_PRESS = 450, PRESS_SLOP = 10;
// After an answer the bar stays locked at least BAR_LOCK ms (and until the server has it), so the second tap of a
// double tap lands on nothing instead of on the next call's buttons.
export const BAR_LOCK = 700;

// To-dos on the phone. Held TODO_HOLD ms without moving, a row lifts to be dragged. Swiped sideways it shows its
// action at once (right done, left drop) and does it only when let go past todoSwipeAt of the row's width.
export const TODO_HOLD = 350;
export const todoSwipeAt = width => Math.max(96, Math.round(width * 0.4));
export function todoSwipe(dx, width) {
  const at = todoSwipeAt(width);
  return dx >= at ? 'done' : dx <= -at ? 'drop' : null;
}

// Topics on the phone. A topic row swiped left past TOPIC_REVEAL px stays open on its Close button; swiped back right,
// or let go short of it, it closes again.
export const TOPIC_REVEAL = 60, TOPIC_CLOSE_W = 96;
export const topicReveal = (dx, open) => open ? dx < TOPIC_REVEAL : dx <= -TOPIC_REVEAL;
// The segment a topic page opens on: Live while a worker runs on it, else Timeline; one picked stays while it exists.
export function segmentOf(t, picked) {
  const has = { live: t.lanes.length > 0, timeline: true, files: t.media.length + t.links.length + t.docs.length > 0 };
  return picked && has[picked] ? picked : has.live ? 'live' : 'timeline';
}
// The timeline newest first, TIMELINE_STEP at a time.
export const TIMELINE_STEP = 30;
export const timelineOf = (events, shown = TIMELINE_STEP) => events.slice().reverse().slice(0, shown);
// A topic's pictures on the phone's Files: newest (last added) first, FILES_STEP at a time, each with its place in the
// topic's own list (the gallery's index).
export const FILES_STEP = 12;
export const mediaPage = (media, shown = FILES_STEP) => media.map((p, i) => ({ p, i })).reverse().slice(0, shown);
// The worker pills in the order the eye needs them: waiting on you, building or in check, parked; by name inside each.
const PILL_RANK = { you: 0, build: 1, check: 1, parked: 2 };
export const pillsOf = cards => cards.slice().sort((a, b) => (PILL_RANK[a.stage] ?? 1) - (PILL_RANK[b.stage] ?? 1) || a.name.localeCompare(b.name));
// A live card's fold: the first card opens, the others show their Now line; a tap goes min, open, full, min.
export const LANE_NEXT = { min: 'open', open: 'full', full: 'min' };
export const laneFold = (i, picked) => picked ?? (i === 0 ? 'open' : 'min');
// A bottom sheet let go after a drag of dy px (down positive): down past 80 px closes it, up past 60 px makes it tall,
// anything less leaves it as it was.
export function sheetDrop(dy, tall) {
  if (dy >= 80) return 'close';
  if (dy <= -60) return 'tall';
  return tall ? 'tall' : 'short';
}

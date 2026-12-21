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

// calls: the calls waiting on Lucas. todos: overdue to-dos only, so the number means something. talk: orch said
// something since Talk was last open (seen: the key of the newest reply then). status: a routine wants a look.
export function badges({ calls, todos, talkRows, seen, routines }) {
  const lastReply = [...(talkRows ?? [])].reverse().find(r => r.kind === 'orch')?.key ?? '';
  return {
    calls,
    todos: (todos ?? []).filter(t => t.due?.late).length,
    talk: !!lastReply && lastReply !== seen,
    status: (routines ?? []).some(r => r.kind !== 'ok' && r.kind !== 'paused'),
  };
}

// A pull down from the top of a tab: past PULL_REFRESH it fetches the cockpit now, past PULL_RELOAD it reloads the
// page, the reload button a home-screen app does not have.
export const PULL_REFRESH = 70, PULL_RELOAD = 160;
export const pullAction = dy => dy >= PULL_RELOAD ? 'reload' : dy >= PULL_REFRESH ? 'refresh' : 'none';

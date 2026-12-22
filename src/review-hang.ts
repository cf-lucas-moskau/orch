// A Codex approval review that never ends (--approve-for-me), read off the pane. The timer in
// "Reviewing approval request (26m 07s ...)" is the whole turn's age, not the review's (26m shown on a 2 s old review,
// 22.12.), so the age is counted here: the same command seen under review on every look for HANG_MS.
export const HANG_MS = 8 * 60_000;
export const GAP_MS = 2 * 60_000; // looks further apart than this prove nothing about the time between them
export const FORGET_MS = 30 * 60_000; // the same command this long after its last sighting is a new request
export const RETRIES = 2;
export const REPROMPT = "Your last command's approval review hung, so orch cancelled it. Rerun the same step.";

const HEADER = /^\W{0,3}Reviewing (?:\d+ )?approval requests? \((?:\d+h )?(?:\d+m )?\d+s • esc to interrupt\)/;

// The command(s) under the live status line, or null when the pane shows no review. Only the last header counts, and
// only with Codex's input line below it, so a review quoted in output is not one.
export function underReview(screen: string): string | null {
  const lines = screen.split('\n');
  const at = lines.findLastIndex(l => HEADER.test(l));
  if (at < 0) return null;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex(l => /^\s*(└ Tip:|›)/.test(l));
  if (!rest.some(l => l.startsWith('›'))) return null;
  return rest.slice(0, end).join('\n').replace(/^\s*└\s*/, '').trim() || '(command not shown)';
}

export type Watch = { since: number; seen: number; open: boolean; retries: number; said: boolean };
// Keyed by pane and command, so another command's review in between keeps this one's retry count.
export type Watches = Record<string, Watch>;

// One look at a pane. command is underReview's answer. cancel: Escape and re-prompt. stalled: hung again after RETRIES.
export function look(watches: Watches, pane: string, command: string | null, now: number): 'cancel' | 'stalled' | undefined {
  const key = command === null ? undefined : `${pane}\n${command}`;
  for (const [k, w] of Object.entries(watches)) {
    if (now - w.seen > FORGET_MS) delete watches[k];
    else if (k !== key && k.startsWith(`${pane}\n`)) w.open = false;
  }
  if (!key) return;
  const w = watches[key] ??= { since: now, seen: now, open: true, retries: 0, said: false };
  if (!w.open || now - w.seen > GAP_MS) w.since = now;
  w.seen = now;
  w.open = true;
  if (now - w.since < HANG_MS) return;
  if (w.retries < RETRIES) { w.retries++; w.open = false; return 'cancel'; }
  if (!w.said) { w.said = true; return 'stalled'; }
}

export const hungLine = (name: string, pane: string, why: string) =>
  `STALLED worker ${name} [${pane}] -: approval review hung, ${why}`;

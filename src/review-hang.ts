// A Codex approval review that never ends (--approve-for-me), read off the pane. The timer in
// "Reviewing approval request (26m 07s ...)" is the whole turn's age, not the review's (26m shown on a 2 s old review,
// 22.12.), so the age is counted here: the same command seen under review on every look for HANG_MS.
import { createHash } from 'node:crypto';

export const HANG_MS = 8 * 60_000;
export const GAP_MS = 2 * 60_000; // looks further apart than this prove nothing about the time between them
export const FORGET_MS = 30 * 60_000; // the same command this long after its last sighting is a new request
export const RETRIES = 2;
export const REPROMPT = "Your last command's approval review hung, so orch cancelled it. Rerun the same step.";

const HEADER = /^[•◦] Reviewing (?:\d+ )?approval requests? \((?:\d+h )?(?:\d+m )?\d+s • esc to interrupt\)/;

// The command(s) under the live status line, or null when the pane shows no review. Live means directly above the
// input box (the last "›" line) with only indented lines between, so a header quoted in output or scrolled up is not
// one. The caller also checks that herdr still has the turn running.
export function underReview(screen: string): string | null {
  const lines = screen.split('\n');
  const box = lines.findLastIndex(l => l.startsWith('›'));
  if (box < 0) return null;
  const above = lines.slice(0, box);
  const at = above.findLastIndex(l => HEADER.test(l));
  if (at < 0) return null;
  const block = above.slice(at + 1);
  if (block.some(l => /^\S/.test(l))) return null;
  const tip = block.findIndex(l => /^\s*└ Tip:/.test(l));
  return block.slice(0, tip < 0 ? block.length : tip).join('\n').replace(/^\s*└\s*/, '').trim() || '(command not shown)';
}

// What is persisted of a command: never the command itself, which can carry credentials.
export const commandHash = (command: string) => createHash('sha256').update(command).digest('hex').slice(0, 16);

// cancelled: orch sent Escape and the rerun has not been seen yet, so a pane without a review is expected.
export type Watch = { command: string; since: number; seen: number; open: boolean; cancelled: boolean; retries: number; said: boolean };
export type Watches = Record<string, Watch>; // by pane
export type Pending = Record<string, { name: string; command: string }>; // re-prompts owed, by pane; command hashed

// One look at a pane. command is underReview's answer, over that herdr shows the turn ended. A review that clears by
// itself, a turn that ends and another command under review all start the count again.
// cancel: Escape and re-prompt. stalled: hung again after RETRIES.
export function look(watches: Watches, pane: string, command: string | null, over: boolean, now: number): 'cancel' | 'stalled' | undefined {
  let w: Watch | undefined = watches[pane];
  if (command === null) {
    if (w && (!w.cancelled || over)) delete watches[pane];
    else if (w) w.open = false;
    return;
  }
  const hash = commandHash(command);
  if (!w || w.command !== hash || now - w.seen > FORGET_MS)
    w = watches[pane] = { command: hash, since: now, seen: now, open: true, cancelled: false, retries: 0, said: false };
  if (!w.open || now - w.seen > GAP_MS) w.since = now;
  Object.assign(w, { seen: now, open: true, cancelled: false });
  if (now - w.since < HANG_MS) return;
  if (w.retries < RETRIES) { w.retries++; w.open = false; w.cancelled = true; return 'cancel'; }
  if (!w.said) { w.said = true; return 'stalled'; }
}

export const hungLine = (name: string, pane: string, why: string) =>
  `STALLED worker ${name} [${pane}] -: approval review hung, ${why}`;

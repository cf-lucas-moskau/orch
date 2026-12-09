# The cockpit

`npm run -s queue` serves it on port 7390, on 127.0.0.1 and the tailnet address. Tailnet browsers need the one-time login link from `~/Library/Logs/orch.queue.log`; localhost needs none. The watcher starts it when the port is down. The approved designs are `docs/cockpit/design-desktop.dc.html` and `design-phone.dc.html`.

The page polls every 5 seconds (`GET /api/cockpit?rev=<rev>`). The server rebuilds only when a ledger file it reads changed (size and mtime), a running worker or orch itself has a new feed event (other sessions' hook lines do not count; each feed file is read once and then only its new bytes), herdr's panes or a PR state moved, or the outbox changed; when the rev the page sends is still current it answers `{ rev, same: true }` and the page touches nothing. A changed build is patched in place: each ask and topic row is keyed and rebuilt only when what it shows changed, so focus, scroll and typed text stay; clocks, ages and countdowns tick as text. Answers go to orch's pane through `orch steer`, one at a time, which logs them. A topic's × and Reopen change the topic file under its lock and log to log.md.

## What it shows

The header says how many calls are Lucas's, how many topics move and how many workers run. The workers bar shows the cap from `local.md`, with running workers filled and parked ones (status running, pane gone in herdr) grey. Each square is a button: hover or keyboard focus shows the worker's name, repo, stage, how long it runs, what it last said or was told, its task, and for a parked one why (the newest log line naming it, or the decision it waits on); a click or Enter opens the topic it works on. The Claude meter shows the week and 5-hour window of the seat the live login belongs to (`accounts/state.json`, organization from `~/.claude.json`).

Your call lists every open decision, blocked worker, worker question, idea ask, unshipped PR merge and deploy (src/queue.ts). One is open at a time; the others are rows. Each has its option buttons (a decision's numbered options, the first button orch's pick), Later, and a free-text box. Enter sends the text, Shift+Enter is a new line. Free text reaches orch as `<prefix>Lucas wrote: "<text>"`, for example `D-157: Lucas wrote: "reboot tonight"`. An answer goes to the server at once and waits there 6 seconds (`ORCH_QUEUE_HOLD_MS`) before orch gets it; Undo is `POST /api/cancel` with the entry's id while it waits, so a closed tab or locked phone loses nothing and every device sees it held, sending, sent or failed. The outbox lives in the server's memory: a restart of the server during the 6 seconds drops what it held. The typed words stay with the entry, so Undo or a failure puts them back in the box on whichever device shows it. When its turn to go to orch comes, the item is checked again; one that changed or left gets nothing. Text written for an older version of an item is refused once, with a note on the card. The `a` key focuses orch's pick, Enter sends it; a held key fires once. The server refuses an answer to an item that changed or left, and a second answer from another device. Answered items stay as sent rows until they leave the queue.

Topics lists `topics/<id>.json` that are not closed, with a six-stage track: new, plan, build, check, you, shipped. A click opens the deep dive: summary, links, screenshots, the timeline, and "Tell orch about this topic", which sends `Topic <id> (title, not Lucas's words: "<title>"): Lucas wrote: "<text>"` (the title JSON-quoted as data) through the same 6-second outbox (Undo puts the words back) and then notes it on the topic. One note per topic at a time. Links open in a side panel. Images and clips show as a gallery, markdown renders, and a live http page shows in an iframe when it allows framing (checked by `/api/frame`, which probes only a topic's own links on tailnet hosts, `*.ts.net` or 100.64.0.0/10, and connects only when the name resolves to tailnet addresses at connect time, never loopback or the LAN; it follows no redirect). Anything else, GitHub PRs included, is a plain link. × closes a topic into the Archive tab, which has Reopen. `orch run` and `orch address` put each worker on a topic (`--topic <id>`, else the newest open topic matching its name, then its repo, else a new topic named after the worker alone, never the bare repo, so it takes no later unrelated work: id and match from the worker name (`<repo>-pr<n>` for address), title from the task's first line or `PR #<n>: <title>`, one line without control characters; a concurrent dispatch that made the same topic first is joined, and an unreadable topic file is never overwritten) and saves it in the worker's `topic` field; any running or not-cleaned-up worker that still has no open topic is listed under Unsorted below the topics, and asks always show in the queue whether or not a topic claims them.

Routines lists each routine's last run with its result line. The line comes from that day's `notes/<date>.md` (the sentence that names the routine, or a line under its heading), else its own log.md line, else `routines/state.json`. A line naming an open decision is tagged with it. A failure, warning or "needs a look" is tagged LOOK. Below it, the quiet events of the last 24 hours: watcher-started turns of orch that ended without a report or question, and routine handoffs.

## Topic stages

A topic's stage comes from what runs and waits now, else from its newest move:

1. An open ask belongs to it: you.
2. One of its workers runs: check once its gates passed, a review ran or a PR opened since it started; build before that.
3. Otherwise the newest event that moved it, stored or from log.md: a merge ships it, a run builds, gates, reviews and PRs check, `orch topic move` sets any stage.

A worker belongs to a topic by its `topic` field in workers.json, else by its name or repo in the topic's `match`. A repo match takes only workers still running or started since the topic opened. A decision belongs by `- Topic: <id>`, else by its session being one of the topic's workers or routines, else by its id in `match`. A routine run adds an event; only its newest run carries the notes' result line, older runs keep their own log line. A merge ships a topic only when one of its own workers opened that PR. A decision without a Topic line joins through its session only while open or opened since the topic opened. A parked worker moves no topic. Topic files are written under a lock directory (`topics/.<id>.lock`, holding its owner's token) with a unique temporary name, so concurrent notes and a close never overwrite each other. A lock left by a crashed writer is taken over after 30 s, only under a second lock (`.<id>.break`) that re-checks its age, so two writers never both take over. The CLI waits up to 10 s for a lock; the cockpit server never waits on its event loop: it retries on timers for 2 s and then answers busy. Events from log.md (runs, gates, reviews, PRs, merges, cleanups, decisions, routines) are derived on every read and never written back.

## orch topic

```
orch topic new <id> "<title>" [--match name,repo,...]
orch topic move <id> <new|plan|build|check|you|shipped> [--who you]
orch topic note <id> "<text>" [--who you|orch|<worker>] [--at "YYYY-MM-DD HH:MM"] [--ref <url|path>]
orch topic link <id> "<label>" <url|path>
orch topic set <id> title|line|summary "<text>"
orch topic match <id> <worker|repo|routine|idea|D-NN> ...
orch topic close <id> | reopen <id>
orch topic list [--all]
```

An id is lowercase letters, digits and dashes. new, move, close and reopen log to log.md; notes, links and fields are the topic's own record. A link is an http(s) url or an absolute local path; `.md` files render in the panel, images and clips join the gallery. `orch decision new "<question>" --topic <id>` puts the topic into the decision file.

# The cockpit

`npm run -s queue` serves it on port 7390, on 127.0.0.1 and the tailnet address. Tailnet browsers need the one-time login link from `~/Library/Logs/orch.queue.log`; localhost needs none. The watcher starts it when the port is down. The approved designs are `docs/cockpit/design-desktop.dc.html` and `design-phone.dc.html`.

The page reads the ledger every 5 seconds (`GET /api/cockpit`). It writes nothing itself. Answers go to orch's pane through `orch steer`, which logs them. A topic's × and Reopen go through `orch topic close|reopen`, which logs too.

## What it shows

The header says how many calls are Lucas's, how many topics move and how many workers run. The workers bar shows the cap from `local.md`, with running workers filled and parked ones (status running, pane gone in herdr) grey. The Claude meter shows the week and 5-hour window of the seat the live login belongs to (`accounts/state.json`, organization from `~/.claude.json`).

Your call lists every open decision, blocked worker, worker question, idea ask, unshipped PR merge and deploy (src/queue.ts). One is open at a time; the others are rows. Each has its option buttons (a decision's numbered options, the first button orch's pick), Later, and a free-text box. Enter sends the text, Shift+Enter is a new line. Free text reaches orch as `<prefix>Lucas wrote: "<text>"`, for example `D-157: Lucas wrote: "reboot tonight"`. An answer waits 6 seconds before it is sent, so Undo can take it back. The server refuses an answer to an item that changed or left, and a second answer from another device. Answered items stay as sent rows until they leave the queue.

Topics lists `topics/<id>.json` that are not closed, with a six-stage track: new, plan, build, check, you, shipped. A click opens the deep dive: summary, links, screenshots, the timeline, and "Tell orch about this topic", which sends `Topic <id> (<title>): Lucas wrote: "<text>"` and notes it on the topic. Links open in a side panel. Images and clips show as a gallery, markdown renders, and a live http page shows in an iframe when it allows framing (checked by `/api/frame`). Anything else, GitHub PRs included, is a plain link. × closes a topic into the Archive tab, which has Reopen.

Routines lists each routine's last run with its result line. The line comes from that day's `notes/<date>.md` (the sentence that names the routine, or a line under its heading), else its own log.md line, else `routines/state.json`. A line naming an open decision is tagged with it. A failure, warning or "needs a look" is tagged LOOK. Below it, the quiet events of the last 24 hours: watcher-started turns of orch that ended without a report or question, and routine handoffs.

## Topic stages

A topic's stage comes from what runs and waits now, else from its newest move:

1. An open ask belongs to it: you.
2. One of its workers runs: check once its gates passed, a review ran or a PR opened since it started; build before that.
3. Otherwise the newest event that moved it, stored or from log.md: a merge ships it, a run builds, gates, reviews and PRs check, `orch topic move` sets any stage.

A worker belongs to a topic by its `topic` field in workers.json, else by its name or repo in the topic's `match`. A repo match takes only workers still running or started since the topic opened. A decision belongs by `- Topic: <id>`, else by its session being one of the topic's workers or routines, else by its id in `match`. A routine run adds an event with its result line. Events from log.md (runs, gates, reviews, PRs, merges, cleanups, decisions, routines) are derived on every read and never written back.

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

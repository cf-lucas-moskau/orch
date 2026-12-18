#!/bin/bash
# Appends one line per Claude Code hook event to $ORCH_DIR/feed for orch to read (npm run setup installs it).
# Codex runs it too (ORCH_AGENT=codex in ~/.codex/hooks.json); its PermissionRequest is logged as Notification.
# Must never block or fail the session: no orch dir means no-op, errors are swallowed, always exit 0.
dir="${ORCH_DIR:-$HOME/orch}"
[ -d "$dir" ] || exit 0
# Headless runs (claude -p, the Agent SDK) are one-offs, not sessions orch watches. The payload doesn't say print mode;
# Claude Code sets CLAUDE_CODE_ENTRYPOINT=sdk-cli (sdk-ts, sdk-py) for them and cli for an interactive session.
in=$(cat)
if [ "${ORCH_AGENT:-claude}" = claude ]; then case "${CLAUDE_CODE_ENTRYPOINT:-}" in sdk-*) exit 0 ;; esac; fi
# The heartbeat: one compact line per tool call in feed/tools/<date>.jsonl, apart from the turn events every other
# reader of feed/ expects. One jq run; never the tool's output, and env assignments, tokens and long opaque strings
# in a command are blanked. A prompt that merely mentions PostToolUse gets nothing from this jq and goes on below.
case "$in" in *PostToolUse*|*post_tool_use*)
  t=$(printf '%s' "$in" | jq -c --arg ts "$(date -u +%FT%TZ)" --arg agent "${ORCH_AGENT:-claude}" '
    select(.hook_event_name == "PostToolUse" or .hook_event_name == "post_tool_use")
    | (.tool_input | if type == "string" then (try fromjson catch .) else . end) as $in
    | (if ($in | type) == "object" then $in else {} end) as $o
    | (if ($in | type) == "string" then $in else ($o.input // $o.patch // "" | tostring) end) as $patch
    | ([$patch | scan("\\*\\*\\* (?:Add|Update|Delete) File: ([^\\n]+)") | .[0]]) as $patched
    | (($o.command // $o.cmd // "") | if type == "array" then join(" ") else tostring end) as $cmd
    | ($o.file_path // $o.notebook_path // $o.path // $o.filename // $o.url // $o.pattern // $o.query // $o.description // $o.skill // $o.subject // "" | tostring) as $named
    | {
        ts: $ts, sid: .session_id, event: "PostToolUse", cwd: .cwd, agent: $agent, tool: (.tool_name // "?"),
        target: (if $cmd != "" then $cmd elif $named != "" then $named else ($patched[0] // "") end
          | gsub("\\s+"; " ")
          | gsub("\\b(?<k>[A-Z][A-Z0-9_]*)=(\"[^\"]*\"|'"'"'[^'"'"']*'"'"'|\\S+)"; "\(.k)=…")
          | gsub("(?i)(?<k>bearer|basic|-u|--user) +\\S+"; "\(.k) …")
          | gsub("(?i)(?<k>token|secret|password|passwd|api[_-]?key|authorization|bearer)(?<s>[=: ]+)\\S+"; "\(.k)\(.s)…")
          | gsub("[A-Za-z0-9_+=-]{40,}"; "…")
          | .[0:80])
      }
      + ([$named, $patched[], ($cmd | scan("[^\\s\"'"'"'=<>|;&()]+\\.(?:png|jpe?g|webp|gif)\\b"))]
          | map(select(test("\\.(png|jpe?g|webp|gif)$"; "i"))) | unique | .[0:5]
          | if length > 0 then { paths: . } else {} end)
      + (if .tool_name == "TodoWrite" then { plan: ($o.todos // [] | map({ text: (.content // "" | .[0:80]), status })[0:30]) }
         elif .tool_name == "update_plan" then { plan: ($o.plan // [] | map({ text: (.step // "" | .[0:80]), status })[0:30]) }
         elif .tool_name == "TaskCreate" then { task: { subject: ($o.subject // "" | .[0:80]) } }
         elif .tool_name == "TaskUpdate" then { task: ({ id: ($o.taskId // "" | tostring), status: ($o.status // "") } + (if $o.subject then { subject: ($o.subject | .[0:80]) } else {} end)) }
         else {} end)' 2>/dev/null)
  if [ -n "$t" ]; then
    {
      mkdir -p "$dir/feed/tools"
      f="$dir/feed/tools/$(date +%F).jsonl"
      # A new day sweeps heartbeat files over a week old; about one call in a hundred checks the day's size and moves
      # a file past 50 MB aside to <date>.1.jsonl, which the cockpit doesn't read (a busy day is a few MB).
      [ -f "$f" ] || find "$dir/feed/tools" -name '*.jsonl' -mtime +7 -delete
      if [ $((RANDOM % 100)) = 0 ] && [ "$(stat -f%z "$f" 2>/dev/null || stat -c%s "$f" 2>/dev/null || echo 0)" -gt 52428800 ]; then mv -f "$f" "${f%.jsonl}.1.jsonl"; fi
      printf '%s\n' "$t" >> "$f"
    } 2>/dev/null
    exit 0
  fi ;;
esac
{
  mkdir -p "$dir/feed"
  ev=$(printf '%s' "$in" | jq -r '.hook_event_name // empty')
  tp=$(printf '%s' "$in" | jq -r '.transcript_path // empty')
  last=""
  if [ "$ev" = Stop ] && [ -f "$tp" ]; then
    last=$(tail -n 80 "$tp" | jq -rs '[.[] | select(.type == "assistant") | .message.content[]? | select(.type == "text") | .text] | last // ""')
  fi
  printf '%s' "$in" | jq -c --arg ts "$(date -u +%FT%TZ)" --arg last "$last" --arg agent "${ORCH_AGENT:-claude}" '
  if .hook_event_name == "PermissionRequest" then
    .hook_event_name = "Notification" | .message = "Codex needs your permission: " + (.tool_input.description // .tool_name // "")
  elif .hook_event_name == "StopFailure" then
    .last_assistant_message = (["API error: " + (.error // "unknown" | tostring),(.error_details // empty | tostring), (.last_assistant_message // empty)]
      | map(select(. != "")) | join(" | "))
  else . end | {
    ts: $ts, sid: .session_id, event: .hook_event_name, cwd: .cwd, agent: $agent,
    prompt: ((.prompt // "") | split("\n")[0] | .[0:300]),
    msg: ((.last_assistant_message // (if $last == "" then null else $last end) // .message // "") | .[0:400]),
    tail: ((.last_assistant_message // (if $last == "" then null else $last end) // .message // "") | .[-300:])
  } + (if .hook_event_name == "UserPromptSubmit" then { head: ((.prompt // "") | gsub("\\s+"; " ") | .[0:1000]) } else {} end)' >> "$dir/feed/$(date +%F).jsonl"
} 2>/dev/null
exit 0

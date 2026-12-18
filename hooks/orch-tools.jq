# One heartbeat line for a tool call (hooks/orch-feed.sh runs it on PostToolUse). Never the tool's output or a file's
# body; red (redact.jq) blanks credentials in what is kept. Input: the hook payload; $ts and $agent from the hook.
include "redact";

select(.hook_event_name == "PostToolUse" or .hook_event_name == "post_tool_use")
| (.tool_input | if type == "string" then (try fromjson catch .) else . end) as $in
| (if ($in | type) == "object" then $in else {} end) as $o
| (if ($in | type) == "string" then $in else ($o.input // $o.patch // "" | tostring) end) as $patch
| ([$patch | scan("\\*\\*\\* (?:Add|Update|Delete) File: ([^\\n]+)") | .[0]]) as $patched
| (($o.command // $o.cmd // "") | if type == "array" then join(" ") else tostring end) as $cmd
| ($o.file_path // $o.notebook_path // $o.path // $o.filename // $o.url // $o.pattern // $o.query // $o.description // $o.skill // $o.subject // "" | tostring) as $named
| {
    ts: $ts, sid: .session_id, event: "PostToolUse", cwd: .cwd, agent: $agent, tool: (.tool_name // "?"),
    target: (if $cmd != "" then $cmd elif $named != "" then $named else ($patched[0] // "") end | red | .[0:80])
  }
  + ([$named, $patched[], ($cmd | red | scan("[^\\s\"'=<>|;&()]+\\.(?:png|jpe?g|webp|gif)\\b"))]
      | map(select(test("\\.(png|jpe?g|webp|gif)$"; "i")) | red | select(test("…") | not)) | unique | .[0:5]
      | if length > 0 then { paths: . } else {} end)
  + (if .tool_name == "TodoWrite" then { plan: ($o.todos // [] | map({ text: (.content // "" | .[0:80]), status })[0:30]) }
     elif .tool_name == "update_plan" then { plan: ($o.plan // [] | map({ text: (.step // "" | .[0:80]), status })[0:30]) }
     elif .tool_name == "TaskCreate" then { task: { subject: ($o.subject // "" | .[0:80]) } }
     elif .tool_name == "TaskUpdate" then { task: ({ id: ($o.taskId // "" | tostring), status: ($o.status // "") } + (if $o.subject then { subject: ($o.subject | .[0:80]) } else {} end)) }
     else {} end)

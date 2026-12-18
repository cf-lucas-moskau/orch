# One heartbeat line for a tool call (hooks/orch-feed.sh runs it on PostToolUse). Never the tool's output or a file's
# body; red blanks credentials in what is kept. Input: the hook payload; $ts and $agent from the hook.

# A quoted or bare value.
def val: "(\"[^\"]*\"|'[^']*'|[^\\s\"'&]+)";
def red:
  gsub("\\s+"; " ")
  # URL userinfo: https://user:pass@host, postgres://u:secret@db
  | gsub("(?<s>[A-Za-z][A-Za-z0-9+.-]*://)[^/@\\s\"']+@"; "\(.s)…@")
  # Bearer and Basic credentials, as whole words only.
  | gsub("(?i)\\b(?<k>bearer|basic) +\\S+"; "\(.k) …")
  # curl -u/--user user:pass (a value with a colon, so git push -u origin main stays), --password and sshpass -p.
  | gsub("(?<k>(?:^|\\s)(?:-u|--user)(?:=|\\s+))(?:\"[^\"]*:[^\"]*\"|'[^']*:[^']*'|[^\\s\"']*:\\S*)"; "\(.k)…")
  | gsub("(?i)(?<k>(?:^|\\s)--pass(?:word)?(?:=|\\s+))" + val; "\(.k)…")
  | gsub("(?<k>\\bsshpass\\s+-p\\s*)" + val; "\(.k)…")
  # A flag naming a credential, its value after a space: --token X, --api-key X, --secret X, --auth X, -password X,
  # and gh secret set's --body X.
  | gsub("(?i)(?<k>(?:^|\\s)--?[A-Za-z0-9_-]*(?:token|secret|passw(?:or)?d|pass|pwd|api[_-]?key|auth(?!or)|credentials?)[A-Za-z0-9_-]*\\s+)(?!-)" + val; "\(.k)…")
  | gsub("(?<k>\\bsecret\\s+set\\b.*?\\s(?:--body|-b)\\s+)" + val; "\(.k)…")
  # mysql -pSecret: -p glued to its value (not find's -print, -prune, -path, -perm, nor a -password flag).
  | gsub("(?<k>(?:^|\\s)-p)(?!rint|rune|ath|erm|ass|wd)[^\\s\\d-]\\S*"; "\(.k)…")
  # NAME=value, and any name holding key, secret, token, password, pwd, pass, sig, auth or credential, either case,
  # compound or not (aws_secret_access_key=, api-key:, sig=, X-Auth-Token: ...).
  | gsub("\\b(?<k>[A-Z][A-Z0-9_]*)=" + val; "\(.k)=…")
  | gsub("(?i)(?<k>\\b[A-Za-z0-9_.-]*(?:key|secret|token|passw(?:or)?d|pwd|pass|sig|signature|auth|authorization|credentials?)[A-Za-z0-9_-]*)(?<s>\\s*[=:]\\s*)" + val; "\(.k)\(.s)…")
  # Long opaque strings (a path keeps its slashes).
  | gsub("[A-Za-z0-9_+=-]{40,}"; "…");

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

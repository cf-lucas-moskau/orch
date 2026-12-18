# red blanks credentials to "…" in a string and collapses its whitespace. The one set of rules for what leaves a
# session: the heartbeat's targets (orch-tools.jq) and the pane lines the Now line's model reads (src/now-io.ts).
# Use it with jq -L <this folder> 'include "redact"; red'.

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

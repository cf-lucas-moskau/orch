#!/usr/bin/env bash
# Nightly disk hygiene for the Mac orch runs on. Dry run by default; --apply deletes.
# Steps 9-12 (orphan worktrees, evrloot-next data runs, VM sizes, top folders) live in src/hygiene.ts.
# Never touches ~/Movies, ~/Downloads, Go's cache, or named Docker volumes outside orch-*, pulse-* and pulsedev* compose projects.
set -uo pipefail

APPLY=0
case "${1:---dry-run}" in
  --apply) APPLY=1 ;;
  --dry-run) ;;
  *) echo "usage: $0 [--dry-run|--apply]" >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLAUDE_TMP="${DISK_HYGIENE_TMP:-/private/tmp/claude-$(id -u)}"
CODE_DIR="${DISK_HYGIENE_CODE:-$HOME/code}"
BUILD_CACHE_KEEP_GB=5
NOW=$(date +%s)
WEEK=$((7 * 86400))
THREE_DAYS=$((3 * 86400))

free_kb() { df -k "$ROOT" | awk 'NR==2 { print $4 }'; }
gb() { awk -v kb="$1" 'BEGIN { printf "%.1f GB", kb / 1048576 }'; }
# "1.23GB", "512MB", "0B" from docker into KB.
to_kb() {
  awk -v s="$1" 'BEGIN {
    n = s + 0; u = s; sub(/^[0-9.]+/, "", u)
    m["B"] = 1/1024; m["kB"] = 1; m["KB"] = 1; m["MB"] = 1024; m["GB"] = 1048576; m["TB"] = 1073741824
    printf "%d", n * (u in m ? m[u] : 0)
  }'
}
# Docker can hang when its VM is wedged; give up instead of blocking the weekly run.
with_timeout() { perl -e 'alarm shift; exec @ARGV' "$@"; }
run() { if [ "$APPLY" = 1 ]; then "$@"; fi; }
# du of paths in KB, 0 if none exist.
size_kb() { du -sk "$@" 2>/dev/null | awk '{ s += $1 } END { print s + 0 }'; }

SUMMARY=()
step() { SUMMARY+=("$(printf '%-22s %s' "$1" "$2")"); }
VERB=$([ "$APPLY" = 1 ] && echo freed || echo "would free")

BEFORE=$(free_kb)

# Every process's cwd, open files and command line, so nothing in use gets deleted. Fails closed: when lsof errors,
# is denied (lists nothing, not even itself) or times out, every path counts as in use.
LSOF_OUT="$(with_timeout "${DISK_HYGIENE_LSOF_TIMEOUT:-120}" lsof -Fn 2>/dev/null)"; LSOF_RC=$?
LSOF_OK=1
if [ "$LSOF_RC" -ne 0 ] || [ -z "$LSOF_OUT" ]; then
  LSOF_OK=0; SUMMARY+=("WARNING: busy check failed (lsof exit $LSOF_RC); kept everything that could be in use")
fi
IN_USE="$( (sed -n 's/^n//p' <<<"$LSOF_OUT"; ps -axww -o command= 2>/dev/null) )"
re_escape() { sed 's/[][\.*^$+?(){}|]/\\&/g' <<<"$1"; }
# A path counts as in use when a cwd, open file or argument is it or lies under it, not when it merely shares a prefix.
# lsof reports resolved paths (/private/var for /var), so both spellings are checked.
in_use() {
  local p
  [ "$LSOF_OK" = 1 ] || return 0
  for p in "$1" "$(cd "$1" 2>/dev/null && pwd -P)"; do
    [ -n "$p" ] && grep -qE -- "(^|[[:space:]=:'\"])$(re_escape "$p")(/|[[:space:]'\"]|$)" <<<"$IN_USE" && return 0
  done
  return 1
}

DOCKER=0
# "<volume> <size>" for every local volume. Only section headers switch sections; volume names can contain "usage".
volume_sizes() { docker system df -v | awk '/^[A-Z][A-Za-z ]* usage:/ { on = /^Local Volumes/; next } on && NF && $1 != "VOLUME" { print $1, $NF }'; }
if command -v docker >/dev/null && with_timeout 15 docker info >/dev/null 2>&1; then DOCKER=1; fi

# 1. Build cache above 5 GB.
if [ "$DOCKER" = 1 ]; then
  cache_kb=$(to_kb "$(docker system df --format '{{.Type}} {{.Size}}' | awk '/^Build Cache/ { print $3 }')")
  over=$((cache_kb - BUILD_CACHE_KEEP_GB * 1048576)); [ "$over" -lt 0 ] && over=0
  if [ "$APPLY" = 1 ] && [ "$over" -gt 0 ]; then
    with_timeout 600 docker builder prune -f --max-used-space "${BUILD_CACHE_KEEP_GB}GB" >/dev/null 2>&1
    after=$(to_kb "$(docker system df --format '{{.Type}} {{.Size}}' | awk '/^Build Cache/ { print $3 }')")
    over=$((cache_kb - after))
  fi
  step "docker build cache" "$VERB $(gb "$over") (cache $(gb "$cache_kb"), keeps ${BUILD_CACHE_KEEP_GB} GB)"
else
  step "docker build cache" "skipped, Docker is not running"
fi

# 2. Images no container uses, created 7+ days ago (Docker records no last-used time).
if [ "$DOCKER" = 1 ]; then
  used=$(docker ps -aq | xargs docker inspect --format '{{.Image}}' 2>/dev/null)
  cutoff=$((NOW - WEEK))
  img_kb=0; img_n=0
  while read -r id created size; do
    [ -z "$id" ] && continue
    grep -q "$id" <<<"$used" && continue
    [ "$created" -gt "$cutoff" ] && continue
    img_kb=$((img_kb + size / 1024)); img_n=$((img_n + 1))
  done < <(docker image ls -aq --no-trunc | sort -u | xargs docker image inspect --format '{{.Id}} {{.Created}} {{.Size}}' 2>/dev/null |
    while read -r id created size; do echo "$id $(date -j -u -f '%Y-%m-%dT%H:%M:%S' "${created%%.*}" +%s 2>/dev/null || echo "$NOW") $size"; done)
  if [ "$APPLY" = 1 ] && [ "$img_n" -gt 0 ]; then
    out=$(with_timeout 600 docker image prune -a -f --filter "until=168h" 2>&1)
    img_kb=$(to_kb "$(sed -n 's/^Total reclaimed space: //p' <<<"$out")")
  fi
  step "docker images" "$VERB $(gb "$img_kb") ($img_n unused, 7+ days old; shared layers make this an upper bound)"
else
  step "docker images" "skipped, Docker is not running"
fi

# 3. Worker compose stacks (orch-*, pulse-*, pulsedev*) stopped for 7+ days, with their volumes.
if [ "$DOCKER" = 1 ]; then
  stale=()
  for p in $(docker compose ls -a --format json | jq -r '.[].Name | select(test("^(orch-|pulse-|pulsedev)"))'); do
    ids=$(docker ps -aq --filter "label=com.docker.compose.project=$p")
    [ -z "$ids" ] && continue
    # Running containers or any that stopped within the week keep the project.
    recent=$(docker inspect --format '{{.State.Running}} {{.State.FinishedAt}}' $ids | while read -r running finished; do
      t=$(date -j -u -f '%Y-%m-%dT%H:%M:%S' "${finished%%.*}" +%s 2>/dev/null || echo "$NOW")
      if [ "$running" = true ] || [ $((NOW - t)) -lt "$WEEK" ]; then echo x; fi
    done)
    [ -z "$recent" ] && stale+=("$p")
  done
  vol_kb=0
  [ "${#stale[@]}" -gt 0 ] && volumes=$(volume_sizes)
  for p in "${stale[@]+"${stale[@]}"}"; do
    for v in $(docker volume ls -q --filter "label=com.docker.compose.project=$p"); do
      vol_kb=$((vol_kb + $(to_kb "$(awk -v v="$v" '$1 == v { print $2 }' <<<"$volumes")")))
    done
    run with_timeout 300 docker compose -p "$p" down -v >/dev/null 2>&1
  done
  step "worker compose stacks" "$VERB $(gb "$vol_kb") of volumes (${#stale[@]} stopped 7+ days${stale[*]+: ${stale[*]}})"
else
  step "worker compose stacks" "skipped, Docker is not running"
fi

# 4. Anonymous volumes no container uses, created 3+ days ago: what `docker run` without --rm leaves behind
# (workers' throwaway Postgres filled 20 GB in a week). Named volumes are never touched.
if [ "$DOCKER" = 1 ]; then
  anon=(); anon_kb=0
  volumes=$(volume_sizes)
  while read -r v created; do
    [[ "$v" =~ ^[0-9a-f]{64}$ ]] || continue
    t=$(date -j -u -f '%Y-%m-%dT%H:%M:%S' "${created%%[.Z+]*}" +%s 2>/dev/null || echo "$NOW")
    [ $((NOW - t)) -lt "$THREE_DAYS" ] && continue
    anon+=("$v"); anon_kb=$((anon_kb + $(to_kb "$(awk -v v="$v" '$1 == v { print $2 }' <<<"$volumes")")))
    run with_timeout 60 docker volume rm "$v" >/dev/null 2>&1
  done < <(docker volume ls -q --filter dangling=true --filter label=com.docker.volume.anonymous | xargs docker volume inspect --format '{{.Name}} {{.CreatedAt}}' 2>/dev/null)
  step "anonymous volumes" "$VERB $(gb "$anon_kb") (${#anon[@]} unused, 3+ days old)"
else
  step "anonymous volumes" "skipped, Docker is not running"
fi

# 5. node_modules in ~/code projects untouched for 90+ days and not in use.
nm_kb=0; nm=()
for d in "$CODE_DIR"/*/; do
  d="${d%/}"
  [ -d "$d/node_modules" ] || continue
  fresh=$(find "$d" "$d"/package.json "$d"/package-lock.json "$d"/yarn.lock "$d"/pnpm-lock.yaml "$d"/bun.lockb -maxdepth 0 -mtime -90 2>/dev/null)
  [ -n "$fresh" ] && continue
  in_use "$d" && continue
  nm_kb=$((nm_kb + $(size_kb "$d/node_modules"))); nm+=("${d##*/}")
  run rm -rf "$d/node_modules"
done
step "stale node_modules" "$VERB $(gb "$nm_kb") (${#nm[@]} projects untouched 90+ days${nm[*]+: ${nm[*]}})"

# 6. Claude scratch folders idle 3+ days, except orch's own and running workers'.
keep=("$(sed 's/[^a-zA-Z0-9]/-/g' <<<"$ROOT")")
if [ -f "$ROOT/workers.json" ]; then
  while read -r wt; do keep+=("$(sed 's/[^a-zA-Z0-9]/-/g' <<<"$wt")"); done \
    < <(jq -r '.[] | select(.status == "running") | .worktree' "$ROOT/workers.json")
fi
tmp_kb=0; tmp_n=0
if [ -d "$CLAUDE_TMP" ]; then
  for d in "$CLAUDE_TMP"/*/; do
    d="${d%/}"; name="${d##*/}"
    printf '%s\n' "${keep[@]}" | grep -qxF -- "$name" && continue
    [ -n "$(find "$d" -mtime -3 -print -quit 2>/dev/null)" ] && continue
    in_use "$d" && continue
    tmp_kb=$((tmp_kb + $(size_kb "$d"))); tmp_n=$((tmp_n + 1))
    run rm -rf "$d"
  done
fi
step "claude scratch" "$VERB $(gb "$tmp_kb") ($tmp_n folders idle 3+ days)"

# 7. Evrloot test temp folders in the per-user TMPDIR idle 6+ hours: a killed test run never reaches its cleanup
# (220k of them by November 2026). Only mkdtemp names (prefix + 6 characters, or a scratch sweep's .gone-<pid>) of
# the exact prefixes evrloot-next's tests and tools pass to mkdtemp or scratch(); generic ones another tool could use
# (snap-, ledger-, plan-, greybox-, ...) are left out, and fixed-name caches like evr-guard-cache never match.
USER_TMP="${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null)}"; USER_TMP="${USER_TMP%/}"
TEST_TMP_PREFIXES='evr-admin-|evr-admin-cli-|evr-admin-file-|evr-admin-source-|evr-anomalies-|evr-anomalies-big-|evr-anomalies-session-|evr-art-|evr-art-cache-|evr-backup-nodocker-|evr-backup-test-|evr-bundle-|evr-catch-rate-|evr-cli-|evr-critic-|evr-d14-|evr-doctor-|evr-e2e-|evr-guard-|evr-houses-|evr-ipfs-|evr-main-depth-|evr-mongo-|evr-none-|evr-perf-gate-dist-|evr-perf-gate-main-|evr-perf-nightly-|evr-perf-pr-|evr-public-|evr-reconcile-|evr-returns-|evr-sec-|evr-security-|evr-shell-|evr-snap-|evr-thumbs-|evr-world-|anim-cut-cache-|anim-item-[a-z0-9]+-|anim-qa-|april-combat-|barrel-card-|greybox-inside-|guard-cache-db-|guard-cache-test-|repaint-list-'
TEST_TMP_RE="^(${TEST_TMP_PREFIXES})[A-Za-z0-9]{6}(\\.gone-[0-9]+)?\$"
tt=(); tt_kb=0; tt_unknown=0
if [ -n "$USER_TMP" ] && [ -d "$USER_TMP" ] && [ "$(cd "$USER_TMP" && pwd -P)" != / ]; then
  tt_real="$(cd "$USER_TMP" && pwd -P)"
  cand=()
  while IFS= read -r name; do cand+=("$name"); done < <(find "$USER_TMP/" -mindepth 1 -maxdepth 1 -type d -mmin +360 2>/dev/null |
    sed 's#.*/##' | grep -E -- "$TEST_TMP_RE")
  if [ "$LSOF_OK" != 1 ]; then
    tt_unknown=${#cand[@]}
  else
    # Top-level names under USER_TMP that any process has open, as cwd, as an open file or in its arguments.
    # One pass over IN_USE instead of in_use per folder: there can be hundreds of thousands.
    tt_busy="$(grep -oE -- "($(re_escape "$USER_TMP")|$(re_escape "$tt_real"))/[^/[:space:]'\"]+" <<<"$IN_USE" | sed 's#.*/##' | sort -u)"
    [ "${#cand[@]}" -gt 0 ] && while IFS= read -r name; do tt+=("${USER_TMP:?}/${name:?}"); done < <(printf '%s\n' "${cand[@]}" |
      grep -vxF -f <(printf '%s\n' "$tt_busy"))
    tt_unknown=$((${#cand[@]} - ${#tt[@]}))
  fi
  # One du and one rm per xargs batch, not per folder: there can be hundreds of thousands.
  if [ "${#tt[@]}" -gt 0 ]; then
    tt_kb=$(printf '%s\0' "${tt[@]}" | xargs -0 du -sk 2>/dev/null | awk '{ s += $1 } END { print s + 0 }')
    [ "$APPLY" = 1 ] && printf '%s\0' "${tt[@]}" | xargs -0 rm -rf --
  fi
fi
step "test temp folders" "$VERB $(gb "$tt_kb") (${#tt[@]} evrloot test folders idle 6+ hours, $tt_unknown busy/unknown kept)"

# 8. Electron updater leftovers; apps download them again when they update.
ship=("$HOME"/Library/Caches/*ShipIt)
ship_kb=0; ship_n=0
for d in "${ship[@]}"; do
  [ -d "$d" ] || continue
  in_use "$d" && continue
  ship_kb=$((ship_kb + $(size_kb "$d"))); ship_n=$((ship_n + 1))
  run rm -rf "$d"
done
step "ShipIt caches" "$VERB $(gb "$ship_kb") ($ship_n folders)"

# 9-12. Orphan worktrees, evrloot-next data runs, Docker.raw and swap, and the top 10 folders with their growth
# (src/hygiene.ts). Each delete is named with its size.
if [ -f "$ROOT/src/hygiene-run.ts" ]; then
  HYG="$(DISK_HYGIENE_ORCH="${DISK_HYGIENE_ORCH:-$ROOT}" node --experimental-strip-types --no-warnings "$ROOT/src/hygiene-run.ts" \
    "$([ "$APPLY" = 1 ] && echo --apply || echo --dry-run)" 2>&1)"; HYG_RC=$?
  while IFS= read -r l; do SUMMARY+=("$l"); done <<<"$HYG"
  [ "$HYG_RC" -ne 0 ] && SUMMARY+=("ERROR: src/hygiene-run.ts exited $HYG_RC")
else
  SUMMARY+=("ERROR: $ROOT/src/hygiene-run.ts missing; orphan worktrees, data runs and top folders not checked")
fi

AFTER=$(free_kb)
[ "$AFTER" -lt $((30 * 1048576)) ] && SUMMARY+=("WARNING: only $(gb "$AFTER") free after cleanup (under 30 GB); look at Docker.raw, worktrees and ~/code by hand")
echo "disk-hygiene ($([ "$APPLY" = 1 ] && echo apply || echo dry-run)): free $(gb "$BEFORE") before, $(gb "$AFTER") after"
printf '  %s\n' "${SUMMARY[@]}"
if [ "$APPLY" = 1 ]; then
  { echo "- $(date '+%Y-%m-%d %H:%M') disk-hygiene: free $(gb "$BEFORE") before, $(gb "$AFTER") after"; printf '  - %s\n' "${SUMMARY[@]}"; } >>"$ROOT/log.md"
fi
exit "${HYG_RC:-0}"

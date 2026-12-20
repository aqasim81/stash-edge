#!/usr/bin/env bash
#
# Run every open issue of Stash in one go: pick the next issue whose dependencies are closed, run it from plan to a
# reviewed pull request with green CI (scripts/auto/run_issue.sh), turn on GitHub auto-merge for that pull request,
# wait until GitHub has merged it and closed the issue, update main, and go on with the next issue.
#
# Merging: GitHub merges, and only when the required check `check` is green (branch protection on main). This
# script turns on auto-merge; sessions still cannot merge (CLAUDE.md rule 10, automated runs).
# Deploys: every merge to main deploys through CI once DEPLOY_ENABLED is set (.github/workflows/ci.yml).
#
# Order: the main chain and side issues of CLAUDE.md, by issue key; the first open one whose dependencies are closed
# runs next. Left out unless named in INCLUDE: 11 (optional), 12 (Access) and 17 (WAF on a domain), whose main work
# needs Ahmad. Rerun after a stop: if HEAD is on feat/<n>-* of an open issue, that issue is finished first.
# Follow-ups: before the merge wait, the `- [ ] ` lines of the pull request's "## Follow-ups" section (problems found
# outside the run's own change) become one issue "[fu<n>] Follow-ups from #<n>" (at most 10 items), which runs before the
# next key in ORDER. A follow-up issue's own follow-ups are not filed again; they stay in its pull request.
# Stops: a run that exits non-zero (BLOCKED, a check it cannot fix, stop requested), a pull request that is not
# merged within MERGE_TIMEOUT_SECONDS (for example a conflict), no ready issue left, or MAX_ISSUES reached.
#
# Usage (from anywhere in the repository):
#   run_all.sh                 run the queue (under caffeinate: caffeinate -i scripts/auto/run_all.sh)
#   run_all.sh status          the queue: done in this run, current issue, and what is ready next
#   run_all.sh stop            stop after the current session, or before the next issue
# Exit codes: 0 queue finished (nothing ready, or MAX_ISSUES reached), 1 stopped by a check, 3 stopped on request;
# another code is run_issue.sh's own (for example 143 when it was killed).
# Env:
#   DRY_RUN=1                  print the queue order with each issue's state and open dependencies, change nothing
#   INCLUDE="12 17 11"         keys to add at the end of the order
#   MAX_ISSUES=<n>             run at most n issues
#   TRUSTED_AUTHORS="a b"      GitHub logins, separated by spaces, whose issues run (default: the repository owner)
#   MERGE_TIMEOUT_SECONDS (1800), MERGE_POLL_SECONDS (30)
#   FAKE_RUN_ISSUE=<cmd>       use a stub instead of run_issue.sh (scripts/auto/selftest.sh)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(cd "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)" && pwd -P)"
cd "$REPO_ROOT"

AUTO_DIR=".auto"
LOCK_DIR="$AUTO_DIR/queue.lock"
QUEUE_FILE="$AUTO_DIR/queue"
STOP_FILE="$AUTO_DIR/queue-stop"
AUDIT_LOG="$AUTO_DIR/logs/cloudflare-calls.log"
RUN_ISSUE="${FAKE_RUN_ISSUE:-$SCRIPT_DIR/run_issue.sh}"
RESUME=""
ORDER="6b 6c 13 7 8 9 10+14 14b 15 16 18 ${INCLUDE:-}"
MAX_ISSUES="${MAX_ISSUES:-0}"
MERGE_TIMEOUT_SECONDS="${MERGE_TIMEOUT_SECONDS:-1800}"
MERGE_POLL_SECONDS="${MERGE_POLL_SECONDS:-30}"

# Print a timestamped line.
log() {
    printf '[%s] queue: %s\n' "$(date '+%H:%M:%S')" "$*" >&2
}

# Show a macOS notification when one can be shown; never fails.
notify() {
    command -v osascript >/dev/null 2>&1 || return 0
    osascript -e "display notification \"$1\" with title \"Stash queue\"" >/dev/null 2>&1 || true
}

# Stop the queue with a message and exit code (default 1).
die() {
    log "STOP: $1"
    notify "stopped: $1"
    exit "${2:-1}"
}

# Append one line to the queue's record of this run.
record() {
    mkdir -p "$AUTO_DIR"
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$QUEUE_FILE"
}

# Open issues by trusted authors (TRUSTED_AUTHORS, or the repository owner) as "<number> <title>" lines. The
# repository is public: issues by anyone else are never run.
open_issues() {
    local authors
    authors="$(trusted_authors)" || return 1
    gh issue list --state open --limit 200 --json number,title,author -q '.[] | "\(.author.login) \(.number) \(.title)"' \
        | awk -v authors=" $authors " 'index(authors, " " $1 " ") { sub(/^[^ ]+ /, ""); print }'
}

# GitHub logins whose issues the queue trusts.
trusted_authors() {
    if [[ -n "${TRUSTED_AUTHORS:-}" ]]; then echo "$TRUSTED_AUTHORS"; else gh repo view --json owner -q .owner.login; fi
}

# issue_for <key> <open issue lines>: the open issue number whose title starts with "[key] ", if any. Two matches
# stop the queue rather than guess.
issue_for() {
    local match
    match="$(awk -v key="[$1] " 'index(substr($0, length($1) + 2), key) == 1 { print $1 }' <<<"$2")"
    [[ "$(grep -c . <<<"$match")" -le 1 ]] || die "more than one open issue is titled [$1]: $(tr '\n' ' ' <<<"$match")"
    echo "$match"
}

# Open follow-up issues ("[fu<n>] ...") as "<number> <title>" lines, oldest first.
follow_up_issues() {
    awk '{ title = substr($0, length($1) + 2) } title ~ /^\[fu[0-9]+\] /' <<<"$1" | sort -n
}

# The next issue to run: an open follow-up issue whose dependencies are closed, else the first key in ORDER with an
# open issue whose dependencies are all closed.
next_issue() {
    local open key n deps
    open="$(open_issues)" || die "gh issue list failed"
    for n in $(follow_up_issues "$open" | cut -d' ' -f1); do
        deps="$("$RUN_ISSUE" deps "$n")" || die "could not read the dependencies of #$n"
        if [[ -z "$deps" ]]; then
            echo "$n"
            return
        fi
    done
    for key in $ORDER; do
        n="$(issue_for "$key" "$open")" || exit 1
        [[ -n "$n" ]] || continue
        deps="$("$RUN_ISSUE" deps "$n")" || die "could not read the dependencies of #$n"
        if [[ -z "$deps" ]]; then
            echo "$n"
            return
        fi
    done
}

# The local branch of an issue (feat/<n>-*), if there is one.
issue_branch() {
    git for-each-ref --format='%(refname:short)' "refs/heads/feat/$1-*" | head -1
}

# Update main from origin (fast-forward only), so the next issue starts from what GitHub has merged.
sync_main() {
    git switch --quiet main || die "could not switch to main"
    git pull --quiet --ff-only origin main || die "git pull --ff-only on main failed"
}

# The Cloudflare changes (allowed execute calls other than GET) logged by the guard for an issue, as Markdown lines.
cloudflare_changes() {
    [[ -f "$AUDIT_LOG" ]] || return 0
    node -e '
const [file, issue] = process.argv.slice(1);
for (const raw of require("fs").readFileSync(file, "utf8").split("\n")) {
	if (!raw) continue;
	let c;
	try { c = JSON.parse(raw); } catch { continue; }
	if (c.issue !== issue || c.tool !== "execute" || c.verdict !== "allowed") continue;
	const code = String(c.input?.code ?? "");
	const method = /method\s*:\s*["\x27](\w+)/.exec(code)?.[1] ?? "?";
	if (method === "GET") continue;
	const path = /path\s*:\s*[`"\x27]([^`"\x27]+)/.exec(code)?.[1] ?? "(path not literal)";
	console.log(`- ${c.time} ${method} \`${path}\``);
}' "$AUDIT_LOG" "$1"
}

# strip_section <heading> <text>: the text without the "## <heading>" section (up to the next "## " heading). The
# runner's own sections are always rewritten from its own data, so text a session wrote under them never counts.
strip_section() {
    awk -v h="## $1" '{ line = $0; sub(/\r$/, "", line); sub(/[ \t]+$/, "", line) } line == h { skip = 1; next } skip && /^## / { skip = 0 } !skip' <<<"$2"
}

# Before auto-merge: the runner writes its own block at the top of the pull request body (Closes #n, check setup
# changed, Cloudflare changes), above the text the session wrote. Text below cannot hide what comes before it (an
# unclosed <!-- or code fence only affects what follows), and the block is rebuilt from the runner's own data on
# every run: an earlier runner block and any section with the runner's headings are removed from the session text.
prepare_pr() {
    local n="$1" branch="$2" body changes gate block
    body="$(gh pr view "$branch" --json body -q .body)" || die "#$n: no pull request for $branch"
    body="$(awk 'lead && (/^[ \t\r]*$/ || (/^---[ \t\r]*$/ && !rule++)) { next } { lead = 0 }
        done { print; next } /^<!-- runner:end -->$/ { done = 1; lead = 1; next } { held = held $0 "\n" }
        END { if (!done) printf "%s", held }' <<<"$body")"
    body="$(strip_section 'Check and test setup changed' "$body")"
    body="$(strip_section 'Cloudflare changes made by the run' "$body")"
    git fetch --quiet origin main || die "#$n: git fetch origin failed"
    gate="$(git diff --name-only origin/main...HEAD -- package.json eslint.config.mjs vitest.config.mts tsconfig.json \
        test/tsconfig.json .prettierrc .prettierignore | tr '\n' ' ')" || die "#$n: git diff against origin/main failed"
    block="Closes #$n"
    if [[ -n "$gate" ]]; then
        block="$block

## Check and test setup changed

This run changed files that decide what CI checks: \`$gate\`. Review them; the pull request was merged automatically."
    fi
    changes="$(cloudflare_changes "$n")"
    if [[ -n "$changes" ]]; then
        block="$block

## Cloudflare changes made by the run

From the guard's audit log (\`$AUDIT_LOG\`):

$changes"
    fi
    body="$block

<!-- runner:end -->

---

$body"
    gh pr edit "$branch" --body "$body" >/dev/null || die "#$n: could not update the pull request body"
}

# Turn on auto-merge and wait until GitHub has merged the pull request and closed the issue.
merge_and_wait() {
    local n="$1" branch="$2" waited=0 state
    gh pr merge "$branch" --auto --squash >/dev/null || die "#$n: could not turn on auto-merge for $branch"
    log "#$n: auto-merge on; waiting for GitHub to merge $branch"
    while true; do
        state="$(gh pr view "$branch" --json state,mergeStateStatus -q '"\(.state) \(.mergeStateStatus)"' 2>/dev/null || echo "UNKNOWN")"
        case "$state" in
            MERGED*) break ;;
            CLOSED*) die "#$n: the pull request was closed without merging" ;;
            *DIRTY) die "#$n: the pull request has conflicts with main; rebase $branch, then run the queue again" ;;
        esac
        ((waited < MERGE_TIMEOUT_SECONDS)) || die "#$n: not merged after ${MERGE_TIMEOUT_SECONDS}s (state: $state)"
        [[ ! -f "$STOP_FILE" ]] || die "stop requested while waiting for the merge of #$n (auto-merge stays on)" 3
        sleep "$MERGE_POLL_SECONDS"
        waited=$((waited + MERGE_POLL_SECONDS))
    done
    waited=0
    until [[ "$(gh issue view "$n" --json state -q .state 2>/dev/null)" == CLOSED ]]; do
        ((waited < 120)) || die "#$n: the pull request is merged but the issue is still open"
        sleep "$MERGE_POLL_SECONDS"
        waited=$((waited + MERGE_POLL_SECONDS))
    done
}

# follow_up_items <pull request body>: the `- [ ] ` lines of its first "## Follow-ups" section, at most 10, each cut
# to 300 characters. Anything else is ignored. Lines with "depends on" are dropped (the runner reads that phrase in an
# issue body as its dependencies), and "@" becomes "(at)" so filing the issue notifies nobody.
follow_up_items() {
    awk '{ line = $0; sub(/\r$/, "", line); sub(/[ \t]+$/, "", line) }
        line == "## Follow-ups" && !seen { in_section = 1; seen = 1; next } in_section && /^## / { in_section = 0 }
        in_section && line ~ /^- \[ \] [^ ]/ && tolower(line) !~ /depends[ \t]+on/ && count < 10 {
            gsub(/@/, "(at)", line); print substr(line, 1, 300); count++ }' <<<"$1"
}

# file_follow_ups <n> <items>: open "[fu<n>] Follow-ups from #<n>" with the items as acceptance criteria. Nothing is
# filed for a follow-up issue itself (no chains), when there are no items, or when a trusted [fu<n>] issue exists in
# any state (a rerun).
file_follow_ups() {
    local n="$1" items="$2" title key authors existing file url
    [[ -n "$items" ]] || return 0
    title="$(gh issue view "$n" --json title -q .title)" || die "#$n: could not read its title"
    key="$(sed -nE 's/^\[([^]]+)\] .*/\1/p' <<<"$title")"
    [[ -n "$key" ]] || die "#$n: its title has no [key]"
    if [[ "$key" =~ ^fu[0-9]+$ ]]; then
        log "#$n is a follow-up issue: its own follow-ups are not filed again; see its pull request"
        return 0
    fi
    authors="$(trusted_authors)" || die "could not read the trusted authors"
    existing="$(gh issue list --state all --limit 300 --json number,title,author \
        -q '.[] | "\(.author.login) \(.number) \(.title)"' \
        | awk -v authors=" $authors " -v key="[fu$n] " 'index(authors, " " $1 " ") && index(substr($0, length($1) + length($2) + 3), key) == 1 { print $2 }')" \
        || die "gh issue list failed"
    if [[ -n "$existing" ]]; then
        log "#$n: follow-up issue already filed (#$(head -1 <<<"$existing"))"
        return 0
    fi
    file="$(mktemp "${TMPDIR:-/tmp}/follow-ups.XXXXXX")"
    printf '%s\n' "Spec: problems the automated run of #$n found outside its own change (see its pull request). Depends on: [$key]." \
        "" "Fix each in its own small change, with a test. If one needs a product decision, stop with BLOCKED." \
        "" "**Acceptance criteria**" "$items" >"$file"
    url="$(gh issue create --title "[fu$n] Follow-ups from #$n" --body-file "$file")" || { rm -f "$file"; die "#$n: could not open the follow-up issue"; }
    rm -f "$file"
    record "filed ${url##*/} follow-ups from #$n ($(grep -c . <<<"$items") items)"
    log "#$n: filed follow-up issue ${url##*/} ($(grep -c . <<<"$items") items); it runs once #$n is merged"
}

# Run one issue, file its follow-ups, merge it, and clean up its local branch. The follow-ups are filed before the
# merge wait, which can stop the queue; the follow-up issue depends on this one, so it waits for the merge.
run_one() {
    local n="$1" rc=0 branch items body
    log "=== issue #$n ==="
    record "start #$n"
    RUN_ALL_QUEUE=1 "$RUN_ISSUE" "$n" || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        record "stopped #$n (exit $rc)"
        die "#$n stopped (exit $rc); see run_issue.sh status and .auto/logs/. Fix it, then run the queue again" "$rc"
    fi
    branch="$(issue_branch "$n")"
    [[ -n "$branch" ]] || die "#$n: run finished but there is no branch feat/$n-*"
    prepare_pr "$n" "$branch"
    body="$(gh pr view "$branch" --json body -q .body)" || die "#$n: could not read the pull request body"
    items="$(follow_up_items "$body")"
    file_follow_ups "$n" "$items"
    merge_and_wait "$n" "$branch"
    sync_main
    git branch --quiet -D "$branch" 2>/dev/null || true
    record "merged #$n ($(gh pr view "$branch" --json url -q .url 2>/dev/null || echo "$branch"))"
    log "#$n merged; main is at $(git rev-parse --short HEAD)"
}

# The open issue whose branch HEAD is on (feat/<n>-*), left by a queue that stopped; empty when HEAD is elsewhere.
interrupted_issue() {
    local n
    n="$(git branch --show-current | sed -nE 's#^feat/([0-9]+)-.*#\1#p')"
    [[ -n "$n" && "$(gh issue view "$n" --json state -q .state 2>/dev/null)" == OPEN ]] && echo "$n" || true
}

# Checks before the queue starts: gh login, auto-merge allowed, a clean main unless an issue is resumed (its
# uncommitted build work is expected; run_issue.sh checks the tree itself).
preflight() {
    gh auth status >/dev/null 2>&1 || die "gh is not logged in (gh auth login)"
    [[ "$(gh api 'repos/{owner}/{repo}' -q .allow_auto_merge 2>/dev/null)" == true ]] \
        || die "auto-merge is off for this repository: gh repo edit --enable-auto-merge"
    [[ -n "$RESUME" || -z "$(git status --porcelain --untracked-files=no)" ]] || die "the working tree has uncommitted changes"
}

# Take the queue lock, or stop if another queue is running.
acquire_lock() {
    mkdir -p "$AUTO_DIR"
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        local pid
        pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then die "a queue is already running (pid $pid)"; fi
        log "removing a stale queue lock"
        rm -f "$LOCK_DIR/pid"
        rmdir "$LOCK_DIR" || die "could not remove $LOCK_DIR"
        mkdir "$LOCK_DIR" || die "could not take $LOCK_DIR"
    fi
    echo "$$" >"$LOCK_DIR/pid"
    trap 'rm -f "$LOCK_DIR/pid"; rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT
}

# The queue order, each issue's state and its open dependencies.
cmd_plan() {
    local open key n deps line
    open="$(open_issues)" || die "gh issue list failed"
    while read -r line; do
        [[ -n "$line" ]] || continue
        n="${line%% *}"
        deps="$("$RUN_ISSUE" deps "$n")" || die "could not read the dependencies of #$n"
        if [[ -z "$deps" ]]; then printf '  %s  #%s  ready (follow-up)\n' "$(cut -d' ' -f2 <<<"$line")" "$n"; else printf '  %s  #%s  waits for %s\n' "$(cut -d' ' -f2 <<<"$line")" "$n" "$(tr '\n' ' ' <<<"$deps")"; fi
    done <<<"$(follow_up_issues "$open")"
    for key in $ORDER; do
        n="$(issue_for "$key" "$open")" || exit 1
        if [[ -z "$n" ]]; then
            printf '  [%s]  closed\n' "$key"
            continue
        fi
        deps="$("$RUN_ISSUE" deps "$n")"
        if [[ -z "$deps" ]]; then printf '  [%s]  #%s  ready\n' "$key" "$n"; else printf '  [%s]  #%s  waits for %s\n' "$key" "$n" "$(tr '\n' ' ' <<<"$deps")"; fi
    done
}

# Run issues until none is ready, one stops, or MAX_ISSUES is reached.
cmd_run() {
    if [[ -n "${DRY_RUN:-}" ]]; then
        cmd_plan
        exit 0
    fi
    acquire_lock
    RESUME="$(interrupted_issue)"
    preflight
    rm -f "$STOP_FILE"
    record "queue started (order: $ORDER)${RESUME:+, resuming #$RESUME}"
    local count=0 n
    while true; do
        [[ ! -f "$STOP_FILE" ]] || die "stop requested" 3
        if [[ "$MAX_ISSUES" -gt 0 && "$count" -ge "$MAX_ISSUES" ]]; then
            log "ran $count issue(s), MAX_ISSUES reached"
            notify "ran $count issue(s)"
            exit 0
        fi
        if [[ -n "$RESUME" ]]; then
            n="$RESUME"
            RESUME=""
            log "resuming #$n on $(git branch --show-current)"
        else
            sync_main
            n="$(next_issue)" || exit 1
        fi
        if [[ -z "$n" ]]; then
            log "no open issue is ready (all done, or the rest wait for something); ran $count issue(s)"
            record "queue finished: nothing ready"
            notify "finished: $count issue(s) merged"
            exit 0
        fi
        run_one "$n"
        count=$((count + 1))
    done
}

# Show the record of the queue and what is ready next.
cmd_status() {
    local pid
    pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then echo "queue: running (pid $pid)"; else echo "queue: not running"; fi
    echo "record:"
    tail -20 "$QUEUE_FILE" 2>/dev/null | sed 's/^/  /' || true
    echo "order:"
    cmd_plan
    echo "current issue: (run_issue.sh status)"
    "$RUN_ISSUE" status 2>/dev/null | sed 's/^/  /' || true
}

case "${1:-}" in
    "" | run) cmd_run ;;
    status) cmd_status ;;
    stop) mkdir -p "$AUTO_DIR" && touch "$STOP_FILE" && log "stop requested; the queue stops after the current session or before the next issue" && { "$RUN_ISSUE" stop >/dev/null 2>&1 || true; } ;;
    -h | --help | help) awk 'NR == 1 { next } /^#/ { print; next } { exit }' "$0" ;;
    *) die "unknown command: $1 (run, status, stop)" ;;
esac

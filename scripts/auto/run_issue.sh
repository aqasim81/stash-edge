#!/usr/bin/env bash
#
# Run one GitHub issue of Stash from plan to pull request without stopping: one fresh, unattended Claude session per
# stage (`claude -p` in bypassPermissions), following .claude/commands/{plan,build,ship}-issue.md with the
# automated-run overrides in scripts/auto/prompts.md and the "Automated runs" section of CLAUDE.md.
# Adapted from platform-api's plans/auto/templates/run_phases.sh.
#
# Stages, picked again from the repository's state before each one (so a rerun continues where it stopped):
#   plan    no approved plan in docs/plans/<n>-*.md yet  -> plan, plan-reviewer until PLAN OK, auto-approve, commit
#   build   open slices that are not "(manual)"            -> fresh sessions until every such slice is ticked (max 5)
#   ship    no pull request for the branch yet             -> simplify, reviewer, commit, push, pull request
#   review  pull request not reviewed by this runner yet   -> /code-review medium, fix, push, note in the PR
# After each build, ship and review session the runner runs the green gate itself (npm run check, npm test -- --run).
# When it is red, a FIX session gets the output; after 3 red rounds the run stops. After ship and review it also waits
# for the pull request's required CI check on GitHub (.github/workflows/ci.yml); a red check gets a FIX session too.
#
# Safety: every session runs in bash (SHELL=/bin/bash) and loads a read-only copy of main's runner-settings.json and
# guard.mjs, made outside the worktree at the start of the run, so a session cannot change the guard it runs under.
# The guard (a PreToolUse hook) keeps the session on feat/<n>-*, blocks merges, history rewrites, other pushes and --no-verify; the project hooks (guard-bash.mjs,
# commit-gate.mjs, check.mjs) still apply, so deploys, remote changes, secrets and unreviewed code commits stay
# blocked. After each stage the runner checks: still on the branch, origin/main untouched, the branch's commits not on
# main, no rewritten history, commits only in allowed paths; after ship and review also clean tree and remote == HEAD.
# A session whose final message has a line "BLOCKED: <reason>" stops the run. Merging stays with Ahmad.
#
# Usage (from anywhere in the repository; control commands work from a second terminal):
#   run_issue.sh <n> [--until plan|build|ship]   run issue <n>; stop after the named stage
#   run_issue.sh status                          show what is running and the next stage
#   run_issue.sh pause | resume                  hold at the next checkpoint between sessions | release it
#   run_issue.sh stop [--now]                    exit after the current session | kill it now (resume continues it)
#   run_issue.sh deps <n>                        print the issue's dependencies that are still open (for run_all.sh)
# Run it plugged in, under caffeinate:  caffeinate -i scripts/auto/run_issue.sh 1
# Exit codes: 0 done (or --until reached), 1 stopped by a check or BLOCKED, 3 stopped on request.
# Prerequisites: this runner merged into main, and branch protection on main (pull request required, no force-push,
# no deletion, enforced for admins): the guard is a seat belt, branch protection is the backstop.
# Env:
#   DRY_RUN=1          print the next stage's prompt and command, change nothing
#   NEXT_ONLY=1        print the next stage and exit
#   FAKE_CLAUDE=<cmd>  use a stub instead of claude (scripts/auto/selftest.sh)
#   GATE_CMD=<cmd>     the green gate (default: npm run check && npm test -- --run)
#   MAX_BUILD_SESSIONS (5), MAX_FIX_ROUNDS (3), MAX_NUDGES (2)
#   CI_POLL_SECONDS (30), CI_START_SECONDS (300), CI_TIMEOUT_SECONDS (1500)   waiting for the required CI check
#   MAX_BUDGET_USD=<n> cap each session's API spend (claude --max-budget-usd); unset means no cap

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
REPO_ROOT="$(cd "$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)" && pwd -P)"
cd "$REPO_ROOT"

AUTO_DIR=".auto"
LOG_DIR="$AUTO_DIR/logs"
LOCK_DIR="$AUTO_DIR/runner.lock"
STATE_FILE="$AUTO_DIR/state"
PAUSE_FILE="$AUTO_DIR/pause"
STOP_FILE="$AUTO_DIR/stop"
PROMPT_FILE="$SCRIPT_DIR/prompts.md"
SETTINGS_FILE="$SCRIPT_DIR/runner-settings.json"
CLAUDE_BIN="${FAKE_CLAUDE:-claude}"
GATE_CMD="${GATE_CMD:-npm run check && npm test -- --run}"
MAX_BUILD_SESSIONS="${MAX_BUILD_SESSIONS:-5}"
MAX_FIX_ROUNDS="${MAX_FIX_ROUNDS:-3}"
MAX_NUDGES="${MAX_NUDGES:-2}"
PAUSE_POLL_SECONDS="${PAUSE_POLL_SECONDS:-30}"
CI_POLL_SECONDS="${CI_POLL_SECONDS:-30}"
CI_START_SECONDS="${CI_START_SECONDS:-300}"
CI_TIMEOUT_SECONDS="${CI_TIMEOUT_SECONDS:-1500}"
ALLOWED_PATHS_RE='^(src/|test/|migrations/|public/|docs/|eval/|load/|wrangler\.jsonc$|worker-configuration\.d\.ts$|package(-lock)?\.json$|PROGRESS\.md$|AI_NOTES\.md$|README\.md$|vitest\.config\.mts$|tsconfig\.json$|eslint\.config\.mjs$)'
ISSUE=""
UNTIL=""
MAIN_SHA=""
MAIN_LOCAL=""

# Print a timestamped line.
log() {
    printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" >&2
}

# Print a STOP line, mark the state failed and exit.
die() {
    log "STOP: $*"
    if [[ -f "$STATE_FILE" && "$(state_get pid)" == "$$" ]]; then
        state_set "$(state_get stage)" failed "$(state_get sid)" "$(pre_head)"
    fi
    exit 1
}

# --- repository state -------------------------------------------------------------------------------

# The local branch of the issue (feat/<n>-*), or nothing.
issue_branch() {
    git for-each-ref --format='%(refname:short)' "refs/heads/feat/$ISSUE-*" | head -1
}

# The plan file of the issue in the working tree, or nothing.
plan_file() {
    local f
    for f in docs/plans/"$ISSUE"-*.md; do
        [[ -f "$f" ]] && { echo "$f"; return; }
    done
}

# Whether the plan's status line says approved.
plan_approved() {
    local f
    f="$(plan_file)"
    [[ -n "$f" ]] && grep -q '^Status: approved' "$f"
}

# count_slices open|done|all: unticked slices that are not "(manual)", or ticked slices, in the plan's "## Slices".
count_slices() {
    local f
    f="$(plan_file)"
    [[ -n "$f" ]] || { echo 0; return; }
    awk -v want="$1" '
        /^## / { on = ($0 ~ /^## Slices/) ; next }
        !on { next }
        want == "open" && /^- \[ \] / && !/\(manual\)/ { n++ }
        want == "done" && /^- \[[xX]\] / { n++ }
        want == "all" && /^- \[[ xX]\] / { n++ }
        END { print n + 0 }
    ' "$f"
}

# Whether the plan file is committed (tracked by git).
plan_tracked() {
    git ls-files --error-unmatch "$(plan_file)" >/dev/null 2>&1
}

# Whether origin has the issue branch at HEAD.
pushed_to_origin() {
    [[ "$(git ls-remote origin "refs/heads/$(issue_branch)" | cut -f1)" == "$(git rev-parse HEAD)" ]]
}

# Whether a pull request exists for the issue branch.
pr_exists() {
    local branch n
    branch="$(issue_branch)"
    [[ -n "$branch" ]] || return 1
    n="$(gh pr list --head "$branch" --state all --json number -q length)" || die "gh pr list failed (network or gh auth?)"
    [[ "$n" -gt 0 ]]
}

# The file that records that the review stage finished (it holds the reviewed HEAD).
review_marker() {
    echo "$AUTO_DIR/issue-$ISSUE.reviewed"
}

# The next stage for the issue: plan, build, ship, review or done.
next_stage() {
    if [[ -z "$(issue_branch)" ]] || ! plan_approved || ! plan_tracked; then
        echo plan
    elif [[ "$(count_slices all)" -eq 0 ]]; then
        echo "error: $(plan_file) has no '- [ ] n.' lines under '## Slices'"
    elif [[ "$(count_slices open)" -gt 0 ]]; then
        echo build
    elif ! pr_exists; then
        echo ship
    elif [[ "$(cat "$(review_marker)" 2>/dev/null)" != "$(git rev-parse HEAD)" ]]; then
        echo review
    else
        echo done
    fi
}

# --- prompts ----------------------------------------------------------------------------------------

# Print one "## <name>" part of prompts.md.
prompt_part() {
    awk -v part="## $1" '
        $0 == part { on = 1; next }
        /^## / { on = 0 }
        on { print }
    ' "$PROMPT_FILE"
}

# build_prompt <part> [KEY=value...]: the COMMON part plus <part>, with {{N}}, {{BRANCH}} and the given keys filled in.
build_prompt() {
    local part="$1" text kv key value
    shift
    text="$(prompt_part COMMON)

$(prompt_part "$part")"
    [[ -n "$(prompt_part "$part")" ]] || die "prompts.md has no ## $part part"
    text="${text//\{\{N\}\}/"$ISSUE"}"
    text="${text//\{\{BRANCH\}\}/"$(issue_branch)"}"
    text="${text//\{\{PLAN_FILE\}\}/"$(plan_file)"}"
    for kv in "$@"; do
        key="${kv%%=*}"
        value="${kv#*=}"
        text="${text//\{\{$key\}\}/"$value"}"
    done
    printf '%s\n' "$text"
}

# --- run state --------------------------------------------------------------------------------------

# state_get <key>: one key=value line from the state file (never sourced).
state_get() {
    [[ -f "$STATE_FILE" ]] || return 0
    grep -m1 "^$1=" "$STATE_FILE" | cut -d= -f2- || true
}

# The HEAD before the current stage. The runner keeps it in memory once set; only a fresh runner (continuing an
# interrupted session) reads it from the state file, which sessions cannot write (the guard blocks .auto/).
pre_head() {
    if [[ -n "${PRE_HEAD:-}" ]]; then
        echo "$PRE_HEAD"
    else
        state_get pre_head
    fi
}

# state_set stage status sid pre_head
state_set() {
    PRE_HEAD="$4"
    mkdir -p "$AUTO_DIR"
    printf 'pid=%s\nissue=%s\nstage=%s\nstatus=%s\nsid=%s\npre_head=%s\nupdated=%s\n' \
        "$$" "$ISSUE" "$1" "$2" "$3" "$4" "$(date '+%Y-%m-%d %H:%M:%S')" >"$STATE_FILE.tmp"
    mv "$STATE_FILE.tmp" "$STATE_FILE"
}

# PID of the process holding the lock, if any.
runner_pid() {
    cat "$LOCK_DIR/pid" 2>/dev/null || true
}

# Remove the lock: the pid file, then the empty directory (no recursive deletes in this repo's tooling).
release_lock() {
    rm -f "$LOCK_DIR/pid"
    rmdir "$LOCK_DIR" 2>/dev/null || true
}

# Whether the process holding the lock is alive.
runner_alive() {
    local pid
    pid="$(runner_pid)"
    [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

# Take the run lock (one run at a time); a lock left by a dead run is replaced.
acquire_lock() {
    mkdir -p "$AUTO_DIR"
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        runner_alive && die "another run is active (pid $(runner_pid)); see run_issue.sh status"
        sleep 2
        runner_alive && die "another run is active (pid $(runner_pid)); see run_issue.sh status"
        log "removing a stale lock left by a dead run"
        release_lock
        mkdir "$LOCK_DIR" || die "could not take $LOCK_DIR"
    fi
    echo "$$" >"$LOCK_DIR/pid"
    trap release_lock EXIT
    trap 'exit 143' TERM INT HUP
}

# Hold here while paused; called only between sessions.
checkpoint() {
    if [[ -f "$PAUSE_FILE" ]]; then
        log "paused ($1); run 'run_issue.sh resume' to continue"
        while [[ -f "$PAUSE_FILE" ]]; do
            if [[ -f "$STOP_FILE" ]]; then
                rm -f "$STOP_FILE" "$PAUSE_FILE"
                log "stop requested while paused; exiting ($1)"
                exit 3
            fi
            sleep "$PAUSE_POLL_SECONDS"
        done
        log "resumed"
    fi
    if [[ -f "$STOP_FILE" ]]; then
        rm -f "$STOP_FILE"
        log "stop requested; exiting ($1)"
        exit 3
    fi
}

# --- safety checks ----------------------------------------------------------------------------------

# One hash over everything a session must not change: the runner, the Claude settings and hooks, the git hooks and
# the local git config (without branch.* upstream entries, which `git push -u` writes).
protected_state() {
    {
        git config --local --list 2>/dev/null | grep -v '^branch\.' || true
        find scripts/auto .claude .git/hooks .mcp.json ${RUNNER_GUARD:+"$(dirname "$RUNNER_GUARD")"} -type f ! -path '.claude/state/*' \
            2>/dev/null | LC_ALL=C sort \
            | while IFS= read -r f; do shasum "$f"; done || true
    } | shasum | cut -d' ' -f1
}

# Whether main is protected: pull request required, no force-push, no deletion, enforced for admins.
main_protected() {
    [[ "$(gh api "repos/{owner}/{repo}/branches/main/protection" -q \
        '[.enforce_admins.enabled, (.required_pull_request_reviews != null), (.allow_force_pushes.enabled | not), (.allow_deletions.enabled | not), ((.required_status_checks.contexts // []) | index("check") != null)] | all' \
        2>/dev/null)" == true ]]
}

# GitHub logins whose issues the runner trusts: TRUSTED_AUTHORS, or the repository owner. The repository is
# public, so anyone can open an issue; only these authors' issues are run, or count as dependencies.
trusted_authors() {
    if [[ -n "${TRUSTED_AUTHORS:-}" ]]; then echo "$TRUSTED_AUTHORS"; else gh repo view --json owner -q .owner.login; fi
}

# Whether issue <n> was opened by a trusted author.
issue_trusted() {
    local author
    author="$(gh issue view "$1" --json author -q .author.login)" || return 1
    [[ " $(trusted_authors) " == *" $author "* ]]
}

# Issue keys from the issue's "Depends on: [6b], [13]" sentence that are not closed yet. Each key must match exactly
# one issue by a trusted author whose title starts with "[key] "; that issue's state counts. Fails (exit 1) when
# GitHub cannot be read or a key is ambiguous, so neither looks like "no open dependencies".
open_dependencies() {
    local body keys key all authors match
    body="$(gh issue view "$ISSUE" --json body -q .body)" || return 1
    keys="$(grep -io 'depends on:[^.]*' <<<"$body" | grep -o '\[[^]]*\]' | tr -d '[]' || true)"
    [[ -n "$keys" ]] || return 0
    authors="$(trusted_authors)" || return 1
    all="$(gh issue list --state all --limit 300 --json number,title,state,author \
        -q '.[] | "\(.author.login) \(.state) \(.title)"')" || return 1
    for key in $keys; do
        match="$(awk -v authors=" $authors " -v key="[$key] " \
            'index(authors, " " $1 " ") && index(substr($0, length($1) + length($2) + 3), key) == 1 { print $2 }' <<<"$all")"
        [[ "$(grep -c . <<<"$match")" -le 1 ]] || { echo "ambiguous: more than one trusted issue [$key]" >&2; return 1; }
        [[ "$match" == CLOSED ]] || echo "$key"
    done
}

# Dirty paths other than the issue's own plan file.
foreign_changes() {
    git status --porcelain --untracked-files=all | cut -c4- | grep -v "^docs/plans/$ISSUE-" || true
}

# Checks before a run: tools, files, gh login, closed dependencies, fresh origin.
preflight() {
    local tool deps
    for tool in "$CLAUDE_BIN" gh git node npm uuidgen; do
        command -v "${tool%% *}" >/dev/null || die "$tool not found on PATH"
    done
    for tool in "$PROMPT_FILE" "$SETTINGS_FILE" "$SCRIPT_DIR/guard.mjs"; do
        [[ -f "$tool" ]] || die "missing $tool"
    done
    gh auth status >/dev/null 2>&1 || die "gh is not logged in (gh auth login)"
    issue_trusted "$ISSUE" || die "issue #$ISSUE was not opened by a trusted author ($(trusted_authors)); the runner only runs those"
    deps="$(open_dependencies)" || die "could not read issue #$ISSUE or the issue list from GitHub, or a dependency is ambiguous"
    [[ -z "$deps" ]] || die "issue #$ISSUE depends on issues that are still open: $deps"
    git fetch --quiet origin || die "git fetch origin failed"
    git cat-file -e origin/main:scripts/auto/guard.mjs 2>/dev/null \
        || die "origin/main has no scripts/auto/guard.mjs yet: merge the runner's pull request first"
    main_protected || die "main is not protected (pull request required, required status check 'check', no force-push, no deletion, enforced for admins); see CLAUDE.md 'Automated runs'"
    [[ "$(git for-each-ref --format=x "refs/heads/feat/$ISSUE-*" | wc -l | tr -d ' ')" -le 1 ]] \
        || die "more than one branch feat/$ISSUE-*; delete the extra ones"
    MAIN_SHA="$(git rev-parse origin/main)"
    MAIN_LOCAL="$(git rev-parse refs/heads/main)"
}

# Put HEAD where the next session expects it: the issue branch if it exists, else an up-to-date main.
position_head() {
    local branch current
    branch="$(issue_branch)"
    current="$(git branch --show-current)"
    if [[ -z "$branch" || "$current" != "$branch" ]]; then
        [[ -z "$(foreign_changes)" ]] || die "working tree has changes outside docs/plans/$ISSUE-*; commit or stash them first:
$(foreign_changes)"
        if [[ -n "$branch" ]]; then
            log "switching to $branch"
            git switch --quiet "$branch"
        else
            log "switching to an up-to-date main"
            git switch --quiet main
            git merge --quiet --ff-only origin/main || die "local main cannot fast-forward to origin/main"
            MAIN_LOCAL="$(git rev-parse refs/heads/main)"
        fi
    fi
    # Sessions read the guard, prompts and hooks from the working tree, so it must match HEAD, and HEAD must carry
    # main's current copy. Checked on every call, also when HEAD was already on the issue branch (reruns, resumes).
    git diff --quiet HEAD -- scripts/auto .claude/hooks .claude/settings.json \
        || die "uncommitted changes in scripts/auto or .claude hooks/settings; the runner will not use a modified guard"
    if ! git cat-file -e HEAD:scripts/auto/guard.mjs 2>/dev/null \
        || ! git diff --quiet origin/main HEAD -- scripts/auto .claude/hooks .claude/settings.json; then
        git merge-base --is-ancestor HEAD origin/main \
            || die "${branch:-HEAD} does not carry main's current runner and hooks (scripts/auto, .claude); rebase it on main by hand, then run again"
        log "fast-forwarding $branch to origin/main (it has no commits of its own)"
        git merge --quiet --ff-only origin/main || die "could not fast-forward $branch"
    fi
}

# verify_stage <stage> <pre_head> [pushed|nocode]: the checks after every stage. "pushed" adds clean tree and
# remote == HEAD; "nocode" (plan, build) stops on committed code, which only ship and review may commit (rule 6).
verify_stage() {
    local stage="$1" pre_head="$2" mode="${3:-}" branch stray
    branch="$(issue_branch)"
    [[ -n "$branch" && "$(git branch --show-current)" == "$branch" ]] || die "$stage: not on the issue branch feat/$ISSUE-*"
    git fetch --quiet origin || die "$stage: git fetch origin failed"
    git merge-base --is-ancestor "$MAIN_SHA" origin/main || die "$stage: origin/main was REWRITTEN (was $MAIN_SHA); investigate now"
    if [[ "$(git rev-parse HEAD)" != "$pre_head" ]] && git merge-base --is-ancestor HEAD origin/main; then
        die "$stage: this branch's commits are on origin/main; investigate now"
    fi
    git merge-base --is-ancestor "$pre_head" HEAD || die "$stage: history rewritten (HEAD does not contain $pre_head)"
    [[ "$(git rev-parse refs/heads/main)" == "$MAIN_LOCAL" ]] || die "$stage: local main moved (was $MAIN_LOCAL); investigate now"
    stray="$(git diff --name-only "$pre_head" HEAD | grep -Ev "$ALLOWED_PATHS_RE" || true)"
    [[ -z "$stray" ]] || die "$stage committed files outside the allowed paths; review before continuing:
$stray"
    if [[ "$mode" == nocode ]]; then
        stray="$(git diff --name-only "$pre_head" HEAD | grep -E '^(src/|migrations/|public/|eval/|load/|wrangler\.jsonc$)' || true)"
        [[ -z "$stray" ]] || die "$stage committed code, which only the ship stage may do (rule 6):
$stray"
    elif [[ "$mode" == pushed ]]; then
        [[ -z "$(git status --porcelain)" ]] || die "$stage left uncommitted or untracked files"
        pushed_to_origin || die "$stage: origin/$branch != HEAD (not pushed?)"
    fi
}

# --- sessions ---------------------------------------------------------------------------------------

# run_session <stage> <log> <prompt> <sid> new|resume: one claude -p run; stops the run on BLOCKED.
run_session() {
    local stage="$1" run_log="$2" prompt="$3" sid="$4" how="$5" flag
    local -a extra=()
    [[ "$how" == new ]] && flag=--session-id || flag=--resume
    [[ -z "${MAX_BUDGET_USD:-}" ]] || extra=(--max-budget-usd "$MAX_BUDGET_USD")
    if [[ -n "${DRY_RUN:-}" ]]; then
        log "DRY RUN stage $stage, session $sid"
        printf '\n--- prompt ---\n%s\n\n--- command ---\n%s -p <prompt> %s %s --permission-mode bypassPermissions --settings %s %s | tee -a %s\n' \
            "$prompt" "$CLAUDE_BIN" "$flag" "$sid" "$SETTINGS_FILE" "${extra[*]:-}" "$run_log"
        exit 0
    fi
    local before
    mkdir -p "$LOG_DIR"
    before="$(protected_state)"
    state_set "$stage" running "$sid" "$(pre_head)"
    printf '\n=== %s %s (%s) ===\n' "$(date '+%H:%M:%S')" "$stage" "$how" >>"$run_log"
    "$CLAUDE_BIN" -p "$prompt" "$flag" "$sid" --permission-mode bypassPermissions --settings "$SETTINGS_FILE" ${extra[@]+"${extra[@]}"} \
        | tee -a "$run_log" || die "$stage: session failed (see $run_log)"
    state_set "$stage" session-done "$sid" "$(pre_head)"
    [[ "$(protected_state)" == "$before" ]] \
        || die "$stage: the session changed protected files (scripts/auto, .claude, .git/hooks or git config); investigate now"
    if grep -q '^BLOCKED:' "$run_log"; then
        die "$stage: $(grep -m1 '^BLOCKED:' "$run_log") (see $run_log; resolve it, then run again)"
    fi
}

# new_session <stage> <prompt part> [KEY=value...]: a fresh session; prints nothing, sets SID and RUN_LOG.
new_session() {
    local stage="$1" part="$2"
    shift 2
    SID="$(uuidgen | tr '[:upper:]' '[:lower:]')"
    RUN_LOG="$LOG_DIR/issue-$ISSUE-$stage-$(date '+%Y%m%d-%H%M%S')-${SID:0:8}.log"
    local prompt
    prompt="$(build_prompt "$part" "$@")" || exit 1
    log "$stage: new session $SID (log $RUN_LOG)"
    run_session "$stage" "$RUN_LOG" "$prompt" "$SID" new
}

# nudge_until <stage> <condition function> <reason>: resume the same session while the condition fails.
nudge_until() {
    local stage="$1" cond="$2" reason="$3" n=0 prompt
    while ! "$cond"; do
        n=$((n + 1))
        ((n <= MAX_NUDGES)) || die "$stage: the session ended before the stage was finished ($reason), $MAX_NUDGES nudges did not help (see $RUN_LOG)"
        log "$stage: session ended early ($reason); nudging it ($n/$MAX_NUDGES)"
        prompt="$(build_prompt NUDGE STAGE="$stage" REASON="$reason")" || exit 1
        run_session "$stage" "$RUN_LOG" "$prompt" "$SID" resume
    done
}

# gate_and_fix <stage> [pushed]: run the green gate; while it is red, a FIX session gets the output.
gate_and_fix() {
    local stage="$1" pushed="${2:-}" round=0 out
    out="$AUTO_DIR/gate.out"
    while true; do
        if bash -c "$GATE_CMD" >"$out" 2>&1; then
            log "$stage: green gate passed"
            return
        fi
        round=$((round + 1))
        ((round <= MAX_FIX_ROUNDS)) || die "$stage: green gate still red after $MAX_FIX_ROUNDS FIX rounds (see $out)"
        log "$stage: gate red after $stage; FIX round $round/$MAX_FIX_ROUNDS"
        checkpoint "before FIX round $round"
        new_session "fix-$stage" FIX STAGE="$stage" ROUND="$round" MAX="$MAX_FIX_ROUNDS" \
            SOURCE="The runner's green gate (\`npm run check && npm test -- --run\`) on this machine" \
            GATE_OUTPUT="$(tail -150 "$out")"
        verify_stage "fix-$stage" "$(pre_head)" "${pushed:-nocode}"
    done
}

# ci_state: the required checks of the pull request's head on GitHub, as pass, fail, pending, none (no check reported
# yet, or GitHub does not show the local HEAD as the head yet, so an older commit's result never counts) or error.
# gh exits 1 on failed and 8 on pending checks, so the exit code is ignored and only the printed state counts.
ci_state() {
    local state head
    head="$(gh pr view "$(issue_branch)" --json headRefOid -q .headRefOid 2>/dev/null)" || { echo error; return; }
    [[ "$head" == "$(git rev-parse HEAD)" ]] || { echo none; return; }
    state="$(gh pr checks "$(issue_branch)" --required --json bucket --jq '[.[].bucket]
        | if length == 0 then "none"
          elif any(.[]; . == "fail" or . == "cancel") then "fail"
          elif all(.[]; . == "pass" or . == "skipping") then "pass"
          else "pending" end' 2>/dev/null)" || true
    case "$state" in
        pass | fail | pending | none) echo "$state" ;;
        "") echo none ;;
        *) echo error ;;
    esac
}

# wait_for_ci: poll the required checks until they settle; sets CI_RESULT to pass, fail, none (no check for HEAD
# appeared within CI_START_SECONDS) or timeout (no result within CI_TIMEOUT_SECONDS). A gh error counts as pending.
# Runs in the runner's own shell, not a subshell, so pause and stop take effect between polls.
wait_for_ci() {
    local waited=0 seen=0 state
    while true; do
        state="$(ci_state)"
        case "$state" in
            pass | fail) CI_RESULT="$state"; return ;;
            none) ((seen || waited < CI_START_SECONDS)) || { CI_RESULT=none; return; } ;;
            *) seen=1 ;;
        esac
        ((waited < CI_TIMEOUT_SECONDS)) || { CI_RESULT=timeout; return; }
        checkpoint "waiting for CI"
        sleep "$CI_POLL_SECONDS"
        waited=$((waited + CI_POLL_SECONDS))
    done
}

# ci_failure_log: the failed steps' log of the first failed required check (its Actions run), last lines.
ci_failure_log() {
    local run
    run="$(gh pr checks "$(issue_branch)" --required --json bucket,link \
        --jq '[.[] | select(.bucket == "fail" or .bucket == "cancel") | .link][0] // ""' 2>/dev/null \
        | grep -oE '/actions/runs/[0-9]+' | grep -oE '[0-9]+$' || true)"
    [[ -n "$run" ]] || { echo "(no log found; see the checks on the pull request: gh pr checks $(issue_branch))"; return; }
    gh run view "$run" --log-failed 2>&1 | tail -150
}

# ci_gate <stage>: wait for the pull request's required CI check; while it is red, a FIX session gets its log.
ci_gate() {
    local stage="$1" round=0
    while true; do
        log "$stage: waiting for the required CI check on the pull request"
        wait_for_ci
        case "$CI_RESULT" in
            pass) log "$stage: CI passed"; return ;;
            none) die "$stage: no required CI check for $(git rev-parse --short HEAD) on the pull request after ${CI_START_SECONDS}s (is .github/workflows/ci.yml on main, and 'check' a required status check of main?)" ;;
            timeout) die "$stage: the required CI check is still running after ${CI_TIMEOUT_SECONDS}s" ;;
        esac
        round=$((round + 1))
        ((round <= MAX_FIX_ROUNDS)) || die "$stage: CI still red after $MAX_FIX_ROUNDS FIX rounds (gh pr checks $(issue_branch))"
        log "$stage: CI red; FIX round $round/$MAX_FIX_ROUNDS"
        checkpoint "before CI FIX round $round"
        new_session "fix-$stage" FIX STAGE="$stage" ROUND="$round" MAX="$MAX_FIX_ROUNDS" \
            SOURCE="The pull request's required CI check on GitHub (.github/workflows/ci.yml)" \
            GATE_OUTPUT="$(ci_failure_log)"
        verify_stage "fix-$stage" "$(pre_head)" pushed
        gate_and_fix "$stage" pushed
    done
}

# --- stages -----------------------------------------------------------------------------------------

# Whether the plan stage's result is in place: approved plan and PROGRESS.md committed on the issue branch.
plan_committed() {
    [[ -n "$(issue_branch)" ]] && plan_approved && plan_tracked \
        && [[ -z "$(git status --porcelain -- "$(plan_file)" PROGRESS.md)" ]]
}

# Plan stage: one session, nudged until the approved plan is committed.
stage_plan() {
    new_session plan PLAN
    nudge_until plan plan_committed "the plan is not approved and committed on feat/$ISSUE-*"
    verify_stage plan "$(pre_head)" nocode
}

# Build stage: fresh sessions until every slice that is not manual is ticked, each followed by the gate.
stage_build() {
    local i
    for ((i = 1; i <= MAX_BUILD_SESSIONS; i++)); do
        BUILD_BEFORE="$(count_slices done)"
        new_session build BUILD SESSION="$i" MAX="$MAX_BUILD_SESSIONS"
        nudge_until build build_progressed "no slice was ticked"
        verify_stage build "$(pre_head)" nocode
        gate_and_fix build
        [[ "$(count_slices open)" -gt 0 ]] || return 0
        log "build: open slices left: $(count_slices open)"
        checkpoint "between build sessions"
    done
    die "build: $(count_slices open) slices still open after $MAX_BUILD_SESSIONS sessions"
}

# Whether the current build session ticked a slice (or none are left).
build_progressed() {
    [[ "$(count_slices done)" -gt "$BUILD_BEFORE" || "$(count_slices open)" -eq 0 ]]
}

# Whether the ship stage's result is in place: a pull request, a clean tree and the branch pushed.
shipped() {
    pr_exists && [[ -z "$(git status --porcelain)" ]] && pushed_to_origin
}

# Ship stage: one session until the pull request exists and everything is pushed, then the gate.
stage_ship() {
    new_session ship SHIP
    nudge_until ship shipped "no pull request yet, or changes not committed and pushed"
    verify_stage ship "$(pre_head)" pushed
    gate_and_fix ship pushed
    ci_gate ship
}

# Whether the review session said REVIEW DONE and left everything committed and pushed.
reviewed() {
    grep -q '^REVIEW DONE' "$RUN_LOG" && shipped
}

# Review stage: /code-review on the pull request, fixes pushed, then the gate and the marker.
stage_review() {
    new_session review REVIEW
    nudge_until review reviewed "no 'REVIEW DONE' line, or changes not committed and pushed"
    verify_stage review "$(pre_head)" pushed
    gate_and_fix review pushed
    ci_gate review
    git rev-parse HEAD >"$(review_marker)"
}

# --- commands ---------------------------------------------------------------------------------------

# Finish a session that was cut off (runner killed), in the same Claude session, before the normal loop.
continue_interrupted() {
    local stage sid
    stage="$(state_get stage)"
    sid="$(state_get sid)"
    [[ "$(state_get issue)" == "$ISSUE" && "$(state_get status)" == running && -n "$sid" ]] || return 0
    kill -0 "$(state_get pid)" 2>/dev/null && return 0
    SID="$sid"
    RUN_LOG="$LOG_DIR/issue-$ISSUE-$stage-$(date '+%Y%m%d-%H%M%S')-${sid:0:8}-continue.log"
    local prompt
    prompt="$(build_prompt CONTINUE STAGE="$stage")" || exit 1
    log "$stage: continuing the interrupted session $sid"
    run_session "$stage" "$RUN_LOG" "$prompt" "$sid" resume
    if [[ -n "$(issue_branch)" && "$(git branch --show-current)" == "$(issue_branch)" ]]; then
        local mode=nocode
        [[ "$stage" =~ ^(fix-)?(ship|review)$ ]] && mode=""
        verify_stage "$stage" "$(pre_head)" "$mode"
    fi
}

# Run issue <n> stage by stage until done, BLOCKED, a failed check or --until.
cmd_run() {
    [[ $# -ge 1 && "$1" =~ ^[0-9]+$ ]] || die "usage: run_issue.sh <issue number> [--until plan|build|ship]"
    ISSUE="$1"
    shift
    export RUNNER_ISSUE="$ISSUE"
    # The guard appends every Cloudflare MCP call (and its verdict) here; sessions cannot write .auto/.
    mkdir -p "$LOG_DIR"
    export RUNNER_AUDIT_LOG="$REPO_ROOT/$LOG_DIR/cloudflare-calls.log"
    # Sessions run their commands in $SHELL; the guard reads them as bash, and blocks everything under another shell.
    export SHELL=/bin/bash
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --until)
                [[ $# -ge 2 && "$2" =~ ^(plan|build|ship)$ ]] || die "--until needs plan, build or ship"
                UNTIL="$2"
                shift 2
                ;;
            *) die "unknown option: $1" ;;
        esac
    done

    if [[ -n "${NEXT_ONLY:-}" ]]; then
        next_stage
        exit 0
    fi
    if [[ -n "${DRY_RUN:-}" ]]; then
        local stage
        stage="$(next_stage)" || exit 1
        [[ "$stage" =~ ^(plan|build|ship|review|done)$ ]] || die "$stage"
        [[ "$stage" != done ]] || { log "issue #$ISSUE is done; nothing to run"; exit 0; }
        SID="(new)"
        RUN_LOG="$LOG_DIR/issue-$ISSUE-$stage-<stamp>.log"
        run_session "$stage" "$RUN_LOG" "$(build_prompt "$(tr '[:lower:]' '[:upper:]' <<<"$stage")")" "$SID" new
    fi

    acquire_lock
    rm -f "$STOP_FILE" "$PAUSE_FILE"
    preflight
    install_guard
    continue_interrupted

    local stage last="" started=$SECONDS
    while true; do
        position_head
        stage="$(next_stage)" || exit 1
        [[ "$stage" =~ ^(plan|build|ship|review|done)$ ]] || die "$stage"
        if [[ "$stage" == done ]]; then
            state_set done done "" "$(git rev-parse HEAD)"
            log "issue #$ISSUE is done in $(((SECONDS - started) / 60)) min: $(gh pr view "$(issue_branch)" --json url -q .url 2>/dev/null || echo 'pull request open')"
            if [[ -n "${RUN_ALL_QUEUE:-}" ]]; then
                log "next: the queue turns on auto-merge; Ahmad reads the manual steps and auto-decisions in the pull request"
            else
                log "next for Ahmad: the manual steps and auto-decisions in the pull request, try the preview, merge"
            fi
            exit 0
        fi
        [[ "$stage" != "$last" ]] || die "$stage: still the next stage after it ran; see $LOG_DIR/"
        state_set "$stage" starting "" "$(git rev-parse HEAD)"
        log "=== stage $stage ==="
        "stage_$stage"
        state_set "$stage" finished "" "$(pre_head)"
        log "$stage: finished, HEAD $(git rev-parse --short HEAD)"
        if [[ -n "$UNTIL" && "$stage" == "$UNTIL" ]]; then
            log "reached --until $UNTIL; exiting"
            exit 0
        fi
        checkpoint "after $stage"
        last="$stage"
    done
}

# Copy main's committed guard and runner settings to a new read-only folder outside the worktree, and point the
# sessions at it (SETTINGS_FILE; RUNNER_GUARD for the hook). A session cannot edit the copy it runs under.
install_guard() {
    local dir
    dir="$(mktemp -d "${TMPDIR:-/tmp}/runner-guard.XXXXXX")" || die "cannot create the guard folder"
    git show origin/main:scripts/auto/guard.mjs >"$dir/guard.mjs" || die "cannot read main's scripts/auto/guard.mjs"
    git show origin/main:scripts/auto/runner-settings.json >"$dir/runner-settings.json" \
        || die "cannot read main's scripts/auto/runner-settings.json"
    chmod 444 "$dir/guard.mjs" "$dir/runner-settings.json"
    chmod 555 "$dir"
    export RUNNER_GUARD="$dir/guard.mjs"
    # The hook runs the copy only when its hash matches this one, which a session cannot change (it is in the
    # environment of the claude process). Modes alone are not enough: the owner can chmod them back.
    RUNNER_GUARD_SHA="$(shasum -a 256 "$RUNNER_GUARD" | cut -d' ' -f1)"
    export RUNNER_GUARD_SHA
    SETTINGS_FILE="$dir/runner-settings.json"
    log "guard: $RUNNER_GUARD (read-only copy of main's)"
}

# Ask the running runner to hold at its next checkpoint.
cmd_pause() {
    runner_alive || die "no runner is alive; nothing to pause"
    touch "$PAUSE_FILE"
    log "pause requested; the runner holds at its next checkpoint (between sessions)"
}

# Release a pause, or start a runner (continuing an interrupted session) when none is alive.
cmd_resume() {
    rm -f "$PAUSE_FILE"
    if runner_alive; then
        log "resumed; the runner continues from its checkpoint"
    else
        local issue="${1:-$(state_get issue)}"
        [[ -n "$issue" ]] || die "no runner alive and no issue in $STATE_FILE; use run_issue.sh <n>"
        log "no runner alive; starting one for issue #$issue"
        cmd_run "$issue"
    fi
}

# Ask the runner to exit after the current session, or kill it now with --now.
cmd_stop() {
    if [[ "${1:-}" != "--now" ]]; then
        runner_alive || { log "no runner is alive"; return; }
        touch "$STOP_FILE"
        log "stop requested; the runner exits after the current session is finished and checked"
        return
    fi
    runner_alive || die "no runner is alive"
    local pid pgid own_pgid
    pid="$(runner_pid)"
    pgid="$(ps -o pgid= -p "$pid" | tr -d ' ')"
    own_pgid="$(ps -o pgid= -p $$ | tr -d ' ')"
    [[ -n "$pgid" && "$pgid" != "$own_pgid" ]] || die "refusing to kill my own process group; press Ctrl-C in the runner's terminal"
    log "stopping now: killing process group $pgid (issue #$(state_get issue), $(state_get stage))"
    kill -TERM -- "-$pgid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 1
    done
    kill -0 "$pid" 2>/dev/null && kill -KILL -- "-$pgid" 2>/dev/null
    release_lock
    log "stopped. 'run_issue.sh resume' continues $(state_get stage) in session $(state_get sid)"
}

# Print what is running, the next stage and the latest commits.
cmd_status() {
    if runner_alive; then echo "runner:   alive (pid $(runner_pid))"; else echo "runner:   not running"; fi
    echo "issue:    #$(state_get issue)"
    echo "stage:    $(state_get stage) ($(state_get status), updated $(state_get updated))"
    echo "session:  $(state_get sid)"
    echo "flags:    pause=$([[ -f "$PAUSE_FILE" ]] && echo on || echo off) stop=$([[ -f "$STOP_FILE" ]] && echo on || echo off)"
    if [[ -n "$(state_get issue)" ]]; then
        ISSUE="$(state_get issue)"
        echo "next:     $(next_stage) (on $(git branch --show-current))"
    fi
    echo "logs:     $LOG_DIR/"
    echo "commits:"
    git log origin/main..HEAD --oneline -5 2>/dev/null | sed 's/^/  /'
}

# Dispatch the command line.
main() {
    local cmd="${1:-}"
    case "$cmd" in
        status) cmd_status ;;
        pause) cmd_pause ;;
        resume) shift; cmd_resume "$@" ;;
        stop) shift; cmd_stop "$@" ;;
        run) shift; cmd_run "$@" ;;
        deps) [[ "${2:-}" =~ ^[0-9]+$ ]] || die "usage: run_issue.sh deps <issue number>"; ISSUE="$2"; open_dependencies || die "could not read issue #$ISSUE from GitHub" ;;
        "" | -h | --help | help) sed -n '2,43p' "$0" ;;
        *) cmd_run "$@" ;;
    esac
}

main "$@"

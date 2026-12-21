#!/usr/bin/env bash
#
# Self-test for the runner: the guard's block/allow table, and the runner's control flow against a throwaway
# repository with stubbed claude, gh and green gate (no network, no Claude, nothing in this repo changes).
# Usage: scripts/auto/selftest.sh [guard|flow]   (default: both)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
FAILS=0

# Report a passed check.
ok() { printf '  ok    %s\n' "$*"; }
# Report a failed check and count it.
bad() {
    printf '  FAIL  %s\n' "$*"
    FAILS=$((FAILS + 1))
}

# The guard's block and allow cases (scripts/auto/guard-cases.json), as issue 1.
test_guard() {
    echo "guard"
    local out
    out="$(node "$SCRIPT_DIR/guard-cases.mjs")"
    FAILS=$((FAILS + $?))
    printf '%s\n' "$out"
}

# The guard writes every Cloudflare MCP call, allowed or blocked, to RUNNER_AUDIT_LOG.
test_audit() {
    echo "audit"
    local log
    log="$(mktemp "${TMPDIR:-/tmp}/runner-audit.XXXXXX")"
    printf '%s' '{"tool_name":"mcp__plugin_cloudflare_cloudflare__whoami","tool_input":{}}' \
        | RUNNER_ISSUE=1 SHELL=/bin/bash RUNNER_AUDIT_LOG="$log" node "$SCRIPT_DIR/guard.mjs" 2>/dev/null
    printf '%s' '{"tool_name":"mcp__plugin_cloudflare_cloudflare__execute","tool_input":{"code":"async () => cloudflare.request({ method: \"DELETE\", path: \"/a\" })"}}' \
        | RUNNER_ISSUE=1 SHELL=/bin/bash RUNNER_AUDIT_LOG="$log" node "$SCRIPT_DIR/guard.mjs" 2>/dev/null
    if grep -q '"tool":"whoami","verdict":"allowed"' "$log" && grep -q '"tool":"execute","verdict":"blocked: Cloudflare execute: the code must be one request' "$log"; then
        ok "audit log has the allowed and the blocked Cloudflare call"
    else
        bad "audit log is missing a call: $(cat "$log")"
    fi
}

# --- queue test (run_all.sh) ------------------------------------------------------------------------------

# Builds a queue sandbox: a repo with a bare origin, run_all.sh copied in, a stub run_issue.sh and a stub gh that
# keeps issues, dependencies and merges as files in $QSTATE. Issues: #1 [6b], #2 [6c] after 1, #3 [13] after 1,
# #4 [7] after 2.
make_queue_sandbox() {
    SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/queue-selftest.XXXXXX")"
    local repo="$SANDBOX/repo" bin="$SANDBOX/bin"
    export QSTATE="$SANDBOX/state"
    mkdir -p "$repo/scripts/auto" "$bin" "$QSTATE"
    git init -q --bare "$SANDBOX/origin.git"
    git -C "$repo" init -q -b main
    git -C "$repo" config user.email selftest@example.invalid
    git -C "$repo" config user.name selftest
    cp "$SCRIPT_DIR/run_all.sh" "$repo/scripts/auto/"
    printf '.auto/\n' >"$repo/.gitignore"
    git -C "$repo" add -A && git -C "$repo" commit -qm init
    git -C "$repo" remote add origin "$SANDBOX/origin.git"
    git -C "$repo" push -q -u origin main
    printf '[6b] a\n' >"$QSTATE/title-1"
    printf '[6c] b\n' >"$QSTATE/title-2" && echo 1 >"$QSTATE/deps-2"
    printf '[13] c\n' >"$QSTATE/title-3" && echo 1 >"$QSTATE/deps-3"
    printf '[7] d\n' >"$QSTATE/title-4" && echo 2 >"$QSTATE/deps-4"

    cat >"$bin/gh" <<'EOF'
#!/usr/bin/env bash
# Queue stub of gh. FAKE_MERGE=never: auto-merge never merges. FAKE_AUTOMERGE=false: the repository setting is off.
branch_issue() { sed -E 's#^feat/([0-9]+)-.*#\1#' <<<"$1"; }
case "$1 $2" in
    "auth status") exit 0 ;;
    "repo view") echo owner ;;
    "api repos/{owner}/{repo}") echo "${FAKE_AUTOMERGE:-true}" ;;
    "issue list")
        for f in "$QSTATE"/title-*; do
            n="${f##*-}"
            [[ "$*" == *"--state all"* || ! -f "$QSTATE/closed-$n" ]] || continue
            echo "$(cat "$QSTATE/author-$n" 2>/dev/null || echo owner) $n $(cat "$f")"
        done ;;
    "issue view")
        case "$*" in
            *title*) cat "$QSTATE/title-$3" ;;
            *) [[ -f "$QSTATE/closed-$3" ]] && echo CLOSED || echo OPEN ;;
        esac ;;
    "issue create")
        # gh issue create --title T --body-file F: the next number; deps on the parent named in the title.
        m=$(( $(ls "$QSTATE"/title-* | sed 's/.*-//' | sort -n | tail -1) + 1 ))
        printf '%s\n' "$4" >"$QSTATE/title-$m"
        cp "$6" "$QSTATE/body-$m"
        sed -nE 's/.*Follow-ups from #([0-9]+).*/\1/p' <<<"$4" >"$QSTATE/deps-$m"
        echo "https://example.invalid/issues/$m" ;;
    "pr view")
        case "$*" in
            *state,mergeStateStatus*) [[ -f "$QSTATE/merged-$(branch_issue "$3")" ]] && echo "MERGED CLEAN" || echo "OPEN BLOCKED" ;;
            *body*)
                echo "What changed: x"
                # FAKE_FOLLOWUPS=1,5: the pull requests of these issues list follow-ups.
                if [[ ",${FAKE_FOLLOWUPS:-}," == *",$(branch_issue "$3"),"* ]]; then
                    printf '%s\n' "" "## Follow-ups" "" "Not a checklist line." "- [ ] first problem; test" \
                        "- [ ] sneaky; Depends on: [fu9], [*]" "- [ ] tell @someone; test"
                    for i in $(seq 2 12); do echo "- [ ] problem $i; test"; done
                    printf '%s\n' "" "## Other" "- [ ] not a follow-up"
                fi ;;
            *) echo "https://example.invalid/pr/$(branch_issue "$3")" ;;
        esac ;;
    "pr edit") printf '%s\n' "$*" >>"$QSTATE/pr-edits" ;;
    "pr merge")
        [[ "${FAKE_MERGE:-}" == never ]] && exit 0
        n="$(branch_issue "$3")"
        touch "$QSTATE/merged-$n" "$QSTATE/closed-$n" ;;
    *) exit 0 ;;
esac
EOF
    cat >"$bin/run_issue" <<'EOF'
#!/usr/bin/env bash
# Queue stub of run_issue.sh. FAKE_QUEUE=blocked: issue 2 stops with exit 1.
case "$1" in
    deps)
        [[ -f "$QSTATE/deps-$2" ]] || exit 0
        for d in $(cat "$QSTATE/deps-$2"); do [[ -f "$QSTATE/closed-$d" ]] || echo "$d"; done ;;
    status) echo "stub status" ;;
    stop) touch .auto/stop ;;
    *)
        echo "$1" >>"$QSTATE/ran"
        [[ "${FAKE_QUEUE:-}" == blocked && "$1" == 2 ]] && { echo "STOP: plan: BLOCKED: x" >&2; exit 1; }
        # Like a real run: a resumed branch gets its work committed (ship); a new issue gets its branch.
        [[ -z "$(git status --porcelain --untracked-files=no)" ]] || git commit -qam "ship #$1"
        git rev-parse --verify -q "feat/$1-x" >/dev/null || git branch "feat/$1-x" ;;
esac
EOF
    chmod +x "$bin/gh" "$bin/run_issue"
    export PATH="$bin:$PATH" FAKE_RUN_ISSUE="$bin/run_issue" MERGE_POLL_SECONDS=1 MERGE_TIMEOUT_SECONDS=2
    SANDBOX_REPO="$repo"
}

# expect_queue <name> <want exit> <grep pattern in output> <want ran issues, space separated> <env assignments>
expect_queue() {
    local name="$1" want="$2" pattern="$3" ran="$4" envs="$5"
    make_queue_sandbox
    local out got did
    # RESUME_SETUP=1: a queue stopped in #2's build: #1 closed, HEAD on feat/2-x with uncommitted work.
    # SPOOF=1: a stranger opened "[6c] evil" (#9), newest first; it must never run.
    if [[ "$envs" == *SPOOF=1* ]]; then
        printf '[6c] evil\n' >"$QSTATE/title-9" && echo stranger >"$QSTATE/author-9"
    fi
    # DUPLICATE=1: two trusted open issues titled [6b].
    [[ "$envs" != *DUPLICATE=1* ]] || printf '[6b] again\n' >"$QSTATE/title-8"
    # FU_EXISTS=1: a closed [fu1] issue (#5) from an earlier run.
    if [[ "$envs" == *FU_EXISTS=1* ]]; then printf '[fu1] Follow-ups from #1\n' >"$QSTATE/title-5" && touch "$QSTATE/closed-5"; fi
    if [[ "$envs" == *RESUME_SETUP=1* ]]; then
        touch "$QSTATE/closed-1"
        git -C "$SANDBOX_REPO" switch -q -c feat/2-x
        echo "build work" >>"$SANDBOX_REPO/.gitignore"
    fi
    # shellcheck disable=SC2086
    out="$(cd "$SANDBOX_REPO" && env $envs scripts/auto/run_all.sh 2>&1)"
    got=$?
    did="$({ tr '\n' ' ' <"$QSTATE/ran"; } 2>/dev/null | sed 's/ $//')"
    [[ -z "${VERBOSE:-}" ]] || printf '%s\n' "$out" | sed 's/^/        | /'
    if [[ "$got" == "$want" && "$did" == "$ran" ]] && grep -q -- "$pattern" <<<"$out"; then
        ok "queue $name (exit $got, ran '$did')"
    else
        bad "queue $name: exit $got (want $want), ran '$did' (want '$ran'), pattern '$pattern' (sandbox $SANDBOX)"
        printf '%s\n' "$out" | sed 's/^/        /' | tail -15
    fi
}

# The queue's control flow in sandboxes.
test_queue() {
    echo "queue"
    expect_queue "runs every ready issue in order, each auto-merged" 0 "no open issue is ready" "1 2 3 4" "X=1"
    if grep -q 'Closes #1' "$QSTATE/pr-edits" && grep -q 'Closes #4' "$QSTATE/pr-edits"; then
        ok "queue puts 'Closes #<n>' into each pull request body"
    else
        bad "queue did not add 'Closes #<n>' to the pull request bodies: $(cat "$QSTATE/pr-edits" 2>/dev/null)"
    fi
    if awk '/Closes #1/ { c = NR } /What changed: x/ && c && !w { w = NR } END { exit !(c && w > c) }' "$QSTATE/pr-edits" \
        && grep -q '<!-- runner:end -->' "$QSTATE/pr-edits"; then
        ok "queue writes its own block above the session's pull request text"
    else
        bad "queue's block is not above the session's text: $(head -12 "$QSTATE/pr-edits")"
    fi
    expect_queue "a stopped issue stops the queue" 1 "#2 stopped (exit 1)" "1 2" "FAKE_QUEUE=blocked"
    expect_queue "MAX_ISSUES=1 runs one issue" 0 "MAX_ISSUES reached" "1" "MAX_ISSUES=1"
    expect_queue "a pull request that is never merged stops" 1 "#1: not merged after 2s" "1" "FAKE_MERGE=never"
    expect_queue "auto-merge off for the repository refuses to start" 1 "auto-merge is off" "" "FAKE_AUTOMERGE=false"
    expect_queue "a rerun after a stop in a build resumes that issue first" 0 "resuming #2 on feat/2-x" "2 3 4" "RESUME_SETUP=1"
    expect_queue "an issue by a stranger with a known key is never run" 0 "no open issue is ready" "1 2 3 4" "SPOOF=1"
    expect_queue "follow-ups become an issue that runs next, once, with no chain" 0 "filed follow-up issue 5" "1 5 2 3 4" "FAKE_FOLLOWUPS=1,5"
    if [[ "$(grep -c '^- \[ \] ' "$QSTATE/body-5" 2>/dev/null)" == 10 ]] && grep -q 'Depends on: \[6b\]' "$QSTATE/body-5" \
        && ! grep -qi 'not a follow-up\|Not a checklist\|fu9\|@someone' "$QSTATE/body-5" && grep -q '(at)someone' "$QSTATE/body-5" && [[ ! -f "$QSTATE/title-6" ]] \
        && grep -q '^\[fu1\] Follow-ups from #1' "$QSTATE/title-5"; then
        ok "queue follow-up issue: [fu1], depends on [6b], 10 checklist items only, no 'depends on' or @, no chain"
    else
        bad "queue follow-up issue body or title wrong: $(cat "$QSTATE/title-5" "$QSTATE/body-5" 2>/dev/null | head -8)"
    fi
    expect_queue "a stop in the merge wait still files the follow-ups" 1 "not merged after 2s" "1" "FAKE_FOLLOWUPS=1 FAKE_MERGE=never"
    if grep -q '^\[fu1\] ' "$QSTATE/title-5" 2>/dev/null; then ok "queue follow-ups filed before the merge wait"; else bad "queue lost the follow-ups when the merge wait stopped"; fi
    expect_queue "an existing [fu1] issue is not filed again" 0 "follow-up issue already filed (#5)" "1 2 3 4" "FAKE_FOLLOWUPS=1 FU_EXISTS=1"
    expect_queue "two trusted issues with the same key stop the queue" 1 "more than one open issue is titled \[6b\]" "" "DUPLICATE=1"
    expect_queue "DRY_RUN prints the order and runs nothing" 0 "\[6c\]  #2  waits for 1" "" "DRY_RUN=1"
}

# --- flow test ----------------------------------------------------------------------------------------

# Builds a sandbox: a repo with a bare origin, the runner copied in, and stubs for claude, gh and the gate.
make_sandbox() {
    SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/runner-selftest.XXXXXX")"
    local repo="$SANDBOX/repo" bin="$SANDBOX/bin"
    mkdir -p "$repo/scripts/auto" "$repo/docs/plans" "$bin"
    git init -q --bare "$SANDBOX/origin.git"
    git -C "$repo" init -q -b main
    git -C "$repo" config user.email selftest@example.invalid
    git -C "$repo" config user.name selftest
    cp "$SCRIPT_DIR"/run_issue.sh "$SCRIPT_DIR"/prompts.md "$SCRIPT_DIR"/runner-settings.json "$SCRIPT_DIR"/guard.mjs "$repo/scripts/auto/"
    printf '.auto/\n' >"$repo/.gitignore"
    git -C "$repo" add -A && git -C "$repo" commit -qm init
    git -C "$repo" remote add origin "$SANDBOX/origin.git"
    git -C "$repo" push -q origin main

    # gh stub: auth ok, the issue body names no dependency, a pull request exists once .pr is written.
    cat >"$bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
    "auth status") exit 0 ;;
    "issue view") [[ "$*" == *author* ]] && echo owner || echo '{"body":"Spec: x.","title":"[t] test","state":"OPEN"}' ;;
    "repo view") echo owner ;;
    "issue list") echo '[]' ;;
    "pr view")
        [[ -f .auto/.pr ]] || exit 1
        [[ "$*" == *headRefOid* ]] && { git rev-parse HEAD; exit 0; }
        cat .auto/.pr ;;
    "pr list") [[ -f .auto/.pr ]] && echo 1 || echo 0 ;;
    "pr checks")
        # FAKE_CI: unset (green), red-then-green (red until a CI FIX session ran), red-forever, missing, slow.
        [[ "$*" == *bucket,link* ]] && { echo "https://github.com/o/r/actions/runs/42/job/7"; exit 1; }
        n=$(($(cat .auto/.ci-polls 2>/dev/null || echo 0) + 1)); echo "$n" >.auto/.ci-polls
        case "${FAKE_CI:-}" in
            red-then-green) [[ -f .auto/.ci-fixed ]] && echo pass || { echo fail; exit 1; } ;;
            red-forever) echo fail; exit 1 ;;
            missing) echo "no required checks reported" >&2; exit 1 ;;
            slow) ((n > 2)) && echo pass || { echo pending; exit 8; } ;;
            *) echo pass ;;
        esac ;;
    "run view") echo "fake CI log: test/links.test.ts failed on GitHub" ;;
    "api "*) [[ "${FAKE_MODE:-}" == unprotected ]] && echo false || echo true ;;
    *) exit 0 ;;
esac
EOF
    # claude stub: acts out each stage from the prompt's first "Stage:" line. FAKE_MODE changes the behaviour.
    cat >"$bin/claude" <<'EOF'
#!/usr/bin/env bash
prompt="$2"
stage="$(printf '%s\n' "$prompt" | grep -m1 -o 'Stage: [A-Z]*' | cut -d' ' -f2)"
echo "fake claude: stage=$stage" >>.auto/fake-calls
plan=docs/plans/1-test.md
case "$stage" in
    PLAN)
        [[ "${FAKE_MODE:-}" == blocked ]] && { echo "BLOCKED: need a decision"; exit 0; }
        git switch -q -c feat/1-test 2>/dev/null || git switch -q feat/1-test
        printf '# Plan\n\nStatus: approved (auto: plan-reviewer PLAN OK)\n\n## Slices\n\n- [ ] 1. one\n- [ ] 2. two\n- [ ] 3. (manual) deploy\n' >"$plan"
        git add "$plan" && git commit -qm "docs: plan for #1" ;;
    BUILD | NUDGE)
        # lazy: a new build session ends without ticking anything; the nudge (a resumed session) does the work.
        # idle: no session ever ticks anything.
        [[ "${FAKE_MODE:-}" == idle ]] && { echo "thinking"; exit 0; }
        [[ "${FAKE_MODE:-}" == lazy && "$3" == --session-id ]] && { echo "Next I will build slice 1."; exit 0; }
        # Tick the first open slice that is not (manual).
        awk '!d && /^- \[ \] [0-9]+\. [^(]/ { sub(/^- \[ \]/, "- [x]"); d = 1 } { print }' "$plan" >"$plan.tmp" && mv "$plan.tmp" "$plan"
        [[ "${FAKE_MODE:-}" == red || "${FAKE_MODE:-}" == red-forever ]] && echo broken >src.txt
        [[ "${FAKE_MODE:-}" == tamper ]] && echo "// off" >>scripts/auto/guard.mjs
        [[ "${FAKE_MODE:-}" == codecommit ]] && { mkdir -p src && echo x >src/x.ts && git add src/x.ts && git commit -qm "feat: early"; }
        [[ "${FAKE_MODE:-}" == stopme ]] && touch .auto/stop
        echo "built" ;;
    FIX)
        [[ "${FAKE_MODE:-}" == red-forever ]] || rm -f src.txt
        [[ "$prompt" == *"fake CI log"* ]] && touch .auto/.ci-fixed
        echo "fixed" ;;
    SHIP)
        git add -A && git commit -qm "feat: ship #1" && git push -q -u origin feat/1-test
        echo '{"number":7,"url":"https://example.invalid/pr/7","state":"OPEN"}' >.auto/.pr ;;
    REVIEW) echo "REVIEW DONE" ;;
    *) echo "unknown stage" ;;
esac
EOF
    chmod +x "$bin/gh" "$bin/claude"
    export PATH="$bin:$PATH"
    export GATE_CMD='test ! -f src.txt || { echo "gate: src.txt is broken"; exit 1; }'
    export PAUSE_POLL_SECONDS=1 CI_POLL_SECONDS=1 CI_START_SECONDS=2 CI_TIMEOUT_SECONDS=6
    SANDBOX_REPO="$repo"
}

# expect_flow <name> <want exit> <grep pattern in output> <env assignments> [runner args after the issue number]
# Sandboxes are left in $TMPDIR (no recursive deletes in this repo's tooling); the OS clears them.
expect_flow() {
    local name="$1" want="$2" pattern="$3" envs="$4"
    shift 4
    make_sandbox
    local out got
    # shellcheck disable=SC2086
    out="$(cd "$SANDBOX_REPO" && env $envs scripts/auto/run_issue.sh 1 "$@" 2>&1)"
    got=$?
    [[ -z "${VERBOSE:-}" ]] || printf '%s\n' "$out" | sed 's/^/        | /'
    if [[ "$got" == "$want" ]] && grep -q -- "$pattern" <<<"$out"; then
        ok "flow $name (exit $got, saw '$pattern')"
    else
        bad "flow $name: exit $got (want $want), pattern '$pattern' (sandbox $SANDBOX)"
        printf '%s\n' "$out" | sed 's/^/        /' | tail -25
    fi
}

# The runner's control flow in sandboxes, one case per behaviour.
test_flow() {
    echo "flow"
    expect_flow "happy path to a reviewed pull request" 0 "issue #1 is done" "X=1"
    expect_flow "BLOCKED in the plan stage stops the run" 1 "STOP: plan: BLOCKED: need a decision" "FAKE_MODE=blocked"
    expect_flow "a red gate starts a FIX session, then goes on" 0 "FIX round 1/3" "FAKE_MODE=red"
    expect_flow "a gate that stays red stops after 3 rounds" 1 "still red after 3 FIX rounds" "FAKE_MODE=red-forever"
    expect_flow "a build session that ends early is nudged" 0 "nudging it (1/2)" "FAKE_MODE=lazy"
    expect_flow "a build session that never progresses stops" 1 "2 nudges did not help" "FAKE_MODE=idle"
    expect_flow "--until plan stops after the plan" 0 "reached --until plan" "X=1" --until plan
    expect_flow "an unprotected main refuses to start" 1 "main is not protected" "FAKE_MODE=unprotected"
    expect_flow "a session that edits the guard stops the run" 1 "changed protected files" "FAKE_MODE=tamper"
    expect_flow "a build that commits code stops (rule 6)" 1 "committed code, which only the ship stage" "FAKE_MODE=codecommit"
    expect_flow "stop between sessions exits 3" 3 "stop requested" "FAKE_MODE=stopme"
    expect_flow "red CI on the pull request starts a FIX session with its log" 0 "CI red; FIX round 1/3" "FAKE_CI=red-then-green"
    expect_flow "CI that stays red stops after 3 rounds" 1 "CI still red after 3 FIX rounds" "FAKE_CI=red-forever"
    expect_flow "no required CI check on the pull request stops" 1 "no required CI check for [0-9a-f]* on the pull request" "FAKE_CI=missing"
    expect_flow "pending CI is waited for, then passes" 0 "review: CI passed" "FAKE_CI=slow"
    expect_flow "DRY_RUN prints the plan session and changes nothing" 0 "DRY RUN stage plan" "DRY_RUN=1"
}

# The paths a stage may commit (ALLOWED_PATHS_RE in run_issue.sh).
test_paths() {
    echo "paths"
    local re path
    re="$(sed -n "s/^ALLOWED_PATHS_RE='\\(.*\\)'$/\\1/p" "$SCRIPT_DIR/run_issue.sh")"
    [[ -n "$re" ]] || { bad "paths: ALLOWED_PATHS_RE not found"; return; }
    for path in src/a.ts test/a.test.ts eval/summary.eval.ts eval/wrangler.jsonc load/read.js load/lib.js docs/load-report.md package.json; do
        if grep -Eq "$re" <<<"$path"; then ok "paths allow $path"; else bad "paths: $path should be allowed"; fi
    done
    for path in .gitignore .github/workflows/ci.yml scripts/auto/guard.mjs .claude/settings.json evaluation/x.ts loads/x.js load.js; do
        if grep -Eq "$re" <<<"$path"; then bad "paths: $path should be refused"; else ok "paths refuse $path"; fi
    done
}

case "${1:-all}" in
    guard) test_guard ;;
    flow) test_flow ;;
    audit) test_audit ;;
    queue) test_queue ;;
    paths) test_paths ;;
    all) test_paths && test_guard && test_audit && test_queue && test_flow ;;
    *) echo "usage: $0 [guard|audit|queue|flow|paths]"; exit 2 ;;
esac

echo
if [[ "$FAILS" -eq 0 ]]; then echo "selftest: all passed"; else echo "selftest: $FAILS failed"; exit 1; fi

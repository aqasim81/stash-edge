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
    "issue view") echo '{"body":"Spec: x.","title":"[t] test","state":"OPEN"}' ;;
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

case "${1:-all}" in
    guard) test_guard ;;
    flow) test_flow ;;
    all) test_guard && test_flow ;;
    *) echo "usage: $0 [guard|flow]"; exit 2 ;;
esac

echo
if [[ "$FAILS" -eq 0 ]]; then echo "selftest: all passed"; else echo "selftest: $FAILS failed"; exit 1; fi

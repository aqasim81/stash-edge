#!/usr/bin/env bash
# One-time GitHub setup for Stash: labels, phase milestones and issues from .github/issues/*.md.
# Run from the repo root after the repo exists on GitHub and `gh auth status` is OK.
# Safe to run again: existing labels are updated, existing milestones and issues are skipped.
set -euo pipefail
repo=$(gh repo view --json nameWithOwner -q .nameWithOwner)
echo "Setting up $repo"

label() { gh label create "$1" --color "$2" --description "$3" --force >/dev/null; }
label feature 1f6feb "New behaviour";        label infra 6e7781 "Config, resources, deploy"
label test 0e8a16 "Tests and evaluation";    label docs 0075ca "Documentation"
label security b60205 "Security";            label performance fbca04 "Performance"
label ci 5319e7 "Build and delivery";        label observability c5def5 "Logs, traces, metrics"
label blocked d93f0b "Waiting on another issue"
for s in workers d1 queues workflows browser-run r2 workers-ai ai-gateway vectorize kv durable-objects agents mcp \
         analytics-engine access waf cron email; do label "$s" f9a03f "Cloudflare: $s"; done

existing_ms=$(gh api "repos/$repo/milestones?state=all&per_page=100" -q '.[].title')
for m in "Phase 1 - Foundation" "Phase 2 - Content + AI" "Phase 3 - Search + quality" \
         "Phase 4 - Agent + operations" "Phase 5 - Edge hardening" "Later"; do
  grep -qxF "$m" <<<"$existing_ms" || gh api "repos/$repo/milestones" -f title="$m" >/dev/null
done

existing_issues=$(gh issue list --state all --limit 200 --json title -q '.[].title')
for f in .github/issues/*.md; do
  title=$(sed -n 's/^title: //p' "$f" | head -1)
  milestone=$(sed -n 's/^milestone: //p' "$f" | head -1)
  labels=$(sed -n 's/^labels: //p' "$f" | head -1)
  if grep -qxF "$title" <<<"$existing_issues"; then echo "skip: $title"; continue; fi
  body=$(mktemp); sed '1,/^---$/d' "$f" > "$body"
  gh issue create --title "$title" --milestone "$milestone" --label "$labels" --body-file "$body" >/dev/null
  rm -f "$body"; echo "created: $title"
done
echo "Done. Optional: create a Project board in the GitHub UI and add these issues."

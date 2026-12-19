#!/usr/bin/env bash
# Agent hand-off inside the provisioned sandbox.
# Contract: never push main. Branch -> proof record -> PR -> auto-merge.
# The real coding agent replaces the proof-record step; the branch/PR/
# auto-merge contract around it does not change.
set -euo pipefail
branch="agent/run-${GITHUB_RUN_ID:-local}"
git config user.name "agent-development[bot]"
git config user.email "agent-development@users.noreply.github.com"
git checkout -b "$branch"
mkdir -p docs/agent-runs
cat > "docs/agent-runs/run-${GITHUB_RUN_ID:-local}.md" <<EOF
# Agent run ${GITHUB_RUN_ID:-local}
- repo: ${TARGET_REPO:-}
- environment: ${ENVIRONMENT:-development}
- sandbox: ${SANDBOX:-}
- model: ${MODEL:-} (free allowlist)
- task: ${TASK:-}
EOF
git add docs/agent-runs
git commit -m "agent: proof record for run ${GITHUB_RUN_ID:-local}"
git push -u origin "$branch"
pr_url="$(gh pr create --repo "$TARGET_REPO" --head "$branch" --base main \
  --title "agent: ${TASK:-development task}" \
  --body "Opened by agent-development workflow (environment sandbox hand-off). Required checks + distinct agent approval gate auto-merge. Task: ${TASK:-}")"
echo "PR: $pr_url" >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
gh pr merge "$pr_url" --repo "$TARGET_REPO" --auto --squash

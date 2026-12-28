#!/usr/bin/env bash
# Agent hand-off inside the provisioned sandbox.
# Contract: never push main. Branch -> proof record -> draft PR.
# A separately authorized reviewer must inspect and test the exact head.
# This script must not approve or arm auto-merge.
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
pr_url="$(gh pr create --repo "$TARGET_REPO" --head "$branch" --base main --draft \
  --title "agent: ${TASK:-development task}" \
  --body "Opened by agent-development workflow (environment sandbox hand-off). Draft hand-off only. A distinct governed reviewer must review the exact revision and verify required checks before merge. Task: ${TASK:-}")"
echo "PR: $pr_url" >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
echo "Pending independent review and explicit governed merge; auto-merge not enabled." >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"

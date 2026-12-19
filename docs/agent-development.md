# Agent development loop (Port-first, PR-first)

GitHub Environments are deployment targets workflows run against, each with
its own secrets, variables, and branch policy. Org-wide standard:
`development`, `preview`, `production` on every repo.

## Loop
1. Port/board dispatches `agent-development.yml`
   (`workflow_dispatch`: repo, task, environment=development, sandbox, model).
2. Workflow validates org allowlist + free-model allowlist, refuses agent
   writes against `production` (production deploys from merged `main` only).
3. Sandbox provisioned: Codespaces API preferred (Port admin GitHub App token
   as `AGENT_GITHUB_TOKEN` Environment secret, cheapest machine class);
   Docker/Sprite stay owned by existing Port workflows (workflow fails with
   that exact route instead of duplicating them); `runner` is the ephemeral
   fallback sandbox.
4. Agent works on `agent/run-<id>` branch, opens PR, arms squash auto-merge.
5. Required checks (only checks that run on every PR, e.g. Vercel) +
   `agent-review.yml` approval from a distinct reviewer identity
   (`REVIEWER_GITHUB_TOKEN`, separate GitHub App) satisfy branch protection.
6. Auto-merge merges; production environment deploys from `main`.

## Anti-deadlock rules
- No human reviewer, no code-owner review, `require_last_push_approval=false`.
- Required checks = only contexts that run on every PR; red/non-universal CI
  is excluded until green on every PR.
- Strict up-to-date-branch checks off; stale-review dismissal must not strand
  bot pushes (reviewer re-approves on `synchronize`).
- Reviewer identity must differ from author; workflow fails loudly if the
  reviewer secret is missing instead of leaving PRs silently pending.
- Owner/admin bypass is emergency-only; agents/apps get no bypass actor.

## Proof steps remaining
- [ ] Environments development/preview/production exist org-wide (production
      branch policy: main only, no required human reviewers).
- [ ] Branch protection/ruleset enforced (senior-auto-dev-main) + repo
      allow_auto_merge + delete_branch_on_merge.
- [ ] `AGENT_GITHUB_TOKEN` (Port admin app, codespaces write) and
      `REVIEWER_GITHUB_TOKEN` (distinct reviewer app) stored as
      Environment/repo secrets by direct entry — never in chat or code.
- [ ] Dry-run dispatch (default) green; then one real development dispatch:
      codespace created -> branch -> PR -> checks -> distinct approval ->
      auto-merge -> production deploy readback.
- [ ] Direct push to main rejection readback.

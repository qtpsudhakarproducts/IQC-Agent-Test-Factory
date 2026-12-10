# ATF at enterprise scale (0.2)

How the Agent Test Framework runs a large suite: 5,000 tests become 100 to 200 agents owned by
teams. Most tests run as plain Playwright with no AI. AI sessions start only for an agent whose
spec or code changed, and for a new failure. So AI cost follows the rate of change, not the size
of the suite.

## One run, end to end

```
PR / nightly / Jira change
  → selection   (--affected: git diff → agents, with reasons; dependencies come along)
  → shards      (--shard i/n: dependency groups stay together, balanced by history)
  → per agent   plan → prepare (AI if needed) → execute (no AI, retries) → evaluate
  → triage      every agent's new failures clustered by signature; one investigation per cluster
  → finalize    verdicts applied to every member; memory; verification lock
  → outputs     report · bug drafts per cluster (Jira) · PRs per agent · history → dashboard
  → merge       (CI) one report for all shards
```

## Features

| Area | What it does | Where |
|---|---|---|
| Sharding | `atf run --shard 2/4`. Every machine computes the same plan. Agents joined by dependencies stay on one shard. Groups are balanced by duration from the history, longest first. | `shard.ts` |
| Merge | `atf merge <run folders> --history` gives one summary, report, cluster list, bug drafts and history entry for all shards | `merge.ts` |
| Sandboxes | `isolation: sandbox`. Each AI session works in its own copy of the repository, so sessions run in parallel. Only changes that pass the quality gates are copied back. The run's evidence is copied in, so the agent can open traces. | `sandbox.ts`, `worker.ts` |
| Pull requests | `output.mode: pull-request`. Each agent's accepted changes (tests, lock, memory, proposals) go to `atf/<agent>/<run>` and a pull request, reviewed by its team through CODEOWNERS | `github.ts` |
| Failure clusters | Signature = kind + element (+ matcher): `assert\|getByTestId('discount')\|toHaveText`, `locator\|getByRole('button', …)`. One investigation per cluster, by the agent with the most members. Its cluster-level verdict goes to every member, in any agent. A spec value that failed stays a product defect. | `signature.ts`, `scheduler.ts` |
| Flaky tests | Failed tests are retried (`flaky.retries`). A pass on the retry is recorded as flaky, never skipped. Tests above `quarantine_rate` are listed as quarantine candidates for a person to decide. | `executor.ts`, `history.ts` |
| Bug drafts | One draft per product-defect cluster: criteria, expected and actual values, steps from the test, evidence. `bugs.file: jira` files each cluster once. | `bugs.ts` |
| Selection | `--affected [--base origin/main]`. An agent's own files, its spec, `shared/`, its `watch` globs, framework files, and agents with work to do (generate or update) are selected. Every reason is in the report. Unmapped files select everything by default. | `selection.ts` |
| Budgets | `governance.max_cost_usd_per_run`, `max_sessions_per_run`, per team. A refused session leaves the agent on its fast path, or blocked if it has no tests. | `governance.ts` |
| Model per task | `providers.claude.models: { investigate: …, generate: … }` | `providers.ts` |
| Branch rules | `governance.branches`: for example `main` and `release/*` propose changes instead of applying them. A rule can only make an agent stricter. | `governance.ts` |
| Spec sources | `acceptance_criteria.source` can be a file, `jira:KEY` or `testrail:section/<id>`. Remote sources are synced to `.atf/spec-cache` in one format, so fingerprints, gates and evaluation work the same for all of them. | `specsources.ts` |
| History and dashboard | JSONL history (kept in the Actions cache in CI). `atf dashboard` builds one HTML page: outcome trend, agents by team, open defects, flaky tests, AI cost by team, criteria status. | `history.ts`, `dashboard.ts` |
| CI | `atf ci init github --shards 4 --provider claude` writes a matrix workflow plus a merge job. `atf codeowners --write` writes CODEOWNERS from `ownership.github`. | `ci.ts` |

## Tested how

- `npm run test:framework`: 43 tests.
  - Unit tests for signatures, selection, shards, governance, spec sources (against local Jira and TestRail stand-ins) and Jira filing.
  - Two end-to-end runs on copies of the repository, driven by a scripted agent:
    - **Run 1:** the button rename with sandboxes and pull requests (a local bare remote and a GitHub API stand-in).
    - **Run 2:** shards, a governance refusal, merge, history and the dashboard.
- **Lab run with a real Claude session** (handoff provider): the button was renamed in the app and sandboxes were on.
  - The 8 failing tests in 2 agents formed one cluster, and 1 investigation session covered all of them.
  - The agent repaired its locator in the sandbox and proposed the shared fix. ATF copied back only those files.
  - The rerun exposed the SAVE10 double discount, which became a bug draft.
  - The other agent received the cluster-level reason, with no session of its own.

## Limits today

- A sandbox is a full copy of the repository. For a very large monorepo, a git worktree plus sparse checkout would be cheaper.
- A cluster's repair lands only in the investigating agent's tests. The other agents wait for a person to apply the shared proposal; this is deliberate, so one fix reaches `shared/` once.
- Dependents start when their dependencies are evaluated (before triage). If a dependency fails on a test defect that triage later repairs, its dependents stay blocked for that run.
- The history store is JSONL files. The interface is small (`appendHistory`, `readRuns`, `readTests`), so a database can replace it later.
- The Jira adapter reads API v2 (wiki text). For Jira Cloud v3 (Atlassian Document Format), point `spec_sources.jira.field` to a plain-text field.

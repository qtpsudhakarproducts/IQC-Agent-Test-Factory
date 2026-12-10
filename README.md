# Agentic-Test: Agent Test Framework (ATF) 0.2

A test framework runs tests. **ATF runs agents, and the agents own the tests.**

Each agent in `agents/` owns one validation objective (for example "coupon pricing"), its acceptance
criteria from the spec, and its own Playwright tests. ATF discovers the agents and runs them in
parallel worker processes. It starts Claude Code or GitHub Copilot CLI headless when an agent has to
write, update or investigate its tests, runs the tests itself with no AI, judges every acceptance
criterion, enforces the quality gates and writes a report. Everything lives in the repository.

```
atf run --parallel
  └─ scheduler ── worker: cart-validation ── fast path: run tests (no AI) ── evaluate ── result
               ├─ worker: coupon-pricing  ── fast path ── failures? ── investigate (AI) ── gates ── result
               └─ worker: coupon-rejections ── no tests yet ── generate (AI) ── gates ── run ── evaluate ── result
```

## The lifecycle of one agent

| Step | What happens | AI? |
|---|---|---|
| Planning | `fast` if its tests are verified for the current spec; `generate` if it has none; `update` if the spec, objective or definition changed since `atf.lock.json` was written | no |
| Preparing | Headless session (`claude -p` / `copilot -p`) with a task file, a tool allowlist and a budget | yes |
| Quality gates | ATF diffs the repository: edits outside `agents/<id>/internal/` are reverted; changed expected values, removed assertions, `skip`/`fixme`/`only` are reverted | no |
| Executing | ATF runs the agent's Playwright tests itself | no |
| Evaluating | Each criterion passes only if a test tagged with its ID ran and passed; uncovered = inconclusive | no |
| Investigating | On failures, the agent classifies them and may repair a locator; ATF overrules it if a spec value failed | yes |
| Learning | Tests that passed the gates are recorded as verified in `agents/<id>/atf.lock.json` | no |

The agent never grades itself: its claims are compared with ATF's own results, and anything ATF
cannot reproduce is reported as an unsupported claim.

## Try it

```bash
npm install
npx playwright install chromium

npm run atf -- list                      # the agents, their criteria and dependencies
npm run atf -- plan                      # what each agent would do next (fast, generate, update)
npm run atf -- run --parallel            # no AI: fast path only
npm run atf -- run --parallel --provider claude    # Claude Code (claude) must be installed and signed in
npm run atf -- run --parallel --provider copilot   # GitHub Copilot CLI (copilot) must be installed and signed in
npm run atf -- report                    # the latest report (also .atf/runs/<id>/report.html)
npm run atf -- trace --agent coupon-pricing        # the event timeline of the latest run
npm run atf -- approve cart-validation   # a person approves an agent's current tests as verified
npm run atf -- proposals                 # changes agents propose to shared/ (grouped)
```

With no provider, the current shop gives:

```
cart-validation      PASSED        4/4 criteria passed
coupon-pricing       FAILED        1/4 criteria passed · failed AC-1, AC-2, AC-7
    product-defect: SAVE10 gives 10% off the subtotal. The app shows "₹200"; the spec says "₹100".
    product-defect: adding an item after a coupon recalculates the discount. The app shows "₹300"; the spec says "₹150".
coupon-rejections    BLOCKED       · No internal automation and no provider. Run with --provider claude or --provider copilot.
```

`coupon-rejections` starts with no tests on purpose: run with a provider and watch it write them.

## Repository layout

```
app/                     the IQC Shop (app under test)
docs/features/           the spec: acceptance criteria, the source of truth for expected values
shared/                  capabilities every agent shares (page object, fixture)
agents/<id>/
  agent.yaml             identity, criteria, capabilities, dependencies, policies
  objective.md           what the agent owns, in words
  internal/tests/        the agent's own Playwright tests
  atf.lock.json          what the tests were verified against (written by ATF or atf approve)
  memory.json            known product defects, so they are not investigated again
  internal/proposals/    proposed changes to shared/ (a person applies them)
atf/src/                 the framework (TypeScript, run with tsx)
  cli.ts                 commands
  discover.ts            discovery, registry, schema validation, planning, lock
  scheduler.ts           environment, parallel workers, dependencies, write lock, aggregation
  worker.ts              one agent's lifecycle
  providers.ts           claude / copilot / command sessions
  capabilities.ts        capability registry → each CLI's tool permissions
  guards.ts              quality gates
  executor.ts            runs Playwright, reads its JSON report
  evaluator.ts           criterion-by-criterion judgement, claim checking
  classify.ts            product defect / test defect / environment
  report.ts              Markdown and HTML reports
atf/test/                framework tests (npm run test:framework)
atf.config.yaml          environment, concurrency, providers, pipeline policy
```

## agent.yaml

```yaml
schema_version: "0.1"
id: coupon-pricing
name: Coupon Pricing Agent
version: "1.0.0"
objective: objective.md
acceptance_criteria:
  source: docs/features/coupons.md
  prefix: AC
  ids: [AC-1, AC-2, AC-3, AC-7]
capabilities:
  allow: [browser, shared-page-objects]
dependencies: [cart-validation]
execution: { timeout: 10m, budget_usd: 2 }
policies:
  automation_changes: apply      # or propose: keep changes for review; not verified until "atf approve"
  investigate_failures: true
evaluation:
  allow_inconclusive: true
```

The schema is `atf/schema/agent.schema.json`.

## What the framework tests prove

`npm run test:framework` runs ATF end to end on a copy of the repository with a scripted, careless
agent (`atf/test/fake-agent.ts`) as the provider, and checks that ATF:

- runs the three agents with the dependency order and fails the run on the product defects;
- lets the agent with no tests generate them, and judges them itself;
- reports the agent's claim for AC-6 as unsupported (it wrote no test for it);
- reverts the agent's edit to the spec;
- reverts the agent's change of an expected value (₹100 to ₹200) and keeps SAVE10 a product defect,
  marking the agent's "test defect" verdict as disputed;
- records the generated tests in `atf.lock.json`, so the next run takes the fast path.

The real providers were not run in this repository's CI: they need a signed-in `claude` or `copilot`.

## Enterprise features (0.2)

Sharding with `--shard i/n` and `atf merge`; parallel AI sessions in sandboxes; test changes as
pull requests per agent; failure clusters across agents (one investigation per root cause);
flaky-test detection and history; bug drafts per cluster (optionally filed to Jira); `--affected`
selection from the git diff; budgets, a model per task and branch rules; specs from files, Jira or
TestRail; a dashboard; and `atf ci init github`. See `docs/enterprise.md`.

```bash
npm run atf -- run --parallel --affected --base origin/main     # only what a change can affect
npm run atf -- run --parallel --shard 1/4 --no-history          # one CI machine's share
npm run atf -- merge .atf/runs/<shard-1> .atf/runs/<shard-2> --history
npm run atf -- dashboard                                        # .atf/dashboard/index.html
npm run atf -- sync-spec                                        # fetch jira:/testrail: specs
npm run atf -- ci init github --shards 4 --provider claude
```

## Evaluation

`docs/evaluation.md` has the results of lab runs with real agent sessions: consistency over three
independent generations, a UI change, a spec change, the framework bugs they found, and a comparison
with the AI-native setup.

## Status

0.2. Limits are listed at the end of `docs/enterprise.md`.

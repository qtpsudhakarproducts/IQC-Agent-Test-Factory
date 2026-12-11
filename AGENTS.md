# Instructions for AI agents

This repository is a prototype of the Agent Test Factory (ATF): a framework that executes
validation agents the way a test runner executes tests. Each agent owns a validation objective
and its own tests; ATF runs the agents, runs their tests, judges the results and keeps the rules.
A person (the QA engineer) owns the spec and every decision ATF cannot make.

## Where things are
- App under test: `app/` (ATF starts it with `node app/server.cjs`, http://localhost:3000)
- The spec (acceptance criteria, the source of truth for expected values): `docs/features/`
- Agents: `agents/<id>/` with `agent.yaml`, `objective.md`, `internal/tests/` and `atf.lock.json`
- Shared capabilities for every agent: `shared/` (page object and fixture)
- The framework: `atf/src/` (TypeScript, run with tsx: `npm run atf -- <command>`)
- Run output (not committed): `.atf/runs/<run-id>/`; history and dashboard: `.atf/history/`, `.atf/dashboard/`
- Enterprise features and their limits: `docs/enterprise.md`

## When you are an agent run by ATF
- Change files only in your own `agents/<id>/internal/` folder. ATF reverts anything else.
- To change `shared/`, write the whole proposed file under `agents/<id>/internal/proposals/<path>`.
- When ATF asks you to investigate a cluster, give a verdict for the whole cluster too: it is applied to other agents.
- Expected values come from the spec, never from what the app shows today.
- Tag every test with the criterion it covers, for example `{ tag: '@AC-2' }`.
- Import `test` and `expect` from `shared/fixtures`; drive the page through the shared page object.
- Locators: getByRole, then getByLabel, then getByTestId. No XPath, no CSS chains.
- If the app disagrees with the spec, the test stays failing: that is a product defect.

## Never
- Never weaken, delete or skip an assertion; never add `test.skip`, `test.fixme`, `test.only` or `test.fail`.
- Never change an expected value that comes from the spec.
- Never change the app, the spec, `shared/`, `atf/` or another agent's folder.
- Never commit to main. Work on a branch.

## When you change the framework (not as an ATF agent)
- `npm run test:framework` must pass, then `npm run atf -- run --parallel`.
- Write what you did, the commands you ran and the results, and list what needs the QA engineer's decision.

// Builds the task an agent session receives. ATF writes it to a file and tells the CLI to read it,
// so the same task works for Claude Code, Copilot CLI or any other agent CLI.
import { join } from 'node:path';
import { ROOT, readText, rel } from './util';
import { automationFiles } from './discover';
import type { Agent } from './types';

export type Task = 'generate' | 'update' | 'investigate';

const TASKS: Record<Task, string> = {
  generate: `Write the Playwright tests that validate your acceptance criteria. You have no tests yet.
1. Read the spec and the shared page object and fixture.
2. Write one or more files in {tests_dir}/ named <topic>.spec.ts.
3. Cover every acceptance criterion with at least one test tagged with its ID, for example { tag: '@{first_id}' }.
4. Run them: {run_command}
5. If a test fails because the app disagrees with the spec, leave it failing. That is a product defect, not your problem to fix.
6. Write your claims file (below).`,
  update: `The spec, your objective or your definition changed since your tests were last verified ({reason}).
1. Read the spec and your current tests in {tests_dir}/.
2. Update or add tests so every acceptance criterion matches the spec as it is now. Do not delete an expected value that is still in the spec.
3. Run them: {run_command}
4. Write your claims file (below).`,
  investigate: `Some of your tests failed. Investigate each failure and classify it.
Failures (from ATF's own run):
{failures}
For each one decide:
- product-defect: the app disagrees with the spec. Change nothing.
- test-defect: the test is wrong (a locator, a wait, test code). You may fix the locator or the wait in your own test file.
  You may NOT change an expected value, remove an assertion, or skip a test.
- environment: the app or browser was not available.
You may run: {run_command}  (traces are listed with each failure; open one with npx playwright show-trace <path>)
Write your investigation file (below).`,
};

export function buildPrompt(agent: Agent, task: Task, ctx: { reason?: string; failures?: string; outputFile: string }): string {
  const testsDir = rel(agent.testsDir);
  const runCommand = `npx playwright test ${testsDir}`;
  const criteria = agent.criteria.map((c) => `- ${c.id}: ${c.text}`).join('\n');
  const existing = automationFiles(agent).map((f) => `- ${rel(f)}`).join('\n') || '- (none)';
  const rules = readText(join(ROOT, 'AGENTS.md'));

  const body = TASKS[task]
    .replaceAll('{tests_dir}', testsDir)
    .replaceAll('{first_id}', agent.criteria[0]?.id || 'AC-1')
    .replaceAll('{run_command}', runCommand)
    .replaceAll('{reason}', ctx.reason || '')
    .replaceAll('{failures}', ctx.failures || '');

  const output = task === 'investigate'
    ? `## Your output file
Write JSON to ${ctx.outputFile}:
{ "failures": [ { "test": "<exact test title>", "classification": "product-defect|test-defect|environment", "reason": "<one sentence>", "changed": true|false } ],
  "clusters": [ { "id": "<cluster id>", "classification": "product-defect|test-defect|environment", "reason": "<one sentence that is true for every test in the cluster, including other agents'>" } ],
  "notes": "<questions or decisions for the QA engineer, if any>" }
A cluster's verdict is about the failure ATF reported (before any repair you made). If a repair reveals a different failure, say so in that test's reason and in notes; ATF classifies the new failure itself.`
    : `## Your claims file
Write JSON to ${ctx.outputFile}:
{ "criteria": [ { "id": "<criterion id>", "status": "passed|failed|inconclusive", "tests": ["<test title>"] } ], "notes": "<questions or decisions for the QA engineer, if any>" }
ATF runs your tests again itself and compares; a claim it cannot reproduce is reported as unsupported.`;

  return `# ATF task for agent "${agent.id}" (${agent.def.name})

You are a validation agent run by the Agent Test Framework (ATF), with no person watching.
Work only through files and the commands you are allowed. Do not ask questions; if something is unclear, say so in your output file.

## Your task: ${task}
${body}

## Your objective (${rel(agent.objectiveFile)})
${agent.objective.trim()}

## Your acceptance criteria (from ${rel(agent.specFile)})
${criteria}
Expected values come from ${rel(agent.specFile)} (including its worked examples), never from what the app shows.

## Your files
- You may create and change files only in ${agent.relDir}/internal/. ATF checks this after your session and reverts anything else.
- Your tests now:
${existing}
- Import test and expect from the shared fixture: import { test, expect } from '../../../../shared/fixtures';
- Drive the page through the shared page object shared/pages/checkout.page.ts (the "checkout" fixture). You may not edit shared/.
  If shared/ needs a change (a missing method, a locator that no longer matches), write the whole proposed file to
  ${agent.relDir}/internal/proposals/<its path>, for example ${agent.relDir}/internal/proposals/shared/pages/checkout.page.ts,
  and say why in your output file. ATF collects proposals from every agent for a person to apply once.
  Until then you may work around it in your own test file.

## Project rules (AGENTS.md)
${rules.trim()}

${output}
`;
}

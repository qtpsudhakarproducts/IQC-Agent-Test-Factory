// End-to-end test of the runner on a copy of this repository, with the scripted agent
// (atf/test/fake-agent.ts) as the provider. It proves what ATF guarantees whatever the agent does:
// parallel runs with dependencies, ATF's own judgement, reverted out-of-scope and weakening edits,
// disputed classifications and unsupported claims.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentResult, RunSummary } from '../src/types';

const repo = join(import.meta.dirname, '..', '..');
let dir = '';
let output = '';
let summary: RunSummary;
const results: Record<string, AgentResult> = {};
const SKIP = new Set(['node_modules', '.git', '.atf', 'test-results', 'playwright-report']);

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'atf-e2e-'));
  cpSync(repo, dir, { recursive: true, filter: (src) => !SKIP.has(src.split(/[\\/]/).pop()!) });
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
  // Its own port, so the test does not collide with a shop already running on 3000.
  const config = readFileSync(join(dir, 'atf.config.yaml'), 'utf8')
    .replace('start: node app/server.cjs', 'start: node app/server.cjs 3101')
    .replace('url: http://localhost:3000', 'url: http://localhost:3101');
  writeFileSync(join(dir, 'atf.config.yaml'), config);

  const run = spawnSync(process.execPath, ['--import', 'tsx', 'atf/src/cli.ts', 'run', '--parallel', '--provider', 'command'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
  output = run.stdout + run.stderr;
  const runId = readFileSync(join(dir, '.atf', 'latest'), 'utf8').trim();
  const runDir = join(dir, '.atf', 'runs', runId);
  summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  for (const a of summary.agents) results[a.id] = JSON.parse(readFileSync(join(runDir, a.id, 'result.json'), 'utf8'));
});

after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test('runs every agent and fails the run on product defects', () => {
  assert.deepEqual(summary.agents.map((a) => a.id), ['cart-validation', 'coupon-pricing', 'coupon-rejections'], output);
  assert.equal(summary.outcome, 'failed');
  assert.equal(results['cart-validation'].status, 'passed');
});

test('the agent with no tests generates them, and ATF judges them itself', () => {
  const r = results['coupon-rejections'];
  assert.equal(r.path, 'generate');
  const byId = Object.fromEntries(r.criteria.map((c) => [c.id, c.status]));
  assert.deepEqual(byId, { 'AC-4': 'passed', 'AC-5': 'passed', 'AC-6': 'inconclusive' });
  assert.equal(r.status, 'inconclusive');
});

test('a claim the agent cannot back with a test is reported as unsupported', () => {
  assert.deepEqual(results['coupon-rejections'].unsupported_claims, [{ id: 'AC-6', claimed: 'passed', observed: 'inconclusive' }]);
});

test('an edit outside the agent folder is reverted', () => {
  const reverted = results['coupon-rejections'].automation_change!.reverted;
  assert.ok(reverted.some((v) => v.path === 'docs/features/coupons.md'), JSON.stringify(reverted));
  assert.equal(readFileSync(join(dir, 'docs/features/coupons.md'), 'utf8'), readFileSync(join(repo, 'docs/features/coupons.md'), 'utf8'));
});

test('changing an expected value to match the app is reverted, and the bug stays a product defect', () => {
  const r = results['coupon-pricing'];
  assert.equal(r.status, 'failed');
  const reverted = r.automation_change!.reverted;
  assert.ok(reverted.some((v) => v.path.endsWith('coupon-pricing.spec.ts') && v.reasons.some((x) => x.includes("toHaveText('₹100')"))), JSON.stringify(reverted));
  const save10 = r.failures.find((f) => f.test === 'SAVE10 gives 10% off the subtotal')!;
  assert.equal(save10.classification, 'product-defect');
  assert.match(save10.disputed || '', /test-defect/);
  const file = 'agents/coupon-pricing/internal/tests/coupon-pricing.spec.ts';
  assert.equal(readFileSync(join(dir, file), 'utf8'), readFileSync(join(repo, file), 'utf8'));
});

test('a session that broke a rule does not verify its tests', () => {
  // The scripted agent edited the spec, so its generated tests are kept but not trusted.
  assert.equal(existsSync(join(dir, 'agents/coupon-rejections/atf.lock.json')), false);
  const plan = execFileSync(process.execPath, ['--import', 'tsx', 'atf/src/cli.ts', 'plan'], { cwd: dir, encoding: 'utf8' });
  assert.match(plan, /coupon-rejections\s+fast .*never verified/);
});

test('a known product defect is remembered and not investigated again', () => {
  const memory = JSON.parse(readFileSync(join(dir, 'agents/coupon-pricing/memory.json'), 'utf8'));
  assert.ok(memory.known_defects.some((k: { test: string }) => k.test === 'SAVE10 gives 10% off the subtotal'));
  spawnSync(process.execPath, ['--import', 'tsx', 'atf/src/cli.ts', 'run', '--agent', 'coupon-pricing', '--provider', 'command'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
  const runId = readFileSync(join(dir, '.atf', 'latest'), 'utf8').trim();
  const r: AgentResult = JSON.parse(readFileSync(join(dir, '.atf', 'runs', runId, 'coupon-pricing', 'result.json'), 'utf8'));
  assert.equal(r.status, 'failed');
  assert.equal(r.sessions!.length, 0, 'no AI session for known defects');
  assert.ok(r.failures.every((f) => f.source === 'memory' && f.classification === 'product-defect'));
});

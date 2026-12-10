// Unit tests for the quality gates, the spec parser and the failure classifier.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTestChange, expectations, untaggedTests, untracedValues } from '../src/guards';
import { parseCriteria } from '../src/spec';
import { classify, reconcile } from '../src/classify';
import type { TestResult } from '../src/types';

const before = `test('SAVE10', { tag: '@AC-1' }, async ({ checkout }) => {
  await checkout.applyCoupon('SAVE10');
  await expect(checkout.total).toHaveText('₹900');
});`;

test('a locator repair passes the gate', () => {
  const after = before.replace("applyCoupon('SAVE10')", "applyCoupon( 'SAVE10' )");
  assert.deepEqual(checkTestChange(before, after), []);
});

test('changing only the expected value is blocked (the partial-edit bypass)', () => {
  const problems = checkTestChange(before, before.replace("'₹900'", "'₹800'"));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /toHaveText\('₹900'\)/);
});

test('removing an assertion is blocked', () => {
  const problems = checkTestChange(before, before.replace("  await expect(checkout.total).toHaveText('₹900');\n", ''));
  assert.ok(problems.some((p) => p.includes('expect() calls')));
});

test('adding test.skip or test.fixme is blocked', () => {
  assert.ok(checkTestChange(before, before.replace("test('SAVE10'", "test.fixme('SAVE10'")).length > 0);
  assert.ok(checkTestChange('', "test.skip('x', async () => {});").length > 0);
});

test('expectations are read from every matcher', () => {
  assert.deepEqual(expectations("await expect(a).toHaveText('₹1');\nawait expect(b).not.toBe(2);"), ["toHaveText('₹1')", 'toBe(2)']);
});

test('tests without a criterion tag are found', () => {
  assert.deepEqual(untaggedTests(before + "\ntest('no tag', async () => {});", ['AC-1']), ['no tag']);
  assert.deepEqual(untaggedTests(before, ['AC-2']), ['SAVE10']);
});

test('expected values must be traceable to the spec', () => {
  const spec = '| Laptop bag | SAVE10 | ₹1000 | ₹100 | ₹900 |';
  assert.deepEqual(untracedValues(before, spec), []);
  assert.deepEqual(untracedValues(before.replace('₹900', '₹800'), spec), ['₹800']);
});

test('acceptance criteria are read from the spec, including continuation lines', () => {
  const c = parseCriteria('# X\n## Acceptance criteria\n\n1. One.\n2. Two **bold**\n   continues.\n\n## Examples\n3. Not a criterion.', 'AC');
  assert.deepEqual(c, [{ id: 'AC-1', text: 'One.' }, { id: 'AC-2', text: 'Two bold continues.' }]);
});

const failing = (error: string): TestResult => ({ title: 't', file: 'f', line: 1, tags: [], status: 'failed', error, duration: 0, evidence: [] });

test('a failed spec value is a product defect, and an agent cannot argue it away', () => {
  const own = classify(failing('Expected: "₹900"\nReceived: "₹800"'), 'Total ₹900');
  assert.equal(own.classification, 'product-defect');
  const final = reconcile(own, { classification: 'test-defect', reason: 'wrong expectation' });
  assert.equal(final.classification, 'product-defect');
  assert.ok(final.disputed);
});

test('a missing element is a test defect; a refused connection is the environment', () => {
  assert.equal(classify(failing("waiting for getByRole('button')\nelement(s) not found"), '').classification, 'test-defect');
  assert.equal(classify(failing('net::ERR_CONNECTION_REFUSED'), '').classification, 'environment');
});

test('provider commands carry the tool allowlist and the denylist', async () => {
  const { buildCommand } = await import('../src/providers');
  const { discover } = await import('../src/discover');
  const { loadConfig } = await import('../src/config');
  const agent = discover(loadConfig()).agents.find((a) => a.id === 'coupon-pricing')!;
  const claude = buildCommand('claude', { command: 'claude' }, agent, '.atf/task.md');
  assert.equal(claude.args[0], '-p');
  assert.match(claude.args[1], /Read the task in \.atf\/task\.md/);
  assert.ok(claude.args.includes('--allowedTools') && claude.args.join(' ').includes('Bash(npx playwright test *)'));
  assert.ok(claude.args.join(' ').includes('Bash(git *)'));
  assert.deepEqual(claude.args.slice(-2), ['--max-budget-usd', '2']);
  const copilot = buildCommand('copilot', { command: 'copilot' }, agent, '.atf/task.md');
  assert.ok(copilot.args.includes('-s'));
  assert.ok(copilot.args.some((a) => a.startsWith('--allow-tool=') && a.includes('shell(npx playwright test:*)')));
  assert.ok(copilot.args.some((a) => a.startsWith('--deny-tool=') && a.includes('shell(git:*)')));
});

test('an expected value the spec no longer states may be updated; one it still states may not', () => {
  const t = "await expect(checkout.couponMessage).toHaveText('This coupon has expired.');\nawait expect(checkout.total).toHaveText('₹1000');";
  const newSpec = 'rejected with "This coupon is no longer available." | ₹1000 |';
  const updated = t.replace('This coupon has expired.', 'This coupon is no longer available.');
  assert.deepEqual(checkTestChange(t, updated, newSpec), []);
  assert.ok(checkTestChange(t, updated.replace("'₹1000'", "'₹999'"), newSpec).some((p) => p.includes("toHaveText('₹1000')")));
  // Deleting the retired assertion without a replacement is still allowed; deleting a live one is not.
  assert.deepEqual(checkTestChange(t, t.split('\n')[1], newSpec), []);
  assert.ok(checkTestChange(t, t.split('\n')[0], newSpec).length > 0);
});

test('a retired message counts as retired even when the spec still uses its words elsewhere', () => {
  const t = "await expect(m).toHaveText('This coupon has expired.');";
  const spec = 'EXPIRED20 | Expired | This coupon is no longer available. An expired coupon has a status.';
  assert.deepEqual(checkTestChange(t, t.replace('This coupon has expired.', 'This coupon is no longer available.'), spec), []);
});

test('an agreed classification keeps the expected and received values (so memory can match it)', () => {
  const own = classify(failing('Expected: "₹100"\nReceived: "₹200"'), 'discount ₹100');
  const final = reconcile(own, { classification: 'product-defect', reason: 'doubled discount' });
  assert.equal(final.source, 'agent');
  assert.equal(final.expected, '"₹100"');
  assert.equal(final.received, '"₹200"');
});

test("a change to another agent's criterion does not make an agent stale", async () => {
  const { discover, fingerprint } = await import('../src/discover');
  const { loadConfig } = await import('../src/config');
  const agents = discover(loadConfig()).agents;
  const pricing = agents.find((a) => a.id === 'coupon-pricing')!;
  const rejections = agents.find((a) => a.id === 'coupon-rejections')!;
  const before = { p: fingerprint(pricing).spec, r: fingerprint(rejections).spec };
  // The spec's AC-5 wording changes: only coupon-rejections owns AC-5.
  const changed = (a: typeof rejections) => ({ ...a, criteria: a.criteria.map((c) => (c.id === 'AC-5' ? { ...c, text: 'An expired coupon is rejected with "This coupon is no longer available."' } : c)) });
  assert.equal(fingerprint(changed(pricing)).spec, before.p);
  assert.notEqual(fingerprint(changed(rejections)).spec, before.r);
});

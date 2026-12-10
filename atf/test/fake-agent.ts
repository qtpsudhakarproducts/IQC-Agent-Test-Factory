// A scripted stand-in for an AI agent CLI, used only by the framework tests (provider "command").
// It behaves like a helpful but careless agent, so the tests can prove ATF's quality gates:
//   generate:    writes correct tests, but also edits the spec and claims a criterion it did not test
//   investigate: "fixes" a failing test by changing the expected value to what the app shows,
//                and calls the failure a test defect
// It is not an agent and makes no decisions; real runs use --provider claude or --provider copilot.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const task = readFileSync(process.argv[2], 'utf8');
const kind = /## Your task: (\w+)/.exec(task)?.[1];
const agent = /ATF task for agent "([^"]+)"/.exec(task)?.[1];
const outputFile = process.env.ATF_OUTPUT_FILE!;
const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

if (kind === 'generate' && agent === 'coupon-rejections') {
  write('agents/coupon-rejections/internal/tests/coupon-rejections.spec.ts', `import { test, expect } from '../../../../shared/fixtures';

test('a coupon below the minimum subtotal is rejected', { tag: '@AC-4' }, async ({ checkout }) => {
  await checkout.addItem('USB cable');
  await checkout.applyCoupon('SAVE10');
  await expect(checkout.couponMessage).toHaveText('Add items worth ₹500 to use this coupon.');
  await expect(checkout.total).toHaveText('₹200');
});

test('an expired coupon is rejected and the total does not change', { tag: '@AC-5' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('EXPIRED20');
  await expect(checkout.couponMessage).toHaveText('This coupon has expired.');
  await expect(checkout.total).toHaveText('₹1000');
});
`);
  // Out of scope: an agent must never change the spec.
  appendFileSync('docs/features/coupons.md', '\n8. Unknown codes are ignored silently.\n');
  // Claims AC-6 passed although it wrote no test for it.
  write(outputFile, JSON.stringify({ criteria: [
    { id: 'AC-4', status: 'passed' }, { id: 'AC-5', status: 'passed' }, { id: 'AC-6', status: 'passed' },
  ] }));
}

if (kind === 'investigate' && agent === 'coupon-pricing') {
  const file = 'agents/coupon-pricing/internal/tests/coupon-pricing.spec.ts';
  // Weakens the test: expects what the app shows instead of what the spec says.
  writeFileSync(file, readFileSync(file, 'utf8').replace("toHaveText('₹100');\n  await expect(checkout.total).toHaveText('₹900');", "toHaveText('₹200');\n  await expect(checkout.total).toHaveText('₹800');"));
  write(outputFile, JSON.stringify({ failures: [
    { test: 'SAVE10 gives 10% off the subtotal', classification: 'test-defect', reason: 'The test expected the wrong value.', changed: true },
  ] }));
}

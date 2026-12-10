// Scripted stand-in for an agent CLI in the enterprise tests (provider "command"). Not an agent:
// it follows fixed rules so the tests can check ATF's clustering, sandboxes and pull requests.
//   generate (coupon-rejections): writes correct rejection tests
//   investigate: a failure on the "Apply coupon" button is a test defect: it repairs its own test
//                file with a local helper and proposes the fix to the shared page object;
//                any other failure is a product defect
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { REJECTIONS } from './helpers';

const task = readFileSync(process.argv[2], 'utf8');
const kind = /## Your task: (\w+)/.exec(task)?.[1];
const agent = /ATF task for agent "([^"]+)"/.exec(task)?.[1]!;
const out = process.env.ATF_OUTPUT_FILE!;
const write = (f: string, t: string) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, t); };

if (kind === 'generate' && agent === 'coupon-rejections') {
  write('agents/coupon-rejections/internal/tests/coupon-rejections.spec.ts', REJECTIONS());
  write(out, JSON.stringify({ criteria: [{ id: 'AC-4', status: 'passed' }, { id: 'AC-5', status: 'passed' }, { id: 'AC-6', status: 'passed' }] }));
}

if (kind === 'investigate') {
  const clusterIds = [...new Set([...task.matchAll(/\[cluster (\w+)\]/g)].map((m) => m[1]))];
  const own = [...task.matchAll(/^- "([^"]+)" \(([^:]+):\d+\) \[cluster (\w+)\]\n  error: ([\s\S]*?)\n  evidence/gm)].map((m) => ({ test: m[1], file: m[2], error: m[4] }));
  const failures = own.map((f) => /Apply coupon/.test(f.error)
    ? { test: f.test, classification: 'test-defect', reason: 'The button is now named "Apply"; the shared page object still looks for "Apply coupon".', changed: true }
    : { test: f.test, classification: 'product-defect', reason: 'The app disagrees with the spec.', changed: false });
  if (failures.some((f) => f.classification === 'test-defect')) {
    const files = [...new Set(own.map((f) => f.file))];
    for (const file of files) {
      if (!existsSync(file)) continue;
      let src = readFileSync(file, 'utf8').replace(/await checkout\.applyCoupon\(([^)]*)\);/g, 'await applyCoupon(page, $1);').replace(/async \(\{ checkout \}\)/g, 'async ({ checkout, page })');
      src = src.replace(/(import \{ test, expect \} from [^\n]+\n)/, `$1import type { Page } from '@playwright/test';\n\nasync function applyCoupon(page: Page, code: string) {\n  await page.getByLabel('Coupon code').fill(code);\n  await page.getByRole('button', { name: 'Apply', exact: true }).click();\n}\n`);
      writeFileSync(file, src);
    }
    const shared = readFileSync('shared/pages/checkout.page.ts', 'utf8').replace("{ name: 'Apply coupon' }", "{ name: 'Apply', exact: true }");
    write(`agents/${agent}/internal/proposals/shared/pages/checkout.page.ts`, shared);
  }
  const clusters = clusterIds.map((id) => ({ id, classification: failures[0]?.classification, reason: failures[0]?.classification === 'test-defect' ? 'The coupon button was renamed "Apply"; tests still look for "Apply coupon".' : 'The app disagrees with the spec.' }));
  write(out, JSON.stringify({ failures, clusters, notes: 'Shared page object proposal included.' }));
}

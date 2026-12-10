// Helpers for the framework tests: a throwaway copy of this repository and a way to run the CLI in it.
import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentResult, RunSummary } from '../src/types';

export const repo = join(import.meta.dirname, '..', '..');
const SKIP = new Set(['node_modules', '.git', '.atf', 'test-results', 'playwright-report', '.atf-session']);

export function copyRepo(port: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'atf-test-'));
  cpSync(repo, dir, { recursive: true, filter: (src) => !SKIP.has(src.split(/[\\/]/).pop()!) });
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
  edit(dir, 'atf.config.yaml', (s) => s.replace('start: node app/server.cjs', `start: node app/server.cjs ${port}`).replace('url: http://localhost:3000', `url: http://localhost:${port}`));
  return dir;
}

export function edit(dir: string, file: string, fn: (s: string) => string): void {
  writeFileSync(join(dir, file), fn(readFileSync(join(dir, file), 'utf8')));
}

export function cli(dir: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'atf/src/cli.ts', ...args], { cwd: dir, encoding: 'utf8', timeout: 400_000, env: { ...process.env, ATF_TEST_TIMEOUT: '4000', ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** Like cli(), without blocking this process (so servers in the test process can answer the CLI). */
export function cliAsync(dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'atf/src/cli.ts', ...args], { cwd: dir, env: { ...process.env, ATF_TEST_TIMEOUT: '4000', ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
}

export function latest(dir: string): { runDir: string; summary: RunSummary; result: (id: string) => AgentResult } {
  const runId = readFileSync(join(dir, '.atf', 'latest'), 'utf8').trim();
  const runDir = join(dir, '.atf', 'runs', runId);
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as RunSummary;
  return { runDir, summary, result: (id) => JSON.parse(readFileSync(join(runDir, id, 'result.json'), 'utf8')) as AgentResult };
}

/** Correct tests for the coupon-rejections agent (AC-4 to AC-6). */
export function REJECTIONS(): string {
  return `import { test, expect } from '../../../../shared/fixtures';

test('a coupon below the minimum subtotal is rejected', { tag: '@AC-4' }, async ({ checkout }) => {
  await checkout.addItem('USB cable');
  await checkout.applyCoupon('SAVE10');
  await expect(checkout.couponMessage).toHaveText('Add items worth ₹500 to use this coupon.');
  await expect(checkout.total).toHaveText('₹200');
});

test('an expired coupon is rejected', { tag: '@AC-5' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('EXPIRED20');
  await expect(checkout.couponMessage).toHaveText('This coupon has expired.');
  await expect(checkout.total).toHaveText('₹1000');
});

test('an unknown code is rejected', { tag: '@AC-6' }, async ({ checkout }) => {
  await checkout.addItem('Laptop bag');
  await checkout.applyCoupon('HELLO');
  await expect(checkout.couponMessage).toHaveText('This coupon code is not valid.');
  await expect(checkout.total).toHaveText('₹1000');
});
`;
}

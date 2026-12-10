// Execution capability "browser": runs an agent's own Playwright tests, deterministically, with no AI.
// The framework runs the tests itself, so an agent cannot report a result it did not earn.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, rel, readJson } from './util';
import type { Agent, Execution, TestResult } from './types';

const require = createRequire(join(ROOT, 'package.json'));

function playwrightCli(): string {
  return require.resolve('@playwright/test/cli');
}

/**
 * Runs the tests under agent.testsDir. Returns
 * { ok, tests: [{ title, file, line, tags, status, error, duration, evidence[] }], reportFile, log }.
 */
export async function runAgentTests(
  agent: Agent,
  { outDir, baseURL, timeoutMs, retries = 0 }: { outDir: string; baseURL?: string; timeoutMs: number; retries?: number },
): Promise<Execution> {
  mkdirSync(outDir, { recursive: true });
  const reportFile = join(outDir, 'playwright-report.json');
  const logFile = join(outDir, 'playwright.log');
  const env = {
    ...process.env,
    ATF_OUTPUT_DIR: join(outDir, 'artifacts'),
    ATF_JSON_REPORT: reportFile,
    ATF_BASE_URL: baseURL || '',
    ATF_RETRIES: String(retries),
    FORCE_COLOR: '0',
  };
  const args = [playwrightCli(), 'test', rel(agent.testsDir), '--config', 'playwright.config.ts'];
  const { code, output, timedOut } = await run(process.execPath, args, { cwd: ROOT, env, timeoutMs });
  writeFileSync(logFile, output);

  const report = readJson<any>(reportFile);
  if (!report) {
    return { ok: false, tests: [], reportFile, logFile, exitCode: code, error: timedOut ? 'Playwright timed out' : `Playwright produced no report (exit ${code})` };
  }
  // Playwright reports files relative to its test folder; ATF uses paths relative to the repository.
  const testRoot: string = report.config?.rootDir || join(ROOT, 'agents');
  const tests = flatten(report).map((t) => ({ ...t, file: rel(isAbsolute(t.file) ? t.file : join(testRoot, t.file)) }));
  const loadErrors: string[] = (report.errors || []).map((e: any) => e.message || String(e));
  return { ok: loadErrors.length === 0, tests, reportFile, logFile, error: loadErrors.join('\n') || null, exitCode: code };
}

function flatten(report: any): TestResult[] {
  const out: TestResult[] = [];
  const visit = (suite: any, file?: string): void => {
    const f = suite.file || file;
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        const results = t.results || [];
        const last = results[results.length - 1] || {};
        // Playwright marks a test that failed and then passed on a retry as "flaky".
        const status = t.status === 'flaky' ? 'flaky' : last.status || (t.status === 'skipped' ? 'skipped' : 'unknown');
        const firstError = (results.find((r: any) => r.status !== 'passed')?.errors || []);
        const error = (status === 'flaky' ? firstError : last.errors || []).map((e: any) => stripAnsi(e.message || '')).join('\n') || null;
        const evidence = (last.attachments || [])
          .filter((a: any) => a.path)
          .map((a: any) => ({ name: a.name, path: isAbsolute(a.path) ? rel(a.path) : a.path }));
        out.push({
          title: spec.title,
          file: f,
          line: spec.line,
          tags: (spec.tags || []).map((x: string) => (x.startsWith('@') ? x.slice(1) : x)),
          status,
          error,
          duration: last.duration || 0,
          evidence,
        });
      }
    }
    for (const s of suite.suites || []) visit(s, f);
  };
  for (const s of report.suites || []) visit(s);
  return out;
}

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  shell?: boolean;
}

export interface RunOutput {
  code: number | null;
  output: string;
  timedOut: boolean;
  spawnError?: NodeJS.ErrnoException;
}

export function run(cmd: string, args: string[], { cwd, env, timeoutMs = 600_000, input, shell = false }: RunOptions = {}): Promise<RunOutput> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd, env, shell, windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, output: String(e), timedOut, spawnError: e as NodeJS.ErrnoException });
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout?.on('data', (d) => (output += d));
    child.stderr?.on('data', (d) => (output += d));
    if (input != null) child.stdin?.write(input);
    child.stdin?.end();
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, output: output + String(e), timedOut, spawnError: e }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output, timedOut }); });
  });
}

export const hasAutomation = (agent: Agent): boolean => existsSync(agent.testsDir);

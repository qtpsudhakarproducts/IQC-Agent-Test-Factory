// Run history: one JSON line per test result, appended after every run (and by "atf merge" in CI).
// It feeds flaky-test rates, shard balancing (durations) and the dashboard. The default store is a
// folder of JSONL files (keep it as a CI cache or artifact); the interface is small on purpose so a
// database can stand behind it later.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './util';
import type { AgentResult, AtfConfig, RunSummary } from './types';

export interface TestRecord {
  run: string;
  at: string;
  agent: string;
  team: string;
  test: string;
  status: string;
  duration: number;
  signature?: string;
  classification?: string;
}

export interface RunRecord {
  run: string;
  at: string;
  outcome: string;
  duration_ms: number;
  branch?: string;
  cost_usd: number;
  sessions: number;
  agents: { id: string; team: string; status: string | null; criteria: Record<string, string>; duration_ms?: number; cost_usd: number; sessions: number }[];
}

const dirOf = (config: AtfConfig): string => join(config.root || ROOT, config.history.path);

export function appendHistory(config: AtfConfig, summary: RunSummary, results: AgentResult[], teams: Record<string, string>): void {
  const dir = dirOf(config);
  mkdirSync(dir, { recursive: true });
  const at = summary.completed_at;
  const tests: string[] = [];
  const agents: RunRecord['agents'] = [];
  for (const r of results) {
    const team = teams[r.agent_id] || 'unowned';
    const failures = new Map((r.failures || []).map((f) => [f.test, f]));
    for (const t of r.execution?.tests || []) {
      const f = failures.get(t.title);
      tests.push(JSON.stringify({ run: summary.run_id, at, agent: r.agent_id, team, test: t.title, status: t.status, duration: t.duration, signature: f?.signature, classification: f?.classification } satisfies TestRecord));
    }
    const cost = (r.sessions || []).reduce((s, x) => s + (x.usage?.cost_usd || 0), 0);
    agents.push({ id: r.agent_id, team, status: r.status, criteria: Object.fromEntries((r.criteria || []).map((c) => [c.id, c.status])), duration_ms: r.duration_ms, cost_usd: cost, sessions: (r.sessions || []).length });
  }
  if (tests.length) appendFileSync(join(dir, 'tests.jsonl'), tests.join('\n') + '\n');
  const run: RunRecord = { run: summary.run_id, at, outcome: summary.outcome, duration_ms: summary.duration_ms, branch: summary.branch, cost_usd: summary.cost?.usd || 0, sessions: summary.cost?.sessions || 0, agents };
  appendFileSync(join(dir, 'runs.jsonl'), JSON.stringify(run) + '\n');
}

function readLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as T; } catch { return null; } }).filter(Boolean) as T[];
}

export const readTests = (config: AtfConfig): TestRecord[] => readLines<TestRecord>(join(dirOf(config), 'tests.jsonl'));
export const readRuns = (config: AtfConfig): RunRecord[] => readLines<RunRecord>(join(dirOf(config), 'runs.jsonl'));
export const hasHistory = (config: AtfConfig): boolean => existsSync(dirOf(config)) && readdirSync(dirOf(config)).length > 0;

/** Flaky rate per agent+test over the last `window` runs of that test: flaky results / runs. */
export function flakyRates(config: AtfConfig): Map<string, { agent: string; test: string; rate: number; runs: number; flaky: number }> {
  const byTest = new Map<string, TestRecord[]>();
  for (const t of readTests(config)) {
    const k = `${t.agent}::${t.test}`;
    byTest.set(k, [...(byTest.get(k) || []), t]);
  }
  const out = new Map<string, { agent: string; test: string; rate: number; runs: number; flaky: number }>();
  for (const [k, list] of byTest) {
    const recent = list.slice(-config.flaky.window);
    const flaky = recent.filter((t) => t.status === 'flaky').length;
    out.set(k, { agent: recent[0].agent, test: recent[0].test, rate: recent.length ? flaky / recent.length : 0, runs: recent.length, flaky });
  }
  return out;
}

/** Average agent duration from history, for balancing shards. */
export function agentDurations(config: AtfConfig): Map<string, number> {
  const sums = new Map<string, { total: number; n: number }>();
  for (const r of readRuns(config).slice(-50)) {
    for (const a of r.agents) {
      if (!a.duration_ms) continue;
      const s = sums.get(a.id) || { total: 0, n: 0 };
      sums.set(a.id, { total: s.total + a.duration_ms, n: s.n + 1 });
    }
  }
  return new Map([...sums].map(([id, s]) => [id, s.total / s.n]));
}

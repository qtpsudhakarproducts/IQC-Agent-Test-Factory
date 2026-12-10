// Merges shard runs (in CI, one per machine) into one run: one summary, one report, failure
// clusters and bug drafts across every shard, and one history entry.
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, newRunId, readJson, writeJson } from './util';
import { summarize, summarizeClusters } from './scheduler';
import { writeReports } from './report';
import { draftBugs, writeBugDrafts } from './bugs';
import { appendHistory } from './history';
import { writeFileSync } from 'node:fs';
import type { Agent, AgentResult, AtfConfig, RunSummary } from './types';

export function mergeRuns(dirs: string[], config: AtfConfig, agents: Agent[], { history = false } = {}): { runDir: string; summary: RunSummary; results: AgentResult[] } {
  const runDirs = dirs.filter((d) => existsSync(join(d, 'summary.json')));
  if (!runDirs.length) throw new Error(`No run folders with a summary.json in: ${dirs.join(', ')}`);
  const summaries = runDirs.map((d) => readJson<RunSummary>(join(d, 'summary.json'))!);
  const results = new Map<string, AgentResult>();
  for (const d of runDirs) {
    for (const name of readdirSync(d)) {
      const f = join(d, name, 'result.json');
      if (statSync(join(d, name)).isDirectory() && existsSync(f)) results.set(name, readJson<AgentResult>(f)!);
    }
  }
  const ordered = [...results.values()].sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  const runId = newRunId() + '-merged';
  const runDir = join(ROOT, '.atf', 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const started = new Date(Math.min(...summaries.map((s) => Date.parse(s.started_at))));
  const summary = summarize({ runId, started, ordered, providerName: summaries[0].provider, concurrency: summaries[0].concurrency, config });
  summary.duration_ms = Math.max(...summaries.map((s) => Date.parse(s.completed_at))) - started.getTime();
  summary.branch = summaries[0].branch;
  summary.clusters = summarizeClusters(ordered, summaries.flatMap((s) => (s.clusters || []).map((c) => ({ ...c, verdict: c.classification.replace(/ \(resolved by repair\)$/, '') }))));
  summary.flaky = summaries.flatMap((s) => s.flaky || []);
  const cost = { usd: 0, sessions: 0, denied: 0, by_team: {} as Record<string, { usd: number; sessions: number }> };
  for (const s of summaries) {
    if (!s.cost) continue;
    cost.usd += s.cost.usd; cost.sessions += s.cost.sessions; cost.denied += s.cost.denied;
    for (const [t, v] of Object.entries(s.cost.by_team)) { const c = (cost.by_team[t] ||= { usd: 0, sessions: 0 }); c.usd += v.usd; c.sessions += v.sessions; }
  }
  summary.cost = cost;
  const reasons: Record<string, string[]> = {};
  const skipped: Record<string, string> = {};
  for (const s of summaries) { Object.assign(reasons, s.selection?.reasons || {}); Object.assign(skipped, s.selection?.skipped || {}); }
  if (summaries.some((s) => s.selection)) summary.selection = { mode: summaries[0].selection!.mode, base: summaries[0].selection!.base, reasons, skipped };
  summary.proposals = summaries.find((s) => s.proposals?.length)?.proposals;
  for (const r of ordered) writeJson(join(runDir, r.agent_id, 'result.json'), r);
  if (config.bugs.draft) {
    const specOf: Record<string, string> = {};
    for (const a of agents) for (const c of a.criteria) specOf[c.id] = c.text;
    summary.bugs = writeBugDrafts(runDir, draftBugs(ordered, specOf));
  }
  writeJson(join(runDir, 'summary.json'), { ...summary, merged_from: summaries.map((s) => s.run_id) });
  writeReports(runDir, summary, ordered);
  writeFileSync(join(ROOT, '.atf', 'latest'), runId);
  if (history) appendHistory(config, summary, ordered, Object.fromEntries(agents.map((a) => [a.id, a.def.ownership.team || 'unowned'])));
  return { runDir, summary, results: ordered };
}

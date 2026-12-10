// Orchestrator and scheduler.
//   1. Starts the environment (global setup).
//   2. Runs agents in parallel worker processes within the concurrency limit; dependents start
//      when their dependencies have been evaluated and are fine.
//   3. Grants AI sessions against the budget (and the write lock with isolation: lock).
//   4. Triage barrier: when every agent is evaluated, clusters the fresh failures of all agents by
//      signature and asks one agent per cluster to investigate; the verdict goes to every member.
//   5. Finalizes every agent, then writes the summary, report, bug drafts, history and PRs.
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, newRunId, parseDuration, rel, sleep, writeJson } from './util';
import { writeReports } from './report';
import { collectProposals } from './proposals';
import { clusterId } from './signature';
import { Budget, currentBranch } from './governance';
import { draftBugs, fileToJira, writeBugDrafts } from './bugs';
import { appendHistory, flakyRates } from './history';
import { openPullRequests } from './github';
import { specPath } from './specsources';
import type {
  Agent, AgentResult, AgentStatus, AtfConfig, AtfEvent, ClusterVerdict, FreshFailure, FromWorker, ProviderName, RunSummary, ToWorker,
} from './types';

const WORKER = new URL('./worker.ts', import.meta.url);
// A dependency must be evaluated as one of these for the agents that need it to start.
const DEPENDENCY_OK = new Set<string | null>(['passed', 'inconclusive']);

export interface RunOptions {
  config: AtfConfig;
  agents: Agent[];
  selected: Agent[];
  providerName: ProviderName;
  concurrency: number;
  onEvent?: (event: AtfEvent) => void;
  selection?: RunSummary['selection'];
  shard?: { index: number; total: number };
  history?: boolean;
}

export async function runAgents(opts: RunOptions): Promise<{ runId: string; runDir: string; summary: RunSummary; results: AgentResult[] }> {
  const { config, agents, selected, providerName, concurrency, onEvent = () => {} } = opts;
  const runId = newRunId() + (opts.shard ? `-s${opts.shard.index}of${opts.shard.total}` : '');
  const runDir = join(ROOT, '.atf', 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(ROOT, '.atf', 'latest'), runId);
  const eventsFile = join(runDir, 'events.jsonl');
  const record = (event: AtfEvent): void => { appendFileSync(eventsFile, JSON.stringify(event) + '\n'); onEvent(event); };
  const branch = currentBranch();
  const budget = new Budget(config);

  // Keep a copy of every spec this run is judged against.
  for (const a of selected) {
    const src = specPath(a.def.acceptance_criteria.source);
    const to = join(runDir, 'specs', a.def.acceptance_criteria.source.replace(/[^A-Za-z0-9._-]/g, '_'));
    if (existsSync(src) && !existsSync(to)) { mkdirSync(join(runDir, 'specs'), { recursive: true }); copyFileSync(src, to); }
  }

  const started = new Date();
  const env = await startEnvironment(config, record);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const isSelected = (id: string) => selected.some((s) => s.id === id);
  const queue = selected.map((a) => a.id);
  for (const id of queue) record({ at: new Date().toISOString(), agent: id, state: 'queued' });

  const results = new Map<string, AgentResult>();
  const evaluated = new Map<string, { fresh: FreshFailure[]; prelim: AgentStatus; canInvestigate: boolean; child: ChildProcess }>();
  const investigated = new Map<string, Record<string, { classification: any; reason: string }>>();
  const clusterAnswers = new Map<string, { classification: any; reason: string }>();
  const workers = new Map<string, ChildProcess>();
  const running = new Set<string>(); // started and not yet evaluated (holds a concurrency slot)
  const tell = (child: ChildProcess, msg: ToWorker): void => { if (child.connected) child.send(msg); };

  // One lock for every write to the repository, and for AI sessions with isolation: lock.
  const lockQueue: { child: ChildProcess; kind: 'lock' | 'session' }[] = [];
  let lockHolder: ChildProcess | null = null;
  const grantLock = () => {
    if (lockHolder || !lockQueue.length) return;
    const nextUp = lockQueue.shift()!;
    lockHolder = nextUp.child;
    tell(nextUp.child, nextUp.kind === 'lock' ? { type: 'lock-granted' } : { type: 'session-grant', ok: true });
  };
  const release = (child: ChildProcess) => { if (lockHolder === child) { lockHolder = null; grantLock(); } };

  let triageStarted = false;
  let finish!: () => void;
  const allDone = new Promise<void>((r) => (finish = r));

  const statusOf = (id: string): string | null | undefined => evaluated.get(id)?.prelim ?? results.get(id)?.status;

  const tick = (): void => {
    for (const id of [...queue]) {
      const deps = byId.get(id)!.def.dependencies.filter(isSelected);
      const bad = deps.find((d) => statusOf(d) !== undefined && !DEPENDENCY_OK.has(statusOf(d)!));
      if (bad) {
        queue.splice(queue.indexOf(id), 1);
        const r: AgentResult = { run_id: runId, agent_id: id, name: byId.get(id)!.def.name, status: 'blocked', blocked_reason: `dependency ${bad} ended ${statusOf(bad)}`, criteria: [], failures: [], warnings: [] };
        results.set(id, r);
        writeJson(join(runDir, id, 'result.json'), r);
        record({ at: new Date().toISOString(), agent: id, state: 'completed', status: 'blocked', reason: r.blocked_reason });
      }
    }
    for (const id of [...queue]) {
      if (running.size >= concurrency) break;
      const deps = byId.get(id)!.def.dependencies.filter(isSelected);
      if (!deps.every((d) => statusOf(d) !== undefined)) continue;
      queue.splice(queue.indexOf(id), 1);
      start(id);
    }
    if (!triageStarted && !queue.length && !running.size) { triageStarted = true; void triage(); }
    if (triageStarted && results.size === selected.length) finish();
  };

  const start = (id: string): void => {
    const child = fork(WORKER, [], { cwd: ROOT, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    workers.set(id, child);
    running.add(id);
    let stderr = '';
    child.stderr?.on('data', (d) => (stderr += d));
    child.stdout?.on('data', () => {});
    child.on('message', (raw) => {
      const msg = raw as FromWorker;
      switch (msg.type) {
        case 'event': record({ ...msg.event, worker: child.pid }); break;
        case 'lock-request': lockQueue.push({ child, kind: 'lock' }); grantLock(); break;
        case 'lock-release': release(child); break;
        case 'session-request': {
          const ok = budget.request(msg.team || 'unowned');
          if (!ok.ok) { tell(child, { type: 'session-grant', ok: false, reason: ok.reason }); break; }
          if (config.isolation === 'lock') { lockQueue.push({ child, kind: 'session' }); grantLock(); }
          else tell(child, { type: 'session-grant', ok: true });
          break;
        }
        case 'session-done': budget.spend(byId.get(id)!.def.ownership.team || 'unowned', msg.cost_usd || 0); if (config.isolation === 'lock') release(child); break;
        case 'evaluated': evaluated.set(id, { fresh: msg.fresh, prelim: msg.prelim, canInvestigate: msg.canInvestigate, child }); running.delete(id); tick(); break;
        case 'investigated': investigated.set(id, msg.verdicts); for (const [cid, v] of Object.entries(msg.clusters || {})) clusterAnswers.set(cid, v); onInvestigated(); break;
        case 'result': results.set(id, msg.result); writeJson(join(runDir, id, 'result.json'), msg.result); break;
      }
    });
    child.on('exit', (code) => {
      release(child);
      running.delete(id);
      if (!results.has(id)) {
        const r: AgentResult = { run_id: runId, agent_id: id, name: byId.get(id)!.def.name, status: 'error', error: `worker exited with code ${code}\n${stderr.slice(-2000)}`, criteria: [], failures: [], warnings: [] };
        results.set(id, r);
        record({ at: new Date().toISOString(), agent: id, state: 'completed', status: 'error' });
      }
      evaluated.delete(id);
      if (pendingInvestigations.has(id)) { pendingInvestigations.delete(id); onInvestigated(); }
      tick();
    });
    tell(child, { type: 'start', agentId: id, runId, runDir, providerName, baseURL: config.environment?.url, branch });
  };

  // --- Triage: cluster across agents, investigate once per cluster, propagate verdicts ----------
  type Cluster = { id: string; signature: string; members: FreshFailure[]; representative?: string; key?: string; verdict?: string };
  let clusters: Cluster[] = [];
  const pendingInvestigations = new Set<string>();

  async function triage(): Promise<void> {
    const waiting = [...evaluated.keys()].filter((id) => !results.has(id));
    const all = waiting.flatMap((id) => evaluated.get(id)!.fresh);
    const bySig = new Map<string, FreshFailure[]>();
    for (const f of all) {
      const key = config.triage.cluster ? f.signature : `${f.agent}|${f.test}|${f.signature}`;
      bySig.set(key, [...(bySig.get(key) || []), f]);
    }
    clusters = [...bySig].map(([key, members]) => ({ id: clusterId(members[0].signature), signature: members[0].signature, members, key }));
    // One representative per cluster: the agent with the most members that may investigate.
    for (const c of clusters) {
      const counts = new Map<string, number>();
      for (const m of c.members) if (evaluated.get(m.agent)?.canInvestigate) counts.set(m.agent, (counts.get(m.agent) || 0) + 1);
      c.representative = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    }
    if (clusters.length) record({ at: new Date().toISOString(), agent: null, state: 'triage', detail: `${all.length} fresh failure(s) in ${clusters.length} cluster(s)`, clusters: clusters.map((c) => ({ id: c.id, signature: c.signature, tests: c.members.length, agents: [...new Set(c.members.map((m) => m.agent))], representative: c.representative })) });
    const byRep = new Map<string, Cluster[]>();
    for (const c of clusters) if (c.representative) byRep.set(c.representative, [...(byRep.get(c.representative) || []), c]);
    for (const [rep, list] of byRep) {
      const ev = evaluated.get(rep);
      if (!ev) continue;
      pendingInvestigations.add(rep);
      tell(ev.child, { type: 'investigate', clusters: list.map((c) => ({ id: c.id, signature: c.signature, members: c.members })) });
    }
    onInvestigated();
  }

  function onInvestigated(): void {
    for (const id of investigated.keys()) pendingInvestigations.delete(id);
    if (!triageStarted || pendingInvestigations.size) return;
    // Every investigation is in: build each agent's verdicts and finalize everyone still waiting.
    const verdictsFor = new Map<string, Record<string, ClusterVerdict>>();
    for (const c of clusters) {
      if (!c.representative) continue;
      const repVerdicts = investigated.get(c.representative) || {};
      const own = c.members.filter((m) => m.agent === c.representative).map((m) => repVerdicts[m.test]).filter(Boolean);
      const answer = clusterAnswers.get(c.id);
      if (!own.length && !answer) continue;
      // The agent's verdict for the whole cluster wins; otherwise the majority of its per-test verdicts.
      const tally = new Map<string, number>();
      for (const v of own) tally.set(v.classification, (tally.get(v.classification) || 0) + 1);
      const winner = answer?.classification || [...tally].sort((a, b) => b[1] - a[1])[0][0];
      c.verdict = winner;
      const reason = answer?.reason || own.find((v) => v.classification === winner)!.reason;
      for (const m of c.members) {
        const map = verdictsFor.get(m.agent) || {};
        const v = m.agent === c.representative ? repVerdicts[m.test] : undefined;
        map[m.test] = { classification: (v?.classification || winner) as ClusterVerdict['classification'], reason: v?.reason || reason, cluster: c.id, representative: c.representative };
        verdictsFor.set(m.agent, map);
      }
    }
    for (const [id, ev] of evaluated) if (!results.has(id)) tell(ev.child, { type: 'finalize', verdicts: verdictsFor.get(id) || {} });
    // Results arrive through the workers' "result" messages; their exit calls tick().
  }

  tick();
  await allDone;
  await env.stop();

  // --- After the run ------------------------------------------------------------------------------
  const ordered = selected.map((a) => results.get(a.id)!);
  const summary = summarize({ runId, started, ordered, providerName, concurrency, config });
  summary.branch = branch;
  summary.selection = opts.selection;
  summary.shard = opts.shard;
  summary.proposals = collectProposals(agents);
  summary.cost = { usd: budget.usd, sessions: budget.sessions, by_team: budget.byTeam, denied: budget.denied };
  summary.clusters = summarizeClusters(ordered, clusters);

  const rates = flakyRates(config);
  summary.flaky = ordered.flatMap((r) => (r.flaky || []).map((t) => ({ agent: r.agent_id, test: t, rate: rates.get(`${r.agent_id}::${t}`)?.rate })));

  if (config.bugs.draft) {
    const specOf: Record<string, string> = {};
    for (const a of selected) for (const c of a.criteria) specOf[c.id] = c.text;
    const drafts = draftBugs(ordered, specOf);
    if (config.bugs.file === 'jira' && drafts.length) {
      const { errors } = await fileToJira(drafts, config);
      for (const e of errors) record({ at: new Date().toISOString(), agent: null, state: 'bugs', detail: e });
    }
    summary.bugs = writeBugDrafts(runDir, drafts);
  }

  if (config.output.mode === 'pull-request') {
    const dirs = Object.fromEntries(selected.map((a) => [a.id, a.relDir]));
    const prs = await openPullRequests(ordered, dirs, config, runId);
    writeJson(join(runDir, 'pull-requests.json'), prs);
    for (const p of prs) record({ at: new Date().toISOString(), agent: p.agent, state: 'pull-request', detail: p.url || p.error || p.branch });
  }

  writeJson(join(runDir, 'summary.json'), summary);
  writeReports(runDir, summary, ordered);
  if (opts.history !== false) appendHistory(config, summary, ordered, Object.fromEntries(agents.map((a) => [a.id, a.def.ownership.team || 'unowned'])));
  return { runId, runDir, summary, results: ordered };
}

export function summarizeClusters(
  results: AgentResult[],
  triage: { id: string; signature: string; representative?: string; verdict?: string; members?: FreshFailure[]; agents?: string[]; tests?: number }[] = [],
): NonNullable<RunSummary['clusters']> {
  // Start from the clusters triage formed (before any repair), then add failures that only appeared
  // after a repair. A cluster with no failures left was resolved by the repair.
  const out = new Map<string, NonNullable<RunSummary['clusters']>[number] & { classes: Map<string, number> }>();
  for (const c of triage) {
    out.set(c.signature, {
      id: c.id, signature: c.signature, representative: c.representative,
      agents: c.members ? [...new Set(c.members.map((m) => m.agent))] : c.agents || [],
      tests: c.members ? c.members.length : c.tests || 0,
      classification: c.verdict || '', classes: new Map(),
    });
  }
  for (const r of results) for (const f of r.failures || []) {
    if (!f.signature) continue;
    const e = out.get(f.signature) || { id: clusterId(f.signature), signature: f.signature, agents: [], tests: 0, classification: '', classes: new Map<string, number>() };
    if (!e.agents.includes(r.agent_id)) e.agents.push(r.agent_id);
    if (!triage.some((t) => t.signature === f.signature)) e.tests++;
    e.classes.set(f.classification, (e.classes.get(f.classification) || 0) + 1);
    out.set(f.signature, e);
  }
  return [...out.values()].map(({ classes, ...c }) => ({
    ...c,
    classification: classes.size ? [...classes].sort((a, b) => b[1] - a[1])[0][0] : c.classification ? `${c.classification} (resolved by repair)` : 'resolved',
  }));
}

export function summarize({ runId, started, ordered, providerName, concurrency, config }: {
  runId: string; started: Date; ordered: AgentResult[]; providerName: string; concurrency: number; config: AtfConfig;
}): RunSummary {
  const counts: Record<string, number> = {};
  for (const r of ordered) counts[String(r.status)] = (counts[String(r.status)] || 0) + 1;
  const failOn = new Set<string | null>(config.pipeline.fail_on);
  return {
    run_id: runId,
    framework_version: '0.2.0',
    started_at: started.toISOString(),
    completed_at: new Date().toISOString(),
    duration_ms: Date.now() - started.getTime(),
    provider: providerName,
    concurrency,
    agents: ordered.map((r) => ({ id: r.agent_id, version: r.agent_version, status: r.status, path: r.path, duration_ms: r.duration_ms })),
    counts,
    outcome: ordered.some((r) => failOn.has(r.status)) ? 'failed' : 'passed',
  };
}

// --- Environment (global setup / teardown) -----------------------------------------------------

async function isUp(url: string): Promise<boolean> {
  try { const r = await fetch(url); return r.status < 500; } catch { return false; }
}

async function startEnvironment(config: AtfConfig, record: (e: AtfEvent) => void): Promise<{ stop: () => Promise<void> }> {
  const env = config.environment;
  if (!env?.url) return { stop: async () => {} };
  if (await isUp(env.url)) {
    record({ at: new Date().toISOString(), agent: null, state: 'environment', detail: `reusing ${env.url}` });
    return { stop: async () => {} };
  }
  const child = spawn(env.start, { cwd: ROOT, shell: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  const deadline = Date.now() + parseDuration(env.ready_timeout, 20_000);
  while (!(await isUp(env.url))) {
    if (Date.now() > deadline) throw new Error(`Environment did not start: ${env.start} (waited for ${env.url})`);
    await sleep(200);
  }
  record({ at: new Date().toISOString(), agent: null, state: 'environment', detail: `started ${env.start} at ${env.url}` });
  return {
    stop: async () => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else process.kill(-(child.pid as number), 'SIGTERM');
      } catch { /* already gone */ }
    },
  };
}

export const relFromRoot = rel;

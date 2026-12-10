// Orchestrator and scheduler: starts the environment, runs agents in parallel worker processes
// within the concurrency limit, respects dependencies, hands out the repository write lock,
// records every event and aggregates the results.
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, newRunId, parseDuration, sleep, writeJson } from './util';
import { writeReports } from './report';
import { collectProposals } from './proposals';
import type { Agent, AgentResult, AtfConfig, AtfEvent, FromWorker, ProviderName, RunSummary, ToWorker } from './types';

const WORKER = new URL('./worker.ts', import.meta.url);
// A dependency must end in one of these states for the agents that need it to start.
const DEPENDENCY_OK = new Set<string | null>(['passed', 'inconclusive']);

export interface RunOptions {
  config: AtfConfig;
  agents: Agent[];
  selected: Agent[];
  providerName: ProviderName;
  concurrency: number;
  onEvent?: (event: AtfEvent) => void;
}

export async function runAgents({ config, agents, selected, providerName, concurrency, onEvent = () => {} }: RunOptions): Promise<{ runId: string; runDir: string; summary: RunSummary; results: AgentResult[] }> {
  const runId = newRunId();
  const runDir = join(ROOT, '.atf', 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(ROOT, '.atf', 'latest'), runId);
  const eventsFile = join(runDir, 'events.jsonl');
  const record = (event: AtfEvent): void => { appendFileSync(eventsFile, JSON.stringify(event) + '\n'); onEvent(event); };

  const started = new Date();
  const env = await startEnvironment(config, record);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const queue = selected.map((a) => a.id);
  for (const id of queue) record({ at: new Date().toISOString(), agent: id, state: 'queued' });

  const results = new Map<string, AgentResult>();
  const running = new Set<string>();
  const lockQueue: ChildProcess[] = [];
  let lockHolder: ChildProcess | null = null;
  const tell = (child: ChildProcess, msg: ToWorker): void => { child.send(msg); };
  const grantLock = () => {
    if (lockHolder || !lockQueue.length) return;
    lockHolder = lockQueue.shift()!;
    tell(lockHolder, { type: 'lock-granted' });
  };

  await new Promise<void>((resolveAll) => {
    const tick = (): void => {
      // Block agents whose dependencies ended badly (or were not selected and have no result).
      for (const id of [...queue]) {
        const deps = byId.get(id)!.def.dependencies.filter((d) => selected.some((s) => s.id === d));
        const bad = deps.find((d) => results.has(d) && !DEPENDENCY_OK.has(results.get(d)!.status));
        if (bad) {
          queue.splice(queue.indexOf(id), 1);
          const r: AgentResult = { run_id: runId, agent_id: id, name: byId.get(id)!.def.name, status: 'blocked', blocked_reason: `dependency ${bad} ended ${results.get(bad)!.status}`, criteria: [], failures: [], warnings: [] };
          results.set(id, r);
          writeJson(join(runDir, id, 'result.json'), r);
          record({ at: new Date().toISOString(), agent: id, state: 'completed', status: 'blocked', reason: r.blocked_reason });
        }
      }
      // Start every ready agent while there is capacity.
      for (const id of [...queue]) {
        if (running.size >= concurrency) break;
        const deps = byId.get(id)!.def.dependencies.filter((d) => selected.some((s) => s.id === d));
        if (!deps.every((d) => results.has(d))) continue;
        queue.splice(queue.indexOf(id), 1);
        start(id);
      }
      if (!queue.length && !running.size) resolveAll();
    };

    const start = (id: string): void => {
      // Each agent runs in its own Node process (the worker), loaded through tsx.
      const child = fork(WORKER, [], { cwd: ROOT, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      running.add(id);
      let stderr = '';
      child.stderr?.on('data', (d) => (stderr += d));
      child.stdout?.on('data', () => {});
      child.on('message', (raw) => {
        const msg = raw as FromWorker;
        if (msg.type === 'event') record({ ...msg.event, worker: child.pid });
        if (msg.type === 'lock-request') { lockQueue.push(child); grantLock(); }
        if (msg.type === 'lock-release') { if (lockHolder === child) lockHolder = null; grantLock(); }
        if (msg.type === 'result') { results.set(id, msg.result); child.disconnect(); }
      });
      child.on('exit', (code) => {
        if (lockHolder === child) { lockHolder = null; grantLock(); }
        running.delete(id);
        if (!results.has(id)) {
          const r: AgentResult = { run_id: runId, agent_id: id, name: byId.get(id)!.def.name, status: 'error', error: `worker exited with code ${code}\n${stderr.slice(-2000)}`, criteria: [], failures: [], warnings: [] };
          results.set(id, r);
          record({ at: new Date().toISOString(), agent: id, state: 'completed', status: 'error' });
        }
        tick();
      });
      tell(child, { type: 'start', agentId: id, runId, runDir, providerName, baseURL: config.environment?.url });
    };

    tick();
  });

  await env.stop();
  const ordered = selected.map((a) => results.get(a.id)!);
  const summary = summarize({ runId, started, ordered, providerName, concurrency, config });
  summary.proposals = collectProposals(agents);
  writeJson(join(runDir, 'summary.json'), summary);
  writeReports(runDir, summary, ordered);
  return { runId, runDir, summary, results: ordered };
}

function summarize({ runId, started, ordered, providerName, concurrency, config }: {
  runId: string; started: Date; ordered: AgentResult[]; providerName: string; concurrency: number; config: AtfConfig;
}): RunSummary {
  const counts: Record<string, number> = {};
  for (const r of ordered) counts[String(r.status)] = (counts[String(r.status)] || 0) + 1;
  const failOn = new Set<string | null>(config.pipeline.fail_on);
  return {
    run_id: runId,
    framework_version: '0.1.0',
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

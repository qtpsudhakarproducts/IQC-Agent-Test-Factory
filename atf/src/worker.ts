// Agent worker: runs one agent's lifecycle in its own process.
//   initialized → planning → preparing (AI, if needed) → executing (no AI) → evaluating
//   → investigating (AI, if failures) → reporting → completed
// The parent (the scheduler) starts one worker per agent and gives it the repository write lock
// whenever an AI session may change files, so two sessions never edit the repository at once.
import { join } from 'node:path';
import { loadConfig } from './config';
import { discover, planPath, writeLock, fingerprint, automationHash } from './discover';
import { runAgentTests } from './executor';
import { evaluate, checkClaims } from './evaluator';
import { snapshot, diffSnapshot, enforce } from './guards';
import { buildPrompt } from './prompt';
import { runSession } from './providers';
import { classify, reconcile } from './classify';
import type { Task } from './prompt';
import type { SessionOutcome } from './providers';
import type { Agent, AgentResult, Claims, Evaluation, FromWorker, GuardResult, Investigation, ProviderName, TimelineEntry, ToWorker } from './types';
import { parseDuration, readJson, readText, rel, writeJson } from './util';
import { automationFiles } from './discover';

const automationSummary = (agent: Agent, evaluation: Evaluation) => ({
  tests: automationFiles(agent).map((f) => rel(f)),
  coverage: Object.fromEntries(evaluation.criteria.map((c) => [c.id, c.tests.map((t) => t.title)])),
});

const send = (msg: FromWorker): void => { process.send?.(msg); };
const emit = (agentId: string, state: string, data: Record<string, unknown> = {}): void => send({ type: 'event', event: { at: new Date().toISOString(), agent: agentId, state, ...data } });

let lockWaiter: (() => void) | null = null;
process.on('message', (raw) => {
  const msg = raw as ToWorker;
  if (msg.type === 'start') main(msg).catch((e: Error) => {
    send({ type: 'result', result: { run_id: msg.runId, agent_id: msg.agentId, name: msg.agentId, status: 'error', error: e.stack || String(e), criteria: [], failures: [], warnings: [] } });
  });
  if (msg.type === 'lock-granted' && lockWaiter) { lockWaiter(); lockWaiter = null; }
});
const acquireWriteLock = (): Promise<void> => new Promise((resolve) => { lockWaiter = resolve; send({ type: 'lock-request' }); });
const releaseWriteLock = (): void => send({ type: 'lock-release' });

async function main({ agentId, runId, runDir, providerName, baseURL }: Extract<ToWorker, { type: 'start' }>): Promise<void> {
  const config = loadConfig();
  const agent = discover(config).agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`Agent ${agentId} not found`);
  const outDir = join(runDir, agentId);
  const timeoutMs = parseDuration(agent.def.execution.timeout, 600_000);
  const specText = readText(agent.specFile);
  const provider: Exclude<ProviderName, 'none'> | null = providerName && providerName !== 'none' ? providerName : null;
  const providerConfig = provider ? config.providers[provider] || {} : {};
  const started = new Date();
  const timeline: TimelineEntry[] = [];
  const log = (state: string, data: Record<string, unknown> = {}): void => { timeline.push({ at: new Date().toISOString(), state, ...data }); emit(agentId, state, data); };

  const result: AgentResult & Required<Pick<AgentResult, 'automation_change' | 'sessions' | 'unsupported_claims'>> = {
    run_id: runId,
    agent_id: agent.id,
    agent_version: agent.def.version,
    name: agent.def.name,
    started_at: started.toISOString(),
    provider: provider || 'none',
    path: null,
    status: null,
    criteria: [],
    failures: [],
    automation_change: { attempted: false, applied: [], proposed: [], reverted: [] },
    unsupported_claims: [],
    warnings: [],
    sessions: [],
    evaluation: { status: 'pending', evaluator_version: '0.1' },
  };
  const finish = (status: AgentResult['status'], extra: Partial<AgentResult> = {}): void => {
    Object.assign(result, extra, { status, completed_at: new Date().toISOString(), duration_ms: Date.now() - started.getTime(), timeline });
    writeJson(join(outDir, 'result.json'), result);
    log('completed', { status });
    send({ type: 'result', result });
    process.disconnect?.(); // let the worker process exit
  };

  log('initialized', { version: agent.def.version });

  // Planning: decide what the agent has to do before its automation can be trusted.
  const plan = planPath(agent);
  result.path = plan.path;
  log('planning', { ...plan });
  if (plan.unverified) result.warnings.push(`Automation is not verified by ATF: ${plan.reason}. Run "atf approve ${agent.id}" after review.`);

  // Preparing: generate or update the automation through an AI session.
  let claims: Claims | null = null;
  if (plan.path === 'generate' || plan.path === 'update') {
    if (!provider) {
      if (plan.path === 'generate') {
        return finish('blocked', { blocked_reason: 'No internal automation and no provider. Run with --provider claude or --provider copilot.' });
      }
      result.warnings.push(`Automation is stale (${plan.reason}) and no provider is set: running the old tests as they are.`);
      result.path = 'fast (stale)';
    } else {
      const session = await aiSession(plan.path, { reason: plan.reason });
      if (!session.ok) return finish('error', { error: `${provider} session failed: ${session.error}` });
      claims = readJson<Claims>(session.outputFile);
    }
  }

  // Executing: ATF runs the tests itself, with no AI.
  log('executing', { tests_dir: rel(agent.testsDir) });
  let execution = await runAgentTests(agent, { outDir: join(outDir, 'execution-1'), baseURL, timeoutMs });
  log('evaluating', { tests: execution.tests.length });
  let evaluation = evaluate(agent, execution);

  // Investigating: ask the agent about failures (it may repair a locator, never an expectation).
  let investigation: Investigation | null = null;
  const failed = () => execution.tests.filter((t) => t.status !== 'passed' && t.status !== 'skipped');
  if (failed().length && provider && agent.def.policies.investigate_failures) {
    const failures = failed().map((t) => `- "${t.title}" (${t.file}:${t.line})\n  error: ${(t.error || '').split('\n').slice(0, 6).join('\n  ')}\n  evidence: ${t.evidence.map((e) => e.path).join(', ') || 'none'}`).join('\n');
    const session = await aiSession('investigate', { failures });
    if (session.ok) {
      investigation = readJson<Investigation>(session.outputFile);
      if (session.guard.applied.some((p) => p.endsWith('.spec.ts'))) {
        log('executing', { rerun: true, reason: 'the agent repaired a test' });
        execution = await runAgentTests(agent, { outDir: join(outDir, 'execution-2'), baseURL, timeoutMs });
        evaluation = evaluate(agent, execution);
      }
    } else {
      result.warnings.push(`Investigation session failed: ${session.error}`);
    }
  }

  // Classify every remaining failure: ATF's own reading, reconciled with the agent's.
  result.failures = failed().map((t) => {
    const own = classify(t, specText);
    const verdict = investigation?.failures?.find((f) => f.test === t.title);
    return { test: t.title, file: t.file, line: t.line, tags: t.tags, error: (t.error || '').split('\n').slice(0, 8).join('\n'), evidence: t.evidence, ...reconcile(own, verdict) };
  });

  result.criteria = evaluation.criteria;
  result.unsupported_claims = checkClaims(claims, evaluation);
  if (evaluation.untraced.length) result.warnings.push(`Tests that cover none of this agent's criteria: ${evaluation.untraced.join('; ')}`);
  if (execution.error) result.warnings.push(`Playwright: ${execution.error.split('\n')[0]}`);
  result.evaluation = { status: result.unsupported_claims.length ? 'disputed' : 'verified', evaluator_version: '0.1' };
  result.execution = { report: rel(execution.reportFile), log: rel(execution.logFile), tests: execution.tests.map(({ title, status, tags, duration }) => ({ title, status, tags, duration })) };

  // Memory: record the automation as verified for this spec, when policy allows it.
  const changedAutomation = result.automation_change.applied.some((p) => p.endsWith('.spec.ts'));
  if (changedAutomation && agent.def.policies.automation_changes === 'apply' && execution.tests.length && evaluation.status !== 'error') {
    writeLock(agent, { fingerprint: fingerprint(agent), automation: automationHash(agent), verified_at: new Date().toISOString(), verified_by: `atf run ${runId} (${provider})`, ...automationSummary(agent, evaluation) });
    log('learning', { lock: 'updated' });
  }

  log('reporting');
  return finish(evaluation.status);

  // One headless AI session under the repository write lock, followed by the quality gates.
  async function aiSession(task: Task, ctx: { reason?: string; failures?: string }): Promise<SessionOutcome & { guard: GuardResult; outputFile: string }> {
    const agentDef = agent!;
    const sessionDir = join(outDir, `session-${result.sessions.length + 1}-${task}`);
    const outputFile = join(sessionDir, task === 'investigate' ? 'investigation.json' : 'claims.json');
    const prompt = buildPrompt(agentDef, task, { ...ctx, outputFile: rel(outputFile) });
    log('waiting-for-lock', { task });
    await acquireWriteLock();
    try {
      log(task === 'investigate' ? 'investigating' : 'preparing', { task, provider });
      const before = snapshot();
      const session = await runSession({ providerName: provider!, providerConfig, agent: agentDef, prompt, sessionDir, timeoutMs, env: { ATF_AGENT: agentDef.id, ATF_RUN_ID: runId, ATF_OUTPUT_FILE: rel(outputFile) } });
      const changes = diffSnapshot(before);
      const guard = enforce(agentDef, changes, { specText, mode: agentDef.def.policies.automation_changes });
      result.automation_change.attempted = result.automation_change.attempted || changes.length > 0;
      result.automation_change.applied.push(...guard.applied);
      result.automation_change.proposed.push(...guard.proposed);
      result.automation_change.reverted.push(...guard.reverted);
      result.warnings.push(...guard.warnings);
      result.sessions.push({ task, ok: session.ok, error: session.error, transcript: rel(session.transcriptFile), task_file: rel(join(sessionDir, 'task.md')), usage: session.usage, changed: changes.map((c) => `${c.kind} ${c.path}`), reverted: guard.reverted.length });
      for (const r of guard.reverted) log('guard', { reverted: r.path, reasons: r.reasons });
      return { ...session, guard, outputFile };
    } finally {
      releaseWriteLock();
    }
  }
}

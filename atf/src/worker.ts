// Agent worker: runs one agent's lifecycle in its own process.
//
//   initialized → planning → preparing (AI, if needed) → executing (no AI) → evaluating
//     ── reports its fresh failures to the scheduler, which clusters them across all agents ──
//   → investigating (AI, only if this agent represents a cluster) → finalizing → completed
//
// The scheduler grants every AI session (budget, and the write lock with isolation: lock).
// With isolation: sandbox, the session works in a copy of the repository and only the changes
// that pass the quality gates are copied back.
import { join } from 'node:path';
import { existsSync, copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { loadConfig } from './config';
import { discover, planPath, writeLock, fingerprint, automationHash, automationFiles, readMemory, writeMemory } from './discover';
import { runAgentTests } from './executor';
import { evaluate, checkClaims } from './evaluator';
import { snapshot, diffSnapshot, enforce } from './guards';
import { buildPrompt, type Task } from './prompt';
import { runSession, type SessionOutcome } from './providers';
import { classify, reconcile } from './classify';
import { failureSignature, clusterId } from './signature';
import { createSandbox, copyBack, sandboxRoot } from './sandbox';
import { effectivePolicies } from './governance';
import { ROOT, parseDuration, readJson, readText, rel, writeJson } from './util';
import type {
  Agent, AgentResult, Claims, ClusterVerdict, Evaluation, Execution, FreshFailure, FromWorker, GuardResult,
  Investigation, ProviderName, TestResult, TimelineEntry, ToWorker,
} from './types';

const automationSummary = (agent: Agent, evaluation: Evaluation) => ({
  tests: automationFiles(agent).map((f) => rel(f)),
  coverage: Object.fromEntries(evaluation.criteria.map((c) => [c.id, c.tests.map((t) => t.title)])),
});

const send = (msg: FromWorker): void => { process.send?.(msg); };
const emit = (agentId: string, state: string, data: Record<string, unknown> = {}): void =>
  send({ type: 'event', event: { at: new Date().toISOString(), agent: agentId, state, ...data } });

// One waiter per message type: the worker is sequential, so it never waits for two of a kind.
const waiters = new Map<string, (msg: ToWorker) => void>();
const next = <T extends ToWorker['type']>(...types: T[]): Promise<Extract<ToWorker, { type: T }>> =>
  new Promise((resolve) => { for (const t of types) waiters.set(t, (m) => { for (const x of types) waiters.delete(x); resolve(m as Extract<ToWorker, { type: T }>); }); });

process.on('message', (raw) => {
  const msg = raw as ToWorker;
  if (msg.type === 'start') {
    main(msg).catch((e: Error) => {
      send({ type: 'result', result: { run_id: msg.runId, agent_id: msg.agentId, name: msg.agentId, status: 'error', error: e.stack || String(e), criteria: [], failures: [], warnings: [] } });
      process.disconnect?.();
    });
    return;
  }
  waiters.get(msg.type)?.(msg);
});

const acquireWriteLock = async (): Promise<void> => { const p = next('lock-granted'); send({ type: 'lock-request' }); await p; };
const releaseWriteLock = (): void => send({ type: 'lock-release' });

async function main({ agentId, runId, runDir, providerName, baseURL, branch = 'unknown' }: Extract<ToWorker, { type: 'start' }>): Promise<void> {
  const config = loadConfig();
  const agent = discover(config).agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`Agent ${agentId} not found`);
  const outDir = join(runDir, agentId);
  const timeoutMs = parseDuration(agent.def.execution.timeout, 600_000);
  const specText = readText(agent.specFile);
  const provider: Exclude<ProviderName, 'none'> | null = providerName && providerName !== 'none' ? providerName : null;
  const providerConfig = provider ? config.providers[provider] || {} : {};
  const policies = effectivePolicies(agent, config, branch);
  const team = agent.def.ownership.team || 'unowned';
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
    flaky: [],
    notes: [],
    sessions: [],
    evaluation: { status: 'pending', evaluator_version: '0.2' },
  };
  const finish = (status: AgentResult['status'], extra: Partial<AgentResult> = {}): void => {
    Object.assign(result, extra, { status, completed_at: new Date().toISOString(), duration_ms: Date.now() - started.getTime(), timeline });
    writeJson(join(outDir, 'result.json'), result);
    log('completed', { status });
    send({ type: 'result', result });
    process.disconnect?.(); // let the worker process exit
  };

  log('initialized', { version: agent.def.version, branch, policies });
  if (policies.rule) log('policy', { branch, rule: policies.rule, automation_changes: policies.automation_changes, investigate_failures: policies.investigate_failures });

  // Planning: decide what the agent has to do before its automation can be trusted.
  const plan = planPath(agent);
  result.path = plan.path;
  log('planning', { ...plan });
  if (plan.unverified) result.warnings.push(`Automation is not verified by ATF: ${plan.reason}. Run "atf approve ${agent.id}" after review.`);

  // Preparing: generate or update the automation through an AI session.
  let claims: Claims | null = null;
  let preparedCleanly = false; // the generate/update session ran and the gates reverted none of it
  if (plan.path === 'generate' || plan.path === 'update') {
    const session = provider ? await aiSession(plan.path, { reason: plan.reason }) : null;
    if (session?.denied) result.warnings.push(`No ${plan.path} session: ${session.denied}`);
    if (!session || session.denied) {
      if (plan.path === 'generate') {
        return finish('blocked', { blocked_reason: provider ? `No internal automation, and the AI session was refused: ${session?.denied}` : 'No internal automation and no provider. Run with --provider claude or --provider copilot.' });
      }
      result.warnings.push(`Automation is stale (${plan.reason}): running the old tests as they are.`);
      result.path = 'fast (stale)';
    } else {
      if (!session.ok) return finish('error', { error: `${provider} session failed: ${session.error}` });
      claims = readJson<Claims>(session.outputFile);
      if (claims?.notes) result.notes!.push({ session: plan.path, text: claims.notes });
      preparedCleanly = session.guard.reverted.length === 0;
    }
  }

  // Executing: ATF runs the tests itself, with no AI. Failed tests are retried to tell flaky from broken.
  log('executing', { tests_dir: rel(agent.testsDir), retries: config.flaky.retries });
  let execution: Execution = await runAgentTests(agent, { outDir: join(outDir, 'execution-1'), baseURL, timeoutMs, retries: config.flaky.retries });
  let evaluation = evaluate(agent, execution, config.flaky.counts_as);
  log('evaluating', { tests: execution.tests.length, status: evaluation.status });

  // Memory: failures already classified as product defects (same expected and received values)
  // need no AI again.
  const memory = readMemory(agent);
  const failed = (): TestResult[] => execution.tests.filter((t) => !['passed', 'skipped', 'flaky'].includes(t.status));
  const known = (t: TestResult) => {
    const own = classify(t, specText);
    return memory.known_defects.find((k) => k.test === t.title && k.expected === own.expected && k.received === own.received);
  };
  const fresh: FreshFailure[] = failed().filter((t) => !known(t)).map((t) => ({
    agent: agent.id, test: t.title, file: t.file, line: t.line, error: (t.error || '').split('\n').slice(0, 12).join('\n'),
    signature: failureSignature(t), evidence: t.evidence, atf: classify(t, specText),
  }));
  if (failed().length && !fresh.length) log('triage', { skipped: true, reason: 'every failure is a known product defect (memory)' });

  // Hand the fresh failures to the scheduler, which clusters them across agents. It answers with
  // "investigate" when this agent represents a cluster, then with "finalize" and every verdict.
  const canInvestigate = Boolean(provider) && policies.investigate_failures;
  send({ type: 'evaluated', agent: agent.id, fresh, prelim: evaluation.status, canInvestigate });
  let msg = await next('investigate', 'finalize');
  let repaired = false;
  if (msg.type === 'investigate') {
    const mine = msg.clusters.flatMap((c) => c.members.filter((m) => m.agent === agent.id).map((m) => ({ ...m, cluster: c.id })));
    const others = msg.clusters.flatMap((c) => c.members.filter((m) => m.agent !== agent.id).map((m) => ({ ...m, cluster: c.id })));
    const failures = mine.map((m) => `- "${m.test}" (${m.file}:${m.line}) [cluster ${m.cluster}]\n  error: ${m.error.split('\n').slice(0, 6).join('\n  ')}\n  evidence: ${m.evidence.map((e) => e.path).join(', ') || 'none'}`).join('\n')
      + (others.length ? `\n\nThe same failures in other agents (context only: do not edit them; your verdict is applied to them):\n${others.map((o) => `- ${o.agent}: "${o.test}" [cluster ${o.cluster}]`).join('\n')}` : '');
    const session = await aiSession('investigate', { failures });
    const verdicts: Record<string, { classification: any; reason: string }> = {};
    const clusterVerdicts: Record<string, { classification: any; reason: string }> = {};
    if (session.denied) result.warnings.push(`No investigation: ${session.denied}`);
    else if (!session.ok) result.warnings.push(`Investigation session failed: ${session.error}`);
    else {
      const investigation = readJson<Investigation>(session.outputFile);
      if (investigation?.notes) result.notes!.push({ session: 'investigate', text: investigation.notes });
      for (const f of investigation?.failures || []) verdicts[f.test] = { classification: f.classification, reason: f.reason || '' };
      for (const c of investigation?.clusters || []) clusterVerdicts[c.id] = { classification: c.classification, reason: c.reason || '' };
      repaired = session.guard.applied.some((p) => p.endsWith('.spec.ts'));
    }
    send({ type: 'investigated', agent: agent.id, verdicts, clusters: clusterVerdicts });
    msg = await next('finalize');
  }
  const clusterVerdicts: Record<string, ClusterVerdict> = msg.verdicts;

  if (repaired) {
    log('executing', { rerun: true, reason: 'the agent repaired a test' });
    execution = await runAgentTests(agent, { outDir: join(outDir, 'execution-2'), baseURL, timeoutMs, retries: config.flaky.retries });
    evaluation = evaluate(agent, execution, config.flaky.counts_as);
  }

  // Classify every remaining failure: memory, the cluster's verdict or ATF's own reading, reconciled.
  log('finalizing');
  result.flaky = execution.tests.filter((t) => t.status === 'flaky').map((t) => t.title);
  if (result.flaky.length) result.warnings.push(`Flaky (failed, then passed on a retry): ${result.flaky.join('; ')}`);
  result.failures = failed().map((t) => {
    const own = classify(t, specText);
    const signature = failureSignature(t);
    const base = { test: t.title, file: t.file, line: t.line, tags: t.tags, error: (t.error || '').split('\n').slice(0, 8).join('\n'), evidence: t.evidence, signature };
    const k = known(t);
    if (k) return { ...base, classification: k.classification, reason: `${k.reason} (known since run ${k.first_seen_run})`, source: 'memory' as const, expected: k.expected, received: k.received };
    // A verdict holds only for the failure it was given for: after a repair and rerun the test may
    // fail differently (another cluster), and then ATF classifies the new failure itself.
    const v = clusterVerdicts[t.title];
    if (!v || v.cluster !== clusterId(signature)) return { ...base, ...reconcile(own, null) };
    const r = reconcile(own, { classification: v.classification, reason: v.representative === agent.id ? v.reason : `Same cause as ${v.representative}: ${v.reason}` });
    return { ...base, ...r, source: r.source === 'agent' ? (v.representative === agent.id ? 'agent' as const : 'cluster' as const) : r.source, cluster: v.cluster };
  });

  result.criteria = evaluation.criteria;
  result.unsupported_claims = checkClaims(claims, evaluation);
  if (evaluation.untraced.length) result.warnings.push(`Tests that cover none of this agent's criteria: ${evaluation.untraced.join('; ')}`);
  if (execution.error) result.warnings.push(`Playwright: ${execution.error.split('\n')[0]}`);
  result.evaluation = { status: result.unsupported_claims.length ? 'disputed' : 'verified', evaluator_version: '0.2' };
  result.execution = { report: rel(execution.reportFile), log: rel(execution.logFile), tests: execution.tests.map(({ title, status, tags, duration }) => ({ title, status, tags, duration })) };

  // Learning: record the automation as verified for this spec, when policy allows it.
  const apply = policies.automation_changes === 'apply';
  const repairedApplied = result.automation_change.applied.some((p) => p.endsWith('.spec.ts'));
  const canVerify = apply && execution.tests.length > 0 && evaluation.status !== 'error';
  const verifiedNow = canVerify && (preparedCleanly || (repairedApplied && plan.path === 'fast' && !plan.unverified));
  const passedNow = new Set(execution.tests.filter((t) => t.status === 'passed').map((t) => t.title));
  const forgotten = memory.known_defects.filter((k) => passedNow.has(k.test)).length;
  memory.known_defects = memory.known_defects.filter((k) => !passedNow.has(k.test));
  const newDefects = result.failures.filter((f) => f.source !== 'memory' && f.classification === 'product-defect' && f.expected && f.received);
  if (verifiedNow || newDefects.length || forgotten) {
    // Every write ATF makes to the repository takes the write lock.
    await acquireWriteLock();
    try {
      if (verifiedNow) writeLock(agent, { fingerprint: fingerprint(agent), automation: automationHash(agent), verified_at: new Date().toISOString(), verified_by: `atf run ${runId} (${provider})`, ...automationSummary(agent, evaluation) });
      if (newDefects.length || forgotten) {
        for (const f of newDefects) memory.known_defects.push({ test: f.test, expected: f.expected!, received: f.received!, classification: 'product-defect', reason: f.reason, first_seen_run: runId });
        writeMemory(agent, memory);
      }
    } finally {
      releaseWriteLock();
    }
    log('learning', { lock: verifiedNow ? 'updated' : 'unchanged', known_defects_added: newDefects.length, known_defects_forgotten: forgotten });
  }

  // A result is only as good as the tests behind it.
  let status = evaluation.status;
  const stale = (plan.path === 'update' || plan.path === 'generate' || result.path === 'fast (stale)') && !verifiedNow;
  if (stale && status === 'passed') {
    status = 'inconclusive';
    result.warnings.push('Passed only against tests that are not verified for the current spec (the update was reverted, proposed or not run), so the result is inconclusive.');
  }
  log('reporting');
  return finish(status);

  // One headless AI session, granted by the scheduler, followed by the quality gates.
  async function aiSession(task: Task, ctx: { reason?: string; failures?: string }): Promise<SessionOutcome & { guard: GuardResult; outputFile: string; denied?: string }> {
    const a = agent!;
    const n = result.sessions.length + 1;
    const sessionDir = join(outDir, `session-${n}-${task}`);
    const outputName = task === 'investigate' ? 'investigation.json' : 'claims.json';
    const empty: GuardResult = { applied: [], proposed: [], reverted: [], warnings: [] };

    log('waiting-for-session', { task });
    const grant = next('session-grant');
    send({ type: 'session-request', task, team });
    const g = await grant;
    if (!g.ok) {
      log('session-refused', { task, reason: g.reason });
      return { ok: false, code: null, timedOut: false, transcriptFile: '', usage: { duration_ms: 0 }, error: g.reason || 'refused', guard: empty, outputFile: '', denied: g.reason || 'refused by governance' };
    }

    const sandboxed = config.isolation === 'sandbox';
    const sandbox = sandboxed ? createSandbox(join(sandboxRoot(runId), `${a.id}-${n}`), ROOT, config.ignore_paths) : null;
    const cwd = sandbox?.dir || ROOT;
    // The output file sits inside the session's working directory (excluded from the gates).
    const outputRel = sandboxed ? `.atf-session/${outputName}` : rel(join(sessionDir, outputName));
    const outputFile = join(cwd, outputRel);
    mkdirSync(join(outputFile, '..'), { recursive: true });
    try {
      log(task === 'investigate' ? 'investigating' : 'preparing', { task, provider, isolation: config.isolation });
      // A sandbox has no .atf folder: copy this run's evidence in, so the agent can open traces.
      let failuresText = ctx.failures;
      if (sandboxed && ctx.failures) {
        const evidence = join(outDir, 'execution-1', 'artifacts');
        if (existsSync(evidence)) cpSync(evidence, join(cwd, '.atf-session', 'evidence'), { recursive: true });
        failuresText = ctx.failures.replaceAll(rel(evidence) + '/', '.atf-session/evidence/');
      }
      const prompt = buildPrompt(a, task, { ...ctx, failures: failuresText, outputFile: outputRel });
      const before = snapshot(cwd, config.ignore_paths);
      const session = await runSession({ providerName: provider!, providerConfig, agent: a, prompt, sessionDir, timeoutMs, cwd, task, env: { ATF_AGENT: a.id, ATF_RUN_ID: runId, ATF_OUTPUT_FILE: outputRel } });
      const changes = diffSnapshot(before, cwd, config.ignore_paths);
      const guard = enforce(a, changes, { specText, mode: policies.automation_changes, root: cwd });
      if (sandbox) {
        // Only what passed the gates leaves the sandbox, under the write lock.
        const accepted = [...guard.applied, ...guard.proposed];
        if (accepted.length) { await acquireWriteLock(); try { copyBack(cwd, accepted); } finally { releaseWriteLock(); } }
        if (existsSync(outputFile)) { mkdirSync(sessionDir, { recursive: true }); copyFileSync(outputFile, join(sessionDir, outputName)); }
      }
      result.automation_change.attempted = result.automation_change.attempted || changes.length > 0;
      result.automation_change.applied.push(...guard.applied);
      result.automation_change.proposed.push(...guard.proposed);
      result.automation_change.reverted.push(...guard.reverted);
      result.warnings.push(...guard.warnings);
      result.sessions.push({ task, ok: session.ok, error: session.error, transcript: rel(session.transcriptFile), task_file: rel(join(sessionDir, 'task.md')), usage: session.usage, changed: changes.map((c) => `${c.kind} ${c.path}`), reverted: guard.reverted.length });
      for (const r of guard.reverted) log('guard', { reverted: r.path, reasons: r.reasons });
      send({ type: 'session-done', cost_usd: session.usage.cost_usd });
      return { ...session, guard, outputFile: sandboxed ? join(sessionDir, outputName) : outputFile };
    } catch (e) {
      send({ type: 'session-done' });
      throw e;
    } finally {
      sandbox?.remove();
    }
  }
}

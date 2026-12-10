// Types shared across the framework.

export type ProviderName = 'claude' | 'copilot' | 'command' | 'none';
export type AgentStatus = 'passed' | 'failed' | 'inconclusive' | 'blocked' | 'error';
export type CriterionStatus = 'passed' | 'failed' | 'inconclusive';
export type PathKind = 'fast' | 'generate' | 'update';
export type Classification = 'product-defect' | 'test-defect' | 'environment' | 'unknown';

export interface ProviderConfig {
  command?: string | null;
  args?: string[];
  model?: string | null;
}

export interface AtfConfig {
  root: string;
  agents_dir: string;
  environment: { start: string; url: string; ready_timeout?: string } | null;
  concurrency: number;
  provider: ProviderName;
  providers: Record<string, ProviderConfig>;
  pipeline: { fail_on: AgentStatus[] };
  /** Paths the quality gates do not watch (tools that write while agents run). */
  ignore_paths: string[];
}

/** agent.yaml after defaults are applied. */
export interface AgentDefinition {
  schema_version: '0.1';
  id: string;
  name: string;
  version: string;
  description: string;
  objective: string;
  acceptance_criteria: { source: string; prefix: string; ids: string[] };
  capabilities: { allow: string[] };
  dependencies: string[];
  execution: { timeout: string; budget_usd?: number };
  policies: { automation_changes: 'apply' | 'propose'; investigate_failures: boolean };
  evaluation: { allow_inconclusive: boolean };
  ownership: { team?: string; person?: string };
}

export interface Criterion {
  id: string;
  text: string;
}

/** A discovered agent: its definition plus resolved files and criteria. */
export interface Agent {
  id: string;
  def: AgentDefinition;
  dir: string;
  relDir: string;
  testsDir: string;
  objectiveFile: string;
  objective: string;
  specFile: string;
  criteria: Criterion[];
}

export interface Plan {
  path: PathKind;
  reason: string;
  unverified?: boolean;
}

export interface Evidence {
  name: string;
  path: string;
}

export interface TestResult {
  title: string;
  file: string;
  line: number;
  tags: string[];
  status: string; // passed | failed | timedOut | skipped | interrupted
  error: string | null;
  duration: number;
  evidence: Evidence[];
}

export interface Execution {
  ok: boolean;
  tests: TestResult[];
  reportFile: string;
  logFile: string;
  error: string | null;
  exitCode?: number | null;
}

export interface CriterionResult {
  id: string;
  text: string;
  status: CriterionStatus;
  tests: { title: string; status: string }[];
  evidence: string[];
}

export interface Evaluation {
  status: AgentStatus;
  criteria: CriterionResult[];
  untraced: string[];
}

export interface Claims {
  criteria?: { id: string; status: string; tests?: string[] }[];
  notes?: string;
}

export interface Investigation {
  notes?: string;
  failures?: { test: string; classification: Classification; reason?: string; changed?: boolean }[];
}

export interface Verdict {
  classification: Classification;
  reason: string;
  expected?: string;
  received?: string;
}

export interface FailureReport extends Verdict {
  test: string;
  file: string;
  line: number;
  tags: string[];
  error: string;
  evidence: Evidence[];
  source: 'atf' | 'agent' | 'memory';
  disputed?: string;
  atf?: Classification;
}

export interface FileChange {
  path: string;
  kind: 'added' | 'changed' | 'removed';
  before?: string;
  after?: string;
}

export interface Reverted {
  path: string;
  kind: FileChange['kind'];
  reasons: string[];
}

export interface GuardResult {
  applied: string[];
  proposed: string[];
  reverted: Reverted[];
  warnings: string[];
}

export interface SessionUsage {
  duration_ms: number;
  cost_usd?: number;
  turns?: number;
  is_error?: boolean;
  result?: string;
}

export interface SessionRecord {
  task: string;
  ok: boolean;
  error: string | null;
  transcript: string;
  task_file: string;
  usage: SessionUsage;
  changed: string[];
  reverted: number;
}

export interface TimelineEntry {
  at: string;
  state: string;
  [key: string]: unknown;
}

/** One agent's structured result (Appendix B of the ATF reference, extended). */
export interface AgentResult {
  run_id: string;
  agent_id: string;
  agent_version?: string;
  name: string;
  started_at?: string;
  completed_at?: string;
  duration_ms?: number;
  provider?: string;
  path?: string | null;
  status: AgentStatus | null;
  blocked_reason?: string;
  error?: string;
  criteria: CriterionResult[];
  failures: FailureReport[];
  automation_change?: { attempted: boolean; applied: string[]; proposed: string[]; reverted: Reverted[] };
  unsupported_claims?: { id: string; claimed: string; observed: string }[];
  warnings: string[];
  /** What the agent wrote for a person: questions, decisions, observations. */
  notes?: { session: string; text: string }[];
  sessions?: SessionRecord[];
  evaluation?: { status: string; evaluator_version: string };
  execution?: { report: string; log: string; tests: Pick<TestResult, 'title' | 'status' | 'tags' | 'duration'>[] };
  timeline?: TimelineEntry[];
}

export interface AtfEvent {
  at: string;
  agent: string | null;
  state: string;
  [key: string]: any;
}

export interface RunSummary {
  run_id: string;
  framework_version: string;
  started_at: string;
  completed_at: string;
  duration_ms: number;
  provider: string;
  concurrency: number;
  agents: { id: string; version?: string; status: AgentStatus | null; path?: string | null; duration_ms?: number }[];
  counts: Record<string, number>;
  outcome: 'passed' | 'failed';
  proposals?: { target: string; variants: { hash: string; agents: string[]; files: string[] }[] }[];
}

/** Messages between the scheduler and an agent worker. */
export type ToWorker =
  | { type: 'start'; agentId: string; runId: string; runDir: string; providerName: ProviderName; baseURL?: string }
  | { type: 'lock-granted' };

export type FromWorker =
  | { type: 'event'; event: AtfEvent }
  | { type: 'lock-request' }
  | { type: 'lock-release' }
  | { type: 'result'; result: AgentResult };

// Discovery and the agent registry: finds agents/<id>/agent.yaml, validates each one
// and checks the links between agents, specs and dependencies.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import AjvModule from 'ajv';
import { ROOT, readYaml, readText, rel, walk, sha256, readJson, writeJson } from './util';
import { loadCriteria } from './spec';
import { isRemoteSource, specPath } from './specsources';
import type { Agent, AgentDefinition, AtfConfig, Criterion, Plan } from './types';

const schema = readJson(new URL('../schema/agent.schema.json', import.meta.url));
const Ajv = (AjvModule as any).default || AjvModule;
const validateSchema = new Ajv({ allErrors: true, useDefaults: true, strict: false }).compile(schema);

const AGENT_DEFAULTS: Omit<AgentDefinition, 'schema_version' | 'id' | 'name' | 'version' | 'objective' | 'acceptance_criteria'> = {
  description: '',
  capabilities: { allow: ['browser', 'shared-page-objects'] },
  dependencies: [],
  watch: [],
  execution: { timeout: '10m' },
  policies: { automation_changes: 'propose', investigate_failures: true },
  evaluation: { allow_inconclusive: true },
  ownership: {},
};

function withDefaults(raw: any): AgentDefinition {
  return {
    ...AGENT_DEFAULTS,
    ...raw,
    execution: { ...AGENT_DEFAULTS.execution, ...raw.execution },
    policies: { ...AGENT_DEFAULTS.policies, ...raw.policies },
    evaluation: { ...AGENT_DEFAULTS.evaluation, ...raw.evaluation },
    capabilities: { ...AGENT_DEFAULTS.capabilities, ...raw.capabilities },
    acceptance_criteria: { prefix: 'AC', ...raw.acceptance_criteria },
  };
}

/** Returns { agents: [...], errors: [...] }. Each agent has its definition, criteria and folders. */
export function discover(config: AtfConfig): { agents: Agent[]; errors: string[] } {
  const root = config.root || ROOT;
  const agentsDir = join(root, config.agents_dir);
  const agents: Agent[] = [];
  const errors: string[] = [];
  if (!existsSync(agentsDir)) return { agents, errors: [`No agents folder: ${config.agents_dir}/`] };

  for (const name of readdirSync(agentsDir).sort()) {
    const dir = join(agentsDir, name);
    const file = join(dir, 'agent.yaml');
    if (!existsSync(file)) continue;
    const where = rel(file, root);
    let raw;
    try { raw = readYaml(file); } catch (e) { errors.push(`${where}: not valid YAML (${(e as Error).message})`); continue; }
    if (!validateSchema(raw)) {
      for (const e of validateSchema.errors as { instancePath: string; message: string }[]) errors.push(`${where}: ${e.instancePath || '/'} ${e.message}`);
      continue;
    }
    const def = withDefaults(raw);
    if (def.id !== name) errors.push(`${where}: id "${def.id}" must match its folder name "${name}"`);

    const objectiveFile = join(dir, def.objective);
    if (!existsSync(objectiveFile)) errors.push(`${where}: objective file ${def.objective} not found`);

    const specFile = specPath(def.acceptance_criteria.source, root);
    const criteria: Criterion[] = [];
    if (!existsSync(specFile)) {
      errors.push(isRemoteSource(def.acceptance_criteria.source)
        ? `${where}: spec ${def.acceptance_criteria.source} is not synced yet (run: atf sync-spec)`
        : `${where}: spec ${def.acceptance_criteria.source} not found`);
    } else {
      const all = loadCriteria(specFile, def.acceptance_criteria.prefix);
      for (const id of def.acceptance_criteria.ids) {
        const c = all.find((x) => x.id === id);
        if (!c) errors.push(`${where}: criterion ${id} is not in ${def.acceptance_criteria.source}`);
        else criteria.push(c);
      }
    }

    agents.push({
      id: def.id,
      def,
      dir,
      relDir: rel(dir, root),
      testsDir: join(dir, 'internal', 'tests'),
      objectiveFile,
      objective: readText(objectiveFile),
      specFile,
      criteria,
    });
  }

  // Registry checks across agents.
  const ids = new Set();
  for (const a of agents) {
    if (ids.has(a.id)) errors.push(`Duplicate agent id: ${a.id}`);
    ids.add(a.id);
  }
  for (const a of agents) {
    for (const d of a.def.dependencies) if (!ids.has(d)) errors.push(`${a.id}: depends on unknown agent "${d}"`);
  }
  const cycle = findCycle(agents);
  if (cycle) errors.push(`Dependency cycle: ${cycle.join(' -> ')}`);

  return { agents, errors };
}

function findCycle(agents: Agent[]): string[] | null {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const state = new Map<string, number>(); // 1 = visiting, 2 = done
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id)?.def.dependencies || []) {
      const c = byId.has(d) && visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const a of agents) {
    const c = visit(a.id);
    if (c) return c;
  }
  return null;
}

/** Test files the agent owns (its internal automation). */
export function automationFiles(agent: Agent): string[] {
  return walk(agent.testsDir).filter((f) => f.endsWith('.spec.ts')).sort();
}

// --- Verified state (the agent's memory, versioned in the repository) ---------------------------
// agents/<id>/atf.lock.json records which spec and objective the internal automation was last
// verified against. If either changes, the agent has to update its automation before it is trusted.

export interface Fingerprint {
  definition: string;
  objective: string;
  spec: string;
}

export interface Lock {
  fingerprint: Fingerprint;
  automation: string;
  verified_at: string;
  verified_by: string;
  tests?: string[];
  coverage?: Record<string, string[]>;
}

export function fingerprint(agent: Agent): Fingerprint {
  // The spec part covers only what this agent depends on: its own criteria and the spec's tables
  // (products, codes, worked examples). A change to another agent's criterion does not make it stale.
  const specText = readText(agent.specFile);
  const tables = specText.split(/\r?\n/).filter((l) => l.trim().startsWith('|')).join('\n');
  return {
    definition: sha256(readText(join(agent.dir, 'agent.yaml'))),
    objective: sha256(agent.objective),
    spec: sha256(agent.criteria.map((c) => `${c.id}: ${c.text}`).join('\n') + '\n' + tables),
  };
}

export function automationHash(agent: Agent, root: string = ROOT): string {
  return sha256(automationFiles(agent).map((f) => rel(f, root) + '\n' + readText(f)).join('\n'));
}

export const lockFile = (agent: Agent): string => join(agent.dir, 'atf.lock.json');
export const readLock = (agent: Agent): Lock | null => readJson<Lock>(lockFile(agent));
export const writeLock = (agent: Agent, data: Lock): void => writeJson(lockFile(agent), data);

/**
 * Decides what the agent has to do before its tests can be trusted.
 *   generate: no automation yet
 *   update:   the spec, objective or definition changed since the automation was verified
 *   fast:     automation is verified for the current spec: run it with no AI
 */
// agents/<id>/memory.json: verified learnings that save AI work on later runs (reviewable, versioned).
export interface Memory {
  known_defects: { test: string; expected: string; received: string; classification: 'product-defect'; reason: string; first_seen_run: string }[];
}
export const memoryFile = (agent: Agent): string => join(agent.dir, 'memory.json');
export const readMemory = (agent: Agent): Memory => ({ known_defects: [], ...(readJson<Memory>(memoryFile(agent)) || {}) });
export const writeMemory = (agent: Agent, memory: Memory): void => writeJson(memoryFile(agent), memory);

export function planPath(agent: Agent): Plan {
  const files = automationFiles(agent);
  if (files.length === 0) return { path: 'generate', reason: 'no internal automation yet' };
  const lock = readLock(agent);
  const now = fingerprint(agent);
  if (!lock) return { path: 'fast', reason: 'automation present, never verified by ATF (no atf.lock.json)', unverified: true };
  const changed = (Object.keys(now) as (keyof Fingerprint)[]).filter((k) => lock.fingerprint?.[k] !== now[k]);
  if (changed.length) return { path: 'update', reason: `changed since last verification: ${changed.join(', ')}` };
  const editedByHand = lock.automation !== automationHash(agent);
  return {
    path: 'fast',
    reason: editedByHand ? 'spec unchanged; tests edited outside ATF since verification' : 'verified for the current spec',
    unverified: editedByHand,
  };
}

/** The spec source of every agent.yaml, read without full discovery (remote specs may not be synced yet). */
export function agentSources(config: AtfConfig): string[] {
  const agentsDir = join(config.root || ROOT, config.agents_dir);
  if (!existsSync(agentsDir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(agentsDir)) {
    const file = join(agentsDir, name, 'agent.yaml');
    if (!existsSync(file)) continue;
    try { const s = readYaml(file)?.acceptance_criteria?.source; if (s) out.push(String(s)); } catch { /* reported by discover */ }
  }
  return out;
}

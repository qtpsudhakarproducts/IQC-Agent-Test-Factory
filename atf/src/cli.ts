// ATF command line. Run from the repository root: node atf/bin/atf.mjs <command>
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, rel, readJson } from './util';
import { loadConfig } from './config';
import { discover, planPath, automationFiles, readLock, writeLock, fingerprint, automationHash } from './discover';
import { CAPABILITIES } from './capabilities';
import { runAgents } from './scheduler';
import { collectProposals } from './proposals';
import type { AtfEvent, ProviderName } from './types';

interface Flags {
  _: string[];
  agents?: string[];
  agent?: string | boolean;
  provider?: string | boolean;
  parallel?: string | boolean;
  run?: string | boolean;
  [key: string]: unknown;
}

const [command = 'help', ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
const config = loadConfig();

const commands: Record<string, () => void | Promise<void>> = {
  discover: cmdDiscover,
  list: cmdDiscover,
  validate: cmdValidate,
  plan: cmdPlan,
  inspect: cmdInspect,
  run: cmdRun,
  report: cmdReport,
  trace: cmdTrace,
  approve: cmdApprove,
  proposals: cmdProposals,
  capabilities: cmdCapabilities,
  help: cmdHelp,
};
await (commands[command] || cmdHelp)();

function parseFlags(args: string[]): Flags {
  const out: Flags = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [k, v] = a.slice(2).split('=');
    const next = args[i + 1];
    if (v !== undefined) out[k] = v;
    else if (next && !next.startsWith('--') && ['agent', 'provider', 'parallel', 'run'].includes(k) && !(k === 'parallel' && isNaN(Number(next)))) { out[k] = next; i++; }
    else out[k] = true;
    if (k === 'agent') out.agents = [...(out.agents || []), String(out[k])];
  }
  return out;
}

function load() {
  const reg = discover(config);
  if (reg.errors.length) {
    console.error('Agent definitions have errors:');
    for (const e of reg.errors) console.error(`  - ${e}`);
    process.exit(2);
  }
  return reg.agents;
}

function cmdDiscover() {
  const agents = load();
  console.log(`Discovered ${agents.length} agent(s) in ${config.agents_dir}/:\n`);
  for (const a of agents) {
    console.log(`  ${a.id.padEnd(20)} ${a.def.name}`);
    console.log(`  ${''.padEnd(20)} criteria ${a.criteria.map((c) => c.id).join(', ')} from ${a.def.acceptance_criteria.source}`);
    console.log(`  ${''.padEnd(20)} depends on ${a.def.dependencies.join(', ') || 'nothing'} · tests ${automationFiles(a).length} file(s) · owner ${a.def.ownership.team || a.def.ownership.person || '-'}\n`);
  }
}

function cmdValidate() {
  const { agents, errors } = discover(config);
  if (errors.length) {
    console.error(`${errors.length} problem(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`All ${agents.length} agent definitions are valid.`);
}

function cmdPlan() {
  const agents = load();
  console.log('What each agent would do on the next run:\n');
  for (const a of agents) {
    const p = planPath(a);
    const ai = p.path === 'fast' ? 'no AI' : 'needs a provider';
    console.log(`  ${a.id.padEnd(20)} ${p.path.padEnd(9)} (${ai}) ${p.reason}`);
  }
}

function cmdInspect() {
  const id = flags._[0];
  const a = load().find((x) => x.id === id);
  if (!a) { console.error(`No agent "${id}". Try: atf list`); process.exit(1); }
  const lock = readLock(a);
  const p = planPath(a);
  console.log(`${a.def.name} (${a.id} v${a.def.version})\n${a.def.description}\n`);
  console.log(`Objective: ${rel(a.objectiveFile)}`);
  console.log(`Spec: ${a.def.acceptance_criteria.source}`);
  for (const c of a.criteria) console.log(`  ${c.id}: ${c.text}`);
  console.log(`\nCapabilities: ${a.def.capabilities.allow.join(', ')}`);
  console.log(`Policies: automation changes ${a.def.policies.automation_changes}, investigate failures ${a.def.policies.investigate_failures}`);
  console.log(`Dependencies: ${a.def.dependencies.join(', ') || 'none'}`);
  console.log(`\nInternal automation:`);
  for (const f of automationFiles(a)) console.log(`  ${rel(f)}`);
  console.log(`\nVerified: ${lock ? `${lock.verified_at} by ${lock.verified_by}` : 'never'}`);
  console.log(`Next run: ${p.path} (${p.reason})`);
}

async function cmdRun() {
  const agents = load();
  const wanted = flags.agents?.length ? flags.agents : null;
  const selected = wanted ? agents.filter((a) => wanted.includes(a.id)) : agents;
  if (wanted && selected.length !== wanted.length) { console.error(`Unknown agent in: ${wanted.join(', ')}`); process.exit(1); }
  const providerName = (typeof flags.provider === 'string' ? flags.provider : config.provider || 'none') as ProviderName;
  const concurrency = flags.parallel === true ? config.concurrency : flags.parallel ? Number(flags.parallel) : 1;

  console.log(`ATF: running ${selected.length} agent(s) · provider ${providerName} · concurrency ${concurrency}\n`);
  const t0 = Date.now();
  const onEvent = (e: AtfEvent): void => {
    const t = ((Date.parse(e.at) - t0) / 1000).toFixed(1).padStart(6);
    if (!e.agent) return console.log(`${t}s  [environment] ${e.detail}`);
    const extra = e.state === 'planning' ? `${e.path}: ${e.reason}`
      : e.state === 'completed' ? `${e.status}${e.reason ? ` (${e.reason})` : ''}`
      : e.state === 'guard' ? `reverted ${e.reverted}: ${e.reasons.join('; ')}`
      : e.state === 'investigating' && e.skipped ? `skipped: ${e.reason}`
      : e.state === 'preparing' || e.state === 'investigating' ? `${e.task} with ${e.provider}`
      : e.state === 'executing' ? (e.rerun ? 'rerun after repair' : 'running tests, no AI')
      : e.state === 'evaluating' ? `${e.tests} test(s) against the acceptance criteria` : '';
    console.log(`${t}s  [${e.agent}] ${e.state}${extra ? ` · ${extra}` : ''}`);
  };

  const { runDir, summary, results } = await runAgents({ config, agents, selected, providerName, concurrency, onEvent });

  console.log(`\nResults (${(summary.duration_ms / 1000).toFixed(1)}s):`);
  for (const r of results) {
    const c = r.criteria || [];
    const failedIds = c.filter((x) => x.status === 'failed').map((x) => x.id);
    const uncovered = c.filter((x) => x.status === 'inconclusive').map((x) => x.id);
    let line = `  ${r.agent_id.padEnd(20)} ${String(r.status).toUpperCase().padEnd(13)}`;
    if (c.length) line += ` ${c.filter((x) => x.status === 'passed').length}/${c.length} criteria passed`;
    if (failedIds.length) line += ` · failed ${failedIds.join(', ')}`;
    if (uncovered.length) line += ` · uncovered ${uncovered.join(', ')}`;
    if (r.blocked_reason) line += ` · ${r.blocked_reason}`;
    if (r.error) line += ` · ${r.error.split('\n')[0]}`;
    console.log(line);
    for (const f of r.failures || []) console.log(`      ${f.classification}: ${f.test}. ${f.reason}`);
    for (const v of r.automation_change?.reverted || []) console.log(`      reverted by ATF: ${v.path} (${v.reasons.join('; ')})`);
    if (r.notes?.length) console.log(`      ${r.notes.length} note(s) from the agent for the QA engineer: see the report`);
  }
  console.log(`\nRun ${summary.outcome.toUpperCase()}. Report: ${rel(join(runDir, 'report.md'))} (and report.html)`);
  process.exit(summary.outcome === 'passed' ? 0 : 1);
}

function runDirFor(id?: string): string {
  const runId = id || (existsSync(join(ROOT, '.atf', 'latest')) ? readFileSync(join(ROOT, '.atf', 'latest'), 'utf8').trim() : null);
  if (!runId) { console.error('No runs yet. Try: atf run'); process.exit(1); }
  return join(ROOT, '.atf', 'runs', runId);
}

function cmdReport() {
  const dir = runDirFor(flags._[0]);
  console.log(readFileSync(join(dir, 'report.md'), 'utf8'));
}

function cmdTrace() {
  const dir = runDirFor(typeof flags.run === 'string' ? flags.run : undefined);
  const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as AtfEvent);
  for (const e of lines) {
    if (flags.agent && e.agent !== flags.agent) continue;
    const { at, agent, state, worker, ...rest } = e;
    console.log(`${at}  ${(agent || 'environment').padEnd(20)} ${state.padEnd(16)} ${Object.keys(rest).length ? JSON.stringify(rest) : ''}`);
  }
}

function cmdApprove() {
  const id = flags._[0];
  const a = load().find((x) => x.id === id);
  if (!a) { console.error(`No agent "${id}".`); process.exit(1); }
  const files = automationFiles(a);
  if (!files.length) { console.error(`${id} has no tests to approve.`); process.exit(1); }
  writeLock(a, {
    fingerprint: fingerprint(a),
    automation: automationHash(a),
    verified_at: new Date().toISOString(),
    verified_by: `atf approve (${process.env.USER || process.env.USERNAME || 'a person'})`,
    tests: files.map((f) => rel(f)),
  });
  console.log(`Approved: ${id}'s ${files.length} test file(s) are now the verified automation for the current spec.`);
  console.log(`Commit ${rel(join(a.dir, 'atf.lock.json'))} with them.`);
}

function cmdProposals() {
  const list = collectProposals(load());
  if (!list.length) return console.log('No proposed changes to shared capabilities.');
  for (const p of list) {
    console.log(`${p.target}: ${p.variants.length === 1 ? 'one proposal' : `${p.variants.length} different proposals`}`);
    for (const v of p.variants) console.log(`  ${v.agents.join(' + ')}: ${v.files.join(', ')}`);
  }
}

function cmdCapabilities() {
  for (const [name, c] of Object.entries(CAPABILITIES)) console.log(`  ${name.padEnd(22)} ${c.description}`);
}

function cmdHelp() {
  console.log(`Agent Test Framework (ATF) 0.1.0

Usage: node atf/bin/atf.mjs <command>   (or: npm run atf -- <command>)

  discover | list           Find and show the agents in ${config.agents_dir}/
  validate                  Check every agent.yaml, its spec and dependencies
  plan                      Show what each agent would do next run (fast, generate, update)
  inspect <agent>           Show one agent: objective, criteria, automation, verification
  run [options]             Run agents and report
      --agent <id>          Run one agent (repeat for more); dependencies outside the selection are ignored
      --parallel [n]        Run up to n agents at once (default: concurrency in atf.config.yaml)
      --provider <name>     claude | copilot | command | none (default: ${config.provider})
  report [run-id]           Print a run report (default: the latest run)
  trace [--run id] [--agent id]  Print the event timeline of a run
  approve <agent>           Record the agent's current tests as verified for the current spec
  proposals                 List changes agents propose to shared capabilities (shared/)
  capabilities              List the capabilities agents can be given`);
}

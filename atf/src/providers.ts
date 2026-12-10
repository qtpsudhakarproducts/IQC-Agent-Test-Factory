// Providers: the agent CLIs ATF can drive programmatically. Each one runs one headless session
// with a task file, a tool allowlist and a time budget, and returns the transcript.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, rel } from './util';
import { run } from './executor';
import { toolsFor } from './capabilities';
import type { Agent, ProviderConfig, ProviderName, SessionUsage } from './types';

const isWindows = process.platform === 'win32';
// On Windows the CLIs are .cmd shims, which need a shell; quote every argument for cmd.exe.
const winQuote = (a: string): string => (/[\s"()&|<>^,*]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);

export function buildCommand(
  providerName: ProviderName,
  providerConfig: ProviderConfig,
  agent: Agent,
  promptFile: string,
  cwd: string = ROOT,
): { cmd: string; args: string[] } {
  const instruction = `Read the task in ${rel(promptFile, cwd)} and do it. Follow it exactly.`;
  const { allow, deny } = toolsFor(providerName, agent);

  if (providerName === 'claude') {
    const args = ['-p', instruction, '--output-format', 'json', '--permission-mode', 'acceptEdits',
      '--allowedTools', allow.join(','), '--disallowedTools', deny.join(',')];
    if (agent.def.execution.budget_usd) args.push('--max-budget-usd', String(agent.def.execution.budget_usd));
    if (providerConfig.model) args.push('--model', providerConfig.model);
    return { cmd: providerConfig.command || 'claude', args };
  }
  if (providerName === 'copilot') {
    const args = ['-p', instruction, '-s', `--allow-tool=${allow.join(', ')}`, `--deny-tool=${deny.join(', ')}`];
    if (providerConfig.model) args.push('--model', providerConfig.model);
    return { cmd: providerConfig.command || 'copilot', args };
  }
  if (providerName === 'command') {
    if (!providerConfig.command) throw new Error('providers.command.command is not set in atf.config.yaml');
    const args = (providerConfig.args || []).map((a) => String(a).replaceAll('{prompt_file}', rel(promptFile, cwd)));
    return { cmd: providerConfig.command, args };
  }
  throw new Error(`Unknown provider "${providerName}". Use claude, copilot, command or none.`);
}

/** Runs one agent session. Returns { ok, code, timedOut, transcriptFile, usage }. */
export interface SessionOutcome {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  transcriptFile: string;
  usage: SessionUsage;
  error: string | null;
}

export async function runSession({ providerName, providerConfig, agent, prompt, sessionDir, timeoutMs, env, cwd = ROOT, task }: {
  providerName: ProviderName;
  providerConfig: ProviderConfig;
  agent: Agent;
  prompt: string;
  sessionDir: string;
  timeoutMs: number;
  env: Record<string, string>;
  /** Where the session runs: the repository, or a sandbox copy of it. */
  cwd?: string;
  task?: 'generate' | 'update' | 'investigate';
}): Promise<SessionOutcome> {
  mkdirSync(sessionDir, { recursive: true });
  // The task file sits inside the session's working directory, so every CLI can read it.
  const promptFile = join(cwd, '.atf-session', `${agent.id}-task.md`);
  mkdirSync(join(cwd, '.atf-session'), { recursive: true });
  writeFileSync(promptFile, prompt);
  writeFileSync(join(sessionDir, 'task.md'), prompt);
  const model = (task && providerConfig.models?.[task]) || providerConfig.model;
  const { cmd, args } = buildCommand(providerName, { ...providerConfig, model }, agent, promptFile, cwd);

  const shell = isWindows && providerName !== 'command';
  const finalArgs = shell ? args.map(winQuote) : args;
  const started = Date.now();
  const res = await run(cmd, finalArgs, { cwd, env: { ...process.env, ...env }, timeoutMs, shell });
  const transcriptFile = join(sessionDir, 'transcript.txt');
  writeFileSync(transcriptFile, `$ ${cmd} ${args.map((a) => JSON.stringify(a)).join(' ')}\n\n${res.output}`);

  let usage: SessionUsage = { duration_ms: Date.now() - started };
  if (providerName === 'claude') {
    try {
      const j = JSON.parse(res.output.trim().split('\n').filter((l) => l.startsWith('{')).pop() || '');
      usage = { ...usage, cost_usd: j.total_cost_usd, turns: j.num_turns, is_error: j.is_error, result: String(j.result || '').slice(0, 500) };
      if (j.is_error) return { ok: false, code: res.code, timedOut: res.timedOut, transcriptFile, usage, error: usage.result || 'the session reported an error' };
    } catch { /* transcript is kept either way */ }
  }
  const notFound = res.spawnError?.code === 'ENOENT' || /not recognized as an internal or external command|command not found/i.test(res.output);
  return {
    ok: res.code === 0 && !res.timedOut,
    code: res.code,
    timedOut: res.timedOut,
    transcriptFile,
    usage,
    error: notFound ? `${cmd} is not installed or not on PATH` : res.timedOut ? 'session timed out' : res.code !== 0 ? `exited with code ${res.code}` : null,
  };
}

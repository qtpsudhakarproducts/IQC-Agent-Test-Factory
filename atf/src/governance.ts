// Governance: which branch this run is on, what the branch rules allow, and the AI budget.
import { execFileSync } from 'node:child_process';
import { ROOT } from './util';
import type { Agent, AtfConfig, BranchRule } from './types';

export function currentBranch(root: string = ROOT): string {
  const fromCi = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || process.env.CI_COMMIT_REF_NAME || process.env.BUILD_SOURCEBRANCHNAME;
  if (fromCi) return fromCi;
  try { return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return 'unknown'; }
}

/** Glob match for branch names: * matches anything but "/", ** matches anything. */
export function globMatch(pattern: string, value: string): boolean {
  const re = '^' + pattern.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '$';
  return new RegExp(re).test(value);
}

/** The first matching branch rule. */
export function branchRule(config: AtfConfig, branch: string): BranchRule | undefined {
  return (config.governance.branches || []).find((r) => globMatch(r.match, branch));
}

/** The agent's policies on this branch: a branch rule can only make them stricter. */
export function effectivePolicies(agent: Agent, config: AtfConfig, branch: string): { automation_changes: 'apply' | 'propose'; investigate_failures: boolean; rule?: string } {
  const rule = branchRule(config, branch);
  const automation_changes = agent.def.policies.automation_changes === 'propose' || rule?.automation_changes === 'propose' ? 'propose' : 'apply';
  const investigate_failures = agent.def.policies.investigate_failures && rule?.investigate_failures !== false;
  return { automation_changes, investigate_failures, rule: rule?.match };
}

/** Grants or refuses AI sessions against the run and team budgets. */
export class Budget {
  usd = 0;
  sessions = 0;
  denied = 0;
  byTeam: Record<string, { usd: number; sessions: number }> = {};
  constructor(private config: AtfConfig) {}

  request(team: string): { ok: boolean; reason?: string } {
    const g = this.config.governance;
    const t = this.byTeam[team] || { usd: 0, sessions: 0 };
    const limit = g.teams?.[team];
    const refuse = (reason: string) => { this.denied++; return { ok: false, reason }; };
    if (g.max_sessions_per_run != null && this.sessions >= g.max_sessions_per_run) return refuse(`run session limit ${g.max_sessions_per_run} reached`);
    if (g.max_cost_usd_per_run != null && this.usd >= g.max_cost_usd_per_run) return refuse(`run budget $${g.max_cost_usd_per_run} spent`);
    if (limit?.max_sessions_per_run != null && t.sessions >= limit.max_sessions_per_run) return refuse(`team ${team} session limit ${limit.max_sessions_per_run} reached`);
    if (limit?.max_cost_usd_per_run != null && t.usd >= limit.max_cost_usd_per_run) return refuse(`team ${team} budget $${limit.max_cost_usd_per_run} spent`);
    this.sessions++;
    this.byTeam[team] = { usd: t.usd, sessions: t.sessions + 1 };
    return { ok: true };
  }

  spend(team: string, usd = 0): void {
    this.usd += usd;
    const t = this.byTeam[team] || { usd: 0, sessions: 0 };
    this.byTeam[team] = { usd: t.usd + usd, sessions: t.sessions };
  }
}

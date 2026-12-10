// Change-aware selection (--affected): which agents a change can affect, and why.
//   agents/<id>/**                 that agent
//   its spec file                  every agent whose acceptance criteria come from it
//   shared/**                      every agent that uses the shared page objects
//   a path in an agent's watch     that agent
//   the framework or its config    every agent
//   anything else                  selection.unmatched: all (default, safe) or none
// Remote specs (Jira, TestRail) are checked through fingerprints: an agent whose spec changed
// since its tests were verified is always selected. A nightly full run catches what rules miss.
import { execFileSync } from 'node:child_process';
import { ROOT, rel } from './util';
import { globMatch } from './governance';
import { planPath } from './discover';
import { isRemoteSource } from './specsources';
import type { Agent, AtfConfig } from './types';

export function changedFiles(base: string, root: string = ROOT): string[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const committed = git(['diff', '--name-only', `${base}...HEAD`]).split('\n');
  const local = git(['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean).map((l) => l.slice(3));
  return [...new Set([...committed, ...local].filter(Boolean))];
}

const FRAMEWORK = ['atf/**', 'atf.config.yaml', 'playwright.config.ts', 'package.json', 'package-lock.json', 'tsconfig.json'];

export function selectAffected(agents: Agent[], files: string[], config: AtfConfig): { selected: Agent[]; reasons: Record<string, string[]>; skipped: Record<string, string>; unmatched: string[] } {
  const reasons: Record<string, string[]> = {};
  const add = (id: string, why: string) => { (reasons[id] ||= []).includes(why) || reasons[id].push(why); };
  const unmatched: string[] = [];

  for (const f of files) {
    let matched = false;
    if (FRAMEWORK.some((p) => globMatch(p, f))) { for (const a of agents) add(a.id, `framework changed: ${f}`); continue; }
    for (const a of agents) {
      if (f.startsWith(`${a.relDir}/`)) { add(a.id, `own files changed: ${f}`); matched = true; }
      if (!isRemoteSource(a.def.acceptance_criteria.source) && f === a.def.acceptance_criteria.source) { add(a.id, `spec changed: ${f}`); matched = true; }
      if (f.startsWith('shared/') && a.def.capabilities.allow.includes('shared-page-objects')) { add(a.id, `shared capability changed: ${f}`); matched = true; }
      const w = a.def.watch.find((g) => globMatch(g, f));
      if (w) { add(a.id, `watched path changed: ${f} (${w})`); matched = true; }
    }
    if (!matched && !f.startsWith('.')) unmatched.push(f);
  }
  if (unmatched.length && config.selection.unmatched === 'all') for (const a of agents) add(a.id, `unmapped change, selection.unmatched = all: ${unmatched.slice(0, 3).join(', ')}${unmatched.length > 3 ? ', …' : ''}`);
  for (const a of agents) {
    if (config.selection.always.includes(a.id)) add(a.id, 'always selected (selection.always)');
    const p = planPath(a);
    if (p.path !== 'fast') add(a.id, `needs ${p.path}: ${p.reason}`);
  }
  // Dependencies of a selected agent come along, so its results mean the same as in a full run.
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of agents) if (reasons[a.id]) for (const d of a.def.dependencies) if (!reasons[d]) { add(d, `dependency of ${a.id}`); grew = true; }
  }
  const selected = agents.filter((a) => reasons[a.id]);
  const skipped = Object.fromEntries(agents.filter((a) => !reasons[a.id]).map((a) => [a.id, 'no change touches its files, spec, shared capabilities or watched paths']));
  return { selected, reasons, skipped, unmatched };
}

export const relPath = rel;

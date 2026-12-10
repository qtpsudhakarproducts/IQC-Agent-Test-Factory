// Proposed changes to shared capabilities. Agents may not edit shared/; they write the whole proposed
// file to agents/<id>/internal/proposals/<path>. ATF groups identical proposals from different agents,
// so a person applies one fix instead of finding the same workaround copied into several agents.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ROOT, rel, sha256, walk } from './util';
import type { Agent } from './types';

export interface Proposal {
  target: string; // e.g. shared/pages/checkout.page.ts
  variants: { hash: string; agents: string[]; files: string[] }[];
}

export function collectProposals(agents: Agent[], root: string = ROOT): Proposal[] {
  const byTarget = new Map<string, Map<string, { agents: string[]; files: string[] }>>();
  for (const a of agents) {
    const base = join(a.dir, 'internal', 'proposals');
    for (const abs of walk(base)) {
      const target = rel(abs, base);
      const hash = sha256(readFileSync(abs, 'utf8').replace(/\s+/g, ' ').trim()).slice(0, 12);
      const variants = byTarget.get(target) || new Map();
      const v = variants.get(hash) || { agents: [], files: [] };
      v.agents.push(a.id);
      v.files.push(rel(abs, root));
      variants.set(hash, v);
      byTarget.set(target, variants);
    }
  }
  return [...byTarget].map(([target, variants]) => ({ target, variants: [...variants].map(([hash, v]) => ({ hash, ...v })) }));
}

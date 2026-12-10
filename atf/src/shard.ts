// Sharding: splits the selected agents over N machines. Agents joined by dependencies stay on one
// shard (a dependency's result must be known before its dependents start), and groups are balanced
// by their historical duration, longest first, onto the least loaded shard. The split depends only
// on the agents and the history, so every shard computes the same plan without talking to the others.
import type { Agent } from './types';

export function planShards(agents: Agent[], total: number, durations: Map<string, number>): Agent[][] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const parent = new Map(agents.map((a) => [a.id, a.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  for (const a of agents) for (const d of a.def.dependencies) if (byId.has(d)) parent.set(find(a.id), find(d));
  const groups = new Map<string, Agent[]>();
  for (const a of agents) groups.set(find(a.id), [...(groups.get(find(a.id)) || []), a]);
  // Unknown durations count as the median known one (or 1), so new agents still spread out.
  const known = [...durations.values()].sort((x, y) => x - y);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1;
  const weight = (g: Agent[]) => g.reduce((s, a) => s + (durations.get(a.id) ?? fallback), 0);
  const ordered = [...groups.values()].sort((x, y) => weight(y) - weight(x) || x[0].id.localeCompare(y[0].id));
  const shards: Agent[][] = Array.from({ length: total }, () => []);
  const load = new Array(total).fill(0);
  for (const g of ordered) {
    const i = load.indexOf(Math.min(...load));
    shards[i].push(...g);
    load[i] += weight(g);
  }
  const order = new Map(agents.map((a, i) => [a.id, i]));
  return shards.map((s) => s.sort((x, y) => order.get(x.id)! - order.get(y.id)!));
}

export function parseShard(text: string): { index: number; total: number } {
  const m = /^(\d+)\/(\d+)$/.exec(text);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) throw new Error(`--shard takes i/n, for example 2/4 (got "${text}")`);
  return { index: Number(m[1]), total: Number(m[2]) };
}

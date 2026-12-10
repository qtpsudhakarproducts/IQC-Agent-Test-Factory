// Dashboard: one self-contained HTML page built from the run history, for teams and leads:
// trend of run outcomes, each agent's recent results, criteria status, flaky tests (quarantine
// candidates, never skipped automatically), open product defects and AI cost by team.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './util';
import { flakyRates, readRuns, readTests } from './history';
import type { AtfConfig } from './types';

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]);
const COLOR: Record<string, string> = { passed: '#16a34a', failed: '#dc2626', inconclusive: '#d97706', blocked: '#7c3aed', error: '#991b1b' };
const pct = (n: number): string => `${Math.round(n * 100)}%`;

export function buildDashboard(config: AtfConfig): { file: string; html: string } {
  const runs = readRuns(config);
  const tests = readTests(config);
  const last = runs[runs.length - 1];
  const recent = runs.slice(-30);

  const agentIds = [...new Set(runs.flatMap((r) => r.agents.map((a) => a.id)))].sort();
  const teamOf = new Map(runs.flatMap((r) => r.agents.map((a) => [a.id, a.team] as const)));
  const statusDots = (id: string) => runs.slice(-15).map((r) => {
    const a = r.agents.find((x) => x.id === id);
    return `<span class="dot" title="${esc(r.run)}: ${esc(a?.status || 'not run')}" style="background:${a ? COLOR[a.status || ''] || '#94a3b8' : '#e2e8f0'}"></span>`;
  }).join('');

  const costByTeam: Record<string, { usd: number; sessions: number }> = {};
  for (const r of recent) for (const a of r.agents) {
    const t = (costByTeam[a.team] ||= { usd: 0, sessions: 0 });
    t.usd += a.cost_usd || 0;
    t.sessions += a.sessions || 0;
  }

  const flaky = [...flakyRates(config).values()].filter((f) => f.flaky > 0).sort((a, b) => b.rate - a.rate);
  const lastTests = last ? tests.filter((t) => t.run === last.run) : [];
  const defects = new Map<string, { tests: string[]; agents: Set<string>; first: string }>();
  for (const t of lastTests) {
    if (t.classification !== 'product-defect' || !t.signature) continue;
    const firstSeen = tests.find((x) => x.signature === t.signature && x.classification === 'product-defect')?.run || last!.run;
    const d = defects.get(t.signature) || { tests: [], agents: new Set<string>(), first: firstSeen };
    d.tests.push(t.test);
    d.agents.add(t.agent);
    defects.set(t.signature, d);
  }

  const passRate = last ? last.agents.filter((a) => a.status === 'passed').length / Math.max(1, last.agents.length) : 0;
  const trendW = 600;
  const barW = recent.length ? trendW / recent.length : trendW;
  const trend = recent.map((r, i) => {
    const failed = r.agents.filter((a) => a.status !== 'passed' && a.status !== 'inconclusive').length;
    const h = 20 + Math.min(60, failed * 12);
    return `<rect x="${(i * barW + 2).toFixed(1)}" y="${90 - h}" width="${Math.max(2, barW - 4).toFixed(1)}" height="${h}" fill="${r.outcome === 'passed' ? COLOR.passed : COLOR.failed}"><title>${esc(r.run)}: ${esc(r.outcome)}, ${failed} agent(s) not passing</title></rect>`;
  }).join('');

  const criteriaRows = last ? last.agents.flatMap((a) => Object.entries(a.criteria).map(([id, s]) => `<tr><td>${esc(a.id)}</td><td>${esc(id)}</td><td><span class="b" style="background:${COLOR[s] || '#94a3b8'}">${esc(s)}</span></td></tr>`)).join('') : '';

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>ATF dashboard</title>
<style>
body{font:15px/1.45 system-ui,Segoe UI,sans-serif;margin:24px auto;max-width:1180px;padding:0 16px;color:#0f172a}
h1{margin:0 0 4px}h2{margin:28px 0 8px;font-size:18px}.muted{color:#64748b}
.kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:12px;margin-top:16px}
.kpi{border:1px solid #e2e8f0;border-radius:10px;padding:12px}.kpi b{display:block;font-size:26px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}
.dot{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:3px}.b{color:#fff;border-radius:4px;padding:1px 7px;font-size:13px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}
</style></head><body>
<h1>Agent Test Framework</h1>
<div class="muted">${runs.length} run(s) recorded${last ? ` · last run ${esc(last.run)} on ${esc(last.branch || 'unknown branch')}` : ''} · built ${esc(new Date().toISOString())}</div>
<div class="kpis">
<div class="kpi"><span class="muted">Last outcome</span><b style="color:${last ? COLOR[last.outcome] : '#64748b'}">${esc(last?.outcome || 'none')}</b></div>
<div class="kpi"><span class="muted">Agents passing</span><b>${last ? pct(passRate) : '-'}</b></div>
<div class="kpi"><span class="muted">Agents</span><b>${agentIds.length}</b></div>
<div class="kpi"><span class="muted">Open defects</span><b>${defects.size}</b></div>
<div class="kpi"><span class="muted">Flaky tests</span><b>${flaky.length}</b></div>
<div class="kpi"><span class="muted">AI cost, last ${recent.length} runs</span><b>$${recent.reduce((s, r) => s + (r.cost_usd || 0), 0).toFixed(2)}</b></div>
</div>
<h2>Run outcomes (last ${recent.length})</h2>
<svg width="${trendW}" height="94" role="img" aria-label="Run outcomes, taller bars mean more agents not passing">${trend}</svg>
<h2>Agents</h2>
<table><tr><th>Agent</th><th>Team</th><th>Last 15 runs</th><th>Last status</th></tr>
${agentIds.map((id) => { const s = last?.agents.find((a) => a.id === id)?.status; return `<tr><td>${esc(id)}</td><td>${esc(teamOf.get(id))}</td><td>${statusDots(id)}</td><td>${s ? `<span class="b" style="background:${COLOR[s] || '#94a3b8'}">${esc(s)}</span>` : 'not run'}</td></tr>`; }).join('')}
</table>
<div class="grid"><div>
<h2>Open product defects (last run)</h2>
<table><tr><th>Cluster</th><th>Tests</th><th>Agents</th><th>First seen</th></tr>
${[...defects].map(([sig, d]) => `<tr><td><code>${esc(sig)}</code></td><td>${d.tests.length}</td><td>${esc([...d.agents].join(', '))}</td><td>${esc(d.first)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">None</td></tr>'}
</table>
<h2>Flaky tests</h2>
<p class="muted">Quarantine candidates: flaky in at least ${pct(config.flaky.quarantine_rate)} of their last ${config.flaky.window} runs. ATF never skips them by itself.</p>
<table><tr><th>Agent</th><th>Test</th><th>Flaky rate</th></tr>
${flaky.map((f) => `<tr><td>${esc(f.agent)}</td><td>${esc(f.test)}${f.rate >= config.flaky.quarantine_rate ? ' <b>(candidate)</b>' : ''}</td><td>${pct(f.rate)} of ${f.runs}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">None</td></tr>'}
</table>
</div><div>
<h2>AI cost by team (last ${recent.length} runs)</h2>
<table><tr><th>Team</th><th>Sessions</th><th>Cost</th></tr>
${Object.entries(costByTeam).map(([t, c]) => `<tr><td>${esc(t)}</td><td>${c.sessions}</td><td>$${c.usd.toFixed(2)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No AI sessions</td></tr>'}
</table>
<h2>Acceptance criteria (last run)</h2>
<table><tr><th>Agent</th><th>Criterion</th><th>Status</th></tr>${criteriaRows || '<tr><td colspan="3" class="muted">No runs</td></tr>'}</table>
</div></div>
</body></html>`;
  const dir = join(config.root || ROOT, '.atf', 'dashboard');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'index.html');
  writeFileSync(file, html);
  return { file, html };
}

// Reporting engine: a run summary and one section per agent, as Markdown and as one HTML page.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentResult, RunSummary } from './types';

const ICON: Record<string, string> = { passed: '✅', failed: '❌', inconclusive: '❔', blocked: '⛔', error: '💥', skipped: '⏭️' };
const secs = (ms?: number | null): string => (ms == null ? '' : `${(ms / 1000).toFixed(1)}s`);

export function writeReports(runDir: string, summary: RunSummary, results: AgentResult[]): void {
  writeFileSync(join(runDir, 'report.md'), markdown(summary, results));
  writeFileSync(join(runDir, 'report.html'), html(summary, results));
}

export function markdown(summary: RunSummary, results: AgentResult[]): string {
  const out: string[] = [];
  out.push(`# ATF run ${summary.run_id}`, '');
  out.push(`Outcome: **${summary.outcome}** · provider: ${summary.provider} · concurrency: ${summary.concurrency} · ${secs(summary.duration_ms)}${summary.branch ? ` · branch ${summary.branch}` : ''}`, '');
  out.push('| Agent | Path | Status | Criteria | Time |', '|---|---|---|---|---|');
  for (const r of results) {
    const c = r.criteria || [];
    const n = (s: string): number => c.filter((x) => x.status === s).length;
    out.push(`| ${r.agent_id} | ${r.path || '-'} | ${ICON[r.status || ''] || ''} ${r.status} | ${n('passed')} passed, ${n('failed')} failed, ${n('inconclusive')} uncovered | ${secs(r.duration_ms)} |`);
  }
  if (summary.selection) {
    const sel = summary.selection;
    out.push('', `## Selection: ${sel.mode}${sel.base ? ` (compared with ${sel.base})` : ''}`, '');
    for (const [id, why] of Object.entries(sel.reasons)) out.push(`- **${id}**: ${why.join('; ')}`);
    for (const [id, why] of Object.entries(sel.skipped)) out.push(`- ${id} skipped: ${why}`);
  }
  if (summary.shard) out.push('', `Shard ${summary.shard.index} of ${summary.shard.total}.`);
  if (summary.clusters?.length) {
    out.push('', '## Failure clusters', '', 'Failures with the same signature share one investigation; its verdict is applied to every member.', '');
    out.push('| Cluster | Signature | Tests | Agents | Classification | Investigated by |', '|---|---|---|---|---|---|');
    for (const c of summary.clusters) out.push(`| ${c.id} | \`${c.signature.replace(/\|/g, '\\|')}\` | ${c.tests} | ${c.agents.join(', ')} | ${c.classification} | ${c.representative || '-'} |`);
    out.push('');
    for (const c of summary.clusters) if (c.classification.startsWith('test-defect') && c.agents.length > 1 && c.representative) out.push(`> Cluster ${c.id}: the repair is in ${c.representative}'s tests. The other agents keep failing until the proposed shared fix is applied (atf proposals).`);
  }
  if (summary.bugs?.length) {
    out.push('', '## Bug drafts', '');
    for (const b of summary.bugs) out.push(`- ${b.id}: ${b.file}${b.issue ? ` (filed as ${b.issue})` : ''}`);
  }
  if (summary.flaky?.length) {
    out.push('', '## Flaky tests', '');
    for (const f of summary.flaky) out.push(`- ${f.agent}: ${f.test}${f.rate != null ? ` (flaky in ${Math.round(f.rate * 100)}% of recent runs)` : ''}`);
  }
  if (summary.cost) {
    const c = summary.cost;
    out.push('', `AI: ${c.sessions} session(s), $${c.usd.toFixed(3)}${c.denied ? `, ${c.denied} refused by governance` : ''}${Object.keys(c.by_team).length ? ` · by team: ${Object.entries(c.by_team).map(([t, v]) => `${t} ${v.sessions} / $${v.usd.toFixed(3)}`).join(', ')}` : ''}`);
  }
  if (summary.proposals?.length) {
    out.push('', '## Proposed changes to shared capabilities', '');
    for (const p of summary.proposals) {
      const who = p.variants.map((v) => v.agents.join(' + ')).join(' / ');
      out.push(`- **${p.target}**: ${p.variants.length === 1 ? 'one proposal' : `${p.variants.length} different proposals`} from ${who}`);
      for (const v of p.variants) out.push(`  - ${v.files.join(', ')}`);
    }
  }
  for (const r of results) out.push('', ...agentSection(r));
  return out.join('\n') + '\n';
}

function agentSection(r: AgentResult): string[] {
  const out: string[] = [`## ${r.agent_id}: ${ICON[r.status || ''] || ''} ${r.status}`, ''];
  if (r.blocked_reason) out.push(`Blocked: ${r.blocked_reason}`, '');
  if (r.error) out.push('```', r.error.slice(0, 1500), '```', '');
  if (r.criteria?.length) {
    out.push('| Criterion | Status | Tests |', '|---|---|---|');
    for (const c of r.criteria) out.push(`| **${c.id}** ${c.text.replace(/\|/g, '\\|')} | ${ICON[c.status]} ${c.status} | ${c.tests.map((t) => `${t.title} (${t.status})`).join('<br>') || 'none'} |`);
    out.push('');
  }
  if (r.failures?.length) {
    out.push('Failures:');
    for (const f of r.failures) {
      out.push(`- **${f.test}** → ${f.classification} (${f.source}${f.cluster ? `, cluster ${f.cluster}` : ''}): ${f.reason}${f.disputed ? ` _Disputed: ${f.disputed}_` : ''}`);
      const ev = (f.evidence || []).map((e) => e.path).join(', ');
      if (ev) out.push(`  - evidence: ${ev}`);
    }
    out.push('');
  }
  const ch = r.automation_change;
  if (ch && (ch.applied.length || ch.proposed.length || ch.reverted.length)) {
    out.push('Automation changes:');
    for (const p of ch.applied) out.push(`- applied: ${p}`);
    for (const p of ch.proposed) out.push(`- proposed (not trusted until "atf approve ${r.agent_id}"): ${p}`);
    for (const v of ch.reverted) out.push(`- **reverted by ATF**: ${v.kind} ${v.path}: ${v.reasons.join('; ')}`);
    out.push('');
  }
  if (r.unsupported_claims?.length) {
    out.push('Unsupported claims (the agent said so, ATF did not observe it):');
    for (const u of r.unsupported_claims) out.push(`- ${u.id}: claimed ${u.claimed}, observed ${u.observed}`);
    out.push('');
  }
  if (r.sessions?.length) {
    out.push('AI sessions:');
    for (const s of r.sessions) out.push(`- ${s.task}: ${s.ok ? 'ok' : `failed (${s.error})`} · ${secs(s.usage?.duration_ms)}${s.usage?.cost_usd != null ? ` · $${s.usage.cost_usd.toFixed(3)}` : ''}${s.usage?.turns ? ` · ${s.usage.turns} turns` : ''} · transcript: ${s.transcript}`);
    out.push('');
  }
  if (r.notes?.length) {
    out.push('Notes from the agent (for the QA engineer):');
    for (const n of r.notes) out.push(`- (${n.session}) ${n.text}`);
    out.push('');
  }
  if (r.warnings?.length) {
    out.push('Warnings:');
    for (const w of r.warnings) out.push(`- ${w}`);
    out.push('');
  }
  return out;
}

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]);
const COLOR: Record<string, string> = { passed: '#15803d', failed: '#b91c1c', inconclusive: '#b45309', blocked: '#6b21a8', error: '#b91c1c' };

export function html(summary: RunSummary, results: AgentResult[]): string {
  const badge = (s: string | null | undefined): string => `<span class="b" style="background:${COLOR[s || ''] || '#475569'}">${esc(s)}</span>`;
  const cards = results.map((r) => {
    const rows = (r.criteria || []).map((c) => `<tr><td><b>${esc(c.id)}</b> ${esc(c.text)}</td><td>${badge(c.status)}</td><td>${c.tests.map((t) => `${esc(t.title)} <small>(${esc(t.status)})</small>`).join('<br>') || '<i>no test</i>'}</td></tr>`).join('');
    const fails = (r.failures || []).map((f) => `<li><b>${esc(f.test)}</b>: ${esc(f.classification)} <small>(${esc(f.source)})</small>. ${esc(f.reason)}${f.disputed ? `<br><i>Disputed: ${esc(f.disputed)}</i>` : ''}</li>`).join('');
    const reverted = (r.automation_change?.reverted || []).map((v) => `<li>Reverted ${esc(v.path)}: ${esc(v.reasons.join('; '))}</li>`).join('');
    const warn = (r.warnings || []).map((w) => `<li>${esc(w)}</li>`).join('');
    const notes = (r.notes || []).map((n) => `<li><small>${esc(n.session)}</small> ${esc(n.text)}</li>`).join('');
    return `<section><h2>${esc(r.agent_id)} ${badge(r.status)} <small>${esc(r.path || '')}</small></h2>
${r.blocked_reason ? `<p>Blocked: ${esc(r.blocked_reason)}</p>` : ''}${r.error ? `<pre>${esc(r.error.slice(0, 1500))}</pre>` : ''}
${rows ? `<table><tr><th>Acceptance criterion</th><th>Status</th><th>Tests</th></tr>${rows}</table>` : ''}
${fails ? `<h3>Failures</h3><ul>${fails}</ul>` : ''}${reverted ? `<h3>Quality gates</h3><ul>${reverted}</ul>` : ''}${notes ? `<h3>Notes from the agent</h3><ul>${notes}</ul>` : ''}${warn ? `<h3>Warnings</h3><ul>${warn}</ul>` : ''}</section>`;
  }).join('\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>ATF run ${esc(summary.run_id)}</title>
<style>body{font:15px/1.45 system-ui,Segoe UI,sans-serif;max-width:1100px;margin:24px auto;padding:0 16px;color:#0f172a}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}
.b{color:#fff;border-radius:4px;padding:1px 7px;font-size:13px}section{border:1px solid #e2e8f0;border-radius:8px;padding:4px 16px 12px;margin:16px 0}
small{color:#64748b}pre{background:#f8fafc;padding:8px;overflow:auto}</style></head><body>
<h1>ATF run ${badge(summary.outcome)}</h1>
<p>${esc(summary.run_id)} · provider ${esc(summary.provider)} · concurrency ${summary.concurrency} · ${secs(summary.duration_ms)}</p>
<table><tr><th>Agent</th><th>Path</th><th>Status</th><th>Time</th></tr>${summary.agents.map((a) => `<tr><td>${esc(a.id)}</td><td>${esc(a.path || '-')}</td><td>${badge(a.status)}</td><td>${secs(a.duration_ms)}</td></tr>`).join('')}</table>
${(summary.clusters || []).length ? `<section><h2>Failure clusters</h2><table><tr><th>Cluster</th><th>Signature</th><th>Tests</th><th>Agents</th><th>Classification</th><th>Investigated by</th></tr>${(summary.clusters || []).map((c) => `<tr><td>${esc(c.id)}</td><td><code>${esc(c.signature)}</code></td><td>${c.tests}</td><td>${esc(c.agents.join(', '))}</td><td>${badge(c.classification === 'product-defect' ? 'failed' : 'inconclusive').replace(/>[^<]*</, `>${esc(c.classification)}<`)}</td><td>${esc(c.representative || '-')}</td></tr>`).join('')}</table></section>` : ''}
${summary.cost ? `<p>AI: ${summary.cost.sessions} session(s), $${summary.cost.usd.toFixed(3)}${summary.cost.denied ? `, ${summary.cost.denied} refused by governance` : ''}</p>` : ''}
${(summary.proposals || []).length ? `<section><h2>Proposed changes to shared capabilities</h2><ul>${(summary.proposals || []).map((p) => `<li><b>${esc(p.target)}</b>: ${p.variants.map((v) => `${esc(v.agents.join(' + '))} <small>(${esc(v.files.join(', '))})</small>`).join(' / ')}</li>`).join('')}</ul></section>` : ''}
${cards}</body></html>`;
}

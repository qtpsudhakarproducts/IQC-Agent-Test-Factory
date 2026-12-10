// Bug drafts: one per cluster of product defects, not one per failing test. Each draft carries the
// acceptance criteria it breaks, expected and actual values, the tests that show it across agents,
// steps from the test code and links to evidence. Optionally filed to Jira (bugs.file: jira).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, writeJson } from './util';
import { clusterId } from './signature';
import type { AgentResult, AtfConfig, FailureReport } from './types';

export interface BugDraft {
  id: string;
  signature: string;
  title: string;
  criteria: string[];
  agents: string[];
  failures: (FailureReport & { agent: string })[];
  markdown: string;
  issue?: string;
}

function stepsFrom(file: string, line: number): string[] {
  try {
    const src = readFileSync(join(ROOT, file), 'utf8').split('\n');
    const out: string[] = [];
    for (let i = line; i < src.length && out.length < 12; i++) {
      const l = src[i].trim();
      if (l.startsWith('});')) break;
      if (l && !l.startsWith('//')) out.push(l.replace(/^await\s+/, '').replace(/;$/, ''));
    }
    return out;
  } catch { return []; }
}

export function draftBugs(results: AgentResult[], specOf: Record<string, string>): BugDraft[] {
  const byCluster = new Map<string, (FailureReport & { agent: string })[]>();
  for (const r of results) for (const f of r.failures || []) {
    if (f.classification !== 'product-defect') continue;
    const sig = f.signature || `test|${r.agent_id}|${f.test}`;
    byCluster.set(sig, [...(byCluster.get(sig) || []), { ...f, agent: r.agent_id }]);
  }
  return [...byCluster].map(([signature, failures]) => {
    const id = clusterId(signature);
    const criteria = [...new Set(failures.flatMap((f) => f.tags))];
    const agents = [...new Set(failures.map((f) => f.agent))];
    const first = failures[0];
    const what = signature.startsWith('assert|') ? signature.split('|')[1] : first.test;
    const title = `${what}: expected ${first.expected ?? 'the spec value'}, got ${first.received ?? 'something else'} (${criteria.join(', ')})`;
    const md = [
      `# ${title}`,
      '',
      `Cluster ${id} · ${failures.length} failing test(s) in ${agents.join(', ')} · classification: product defect`,
      '',
      '## Acceptance criteria broken',
      ...criteria.map((c) => `- ${c}${specOf[c] ? `: ${specOf[c]}` : ''}`),
      '',
      '## Expected and actual',
      ...failures.map((f) => `- **${f.test}** (${f.agent}): expected ${f.expected ?? '?'}, actual ${f.received ?? '?'}`),
      '',
      '## Why ATF calls it a product defect',
      first.reason,
      '',
      '## Steps (from the test)',
      ...stepsFrom(first.file, first.line).map((s, i) => `${i + 1}. ${s}`),
      '',
      '## Evidence',
      ...failures.flatMap((f) => (f.evidence || []).map((e) => `- ${f.agent}: ${e.path}`)),
      '',
      '_Draft by ATF. A person reviews it before it is filed._',
      '',
    ].join('\n');
    return { id, signature, title, criteria, agents, failures, markdown: md };
  });
}

export function writeBugDrafts(runDir: string, drafts: BugDraft[]): { id: string; file: string; issue?: string }[] {
  if (!drafts.length) return [];
  const dir = join(runDir, 'bugs');
  mkdirSync(dir, { recursive: true });
  const out = drafts.map((d) => {
    const file = join(dir, `${d.id}.md`);
    writeFileSync(file, d.markdown);
    return { id: d.id, file: file.slice(ROOT.length + 1), issue: d.issue };
  });
  writeJson(join(dir, 'bugs.json'), drafts.map(({ markdown, ...rest }) => rest));
  return out;
}

/** Files drafts to Jira once per cluster; the issue key is remembered in .atf/filed-bugs.json. */
export async function fileToJira(drafts: BugDraft[], config: AtfConfig): Promise<{ filed: BugDraft[]; errors: string[] }> {
  const c = config.spec_sources.jira || {};
  const base = process.env[c.base_url_env || 'JIRA_BASE_URL']?.replace(/\/$/, '');
  const email = process.env[c.email_env || 'JIRA_EMAIL'];
  const token = process.env[c.token_env || 'JIRA_API_TOKEN'];
  if (!base || !email || !token || !config.bugs.jira_project) return { filed: [], errors: ['Jira filing needs JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN and bugs.jira_project'] };
  const registryFile = join(config.root || ROOT, config.history.path, 'filed-bugs.json'); // kept with the history
  const registry: Record<string, string> = existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, 'utf8')) : {};
  const filed: BugDraft[] = [];
  const errors: string[] = [];
  for (const d of drafts) {
    if (registry[d.signature]) { d.issue = registry[d.signature]; continue; }
    const res = await fetch(`${base}/rest/api/2/issue`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ fields: { project: { key: config.bugs.jira_project }, issuetype: { name: config.bugs.issue_type || 'Bug' }, summary: d.title.slice(0, 250), description: d.markdown, labels: ['atf', `atf-${d.id}`] } }),
    });
    if (!res.ok) { errors.push(`${d.id}: Jira answered ${res.status}`); continue; }
    d.issue = (await res.json()).key;
    registry[d.signature] = d.issue!;
    filed.push(d);
  }
  mkdirSync(join(registryFile, '..'), { recursive: true });
  writeFileSync(registryFile, JSON.stringify(registry, null, 2));
  return { filed, errors };
}

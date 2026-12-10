// Spec sources: where acceptance criteria live. An agent's acceptance_criteria.source is either
//   a file in the repository          docs/features/coupons.md
//   a Jira issue                      jira:PAY-1423
//   a TestRail section                testrail:section/12   (or testrail:project/3/section/12)
// Remote sources are fetched by "atf sync-spec" (and at the start of every run) into
// .atf/spec-cache/<source>.md, in one normalized form. Discovery, fingerprints, quality gates and
// evaluation then read that file, so they work the same for every source, and each run keeps a
// copy of the exact spec it was judged against.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './util';
import type { AtfConfig } from './types';

export const isRemoteSource = (source: string): boolean => /^(jira|testrail):/.test(source);

export function specPath(source: string, root: string = ROOT): string {
  if (!isRemoteSource(source)) return join(root, source);
  return join(root, '.atf', 'spec-cache', source.replace(/[^A-Za-z0-9._-]/g, '_') + '.md');
}

export interface FetchedSpec {
  title: string;
  url: string;
  criteria: { id: string; text: string }[];
  details: string;
}

/** The normalized markdown every remote spec is cached as. */
export function toMarkdown(source: string, spec: FetchedSpec, fetchedAt = new Date().toISOString()): string {
  return [
    `# ${spec.title}`,
    '',
    `Source: ${source} · ${spec.url} · fetched ${fetchedAt}`,
    '',
    '## Acceptance criteria',
    '',
    ...spec.criteria.map((c) => `- [${c.id}] ${c.text.replace(/\s+/g, ' ').trim()}`),
    '',
    '## Details',
    '',
    spec.details.trim(),
    '',
  ].join('\n');
}

/**
 * Finds acceptance criteria in free text (a Jira description or field):
 * lines that start with an ID ("AC-1: ...", "* AC-2 - ...") or, failing that, the numbered list
 * under an "Acceptance criteria" heading (markdown "##", Jira wiki "h2." or a bold line).
 */
export function criteriaFromText(text: string, prefix = 'AC'): { id: string; text: string }[] {
  const lines = text.split(/\r?\n/);
  const withIds: { id: string; text: string }[] = [];
  for (const line of lines) {
    const m = /^\s*(?:[-*#]+\s*)?\*?\s*([A-Z][A-Z0-9]*-\d+)\s*\*?\s*[:.)\-–]\s*(.+)$/.exec(line);
    if (m && m[1].startsWith(prefix + '-')) withIds.push({ id: m[1], text: m[2].trim() });
  }
  if (withIds.length) return withIds;
  const start = lines.findIndex((l) => /^\s*(?:#{1,6}\s*|h\d\.\s*|\*)?\s*acceptance criteria\s*:?\s*\*?\s*$/i.test(l));
  if (start < 0) return [];
  const out: { id: string; text: string }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#{2,6}\s|h\d\.\s)/.test(line)) break; // a new heading (a single "# " is a Jira list item)
    const m = /^\s*(?:(\d+)[.)]|#)\s+(.+)$/.exec(line);
    if (m) out.push({ id: `${prefix}-${out.length + 1}`, text: m[2].trim() });
  }
  return out;
}

const basic = (user: string, secret: string): string => 'Basic ' + Buffer.from(`${user}:${secret}`).toString('base64');

function env(name: string | undefined, what: string): string {
  const v = name ? process.env[name] : undefined;
  if (!v) throw new Error(`${what}: set the environment variable ${name}`);
  return v.replace(/\/$/, '');
}

async function getJson(url: string, auth: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
  return res.json();
}

export async function fetchJira(key: string, config: AtfConfig): Promise<FetchedSpec> {
  const c = config.spec_sources.jira || {};
  const base = env(c.base_url_env, 'Jira base URL');
  const auth = basic(env(c.email_env, 'Jira email'), env(c.token_env, 'Jira API token'));
  const field = c.field || 'description';
  const issue = await getJson(`${base}/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,description,${encodeURIComponent(field)}`, auth);
  const raw = issue.fields?.[field];
  const text = typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : '';
  const criteria = criteriaFromText(text);
  if (!criteria.length) throw new Error(`Jira ${key}: no acceptance criteria found in field "${field}"`);
  return { title: `${key}: ${issue.fields?.summary || ''}`.trim(), url: `${base}/browse/${key}`, criteria, details: text };
}

export async function fetchTestRail(ref: string, config: AtfConfig): Promise<FetchedSpec> {
  const c = config.spec_sources.testrail || {};
  const base = env(c.base_url_env, 'TestRail URL');
  const auth = basic(env(c.user_env, 'TestRail user'), env(c.key_env, 'TestRail API key'));
  const m = /^(?:project\/(\d+)\/)?section\/(\d+)$/.exec(ref);
  if (!m) throw new Error(`TestRail source "${ref}": use testrail:section/<id> or testrail:project/<id>/section/<id>`);
  const project = m[1] || String(c.project_id || '');
  if (!project) throw new Error('TestRail: set spec_sources.testrail.project_id or use testrail:project/<id>/section/<id>');
  const data = await getJson(`${base}/index.php?/api/v2/get_cases/${project}&section_id=${m[2]}`, auth);
  const cases: any[] = Array.isArray(data) ? data : data.cases || [];
  if (!cases.length) throw new Error(`TestRail section ${m[2]}: no cases`);
  const criteria = cases.map((tc) => ({ id: `C${tc.id}`, text: String(tc.title || '') }));
  const details = cases.map((tc) => {
    const steps = (tc.custom_steps_separated || []).map((s: any, i: number) => `  ${i + 1}. ${s.content || ''} → ${s.expected || ''}`).join('\n');
    return [`### C${tc.id} ${tc.title || ''}`, tc.custom_preconds ? `Preconditions: ${tc.custom_preconds}` : '', steps, tc.custom_expected ? `Expected: ${tc.custom_expected}` : ''].filter(Boolean).join('\n');
  }).join('\n\n');
  return { title: `TestRail section ${m[2]}`, url: `${base}/index.php?/suites/view/${project}&group_id=${m[2]}`, criteria, details };
}

/** Fetches every remote source the agents use into .atf/spec-cache. Returns what failed. */
export async function syncSpecs(config: AtfConfig, sources: string[], root: string = ROOT): Promise<{ synced: string[]; errors: string[] }> {
  const synced: string[] = [];
  const errors: string[] = [];
  for (const source of [...new Set(sources)].filter(isRemoteSource)) {
    try {
      const [, kind, ref] = /^(\w+):(.+)$/.exec(source)!;
      const spec = kind === 'jira' ? await fetchJira(ref, config) : await fetchTestRail(ref, config);
      const file = specPath(source, root);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, toMarkdown(source, spec));
      synced.push(source);
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`);
    }
  }
  return { synced, errors };
}

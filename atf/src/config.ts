// Loads atf.config.yaml and fills in defaults.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, readYaml } from './util';
import type { AtfConfig } from './types';

const DEFAULTS: Omit<AtfConfig, 'root'> = {
  agents_dir: 'agents',
  environment: null,
  concurrency: 2,
  provider: 'none',
  providers: {
    claude: { command: 'claude', model: null },
    copilot: { command: 'copilot', model: null },
    command: { command: null, args: [] },
  },
  pipeline: { fail_on: ['failed', 'error', 'blocked'] },
  ignore_paths: [],
  isolation: 'lock',
  output: { mode: 'working-tree', remote: 'origin' },
  flaky: { retries: 1, counts_as: 'passed', quarantine_rate: 0.2, window: 20 },
  triage: { cluster: true },
  bugs: { draft: true, file: 'none', issue_type: 'Bug' },
  history: { path: '.atf/history' },
  selection: { unmatched: 'all', always: [] },
  governance: {},
  spec_sources: {
    jira: { base_url_env: 'JIRA_BASE_URL', email_env: 'JIRA_EMAIL', token_env: 'JIRA_API_TOKEN', field: 'description' },
    testrail: { base_url_env: 'TESTRAIL_URL', user_env: 'TESTRAIL_USER', key_env: 'TESTRAIL_API_KEY' },
  },
};

type Section = 'output' | 'flaky' | 'triage' | 'bugs' | 'history' | 'selection' | 'governance' | 'pipeline';

export function loadConfig(root: string = ROOT): AtfConfig {
  const file = join(root, 'atf.config.yaml');
  const user = existsSync(file) ? readYaml(file) || {} : {};
  const merged: any = { ...DEFAULTS, ...user, root };
  for (const k of ['output', 'flaky', 'triage', 'bugs', 'history', 'selection', 'governance', 'pipeline'] as Section[]) {
    merged[k] = { ...(DEFAULTS as any)[k], ...(user[k] || {}) };
  }
  merged.providers = { ...DEFAULTS.providers, ...(user.providers || {}) };
  merged.spec_sources = {
    jira: { ...DEFAULTS.spec_sources.jira, ...(user.spec_sources?.jira || {}) },
    testrail: { ...DEFAULTS.spec_sources.testrail, ...(user.spec_sources?.testrail || {}) },
  };
  return merged as AtfConfig;
}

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
};

export function loadConfig(root: string = ROOT): AtfConfig {
  const file = join(root, 'atf.config.yaml');
  const user = existsSync(file) ? readYaml(file) || {} : {};
  return {
    ...DEFAULTS,
    ...user,
    providers: { ...DEFAULTS.providers, ...(user.providers || {}) },
    pipeline: { ...DEFAULTS.pipeline, ...(user.pipeline || {}) },
    root,
  };
}

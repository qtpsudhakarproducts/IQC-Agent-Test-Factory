// Capability registry: what an agent may do, translated into each provider's tool permissions.
// An agent's agent.yaml lists capabilities by name; ATF decides what that means for each CLI.

import type { Agent } from './types';

interface Capability {
  description: string;
  claude: string[];
  copilot: string[];
}

export const CAPABILITIES: Record<string, Capability> = {
  browser: {
    description: 'Run the agent\'s Playwright tests against the app (npx playwright test).',
    claude: ['Bash(npx playwright test *)', 'Bash(npx playwright show-trace *)'],
    copilot: ['shell(npx playwright test:*)', 'shell(npx playwright show-trace:*)'],
  },
  'shared-page-objects': {
    description: 'Read shared/ page objects and fixtures. Changes to shared/ are proposed, never applied by the agent.',
    claude: [],
    copilot: [],
  },
};

// Every agent can read and search the repository and write files. ATF itself enforces where
// writes may land (agents/<id>/internal/ only) by checking the repository after the session.
const BASE: Record<string, string[]> = {
  claude: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'MultiEdit'],
  copilot: ['read', 'write'],
};

const DENY: Record<string, string[]> = {
  claude: ['Bash(git *)', 'Bash(rm *)', 'Bash(curl *)', 'Bash(npm *)', 'WebFetch', 'WebSearch'],
  copilot: ['shell(git:*)', 'shell(rm:*)', 'shell(curl:*)', 'shell(npm:*)', 'url'],
};

export function toolsFor(provider: string, agent: Agent): { allow: string[]; deny: string[] } {
  const allow = [...(BASE[provider] || [])];
  for (const cap of agent.def.capabilities.allow || []) allow.push(...((CAPABILITIES[cap] as unknown as Record<string, string[]> | undefined)?.[provider] || []));
  return { allow, deny: [...(DENY[provider] || [])] };
}

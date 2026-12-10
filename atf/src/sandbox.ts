// Sandboxes: with isolation: sandbox, each AI session works in its own copy of the repository,
// so sessions for different agents run in parallel instead of taking turns. Like a git worktree,
// but it also carries uncommitted changes (a spec edited locally, an agent not committed yet).
// After the session, ATF's quality gates compare the sandbox with what it started from, and only
// the allowed changes (files in the agent's own folder) are copied back into the repository.
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from './util';

const SKIP = new Set(['node_modules', '.git', '.atf', 'test-results', 'playwright-report', '.atf-session']);

/** Sandboxes live outside the repository (a copy cannot sit inside what it copies). */
export const sandboxRoot = (runId: string): string => join(process.env.ATF_SANDBOX_DIR || join(tmpdir(), 'atf-sandboxes'), runId);

export interface Sandbox {
  dir: string;
  remove(): void;
}

export function createSandbox(dir: string, root: string = ROOT, ignore: string[] = []): Sandbox {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(root, dir, {
    recursive: true,
    filter: (src) => {
      const r = relative(root, src).split(sep).join('/');
      if (!r) return true;
      if (SKIP.has(r.split('/').pop()!)) return false;
      return !ignore.some((i) => r === i || r.startsWith(i.replace(/\/?$/, '/')));
    },
  });
  if (existsSync(join(root, 'node_modules'))) symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction');
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Copies accepted changes (repository-relative paths) from the sandbox into the repository. */
export function copyBack(sandboxDir: string, paths: string[], root: string = ROOT): void {
  for (const p of paths) {
    const from = join(sandboxDir, p);
    const to = join(root, p);
    if (existsSync(from)) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); }
    else if (existsSync(to)) unlinkSync(to);
  }
}

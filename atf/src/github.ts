// Pull-request output: with output.mode: pull-request, each agent's accepted changes (tests,
// atf.lock.json, memory.json, proposals) go to their own branch and pull request, so the owning
// team reviews them through CODEOWNERS and the merge queue, like any other change.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT } from './util';
import type { AgentResult, AtfConfig } from './types';

const git = (args: string[], cwd: string = ROOT): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Files under an agent's folder that differ from HEAD (changed or new). */
export function agentChanges(relDir: string, root: string = ROOT): string[] {
  // -z: NUL-separated, unquoted, and no trimming that would eat a status column.
  const raw = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all', '--', relDir], { cwd: root, encoding: 'utf8' });
  const parts = raw.split('\0').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i].slice(0, 2);
    out.push(parts[i].slice(3));
    if (status.startsWith('R') || status.startsWith('C')) i++; // the next entry is the old name
  }
  return out;
}

function repoSlug(remote: string, root: string): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const url = git(['remote', 'get-url', remote], root);
    return /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url)?.[1] || null;
  } catch { return null; }
}

export interface PrResult { agent: string; branch: string; files: string[]; url?: string; error?: string }

export async function openPullRequests(results: AgentResult[], dirs: Record<string, string>, config: AtfConfig, runId: string, root: string = ROOT): Promise<PrResult[]> {
  const remote = config.output.remote || 'origin';
  const base = config.output.base || process.env.GITHUB_BASE_REF || git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  const out: PrResult[] = [];
  for (const r of results) {
    const files = agentChanges(dirs[r.agent_id], root);
    if (!files.length) continue;
    const branch = `atf/${r.agent_id}/${runId.slice(0, 19).replace(/[^0-9TZ-]/g, '')}`;
    const tmp = join(root, '.atf', 'pr', r.agent_id);
    try {
      rmSync(tmp, { recursive: true, force: true });
      git(['worktree', 'add', '-q', '-b', branch, tmp, 'HEAD'], root);
      for (const f of files) {
        const from = join(root, f);
        const to = join(tmp, f);
        if (existsSync(from)) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); } else if (existsSync(to)) unlinkSync(to);
      }
      git(['add', '-A', '--', ...files], tmp);
      git(['-c', 'user.name=ATF', '-c', 'user.email=atf@users.noreply.github.com', 'commit', '-q', '-m', `ATF ${r.agent_id}: ${r.path} (${r.status})\n\nRun ${runId}. Changes accepted by ATF's quality gates; review before merging.`], tmp);
      git(['push', '-q', remote, `${branch}:${branch}`], tmp);
      const pr: PrResult = { agent: r.agent_id, branch, files };
      const slug = repoSlug(remote, root);
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (slug && token) {
        const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
        const body = [
          `ATF run \`${runId}\` · agent **${r.agent_id}** · ${r.path} · result **${r.status}**`,
          '',
          ...(r.criteria || []).map((c) => `- ${c.id}: ${c.status}`),
          '',
          'Files:', ...files.map((f) => `- \`${f}\``),
          '',
          ...(r.notes || []).map((n) => `> Agent note (${n.session}): ${n.text}`),
          '',
          'Opened by the Agent Test Framework. CODEOWNERS decides who reviews.',
        ].join('\n');
        const res = await fetch(`${api}/repos/${slug}/pulls`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `ATF: ${r.agent_id} ${r.path} (${runId.slice(0, 10)})`, head: branch, base, body }),
        });
        if (res.ok) pr.url = (await res.json()).html_url;
        else pr.error = `GitHub answered ${res.status}`;
      } else {
        pr.error = 'branch pushed; no GITHUB_TOKEN or GitHub remote, so no pull request was opened';
      }
      out.push(pr);
    } catch (e) {
      out.push({ agent: r.agent_id, branch, files, error: String((e as Error).message).split('\n')[0] });
    } finally {
      try { git(['worktree', 'remove', '--force', tmp], root); } catch { rmSync(tmp, { recursive: true, force: true }); }
    }
  }
  return out;
}

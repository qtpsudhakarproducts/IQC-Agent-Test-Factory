// Small helpers shared by the framework.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import YAML from 'yaml';

export const ROOT = process.env.ATF_ROOT || process.cwd();

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export const readYaml = (file: string): any => YAML.parse(readFileSync(file, 'utf8'));

export const readText = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

export function writeJson(file: string, data: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

export function readJson<T = any>(file: string | URL, fallback: T | null = null): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** "90s" | "10m" | "1h" → milliseconds */
export function parseDuration(text: string | undefined, fallbackMs: number): number {
  const m = /^(\d+)(s|m|h)$/.exec(String(text ?? ''));
  if (!m) return fallbackMs;
  const unit: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };
  return Number(m[1]) * unit[m[2]];
}

/** Forward-slash path relative to the repository root. */
export const rel = (abs: string, root: string = ROOT): string => relative(root, abs).split(sep).join('/');

const SKIP_DIRS = new Set(['node_modules', '.git', '.atf', 'test-results', 'playwright-report', '.atf-session']);

/** All files under dir (absolute paths), skipping build and run folders. */
export function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

export function newRunId(date: Date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

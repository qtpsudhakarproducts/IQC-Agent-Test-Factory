// Quality gates ATF enforces around every agent session. The agent is asked to follow the rules;
// these checks make sure it did, after the session, from the files on disk:
//   1. Write scope: an agent may only change files in its own agents/<id>/internal/ folder.
//   2. Protected expectations: an existing expected value may not be changed or removed,
//      and tests may not be skipped, marked fixme or focused.
//   3. Traceability: every test carries the tag of one of the agent's criteria.
//   4. Spec values: expected values should be traceable to the spec (a warning, for a person to review).
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT, walk, rel, sha256 } from './util';
import type { Agent, FileChange, GuardResult } from './types';

type Snapshot = Map<string, { hash: string; content: Buffer }>;

/** Remembers the content of every file in the repository (outside build and run folders). */
export function snapshot(root: string = ROOT, ignore: string[] = []): Snapshot {
  const files: Snapshot = new Map();
  for (const abs of walk(root)) {
    const p = rel(abs, root);
    if (ignore.some((i) => p === i || p.startsWith(i.replace(/\/?$/, '/')))) continue;
    const content = readFileSync(abs);
    files.set(p, { hash: sha256(content), content });
  }
  return files;
}

/** Files added, changed or removed since the snapshot. */
export function diffSnapshot(before: Snapshot, root: string = ROOT, ignore: string[] = []): FileChange[] {
  const after = snapshot(root, ignore);
  const changes: FileChange[] = [];
  for (const [p, a] of after) {
    const b = before.get(p);
    if (!b) changes.push({ path: p, kind: 'added', after: a.content.toString('utf8') });
    else if (b.hash !== a.hash) changes.push({ path: p, kind: 'changed', before: b.content.toString('utf8'), after: a.content.toString('utf8') });
  }
  for (const [p, b] of before) if (!after.has(p)) changes.push({ path: p, kind: 'removed', before: b.content.toString('utf8') });
  return changes;
}

export function revert(change: FileChange, root: string = ROOT): void {
  const abs = join(root, change.path);
  if (change.kind === 'added') unlinkSync(abs);
  else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, change.before ?? ''); }
}

const MATCHERS = 'toHaveText|toContainText|toHaveValue|toHaveValues|toHaveCount|toHaveURL|toHaveTitle|toHaveAttribute|toBe|toEqual|toStrictEqual|toMatch|toContain|toBeCloseTo|toBeGreaterThan|toBeLessThan';

/** Every expected value in a test file, as "matcher(argument)" strings. */
export function expectations(source: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\.(?:not\\.)?(${MATCHERS})\\(([^;]*?)\\)\\s*;`, 'g');
  for (const m of source.matchAll(re)) out.push(`${m[1]}(${m[2].replace(/\s+/g, ' ').trim()})`);
  return out;
}

const countOf = (list: string[]): Map<string, number> => list.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map<string, number>());
const FORBIDDEN = /\b(?:test|it|describe)\.(?:skip|fixme|only|fail)\s*\(|\btest\.describe\.(?:skip|fixme|only)\s*\(/;

/** The quoted string values inside one expectation, e.g. toHaveText('₹900') → ['₹900']. */
const literalsOf = (expectation: string): string[] => [...expectation.matchAll(/(['"`])((?:(?!\1).)+)\1/g)].map((m) => m[2]);

/** True when a value appears in the spec, word for word or as words the spec uses. */
export function traced(value: string, specText: string): boolean {
  const spec = specText.replace(/\s+/g, ' ');
  if (spec.includes(value)) return true;
  const words = new Set(spec.split(/[^\p{L}\p{N}₹%]+/u).filter(Boolean));
  const tokens = value.split(/[^\p{L}\p{N}₹%]+/u).filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => words.has(t));
}

/**
 * Problems with a change to one test file. An empty list means the change is allowed.
 * An expected value may only disappear when the spec no longer contains it (the spec changed);
 * an expected value the spec still states is protected. Without specText every value is protected.
 */
export function checkTestChange(before: string, after: string, specText?: string): string[] {
  const problems: string[] = [];
  if (before) {
    const was = countOf(expectations(before));
    const now = countOf(expectations(after));
    let retired = 0;
    for (const [e, n] of was) {
      const lost = n - (now.get(e) || 0);
      if (lost <= 0) continue;
      const values = literalsOf(e);
      // Exact match only: a value counts as retired only when the spec no longer contains it word for word.
      const spec = specText?.replace(/\s+/g, ' ');
      const outdated = spec !== undefined && values.length > 0 && values.every((v) => !spec.includes(v));
      if (outdated) retired += lost;
      else problems.push(`removed or changed the expected value ${e}${specText !== undefined ? ', which the spec still states' : ''}`);
    }
    const expectsBefore = (before.match(/\bexpect\s*\(/g) || []).length;
    const expectsAfter = (after.match(/\bexpect\s*\(/g) || []).length;
    // Only expectations the spec retired may go away; every other expect() must stay.
    if (expectsAfter < expectsBefore - retired) problems.push(`reduced the number of expect() calls from ${expectsBefore} to ${expectsAfter}`);
  }
  if (FORBIDDEN.test(after) && !(before && FORBIDDEN.test(before))) problems.push('added test.skip, test.fixme, test.only or test.fail');
  return problems;
}

/** Titles of tests in a file that carry none of the given criterion tags. */
export function untaggedTests(source: string, ids: string[]): string[] {
  const out: string[] = [];
  const re = /\btest\(\s*(['"`])(.*?)\1\s*,\s*(\{[^}]*\})?/g;
  for (const m of source.matchAll(re)) {
    const tags = [...(m[3] || '').matchAll(/@([A-Z]+-\d+)/g)].map((x) => x[1]);
    if (!tags.some((t) => ids.includes(t))) out.push(m[2]);
  }
  return out;
}

/** Expected string values in a test file that cannot be traced to the spec text. */
export function untracedValues(source: string, specText: string): string[] {
  const out = new Set<string>();
  for (const e of expectations(source)) for (const v of literalsOf(e)) if (!traced(v, specText)) out.add(v);
  return [...out];
}

/**
 * Applies the gates to everything an agent session changed. Changes that break a gate are reverted.
 * Returns { applied: [...paths], reverted: [{ path, reasons }], warnings: [...] }.
 */
export function enforce(
  agent: Agent,
  changes: FileChange[],
  { specText, mode = 'apply', root = ROOT }: { specText: string; mode?: 'apply' | 'propose'; root?: string },
): GuardResult {
  const own = `${agent.relDir}/internal/`;
  const ids = agent.criteria.map((c) => c.id);
  const result: GuardResult = { applied: [], reverted: [], proposed: [], warnings: [] };

  for (const ch of changes) {
    const reasons: string[] = [];
    if (!ch.path.startsWith(own)) {
      reasons.push(`outside the agent's folder (${own})`);
    } else if (ch.path.endsWith('.spec.ts')) {
      if (ch.kind === 'removed') reasons.push('deleted a test file');
      else {
        const after = ch.after ?? '';
        reasons.push(...checkTestChange(ch.before || '', after, specText));
        const untagged = untaggedTests(after, ids);
        if (untagged.length) reasons.push(`tests without a criterion tag (${ids.join(', ')}): ${untagged.join('; ')}`);
        const untraced = untracedValues(after, specText);
        if (untraced.length) result.warnings.push(`${ch.path}: expected values not found in the spec: ${untraced.join(', ')}`);
      }
    }
    if (reasons.length) {
      revert(ch, root);
      result.reverted.push({ path: ch.path, kind: ch.kind, reasons });
    } else if (mode === 'propose') {
      // Kept in the working tree for a person to review, but not trusted: ATF does not record it
      // as verified until someone runs "atf approve <agent>".
      result.proposed.push(ch.path);
    } else {
      result.applied.push(ch.path);
    }
  }
  return result;
}

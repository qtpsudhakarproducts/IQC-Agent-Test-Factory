// Reads acceptance criteria from a spec (a feature document in docs/features/).
// The criteria are the numbered list under the "## Acceptance criteria" heading:
// item 1 becomes <prefix>-1, item 2 becomes <prefix>-2, and so on. A line "- [ID] text" keeps its own ID
// (the form spec sources such as Jira and TestRail are cached in).
import { readText } from './util';
import type { Criterion } from './types';

export function parseCriteria(markdown: string, prefix = 'AC'): Criterion[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Acceptance criteria\s*$/i.test(l));
  if (start < 0) return [];
  const criteria: Criterion[] = [];
  let current: Criterion | null = null;
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const own = /^[-*]\s+\[([A-Za-z][\w./-]*)\]\s+(.*)$/.exec(line);
    if (own) {
      current = { id: own[1], text: own[2].trim() };
      criteria.push(current);
      continue;
    }
    const m = /^(\d+)\.\s+(.*)$/.exec(line);
    if (m) {
      current = { id: `${prefix}-${m[1]}`, text: m[2].trim() };
      criteria.push(current);
    } else if (current && /^\s{2,}\S/.test(line)) {
      current.text += ' ' + line.trim(); // continuation line
    } else if (line.trim() === '') {
      current = null;
    }
  }
  return criteria.map((c) => ({ ...c, text: c.text.replace(/\*\*/g, '') }));
}

export function loadCriteria(file: string, prefix?: string): Criterion[] {
  return parseCriteria(readText(file), prefix);
}

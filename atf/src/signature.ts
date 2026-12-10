// Failure signatures for clustering. Failures with the same signature very likely share one cause,
// so ATF investigates each cluster once, across agents, instead of once per failing test.
//   assert|<locator>|<matcher>     an assertion on the same element failed (e.g. the discount is wrong)
//   locator|<locator>              the same element could not be found (e.g. a renamed button)
//   environment                    the app or browser was not reachable
//   code|<error type>              the test code itself failed
//   other|<first line>             anything else, by its first line with numbers removed
import type { TestResult } from './types';

const LOCATOR = /((?:page\.)?(?:getBy\w+|locator)\((?:[^()]|\([^()]*\))*\)(?:\.(?:first|last|nth|getBy\w+|locator)\((?:[^()]|\([^()]*\))*\))*)/;

export function failureSignature(test: Pick<TestResult, 'error'>): string {
  const err = test.error || '';
  if (/ECONNREFUSED|net::ERR_|browserType\.launch|Executable doesn't exist/i.test(err)) return 'environment';
  const matcher = /expect\([^)]*\)\.(?:not\.)?(\w+)\(/.exec(err)?.[1];
  const locatorLine = /Locator:\s*(.+)/.exec(err)?.[1]?.trim();
  if (matcher && /Expected|Received/.test(err)) {
    return `assert|${normalize(locatorLine || LOCATOR.exec(err)?.[1] || '?')}|${matcher}`;
  }
  const waiting = /waiting for\s+(.+)/.exec(err)?.[1];
  if (waiting || /element\(s\) not found|strict mode violation/.test(err)) {
    const loc = LOCATOR.exec(waiting || err)?.[1] || waiting || '?';
    return `locator|${normalize(loc)}`;
  }
  const code = /\b(SyntaxError|TypeError|ReferenceError)\b/.exec(err)?.[1];
  if (code) return `code|${code}`;
  return `other|${normalize(err.split('\n')[0]).replace(/\d+/g, 'N').slice(0, 120)}`;
}

const normalize = (s: string): string => s.replace(/^page\./, '').replace(/\s+/g, ' ').trim();

/** A short, stable id for a signature, for file names and links. */
export function clusterId(signature: string): string {
  let h = 2166136261;
  for (const ch of signature) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return 'c' + (h >>> 0).toString(36);
}

// Deterministic failure classification, used with no AI and to cross-check an agent's own verdict.
//   product-defect: an assertion on a value from the spec failed; the app disagrees with the spec
//   test-defect:    the test could not find or drive the page (locator, wait, test code)
//   environment:    the app or browser was not reachable
//   unknown:        none of the above; a person or an agent has to look
import type { Classification, FailureReport, TestResult, Verdict } from './types';

export function classify(test: TestResult, specText: string): Verdict {
  const err = test.error || '';
  if (/ECONNREFUSED|net::ERR_|browserType\.launch|Executable doesn't exist|Target page, context or browser has been closed/i.test(err)) {
    return { classification: 'environment', reason: 'The app or the browser was not reachable.' };
  }
  const expected = /Expected(?: string| pattern| value)?:\s*(.+)/.exec(err)?.[1]?.trim();
  const received = /Received(?: string| value)?:\s*(.+)/.exec(err)?.[1]?.trim();
  if (expected && received) {
    const value = expected.replace(/^["'`]|["'`]$/g, '');
    const inSpec = value && specText.includes(value);
    return {
      classification: inSpec ? 'product-defect' : 'unknown',
      reason: inSpec
        ? `The app shows ${received}; the spec says ${expected}.`
        : `Expected ${expected}, received ${received}; the expected value is not in the spec, so a person should check the test.`,
      expected,
      received,
    };
  }
  if (/element\(s\) not found|waiting for (getBy|locator)|strict mode violation|resolved to \d+ elements/i.test(err)) {
    return { classification: 'test-defect', reason: 'The test could not find the element it needed (locator or page change).' };
  }
  if (/SyntaxError|TypeError|ReferenceError|is not a function/.test(err)) {
    return { classification: 'test-defect', reason: 'The test code itself failed.' };
  }
  return { classification: 'unknown', reason: 'Could not classify from the error alone.' };
}

/**
 * An agent may classify a failure itself. ATF accepts that unless it would explain away a spec
 * value: a failed assertion on a value from the spec stays a product defect.
 */
export function reconcile(
  own: Verdict,
  agentVerdict?: { classification: Classification; reason?: string } | null,
): Pick<FailureReport, 'classification' | 'reason' | 'source' | 'disputed' | 'atf' | 'expected' | 'received'> {
  if (!agentVerdict) return { ...own, source: 'atf' };
  if (own.classification === 'product-defect' && agentVerdict.classification !== 'product-defect') {
    return { ...own, source: 'atf', disputed: `The agent said "${agentVerdict.classification}" (${agentVerdict.reason || 'no reason'}), but the expected value comes from the spec.` };
  }
  return { classification: agentVerdict.classification, reason: agentVerdict.reason || '', source: 'agent', atf: own.classification, expected: own.expected, received: own.received };
}

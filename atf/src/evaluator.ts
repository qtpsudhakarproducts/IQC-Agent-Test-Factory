// Evaluation engine: decides, separately from anything the agent says, whether each acceptance
// criterion is met. A criterion passes only when at least one test tagged with its ID ran and every
// such test passed. The agent's own claims are compared with this result, never used instead of it.
import type { Agent, AgentStatus, Claims, CriterionResult, CriterionStatus, Evaluation, Execution } from './types';

export function evaluate(agent: Agent, execution: Execution, flakyCountsAs: 'passed' | 'inconclusive' = 'passed'): Evaluation {
  const tests = execution.tests || [];
  const criteria: CriterionResult[] = agent.criteria.map((c) => {
    const covering = tests.filter((t) => t.tags.includes(c.id));
    const ran = covering.filter((t) => t.status !== 'skipped');
    let status: CriterionStatus;
    if (ran.length === 0) status = 'inconclusive'; // no evidence either way
    else if (ran.some((t) => t.status !== 'passed' && t.status !== 'flaky')) status = 'failed';
    else if (flakyCountsAs === 'inconclusive' && ran.some((t) => t.status === 'flaky')) status = 'inconclusive';
    else status = 'passed';
    return {
      id: c.id,
      text: c.text,
      status,
      tests: covering.map((t) => ({ title: t.title, status: t.status })),
      evidence: [
        ...(execution.reportFile ? [execution.reportFile] : []),
        ...covering.flatMap((t) => t.evidence.map((e) => e.path)),
      ],
    };
  });

  // Tests that cover no criterion of this agent prove nothing about its objective.
  const known = new Set(agent.criteria.map((c) => c.id));
  const untraced = tests.filter((t) => !t.tags.some((x) => known.has(x))).map((t) => t.title);

  let status: AgentStatus;
  if (!execution.ok && tests.length === 0) status = 'error';
  else if (criteria.some((c) => c.status === 'failed')) status = 'failed';
  else if (criteria.some((c) => c.status === 'inconclusive')) status = agent.def.evaluation.allow_inconclusive ? 'inconclusive' : 'failed';
  else status = 'passed';

  return { status, criteria, untraced };
}

/** Compares what the agent claimed with what ATF observed. Returns the claims ATF could not support. */
export function checkClaims(claims: Claims | null, evaluation: Evaluation): { id: string; claimed: string; observed: string }[] {
  if (!claims || !Array.isArray(claims.criteria)) return [];
  const unsupported: { id: string; claimed: string; observed: string }[] = [];
  for (const claim of claims.criteria) {
    const seen = evaluation.criteria.find((c) => c.id === claim.id);
    if (!seen) unsupported.push({ id: claim.id, claimed: claim.status, observed: 'not an agent criterion' });
    else if (claim.status === 'passed' && seen.status !== 'passed') unsupported.push({ id: claim.id, claimed: 'passed', observed: seen.status });
  }
  return unsupported;
}

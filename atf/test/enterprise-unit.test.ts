// Unit tests for the enterprise modules: signatures, selection, shards, governance, spec sources,
// bug filing and the CI workflow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failureSignature, clusterId } from '../src/signature';
import { selectAffected, changedFiles } from '../src/selection';
import { planShards, parseShard } from '../src/shard';
import { globMatch, effectivePolicies, Budget } from '../src/governance';
import { criteriaFromText, syncSpecs, specPath, toMarkdown } from '../src/specsources';
import { parseCriteria } from '../src/spec';
import { fileToJira, type BugDraft } from '../src/bugs';
import { discover } from '../src/discover';
import { loadConfig } from '../src/config';
import { git, repo } from './helpers';
import type { Agent, AtfConfig } from '../src/types';

const config = loadConfig(repo);
const agents = discover(config).agents;
const byId = (id: string) => agents.find((a) => a.id === id)!;

test('signatures group failures by element and kind, not by test or value', () => {
  const a = failureSignature({ error: "Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId('discount')\nExpected string: \"₹100\"\nReceived string: \"₹200\"" });
  const b = failureSignature({ error: "Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId('discount')\nExpected string: \"₹150\"\nReceived string: \"₹300\"" });
  assert.equal(a, "assert|getByTestId('discount')|toHaveText");
  assert.equal(a, b);
  const c = failureSignature({ error: "Test timeout of 4000ms exceeded.\nError: locator.click: Test timeout\nCall log:\n  - waiting for getByRole('button', { name: 'Apply coupon' })" });
  assert.equal(c, "locator|getByRole('button', { name: 'Apply coupon' })");
  assert.equal(failureSignature({ error: 'page.goto: net::ERR_CONNECTION_REFUSED' }), 'environment');
  assert.match(clusterId(a), /^c[0-9a-z]+$/);
});

test('--affected maps a change to the agents it can affect, with reasons', () => {
  const spec = selectAffected(agents, ['docs/features/cart.md'], config);
  assert.deepEqual(spec.selected.map((a) => a.id), ['cart-validation', 'coupon-rejections']);
  assert.match(spec.reasons['cart-validation'][0], /spec changed/);
  assert.match(spec.reasons['coupon-rejections'][0], /needs generate/, 'an agent with work to do is always selected');
  const coupons = selectAffected(agents, ['docs/features/coupons.md'], config);
  assert.deepEqual(coupons.selected.map((a) => a.id).sort(), ['cart-validation', 'coupon-pricing', 'coupon-rejections'], 'cart comes along as a dependency');
  assert.ok(coupons.reasons['cart-validation'].some((r) => r.startsWith('dependency of')));
  const shared = selectAffected(agents, ['shared/pages/checkout.page.ts'], config);
  assert.equal(shared.selected.length, 3);
  const framework = selectAffected(agents, ['atf/src/worker.ts'], config);
  assert.equal(framework.selected.length, 3);
  const unknown = selectAffected(agents, ['README.md'], { ...config, selection: { unmatched: 'none', always: [] } });
  assert.deepEqual(unknown.unmatched, ['README.md']);
  assert.ok(!Object.values(unknown.reasons).flat().some((r) => r.includes('unmapped')), 'unmatched: none selects nothing for an unmapped file');
});

test('watch globs select an agent when its part of the app changes', () => {
  const watched: Agent = { ...byId('cart-validation'), def: { ...byId('cart-validation').def, watch: ['app/public/**'] } };
  const r = selectAffected([watched], ['app/public/app.js'], { ...config, selection: { unmatched: 'none', always: [] } });
  assert.match(r.reasons['cart-validation'][0], /watched path changed: app\/public\/app.js/);
});

test('changedFiles sees committed and uncommitted changes against the base', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atf-git-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'a.txt'), '1');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(dir, 'b.txt'), '2');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'b');
    writeFileSync(join(dir, 'a.txt'), 'changed');
    writeFileSync(join(dir, 'new file.txt'), 'n');
    assert.deepEqual(changedFiles('main', dir).sort(), ['a.txt', 'b.txt', 'new file.txt']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('shards keep dependency groups together and balance by duration', () => {
  const mk = (id: string, deps: string[] = []): Agent => ({ ...byId('cart-validation'), id, def: { ...byId('cart-validation').def, id, dependencies: deps } });
  const list = [mk('a'), mk('b', ['a']), mk('c'), mk('d'), mk('e')];
  const durations = new Map([['a', 10], ['b', 10], ['c', 15], ['d', 5], ['e', 5]]);
  const shards = planShards(list, 2, durations).map((s) => s.map((a) => a.id));
  assert.deepEqual(shards.flat().sort(), ['a', 'b', 'c', 'd', 'e']);
  const withA = shards.find((s) => s.includes('a'))!;
  assert.ok(withA.includes('b'), 'b depends on a, so they share a shard');
  // Longest first onto the least loaded shard: a+b (20), c (15), d (5) → 20/20, then e → 25/20.
  assert.deepEqual(shards, [['a', 'b', 'e'], ['c', 'd']]);
  assert.deepEqual(planShards(list, 2, durations), planShards(list, 2, durations), 'every machine computes the same plan');
  assert.throws(() => parseShard('3/2'));
});

test('branch rules can only make an agent stricter', () => {
  assert.ok(globMatch('release/*', 'release/2026.12'));
  assert.ok(!globMatch('release/*', 'release/a/b'));
  assert.ok(globMatch('**', 'feature/a/b'));
  const cfg: AtfConfig = { ...config, governance: { branches: [{ match: 'main', automation_changes: 'propose', investigate_failures: false }, { match: '*', automation_changes: 'apply' }] } };
  const a = byId('coupon-pricing');
  assert.deepEqual(effectivePolicies(a, cfg, 'main'), { automation_changes: 'propose', investigate_failures: false, rule: 'main' });
  assert.equal(effectivePolicies(a, cfg, 'feature-x').automation_changes, 'apply');
  const proposing = { ...a, def: { ...a.def, policies: { automation_changes: 'propose' as const, investigate_failures: true } } };
  assert.equal(effectivePolicies(proposing, cfg, 'feature-x').automation_changes, 'propose', 'a rule cannot loosen the agent');
});

test('the budget refuses sessions past the run and team limits', () => {
  const b = new Budget({ ...config, governance: { max_sessions_per_run: 3, teams: { payments: { max_cost_usd_per_run: 1 } } } });
  assert.ok(b.request('payments').ok);
  b.spend('payments', 1.2);
  assert.match(b.request('payments').reason!, /team payments budget/);
  assert.ok(b.request('cart').ok);
  assert.ok(b.request('cart').ok);
  assert.match(b.request('cart').reason!, /run session limit 3/);
  assert.equal(b.denied, 2);
  assert.equal(b.sessions, 3);
});

test('criteria are found in Jira-style text: explicit IDs or a numbered list', () => {
  assert.deepEqual(criteriaFromText('Intro\n* AC-1: SAVE10 gives 10% off\n* AC-2 - applied once\nAC-10: ignored? no, kept'), [
    { id: 'AC-1', text: 'SAVE10 gives 10% off' }, { id: 'AC-2', text: 'applied once' }, { id: 'AC-10', text: 'ignored? no, kept' },
  ]);
  assert.deepEqual(criteriaFromText('h2. Acceptance criteria\n# First rule\n# Second rule\nh2. Notes\n# not this'), [
    { id: 'AC-1', text: 'First rule' }, { id: 'AC-2', text: 'Second rule' },
  ]);
  const md = toMarkdown('jira:SHOP-7', { title: 'SHOP-7: Coupons', url: 'u', criteria: [{ id: 'AC-1', text: 'x' }, { id: 'C42', text: 'y' }], details: '| a | b |' });
  assert.deepEqual(parseCriteria(md), [{ id: 'AC-1', text: 'x' }, { id: 'C42', text: 'y' }]);
});

test('Jira and TestRail specs sync into the cache and agents read them like files', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.url!.startsWith('/rest/api/2/issue/SHOP-7')) return res.end(JSON.stringify({ fields: { summary: 'Coupons', description: 'h2. Acceptance criteria\n# SAVE10 gives 10% off: ₹1000 → ₹900\n# FLAT100 takes ₹100 off\n' } }));
    if (req.url!.startsWith('/index.php?/api/v2/get_cases/3&section_id=12')) return res.end(JSON.stringify({ cases: [{ id: 501, title: 'Expired coupon is rejected', custom_expected: 'This coupon has expired.' }] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const root = mkdtempSync(join(tmpdir(), 'atf-spec-'));
  Object.assign(process.env, { JIRA_BASE_URL: base, JIRA_EMAIL: 'qa@x', JIRA_API_TOKEN: 'tok', TESTRAIL_URL: base, TESTRAIL_USER: 'qa', TESTRAIL_API_KEY: 'key' });
  try {
    const cfg = { ...loadConfig(root), root };
    const r = await syncSpecs(cfg, ['jira:SHOP-7', 'testrail:project/3/section/12', 'jira:NOPE-1', 'docs/features/coupons.md'], root);
    assert.deepEqual(r.synced, ['jira:SHOP-7', 'testrail:project/3/section/12']);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /NOPE-1.*404/);
    assert.ok(seen[0].includes('Basic ' + Buffer.from('qa@x:tok').toString('base64')));
    const jira = readFileSync(specPath('jira:SHOP-7', root), 'utf8');
    assert.deepEqual(parseCriteria(jira).map((c) => c.id), ['AC-1', 'AC-2']);
    assert.match(jira, /₹900/, 'details are kept, so expected values stay traceable');
    const tr = readFileSync(specPath('testrail:project/3/section/12', root), 'utf8');
    assert.deepEqual(parseCriteria(tr), [{ id: 'C501', text: 'Expired coupon is rejected' }]);

    // An agent with a Jira source is discovered from the cache.
    mkdirSync(join(root, 'agents', 'jira-agent', 'internal', 'tests'), { recursive: true });
    writeFileSync(join(root, 'agents', 'jira-agent', 'objective.md'), '# Objective');
    writeFileSync(join(root, 'agents', 'jira-agent', 'agent.yaml'), 'schema_version: "0.1"\nid: jira-agent\nname: Jira agent\nversion: "1"\nobjective: objective.md\nacceptance_criteria:\n  source: jira:SHOP-7\n  ids: [AC-1, AC-2]\n');
    const d = discover(cfg);
    assert.deepEqual(d.errors, []);
    assert.deepEqual(d.agents[0].criteria.map((c) => c.id), ['AC-1', 'AC-2']);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('bug drafts are filed to Jira once per cluster', async () => {
  const posts: any[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => { posts.push(JSON.parse(body)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ key: `SHOP-${100 + posts.length}` })); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const root = mkdtempSync(join(tmpdir(), 'atf-bugs-'));
  Object.assign(process.env, { JIRA_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, JIRA_EMAIL: 'qa@x', JIRA_API_TOKEN: 'tok' });
  try {
    const cfg: AtfConfig = { ...loadConfig(root), root, bugs: { draft: true, file: 'jira', jira_project: 'SHOP', issue_type: 'Bug' } };
    const draft = (): BugDraft => ({ id: 'c1', signature: "assert|getByTestId('discount')|toHaveText", title: 'Discount doubled', criteria: ['AC-1'], agents: ['coupon-pricing'], failures: [], markdown: '# Discount doubled' });
    const first = await fileToJira([draft()], cfg);
    assert.equal(first.filed[0].issue, 'SHOP-101');
    assert.equal(posts[0].fields.project.key, 'SHOP');
    assert.deepEqual(posts[0].fields.labels, ['atf', 'atf-c1']);
    const again = [draft()];
    const second = await fileToJira(again, cfg);
    assert.equal(second.filed.length, 0, 'the same cluster is not filed twice');
    assert.equal(again[0].issue, 'SHOP-101');
    assert.ok(existsSync(join(root, cfg.history.path, 'filed-bugs.json')));
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

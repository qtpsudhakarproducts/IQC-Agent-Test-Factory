// End-to-end tests of the enterprise features on throwaway copies of this repository.
//
// Run 1: the app's "Apply coupon" button is renamed "Apply", which breaks every coupon test in
// two agents. With isolation: sandbox and output: pull-request, ATF must cluster the failures
// across agents, investigate once, apply the verdict to both agents, copy back only the accepted
// repair, open a pull request for it, and spot a flaky test.
//
// Run 2: sharding over two machines, a governance limit of zero AI sessions, merging the shards
// with history, and the dashboard.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REJECTIONS, cli, cliAsync, copyRepo, edit, git, latest } from './helpers';

const posts: any[] = [];
let github: Server;
let one = '';
let two = '';
let remote = '';
let run1: ReturnType<typeof latest>;
let out1 = '';

before(async () => {
  github = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      posts.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ html_url: `https://github.example/acme/shop/pull/${posts.length}` }));
    });
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  const port = (github.address() as { port: number }).port;

  // --- Run 1 ---
  one = copyRepo(3201);
  edit(one, 'atf.config.yaml', (s) => s
    .replace('args: [--import, tsx, atf/test/fake-agent.ts, "{prompt_file}"]', 'args: [--import, tsx, atf/test/fake-enterprise-agent.ts, "{prompt_file}"]')
    .replace('isolation: lock', 'isolation: sandbox').replace('mode: working-tree', 'mode: pull-request'));
  edit(one, 'app/public/index.html', (s) => s.replace('<button type="submit">Apply coupon</button>', '<button type="submit">Apply</button>'));
  writeFileSync(join(one, 'agents/coupon-rejections/internal/tests/coupon-rejections.spec.ts'), REJECTIONS());
  edit(one, 'agents/cart-validation/internal/tests/cart.spec.ts', (s) => s + `
test('a flaky check passes on the retry', { tag: '@CART-1' }, async ({ checkout }, testInfo) => {
  await expect(checkout.total).toHaveText(testInfo.retry > 0 ? '₹0' : '₹9', { timeout: 500 });
});
`);
  remote = mkdtempSync(join(tmpdir(), 'atf-remote-'));
  git(remote, 'init', '-q', '--bare');
  git(one, 'init', '-q', '-b', 'main');
  git(one, 'add', '-A');
  git(one, 'commit', '-q', '-m', 'baseline');
  git(one, 'remote', 'add', 'origin', remote);
  git(one, 'push', '-q', 'origin', 'main');
  git(one, 'checkout', '-q', '-b', 'feature/rename-button');
  // Not spawnSync: the mock GitHub server in this process has to answer while the CLI runs.
  const r1 = await cliAsync(one, ['run', '--parallel', '--provider', 'command'], {
    GITHUB_API_URL: `http://127.0.0.1:${port}`, GITHUB_TOKEN: 'test-token', GITHUB_REPOSITORY: 'acme/shop',
  });
  out1 = r1.out;
  run1 = latest(one);

  // --- Run 2 ---
  two = copyRepo(3202);
  edit(two, 'atf.config.yaml', (s) => s
    .replace('args: [--import, tsx, atf/test/fake-agent.ts, "{prompt_file}"]', 'args: [--import, tsx, atf/test/fake-enterprise-agent.ts, "{prompt_file}"]')
    .replace('governance: {}', 'governance:\n  max_sessions_per_run: 0'));
  for (const a of ['coupon-pricing', 'coupon-rejections']) edit(two, `agents/${a}/agent.yaml`, (s) => s.replace('dependencies: [cart-validation]', 'dependencies: []'));
});

after(() => {
  github?.close();
  for (const d of [one, two, remote]) if (d) rmSync(d, { recursive: true, force: true });
});

test('run 1: one failure cluster spans both coupon agents and is investigated once', () => {
  const locator = run1.summary.clusters!.find((c) => c.signature.startsWith('locator|'));
  assert.ok(locator, out1);
  assert.match(locator!.signature, /Apply coupon/);
  assert.deepEqual([...locator!.agents].sort(), ['coupon-pricing', 'coupon-rejections']);
  assert.equal(locator!.representative, 'coupon-pricing');
  assert.equal(run1.result('coupon-pricing').sessions!.length, 1);
  assert.equal(run1.result('coupon-rejections').sessions!.length, 0, 'the member agent needs no session of its own');
});

test('run 1: the verdict is applied to the other agent as a cluster verdict', () => {
  const rejections = run1.result('coupon-rejections');
  assert.equal(rejections.failures.length, 3);
  for (const f of rejections.failures) {
    assert.equal(f.classification, 'test-defect');
    assert.equal(f.source, 'cluster');
    assert.match(f.reason, /Same cause as coupon-pricing: The coupon button was renamed/, 'the cluster-level reason, not one test\'s');
  }
});

test('run 1: the repair came back from the sandbox, the real bug surfaced, shared code is untouched', () => {
  const pricing = run1.result('coupon-pricing');
  assert.deepEqual(pricing.automation_change!.applied.sort(), ['agents/coupon-pricing/internal/proposals/shared/pages/checkout.page.ts', 'agents/coupon-pricing/internal/tests/coupon-pricing.spec.ts']);
  assert.match(readFileSync(join(one, 'agents/coupon-pricing/internal/tests/coupon-pricing.spec.ts'), 'utf8'), /name: 'Apply', exact: true/);
  assert.match(readFileSync(join(one, 'shared/pages/checkout.page.ts'), 'utf8'), /name: 'Apply coupon'/);
  const save10 = pricing.failures.find((f) => f.test === 'SAVE10 gives 10% off the subtotal')!;
  assert.equal(save10.classification, 'product-defect', 'after the repair the double discount shows');
  const sandboxes = join(tmpdir(), 'atf-sandboxes', run1.summary.run_id);
  assert.ok(!existsSync(sandboxes) || readdirSync(sandboxes).length === 0, 'sandboxes are removed');
});

test('run 1: the shared page object proposal is collected', () => {
  const p = run1.summary.proposals!.find((x) => x.target === 'shared/pages/checkout.page.ts');
  assert.ok(p);
  assert.deepEqual(p!.variants[0].agents, ['coupon-pricing']);
});

test('run 1: the flaky test is recognised and does not fail its agent', () => {
  const cart = run1.result('cart-validation');
  assert.deepEqual(cart.flaky, ['a flaky check passes on the retry']);
  assert.equal(cart.status, 'passed');
  assert.ok(run1.summary.flaky!.some((f) => f.test === 'a flaky check passes on the retry'));
});

test('run 1: the accepted changes went to a branch and a pull request', () => {
  const pr = posts.find((p) => p.url === '/repos/acme/shop/pulls');
  assert.ok(pr, JSON.stringify(posts));
  assert.equal(pr.auth, 'Bearer test-token');
  assert.match(pr.body.head, /^atf\/coupon-pricing\//);
  assert.equal(pr.body.base, 'main');
  assert.match(git(remote, 'branch', '--list', 'atf/*'), /atf\/coupon-pricing\//);
  const files = git(remote, 'show', '--name-only', '--format=', pr.body.head).split('\n');
  assert.ok(files.includes('agents/coupon-pricing/internal/tests/coupon-pricing.spec.ts'), files.join(','));
  assert.ok(files.every((f) => f.startsWith('agents/coupon-pricing/')), 'only that agent\'s files');
});

test('run 1: a bug draft is written for the product-defect cluster', () => {
  assert.ok(run1.summary.bugs!.length >= 1);
  const md = readFileSync(join(one, run1.summary.bugs![0].file), 'utf8');
  assert.match(md, /AC-1/);
  assert.match(md, /## Steps \(from the test\)\n1\. /);
});

let shardDirs: string[] = [];
test('run 2: shards split the agents without overlap', () => {
  const a = cli(two, ['run', '--parallel', '--no-history', '--provider', 'command', '--shard', '1/2']);
  const d1 = latest(two);
  const b = cli(two, ['run', '--parallel', '--no-history', '--provider', 'command', '--shard', '2/2']);
  const d2 = latest(two);
  shardDirs = [d1.runDir, d2.runDir];
  const ids1 = d1.summary.agents.map((x) => x.id);
  const ids2 = d2.summary.agents.map((x) => x.id);
  assert.deepEqual([...ids1, ...ids2].sort(), ['cart-validation', 'coupon-pricing', 'coupon-rejections'], a.out + b.out);
  assert.equal(ids1.filter((x) => ids2.includes(x)).length, 0);
  assert.equal(existsSync(join(two, '.atf', 'history', 'runs.jsonl')), false, '--no-history');
});

test('run 2: governance refused the AI session, so the agent without tests is blocked', () => {
  const all = shardDirs.map((d) => JSON.parse(readFileSync(join(d, 'summary.json'), 'utf8')));
  const withRejections = shardDirs.find((d) => existsSync(join(d, 'coupon-rejections', 'result.json')))!;
  const r = JSON.parse(readFileSync(join(withRejections, 'coupon-rejections', 'result.json'), 'utf8'));
  assert.equal(r.status, 'blocked');
  assert.match(r.blocked_reason, /session limit 0/);
  // Refused: the generate session for coupon-rejections and the investigation in its shard.
  assert.ok(all.reduce((s: number, x: any) => s + (x.cost?.denied || 0), 0) >= 1);
  assert.equal(all.reduce((s: number, x: any) => s + (x.cost?.sessions || 0), 0), 0);
});

test('run 2: merging the shards gives one report and one history entry, and the dashboard reads it', () => {
  const rel = shardDirs.map((d) => d.slice(two.length + 1));
  const m = cli(two, ['merge', ...rel, '--history']);
  assert.equal(m.code, 1, m.out);
  const merged = latest(two);
  assert.deepEqual(merged.summary.agents.map((x) => x.id), ['cart-validation', 'coupon-pricing', 'coupon-rejections']);
  assert.equal(merged.summary.outcome, 'failed');
  assert.ok(merged.summary.clusters!.some((c) => c.classification === 'product-defect'));
  const runs = readFileSync(join(two, '.atf', 'history', 'runs.jsonl'), 'utf8').trim().split('\n');
  assert.equal(runs.length, 1);
  const d = cli(two, ['dashboard']);
  assert.equal(d.code, 0, d.out);
  const html = readFileSync(join(two, '.atf', 'dashboard', 'index.html'), 'utf8');
  assert.match(html, /coupon-pricing/);
  assert.match(html, /Open product defects/);
});

test('ci init writes a sharded GitHub Actions workflow', async () => {
  const r = cli(two, ['ci', 'init', 'github', '--shards', '3', '--provider', 'claude', '--force']);
  assert.equal(r.code, 0, r.out);
  const YAML = (await import('yaml')).default;
  const wf = YAML.parse(readFileSync(join(two, '.github', 'workflows', 'atf.yml'), 'utf8'));
  assert.deepEqual(wf.jobs.agents.strategy.matrix.shard, [1, 2, 3]);
  assert.equal(wf.jobs.report.needs, 'agents');
  mkdirSync(join(two, '.github'), { recursive: true });
});

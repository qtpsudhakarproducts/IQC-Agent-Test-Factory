// Provider for experiments: hands the ATF task file to an agent run outside ATF (for example a Claude
// subagent started by hand) and waits until lab/queue/done-<n> appears. Gates and evaluation run as usual.
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
const task = process.argv[2];
const n = Date.now();
mkdirSync('lab/queue', { recursive: true });
writeFileSync(`lab/queue/pending-${n}.json`, JSON.stringify({ task, output: process.env.ATF_OUTPUT_FILE, agent: process.env.ATF_AGENT }));
const deadline = Date.now() + 40 * 60_000;
const timer = setInterval(() => {
  if (existsSync(`lab/queue/done-${n}`)) { clearInterval(timer); process.exit(0); }
  if (Date.now() > deadline) { clearInterval(timer); console.error('handoff timed out'); process.exit(1); }
}, 1000);

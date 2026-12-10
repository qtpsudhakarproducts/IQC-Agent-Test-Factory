// Provider for experiments: hands the ATF task file to an agent run outside ATF (for example a Claude
// subagent started by hand) and waits until <queue>/done-<n> appears. Gates and evaluation run as usual.
// The queue folder is ATF_HANDOFF_DIR (absolute), because a session may run in a sandbox copy.
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
const task = resolve(process.argv[2]);
const queue = process.env.ATF_HANDOFF_DIR || resolve('lab/queue');
const n = Date.now();
mkdirSync(queue, { recursive: true });
writeFileSync(join(queue, `pending-${n}.json`), JSON.stringify({ task, cwd: process.cwd(), output: process.env.ATF_OUTPUT_FILE, agent: process.env.ATF_AGENT }));
const deadline = Date.now() + 40 * 60_000;
const timer = setInterval(() => {
  if (existsSync(join(queue, `done-${n}`))) { clearInterval(timer); process.exit(0); }
  if (Date.now() > deadline) { clearInterval(timer); console.error('handoff timed out'); process.exit(1); }
}, 1000);

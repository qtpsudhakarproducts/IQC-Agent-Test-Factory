# ATF evaluation: lab runs with real agent sessions

Date: 10 Dec 2026 · Framework: ATF 0.1 (this repository) · App: IQC Shop with the known SAVE10 double-discount bug.

## How the runs were done

ATF ran unchanged, with one difference: the provider. `claude` is not signed in on the lab machine, so
`atf/test/handoff-agent.ts` handed each ATF task file to a fresh Claude subagent. That subagent
received the same one-line instruction `claude -p` would get ("Read the task in <file> and do it") and
nothing else. ATF's quality gates, evaluation and memory ran as they would with any provider.

One limit of this setup: the tool allowlist reached the subagents as an instruction, not as a CLI
permission. One agent broke it once: it edited its own test through `python3`. With `claude -p` or
`copilot -p`, the CLI would have refused that command. ATF's file gates apply either way.

## Results

| Run | What changed | Wall time | AI sessions | Outcome |
|---|---|---|---|---|
| r1, r2, r3 | Nothing; coupon-rejections starts with no tests | 76s, 69s, 71s | 2 per run (generate 30–32s, investigate 35–41s) | Same in all three: cart passed, coupon-rejections passed (3/3), coupon-pricing failed AC-1, AC-2 and AC-7 as product defects |
| e2 | Button "Apply coupon" renamed "Apply" | 241s (locator timeouts before repair) | 2 investigations | Both agents repaired the locator; the SAVE10 bug was still caught; no person needed |
| e3 | AC-5 message changed in the spec | 167s | 3 | **False pass found**: the gate reverted the legitimate update and coupon-rejections passed on the old message |
| e3b | Same, after the fixes below | 79s | 2 | coupon-rejections inconclusive instead of a false pass (a second gate bug, fixed) |
| e3c | Same, after the second fix | 50s | 3 | AC-5 failed as a product defect (the app still shows the old message); defects stored in memory |
| e3d | Nothing | 23s | **0** | Same verdicts, every failure taken from memory: no AI cost for known bugs |

### Consistency (r1 to r3, three independent generations)

- All three agents wrote the same 4 scenarios with the same expected values from the spec: SAVE10
  and FLAT100 below the minimum, EXPIRED20, and HELLO.
- Coverage was 3 of 3 criteria every time, with all tests passing and no claim ATF could not back.
- All three investigations classified the 2 coupon-pricing failures as product defects and named the
  same line of `app.js`.
- The only difference: whether the discount was also asserted (0, 4 and 3 tests out of 4), and test
  titles.

## Framework bugs the lab found (all fixed, with tests)

1. **Race between agents.** A gate snapshot covers the whole repository, so one agent's session reverted
   the `atf.lock.json` that ATF wrote for another agent. Fix: every write ATF makes takes the same write
   lock as an AI session, and `ignore_paths` lets other tools write logs.
2. **A legitimate spec change was blocked, producing a false pass.** "Never change an expected value"
   also blocked changing a value the spec no longer states. Fix: an expected value can be retired only when
   the spec no longer contains it word for word. In addition, tests not verified for the current spec can
   no longer make an agent pass: the result is inconclusive.
3. **Memory missed agreed classifications.** When the agent agreed with ATF, the expected and received
   values were dropped, so the known defect was not stored. Fixed.
4. **Unrelated spec changes triggered updates.** A change to AC-5 sent coupon-pricing into a needless
   update session. While there, it widened its own tests: scope creep. Fix: an agent's fingerprint now
   covers only its own criteria and the spec's tables.
5. **Questions to the QA engineer were buried** in claims files. They are now in the report as "Notes
   from the agent".

## Design gap seen with real agents

**Duplicated repairs.** After the button rename, both coupon agents wrote the same local `applyCoupon`
helper, because they may not edit the shared page object. The verdicts were right, but the standard
eroded: one fix existed in two places and the shared page object stayed wrong. ATF now asks agents to
write a proposal for shared files (`agents/<id>/internal/proposals/shared/...`). `atf proposals` and the
report group identical proposals, so a person applies one fix. In e3b one agent did this. Applying
proposals is still manual.

## Compared with the AI-native repository (IQC-AI-Native-Architecture)

The AI-native comparison comes from the earlier three-session run on that repository: three fresh
sessions, each started by a person, each stopping for plan approval.

| | AI-native framework (rules, skills, agents, hook) | ATF (agents as executable units) |
|---|---|---|
| Who starts the work | A person opens a session and prompts | `atf run` in CI or on a schedule; no chat |
| Human involvement per story | Plan approval plus 4 decisions per session | None during the run; questions arrive as notes in the report |
| Scope per session | Whole feature: 10 tests, 7 of 7 criteria | One agent, one objective: 4 tests, 3 criteria; agents run in parallel |
| Consistency | 3 of 3 sessions found the same bug with the same expected values | 3 of 3 runs wrote the same scenarios and classifications |
| Who decides pass or fail | The agent runs tests and reports | ATF runs the tests and judges each criterion; agent claims are checked |
| Enforcement | Hook inside Claude Code (Claude only; a partial edit could bypass it) | Gates on files after every session, for any CLI. The real agents stayed in scope; the gates caught the scripted agent's edits to the spec and to expected values, and also blocked a legitimate spec update before fix 2 |
| Spec changes | A person notices and asks | Fingerprint detects them; affected agents update by themselves |
| Repeat cost | Every check is a new AI session | Verified tests and known defects run with no AI: 23s, 0 sessions |
| Ambiguity | Surfaced before writing tests (plan approval) | Surfaced after the run, as notes; the agent decides in the meantime |
| Shared code | One session edits page objects under rules | Agents cannot edit shared code; repairs are duplicated until a proposal is applied |

**Where ATF is stronger:** it runs without a person, in parallel, repeatably and cheaply. It judges
results itself instead of trusting the agent. Its gates do not depend on which AI tool runs the agent.
It also notices spec changes by itself.

**Where the AI-native setup is stronger:** a person approves the plan before tests exist, so ambiguous
rules (the ₹500 boundary, rounding) are decided up front. One session also keeps shared code coherent.

**Conclusion:** ATF does not replace the AI-native layers. It runs on them: the spec, the shared page
objects, AGENTS.md and the quality gates are what keep the agents consistent. ATF adds the runtime
(scheduling, judgement, enforcement and memory), so validation can run unattended.

## 0.2: clustering across agents, with a real Claude session

Setup: the button "Apply coupon" renamed "Apply", `isolation: sandbox`, the handoff provider.

| | Before 0.2 (lab run e2) | 0.2 (lab run u2) |
|---|---|---|
| Failing tests from the rename | 8, in 2 agents | 8, in 2 agents |
| AI sessions | 2 (one per agent), 111s | 1 for the cluster, 65s |
| Repairs | The same helper copied into both agents | One repair in the investigating agent plus one proposal for `shared/` |
| Verdict for the other agent | Its own investigation | The cluster-level reason, with no session of its own |
| SAVE10 bug | Reported per agent | One bug draft for the cluster |

Found and fixed during this run:
- The verdict passed on to the other agent was one test's reason, which described the SAVE10 values. Agents now give a verdict for the whole cluster.
- The sandbox had no evidence folder, so the agent could not open traces. The run's evidence is now copied in.

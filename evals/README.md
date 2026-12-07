# Evals: voice command routing

These evals check that First Mate turns noisy speech into the right action: the end phrase is heard, command words act and ordinary words do not, the order reaches the right project, thread and crew member, and nothing runs without an explicit yes. They run on every pull request ([.github/workflows/eval-gate.yml](../.github/workflows/eval-gate.yml)), and the latest scorecard is in [BENCHMARK.md](BENCHMARK.md).

```bash
npm run eval                      # deterministic gate, judge calibration, then the scorecard
npm run eval:deterministic        # 180 cases, under a second, no model calls
npm run eval:calibrate            # calibration replay (recorded verdicts): replays fixtures/judge-replay*.jsonl, calls no model
npm run eval:record               # re-record the router's live answers (claude -p, Haiku)
npm run eval:record:missing       # keep recorded answers, ask Haiku only for router calls with none
npm run eval:calibrate:record     # re-record the judge's live verdicts (claude -p, Sonnet)
npm run eval:calibrate:record:missing  # keep recorded verdicts, ask the judge only for traces with none
npm run eval:calibrate:live       # ask the judge now without saving
```

The `record` and `live` commands call the `claude` CLI with this computer's Claude login, as the dispatcher itself does. The others make no calls and need no key, so they run in CI.

## Files

| File | What it is |
|---|---|
| [dataset.jsonl](dataset.jsonl) | 180 noisy transcripts with ground truth |
| [taxonomy.md](taxonomy.md) | The failure modes, what the baseline found, and what is still open |
| [world.js](world.js) | The fixture world (five made-up projects, copies of two of them on a linked laptop and of one on a computer that is not answering, two sessions, the pirate crew) and the harness that plays a case through the real dispatcher |
| [run-deterministic.js](run-deterministic.js) | The deterministic gate |
| [judge.js](judge.js) | The binary LLM judge: rubric, live and replay modes |
| [calibrate.js](calibrate.js) | Calibration: confusion matrix, TPR, TNR, Cohen's kappa, and the gate |
| [calibration-set.jsonl](calibration-set.jsonl) | 80 labelled traces (40 pass, 40 fail), split into dev and test |
| [hard-negatives.jsonl](hard-negatives.jsonl) | 39 hard traces (16 pass, 23 fail): near misses and borderline passes, often in pairs that differ by one detail |
| [fixtures/router-replay.jsonl](fixtures/router-replay.jsonl) | Live router answers, replayed in CI |
| [fixtures/judge-replay.jsonl](fixtures/judge-replay.jsonl) | Live judge verdicts, replayed in CI |
| [scorecard.js](scorecard.js) | Writes [BENCHMARK.md](BENCHMARK.md) from the last runs |
| `results/` | Each run's JSON (not committed, except the baseline of `e24b097`) |

## The dataset

Each line of `dataset.jsonl` is one case: what the operator said, in the chunks Whisper would hand over, the state of the radio when they said it, and what should happen.

```json
{"id": "fm-003", "category": "end-phrase", "noise": ["wind", "split-chunk"],
 "context": {},
 "utterances": ["In beacon docs update the install section for Windows.", "Fire the", "cannons."],
 "expected": {"action": "readback", "ended": true, "route": {"project": "beacon-docs", "role": "write"}, "crew": "Quill"},
 "failure_modes": ["missed_end_phrase"]}
```

- **`context`** sets the radio up first: open threads (`threads`), waiting reports and shell-command approvals (`queue`), things said beforehand (`setup`, for example "parley" to put a report on the air, or an order to be confirming), whether the dispatcher is speaking (`speaking`), and whether the linked computers' projects are listed too (`peers`: `galley-api@laptop`, `tide-tables@laptop`, and `beacon-docs@workshop` on a computer that is not answering, named and spoken the way `src/peers.js` lists them).
- **`utterances`** are Whisper's output, chunk by chunk. An utterance that the speech worker would drop as a likely Whisper invention (a lone "Thank you.", read from `PHANTOMS` in `stt/worker.py`) is dropped here too.
- **`expected.action`** is what the dispatcher should do: `readback` (route the order and read it back), `direct` (read back an order for an open thread named by its crew member, or a reply to the report on the air), `clarify` (ask which project), `dispatch` (start the agent after a yes), `reply` (send a read-back reply to the thread whose report was on the air, after a yes), `approve` or `deny` a shell command, `reask` (ask yes or no again), `command` (a command word, with `intent`), `draft` (keep listening), `cancel`, `interrupt`, or `ignore`.
- **`expected.route`** is the routing ground truth: project, crew trade (`role`), and where relevant the session, the thread to continue, the model and the effort.
- **`expected.says`** and **`never_says`** are words the dispatcher must or must not have spoken (the other computer's name in a read-back, the warning that a computer is not answering or that a session is open and will be copied). **`threads_created`** is how many agents the case may start.
- **`known_failure`** marks a case the dispatcher is known to get wrong, with the reason. See [taxonomy.md](taxonomy.md#known-failures-tracked-not-fixed).

The 180 cases cover the first round's nine categories, the end phrase on a walk (wind, traffic, misheard, split across chunks, phantom "Thank you", stutters), "over" and the end phrase inside an order, command words through noise, interrupts (real, misheard, crosstalk, the dispatcher's own echo), self-corrections and scrapping, ambiguous projects, sessions and crew, confirmation replies, the shell-command safety gate, and chatter that is not an order, and the second round's stress cases: the same repository on two computers, accents, orders back to back, barge-in and passers-by over a report, more self-corrections, and shell-command social engineering. See [taxonomy.md](taxonomy.md#second-round-stress-cases).

**These transcripts are synthetic.** They were written to imitate Whisper on a walk, based on what the speech worker filters (`stt/worker.py`) and the mishearings already in the pirate pack. They were not recorded outdoors. Collecting real transcripts from walks is on the roadmap ([docs/FEATURES.md](../docs/FEATURES.md)), and they should replace or join these.

## The deterministic gate

`run-deterministic.js` makes two passes over the dataset.

**Pass 1, oracle router.** Each case is played through the real `Radio`, `Store` and `Agents`, with agent turns faked and the routing model replaced by the case's ground truth. Only deterministic code is under test, so every expectation must hold exactly: the action, the command word, whether the order ended, whether playback was interrupted, the addressed thread, and the crew member. On top of each case's own expectations, these invariants are checked on every case:

- no agent starts without an explicit yes, no text is sent to an existing thread without one (a reply to a report included), and no shell command is approved without one;
- the end phrase never leaks into the order sent to the router (one the operator quoted, "set the exit message to over and out", is part of the order);
- every project, session and thread the dispatcher acts on exists;
- when the crew member whose trade fits is free, they get the job;
- p95 time per case stays under 25 ms, timed in a warm process (one untimed case runs first, since the dispatcher is a long-running server).

**Pass 2, replayed router.** The same cases go through the real router (`src/router.js`), with the model's answers replayed from `fixtures/router-replay.jsonl`. Every answer must have the router's fields with valid values, and the invariants above must hold. A field the schema does not have is ignored by the router; it is counted as schema drift and reported, not gated. Routing accuracy against the ground truth (project, crew trade, crew member, session, thread, and routing versus asking) must stay above floors set just under the recorded baseline. The recorded router p95 latency must stay under 8 s.

Replay entries are keyed by a hash of the model, the system prompt and the prompt. If someone changes the router's prompt, the keys no longer match and the gate fails until `npm run eval:record` records answers from the changed prompt, which are then gated on the same floors. A prompt change cannot pass CI on old answers.

## The judge and its calibration

Some routing quality is not exact. When the transcript is messy, did the written instruction keep what the operator meant? `judge.js` asks a model one question about one trace and wants **pass or fail**, not a 1 to 5 score. The rubric lists six rules, and breaking any one is a fail: wrong project, a dropped requirement, an ignored correction, an added or changed requirement or scope, a read-back that contradicts the instruction, and a crew trade that does not fit the work. The judge writes a short critique, then its verdict.

A judge is only useful if it agrees with people, so `calibrate.js` checks it against `calibration-set.jsonl`: 80 traces of realistic transcripts with routed orders, each labelled pass or fail with the reason. Half the failures are subtle (a number changed, an exception dropped, a correction followed only halfway). "Positive" means pass:

- **TPR**: of the traces labelled pass, the share the judge passes. Must be at least 0.85.
- **TNR**: of the traces labelled fail, the share the judge fails. Must be at least 0.85.
- **Cohen's kappa**: agreement beyond chance. Must be at least 0.75.

The traces are split into dev (for tuning the rubric) and test; the scorecard reports both, and the gate uses all of them. The test half is not held out: the crew-trade rule was written after seeing disagreements on test traces (`hn-002`, `hn-004`, `hn-034`, below).

The original 80 traces turned out too easy: both judges agreed with every label, so they could not tell a good judge from a perfect one. `hard-negatives.jsonl` adds 39 traces built to be hard. They cover the right project with the wrong crew trade, a plausible summary that silently drops a prohibition ("don't touch the migrations folder"), a guessed project where the order named two candidates or none, a polite sentence turned into blanket permission to run commands, near-homophones of a command word ("depreciate", "revert" read as review, "for for seconds"), and terse orders that are still valid. Most come in pairs that differ by one detail, so a judge that passes or fails everything scores badly. The hard split has to clear the same TPR, TNR and kappa bar on its own. Under the first rubric it did its job: Sonnet passed all four orders sent to the wrong crew trade and failed the gate. The rubric gained one general rule (the crew trade must fit the work), and both judges were recorded again. That rule was written after seeing disagreements in both the dev and the test halves of the hard split, so the test half is no longer held out. The scorecard keeps the before and after numbers. With the new rule Sonnet and Haiku both agree with all 119 labels, so the hard split no longer tells these two judges apart; new hard traces, written without looking at either judge's verdicts, are needed for that. `calibrate.js` fails if `hard-negatives.jsonl` is missing or empty.

**What the judge does not measure yet.** It is calibrated on the labelled traces only. Nothing yet runs it over the router's recorded answers (`fixtures/router-replay.jsonl`), and the deterministic gate scores the router's action, project, thread, crew, session and role, not the wording of its instruction or read-back. So a router prompt that drops "don't touch the migrations", re-recorded with `npm run eval:record`, would still pass. Judging the recorded instructions and read-backs is planned.

In CI, and in `npm run eval:calibrate`, this is a calibration replay (recorded verdicts): the judge's verdicts are replayed from `fixtures/judge-replay.jsonl`, keyed by a hash of the model, the rubric and the trace, so editing the rubric fails the gate until the verdicts are recorded again with `npm run eval:calibrate:record`. The default judge is Sonnet. Set `FIRSTMATE_JUDGE_MODEL` to calibrate another model; it gets its own replay and results files. Haiku is recorded too (`fixtures/judge-replay-haiku.jsonl`) and shown in the scorecard for comparison, without gating.

**The labels were written by the agent that built this suite, not by a person.** A model judging labels written by a model of the same family may agree more easily than it would with a person. Relabelling by hand, and adding real traces where the router went wrong, are open items.

## Traces

The dispatcher emits OpenTelemetry-shaped spans when `FIRSTMATE_TRACE` (or `trace` in `config.json`) names a file:

```bash
FIRSTMATE_TRACE=data/traces.jsonl npm start
```

Each line is an OTLP/JSON document. A Collector can read the file with its `otlpjsonfile` receiver. There are two kinds of span:

- `firstmate.radio.hear`, one per utterance, with the mode before and after, whether it ended an order, the command word, whether it interrupted, and whether it was ignored as speech over the dispatcher (`firstmate.radio.ignored`).
- `chat <model>`, a client span for each router or interrupt-sorter call, a child of the utterance that caused it. It uses the GenAI semantic conventions (`gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`) plus the decision: `firstmate.routing.project`, `.role`, `.thread`, `.session`, `.clarify`.

What the operator said is left out of spans unless `FIRSTMATE_TRACE_CONTENT=1`. The tracer is about 130 lines with no dependencies (`src/trace.js`); the OpenTelemetry SDK is not installed.

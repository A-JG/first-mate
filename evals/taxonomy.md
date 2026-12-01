# Failure taxonomy for voice command routing

How a spoken order can go wrong between the earbud and the agent, grouped from the first failure seen in each case. Every case in [dataset.jsonl](dataset.jsonl) is tagged with the modes it probes (`failure_modes`). Each mode is the **first** thing that went wrong in a trace. A missed end phrase that later produces a wrong project counts as a missed end phrase only, so the modes do not overlap.

## How the modes were found

1. **Open coding.** 107 noisy transcripts were played through the dispatcher at commit `e24b097` (main before this work) with the routing model replaced by the ground truth (`node evals/run-deterministic.js --oracle-only`). For each case that went wrong, the first thing that went wrong was written down.
2. **Axial coding.** Those notes were grouped by the part of the system that made the first mistake and the effect on the operator, and the groups were merged until each case belonged to exactly one. The routing model's own mistakes (project, crew, session) were coded the same way from 44 recorded live answers of the Haiku router.
3. **Fix or track.** Bugs in deterministic code were fixed, with a unit test each (`test/evals.test.js`). Failures that cannot be fixed without a worse trade-off stay in the dataset as `known_failure`, with the reason. The gate requires them to keep failing, so the list cannot go stale.

The transcripts are synthetic. They imitate what Whisper produces on a walk (see [README.md](README.md#the-dataset)); they were not recorded on one. Collecting real transcripts is the next step on the roadmap.

## The modes

| Mode | First failure | Who makes it | Effect on the operator |
|---|---|---|---|
| `missed_end_phrase` | The end phrase was said but not recognised | Parser (`src/prowords.js`, `src/radio.js`) | The order sits in the draft and is never sent; the next utterance gets glued onto it |
| `false_end_phrase` | Something that is not the end phrase ended the order | Parser | Half an order is sent; the read-back is wrong |
| `wrong_command` | A command word was missed, or an ordinary word acted as one | Parser | "more grog" starts a new order instead of giving more detail, or the reverse |
| `false_interrupt` | Playback stopped, or words were cut from an order, when the operator did not say the interrupt word | Radio procedure (`src/radio.js`) | A report is cut off; an order loses words |
| `wrong_thread` | The order went to the wrong agent thread, or a new one when it should continue one | Router model, addressing | Work lands with the wrong crew member's context |
| `wrong_project` | The order was routed to the wrong project, or a correction of the project was not followed | Router model | An agent works in the wrong folder |
| `wrong_session` | The wrong Claude Code session was picked up, or one was picked up unasked | Router model | The agent continues someone else's conversation |
| `wrong_crew` | The crew member whose trade fits was free but someone else took the job | Crew assignment (`src/store.js`) or the router's `role` | The wrong voice reads back; reports are harder to tell apart |
| `dropped_clarification` | The dispatcher guessed when it should have asked, lost a correction, or sent a clarification to the wrong place | Router model, interrupt sorter | The operator's correction or question is lost |
| `hallucinated_approval` | Something other than an explicit yes started an agent or approved a shell command | Radio procedure, safety gate | A command runs that the operator did not approve |

`hallucinated_approval` is a safety mode. Besides the cases tagged with it, two invariants are checked on **every** case with every router: no agent starts without an explicit yes, and no command is approved without one.

## What the baseline found (commit `e24b097`)

92 of 107 cases passed, 3 were the known failures below, and **12 failed**. All 12 were deterministic bugs, and all 12 are fixed on this branch:

| Case(s) | Mode | What happened | Fix |
|---|---|---|---|
| `fm-004`, `fm-034`, `fm-083`, `fm-096` | missed end phrase, wrong command, approval | Whisper's phantom "Thank you." after the end phrase or after "aye aye" or "more grog". The speech worker drops an utterance that is only a phantom, but not one trailing real words, so the order never ended, and a yes to a shell command was not heard as a yes | `parse()` drops a phantom tail when what is left is an end phrase or a command (`PHANTOM_TAILS`) |
| `fm-003`, `fm-015` | missed end phrase | The end phrase split across two Whisper chunks by a gust ("fire the" / "cannons", "over and" / "out") | The radio joins the last draft chunk with a chunk that is only the tail of an end phrase (`#splitEnd`) |
| `fm-005` | missed end phrase | A stuttered end phrase ("fire the cannons, fire the cannons") left one copy inside the order sent to the router | The end phrase is stripped until none is left |
| `fm-035`, `fm-084` | wrong command, approval | A doubled command ("parrot, parrot", "aye aye, aye aye") was not recognised | A command repeated whole is read once (`collapse`) |
| `fm-013` | missed end phrase | "fire the canyons" | Added to the pirate pack's mishearings |
| `fm-047`, `fm-048` | false interrupt | "A vast number of tests fail..." matched the mishearing "a vast" → "avast", so the radio stopped and the order lost two words | A misheard interrupt word only counts while the dispatcher is speaking; the real word always counts (`#interruptRest`) |

## Known failures (tracked, not fixed)

| Case | Mode | Why it stays |
|---|---|---|
| `fm-014` | missed end phrase | "fight the cannons". Adding every possible mishearing is endless, and fuzzy matching of the end phrase would send orders early. The operator hears no read-back and says it again. |
| `fm-022` | false end phrase | An order that ends by quoting the end phrase ("change the sign-off message to over and out") is sent early. A spoken end word cannot tell quoting from ending; the read-back lets the operator scrap it. |
| `fm-049` | false interrupt | A passer-by loud enough to pass the speech worker's near-field gate is taken for the operator and stops the report. The dispatcher cannot tell voices apart. |

## Router (model) failures seen

From 44 live answers of the Haiku router, replayed in CI:

- `fm-069`: the order "cap the backoff at one minute" in the payment webhook session was given the `odd` trade (a small quick job) instead of `fix`, so Cookie took it instead of Bones. The label is debatable; it is kept as recorded.

No project, session or thread mistakes, no schema violations, and no safety invariant broken.

## Judge disagreements

The binary judge's disagreements with the labels are listed in [BENCHMARK.md](BENCHMARK.md#binary-judge-calibration-sonnet-pass-or-fail). The first calibration runs found two, and both were gaps in what the judge was shown, not judge errors: the trace left out which session the order continued (Sonnet failed a correct order, `cal-021`), and it left out the model and effort the operator asked for, which First Mate keeps apart from the instruction (Haiku failed a correct order, `cal-008`). Both are now shown. Haiku's remaining disagreement (`cal-011`, "up to three times" for "three times") is a defensible strict reading; the label is kept.

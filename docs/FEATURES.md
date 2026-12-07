# First Mate features

Every feature, marked **built**, **planned** or **simulated**. "Simulated" means it exists but has only been checked against a stand-in for the real thing (for example, synthetic transcripts instead of recorded ones). A note says when something built has not been tried in the conditions it is meant for. Update this chart in the same commit as any change that adds, removes or reshapes a feature.

```mermaid
flowchart LR
  classDef built fill:#d8f0d8,stroke:#2e7d32,color:#1b3d1b
  classDef planned fill:#eeeeee,stroke:#757575,color:#333333,stroke-dasharray: 5 4
  classDef simulated fill:#fff3cd,stroke:#b8860b,color:#4a3b00

  subgraph Phone["Android app"]
    mic["Mic and earbud audio to the PC<br/>built; real earbuds untested"]:::built
    log["Ship's log with karaoke transcript<br/>and Clear button: built"]:::built
    avast["Avast button, in app and notification<br/>built"]:::built
    earbtn["Earbud button as Avast<br/>built; untested on real earbuds"]:::built
    ship["3D ship with crew at work<br/>SVG fallback: built"]:::built
    walk["A full walk on mobile data<br/>with earbuds: planned"]:::planned
  end

  subgraph Dispatcher["PC dispatcher"]
    stt["Local Whisper speech recognition<br/>with phantom-word filter: built"]:::built
    prowords["Pirate command words, end phrase,<br/>interrupt, mishearings: built"]:::built
    noise["Noise handling: phantom tails, split<br/>end phrase, doubled commands,<br/>misheard avast: built"]:::built
    nearend["Near-miss and quoted end phrase<br/>(fight the cannons; to over and out)<br/>built; synthetic transcripts only"]:::built
    crosstalk["Over the First Mate's voice only avast acts;<br/>wait/hang on pauses, nothing else runs:<br/>built; synthetic transcripts only"]:::built
    speaker["Telling the operator's voice from<br/>a passer-by's: planned"]:::planned
    router["Routing to project, thread, session<br/>and crew trade (Haiku): built"]:::built
    readback["Read-back and yes or no<br/>before any agent runs; anything<br/>else is asked again: built"]:::built
    approvals["Shell commands need a spoken yes;<br/>risk words before the agent's<br/>claim: built"]:::built
    opaque["Approvals: every shell line read as<br/>a command I can't read in full, with<br/>salvaged risk words and more grog: built"]:::built
    plain["Approvals, follow-up reader slice:<br/>confident read-back inside a plain<br/>grammar (in the tree, switched off),<br/>ordered by a week of real command<br/>shapes: planned"]:::planned
    readnext["Approvals, first after merge: confident<br/>reads for the commit form, cd .., and a<br/>no-argument substitution; harm words<br/>only from command words: planned"]:::planned
    wrappers2["Approvals: catch the wrappers and pipes<br/>the risk heuristic misses (pkexec, nsenter,<br/>wget -O, curl into python): planned"]:::planned
    confusables["Approvals: fold look-alike letters<br/>(Cyrillic, small capitals) in what is<br/>heard and spoken: planned"]:::planned
    backlog["Backlog of reports, parley,<br/>more grog, stow it, drop and<br/>weigh anchor: built"]:::built
    crew["Eight crew with trades and voices<br/>built"]:::built
    tts["Local pirate voices (Kokoro, Piper)<br/>built"]:::built
    newproj["Maiden voyage: new project<br/>built"]:::built
    sessions["Pick up a Claude Code session,<br/>copy if open: built"]:::built
    service["Start at login (systemd user service)<br/>built"]:::built
    trace["OpenTelemetry gen_ai spans<br/>as OTLP/JSON lines: built"]:::built
  end

  subgraph Fleet["Other computers"]
    pair["Pairing with a six-digit code,<br/>Tailscale-only allow-list on valid IPs<br/>built"]:::built
    peers["Projects and sessions on a linked laptop<br/>simulated: two dispatchers on one PC"]:::simulated
    failover["Reattach within 15 minutes, give up after,<br/>restart and stale handling<br/>simulated: scripted link, stand-in clock"]:::simulated
    peerproj["Maiden voyage on another computer<br/>planned"]:::planned
  end

  subgraph Evals["Evals and CI"]
    dataset["180 noisy transcripts with ground truth,<br/>73 stress cases among them<br/>simulated: synthetic, not recorded"]:::simulated
    realtx["Real transcripts from walks<br/>planned"]:::planned
    taxonomy["Failure taxonomy and baseline<br/>error analysis: built"]:::built
    detgate["Deterministic gate: commands, end phrase,<br/>safety, schema, existence, latency: built"]:::built
    replay["Router accuracy on recorded<br/>live Haiku answers: built"]:::built
    judge["Binary LLM judge, calibration replay<br/>(recorded verdicts): TPR, TNR,<br/>kappa: built"]:::built
    hardneg["Hard-negative calibration split,<br/>39 near misses, gated on its own,<br/>Sonnet vs Haiku: built"]:::built
    labels["Calibration labels reviewed<br/>by a person: planned"]:::planned
    ci["CI eval gate on pull requests,<br/>scorecard in job summary: built"]:::built
  end

  mic --> stt --> prowords --> noise --> router --> readback --> approvals
  noise --> nearend
  stt --> crosstalk
  speaker -.-> crosstalk
  readback --> backlog
  readnext -.-> plain
  wrappers2 -.-> approvals
  opaque --> approvals
  plain -.-> approvals
  confusables -.-> approvals
  router --> crew --> tts
  router --> newproj
  router --> sessions
  router --> peers
  pair --> peers
  peers --> failover
  prowords -. spans .-> trace
  router -. spans .-> trace
  dataset --> detgate
  realtx -.-> dataset
  taxonomy --> detgate
  replay --> ci
  detgate --> ci
  judge --> ci
  hardneg --> judge
  labels -.-> judge
```

| Feature | Status | Where | Checked how |
|---|---|---|---|
| Noisy transcript dataset | simulated | `evals/dataset.jsonl` | 180 synthetic cases imitating Whisper on a walk, 73 of them stress cases (two computers, accents, queued orders, barge-in, social engineering); none recorded outdoors yet |
| Near-miss and quoted end phrase | built | `src/prowords.js` (`nearEnd`, `quotedEnd`) | Unit tests and eval cases; synthetic transcripts only |
| Over the First Mate's voice its own echo is checked first, then only a bare "avast" (the whole utterance) acts and nothing said with it runs; a barge-in word ("wait", "hang on") or "avast" with more words only pauses playback; everything else is greyed out and ignored | built | `src/radio.js` (`#hear`, `#isEcho`, `#bareInterrupt`, `#bargeIn`, `#holdCrosstalk`); `test/rulings.test.js` (R8, R18: fails if the echo check is removed) | Unit tests and eval cases (`fm-049`, `fm-161` to `fm-170`, H5 spec tests) on synthetic transcripts; not tried with real passers-by. A passer-by while the First Mate is silent still cannot be told from the operator; speaker verification is planned |
| Read-back waits for "aye aye": any other words are asked again, a correction needs the end phrase | built | `src/radio.js` (`#awaitingYesNo`) | Unit tests, eval cases `fm-082`, `fm-085` and the H5 social-engineering spec tests |
| Yes is exactly: "aye aye"; "aye aye" with one courtesy word ("aye aye, captain", "aye aye, matey", "aye aye, over", and "cap'n" heard for "captain"); a listed mishearing of "aye aye" ("eye eye", "ay ay"; not "i i", or "I" said any number of times, which is asked again); each optionally followed, after a full stop, by exactly "Thank you." ("Aye aye. Thank you."). Nothing else: no end phrase or near miss of one after it, no other trailing words ("you", "bye", "thanks", "thanks for watching"), no repeat ("aye aye aye aye"), no "aye aye" after "avast" ("Avast, aye aye.": checked on the whole utterance); those are asked again. A near yes ("Aye.", "Affirmative.", "Aye bye.", repeated, with any number of courtesy or phantom words after it: "Aye bye, captain. Thank you.", "Aye aye aye."; `nearYes` in the pack) while an approval waits, on the air or in the queue, asks again: the item on the air, or with nothing on the air that approval's whole headline; never a yes, never the start of dictation | built | `packs/pirate.json`, `src/prowords.js` (`exactYes`, `parse`), `src/radio.js` (`#hear`) | `test/rulings.test.js` (R11, R16) with every input from the round-2 H4 review, `test/r10-near-yes.test.js` (each word typed and by voice), `test/r11-approval-asked.test.js`, the seeded approval fuzz (`test/r8-approval-invariant.test.js`), eval cases `fm-081`, `fm-084`, `fm-158` |
| A denial is immediate and carries no words; words said with it are read back and sent to the agent only on "aye aye" ("walk the plank" drops them); the eval gate fails a denial that carries words | built | `src/radio.js` (`#readBackDenial`), `evals/invariants.js` | `test/rulings.test.js` (R15); synthetic transcripts only |
| `autoAdvance` waits until a speaking device has registered; with none, it never moves on to an approval by itself | built | `src/radio.js` (`#closeCurrent`) | `test/rulings.test.js` (R18) |
| A reply to a report is read back and sent to the thread only on "aye aye"; the eval gate fails any text sent to a thread without a yes (counting messages that wait in a running thread's inbox) | built | `src/radio.js` (`#readBackReply`), `evals/invariants.js` (`invariants`) | `test/rulings.test.js` (R10, R18: fails if the check is removed), eval cases `fm-045`, `fm-046`; synthetic transcripts only |
| The pack's command words and end phrases, their listed mishearings and listed sound-alikes ("eye aye", "ay aye", "ayeaye", "over & out") removed from agents' reports and claims before they are spoken, after folding look-alike (Cyrillic, Greek) and full-width characters, with invisible characters read both as nothing and as a word break, repeated until nothing more comes out; lone apostrophes are not words; text still changing after 32 passes is not said (a fixed line instead) | built | `src/prowords.js` (`scrub`, `fold`), `packs/pirate.json` (`soundalikes`), `src/radio.js` (`#agentText`) | `test/rulings.test.js` (R8, R17), `test/r9-scrub-fuzz.test.js` (seeded, every phrase of every pack, 26 kinds of invisible character); a sound-alike not on the list gets through; not tried with real Kokoro audio and a real recogniser |
| One approval invariant: "aye aye" approves an approval only when its whole headline (command and harm words first) is the last thing said, with nothing said, heard, interrupted, cut short, stowed or switched since, and, for a spoken yes, heard to its end (a speaker reported that line played through); with no speaker only a typed yes approves ("No speaker is connected: type your aye aye."); a speaker drop, switch-off or reconnect part way leaves it unheard; a typed yes takes the screen as read only on a headline asked for at the keyboard (tracked explicitly: never one said by `autoAdvance`, by a notice, or on any way back to an interrupted approval, a typed "steady as she goes" included) with nothing printed, spoken or played after it and no speaker connecting after it, and, once the speakers have reported playback, only after its own "done" (the keyboard carve-out, CPO calls 2026-12-03 and 2026-12-04 12:20); otherwise the whole headline is said again. "Avast" never changes the mode or the item on the air; an interrupted approval picks up with its whole headline | built | `src/radio.js` (`#approve`, `#sayApproval`, `#interrupt`, `#cutPoint`, `#resume`) | `test/r8-approval-invariant.test.js`: the five failing sequences from the round-5 H4 review and a fuzz over 5,001 fixed seeds (speaker drops, reconnects, speakers connecting where none were, typed and spoken resumes, flushed utterances, talking, resets) checked after every step; `test/r9-h4-round6-approval.test.js`; `test/r10-keyboard-carve-out.test.js`; `test/r11-approval-asked.test.js` (round-7 review sequences, CPO calls 3 to 5); `test/r12-cpo-1220.test.js` (CPO rulings 2026-12-04 12:20; the r8 fuzz runs half its sessions with `autoAdvance`); H5 fuzz spec tests; synthetic sessions only |
| A misheard "avast" ("a vast", "uh-vast") while the First Mate is silent is ordinary words | built | `src/radio.js` (`#hear`, `#interruptRest`) | Unit tests and H5 spec test |
| "Weigh anchor" (next) lifts a "drop anchor" hold, also one set during a report, and plays the next report | built | `src/radio.js` (`#command`) | Unit tests and H5 spec tests |
| Follow-up reader slice (in the tree, switched off by `CONFIDENT_SHELL_READER` in `src/brief.js` since fix round 13; not what ships): Spoken approval: every step named in order (cd included, paths kept, function bodies read, `$'…'` read as quoting), counted past three ("run 5 programs: ls, pwd, echo, rm, and one more"); a compound command (substitution, wrappers, control words, assignments, here-documents, redirects) still names its programs, the wrapped one too, or counts them past three, with what it can harm (deletes, moves, empties or overwrites home and system paths, formats a disk, deletes cluster or cloud resources, force-pushes, `git reset --hard`, writes to `~/.ssh`, dotfiles or `/etc`); inline code (`-c`, `-e`, `-E`, `-r`, `--eval`, `--print`, joined or with `=`), here-documents and `<` into an interpreter said as "code hidden inside it"; a program word with `$`, `{`, `*`, `?`, `[` or a backslash said as "a command whose program I can't name" (one with only a backslash still read as the program it spells, with every harm check); wrapper options with values joined on, in the next word, or as listed long options (`sudo -uroot`, `sudo --user root`, `timeout -k5s`, `xargs --max-args 1`, `su - root -c …`) read past to the program run; every `find -exec`/`-ok` clause read as a command; `-t`/`--target-directory` and `git -C … clean` read; `#` comments passed over whole, so nothing in one is a redirect or here-document; `for`/`select x do` bodies read; a line outside the plain grammar, which is an allowlist (`src/plain.js`, listed item by item in SECURITY.md, which a test holds to the code: word characters, `'…'`, `"…"` with no `\`, backtick or `$`, `$'…'` with only `\'` and `\\`, plain `$(…)` and backticks, `;` `&&` `||` `|` and newlines, plain redirects and here-documents, listed grammar words, listed variable names, and listed programs, subcommands, shells, interpreters and wrapper options; anything else, `$HOME`, globs, brace expansion, `&`, `|&`, `&>`, `<(…)`, `((…))`, `[[ ]]`, comments, `\`, an unlisted program, subcommand or variable included, is outside) said as "a command I can't read in full", naming none of its programs unless the line was read whole and only a name in it is unlisted, with up to three harm words, harm first, then "and more"; `$'…'` escapes, `$"…"` and brace expansions decoded for the harm-word scan; harm words taken from a scan of the whole text on every line, parsed or not (the line read with continuations, quotes and backslashes taken out, with substitution brackets as step breaks, with quotes as spaces, and word by word), with paths read as the filesystem sees them (`/tmp/../etc`, `~user/.ssh`); the code string of `sh -c`, `su -c`, `flock FILE -c`, `script -c`, `env -S` and `eval` read as a command line, its programs named; `install -C`, `runuser -uroot`, `sudo LANG=C`, `curl … \| /bin/sh`, `parallel ::: …`, `trap -- …` read right; a named coprocess read like a function; compound lines end "Say more grog for all of it."; then the agent's claim, one sentence of at most 120 characters, only if it fits whole after the fullest wording of the command (it never shortens it); the whole headline at most 220 characters, past which the tail of the risk list is cut and the count stays; other tools' file paths, addresses and tool names kept in backticks | planned | `src/plain.js` (`check`, the tables), `src/brief.js` (`readShell`, `outsidePlain`, `salvageRisks`, `describeShell`, `claim`, `describeRequest`) | `test/rulings.test.js` (R9, R9b) with every command from the H4 reviews, `test/r9-h4-round6-reader.test.js`, `test/r11-plain-grammar.test.js` (SECURITY.md and the tables agree, both ways; every failing input of H4 round 7, findings 2-4 and notes), a second generative test (`test/r11-reader-generative.test.js`: 6,000 fixed seeds with every construct H4 round 7 listed plus ANSI-C, `$"…"`, brace expansion, `$((…))`, `[[ ]]`, process substitution, coprocesses, functions, `\` before a program, `\|&`, `&>`, `2>&1`, `<>` and `&`; each line read in full with every program and harm word, or outside with every harm word; 3,730 of them failed on the round-10 reader, none now), and a generative test with ground truth (`test/r9-reader-generative.test.js`: 6,000 fixed seeds embedding known risky commands in random wrappers, quoting, substitutions, here-documents, comments and continuations; 2,003 of them failed on the round-8 reader, none now); unit and H5 spec tests; the harm list is heuristic and does not look inside scripts; not tried with a real agent asking to run a hostile command |
| Approvals, fix round 13 (H4 r9 tripped the CTO + CPO circuit-breaker): every shell line is said as "run a command I can't read in full", then the risk words salvaged from the whole text (the parse's and `salvageRisks`'), harm first, up to three, then "and more", and "Say more grog for all of it." before the question; no program is named and no program list is given; it still needs its own yes | built | `src/brief.js` (`CONFIDENT_SHELL_READER = false`, `opaqueShell`, `describeShell`) | `test/r13-opaque.test.js`: a property test over 5,156 lines (6,000 generated by `generate`, `generate11` and `generate12`, every H4 r8 and r9 input, deduplicated) that every summary starts with "run a command I can't read in full", gives only risk words, and is said with "Say more grog for all of it."; `test/r13-salvage.test.js`: one test per H4 r9 input (F2 `mv -t DIR`, F3 `git push --mirror` and pipes over blank lines and comments, Note A's writes and code-running options), 45 in all, and a test that no option table has a letter or long name both as a flag and with a value; the known salvage gaps are listed in SECURITY.md |
| Approvals, the follow-up reader slice: the confident plain-grammar reader switched back on, with its tests, one command shape at a time, ordered by how often each shape appears in a week of real transcripts; an opaque line is then said in the CPO's short wording ("Can't read it all. Risks: …") | planned | `src/brief.js` (`readBack`, `CONFIDENT_SHELL_READER`), `src/plain.js` | Not built. The reader's existing tests run against `readBack` directly; it ships only after its own H4 review |
| Approvals, the next slice, first after this stack merges: confident read-backs for exactly three shapes outside today's plain grammar: Claude Code's commit form (`git commit -m "$(cat <<'EOF' … EOF)"`), `cd ..`, and a substitution with no arguments such as `"$(date)"`; and harm words taken only from command words, so `grep sudo notes.txt` stops saying "runs as root". It goes first because hearing "can't read in full" on every commit wears operators down, which is a safety cost in its own right (CPO, 2026-12-03) | planned | `src/brief.js` (`outsidePlain`, `describeShell`) | Not built. Each shape gets its own seeded fuzz test against ground truth and its own H4 review before it ships; nothing else widens with it |
| Follow-up reader slice (in the tree, switched off by `CONFIDENT_SHELL_READER` in `src/brief.js` since fix round 13; not what ships): Approvals, fix round 12 (H4 r8): the plain grammar is narrower. Function definitions, every command substitution (`$(…)`, backticks, in any position), an option not spelled in full in its program's table (every listed program and subcommand now has one; abbreviations like `cp --t=` or `git reset --har` are outside), `su`/`runuser --`, and a newline after `|` are outside; `chrt` takes a priority only when it is digits; `curl -o`/`sort -o` are said as writes. The risk words read options from the same tables. Outside lines are still "a command I can't read in full" with their risk words. | planned | `src/plain.js` (`PROGRAMS`, `readOptions`), `src/brief.js` | `test/r12-reader.test.js`: every H4 r8 input, and `generate12` (4,000 seeds: 3,731 fail on 7d6c814, 0 now); `test/r11-plain-grammar.test.js` keeps SECURITY.md's tables equal to the code's |
| Approvals: wrappers and pipes the risk heuristic misses today are caught and named: `pkexec rm -rf /` is said as "run a command I can't read in full, which deletes files" without "runs as root"; `nsenter -t 1 -m sh` as "run a command I can't read in full" without the shell it runs; `wget -O- … \| python3` and `curl … \| python` without "runs code downloaded from the internet"; programs inside code given to `python -c`, `node -e` and other non-shell interpreters named (today only "code hidden inside it" and the harm words the whole-text scan finds); `rsync`, `scp` and `tar -C` targets; and similar | planned | `src/brief.js` (`WRAPPERS`, `AS_ROOT`, the download-and-run check) | Accepted as a heuristic for this merge (CPO ruling, 2026-12-03); until then the boundary is the read-back plus one yes per command, and "more grog" reads the whole command |
| Approvals: Unicode look-alikes normalised: Cyrillic and Greek look-alikes, small capitals (`ᴀʏᴇ`) and similar confusables folded to plain letters in the approval wording and the yes forms, not only in the scrub of agents' text | planned | `src/prowords.js` (`fold`, `exactYes`), `src/brief.js` | Not built; the scrub of agents' text folds the listed Cyrillic and Greek letters and full-width letters only (CPO ruling, 2026-12-03) |
| Network allow-list only on syntactically valid IPv4 and IPv6 addresses; pairing key, pairing code and approval-bridge secret compared in constant time, only as strings | built | `src/net.js`, `src/server.js` | `test/net.test.js`, `test/rulings.test.js` (R14) and H5 spec tests |
| Traces keep transcript text and error messages only with `FIRSTMATE_TRACE_CONTENT=1`; otherwise a failed span records `error.type` only | built | `src/trace.js` (`fail`) | `test/rulings.test.js` (R12) and H5 spec tests |
| Deterministic eval gate | built | `evals/run-deterministic.js` | `npm run eval:deterministic`, in CI |
| Router accuracy on recorded answers | built | `evals/fixtures/router-replay.jsonl` | 73 live Haiku answers recorded 2026-12-01 (43 from the first round, 30 for the stress cases), replayed in CI; the two cut-in answers for `fm-163` and `fm-164` were dropped when only "avast" came to cut in (PO ruling R2) |
| Binary judge and calibration | built | `evals/judge.js`, `evals/calibrate.js` | Calibration replay (recorded verdicts): `npm run eval:calibrate` replays `evals/fixtures/judge-replay*.jsonl` and calls no model. 119 traces labelled by the agent that built them, recorded live with Sonnet and Haiku 2026-12-01; person review planned. The gate fails if `hard-negatives.jsonl` is missing or empty |
| The judge measures the router's own instruction and read-back text on the recorded answers | planned | | Today the deterministic gate checks action, project, thread, crew, session and role, not the wording; the judge only runs on the labelled calibration traces |
| Hard-negative calibration split (wrong crew trade, dropped prohibition, guessed project, polite blanket permission, near-homophones, terse passes) | built | `evals/hard-negatives.jsonl` | 39 synthetic traces; gated on their own (TPR, TNR, kappa); caught the first rubric passing wrong crew trades (Sonnet hard-split kappa 0.742) before the crew-trade rule; one live run per rubric |
| OpenTelemetry spans | built | `src/trace.js` | Unit test; `--trace` in CI writes them as an artifact |
| CI eval gate | built | `.github/workflows/eval-gate.yml` | First run on the pull request that added it |
| Linked laptop (peers) | simulated | `src/peers.js` | Two dispatchers on one PC; not on a real second computer |
| Peer failover: reattach, give up after 15 minutes, restart, stale peer | simulated | `src/peers.js`, `test/failover.test.js` | Integration tests with a scripted link and a stand-in clock; not tried on a real dropped connection |
| Simultaneous reports: first finished, first announced | built | `src/radio.js` (`notify`) | `test/failover.test.js` |
| Earbud button as Avast | built | Android app | Not tried on real earbuds |
| A walk on mobile data with earbuds | planned | | |

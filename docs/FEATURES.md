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
    approvals["Shell commands need a spoken yes;<br/>programs named before the agent's<br/>claim: built"]:::built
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
    judge["Binary LLM judge, calibrated:<br/>TPR, TNR, kappa: built"]:::built
    hardneg["Hard-negative calibration split,<br/>39 near misses, gated on its own,<br/>Sonnet vs Haiku: built"]:::built
    labels["Calibration labels reviewed<br/>by a person: planned"]:::planned
    ci["CI eval gate on pull requests,<br/>scorecard in job summary: built"]:::built
  end

  mic --> stt --> prowords --> noise --> router --> readback --> approvals
  noise --> nearend
  stt --> crosstalk
  speaker -.-> crosstalk
  readback --> backlog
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
| Only "avast" acts over the First Mate's voice; a barge-in word ("wait", "hang on") only pauses playback; everything else is greyed out and ignored | built | `src/radio.js` (`#hear`, `#bargeIn`, `#holdCrosstalk`) | Unit tests and eval cases (`fm-049`, `fm-161` to `fm-170`, H5 spec tests) on synthetic transcripts; not tried with real passers-by. A passer-by while the First Mate is silent still cannot be told from the operator; speaker verification is planned |
| Read-back waits for "aye aye": any other words are asked again, a correction needs the end phrase | built | `src/radio.js` (`#awaitingYesNo`) | Unit tests, eval cases `fm-082`, `fm-085` and the H5 social-engineering spec tests |
| A misheard "avast" ("a vast", "uh-vast") while the First Mate is silent is ordinary words | built | `src/radio.js` (`#hear`, `#interruptRest`) | Unit tests and H5 spec test |
| "Weigh anchor" (next) lifts a "drop anchor" hold, also one set during a report, and plays the next report | built | `src/radio.js` (`#command`) | Unit tests and H5 spec tests |
| Spoken approval names every program first ("run curl, then sh"), then the agent's description as its claim | built | `src/brief.js` (`describeRequest`) | Unit tests and H5 spec tests; not tried with a real agent asking to run a hostile command |
| Network allow-list only on syntactically valid IPv4 and IPv6 addresses; pairing key compared only as non-empty strings | built | `src/net.js` | `test/net.test.js` and H5 spec tests |
| Deterministic eval gate | built | `evals/run-deterministic.js` | `npm run eval:deterministic`, in CI |
| Router accuracy on recorded answers | built | `evals/fixtures/router-replay.jsonl` | 73 live Haiku answers recorded 2026-12-01 (43 from the first round, 30 for the stress cases), replayed in CI; the two cut-in answers for `fm-163` and `fm-164` were dropped when only "avast" came to cut in (PO ruling R2) |
| Binary judge and calibration | built | `evals/judge.js`, `evals/calibrate.js` | 119 traces labelled by the agent that built them, recorded live with Sonnet and Haiku 2026-12-01; person review planned |
| Hard-negative calibration split (wrong crew trade, dropped prohibition, guessed project, polite blanket permission, near-homophones, terse passes) | built | `evals/hard-negatives.jsonl` | 39 synthetic traces; gated on their own (TPR, TNR, kappa); caught the first rubric passing wrong crew trades (Sonnet hard-split kappa 0.742) before the crew-trade rule; one live run per rubric |
| OpenTelemetry spans | built | `src/trace.js` | Unit test; `--trace` in CI writes them as an artifact |
| CI eval gate | built | `.github/workflows/eval-gate.yml` | First run on the pull request that added it |
| Linked laptop (peers) | simulated | `src/peers.js` | Two dispatchers on one PC; not on a real second computer |
| Peer failover: reattach, give up after 15 minutes, restart, stale peer | simulated | `src/peers.js`, `test/failover.test.js` | Integration tests with a scripted link and a stand-in clock; not tried on a real dropped connection |
| Simultaneous reports: first finished, first announced | built | `src/radio.js` (`notify`) | `test/failover.test.js` |
| Earbud button as Avast | built | Android app | Not tried on real earbuds |
| A walk on mobile data with earbuds | planned | | |

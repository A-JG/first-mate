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
    router["Routing to project, thread, session<br/>and crew trade (Haiku): built"]:::built
    readback["Read-back and yes or no<br/>before any agent runs: built"]:::built
    approvals["Shell commands need a spoken yes<br/>built"]:::built
    backlog["Backlog of reports, parley,<br/>more grog, stow it: built"]:::built
    crew["Eight crew with trades and voices<br/>built"]:::built
    tts["Local pirate voices (Kokoro, Piper)<br/>built"]:::built
    newproj["Maiden voyage: new project<br/>built"]:::built
    sessions["Pick up a Claude Code session,<br/>copy if open: built"]:::built
    service["Start at login (systemd user service)<br/>built"]:::built
    trace["OpenTelemetry gen_ai spans<br/>as OTLP/JSON lines: built"]:::built
  end

  subgraph Fleet["Other computers"]
    pair["Pairing with a six-digit code<br/>built"]:::built
    peers["Projects and sessions on a linked laptop<br/>simulated: two dispatchers on one PC"]:::simulated
    peerproj["Maiden voyage on another computer<br/>planned"]:::planned
  end

  subgraph Evals["Evals and CI"]
    dataset["107 noisy transcripts with ground truth<br/>simulated: synthetic, not recorded"]:::simulated
    realtx["Real transcripts from walks<br/>planned"]:::planned
    taxonomy["Failure taxonomy and baseline<br/>error analysis: built"]:::built
    detgate["Deterministic gate: commands, end phrase,<br/>safety, schema, existence, latency: built"]:::built
    replay["Router accuracy on recorded<br/>live Haiku answers: built"]:::built
    judge["Binary LLM judge, calibrated:<br/>TPR, TNR, kappa: built"]:::built
    labels["Calibration labels reviewed<br/>by a person: planned"]:::planned
    ci["CI eval gate on pull requests,<br/>scorecard in job summary: built"]:::built
  end

  mic --> stt --> prowords --> noise --> router --> readback --> approvals
  readback --> backlog
  router --> crew --> tts
  router --> newproj
  router --> sessions
  router --> peers
  pair --> peers
  prowords -. spans .-> trace
  router -. spans .-> trace
  dataset --> detgate
  realtx -.-> dataset
  taxonomy --> detgate
  replay --> ci
  detgate --> ci
  judge --> ci
  labels -.-> judge
```

| Feature | Status | Where | Checked how |
|---|---|---|---|
| Noisy transcript dataset | simulated | `evals/dataset.jsonl` | 107 synthetic cases imitating Whisper on a walk; none recorded outdoors yet |
| Deterministic eval gate | built | `evals/run-deterministic.js` | `npm run eval:deterministic`, in CI |
| Router accuracy on recorded answers | built | `evals/fixtures/router-replay.jsonl` | 44 live Haiku answers recorded 2026-12-01, replayed in CI |
| Binary judge and calibration | built | `evals/judge.js`, `evals/calibrate.js` | 64 traces labelled by the agent that built it; person review planned |
| OpenTelemetry spans | built | `src/trace.js` | Unit test; `--trace` in CI writes them as an artifact |
| CI eval gate | built | `.github/workflows/eval-gate.yml` | First run on the pull request that added it |
| Linked laptop (peers) | simulated | `src/peers.js` | Two dispatchers on one PC; not on a real second computer |
| Earbud button as Avast | built | Android app | Not tried on real earbuds |
| A walk on mobile data with earbuds | planned | | |

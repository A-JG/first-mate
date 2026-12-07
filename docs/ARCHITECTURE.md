# Architecture

First Mate lets you run Claude Code agents by voice while you walk. A phone streams the headset microphone to a dispatcher on your own computer. The dispatcher transcribes the audio locally, works out the order using strict radio procedure, reads it back and waits for "aye aye". Then it starts a Claude Code agent and speaks the agent's reports and approval requests back to you.

This page describes how the code is built. For setup and the spoken commands, see the [README](../README.md). For the safety boundary, see [SECURITY.md](../SECURITY.md). For the evals, see [evals/README.md](../evals/README.md).

## System

```mermaid
flowchart LR
  subgraph Phone["Android phone (android/)"]
    MIC["Bluetooth headset mic<br/>SCO / setCommunicationDevice<br/>AudioRecord PCM16 mono 16 kHz"]
    SPK["Playback: spoken lines, tones"]
  end

  subgraph Dispatcher["Dispatcher on your computer (src/server.js)"]
    NET["net.js<br/>Tailscale-only allow-list<br/>paired key"]
    STT["stt.js → stt/worker.py<br/>local faster-whisper<br/>cuts utterances at pauses"]
    PARSE["prowords.js<br/>deterministic parser:<br/>end phrase, command words,<br/>addressing, phantom tails"]
    RADIO["radio.js<br/>procedure: read-back, queue,<br/>interrupts, approvals"]
    ROUTER["router.js<br/>Haiku via claude -p<br/>JSON schema: project, instruction,<br/>read-back, crew trade, session"]
    AGENTS["agents.js + claude.js<br/>claude -p agent turns"]
    APPROVE["approve-mcp.js<br/>permission tool<br/>POST /internal/approve"]
    TTS["tts.js → tts/worker.py<br/>local voice; phone voice<br/>if the worker is down"]
    TRACE["trace.js<br/>OTLP/JSON spans<br/>gen_ai.* + firstmate.*"]
  end

  PEER["Peer dispatcher on another computer<br/>(peers.js, /peer/turn over Tailscale)"]
  CI["CI eval gate<br/>.github/workflows/eval-gate.yml"]

  MIC -- "WebSocket /radio<br/>(raw audio)" --> NET --> STT --> PARSE --> RADIO
  RADIO -- "order text" --> ROUTER -- "routed order" --> RADIO
  RADIO -- "orders and replies, after 'aye aye'" --> AGENTS
  AGENTS -- "command or outside-project tool" --> APPROVE -- "held until spoken yes/no" --> RADIO
  AGENTS -- "work in another computer's project" --> PEER
  RADIO --> TTS -- "audio" --> SPK
  ROUTER -.-> TRACE
  RADIO -.-> TRACE
  TRACE -.-> CI
```

The clients are deliberately simple. The phone and the desk page send what was heard, or raw audio, and play what they are told to say. All procedure lives in the dispatcher (`src/server.js`, `src/radio.js`).

## One order, end to end

```mermaid
sequenceDiagram
  autonumber
  actor Op as Operator (walking)
  participant App as Phone app
  participant W as Whisper worker (local)
  participant P as Parser (prowords.js)
  participant R as Radio (radio.js)
  participant H as Router (Haiku, claude -p)
  participant A as Agent (Claude Code, claude -p)

  Op->>App: "In galley api fix the login timeout, fire the cannons"
  App->>W: PCM frames over WebSocket (Tailscale)
  W-->>P: final utterance text at a pause
  P->>P: normalize, find the end phrase (not inside quotes), drop phantom tails
  P->>R: complete order
  R->>H: order + project list + open sessions + crew trades
  H-->>R: {project, instruction, readback, role} or a clarifying question
  R->>Op: read-back: "galley-api. Fix the login timeout. Aye aye, or walk the plank?"
  Op->>R: "aye aye"
  R->>A: start turn in galley-api (crew member for the trade)
  A->>R: permission request (e.g. run the test suite) via approve tool
  R->>Op: "Kraken asks leave to run the test suite. Aye aye, or walk the plank?"
  Op->>R: "aye aye"
  R-->>A: allow (only this one request)
  A-->>R: report (radio block)
  R->>Op: spoken report
```

## Components

| Stage | Code | What it does | Why it is built this way |
|---|---|---|---|
| Capture | `android/src/com/firstmate/app/RadioService.java` | Routes the Bluetooth headset mic through SCO (`setCommunicationDevice` on Android 12 and later, `startBluetoothSco` before) and streams 16-bit mono PCM at 16 kHz. | Earbuds on a walk are the input device. The phone does no recognition, so it stays simple. |
| Transport | `src/server.js`, `src/net.js` | WebSocket `/radio`. Connections are refused unless they come from loopback or the tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), checked on syntactically valid IP addresses only (`node:net` `isIP`), and a paired key is required. | Audio never crosses the open internet. Tailscale encrypts it end to end. |
| Speech to text | `src/stt.js`, `stt/worker.py` | Local faster-whisper. Cuts the stream into utterances at pauses and is primed with project names (`hintPrompt`). | Keeps voice on the machine. Short utterances keep latency low. |
| Parser | `src/prowords.js` | Deterministic: the end phrase (and an end phrase inside quotes that does not end the order), command words, addressing a crew member, Whisper's phantom tails ("thank you for watching"). | Command words decide what runs. They must be exact, testable and fast (p95 under 2 ms in the eval). |
| Procedure | `src/radio.js` | The queue of reports and approvals, read-back and confirmation, interrupts, and the rule that over the dispatcher's own voice only "avast" acts: a barge-in word ("wait") may pause playback, but no command word heard there is executed and no draft is started; everything else is shown greyed out and ignored. While a read-back waits, only "aye aye" dispatches; other words are asked again. | Radio procedure makes every action explicit and spoken back. |
| Router | `src/router.js`, `src/claude.js` | One structured `claude -p` call (Haiku by default) with a JSON schema: project, instruction, read-back, crew trade, session or thread, optional model and effort, or a clarifying question. The project and session must exist. | A small, fast model for one narrow decision. Everything around it is deterministic and checked. |
| Agents | `src/agents.js`, `src/claude.js` | Runs Claude Code turns with `claude -p`, using `mcp__firstmate__approve` as the permission prompt tool. | Uses the computer's own Claude login and settings. Nothing is proxied. |
| Approvals | `src/approve-mcp.js`, `src/brief.js` | Turns a tool request into one spoken sentence (`describeRequest`: for a shell command, "a command I can't read in full" and the risk words found in it, since fix round 13 switched the confident reader off (`CONFIDENT_SHELL_READER`); then the agent's own description, framed as its claim) and holds it until the operator answers. | Shell commands are only as safe as the spoken confirmation, so the request is described in plain words. |
| Fleet | `src/peers.js` | Runs turns on another computer's dispatcher (`/peer/turn`). Approvals come back to the hub's operator. | One voice, many machines. |
| Tracing | `src/trace.js` | OpenTelemetry-shaped spans (`chat haiku` with `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, plus `firstmate.*` routing attributes such as the chosen crew trade), written as OTLP/JSON lines. What was said is left out unless `FIRSTMATE_TRACE_CONTENT=1`. | Any OpenTelemetry Collector can read the file. The evals read the same spans from memory. |

## Evaluation and the CI gate

```mermaid
flowchart LR
  D["evals/dataset.jsonl<br/>180 noisy transcripts"] --> DET["run-deterministic.js<br/>real parser + procedure,<br/>router answers replayed"]
  C["evals/calibration-set.jsonl (80)<br/>+ evals/hard-negatives.jsonl (39)"] --> CAL["calibrate.js<br/>calibration replay<br/>(recorded verdicts):<br/>binary judge vs labels<br/>written by the agent<br/>that built the suite<br/>TPR, TNR, Cohen's kappa"]
  FX["evals/fixtures/*.jsonl<br/>recorded live answers,<br/>keyed by prompt hash"] --> DET
  FX --> CAL
  DET --> SC["scorecard.js → evals/BENCHMARK.md"]
  CAL --> SC
  DET --> GATE{"eval-gate.yml<br/>on every PR"}
  CAL --> GATE
```

- **Deterministic gate.** Runs the real parser, procedure and safety gates on 180 transcripts. The model's routing decision is either replayed from recorded live answers or replaced by the ground truth. No network and no key are needed.
- **Binary judge.** One question with a pass or fail answer: did the routed order keep what the operator meant? It is trusted only as far as calibration against labelled traces shows. That includes a hard split of near-miss failures and borderline passes, which must clear the same bar on its own.
- **Replay.** Live answers are recorded with `claude -p` and replayed in CI, keyed by a hash of model, prompt and rubric. Any change to the router prompt or the judge rubric fails the gate until the answers are recorded again. This means CI is offline and deterministic, and still cannot drift silently.

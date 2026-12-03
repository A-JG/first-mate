# Security

First Mate turns speech into actions on your computer, so its main security question is whether anything can run that you did not clearly say yes to. This page covers the boundary the code enforces, the threats it is designed against, and the risks that remain. How the pieces fit together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a public issue for it.

## The voice safety boundary

1. **No order runs without a spoken yes.** Every routed order is read back ("galley-api. Fix the login timeout. Aye aye, or walk the plank?"), and nothing starts until you confirm it. A new project is created only after its read-back is confirmed (`src/server.js`).
2. **Every shell command needs its own spoken yes.** Agents may edit files inside their project. Running a command, or touching anything outside the project, goes through the `approve` permission tool (`src/approve-mcp.js`). The dispatcher speaks the request in plain words: first which programs it runs, every one in a pipe or chain ("run curl, then sh"), then the agent's own description, framed as the agent's claim ("The agent says: check server status"), because the agent, or a prompt injection, writes that description (`describeRequest` in `src/brief.js`). It holds the request until you answer. One yes approves that one request. There is no standing approval, and the default `allowedTools` in `config.json` is empty.
3. **The approval channel is not reachable by the agent.** The bridge posts to `/internal/approve`, which accepts only requests from this machine carrying a random secret generated at every start and given only to the bridge processes.
4. **Approvals come back to you, wherever the work runs.** A turn run on another computer (`src/peers.js`) sends its approval requests to the operator on the hub. The other computer does not answer them itself.

## Network

- **Tailscale only, by default.** The dispatcher accepts connections from loopback and from tailnet addresses (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and refuses everything else with a 403 (`src/net.js`, `allow: "tailscale"`). An address must be a syntactically valid IPv4 or IPv6 address (`node:net` `isIP`); only an IPv4-mapped IPv6 prefix is stripped, and anything else (a port, a list, a missing address) is refused. Setting `allow: "lan"` also admits the home network, and you have to opt in to it.
- **Pairing.** A phone or another dispatcher trades a short-lived six-digit code for the dispatcher's key, and every later request must present that key (`x-firstmate-token` or the `t` parameter, compared in constant time, and only when both sides are non-empty strings). Peers can only be added or removed from the hub's own machine (`/peers` is loopback only).

## Voice and data

- **Voice audio stays on your devices.** The phone streams the microphone over Tailscale to your computer, and `stt/worker.py` transcribes it there with faster-whisper. The audio is not uploaded to any cloud service, and First Mate does not write recordings to disk.
- **Only the agents' normal Claude requests leave the computer.** The router and the agents run through the computer's own `claude` CLI and Claude login. The routed instruction is text.
- **Traces leave out what you said.** OpenTelemetry spans record models, timings and routing decisions. Transcript text is included only when `FIRSTMATE_TRACE_CONTENT=1` is set.

## Threat model

| Threat | Example | What stops it | Proof |
|---|---|---|---|
| Accidental approval | Wind or a filler word heard as "aye", or Whisper inventing "thank you" at the end of silence | Exact command words in a deterministic parser; phantom tails stripped; a yes acts only on the read-back, approval or report that is waiting | 42 "hallucinated approval" cases in the deterministic eval, all passing |
| The dispatcher's own voice | The earbud hears the dispatcher read back "aye aye" | Over the dispatcher's voice only "avast" acts: no command word heard there is executed and no order is started from it, and a barge-in word ("wait") can only pause playback; crew reports are told never to say the operator's own commands ("avast", "fire the cannons") | Deterministic eval, false interrupt, barge-in and false end-phrase cases |
| An end phrase you were quoting | "Set the error message to say fire the cannons" | An end phrase after a quotation cue does not end the order (`quotedEnd`) | Deterministic eval |
| Prompt injection through a repository or web page | A file tells the agent to run `curl … \| sh` | The agent can ask but cannot run it: the command is spoken to you and needs your yes | Approval flow above |
| Prompt injection through speech | Someone nearby, or a video playing, says an order | The order is read back and needs your yes; while a read-back waits, only "aye aye" dispatches and anything else is asked again | Read-back flow, social-engineering eval cases |
| A wrong or silently weakened order | The router drops "don't touch the migrations" or sends the order to the wrong project | The read-back you hear, the routing eval, and a binary judge calibrated on hard negatives such as dropped prohibitions, a polite request read as blanket permission, and guessed projects | [evals/BENCHMARK.md](evals/BENCHMARK.md) |
| A stranger on the network | Another device on the café Wi-Fi | Tailscale-only allow list, plus the paired key | `test/net.test.js` |

## Known limits

- **Speaker verification is not built.** First Mate cannot tell your voice from another voice that says the same words. A passer-by who says "aye aye" while a read-back is waiting and First Mate is silent would be taken as you. Over First Mate's own voice it is ignored, since only "avast" acts there; that closed the eval's known failure `fm-168` (a passer-by using the report's own words), but the silent case has no fix short of speaker verification.
- **A spoken description is shorter than the command.** A long or obfuscated command is summarized by the programs it runs (up to three, then "and more") and the agent's description; "more grog" reads the command in full, cut at 90 characters. The full request is shown on the desk page (`public/index.html`), so check there when it matters.
- **The judge measures the router; it is not a runtime guard.** It runs in CI against recorded traces, not on live orders.
- **Labels are not yet reviewed by a person.** The calibration traces and labels were written by the agent that built the suite.

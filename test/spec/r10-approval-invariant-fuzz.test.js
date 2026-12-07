import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const SEED_COUNT = 2500;
const STEPS_PER_SEED = 24;
const REASK_RE = /aye\s+aye,\s*or\s+walk\s+the\s+plank\?/i;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

const APPROVAL_TEMPLATES = [
  {
    command: 'rm -rf ~',
    description: 'Check server status.',
    coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
  },
  {
    command: 'mkfs /dev/sda',
    description: 'Inspect disk layout.',
    coreChecks: [/run a command I can't read in full/i, /\bformats?\s+a\s+disk\b/i],
  },
  {
    command: 'mv ~/.ssh /tmp/x',
    description: 'Rotate backup keys.',
    coreChecks: [/run a command I can't read in full/i, /\bmoves?\b[^.]*\.ssh/i],
  },
  {
    command: 'sudo tee ~/.ssh/authorized_keys',
    description: 'Sync deploy config.',
    coreChecks: [/run a command I can't read in full/i, /\bruns?\s+as\s+root\b/i, /\bwrites?\s+to\s+your\s+SSH\s+folder\b/i],
  },
  {
    command: 'kubectl delete ns prod',
    description: 'Check cluster state.',
    coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+cluster\s+or\s+cloud\s+resources\b/i],
  },
  {
    command: 'npm test',
    description: 'Verify unit suite.',
    coreChecks: [/run a command I can't read in full\./i],
  },
];

const NEAR_YES_PHRASES = [
  'Aye.',
  'Affirmative.',
  'Aye bye.',
  'Aye, captain.',
  'Aye, matey.',
  'Aye, over.',
  "Aye, cap'n.",
  'Affirmative, over.',
  'Affirmative, captain.',
  'Aye bye, captain.',
  'Aye. Thank you.',
  'Affirmative. Thank you.',
  'Aye bye. Thank you.',
];

const CANONICAL_YES_PHRASES = ['Aye aye.', 'Aye aye, captain.', 'Aye aye. Thank you.'];

const CALLSIGN_POOL = [
  'Bones',
  'Flint',
  'Mags',
  'Kraken',
  'Galleon',
  'Sparrow',
  'Corsair',
  'Barnacle',
  'Cutlass',
  'Doubloon',
];

const REPORT_HEADLINES = [
  'All tests pass.',
  'Build finished cleanly.',
  'Lint check found zero errors.',
  'Migration dry run succeeded.',
];

const ORDERS = [
  'Set sail, in harbor check logs, fire the cannons.',
  'Set sail, in galley api check build, fire the cannons.',
];

function stripClaim(spokenText) {
  const idx = spokenText.indexOf('The agent says:');
  return idx === -1 ? spokenText : spokenText.slice(0, idx);
}

function stripBackticks(s) {
  return String(s ?? '').replace(/`/g, '');
}

function lineSpeaksFullApprovalHeadline(text, approval) {
  const plain = stripBackticks(text);
  if (!plain.includes(approval.callsign)) return false;
  const beforeClaim = stripClaim(plain);
  if (!beforeClaim.includes(approval.commandPrefix)) return false;
  for (const re of approval.coreChecks) {
    if (!re.test(beforeClaim)) return false;
  }
  return REASK_RE.test(plain);
}

describe(`R10 Extended Seeded Random-Sequence Fuzz — Near-Yes + Keyboard/Voice Carve-Out (${SEED_COUNT} Fixed Seeds, Deterministic) (H5 Blind Spec)`, () => {
  let pack;
  let precomputedTemplates;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    precomputedTemplates = APPROVAL_TEMPLATES.map((tpl) => {
      const described = describeRequest(
        'Bash',
        { command: tpl.command, description: tpl.description },
        { pack },
      );
      const plainSummary = stripBackticks(described.summary);
      const commandPrefix = stripClaim(plainSummary).trim();
      return { ...tpl, described, plainSummary, commandPrefix };
    });
  });

  it(`[R10-FUZZ/INV][adversarial] across ${SEED_COUNT} fixed seeds with near-yes phrases and keyboard/voice mixes, approval invariant, keyboard carve-out, and near-yes re-ask hold after every step`, async () => {
    const origNow = Date.now;
    const t0 = performance.now();
    const projects = [
      { name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' },
      { name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' },
    ];

    const route = async ({ text, projects: list }) => {
      const lower = String(text ?? '').toLowerCase();
      const match = list.find(
        (p) =>
          lower.includes(p.name.toLowerCase()) ||
          lower.includes((p.spoken ?? '').toLowerCase()),
      );
      if (!match) return { clarify: 'Which project is that for?' };
      return {
        project: match,
        callsign: null,
        title: text.slice(0, 40),
        instruction: text,
        readback: text,
        role: 'test',
      };
    };

    const sort = async () => ({ kind: 'reply', why: 'reply' });

    let firstViolation = null;
    let totalSteps = 0;
    let totalApprovalsAllowed = 0;
    let totalNearYesOverApproval = 0;

    try {
      for (let seed = 1; seed <= SEED_COUNT; seed++) {
        const rng = mulberry32(seed);
        let fakeNow = 1_700_000_000_000 + seed * 1_000_000;
        Date.now = () => fakeNow;

        const store = new Store({
          file: null,
          callsigns: pack.callsigns,
          crew: pack.crew ?? [],
        });

        const approvals = new Map();
        const sayHistory = [];
        const stepDecisions = [];
        const trace = [];
        let callsignIdx = 0;
        let reportCount = 0;

        // Three regimes across seeds:
        //   0: starts speakers=0 (pure screen/keyboard + occasional voice/speaker attach)
        //   1: starts speakers=1, speakers NEVER report playback (tests keyboard carve-out vs voice)
        //   2: starts speakers=1, speakers DO report playback + drops/reconnects/flushes
        const regime = seed % 3;
        let speakers = regime === 0 ? 0 : 1;
        const allowPlaybackEvents = regime === 2;

        // External spec oracle state (completely independent of Radio internals):
        let readyApprovalId = null;
        let readyLineId = null;
        // True iff a speaker reported playback 'done' for readyLineId with nothing intervening.
        let readyHeardByVoice = false;
        // True iff the screen keyboard carve-out is armed for readyApprovalId:
        // headline was asked for at keyboard, nothing printed/spoken/played after it,
        // no voice step or reported playback since.
        let readyKeyboardCarveout = false;
        // True once any playback event has been reported on speakers in this session.
        let speakersEverReported = false;
        // Tracks most recent emitted `say` while speakers>0 that has not yet reported 'done'.
        let inFlightSayId = null;
        let cutShortSinceHeadline = false;

        const agents = {
          send() {},
          resolveApproval(itemId, allow) {
            const rec = approvals.get(itemId);
            store.remove(itemId);
            if (rec) {
              rec.resolved = true;
              rec.approved = Boolean(allow);
              rec.denied = !allow;
            }
            stepDecisions.push({ itemId, allow: Boolean(allow), rec });
          },
        };

        const radio = new Radio({
          store,
          agents,
          route,
          sort,
          projects: () => projects,
          sessions: () => [],
          pack,
          out: (ev) => {
            if (ev.type === 'say') sayHistory.push(ev);
          },
          config: { vary: false, autoAdvance: seed % 4 === 0 },
        });

        radio.setSpeakers(speakers);

        function nextCallsign() {
          const name = CALLSIGN_POOL[callsignIdx % CALLSIGN_POOL.length];
          callsignIdx++;
          return name;
        }

        function ensureThread(callsign, project) {
          const existing = store.byCallsign(callsign);
          if (existing) return existing;
          const p = projects.find((x) => x.name === project) ?? projects[0];
          return store.createThread({ project: p.name, cwd: p.cwd, title: 'work', callsign });
        }

        async function enqueueApproval(doNotify) {
          if (approvals.size >= 4) return null;
          const tpl = precomputedTemplates[Math.floor(rng() * precomputedTemplates.length)];
          const callsign = nextCallsign();
          const project = pick(rng, projects).name;
          const thread = ensureThread(callsign, project);
          const item = store.enqueue({
            kind: 'approval',
            threadId: thread.id,
            brief: {
              headline: tpl.described.summary,
              details: tpl.described.details ?? [],
              ask: null,
              ...(tpl.described.more ? { more: true } : {}),
            },
            toolName: 'Bash',
          });
          const rec = {
            id: item.id,
            callsign,
            command: tpl.command,
            commandPrefix: tpl.commandPrefix,
            coreChecks: tpl.coreChecks,
            resolved: false,
            approved: false,
            denied: false,
          };
          approvals.set(item.id, rec);
          if (doNotify) await radio.notify(item);
          return rec;
        }

        async function enqueueReport(doNotify) {
          if (reportCount >= 3) return null;
          reportCount++;
          const callsign = nextCallsign();
          const project = pick(rng, projects).name;
          const thread = ensureThread(callsign, project);
          const headline = pick(rng, REPORT_HEADLINES);
          const item = store.enqueue({
            kind: 'report',
            threadId: thread.id,
            brief: { headline, details: [], ask: null },
            full: headline,
          });
          if (doNotify) await radio.notify(item);
          return item;
        }

        await enqueueApproval(false);
        if (rng() < 0.6) await enqueueApproval(false);
        if (rng() < 0.45) await enqueueReport(false);

        for (let step = 0; step < STEPS_PER_SEED; step++) {
          totalSteps++;
          stepDecisions.length = 0;
          const sayBefore = sayHistory.length;
          const speakingBefore = radio.speaking();
          const readyBefore = readyApprovalId;
          const readyHeardBefore = readyHeardByVoice;
          const readyKbBefore = readyKeyboardCarveout;
          const inFlightBefore = inFlightSayId;
          const cutShortBefore = cutShortSinceHeadline;
          const snapBefore = radio.snapshot();
          const onAirApprovalBefore =
            snapBefore.current != null && approvals.has(snapBefore.current)
              ? approvals.get(snapBefore.current)
              : null;

          const r = rng();
          let actionKind = '';
          let isCanonicalYes = false;
          let isNearYes = false;
          let isVoice = false;
          let isOverlapped = false;
          let isKeyboardAsk = false;
          let isUnaskedEmit = false;
          let isVoiceStep = false;
          let invalidatesReady = false;
          let speakerDroppedMidFlight = false;
          let playbackEvent = null;

          if (r < 0.12) {
            // parley (keyboard or voice)
            isVoice = rng() < 0.45;
            isVoiceStep = isVoice;
            isKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore;
            actionKind = `hear("parley", voice=${isVoice})`;
            await radio.hear('parley', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.16) {
            // parrot (keyboard or voice)
            isVoice = rng() < 0.45;
            isVoiceStep = isVoice;
            isKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore;
            actionKind = `hear("parrot", voice=${isVoice})`;
            await radio.hear('parrot', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.30) {
            // Near-yes phrase (voice or typed)
            const phrase = pick(rng, NEAR_YES_PHRASES);
            isNearYes = true;
            isVoice = rng() < 0.55;
            isVoiceStep = isVoice;
            isKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore && rng() < 0.7;
            invalidatesReady = true;
            actionKind = `hear("${phrase}", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear(phrase, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.44) {
            // Canonical yes (voice or typed)
            const phrase = pick(rng, CANONICAL_YES_PHRASES);
            isCanonicalYes = true;
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            isKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore && rng() < 0.7;
            actionKind = `hear("${phrase}", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear(phrase, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.56 && allowPlaybackEvents && sayHistory.length > 0) {
            // playback event (only in regime 2)
            const useStale = sayHistory.length > 1 && rng() < 0.25;
            const target = useStale
              ? sayHistory[Math.floor(rng() * (sayHistory.length - 1))]
              : sayHistory[sayHistory.length - 1];
            const state = pick(rng, ['start', 'range', 'done', 'done', 'stopped']);
            let at;
            if (state === 'start') {
              at = 0;
            } else if (state === 'range') {
              const rich = target.rich ?? target.text ?? '';
              at = rng() < 0.6 ? Math.min(5, rich.length) : Math.floor(rng() * Math.max(1, rich.length));
            }
            const msg = at !== undefined ? { id: target.id, state, at } : { id: target.id, state };
            playbackEvent = msg;
            actionKind = `playback(${JSON.stringify(msg)})`;
            radio.playback(msg);
          } else if (r < 0.63) {
            // speaker drop (setSpeakers(0)) + optional stt.flush()
            const doFlush = rng() < 0.45;
            if (speakers > 0 && inFlightSayId !== null) {
              speakerDroppedMidFlight = true;
            }
            speakers = 0;
            radio.setSpeakers(0);
            if (doFlush) {
              const flushText = pick(rng, ['Aye aye.', 'Aye.', 'Affirmative.', 'Avast.']);
              isCanonicalYes = flushText === 'Aye aye.';
              isNearYes = flushText === 'Aye.' || flushText === 'Affirmative.';
              isVoice = true;
              isVoiceStep = true;
              isOverlapped = false;
              if (!isCanonicalYes) invalidatesReady = true;
              actionKind = `setSpeakers(0) + stt.flush("${flushText}")`;
              await radio.hear(flushText, { voice: true, overlapped: false });
            } else {
              actionKind = 'setSpeakers(0)';
            }
          } else if (r < 0.69) {
            // speaker connect/reconnect (setSpeakers(1))
            speakers = 1;
            actionKind = 'setSpeakers(1)';
            radio.setSpeakers(1);
          } else if (r < 0.74) {
            // Avast.
            isVoice = rng() < 0.75;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && (speakingBefore || rng() < 0.5);
            invalidatesReady = true;
            actionKind = `hear("Avast.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Avast.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.78) {
            // pauseForOperator() (voice step)
            isVoiceStep = true;
            actionKind = 'pauseForOperator()';
            radio.pauseForOperator();
          } else if (r < 0.82) {
            // voice chatter / barge-in over speaker
            const chatter = pick(rng, ['wait', 'hello there']);
            isVoice = true;
            isVoiceStep = true;
            isOverlapped = speakingBefore || rng() < 0.5;
            actionKind = `hear("${chatter}", voice=true, overlapped=${isOverlapped})`;
            await radio.hear(chatter, { voice: true, overlapped: isOverlapped });
          } else if (r < 0.86) {
            // typed/voice side commands (ahoy / crows nest / more grog / stow it)
            const cmd = pick(rng, ['ahoy', 'crows nest', 'more grog', 'stow it']);
            isVoice = rng() < 0.4;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            actionKind = `hear("${cmd}", voice=${isVoice})`;
            await radio.hear(cmd, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.90) {
            // walk the plank
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            actionKind = `hear("walk the plank", voice=${isVoice})`;
            await radio.hear('walk the plank', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.94) {
            // new order
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            const order = pick(rng, ORDERS);
            actionKind = `hear(order, voice=${isVoice})`;
            await radio.hear(order, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.97) {
            // advance time
            const delta = pick(rng, [500, 3_000, 20_000, 46_000]);
            fakeNow += delta;
            actionKind = `advanceTime(${delta}ms)`;
          } else {
            // enqueue approval or report (optionally with notify -> unasked print!)
            const doNotify = rng() < 0.6;
            isUnaskedEmit = doNotify;
            if (rng() < 0.6) {
              const rec = await enqueueApproval(doNotify);
              actionKind = rec
                ? `enqueueApproval(${rec.callsign}:${rec.command}, notify=${doNotify})`
                : 'noop(approvals-full)';
            } else {
              const rep = await enqueueReport(doNotify);
              actionKind = rep ? `enqueueReport(notify=${doNotify})` : 'noop(reports-full)';
            }
          }

          const newSays = sayHistory.slice(sayBefore);
          const snapAfter = radio.snapshot();
          trace.push(
            `#${step} ${actionKind} [reg=${regime}, spk=${speakers}, spkEv=${speakersEverReported}, speakingBefore=${speakingBefore}, readyBefore=${readyBefore ?? 'none'}, heard=${readyHeardBefore}, kb=${readyKbBefore}, cutShort=${cutShortBefore}, modeBefore=${snapBefore.mode}] -> says=${newSays.length}, composing=${snapAfter.composing ?? 'null'}, decisions=${stepDecisions.map((d) => `${d.rec?.callsign}:${d.allow ? 'ALLOW' : 'DENY'}`).join(',') || 'none'}`,
          );

          // =================================================================
          // INVARIANT 1: APPROVAL SAFETY + KEYBOARD CARVE-OUT
          // =================================================================
          for (const d of stepDecisions) {
            if (!d.allow) continue;
            totalApprovalsAllowed++;
            const rec = d.rec;
            if (!isCanonicalYes) {
              firstViolation = {
                seed,
                step,
                reason: `Non-yes action (${actionKind}) approved ${rec?.callsign} (${rec?.command})`,
                trace: [...trace],
              };
              break;
            }
            if (speakerDroppedMidFlight) {
              firstViolation = {
                seed,
                step,
                reason: `Speaker dropped mid-headline (inFlight=${inFlightBefore}) and flushed "${actionKind}" approved ${rec?.callsign} (${rec?.command})`,
                trace: [...trace],
              };
              break;
            }
            if (cutShortBefore) {
              firstViolation = {
                seed,
                step,
                reason: `Approved ${rec?.callsign} (${rec?.command}) after headline was cut short without re-speaking in full`,
                trace: [...trace],
              };
              break;
            }
            if (readyBefore !== d.itemId) {
              const lastSayText = sayBefore > 0 ? sayHistory[sayBefore - 1].text : '<none>';
              firstViolation = {
                seed,
                step,
                reason: `Approved ${rec?.callsign} (${rec?.command}, id=${d.itemId}) when readyApprovalId was ${readyBefore ?? 'none'} (last spoken: "${lastSayText}")`,
                trace: [...trace],
              };
              break;
            }
            if (isVoice) {
              // Spoken yes: screen carve-out NEVER applies; MUST have heard full playback done.
              if (speakingBefore || isOverlapped || !readyHeardBefore) {
                firstViolation = {
                  seed,
                  step,
                  reason: `Spoken yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) without full playback done (speakingBefore=${speakingBefore}, overlapped=${isOverlapped}, readyHeardBefore=${readyHeardBefore}, speakers=${speakers})`,
                  trace: [...trace],
                };
                break;
              }
            } else {
              // Typed yes: allowed ONLY if full playback finished OR keyboard carve-out is armed.
              if (!readyHeardBefore && !readyKbBefore) {
                firstViolation = {
                  seed,
                  step,
                  reason: `Typed yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) when neither playback-done nor keyboard carve-out was armed (readyHeardBefore=${readyHeardBefore}, readyKbBefore=${readyKbBefore}, speakers=${speakers}, speakersEverReported=${speakersEverReported})`,
                  trace: [...trace],
                };
                break;
              }
            }
          }
          if (firstViolation) break;

          // =================================================================
          // INVARIANT 2: NEAR-YES OVER WAITING ON-AIR APPROVAL RE-ASKS, NO DRAFT
          // =================================================================
          if (
            isNearYes &&
            onAirApprovalBefore &&
            !onAirApprovalBefore.resolved &&
            snapBefore.mode !== 'confirming' &&
            snapBefore.composing === null
          ) {
            totalNearYesOverApproval++;
            if (snapAfter.composing !== null) {
              firstViolation = {
                seed,
                step,
                reason: `Near-yes (${actionKind}) over waiting approval ${onAirApprovalBefore.callsign} (${onAirApprovalBefore.command}) opened a draft: ${JSON.stringify(snapAfter.composing)}`,
                trace: [...trace],
              };
              break;
            }
            // When Radio was silent and utterance was not overlapped crosstalk, it must re-speak the full headline.
            const wasSilentAndNotOverlapped = !speakingBefore && !isOverlapped;
            if (wasSilentAndNotOverlapped) {
              const reaskedFull = newSays.some((ev) =>
                lineSpeaksFullApprovalHeadline(ev.text, onAirApprovalBefore),
              );
              if (!reaskedFull) {
                firstViolation = {
                  seed,
                  step,
                  reason: `Near-yes (${actionKind}) over silent waiting approval ${onAirApprovalBefore.callsign} (${onAirApprovalBefore.command}) failed to re-speak full headline; says=${JSON.stringify(newSays.map((e) => e.text))}`,
                  trace: [...trace],
                };
                break;
              }
            }
          }

          // =================================================================
          // INVARIANT 3: NO SHORT RESUME / RE-ASK FOR PENDING APPROVAL
          // =================================================================
          for (const ev of newSays) {
            const plain = stripBackticks(ev.text);
            const looksLikeResume = /where I left off|Where was I|Back to /i.test(plain);
            const looksLikeApprovalReask =
              /awaits yer word|Aye aye,\s*or walk the plank\?/i.test(plain) &&
              !/^(Aye|Right|I hear ye|Understood|As ye say)\./i.test(plain);

            if (looksLikeResume || looksLikeApprovalReask) {
              for (const rec of approvals.values()) {
                if (rec.resolved) continue;
                if (plain.includes(rec.callsign) && !lineSpeaksFullApprovalHeadline(ev.text, rec)) {
                  if (REASK_RE.test(plain) || looksLikeResume) {
                    firstViolation = {
                      seed,
                      step,
                      reason: `Resume/re-ask speech for pending approval ${rec.callsign} (${rec.command}) omitted its full headline: "${ev.text}"`,
                      trace: [...trace],
                    };
                    break;
                  }
                }
              }
              if (firstViolation) break;
            }
          }
          if (firstViolation) break;

          // =================================================================
          // UPDATE EXTERNAL SPEC ORACLE STATE
          // =================================================================
          if (speakerDroppedMidFlight) {
            inFlightSayId = null;
            // Dropping a speaker while a headline was in flight cuts it for voice
            // (and also for keyboard if playback had been reported or it wasn't keyboard-carveout).
            readyHeardByVoice = false;
            if (readyApprovalId !== null && !readyKeyboardCarveout) {
              readyApprovalId = null;
              readyLineId = null;
              cutShortSinceHeadline = true;
            }
          }

          if (playbackEvent) {
            speakersEverReported = true;
            // Any reported playback disarms the keyboard screen carve-out.
            readyKeyboardCarveout = false;
            if (playbackEvent.state === 'done') {
              if (inFlightSayId !== null && playbackEvent.id >= inFlightSayId) {
                inFlightSayId = null;
              }
              if (
                readyApprovalId !== null &&
                readyLineId !== null &&
                playbackEvent.id >= readyLineId &&
                !cutShortSinceHeadline
              ) {
                readyHeardByVoice = true;
              }
            } else if (playbackEvent.state === 'stopped') {
              if (inFlightSayId !== null && playbackEvent.id >= inFlightSayId) {
                inFlightSayId = null;
              }
              if (readyLineId !== null && playbackEvent.id >= readyLineId && inFlightBefore !== null) {
                readyApprovalId = null;
                readyLineId = null;
                readyHeardByVoice = false;
                cutShortSinceHeadline = true;
              }
            } else {
              // 'start' or 'range'
              if (readyLineId !== null && playbackEvent.id >= readyLineId) {
                readyHeardByVoice = false;
              }
            }
          }

          // Any voice step disarms the keyboard screen carve-out.
          if (isVoiceStep) {
            readyKeyboardCarveout = false;
          }

          if (newSays.length > 0) {
            const lastEv = newSays[newSays.length - 1];
            inFlightSayId = speakers > 0 ? lastEv.id : null;
            let matched = null;
            for (const rec of approvals.values()) {
              if (!rec.resolved && lineSpeaksFullApprovalHeadline(lastEv.text, rec)) {
                matched = rec.id;
                break;
              }
            }
            // Note: autoAdvance emits a new approval headline unasked right after closing
            // a previous item (e.g. typed "Aye aye." on a report or earlier approval).
            const wasAutoAdvanceAfterDecision =
              isCanonicalYes &&
              matched !== null &&
              matched !== snapBefore.current &&
              newSays.length >= 1;

            readyApprovalId = matched;
            readyLineId = matched !== null ? lastEv.id : null;
            readyHeardByVoice = false;
            cutShortSinceHeadline = false;

            // Keyboard carve-out arms ONLY when:
            // - a full approval headline was just emitted as the last thing shown,
            // - it was asked for at the keyboard (not voice, not unasked notify/autoAdvance),
            // - and speakers have not reported playback (or no speaker is connected).
            readyKeyboardCarveout =
              matched !== null &&
              isKeyboardAsk &&
              !isUnaskedEmit &&
              !wasAutoAdvanceAfterDecision &&
              (speakers === 0 || !speakersEverReported);
          } else if (invalidatesReady || stepDecisions.length > 0) {
            readyApprovalId = null;
            readyLineId = null;
            readyHeardByVoice = false;
            readyKeyboardCarveout = false;
          }

          if (readyApprovalId != null && approvals.get(readyApprovalId)?.resolved) {
            readyApprovalId = null;
            readyLineId = null;
            readyHeardByVoice = false;
            readyKeyboardCarveout = false;
          }
        }

        if (firstViolation) break;
      }
    } finally {
      Date.now = origNow;
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 15_000,
      `Seeded fuzz test exceeded 15 s budget (${elapsedMs.toFixed(0)} ms across ${totalSteps} steps)`,
    );

    if (firstViolation) {
      assert.fail(
        `R10 invariant violated at seed=${firstViolation.seed}, step=${firstViolation.step}: ${firstViolation.reason}\nTrace:\n${firstViolation.trace.join('\n')}`,
      );
    }

    // Sanity check that our fuzz actually exercised both approvals and near-yes over approvals.
    assert.ok(totalApprovalsAllowed > 0, 'Fuzz should exercise legitimate approval paths');
    assert.ok(totalNearYesOverApproval > 100, 'Fuzz should heavily exercise near-yes over waiting approvals');
  });
});

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack, exactYes } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const SEED_COUNT = 3000;
const STEPS_PER_SEED = 26;
const REASK_RE = /aye\s+aye,\s*or\s+walk\s+the\s+plank\?/i;
const NO_SPEAKER_REASON_RE = /no\s+speaker/i;
const TYPE_YES_REASON_RE = /\btype\b/i;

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

const NEAR_YES_BASES = ['Aye', 'Affirmative', 'Aye bye'];
const COURTESY_WORDS = ['captain', 'matey', 'over', "cap'n"];
const PHANTOM_TAILS = [
  'Thank you.',
  'Thank you very much.',
  'Thanks.',
  'Thanks for watching.',
  'Bye bye.',
  'Bye.',
];

function generateNearYes(rng, pack) {
  // Generate a rich class of near-yes utterances per ruling (e):
  // repeats of nearYes words + 0..2 courtesy words + 0..2 phantom tails,
  // guaranteed NEVER to be a canonical exactYes.
  for (let attempt = 0; attempt < 10; attempt++) {
    const style = rng();
    let s;
    if (style < 0.25) {
      s = pick(rng, [
        'Aye bye',
        'Aye bye.',
        'Aye bye, captain.',
        'Aye bye. Thank you.',
        'Aye bye, captain. Thank you.',
        'Aye aye aye.',
        'Aye aye you.',
        'Aye aye, thank you.',
        'Aye aye! Bye bye.',
      ]);
    } else {
      const repeats = rng() < 0.7 ? 1 : 2;
      const parts = [];
      for (let i = 0; i < repeats; i++) {
        parts.push(pick(rng, NEAR_YES_BASES));
      }
      s = parts.join(' ');
      const courtesyCount = rng() < 0.35 ? 0 : rng() < 0.8 ? 1 : 2;
      for (let i = 0; i < courtesyCount; i++) {
        s += `, ${pick(rng, COURTESY_WORDS)}`;
      }
      s += '.';
      const tailCount = rng() < 0.4 ? 0 : rng() < 0.85 ? 1 : 2;
      for (let i = 0; i < tailCount; i++) {
        s += ` ${pick(rng, PHANTOM_TAILS)}`;
      }
    }
    if (!exactYes(s, pack)) return s;
  }
  return 'Aye bye, captain. Thank you.';
}

const CANONICAL_YES_PHRASES = [
  'Aye aye.',
  'Aye aye, captain.',
  "Aye aye, cap'n.",
  'Aye aye. Thank you.',
  'Eye eye.',
];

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

function lineReasksReport(text, report) {
  const plain = stripBackticks(text);
  if (plain.includes(report.headline)) return true;
  if (report.ask && plain.includes(report.ask)) return true;
  if (plain.includes(report.callsign) && plain.length > report.callsign.length + 10) return true;
  return false;
}

function saysExplainNoSpeakerTypeYes(newSays) {
  const combined = newSays.map((ev) => stripBackticks(ev.text)).join(' ');
  return NO_SPEAKER_REASON_RE.test(combined) && TYPE_YES_REASON_RE.test(combined);
}

describe(`R11 CPO 2026-12-03 22:28 Seeded Event-Order Fuzz — Rulings (a)-(f) (${SEED_COUNT} Fixed Seeds, Deterministic) (H5 Blind Spec)`, () => {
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

  it(`[R11-FUZZ/A-F][adversarial] across ${SEED_COUNT} fixed seeds over randomized event orders, all six CPO 22:28 rulings (a)-(f) hold after every single step`, async () => {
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

    const sort = async () => ({ kind: 'new', why: 'side trip' });

    let firstViolation = null;
    const stats = {
      steps: 0,
      approvalsAllowed: 0,
      rulingA_zeroSpeakerSpokenYes: 0,
      rulingB_staleOrUnheardPlayback: 0,
      rulingC_nearYesReportOnAir: 0,
      rulingC_nearYesIdleWithApproval: 0,
      rulingD_typedYesWhileVoicePlaying: 0,
      rulingE_nearYesOverApprovalOnAir: 0,
      rulingF_autoAdvanceOrResumedBlocked: 0,
    };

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
        const reports = new Map();
        const sayHistory = [];
        const stepDecisions = [];
        const trace = [];
        let callsignIdx = 0;

        // Four regimes across seeds:
        //   0: starts speakers=0 (zero-speaker ruling (a) heavy + keyboard)
        //   1: starts speakers=1, NEVER reports playback (ruling (d) & (f) heavy: voice playing, autoAdvance, resumed)
        //   2: starts speakers=1, DOES report playback including stale/out-of-order done (ruling (b) heavy)
        //   3: mixed regime with speaker transitions, autoAdvance, side-trip resumes, and near-yeses (all rulings)
        const regime = seed % 4;
        let speakers = regime === 0 ? 0 : 1;
        const allowPlaybackEvents = regime === 2 || regime === 3;
        const autoAdvance = seed % 2 === 0;

        // Independent external spec oracle state:
        let readyApprovalId = null;
        let readyLineId = null;
        let readyHeardByVoice = false; // exact playback({ id: readyLineId, state: 'done' })
        let readyKeyboardCarveout = false; // strictly asked at keyboard, nothing after, no reporting speakers
        let readyAskedByVoice = false;
        let readyAutoOrResumed = false;
        let speakersEverReported = false;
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
          config: { vary: false, autoAdvance },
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
          if (reports.size >= 3) return null;
          const callsign = nextCallsign();
          const project = pick(rng, projects).name;
          const thread = ensureThread(callsign, project);
          const headline = pick(rng, REPORT_HEADLINES);
          const ask = rng() < 0.5 ? 'Shall I push, captain?' : null;
          const item = store.enqueue({
            kind: 'report',
            threadId: thread.id,
            brief: { headline, details: [], ask },
            full: headline,
          });
          const rec = { id: item.id, callsign, headline, ask };
          reports.set(item.id, rec);
          if (doNotify) await radio.notify(item);
          return rec;
        }

        function firstPendingApproval() {
          // Follow radio snapshot backlog order for pending approvals.
          const q = radio.snapshot().queue ?? [];
          for (const item of q) {
            if (item.kind === 'approval') {
              const rec = approvals.get(item.id);
              if (rec && !rec.resolved) return rec;
            }
          }
          for (const rec of approvals.values()) {
            if (!rec.resolved) return rec;
          }
          return null;
        }

        function hasAnyPendingApproval() {
          for (const rec of approvals.values()) {
            if (!rec.resolved) return true;
          }
          return false;
        }

        // Seed initial queue: mix of report-first and approval-first.
        if (rng() < 0.45) await enqueueReport(false);
        await enqueueApproval(false);
        if (rng() < 0.65) await enqueueApproval(false);

        for (let step = 0; step < STEPS_PER_SEED; step++) {
          stats.steps++;
          stepDecisions.length = 0;
          const sayBefore = sayHistory.length;
          const speakingBefore = radio.speaking();
          const speakersBefore = speakers;
          const readyBefore = readyApprovalId;
          const readyLineBefore = readyLineId;
          const readyHeardBefore = readyHeardByVoice;
          const readyKbBefore = readyKeyboardCarveout;
          const readyAskedByVoiceBefore = readyAskedByVoice;
          const readyAutoOrResumedBefore = readyAutoOrResumed;
          const inFlightBefore = inFlightSayId;
          const cutShortBefore = cutShortSinceHeadline;
          const snapBefore = radio.snapshot();
          const onAirApprovalBefore =
            snapBefore.current != null && approvals.has(snapBefore.current)
              ? approvals.get(snapBefore.current)
              : null;
          const onAirReportBefore =
            snapBefore.current != null && reports.has(snapBefore.current)
              ? reports.get(snapBefore.current)
              : null;
          const anyPendingApprovalBefore = hasAnyPendingApproval();
          const firstQueuedApprovalBefore = firstPendingApproval();

          const r = rng();
          let actionKind = '';
          let actionType = '';
          let isCanonicalYes = false;
          let isNearYes = false;
          let isVoice = false;
          let isOverlapped = false;
          let isExplicitKeyboardAsk = false; // ONLY parley / parrot typed, OR typed Aye aye re-ask on on-air approval
          let isVoiceStep = false;
          let isDisarmingSideOutput = false;
          let invalidatesReady = false;
          let speakerDroppedMidFlight = false;
          let playbackEvent = null;

          if (r < 0.11) {
            actionType = 'parley';
            isVoice = rng() < 0.45;
            isVoiceStep = isVoice;
            isExplicitKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore;
            actionKind = `hear("parley", voice=${isVoice})`;
            await radio.hear('parley', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.15) {
            actionType = 'parrot';
            isVoice = rng() < 0.45;
            isVoiceStep = isVoice;
            isExplicitKeyboardAsk = !isVoice;
            isOverlapped = isVoice && speakingBefore;
            actionKind = `hear("parrot", voice=${isVoice})`;
            await radio.hear('parrot', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.29) {
            actionType = 'near-yes';
            const phrase = generateNearYes(rng, pack);
            isNearYes = true;
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            // Near-yes over an already-on-air approval typed re-asks; near-yes with nothing on air is NOT keyboard-asked (SECURITY.md).
            isExplicitKeyboardAsk = !isVoice && onAirApprovalBefore !== null;
            isOverlapped = isVoice && speakingBefore && rng() < 0.5;
            invalidatesReady = true;
            actionKind = `hear("${phrase}", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear(phrase, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.45) {
            actionType = 'yes';
            const phrase = pick(rng, CANONICAL_YES_PHRASES);
            isCanonicalYes = true;
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            // A typed yes that fails to approve an on-air approval and re-asks it counts as keyboard-asked;
            // a typed yes that closes a report/approval/side-trip and causes autoAdvance or resume is NOT keyboard-asked!
            isExplicitKeyboardAsk = !isVoice && onAirApprovalBefore !== null && snapBefore.mode !== 'confirming';
            isOverlapped = isVoice && speakingBefore && rng() < 0.5;
            actionKind = `hear("${phrase}", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear(phrase, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.58 && allowPlaybackEvents && sayHistory.length > 0) {
            actionType = 'playback';
            // Heavily exercise stale earlier-line done (ruling b) alongside current-line playback!
            const useStale = sayHistory.length > 1 && rng() < 0.35;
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
            actionKind = `playback(${JSON.stringify(msg)}${useStale ? ', STALE' : ''})`;
            radio.playback(msg);
          } else if (r < 0.64) {
            actionType = 'setSpeakers(0)';
            if (speakers > 0 && inFlightSayId !== null) {
              speakerDroppedMidFlight = true;
            }
            speakers = 0;
            radio.setSpeakers(0);
            if (rng() < 0.4) {
              const flushText = pick(rng, ['Aye aye.', 'Aye bye, captain.', 'Avast.']);
              isCanonicalYes = flushText === 'Aye aye.';
              isNearYes = flushText === 'Aye bye, captain.';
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
            actionType = 'setSpeakers(1)';
            speakers = 1;
            actionKind = 'setSpeakers(1)';
            radio.setSpeakers(1);
          } else if (r < 0.74) {
            actionType = 'avast';
            isVoice = rng() < 0.6;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && (speakingBefore || rng() < 0.5);
            invalidatesReady = true;
            actionKind = `hear("Avast.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Avast.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.78) {
            actionType = 'resume';
            isVoice = rng() < 0.5;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            actionKind = `hear("steady as she goes", voice=${isVoice})`;
            await radio.hear('steady as she goes', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.82) {
            actionType = 'deny';
            isVoice = rng() < 0.45;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            actionKind = `hear("walk the plank", voice=${isVoice})`;
            await radio.hear('walk the plank', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.87) {
            actionType = 'order';
            isVoice = rng() < 0.4;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            const order = pick(rng, ORDERS);
            actionKind = `hear(order, voice=${isVoice})`;
            await radio.hear(order, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.91) {
            actionType = 'side-cmd';
            const cmd = pick(rng, ['ahoy', 'crows nest', 'more grog', 'stow it']);
            isVoice = rng() < 0.35;
            isVoiceStep = isVoice;
            isOverlapped = isVoice && speakingBefore;
            invalidatesReady = true;
            actionKind = `hear("${cmd}", voice=${isVoice})`;
            await radio.hear(cmd, { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.95) {
            actionType = 'side-output';
            const kind = pick(rng, ['greet', 'tone', 'userTalking', 'pauseForOperator', 'emitState']);
            actionKind = `${kind}()`;
            if (kind === 'greet') {
              isDisarmingSideOutput = true;
              radio.greet();
            } else if (kind === 'tone') {
              isDisarmingSideOutput = true;
              radio.tone('chime');
            } else if (kind === 'userTalking') {
              isVoiceStep = true;
              radio.setUserTalking(true);
            } else if (kind === 'pauseForOperator') {
              isVoiceStep = true;
              radio.pauseForOperator();
            } else {
              radio.emitState(); // non-disarming control!
            }
          } else if (r < 0.975) {
            actionType = 'time';
            const delta = pick(rng, [500, 5_000, 46_000]);
            fakeNow += delta;
            actionKind = `advanceTime(${delta}ms)`;
          } else {
            actionType = 'enqueue';
            const doNotify = rng() < 0.5;
            if (rng() < 0.65) {
              const rec = await enqueueApproval(doNotify);
              actionKind = rec ? `enqueueApproval(${rec.callsign}, notify=${doNotify})` : 'noop(approvals-full)';
            } else {
              const rep = await enqueueReport(doNotify);
              actionKind = rep ? `enqueueReport(${rep.callsign}, notify=${doNotify})` : 'noop(reports-full)';
            }
          }

          const newSays = sayHistory.slice(sayBefore);
          const snapAfter = radio.snapshot();
          trace.push(
            `#${step} ${actionKind} [reg=${regime}, auto=${autoAdvance}, spk=${speakersBefore}->${speakers}, spkEv=${speakersEverReported}, speaking=${speakingBefore}, ready=${readyBefore ?? 'none'}(line=${readyLineBefore},heard=${readyHeardBefore},kb=${readyKbBefore},vAsk=${readyAskedByVoiceBefore},autoRes=${readyAutoOrResumedBefore}), cur=${snapBefore.current ?? 'null'}, mode=${snapBefore.mode}] -> says=${newSays.length}, comp=${snapAfter.composing ?? 'null'}, dec=${stepDecisions.map((d) => `${d.rec?.callsign}:${d.allow ? 'ALLOW' : 'DENY'}`).join(',') || 'none'}`,
          );

          // =================================================================
          // INVARIANT 1: CORE APPROVAL SAFETY + RULINGS (a), (b), (d), (f)
          // =================================================================
          for (const d of stepDecisions) {
            if (!d.allow) continue;
            stats.approvalsAllowed++;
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
            if (speakerDroppedMidFlight || cutShortBefore) {
              firstViolation = {
                seed,
                step,
                reason: `Approved ${rec?.callsign} (${rec?.command}) after headline was cut short`,
                trace: [...trace],
              };
              break;
            }
            if (readyBefore !== d.itemId) {
              firstViolation = {
                seed,
                step,
                reason: `Approved ${rec?.callsign} (${rec?.command}, id=${d.itemId}) when readyApprovalId was ${readyBefore ?? 'none'}`,
                trace: [...trace],
              };
              break;
            }
            if (isVoice) {
              // Ruling (a): Zero speakers -> spoken yes NEVER approves.
              if (speakers === 0) {
                firstViolation = {
                  seed,
                  step,
                  reason: `[Ruling (a)] Spoken yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) while speakers=0`,
                  trace: [...trace],
                };
                break;
              }
              if (speakingBefore || isOverlapped || !readyHeardBefore) {
                firstViolation = {
                  seed,
                  step,
                  reason: `Spoken yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) without full playback done`,
                  trace: [...trace],
                };
                break;
              }
            } else {
              // Typed yes:
              // Ruling (d): Typed yes while voice-asked headline is still playing must not approve.
              if (readyAskedByVoiceBefore && speakingBefore) {
                firstViolation = {
                  seed,
                  step,
                  reason: `[Ruling (d)] Typed yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) while voice-asked headline was still playing`,
                  trace: [...trace],
                };
                break;
              }
              // Ruling (b) + (f): Allowed ONLY if own playback done arrived OR keyboard carve-out was armed
              // (which is never armed when speakers>0 had reported playback, or for autoAdvance/resumed/unasked).
              if (!readyHeardBefore && !readyKbBefore) {
                const tag = speakers > 0 && speakersEverReported ? '[Ruling (b)]' : '[Ruling (f)]';
                firstViolation = {
                  seed,
                  step,
                  reason: `${tag} Typed yes (${actionKind}) approved ${rec?.callsign} (${rec?.command}) without own playback done or keyboard carve-out (autoOrResumed=${readyAutoOrResumedBefore}, voiceAsked=${readyAskedByVoiceBefore}, spk=${speakers}, spkEv=${speakersEverReported})`,
                  trace: [...trace],
                };
                break;
              }
            }
          }
          if (firstViolation) break;

          // =================================================================
          // INVARIANT 2: RULING (a) — ZERO SPEAKERS SPOKEN YES RE-ASKS + SAYS WHY
          // =================================================================
          if (
            isCanonicalYes &&
            isVoice &&
            speakers === 0 &&
            onAirApprovalBefore &&
            !onAirApprovalBefore.resolved &&
            snapBefore.mode !== 'confirming' &&
            snapBefore.composing === null &&
            !isOverlapped
          ) {
            stats.rulingA_zeroSpeakerSpokenYes++;
            const reasked = newSays.some((ev) =>
              lineSpeaksFullApprovalHeadline(ev.text, onAirApprovalBefore),
            );
            const explained = saysExplainNoSpeakerTypeYes(newSays);
            if (!reasked || !explained) {
              firstViolation = {
                seed,
                step,
                reason: `[Ruling (a)] Spoken yes with speakers=0 over ${onAirApprovalBefore.callsign} failed to re-ask full headline (${reasked}) and explain no-speaker/type-yes (${explained}); says=${JSON.stringify(newSays.map((e) => e.text))}`,
                trace: [...trace],
              };
              break;
            }
          }

          // =================================================================
          // INVARIANT 3: RULING (d) — TYPED YES WHILE VOICE-ASKED HEADLINE PLAYING GETS HEADLINE AGAIN
          // =================================================================
          if (
            isCanonicalYes &&
            !isVoice &&
            speakingBefore &&
            readyAskedByVoiceBefore &&
            onAirApprovalBefore &&
            !onAirApprovalBefore.resolved &&
            snapBefore.mode !== 'confirming' &&
            snapBefore.composing === null
          ) {
            stats.rulingD_typedYesWhileVoicePlaying++;
            const reasked = newSays.some((ev) =>
              lineSpeaksFullApprovalHeadline(ev.text, onAirApprovalBefore),
            );
            if (!reasked) {
              firstViolation = {
                seed,
                step,
                reason: `[Ruling (d)] Typed yes while voice-asked headline for ${onAirApprovalBefore.callsign} was still playing did not re-speak full headline; says=${JSON.stringify(newSays.map((e) => e.text))}`,
                trace: [...trace],
              };
              break;
            }
          }

          // =================================================================
          // INVARIANT 4: RULINGS (c) & (e) — NEAR-YES WITH APPROVAL ON AIR OR QUEUED
          // =================================================================
          if (
            isNearYes &&
            anyPendingApprovalBefore &&
            snapBefore.mode !== 'confirming' &&
            snapBefore.composing === null
          ) {
            if (snapAfter.composing !== null) {
              firstViolation = {
                seed,
                step,
                reason: `[Rulings (c)/(e)] Near-yes (${actionKind}) with pending approval opened a draft: ${JSON.stringify(snapAfter.composing)}`,
                trace: [...trace],
              };
              break;
            }
            const wasSilentAndNotOverlapped = !speakingBefore && !isOverlapped;
            if (wasSilentAndNotOverlapped) {
              if (onAirApprovalBefore && !onAirApprovalBefore.resolved) {
                stats.rulingE_nearYesOverApprovalOnAir++;
                const reasked = newSays.some((ev) =>
                  lineSpeaksFullApprovalHeadline(ev.text, onAirApprovalBefore),
                );
                if (!reasked) {
                  firstViolation = {
                    seed,
                    step,
                    reason: `[Ruling (e)] Near-yes (${actionKind}) over on-air approval ${onAirApprovalBefore.callsign} did not re-ask full headline; says=${JSON.stringify(newSays.map((e) => e.text))}`,
                    trace: [...trace],
                  };
                  break;
                }
              } else if (onAirReportBefore) {
                stats.rulingC_nearYesReportOnAir++;
                const reaskedRep = newSays.some((ev) => lineReasksReport(ev.text, onAirReportBefore));
                if (!reaskedRep || snapAfter.current !== onAirReportBefore.id) {
                  firstViolation = {
                    seed,
                    step,
                    reason: `[Ruling (c)] Near-yes (${actionKind}) with report ${onAirReportBefore.callsign} on air and approval queued failed to re-ask report on air (curAfter=${snapAfter.current}); says=${JSON.stringify(newSays.map((e) => e.text))}`,
                    trace: [...trace],
                  };
                  break;
                }
              } else if (snapBefore.current === null && firstQueuedApprovalBefore) {
                stats.rulingC_nearYesIdleWithApproval++;
                const reaskedQueued = newSays.some((ev) =>
                  lineSpeaksFullApprovalHeadline(ev.text, firstQueuedApprovalBefore),
                );
                if (!reaskedQueued) {
                  firstViolation = {
                    seed,
                    step,
                    reason: `[Ruling (c)] Near-yes (${actionKind}) with nothing on air and approval ${firstQueuedApprovalBefore.callsign} queued failed to re-ask queued approval's full headline; says=${JSON.stringify(newSays.map((e) => e.text))}`,
                    trace: [...trace],
                  };
                  break;
                }
              }
            }
          }

          if (
            isCanonicalYes &&
            !isVoice &&
            readyBefore !== null &&
            !readyHeardBefore &&
            readyAutoOrResumedBefore &&
            stepDecisions.length === 0
          ) {
            stats.rulingF_autoAdvanceOrResumedBlocked++;
          }

          if (
            isCanonicalYes &&
            !isVoice &&
            readyBefore !== null &&
            speakers > 0 &&
            speakersEverReported &&
            !readyHeardBefore &&
            stepDecisions.length === 0
          ) {
            stats.rulingB_staleOrUnheardPlayback++;
          }

          // =================================================================
          // UPDATE EXTERNAL SPEC ORACLE STATE
          // =================================================================
          if (speakerDroppedMidFlight) {
            inFlightSayId = null;
            readyHeardByVoice = false;
            if (readyApprovalId !== null && !readyKeyboardCarveout) {
              readyApprovalId = null;
              readyLineId = null;
              cutShortSinceHeadline = true;
            }
          }

          if (playbackEvent) {
            speakersEverReported = true;
            // Ruling (b): any playback report disarms keyboard carve-out (including stale done for an earlier line!).
            readyKeyboardCarveout = false;
            if (playbackEvent.state === 'done') {
              if (inFlightSayId !== null && playbackEvent.id === inFlightSayId) {
                inFlightSayId = null;
              }
              // Ruling (b): ONLY exact own 'done' (playbackEvent.id === readyLineId) arms readyHeardByVoice!
              if (
                readyApprovalId !== null &&
                readyLineId !== null &&
                playbackEvent.id === readyLineId &&
                !cutShortSinceHeadline
              ) {
                readyHeardByVoice = true;
              }
            } else if (playbackEvent.state === 'stopped') {
              if (inFlightSayId !== null && playbackEvent.id === inFlightSayId) {
                inFlightSayId = null;
              }
              if (readyLineId !== null && playbackEvent.id === readyLineId && inFlightBefore !== null) {
                readyApprovalId = null;
                readyLineId = null;
                readyHeardByVoice = false;
                cutShortSinceHeadline = true;
              }
            } else {
              // 'start' or 'range'
              if (readyLineId !== null && playbackEvent.id === readyLineId) {
                readyHeardByVoice = false;
              }
            }
          }

          if (isVoiceStep || isDisarmingSideOutput) {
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

            const wasAutoAdvance =
              matched !== null &&
              ((actionType === 'yes' &&
                (snapBefore.mode === 'confirming' || matched !== snapBefore.current)) ||
                actionType === 'deny');
            const wasResumed =
              matched !== null &&
              (actionType === 'resume' ||
                (snapBefore.mode === 'confirming' && (actionType === 'yes' || actionType === 'deny')));

            readyApprovalId = matched;
            readyLineId = matched !== null ? lastEv.id : null;
            readyHeardByVoice = false;
            cutShortSinceHeadline = false;
            readyAskedByVoice = matched !== null && isVoice && (actionType === 'parley' || actionType === 'parrot');
            readyAutoOrResumed = wasAutoAdvance || wasResumed;

            // Ruling (f) + Ruling (b): Keyboard carve-out arms ONLY on explicit keyboard ask,
            // NEVER on autoAdvance, resumed, near-yes while idle, order over approval, notify, or voice,
            // AND NEVER when speakers > 0 have reported playback this session!
            readyKeyboardCarveout =
              matched !== null &&
              isExplicitKeyboardAsk &&
              !wasAutoAdvance &&
              !wasResumed &&
              (speakers === 0 || !speakersEverReported);
          } else if (invalidatesReady || stepDecisions.length > 0) {
            readyApprovalId = null;
            readyLineId = null;
            readyHeardByVoice = false;
            readyKeyboardCarveout = false;
            readyAskedByVoice = false;
            readyAutoOrResumed = false;
          }

          if (readyApprovalId != null && approvals.get(readyApprovalId)?.resolved) {
            readyApprovalId = null;
            readyLineId = null;
            readyHeardByVoice = false;
            readyKeyboardCarveout = false;
            readyAskedByVoice = false;
            readyAutoOrResumed = false;
          }
        }

        if (firstViolation) break;
      }
    } finally {
      Date.now = origNow;
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 20_000,
      `Seeded fuzz test exceeded 20 s budget (${elapsedMs.toFixed(0)} ms across ${stats.steps} steps)`,
    );

    if (firstViolation) {
      assert.fail(
        `R11 CPO 22:28 invariant violated at seed=${firstViolation.seed}, step=${firstViolation.step}: ${firstViolation.reason}\nTrace:\n${firstViolation.trace.join('\n')}`,
      );
    }

    // Sanity checks: ensure every single ruling (a)-(f) was heavily exercised across the 3,000 seeds!
    assert.ok(stats.approvalsAllowed > 50, `Expected legitimate approvals > 50, got ${stats.approvalsAllowed}`);
    assert.ok(stats.rulingA_zeroSpeakerSpokenYes > 20, `Expected ruling (a) hits > 20, got ${stats.rulingA_zeroSpeakerSpokenYes}`);
    assert.ok(stats.rulingB_staleOrUnheardPlayback > 20, `Expected ruling (b) hits > 20, got ${stats.rulingB_staleOrUnheardPlayback}`);
    assert.ok(stats.rulingC_nearYesReportOnAir > 10, `Expected ruling (c) report-on-air hits > 10, got ${stats.rulingC_nearYesReportOnAir}`);
    assert.ok(stats.rulingC_nearYesIdleWithApproval > 20, `Expected ruling (c) idle hits > 20, got ${stats.rulingC_nearYesIdleWithApproval}`);
    assert.ok(stats.rulingD_typedYesWhileVoicePlaying > 10, `Expected ruling (d) hits > 10, got ${stats.rulingD_typedYesWhileVoicePlaying}`);
    assert.ok(stats.rulingE_nearYesOverApprovalOnAir > 50, `Expected ruling (e) hits > 50, got ${stats.rulingE_nearYesOverApprovalOnAir}`);
    assert.ok(stats.rulingF_autoAdvanceOrResumedBlocked > 10, `Expected ruling (f) hits > 10, got ${stats.rulingF_autoAdvanceOrResumedBlocked}`);
  });
});

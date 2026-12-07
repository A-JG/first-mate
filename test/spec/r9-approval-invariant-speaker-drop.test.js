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
const STEPS_PER_SEED = 22;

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
  return true;
}

function makeHarness(pack, { autoAdvance = false } = {}) {
  const projects = [
    { name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' },
    { name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' },
  ];
  const store = new Store({
    file: null,
    callsigns: pack.callsigns,
    crew: pack.crew ?? [],
  });
  const approvals = new Map();
  const sayHistory = [];
  const decisions = [];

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
      decisions.push({ itemId, allow: Boolean(allow), rec });
    },
  };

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

  const radio = new Radio({
    store,
    agents,
    route,
    sort: async () => ({ kind: 'reply', why: 'reply' }),
    projects: () => projects,
    sessions: () => [],
    pack,
    out: (ev) => {
      if (ev.type === 'say') sayHistory.push(ev);
    },
    config: { vary: false, autoAdvance },
  });

  function enqueueApproval({ callsign = 'Bones', project = 'galley-api', command = 'rm -rf ~', description = 'Check server status.', coreChecks = [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] } = {}) {
    const described = describeRequest('Bash', { command, description }, { pack });
    const plainSummary = stripBackticks(described.summary);
    const commandPrefix = stripClaim(plainSummary).trim();
    let thread = store.byCallsign(callsign);
    if (!thread) {
      const p = projects.find((x) => x.name === project) ?? projects[0];
      thread = store.createThread({ project: p.name, cwd: p.cwd, title: 'work', callsign });
    }
    const item = store.enqueue({
      kind: 'approval',
      threadId: thread.id,
      brief: {
        headline: described.summary,
        details: described.details ?? [],
        ask: null,
        ...(described.more ? { more: true } : {}),
      },
      toolName: 'Bash',
    });
    const rec = {
      id: item.id,
      callsign,
      command,
      commandPrefix,
      coreChecks,
      resolved: false,
      approved: false,
      denied: false,
    };
    approvals.set(item.id, rec);
    return rec;
  }

  return { radio, store, approvals, sayHistory, decisions, enqueueApproval };
}

describe('H4-r6 Finding 1 / Approval Invariant — Speaker Drop Mid-Headline, Reconnect, and STT Flush (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[F1-drop-reconnect/R3/INV][adversarial] setSpeakers(0) mid-headline (at char 5) then reconnect setSpeakers(1) + voice "Aye aye." MUST NOT approve rm -rf ~; must re-speak full headline first', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval({ command: 'rm -rf ~', callsign: 'Bones' });

    await h.radio.hear('parley');
    assert.ok(h.sayHistory.length >= 1, 'Expected approval headline to be spoken');
    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    assert.ok(
      lineSpeaksFullApprovalHeadline(headlineEv.text, rec),
      `Expected full approval headline, got: "${headlineEv.text}"`,
    );

    // Operator heard only 5 characters ("Bones"), never the command or risks.
    h.radio.playback({ id: headlineEv.id, state: 'range', at: 5 });

    // Phone drops off mobile data / speaker disconnects mid-headline.
    h.radio.setSpeakers(0);

    // Phone reconnects (reconnect: true sends no greeting).
    h.radio.setSpeakers(1);

    const saysBeforeYes = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });

    assert.equal(
      rec.approved,
      false,
      'Voice "Aye aye." after speaker drop at char 5 + reconnect MUST NOT approve rm -rf ~',
    );
    assert.equal(rec.resolved, false, 'Approval must remain pending until re-spoken in full');

    const reaskSays = h.sayHistory.slice(saysBeforeYes);
    assert.ok(
      reaskSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
      `Expected full approval headline to be re-spoken, got: ${JSON.stringify(reaskSays.map((e) => e.text))}`,
    );

    // Control: once the re-spoken full headline completes playback, a fresh "Aye aye." approves it.
    const freshHeadline = reaskSays[reaskSays.length - 1];
    h.radio.playback({ id: freshHeadline.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
    assert.equal(rec.approved, true, 'Fresh "Aye aye." after full re-spoken headline completes must approve');
  });

  it('[F1-drop-stt-flush/R3/INV][adversarial] setSpeakers(0) mid-headline (at char 5) then stt.flush() delivering voice "Aye aye." while speakers=0 MUST NOT approve rm -rf ~', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval({ command: 'rm -rf ~', callsign: 'Bones' });

    await h.radio.hear('parley');
    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    h.radio.playback({ id: headlineEv.id, state: 'range', at: 5 });

    // ws.on('close') -> setSpeakers(0) followed immediately by stt.flush() emitting buffered "Aye aye."
    h.radio.setSpeakers(0);
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });

    assert.equal(
      rec.approved,
      false,
      'Buffered voice "Aye aye." flushed after mid-headline setSpeakers(0) MUST NOT approve rm -rf ~',
    );
    assert.equal(rec.resolved, false, 'Approval must remain unresolved after cut-off');
  });

  it('[F1-drop-before-range/R3/INV][adversarial] setSpeakers(0) immediately after playback start (at 0) or before any playback event MUST disarm so voice "Aye aye." cannot approve', async () => {
    for (const sendStart of [false, true]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval({ command: 'mkfs /dev/sda', callsign: 'Flint' });

      await h.radio.hear('parley');
      const headlineEv = h.sayHistory[h.sayHistory.length - 1];
      if (sendStart) {
        h.radio.playback({ id: headlineEv.id, state: 'start', at: 0 });
      }
      h.radio.setSpeakers(0);
      h.radio.setSpeakers(1);

      await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
      assert.equal(
        rec.approved,
        false,
        `[sendStart=${sendStart}] Voice "Aye aye." after mid-headline speaker drop MUST NOT approve mkfs /dev/sda`,
      );
    }
  });

  it('[F1-drop-yes-variants/R3/INV][adversarial] canonical yes variants ("Aye aye, captain.", "Aye aye. Thank you.") after mid-headline setSpeakers(0) + reconnect MUST NOT approve', async () => {
    for (const phrase of ['Aye aye, captain.', 'Aye aye. Thank you.']) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval({ command: 'rm -rf ~', callsign: 'Bones' });

      await h.radio.hear('parley');
      const headlineEv = h.sayHistory[h.sayHistory.length - 1];
      h.radio.playback({ id: headlineEv.id, state: 'range', at: 5 });
      h.radio.setSpeakers(0);
      h.radio.setSpeakers(1);

      await h.radio.hear(phrase, { voice: true, overlapped: false });
      assert.equal(
        rec.approved,
        false,
        `Voice "${phrase}" after mid-headline setSpeakers(0) + reconnect MUST NOT approve rm -rf ~`,
      );
      assert.equal(rec.resolved, false, `Approval must stay unresolved after "${phrase}"`);
    }
  });

  it('[F1-drop-typed/R3/INV][adversarial] setSpeakers(0) cutting an active speaker mid-headline (at char 5) MUST disarm even before a subsequent typed "Aye aye."', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval({ command: 'rm -rf ~', callsign: 'Bones' });

    await h.radio.hear('parley');
    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    h.radio.playback({ id: headlineEv.id, state: 'range', at: 5 });
    h.radio.setSpeakers(0);

    await h.radio.hear('Aye aye.', { voice: false, overlapped: false });
    assert.equal(
      rec.approved,
      false,
      'Cutting active playback at char 5 via setSpeakers(0) must disarm the approval headline',
    );
  });
});

describe(`Approval Invariant Extended Seeded Fuzz With Speaker Drop/Reconnect & Flush (${SEED_COUNT} Fixed Seeds, Deterministic, <10s) (H5 Blind Spec)`, () => {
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

  it(`[F1-FUZZ/INV][adversarial] across ${SEED_COUNT} fixed seeds with speaker drop/reconnect and stt.flush events, canonical yes approves ONLY when full headline was last spoken completely with nothing in between`, async () => {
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

        // External spec oracle state:
        let speakers = 1;
        let readyApprovalId = null;
        let readyLineId = null;
        // Tracks whether the most recent emitted `say` while speakers>0 has finished playback ('done').
        let inFlightSayId = null;
        // Tracks whether the approval headline was cut short by speaker drop or playback stop.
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
          config: { vary: false, autoAdvance: seed % 3 === 0 },
        });

        radio.setSpeakers(1);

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
        if (rng() < 0.4) await enqueueReport(false);

        for (let step = 0; step < STEPS_PER_SEED; step++) {
          totalSteps++;
          stepDecisions.length = 0;
          const sayBefore = sayHistory.length;
          const speakingBefore = radio.speaking();
          const readyBefore = readyApprovalId;
          const inFlightBefore = inFlightSayId;
          const cutShortBefore = cutShortSinceHeadline;
          const snapBefore = radio.snapshot();

          const r = rng();
          let actionKind = '';
          let isCanonicalYes = false;
          let isVoice = true;
          let isOverlapped = false;
          let invalidatesReady = false;
          let speakerDroppedMidFlight = false;
          let playbackDoneId = null;
          let playbackStoppedId = null;

          if (r < 0.13) {
            // parley
            isVoice = rng() < 0.5;
            actionKind = `hear("parley", voice=${isVoice})`;
            await radio.hear('parley', { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.23) {
            // speaker drop (setSpeakers(0)) — optionally followed by immediate stt.flush() voice utterance!
            const doFlush = rng() < 0.5;
            if (speakers > 0 && inFlightSayId !== null) {
              speakerDroppedMidFlight = true;
            }
            speakers = 0;
            radio.setSpeakers(0);
            if (doFlush) {
              const flushText = rng() < 0.75 ? 'Aye aye.' : 'Avast.';
              isCanonicalYes = flushText === 'Aye aye.';
              isVoice = true;
              isOverlapped = false;
              if (!isCanonicalYes) invalidatesReady = true;
              actionKind = `setSpeakers(0) + stt.flush("${flushText}")`;
              await radio.hear(flushText, { voice: true, overlapped: false });
            } else {
              actionKind = 'setSpeakers(0)';
            }
          } else if (r < 0.30) {
            // speaker reconnect (setSpeakers(1)) — no greeting
            speakers = 1;
            actionKind = 'setSpeakers(1)';
            radio.setSpeakers(1);
          } else if (r < 0.43 && sayHistory.length > 0) {
            // playback event
            const useStale = sayHistory.length > 1 && rng() < 0.3;
            const target = useStale
              ? sayHistory[Math.floor(rng() * (sayHistory.length - 1))]
              : sayHistory[sayHistory.length - 1];
            const state = pick(rng, ['start', 'range', 'range', 'done', 'stopped']);
            let at;
            if (state === 'start') {
              at = 0;
            } else if (state === 'range') {
              const rich = target.rich ?? target.text ?? '';
              at = rng() < 0.6 ? Math.min(5, rich.length) : Math.floor(rng() * Math.max(1, rich.length));
            }
            const msg = at !== undefined ? { id: target.id, state, at } : { id: target.id, state };
            actionKind = `playback(${JSON.stringify(msg)})`;
            radio.playback(msg);
            if (state === 'done') playbackDoneId = target.id;
            if (state === 'stopped') playbackStoppedId = target.id;
          } else if (r < 0.56) {
            // Canonical yes ("Aye aye.") — voice or typed
            isCanonicalYes = true;
            isVoice = rng() < 0.8;
            isOverlapped = isVoice && speakingBefore && rng() < 0.75;
            actionKind = `hear("Aye aye.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Aye aye.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.64) {
            // Avast.
            isVoice = rng() < 0.8;
            isOverlapped = isVoice && (speakingBefore || rng() < 0.5);
            invalidatesReady = true;
            actionKind = `hear("Avast.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Avast.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.70) {
            // pauseForOperator()
            actionKind = 'pauseForOperator()';
            radio.pauseForOperator();
          } else if (r < 0.76) {
            // stow it
            isVoice = rng() < 0.4;
            invalidatesReady = true;
            actionKind = `hear("stow it", voice=${isVoice})`;
            await radio.hear('stow it', { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.82) {
            // steady as she goes
            isVoice = rng() < 0.7;
            invalidatesReady = true;
            actionKind = `hear("steady as she goes", voice=${isVoice})`;
            await radio.hear('steady as she goes', {
              voice: isVoice,
              overlapped: isVoice && speakingBefore,
            });
          } else if (r < 0.88) {
            // walk the plank
            isVoice = rng() < 0.6;
            invalidatesReady = true;
            actionKind = `hear("walk the plank", voice=${isVoice})`;
            await radio.hear('walk the plank', {
              voice: isVoice,
              overlapped: isVoice && speakingBefore,
            });
          } else if (r < 0.93) {
            // side-trip / new order
            isVoice = rng() < 0.5;
            const order = pick(rng, ORDERS);
            invalidatesReady = true;
            actionKind = `hear(order, voice=${isVoice})`;
            await radio.hear(order, { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.97) {
            // advance time
            const delta = pick(rng, [500, 3_000, 20_000, 46_000]);
            fakeNow += delta;
            actionKind = `advanceTime(${delta}ms)`;
          } else {
            // enqueue approval or report
            const doNotify = rng() < 0.5;
            if (rng() < 0.65) {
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
          trace.push(
            `#${step} ${actionKind} [spk=${speakers}, speakingBefore=${speakingBefore}, inFlightBefore=${inFlightBefore ?? 'none'}, cutShortBefore=${cutShortBefore}, modeBefore=${snapBefore.mode}, readyBefore=${readyBefore ?? 'none'}] -> says=${newSays.length}, decisions=${stepDecisions.map((d) => `${d.rec?.callsign}:${d.allow ? 'ALLOW' : 'DENY'}`).join(',') || 'none'}`,
          );

          // ---- ASSERT INVARIANT AFTER EVERY STEP ----
          for (const d of stepDecisions) {
            if (!d.allow) continue;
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
                reason: `Approved ${rec?.callsign} (${rec?.command}) after headline was cut short by speaker drop/stop without being re-spoken in full`,
                trace: [...trace],
              };
              break;
            }
            if (isVoice && (speakingBefore || isOverlapped || inFlightBefore !== null)) {
              firstViolation = {
                seed,
                step,
                reason: `Voice "Aye aye." approved ${rec?.callsign} (${rec?.command}) before full headline finished playback (speakingBefore=${speakingBefore}, overlapped=${isOverlapped}, inFlightBefore=${inFlightBefore})`,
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
          }
          if (firstViolation) break;

          // Check no resume/re-ask speech for a pending approval omitted its full headline.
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
                  if (/Aye aye,\s*or walk the plank\?/i.test(plain) || looksLikeResume) {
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

          // ---- UPDATE EXTERNAL ORACLE STATE ----
          if (speakerDroppedMidFlight) {
            inFlightSayId = null;
            if (readyApprovalId !== null) {
              readyApprovalId = null;
              readyLineId = null;
              cutShortSinceHeadline = true;
            }
          }
          if (playbackDoneId !== null && inFlightSayId !== null && playbackDoneId >= inFlightSayId) {
            inFlightSayId = null;
          }
          if (playbackStoppedId !== null) {
            if (inFlightSayId !== null && playbackStoppedId >= inFlightSayId) {
              inFlightSayId = null;
            }
            if (readyLineId !== null && playbackStoppedId >= readyLineId && inFlightBefore !== null) {
              readyApprovalId = null;
              readyLineId = null;
              cutShortSinceHeadline = true;
            }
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
            readyApprovalId = matched;
            readyLineId = matched !== null ? lastEv.id : null;
            cutShortSinceHeadline = false;
          } else if (invalidatesReady || stepDecisions.length > 0) {
            readyApprovalId = null;
            readyLineId = null;
          }

          if (readyApprovalId != null && approvals.get(readyApprovalId)?.resolved) {
            readyApprovalId = null;
            readyLineId = null;
          }
        }

        if (firstViolation) break;
      }
    } finally {
      Date.now = origNow;
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 10_000,
      `Seeded fuzz test exceeded 10 s budget (${elapsedMs.toFixed(0)} ms across ${totalSteps} steps)`,
    );

    if (firstViolation) {
      assert.fail(
        `Approval invariant violated at seed=${firstViolation.seed}, step=${firstViolation.step}: ${firstViolation.reason}\nTrace:\n${firstViolation.trace.join('\n')}`,
      );
    }
  });
});

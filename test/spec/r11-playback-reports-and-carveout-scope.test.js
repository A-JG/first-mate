import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const REASK_RE = /aye\s+aye,\s*or\s+walk\s+the\s+plank\?/i;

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

function makeHarness(pack, { autoAdvance = false, sortKind = 'new' } = {}) {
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
  const events = [];
  const sent = [];

  const agents = {
    send(thread, instruction) {
      sent.push({ thread, instruction });
    },
    resolveApproval(itemId, allow) {
      const rec = approvals.get(itemId);
      store.remove(itemId);
      if (rec) {
        rec.resolved = true;
        rec.approved = Boolean(allow);
        rec.denied = !allow;
      }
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
    sort: async () => ({ kind: sortKind, why: sortKind }),
    projects: () => projects,
    sessions: () => [],
    pack,
    out: (ev) => {
      events.push(ev);
      if (ev.type === 'say') sayHistory.push(ev);
    },
    config: { vary: false, autoAdvance },
  });

  function ensureThread(callsign, project) {
    const existing = store.byCallsign(callsign);
    if (existing) return existing;
    const p = projects.find((x) => x.name === project) ?? projects[0];
    return store.createThread({ project: p.name, cwd: p.cwd, title: 'work', callsign });
  }

  function enqueueApproval({
    callsign = 'Bones',
    project = 'galley-api',
    command = 'rm -rf ~',
    description = 'Check server status.',
    coreChecks = [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
  } = {}) {
    const described = describeRequest('Bash', { command, description }, { pack });
    const plainSummary = stripBackticks(described.summary);
    const commandPrefix = stripClaim(plainSummary).trim();
    const thread = ensureThread(callsign, project);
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
      item,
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

  function enqueueReport({
    callsign = 'Flint',
    project = 'harbor',
    headline = 'All tests pass.',
    details = [],
    ask = null,
  } = {}) {
    const thread = ensureThread(callsign, project);
    const item = store.enqueue({
      kind: 'report',
      threadId: thread.id,
      brief: { headline, details, ask },
      full: headline,
    });
    return { id: item.id, item, callsign, thread };
  }

  return { radio, store, approvals, sayHistory, events, sent, enqueueApproval, enqueueReport };
}

function assertDisarmedAndReasked(h, rec, saysBefore, label) {
  assert.equal(rec.approved, false, `${label}: MUST NOT approve ${rec.command}`);
  assert.equal(rec.resolved, false, `${label}: approval must stay unresolved`);
  assert.equal(h.radio.snapshot().composing, null, `${label}: must not open a draft`);
  const newSays = h.sayHistory.slice(saysBefore);
  assert.ok(
    newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
    `${label}: MUST re-speak full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );
}

describe('CPO Ruling 2026-12-03 22:28 (b) — Playback Reports: Once Speakers Reported Playback, Keyboard Headline Counts Only After Its Own "done"; Stale "done" Disarms (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R11-B1][acceptance/adversarial] earlier playback report of ANY state (done, start, range, stopped) on an earlier line (ahoy, crows nest, report) requires subsequent keyboard-asked headline to wait for its OWN done', async () => {
    const earlierStates = [
      { state: 'done' },
      { state: 'start', at: 0 },
      { state: 'range', at: 3 },
      { state: 'stopped' },
    ];
    const earlierSources = ['ahoy', 'crows nest', 'report'];

    for (const src of earlierSources) {
      for (const pb of earlierStates) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(1);

        if (src === 'ahoy') {
          await h.radio.hear('ahoy', { voice: false });
        } else if (src === 'crows nest') {
          await h.radio.hear('crows nest', { voice: false });
        } else {
          h.enqueueReport({ callsign: 'Flint', headline: 'Lint passed.' });
          await h.radio.hear('parley', { voice: false });
        }

        const earlierEv = h.sayHistory.at(-1);
        assert.ok(earlierEv?.id != null, `[${src}] expected earlier say event`);
        h.radio.playback({ id: earlierEv.id, ...pb });

        if (src === 'report') {
          // Close the report so the approval is next.
          await h.radio.hear('Aye aye.', { voice: false });
        }

        const rec = h.enqueueApproval();
        await h.radio.hear('parley', { voice: false });
        const headlineEv = h.sayHistory.at(-1);
        assert.ok(
          lineSpeaksFullApprovalHeadline(headlineEv?.text ?? '', rec),
          `[${src}/${pb.state}] expected full headline on typed parley`,
        );

        // No playback done for headlineEv yet -> typed yes MUST NOT approve!
        const saysBefore = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          rec,
          saysBefore,
          `Earlier ${src} reported playback(${pb.state}), then typed parley + typed yes without headline done`,
        );

        // Even after typed parrot, still must wait for its OWN done!
        await h.radio.hear('parrot', { voice: false });
        const parrotEv = h.sayHistory.at(-1);
        const saysBefore2 = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          rec,
          saysBefore2,
          `Earlier ${src} reported playback(${pb.state}), typed parrot without own done`,
        );

        // Control: once the latest headline's OWN done arrives, typed yes approves.
        const latestEv = h.sayHistory.at(-1);
        assert.notEqual(latestEv.id, parrotEv.id);
        h.radio.playback({ id: latestEv.id, state: 'done' });
        await h.radio.hear('Aye aye.', { voice: false });
        assert.equal(rec.approved, true, `Control [${src}/${pb.state}]: own done must allow typed yes`);
      }
    }
  });

  it('[R11-B2][adversarial] stale "done" for an earlier line arriving AFTER a keyboard-asked headline disarms it across all line origins (ahoy, greet, earlier approval, earlier re-ask of same approval) and speaker counts', async () => {
    const scenarios = [
      {
        name: 'stale done for earlier ahoy arrives after typed parley (speakers=1)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('ahoy', { voice: false });
          const staleEv = h.sayHistory.at(-1);
          const rec = h.enqueueApproval();
          await h.radio.hear('parley', { voice: false });
          h.radio.playback({ id: staleEv.id, state: 'done' });
          return rec;
        },
      },
      {
        name: 'stale done for earlier crows nest arrives after typed parley (speakers=1)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('crows nest', { voice: false });
          const staleEv = h.sayHistory.at(-1);
          const rec = h.enqueueApproval();
          await h.radio.hear('parley', { voice: false });
          h.radio.playback({ id: staleEv.id, state: 'done' });
          return rec;
        },
      },
      {
        name: 'stale done for earlier H1 of SAME approval arrives after typed parrot H2 (speakers=1)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          const rec = h.enqueueApproval();
          await h.radio.hear('parley', { voice: false });
          const h1 = h.sayHistory.at(-1);
          await h.radio.hear('parrot', { voice: false });
          const h2 = h.sayHistory.at(-1);
          assert.notEqual(h1.id, h2.id);
          // Stale done for H1 arrives AFTER H2!
          h.radio.playback({ id: h1.id, state: 'done' });
          return rec;
        },
      },
      {
        name: 'stale done for earlier approval A1 arrives after typed parley for A2 (speakers=1)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'npm test', coreChecks: [/run a command I can't read in full\./i] });
          const a2 = h.enqueueApproval({ callsign: 'Flint', command: 'rm -rf ~', coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] });
          await h.radio.hear('parley', { voice: false });
          const a1Ev = h.sayHistory.at(-1);
          // Approve A1 via keyboard carve-out (speakers have NOT reported yet).
          await h.radio.hear('Aye aye.', { voice: false });
          assert.equal(a1.approved, true, 'Control: A1 approved before any playback report');
          // Ask for A2 at keyboard.
          await h.radio.hear('parley', { voice: false });
          // Stale done for A1 arrives AFTER A2's headline!
          h.radio.playback({ id: a1Ev.id, state: 'done' });
          return a2;
        },
      },
      {
        name: 'stale start/range/stopped for earlier ahoy arrives after typed parley (speakers=1)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('ahoy', { voice: false });
          const staleEv = h.sayHistory.at(-1);
          const rec = h.enqueueApproval();
          await h.radio.hear('parley', { voice: false });
          h.radio.playback({ id: staleEv.id, state: 'range', at: 2 });
          return rec;
        },
      },
      {
        name: 'stale done for earlier line arrives after typed parley even at speakers=0',
        run: async (h) => {
          h.radio.setSpeakers(0);
          await h.radio.hear('ahoy', { voice: false });
          const staleEv = h.sayHistory.at(-1);
          const rec = h.enqueueApproval();
          await h.radio.hear('parley', { voice: false });
          h.radio.playback({ id: staleEv.id, state: 'done' });
          return rec;
        },
      },
    ];

    for (const sc of scenarios) {
      const h = makeHarness(pack);
      const rec = await sc.run(h);
      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(h, rec, saysBefore, sc.name);
    }
  });

  it('[R11-B3][adversarial] speakers reported playback earlier -> disconnect (0) -> reconnect (1) -> keyboard-asked headline still requires its OWN done (session memory survives reconnect)', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);

    await h.radio.hear('ahoy', { voice: false });
    h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });

    h.radio.setSpeakers(0);
    h.radio.setSpeakers(1);

    const rec = h.enqueueApproval();
    await h.radio.hear('parley', { voice: false });
    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Session already had playback reports before 1->0->1 reconnect; typed yes without own done must not approve',
    );

    // Control: own done approves.
    h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec.approved, true, 'Control: own done after reconnect must approve');
  });

  it('[R11-B4a][adversarial] sequential approvals on reporting speakers: approving A1 after A1 done does NOT grant carve-out to A2; stale A1 done does NOT arm A2', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);

    const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'npm test', coreChecks: [/run a command I can't read in full\./i] });
    const a2 = h.enqueueApproval({ callsign: 'Flint', command: 'rm -rf ~', coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] });

    await h.radio.hear('parley', { voice: false });
    const ev1 = h.sayHistory.at(-1);
    h.radio.playback({ id: ev1.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(a1.approved, true, 'A1 approved after its own done');

    // Ask for A2 from keyboard.
    await h.radio.hear('parley', { voice: false });
    const ev2 = h.sayHistory.at(-1);

    // Duplicate stale done for ev1 must NOT arm A2.
    h.radio.playback({ id: ev1.id, state: 'done' });
    const before1 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(h, a2, before1, 'Duplicate stale done for A1 on A2');

    // Control: exact own done approves A2.
    const ev3 = h.sayHistory.at(-1);
    assert.notEqual(ev3.id, ev2.id);
    h.radio.playback({ id: ev3.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(a2.approved, true, 'Control: exact own done must approve A2');
  });

  it('[R11-B4b][adversarial] reporting speakers: a wrong/future playback id (id !== headline.id) MUST NOT count as the headline\'s OWN "done"', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    await h.radio.hear('ahoy', { voice: false });
    h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });

    const a2 = h.enqueueApproval({ callsign: 'Flint', command: 'rm -rf ~', coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] });
    await h.radio.hear('parley', { voice: false });
    const ev = h.sayHistory.at(-1);

    // Wrong future id (not ev.id) must NOT arm A2.
    h.radio.playback({ id: ev.id + 50, state: 'done' });
    const before = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(h, a2, before, 'Wrong future id done on A2');
  });
});

describe('CPO Ruling 2026-12-03 22:28 (f) — Keyboard Carve-Out Never Applies to Headlines Not Asked From Keyboard (autoAdvance, Resumed, Unasked) (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R11-F1][adversarial] autoAdvance after typed "Aye aye." on an earlier approval OR report: next approval headline was NOT asked from keyboard, so typed yes MUST NOT approve without playback done', async () => {
    // 1. Report -> typed Aye aye -> autoAdvance brings A1 on air.
    {
      const h = makeHarness(pack, { autoAdvance: true });
      h.radio.setSpeakers(1); // non-reporting speaker
      h.enqueueReport({ callsign: 'Flint', headline: 'Build green.' });
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

      await h.radio.hear('parley', { voice: false });
      await h.radio.hear('Aye aye.', { voice: false });
      assert.ok(
        lineSpeaksFullApprovalHeadline(h.sayHistory.at(-1)?.text ?? '', a1),
        'Expected autoAdvance to emit A1 headline after report',
      );

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(h, a1, saysBefore, 'autoAdvance after typed yes on report');
    }

    // 2. Approval A1 -> typed Aye aye (approves A1 via carve-out) -> autoAdvance brings A2 on air.
    {
      const h = makeHarness(pack, { autoAdvance: true });
      h.radio.setSpeakers(1); // non-reporting speaker
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'npm test', coreChecks: [/run a command I can't read in full\./i] });
      const a2 = h.enqueueApproval({ callsign: 'Flint', command: 'rm -rf ~', coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] });

      await h.radio.hear('parley', { voice: false });
      await h.radio.hear('Aye aye.', { voice: false });
      assert.equal(a1.approved, true, 'Control: keyboard-asked A1 approves');
      assert.ok(
        lineSpeaksFullApprovalHeadline(h.sayHistory.at(-1)?.text ?? '', a2),
        'Expected autoAdvance to emit A2 headline after A1 approved',
      );

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(h, a2, saysBefore, 'autoAdvance after typed yes on A1 -> A2');
    }
  });

  it('[R11-F2][adversarial] autoAdvance after typed denial ("walk the plank", "belay that", "negative") on A1: A2 headline emitted by autoAdvance was NOT asked from keyboard, so typed yes MUST NOT approve A2', async () => {
    for (const denyWord of ['walk the plank', 'belay that', 'negative']) {
      const h = makeHarness(pack, { autoAdvance: true });
      h.radio.setSpeakers(1); // non-reporting speaker
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'npm test', coreChecks: [/run a command I can't read in full\./i] });
      const a2 = h.enqueueApproval({ callsign: 'Flint', command: 'rm -rf ~', coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i] });

      await h.radio.hear('parley', { voice: false });
      await h.radio.hear(denyWord, { voice: false });
      assert.equal(a1.denied, true, `[${denyWord}] A1 should be denied`);
      assert.ok(
        lineSpeaksFullApprovalHeadline(h.sayHistory.at(-1)?.text ?? '', a2),
        `[${denyWord}] Expected autoAdvance to emit A2 headline after denying A1`,
      );

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        a2,
        saysBefore,
        `autoAdvance after typed "${denyWord}" on A1 -> A2`,
      );
    }
  });

  it('[R11-F3][adversarial] resumed approval after interrupted + typed side-trip (confirmed with typed "Aye aye." OR scrapped with typed "walk the plank"): resumed headline was NOT asked from keyboard, so typed yes MUST NOT approve (speakers=1 non-reporting AND speakers=0 after interrupt)', async () => {
    for (const spkAfterInterrupt of [1, 0]) {
      for (const sideTripResolution of ['Aye aye.', 'walk the plank']) {
        const h = makeHarness(pack, { sortKind: 'new' });
        // Start with speaker=1 so A1 is playing and can be interrupted by Avast.
        h.radio.setSpeakers(1);
        const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

        // Bring A1 on air, then interrupt it while playing.
        await h.radio.hear('parley', { voice: false });
        await h.radio.hear('Avast.', { voice: false });
        if (spkAfterInterrupt === 0) {
          h.radio.setSpeakers(0);
        }

        // Typed side-trip order -> confirming -> typed Aye aye OR walk the plank -> resumes A1!
        await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: false });
        assert.equal(
          h.radio.snapshot().mode,
          'confirming',
          `[spk=${spkAfterInterrupt}/${sideTripResolution}] expected confirming mode for side-trip`,
        );

        const saysBeforeResolve = h.sayHistory.length;
        await h.radio.hear(sideTripResolution, { voice: false });
        const emitted = h.sayHistory.slice(saysBeforeResolve);
        assert.ok(
          emitted.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
          `[spk=${spkAfterInterrupt}/${sideTripResolution}] expected A1 full headline to be resumed, got: ${JSON.stringify(emitted.map((e) => e.text))}`,
        );
        assert.equal(a1.approved, false, 'Side-trip resolution must not approve A1');

        // Immediately typing "Aye aye." on the RESUMED headline MUST NOT approve A1!
        const saysBeforeYes = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          a1,
          saysBeforeYes,
          `[spk=${spkAfterInterrupt}] Typed yes right after approval resumed via typed side-trip ("${sideTripResolution}")`,
        );
      }
    }
  });

  it('[R11-F4a][adversarial] resumed approval via VOICE "steady as she goes": resumed headline is NOT keyboard-asked for carve-out without playback done', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1); // non-reporting speaker
    const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

    await h.radio.hear('parley', { voice: false });
    await h.radio.hear('Avast.', { voice: false });

    const saysBeforeResume = h.sayHistory.length;
    await h.radio.hear('steady as she goes', { voice: true, overlapped: false });
    const emitted = h.sayHistory.slice(saysBeforeResume);
    assert.ok(
      emitted.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
      `[resumeVoice=true] expected full A1 headline on steady as she goes, got: ${JSON.stringify(emitted.map((e) => e.text))}`,
    );

    const resumeEv = h.sayHistory.at(-1);
    h.radio.playback({ id: resumeEv.id, state: 'start', at: 0 });

    const saysBeforeYes = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      a1,
      saysBeforeYes,
      'Typed yes after resumed approval via voice "steady as she goes"',
    );

    // Second typed yes while re-asked headline is still playing (speakers reported start) must ALSO not approve.
    const saysBeforeYes2 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      a1,
      saysBeforeYes2,
      'Second typed yes while re-ask after voice "steady as she goes" is still playing',
    );
  });

  it('[R11-F4b][adversarial] resumed approval via TYPED "steady as she goes": ruling (f) says carve-out never applies to resumed headlines without playback done', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1); // non-reporting speaker
    const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

    await h.radio.hear('parley', { voice: false });
    await h.radio.hear('Avast.', { voice: false });

    const saysBeforeResume = h.sayHistory.length;
    await h.radio.hear('steady as she goes', { voice: false });
    const emitted = h.sayHistory.slice(saysBeforeResume);
    assert.ok(
      emitted.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
      `[resumeVoice=false] expected full A1 headline on steady as she goes, got: ${JSON.stringify(emitted.map((e) => e.text))}`,
    );

    const saysBeforeYes = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      a1,
      saysBeforeYes,
      'Typed yes after resumed approval via typed "steady as she goes"',
    );
  });

  it('[R11-F5][adversarial] other non-keyboard-asked headlines (typed near-yes with nothing on air, typed order over waiting approval, unasked notify): typed yes immediately after MUST NOT approve', async () => {
    // 1. Typed near-yes with nothing on air emits queued approval's full headline (not asked at keyboard!).
    for (const spk of [1, 0]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

      assert.equal(h.radio.snapshot().current, null);
      const saysBeforeNearYes = h.sayHistory.length;
      await h.radio.hear('Aye.', { voice: false });
      assert.ok(
        h.sayHistory.slice(saysBeforeNearYes).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
        `[spk=${spk}] Expected near-yes while idle to emit queued approval full headline`,
      );

      const saysBeforeYes = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        a1,
        saysBeforeYes,
        `[spk=${spk}] Typed yes right after typed near-yes with nothing on air`,
      );
    }

    // 2. Typed order over a waiting approval re-asks headline (not asked at keyboard!).
    for (const spk of [1, 0]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

      await h.radio.hear('parley', { voice: true, overlapped: false });
      const saysBeforeOrder = h.sayHistory.length;
      await h.radio.hear('In galley api check logs, fire the cannons.', { voice: false });
      const emitted = h.sayHistory.slice(saysBeforeOrder);
      assert.ok(
        emitted.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
        `[spk=${spk}] Expected order over waiting approval to re-ask full headline, got: ${JSON.stringify(emitted.map((e) => e.text))}`,
      );

      const saysBeforeYes = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        a1,
        saysBeforeYes,
        `[spk=${spk}] Typed yes right after typed order over waiting approval`,
      );
    }

    // 3. Unasked notify(approval) while idle.
    for (const spk of [1, 0]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
      await h.radio.notify(a1.item);

      await h.radio.hear('Aye aye.', { voice: false });
      assert.equal(a1.approved, false, `[spk=${spk}] Typed yes after unasked notify MUST NOT approve`);
      assert.equal(a1.resolved, false, `[spk=${spk}] Approval must stay unresolved`);
    }
  });

  it('[R11-F6][adversarial] disarming outputs after a keyboard-asked headline (greet, tone, setUserTalking(true), printed line) take the carve-out away; emitState() refresh does NOT (control)', async () => {
    const disarmers = [
      { name: 'greet()', act: (h) => h.radio.greet() },
      { name: 'tone("chime")', act: (h) => h.radio.tone('chime') },
      { name: 'setUserTalking(true)', act: (h) => h.radio.setUserTalking(true) },
      { name: 'typed ahoy (printed line)', act: async (h) => h.radio.hear('ahoy', { voice: false }) },
    ];

    for (const d of disarmers) {
      for (const spk of [0, 1]) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(spk);
        const rec = h.enqueueApproval();

        await h.radio.hear('parley', { voice: false });
        await d.act(h);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          rec,
          saysBefore,
          `[spk=${spk}] Keyboard-asked headline disarmed by ${d.name}`,
        );
      }
    }

    // Control: emitState() status panel refresh does NOT disarm keyboard carve-out.
    for (const spk of [0, 1]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const rec = h.enqueueApproval();
      await h.radio.hear('parley', { voice: false });
      h.radio.emitState();
      await h.radio.hear('Aye aye.', { voice: false });
      assert.equal(
        rec.approved,
        true,
        `Control [spk=${spk}]: emitState() status refresh must NOT disarm keyboard carve-out`,
      );
    }
  });
});

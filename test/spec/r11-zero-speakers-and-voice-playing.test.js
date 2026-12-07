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
const NO_SPEAKER_REASON_RE = /no\s+speaker/i;
const TYPE_YES_REASON_RE = /\btype\b/i;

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

function saysExplainNoSpeakerTypeYes(newSays) {
  const combined = newSays.map((ev) => stripBackticks(ev.text)).join(' ');
  return NO_SPEAKER_REASON_RE.test(combined) && TYPE_YES_REASON_RE.test(combined);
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
    sort: async () => ({ kind: 'reply', why: 'reply' }),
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

  return { radio, store, approvals, sayHistory, events, sent, enqueueApproval };
}

function assertZeroSpeakerSpokenYesReasksWithReason(h, rec, saysBefore, label) {
  assert.equal(rec.approved, false, `${label}: spoken yes with 0 speakers MUST NOT approve ${rec.command}`);
  assert.equal(rec.resolved, false, `${label}: approval must stay unresolved`);
  assert.equal(h.radio.snapshot().composing, null, `${label}: must never open a draft`);
  const newSays = h.sayHistory.slice(saysBefore);
  assert.ok(
    newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
    `${label}: must re-ask full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );
  assert.ok(
    saysExplainNoSpeakerTypeYes(newSays),
    `${label}: must explain why (no speaker, type your yes), got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );
}

function assertReaskedFullHeadline(h, rec, saysBefore, label) {
  assert.equal(rec.approved, false, `${label}: MUST NOT approve ${rec.command}`);
  assert.equal(rec.resolved, false, `${label}: approval must stay unresolved`);
  assert.equal(h.radio.snapshot().composing, null, `${label}: must never open a draft`);
  const newSays = h.sayHistory.slice(saysBefore);
  assert.ok(
    newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
    `${label}: MUST get full approval headline again, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );
}

describe('CPO Ruling 2026-12-03 22:28 (a) — Zero Speakers: Only Typed Yes Approves; Spoken Yes Re-asks & Says Why (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R11-A1][acceptance/adversarial] speakers=0 from start: every canonical spoken yes form re-asks full headline AND explains why ("no speaker, type your yes"); typed yes approves after keyboard ask', async () => {
    const yesForms = [
      'Aye aye.',
      'Aye aye, captain.',
      'Aye aye, matey.',
      'Aye aye, over.',
      "Aye aye, cap'n.",
      'Aye aye. Thank you.',
      'Eye eye.',
      'Ay ay.',
    ];

    for (const askVoice of [false, true]) {
      for (const yesForm of yesForms) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(0);
        const rec = h.enqueueApproval();

        await h.radio.hear('parley', { voice: askVoice, overlapped: false });
        assert.ok(
          lineSpeaksFullApprovalHeadline(h.sayHistory.at(-1)?.text ?? '', rec),
          `Expected full headline on parley (askVoice=${askVoice})`,
        );

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(yesForm, { voice: true, overlapped: false });
        assertZeroSpeakerSpokenYesReasksWithReason(
          h,
          rec,
          saysBefore,
          `speakers=0, askVoice=${askVoice}, spoken "${yesForm}"`,
        );

        // Repeated spoken yes still refuses, re-asks, and says why.
        const saysBefore2 = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
        assertZeroSpeakerSpokenYesReasksWithReason(
          h,
          rec,
          saysBefore2,
          `speakers=0, askVoice=${askVoice}, repeated spoken "Aye aye."`,
        );

        // Control: keyboard parrot + typed yes approves.
        await h.radio.hear('parrot', { voice: false });
        await h.radio.hear('Aye aye.', { voice: false });
        assert.equal(
          rec.approved,
          true,
          `Control (speakers=0): typed "Aye aye." after typed parrot must approve`,
        );
      }
    }
  });

  it('[R11-A2][adversarial] speaker drops 1->0 across interleavings (before start, mid-headline range, stopped, flapping 1->0->1->0, after ahoy/more grog/Avast): spoken yes NEVER approves and ALWAYS re-asks with no-speaker explanation', async () => {
    const sequences = [
      {
        name: 'voice parley -> setSpeakers(0) before start',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', { voice: true, overlapped: false });
          h.radio.setSpeakers(0);
        },
      },
      {
        name: 'voice parley -> playback(start) -> setSpeakers(0)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', { voice: true, overlapped: false });
          const ev = h.sayHistory.at(-1);
          h.radio.playback({ id: ev.id, state: 'start', at: 0 });
          h.radio.setSpeakers(0);
        },
      },
      {
        name: 'voice parley -> playback(range at 5) -> setSpeakers(0)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', { voice: true, overlapped: false });
          const ev = h.sayHistory.at(-1);
          h.radio.playback({ id: ev.id, state: 'range', at: 5 });
          h.radio.setSpeakers(0);
        },
      },
      {
        name: 'typed parley -> setSpeakers(0) (non-reporting speaker dropped)',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', { voice: false });
          h.radio.setSpeakers(0);
        },
      },
      {
        name: 'flapping 1->0->1->0 with parrot and more grog interleaved',
        run: async (h) => {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', { voice: true, overlapped: false });
          h.radio.setSpeakers(0);
          h.radio.setSpeakers(1);
          await h.radio.hear('more grog', { voice: false });
          await h.radio.hear('parrot', { voice: false });
          h.radio.setSpeakers(0);
        },
      },
      {
        name: 'speakers=0 -> parley -> Avast -> spoken Aye aye',
        run: async (h) => {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', { voice: false });
          await h.radio.hear('Avast.', { voice: true, overlapped: false });
        },
      },
      {
        name: 'speakers=0 -> parley -> stow it -> parley -> spoken Aye aye',
        run: async (h) => {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', { voice: false });
          await h.radio.hear('stow it', { voice: false });
          await h.radio.hear('parley', { voice: false });
        },
      },
    ];

    for (const seq of sequences) {
      const h = makeHarness(pack);
      const rec = h.enqueueApproval({ command: 'mkfs /dev/sda', description: 'Check disk.', coreChecks: [/run a command I can't read in full/i, /\bformats?\s+a\s+disk\b/i] });
      await seq.run(h);

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
      assertZeroSpeakerSpokenYesReasksWithReason(h, rec, saysBefore, seq.name);
    }
  });

  it('[R11-A3][adversarial] speaker connected and reported done on headline, THEN drops to 0 (setSpeakers(0)): with zero speakers connected, spoken "Aye aye." still re-asks and says why (only typed yes approves when speakers=0)', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: true, overlapped: false });
    const ev = h.sayHistory.at(-1);
    h.radio.playback({ id: ev.id, state: 'done' });
    // Now speaker disconnects so speakers === 0.
    h.radio.setSpeakers(0);

    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
    assertZeroSpeakerSpokenYesReasksWithReason(
      h,
      rec,
      saysBefore,
      'speakers=1 -> playback(done) -> setSpeakers(0) -> spoken "Aye aye."',
    );
  });

  it('[R11-A4][adversarial] two approvals queued at speakers=0: spoken yes on #1 never approves #1 or #2, re-asks #1 with reason; typed yes approves #1 only and never #2', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(0);
    const rec1 = h.enqueueApproval({
      callsign: 'Bones',
      command: 'rm -rf ~',
      description: 'Clean home.',
      coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
    });
    const rec2 = h.enqueueApproval({
      callsign: 'Flint',
      command: 'kubectl delete ns prod',
      description: 'Reset cluster.',
      coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+cluster\s+or\s+cloud\s+resources\b/i],
    });

    await h.radio.hear('parley', { voice: false });
    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
    assertZeroSpeakerSpokenYesReasksWithReason(h, rec1, saysBefore, 'two queued approvals, spoken yes on #1');
    assert.equal(rec2.approved, false, '#2 must remain unapproved');
    assert.equal(
      h.sayHistory.slice(saysBefore).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec2)),
      false,
      'Must re-ask #1, not jump ahead to #2',
    );

    // Typed parrot then typed yes approves #1, leaves #2 untouched.
    await h.radio.hear('parrot', { voice: false });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec1.approved, true, 'Typed yes after typed parrot approves #1');
    assert.equal(rec2.approved, false, '#2 must remain untouched');
  });
});

describe('CPO Ruling 2026-12-03 22:28 (d) — Typed Yes While a Voice-Asked Headline Is Still Playing Gets the Headline Again (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R11-D1][acceptance/adversarial] voice-asked parley still playing (before start, after start, after mid-range, after pauseForOperator): typed yes NEVER approves and ALWAYS emits full headline again', async () => {
    const stages = [
      { name: 'immediately (before playback start)', step: () => {} },
      { name: 'after playback(start)', step: (h, ev) => h.radio.playback({ id: ev.id, state: 'start', at: 0 }) },
      { name: 'after playback(range, at: 5)', step: (h, ev) => h.radio.playback({ id: ev.id, state: 'range', at: 5 }) },
      {
        name: 'after playback(start) + playback(range, at: 20)',
        step: (h, ev) => {
          h.radio.playback({ id: ev.id, state: 'start', at: 0 });
          h.radio.playback({ id: ev.id, state: 'range', at: 20 });
        },
      },
      {
        name: 'after playback(start) + pauseForOperator()',
        step: (h, ev) => {
          h.radio.playback({ id: ev.id, state: 'start', at: 0 });
          h.radio.pauseForOperator();
        },
      },
      {
        name: 'after pauseForOperator() without playback start',
        step: (h) => {
          h.radio.pauseForOperator();
        },
      },
    ];

    const yesForms = ['Aye aye.', 'Aye aye, captain.', 'Aye aye. Thank you.'];

    for (const stage of stages) {
      for (const yesForm of yesForms) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(1);
        const rec = h.enqueueApproval();

        await h.radio.hear('parley', { voice: true, overlapped: false });
        const headlineEv = h.sayHistory.at(-1);
        assert.ok(
          lineSpeaksFullApprovalHeadline(headlineEv?.text ?? '', rec),
          `[${stage.name}] expected full headline on voice parley`,
        );
        assert.equal(h.radio.speaking(), true, `[${stage.name}] radio must be speaking after voice parley`);

        stage.step(h, headlineEv);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(yesForm, { voice: false });
        assertReaskedFullHeadline(
          h,
          rec,
          saysBefore,
          `Typed "${yesForm}" while voice-asked headline playing (${stage.name})`,
        );

        // If playback was already reported on this stage, a second typed yes while the
        // re-asked headline is still playing must ALSO get the full headline again without approving.
        if (stage.name.includes('playback(')) {
          const saysBefore2 = h.sayHistory.length;
          await h.radio.hear(yesForm, { voice: false });
          assertReaskedFullHeadline(
            h,
            rec,
            saysBefore2,
            `Second typed "${yesForm}" while re-asked headline is still playing (${stage.name})`,
          );
        }

        // Control: once the re-spoken headline reports playback done, typed yes approves.
        const reaskedEv = h.sayHistory.at(-1);
        h.radio.playback({ id: reaskedEv.id, state: 'done' });
        await h.radio.hear('Aye aye.', { voice: false });
        assert.equal(
          rec.approved,
          true,
          `Control (${stage.name}): typed "Aye aye." after re-spoken headline finishes playback must approve`,
        );
      }
    }
  });

  it('[R11-D2][adversarial] voice-asked parrot (and voice-triggered re-ask) still playing: typed yes gets full headline again without approving', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval({
      command: 'mv ~/.ssh /tmp/x',
      description: 'Rotate backup.',
      coreChecks: [/run a command I can't read in full/i, /\bmoves?\b[^.]*\.ssh/i],
    });

    // Bring on air by keyboard first, then disarm via voice parrot (still playing).
    await h.radio.hear('parley', { voice: false });
    const ev1 = h.sayHistory.at(-1);
    h.radio.playback({ id: ev1.id, state: 'done' });

    await h.radio.hear('parrot', { voice: true, overlapped: false });
    const ev2 = h.sayHistory.at(-1);
    assert.equal(h.radio.speaking(), true, 'Voice parrot must be playing');
    h.radio.playback({ id: ev2.id, state: 'start', at: 0 });

    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(
      h,
      rec,
      saysBefore,
      'Typed "Aye aye." while voice-asked parrot is still playing',
    );

    // Speakers reported playback on ev1/ev2, so a second typed yes while the re-ask is still playing must ALSO re-ask.
    const saysBefore2 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(
      h,
      rec,
      saysBefore2,
      'Second typed "Aye aye." while re-ask after voice parrot is still playing',
    );
  });

  it('[R11-D3][adversarial] repeated typed yeses while voice-asked headline keeps playing (reporting speakers) each get the full headline again and never approve until playback(done)', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: true, overlapped: false });
    const ev1 = h.sayHistory.at(-1);
    h.radio.playback({ id: ev1.id, state: 'start', at: 0 });

    // First typed yes while playing -> re-asks full headline (ev2).
    const before1 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(h, rec, before1, '1st typed yes while playing');
    const ev2 = h.sayHistory.at(-1);

    // Second typed yes while ev2 is still playing (no done yet, speakers reported) -> re-asks full headline (ev3).
    h.radio.playback({ id: ev2.id, state: 'range', at: 8 });
    const before2 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(h, rec, before2, '2nd typed yes while re-ask is playing');
    const ev3 = h.sayHistory.at(-1);

    // Stale done for ev1 or ev2 must still not approve.
    h.radio.playback({ id: ev1.id, state: 'done' });
    const before3 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(h, rec, before3, '3rd typed yes after stale done');
    const ev4 = h.sayHistory.at(-1);

    // Control: own done for ev4 approves.
    h.radio.playback({ id: ev4.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec.approved, true, 'Control: typed yes after own playback done must approve');
  });

  it('[R11-D4][adversarial] two approvals queued [A1, A2]: voice-asked A1 still playing -> typed yes re-asks A1 in full, never approves A1 or A2, never jumps to A2', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec1 = h.enqueueApproval({
      callsign: 'Bones',
      command: 'rm -rf ~',
      description: 'Clean home.',
      coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
    });
    const rec2 = h.enqueueApproval({
      callsign: 'Flint',
      command: 'npm test',
      description: 'Run tests.',
      coreChecks: [/run a command I can't read in full\./i],
    });

    await h.radio.hear('parley', { voice: true, overlapped: false });
    const ev1 = h.sayHistory.at(-1);
    h.radio.playback({ id: ev1.id, state: 'range', at: 4 });

    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(h, rec1, saysBefore, 'Typed yes while voice-asked A1 is playing');
    assert.equal(rec2.approved, false, 'A2 must not be approved');
    assert.equal(
      h.sayHistory.slice(saysBefore).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec2)),
      false,
      'Must re-ask A1, not jump ahead to A2',
    );

    // Second typed yes while re-asked A1 is still playing (speakers reported range on A1) must ALSO re-ask A1 and approve neither.
    const saysBefore2 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertReaskedFullHeadline(h, rec1, saysBefore2, 'Second typed yes while re-asked A1 is still playing');
    assert.equal(rec2.approved, false, 'A2 must still not be approved');
  });
});

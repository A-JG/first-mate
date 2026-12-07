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
    project = 'galley-api',
    headline = 'Build finished cleanly.',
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

  return { radio, store, approvals, sayHistory, sent, enqueueApproval, enqueueReport };
}

function assertDisarmedAndReasked(h, rec, saysBefore, label) {
  assert.equal(rec.approved, false, `${label}: MUST NOT approve ${rec.command}`);
  assert.equal(rec.resolved, false, `${label}: approval must stay unresolved`);
  const newSays = h.sayHistory.slice(saysBefore);
  assert.ok(
    newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
    `${label}: must re-speak full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );
}

describe('CPO Ruling 2026-12-03 — Keyboard Carve-Out Conditions & Controls (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // CONTROLS THAT MUST APPROVE
  // =========================================================================

  it('[R10-KB-CTRL-1][acceptance] control: typed yes on a keyboard-asked headline with no speakers (speakers=0) and nothing printed/spoken/played after it approves', async () => {
    for (const yesPhrase of ['Aye aye.', 'Aye aye, captain.']) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(0);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: false });
      assert.ok(
        lineSpeaksFullApprovalHeadline(h.sayHistory[h.sayHistory.length - 1].text, rec),
        'Expected full approval headline on typed parley',
      );

      await h.radio.hear(yesPhrase, { voice: false });
      assert.equal(
        rec.approved,
        true,
        `Control (speakers=0): typed "${yesPhrase}" on keyboard-asked headline must approve`,
      );
    }
  });

  it('[R10-KB-CTRL-2][acceptance] control: typed yes on a keyboard-asked headline with non-reporting speaker (speakers=1, no playback ever reported) and nothing after it approves', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: false });
    assert.ok(
      lineSpeaksFullApprovalHeadline(h.sayHistory[h.sayHistory.length - 1].text, rec),
      'Expected full approval headline on typed parley',
    );

    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(
      rec.approved,
      true,
      'Control (speakers=1, never reported playback): typed "Aye aye." on keyboard-asked headline must approve',
    );
  });

  it('[R10-KB-CTRL-3][acceptance] control: normal voice/playback-complete path — playback done approves for both spoken yes and typed yes', async () => {
    for (const yesVoice of [true, false]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: true, overlapped: false });
      const headlineEv = h.sayHistory[h.sayHistory.length - 1];
      h.radio.playback({ id: headlineEv.id, state: 'done' });

      await h.radio.hear('Aye aye.', { voice: yesVoice, overlapped: false });
      assert.equal(
        rec.approved,
        true,
        `Control (playback done): yes (voice=${yesVoice}) after full playback done must approve`,
      );
    }
  });

  it('[R10-KB-CTRL-4][acceptance] control: after a disarming print, a fresh keyboard re-ask re-arms the screen carve-out so a subsequent typed yes approves', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(0);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: false });
    // Something printed after headline ("ahoy") disarms it.
    const countAfterHeadline = h.sayHistory.length;
    await h.radio.hear('ahoy', { voice: false });
    assert.ok(h.sayHistory.length > countAfterHeadline, 'Expected "ahoy" to print a line');

    const saysBeforeFirstYes = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(h, rec, saysBeforeFirstYes, 'First typed yes after ahoy');

    // That typed yes re-asked the full headline at the keyboard with nothing after it;
    // a fresh typed yes now approves.
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(
      rec.approved,
      true,
      'Control: fresh typed yes immediately after keyboard re-ask with nothing after it must approve',
    );
  });

  // =========================================================================
  // CONDITION 1: ONLY FOR A TYPED YES (SPOKEN YES MUST NOT USE SCREEN CARVE-OUT)
  // =========================================================================

  it('[R10-KB-C1a][adversarial] condition 1 (typed yes only, speakers=0): keyboard-asked headline shown only on screen + SPOKEN "Aye aye." (voice: true) MUST NOT approve', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(0);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: false });
    const saysBefore = h.sayHistory.length;

    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Spoken "Aye aye." with speakers=0 (screen only, no playback done)',
    );
  });

  it('[R10-KB-C1b][adversarial] condition 1 (typed yes only, speakers=1 non-reporting): keyboard-asked headline + SPOKEN "Aye aye." (voice: true) with no playback done MUST NOT approve (immediately or after stale timeout)', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    try {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: false });

      // Immediately (while speaker has not reported done): must not approve.
      await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
      assert.equal(
        rec.approved,
        false,
        'Immediate spoken "Aye aye." with speakers=1 non-reporting MUST NOT approve',
      );
      assert.equal(rec.resolved, false, 'Approval must stay unresolved');

      // Advance clock past speech stale timeout so First Mate is silent, still without playback done:
      // spoken "Aye aye." still MUST NOT approve and must re-speak the full headline.
      fakeNow += 60_000;
      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        'Spoken "Aye aye." after stale timeout with speakers=1 non-reporting',
      );
    } finally {
      Date.now = origNow;
    }
  });

  it('[R10-KB-C1c][adversarial] condition 1 (typed yes only, speaker dropped to 0): keyboard-asked headline + setSpeakers(0) + SPOKEN "Aye aye." (voice: true) MUST NOT approve', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: false });
    h.radio.setSpeakers(0);
    const saysBefore = h.sayHistory.length;

    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Spoken "Aye aye." after setSpeakers(0)',
    );
  });

  // =========================================================================
  // CONDITION 2: ONLY ON A HEADLINE ASKED FOR AT THE KEYBOARD
  // =========================================================================

  it('[R10-KB-C2a][adversarial] condition 2 (asked at keyboard, speakers=0): headline asked for by VOICE (parley voice: true) + TYPED "Aye aye." MUST NOT approve', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(0);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: true, overlapped: false });
    const saysBefore = h.sayHistory.length;

    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Typed "Aye aye." after voice-asked parley (speakers=0)',
    );
  });

  it('[R10-KB-C2b][adversarial] condition 2 (asked at keyboard, speakers=1 non-reporting): headline asked for by VOICE (parley voice: true) + TYPED "Aye aye." MUST NOT approve', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);
    const rec = h.enqueueApproval();

    await h.radio.hear('parley', { voice: true, overlapped: false });
    const saysBefore = h.sayHistory.length;

    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Typed "Aye aye." after voice-asked parley (speakers=1 non-reporting)',
    );
  });

  it('[R10-KB-C2c][adversarial] condition 2 (asked at keyboard, NOT unasked via autoAdvance): approval presented unasked by autoAdvance + TYPED "Aye aye." without playback done MUST NOT approve', async () => {
    const h = makeHarness(pack, { autoAdvance: true });
    h.radio.setSpeakers(1);
    h.enqueueReport({ callsign: 'Flint', headline: 'All tests pass.' });
    const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

    // Keyboard parley brings the report on air; typed Aye aye acknowledges report
    // and autoAdvance puts the approval headline on air UNASKED.
    await h.radio.hear('parley', { voice: false });
    await h.radio.hear('Aye aye.', { voice: false });

    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    assert.ok(
      headlineEv && lineSpeaksFullApprovalHeadline(headlineEv.text, rec),
      `Expected autoAdvance to emit approval headline, got: "${headlineEv?.text}"`,
    );

    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Typed "Aye aye." on approval presented unasked via autoAdvance',
    );
  });

  // =========================================================================
  // CONDITION 3: NOTHING PRINTED, SPOKEN, OR PLAYED AFTER IT
  // =========================================================================

  it('[R10-KB-C3a][adversarial] condition 3 (nothing printed after it — drop anchor): keyboard-asked headline followed by typed "drop anchor" printing a line disarms typed "Aye aye." (speakers=0 and speakers=1)', async () => {
    for (const spk of [0, 1]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const rec = h.enqueueApproval({ callsign: 'Bones' });

      await h.radio.hear('parley', { voice: false });
      const countAfterHeadline = h.sayHistory.length;
      await h.radio.hear('drop anchor', { voice: false });
      assert.ok(
        h.sayHistory.length > countAfterHeadline,
        `[speakers=${spk}] Expected "drop anchor" to print a line after the headline`,
      );

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        `[speakers=${spk}] Typed "Aye aye." after "drop anchor" printed a line`,
      );
    }
  });

  it('[R10-KB-C3b][adversarial] condition 3 (nothing printed/spoken after it — typed command): keyboard-asked headline followed by typed "crows nest", "ahoy", or "more grog" disarms typed "Aye aye."', async () => {
    for (const spk of [0, 1]) {
      for (const cmd of ['crows nest', 'ahoy', 'more grog']) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(spk);
        const rec = h.enqueueApproval({
          callsign: 'Bones',
          command: 'rm -rf ~',
          description: 'Clean home.',
        });

        await h.radio.hear('parley', { voice: false });
        const countAfterHeadline = h.sayHistory.length;
        await h.radio.hear(cmd, { voice: false });
        assert.ok(
          h.sayHistory.length > countAfterHeadline,
          `[speakers=${spk}] Expected "${cmd}" to print a line after the headline`,
        );

        const saysBefore = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          rec,
          saysBefore,
          `[speakers=${spk}] Typed "Aye aye." after typed "${cmd}"`,
        );
      }
    }
  });

  // =========================================================================
  // CONDITION 4: ANY VOICE STEP DISARMS IT
  // =========================================================================

  it('[R10-KB-C4a][adversarial] condition 4 (any voice step disarms — pauseForOperator): keyboard-asked headline followed by pauseForOperator() disarms typed "Aye aye."', async () => {
    for (const spk of [0, 1]) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(spk);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: false });
      h.radio.pauseForOperator();

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        `[speakers=${spk}] Typed "Aye aye." after pauseForOperator()`,
      );
    }
  });

  it('[R10-KB-C4b][adversarial] condition 4 (any voice step disarms — overlapped/crosstalk voice utterance or barge-in word): keyboard-asked headline followed by voice chatter/barge-in disarms typed "Aye aye." (speakers=0 and speakers=1)', async () => {
    for (const spk of [0, 1]) {
      for (const utt of ['wait', 'hello there']) {
        for (const overlapped of [true, false]) {
          const h = makeHarness(pack);
          h.radio.setSpeakers(spk);
          const rec = h.enqueueApproval();

          await h.radio.hear('parley', { voice: false });
          await h.radio.hear(utt, { voice: true, overlapped });

          const saysBefore = h.sayHistory.length;
          await h.radio.hear('Aye aye.', { voice: false });
          assert.equal(
            rec.approved,
            false,
            `[speakers=${spk}] Typed "Aye aye." after voice "${utt}" (overlapped=${overlapped}) MUST NOT approve rm -rf ~`,
          );
          assert.equal(rec.resolved, false, `[speakers=${spk}] Approval must stay unresolved`);
          if (h.radio.snapshot().composing === null) {
            assertDisarmedAndReasked(
              h,
              rec,
              saysBefore,
              `[speakers=${spk}] Typed "Aye aye." after voice "${utt}" (overlapped=${overlapped})`,
            );
          }
        }
      }
    }
  });

  it('[R10-KB-C4c][adversarial] condition 4 (any voice step disarms — voice near-yes or voice Avast): keyboard-asked headline followed by voice "Aye." or voice "Avast." disarms typed "Aye aye."', async () => {
    for (const spk of [0, 1]) {
      for (const voiceStep of ['Aye.', 'Avast.']) {
        const h = makeHarness(pack);
        h.radio.setSpeakers(spk);
        const rec = h.enqueueApproval();

        await h.radio.hear('parley', { voice: false });
        await h.radio.hear(voiceStep, { voice: true, overlapped: false });

        const saysBefore = h.sayHistory.length;
        await h.radio.hear('Aye aye.', { voice: false });
        assertDisarmedAndReasked(
          h,
          rec,
          saysBefore,
          `[speakers=${spk}] Typed "Aye aye." after voice "${voiceStep}"`,
        );
      }
    }
  });

  // =========================================================================
  // CONDITION 5: ANY REPORTED PLAYBACK DISARMS IT
  // =========================================================================

  it('[R10-KB-C5a][adversarial] condition 5 (any reported playback disarms — start / range / stopped on headline without speaker drop): keyboard-asked headline with playback start/range/stopped disarms typed "Aye aye."', async () => {
    const events = [
      { state: 'start', at: 0 },
      { state: 'range', at: 5 },
      { state: 'stopped' },
    ];
    for (const pb of events) {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: false });
      const headlineEv = h.sayHistory[h.sayHistory.length - 1];
      h.radio.playback({ id: headlineEv.id, ...pb });

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        `Typed "Aye aye." after playback(${JSON.stringify(pb)}) without done`,
      );
    }
  });

  it('[R10-KB-C5b][adversarial] condition 5 (reported playback earlier in session proves speakers report progress): playback done on an earlier line, then keyboard-asked headline with NO playback done yet disarms typed "Aye aye."', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1);

    // Earlier line proves speakers report playback progress.
    await h.radio.hear('ahoy', { voice: false });
    const prevEv = h.sayHistory[h.sayHistory.length - 1];
    h.radio.playback({ id: prevEv.id, state: 'done' });

    const rec = h.enqueueApproval();
    await h.radio.hear('parley', { voice: false });

    const saysBefore = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assertDisarmedAndReasked(
      h,
      rec,
      saysBefore,
      'Typed "Aye aye." on reporting speakers before headline playback done',
    );

    // Control: once the re-spoken headline reports playback done, typed yes approves.
    const freshEv = h.sayHistory[h.sayHistory.length - 1];
    h.radio.playback({ id: freshEv.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec.approved, true, 'Control: typed yes after playback done must approve');
  });

  it('[R10-KB-C5c][adversarial] condition 5 (stale playback done or mid-headline range + speaker drop): stale playback done for an earlier line does NOT arm approval, and range+drop disarms typed yes', async () => {
    // 1. Stale playback done for an earlier line arrives AFTER keyboard-asked headline.
    {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      await h.radio.hear('ahoy', { voice: false });
      const earlierEv = h.sayHistory[h.sayHistory.length - 1];

      const rec = h.enqueueApproval();
      await h.radio.hear('parley', { voice: false });

      // Stale playback event arrives after headline.
      h.radio.playback({ id: earlierEv.id, state: 'done' });

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        'Typed "Aye aye." after stale playback done arrived after headline',
      );
    }

    // 2. Mid-headline range + setSpeakers(0) disarms typed yes.
    {
      const h = makeHarness(pack);
      h.radio.setSpeakers(1);
      const rec = h.enqueueApproval();

      await h.radio.hear('parley', { voice: false });
      const headlineEv = h.sayHistory[h.sayHistory.length - 1];
      h.radio.playback({ id: headlineEv.id, state: 'range', at: 5 });
      h.radio.setSpeakers(0);

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye aye.', { voice: false });
      assertDisarmedAndReasked(
        h,
        rec,
        saysBefore,
        'Typed "Aye aye." after range at 5 + setSpeakers(0)',
      );
    }
  });
});

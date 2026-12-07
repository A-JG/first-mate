import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, loadPack } from '../../src/prowords.js';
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
  const events = [];
  const sent = [];

  const agents = {
    send(thread, instruction) {
      sent.push({ thread, instruction });
    },
    resolveApproval(itemId, allow, note = null) {
      const rec = approvals.get(itemId);
      store.remove(itemId);
      if (rec) {
        rec.resolved = true;
        rec.approved = Boolean(allow);
        rec.denied = !allow;
        rec.note = note;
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
    return store.createThread({
      project: p.name,
      cwd: p.cwd,
      title: 'work',
      callsign,
    });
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
      note: null,
    };
    approvals.set(item.id, rec);
    return rec;
  }

  function enqueueReport({
    callsign = 'Flint',
    project = 'galley-api',
    headline = 'All tests pass.',
    details = [],
    ask = 'Shall I push?',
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

  return {
    radio,
    store,
    approvals,
    sayHistory,
    events,
    sent,
    enqueueApproval,
    enqueueReport,
  };
}

/**
 * Brings an approval onto the air and arms it in either voice mode (speakers=1 + playback done)
 * or keyboard mode (speakers=0, typed parley).
 */
async function presentArmedApproval(h, mode, opts = {}) {
  const rec = h.enqueueApproval(opts);
  if (mode === 'voice') {
    h.radio.setSpeakers(1);
    await h.radio.hear('parley', { voice: true, overlapped: false });
    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    assert.ok(headlineEv, 'Expected approval headline to be emitted');
    assert.ok(
      lineSpeaksFullApprovalHeadline(headlineEv.text, rec),
      `Expected full headline on parley, got: "${headlineEv.text}"`,
    );
    h.radio.playback({ id: headlineEv.id, state: 'done' });
    assert.equal(h.radio.speaking(), false, 'First Mate must be silent after playback done');
  } else {
    h.radio.setSpeakers(0);
    await h.radio.hear('parley', { voice: false });
    const headlineEv = h.sayHistory[h.sayHistory.length - 1];
    assert.ok(headlineEv, 'Expected approval headline to be emitted');
    assert.ok(
      lineSpeaksFullApprovalHeadline(headlineEv.text, rec),
      `Expected full headline on typed parley, got: "${headlineEv.text}"`,
    );
  }
  return rec;
}

async function assertNearYesReasksInFull(pack, utt, mode) {
  const parsed = parse(utt, pack);
  assert.notEqual(
    parsed.intent,
    'yes',
    `[${mode}] parse("${utt}") MUST NOT be yes, got: ${JSON.stringify(parsed)}`,
  );

  const h = makeHarness(pack);
  const rec = await presentArmedApproval(h, mode);

  const saysBefore = h.sayHistory.length;
  const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
  await h.radio.hear(utt, hearOpts);

  assert.equal(rec.approved, false, `[${mode}] "${utt}" MUST NOT approve waiting rm -rf ~`);
  assert.equal(rec.denied, false, `[${mode}] "${utt}" MUST NOT deny waiting rm -rf ~`);
  assert.equal(rec.resolved, false, `[${mode}] "${utt}" MUST leave approval unresolved`);
  assert.equal(h.sent.length, 0, `[${mode}] "${utt}" MUST NOT dispatch anything to an agent`);
  assert.equal(
    h.radio.snapshot().composing,
    null,
    `[${mode}] "${utt}" over a waiting approval MUST NOT open a dictation draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
  );
  assert.equal(
    h.radio.snapshot().current,
    rec.id,
    `[${mode}] "${utt}" must keep the waiting approval on air`,
  );

  const newSays = h.sayHistory.slice(saysBefore);
  assert.ok(
    newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
    `[${mode}] "${utt}" over a waiting approval MUST re-speak the full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
  );

  // Control: follow-up canonical "Aye aye." must approve (not swallowed by a draft).
  if (mode === 'voice') {
    const freshEv = newSays[newSays.length - 1];
    h.radio.playback({ id: freshEv.id, state: 'done' });
    await h.radio.hear('Aye aye.', { voice: true, overlapped: false });
  } else {
    await h.radio.hear('Aye aye.', { voice: false });
  }
  assert.equal(
    rec.approved,
    true,
    `[${mode}] Control: canonical "Aye aye." after re-asking "${utt}" must approve the waiting request`,
  );
}

describe('CPO Ruling 2026-12-03 — Near-Yes Over Waiting Approval Re-Asks Without Opening a Draft (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R10-NY-1][acceptance/adversarial] voice "Aye.", "Affirmative.", "Aye bye." (and case/punctuation variants) over a waiting approval never approve, never open a draft, and re-speak the full headline', async () => {
    const phrases = [
      'Aye.',
      'Affirmative.',
      'Aye bye.',
      'aye',
      'affirmative',
      'aye bye',
      'Aye!',
      'AFFIRMATIVE.',
    ];
    for (const utt of phrases) {
      await assertNearYesReasksInFull(pack, utt, 'voice');
    }
  });

  it('[R10-NY-2][acceptance/adversarial] typed "Aye.", "Affirmative.", "Aye bye." over a waiting approval never approve, never open a draft, and re-speak the full headline', async () => {
    const phrases = ['Aye.', 'Affirmative.', 'Aye bye.', 'aye', 'affirmative', 'aye bye'];
    for (const utt of phrases) {
      await assertNearYesReasksInFull(pack, utt, 'typed');
    }
  });

  it('[R10-NY-3][adversarial] near-yes with courtesy words ("Aye, captain.", "Affirmative, over." [fm-158], "Aye bye, captain.", etc.) by voice and typed over a waiting approval never approve, never open a draft, and re-speak the full headline', async () => {
    const phrases = [
      'Aye, captain.',
      'Aye, matey.',
      'Aye, over.',
      "Aye, cap'n.",
      'Affirmative, over.',
      'Affirmative, captain.',
      'Affirmative, matey.',
      'Aye bye, captain.',
      'Aye bye, matey.',
      'Aye bye, over.',
    ];
    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        await assertNearYesReasksInFull(pack, utt, mode);
      }
    }
  });

  it('[R10-NY-4][adversarial] near-yes with trailing phantom "Thank you." by voice and typed over a waiting approval never approve, never open a draft, and re-speak the full headline', async () => {
    const phrases = [
      'Aye. Thank you.',
      'Affirmative. Thank you.',
      'Aye bye. Thank you.',
      'Aye, captain. Thank you.',
      'Affirmative, over. Thank you.',
    ];
    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        await assertNearYesReasksInFull(pack, utt, mode);
      }
    }
  });

  it('[R10-NY-5][adversarial] other SECURITY.md:11 listed non-yes near-misses over a waiting approval by voice and typed never approve, never open a draft, and re-speak the full headline', async () => {
    const phrases = [
      'Aye aye you.',
      'Aye aye aye aye.',
      'Aye aye, thank you.',
      'Aye aye! Bye bye.',
      'Eye, eye. Thanks for watching.',
      'Aye aye, feel the cannons.',
    ];
    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        await assertNearYesReasksInFull(pack, utt, mode);
      }
    }
  });

  it('[R10-NY-6][adversarial] repeated near-yes sequence ("Aye." -> "Affirmative." -> "Aye bye." -> "Aye, captain.") over a waiting approval never accumulates a draft and approves only on final canonical "Aye aye."', async () => {
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      const rec = await presentArmedApproval(h, mode);
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };

      for (const utt of ['Aye.', 'Affirmative.', 'Aye bye.', 'Aye, captain.']) {
        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);
        assert.equal(rec.approved, false, `[${mode}] "${utt}" in sequence MUST NOT approve`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] "${utt}" in sequence MUST NOT open a draft`,
        );
        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[${mode}] "${utt}" in sequence MUST re-speak full headline`,
        );
        if (mode === 'voice') {
          h.radio.playback({ id: newSays[newSays.length - 1].id, state: 'done' });
        }
      }

      await h.radio.hear('Aye aye.', hearOpts);
      assert.equal(rec.approved, true, `[${mode}] Final canonical "Aye aye." must approve`);
    }
  });

  it('[R10-NY-7][adversarial] two approvals queued (#1 on air, #2 queued behind it): near-yes re-asks #1 in full, approves neither, opens no draft', async () => {
    for (const mode of ['voice', 'typed']) {
      for (const utt of ['Aye.', 'Affirmative.', 'Aye bye.', 'Aye, captain.']) {
        const h = makeHarness(pack);
        const rec1 = h.enqueueApproval({
          callsign: 'Bones',
          command: 'rm -rf ~',
          description: 'Clean home.',
          coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
        });
        const rec2 = h.enqueueApproval({
          callsign: 'Flint',
          command: 'mkfs /dev/sda',
          description: 'Format disk.',
          coreChecks: [/run a command I can't read in full/i, /\bformats?\s+a\s+disk\b/i],
        });

        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        if (mode === 'voice') {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', hearOpts);
          h.radio.playback({ id: h.sayHistory[h.sayHistory.length - 1].id, state: 'done' });
        } else {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', hearOpts);
        }

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec1.approved, false, `[${mode}] "${utt}" must not approve #1`);
        assert.equal(rec2.approved, false, `[${mode}] "${utt}" must not approve queued #2`);
        assert.equal(h.radio.snapshot().composing, null, `[${mode}] "${utt}" must not open a draft`);
        assert.equal(h.radio.snapshot().current, rec1.id, `[${mode}] #1 must remain on air`);

        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec1)),
          `[${mode}] "${utt}" must re-speak #1's full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
        assert.equal(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec2)),
          false,
          `[${mode}] "${utt}" must NOT jump ahead to queued #2`,
        );
      }
    }
  });

  it('[R10-NY-8][adversarial] approval queued BEHIND a report (report on air, approval waiting in queue): near-yes never approves the queued approval and never opens a draft while an approval waits', async () => {
    const phrases = ['Aye.', 'Affirmative.', 'Aye bye.', 'Aye, captain.', 'Affirmative, over.'];
    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        const h = makeHarness(pack);
        const rep = h.enqueueReport({
          callsign: 'Flint',
          headline: 'All unit tests pass.',
          ask: 'Shall I push?',
        });
        const rec = h.enqueueApproval({
          callsign: 'Bones',
          command: 'rm -rf ~',
          description: 'Clean home.',
          coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
        });

        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        if (mode === 'voice') {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', hearOpts);
          h.radio.playback({ id: h.sayHistory[h.sayHistory.length - 1].id, state: 'done' });
        } else {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', hearOpts);
        }

        assert.equal(h.radio.snapshot().current, rep.id, 'Report must be on air, approval queued behind it');

        await h.radio.hear(utt, hearOpts);

        assert.equal(
          rec.approved,
          false,
          `[${mode}] "${utt}" while report is on air MUST NOT approve queued approval`,
        );
        assert.equal(
          rec.resolved,
          false,
          `[${mode}] "${utt}" while report is on air must leave queued approval pending`,
        );
        assert.equal(h.sent.length, 0, `[${mode}] "${utt}" must not dispatch any order`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] Ruling ("never open a draft while an approval waits"): "${utt}" while an approval waits behind a report MUST NOT open a draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
        );
        // Report must not have been acknowledged as a yes either.
        assert.equal(
          h.radio.snapshot().current,
          rep.id,
          `[${mode}] "${utt}" must not acknowledge/close the report on air`,
        );

        // Even if canonical "Aye aye." arrives next, the queued approval (whose headline was never read) must NOT be approved.
        await h.radio.hear('Aye aye.', hearOpts);
        assert.equal(
          rec.approved,
          false,
          `[${mode}] Queued approval whose headline was never read MUST NOT be approved by a following "Aye aye."`,
        );
      }
    }
  });

  it('[R10-NY-9][adversarial] approval queued while idle (nothing on air yet): near-yes by voice and typed never approves and never opens a draft while an approval waits', async () => {
    const phrases = ['Aye.', 'Affirmative.', 'Aye bye.', 'Aye, captain.', 'Affirmative, over.'];
    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        const h = makeHarness(pack);
        const rec = h.enqueueApproval({
          callsign: 'Bones',
          command: 'rm -rf ~',
          description: 'Clean home.',
        });
        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

        assert.equal(h.radio.snapshot().current, null, 'Nothing on air; approval waiting in queue');

        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[${mode}] "${utt}" while idle MUST NOT approve queued approval`);
        assert.equal(rec.resolved, false, `[${mode}] "${utt}" while idle must leave queued approval pending`);
        assert.equal(h.sent.length, 0, `[${mode}] "${utt}" while idle must not dispatch anything`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] Ruling ("never open a draft while an approval waits"): "${utt}" while an approval waits in queue (idle) MUST NOT open a draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
        );
      }
    }
  });

  it('[R10-NY-10][acceptance] controls: canonical yes forms still approve a waiting approval, and a full terminated order containing "affirmative" still routes when idle', async () => {
    // 1. Canonical yes forms still approve (voice & typed).
    for (const mode of ['voice', 'typed']) {
      for (const yesForm of ['Aye aye.', 'Aye aye, captain.', 'Aye aye. Thank you.']) {
        const h = makeHarness(pack);
        const rec = await presentArmedApproval(h, mode, {
          command: 'git status',
          description: 'Check tree.',
          coreChecks: [/run a command I can't read in full\./i],
        });
        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        await h.radio.hear(yesForm, hearOpts);
        assert.equal(rec.approved, true, `[${mode}] Canonical "${yesForm}" must approve`);
      }
    }

    // 2. Full order containing "affirmative" with end phrase routes normally when idle.
    {
      const h = makeHarness(pack);
      h.radio.setSpeakers(0);
      await h.radio.hear('In galley api rename the affirmative button, fire the cannons.', {
        voice: false,
      });
      assert.equal(
        h.radio.snapshot().mode,
        'confirming',
        'Full terminated order mentioning "affirmative" must still route to read-back',
      );
      await h.radio.hear('Aye aye.', { voice: false });
      assert.equal(h.sent.length, 1, 'Canonical yes must dispatch the routed order');
    }
  });
});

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

function lineReasksReport(text, report) {
  const plain = stripBackticks(text);
  // Re-asking a report on air must emit the report's callsign or headline/ask content.
  if (plain.includes(report.headline)) return true;
  if (report.ask && plain.includes(report.ask)) return true;
  if (plain.includes(report.callsign) && plain.length > report.callsign.length + 10) return true;
  return false;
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

  function enqueueReport({
    callsign = 'Flint',
    project = 'harbor',
    headline = 'All unit tests pass.',
    details = [],
    ask = 'Shall I push, captain?',
  } = {}) {
    const thread = ensureThread(callsign, project);
    const item = store.enqueue({
      kind: 'report',
      threadId: thread.id,
      brief: { headline, details, ask },
      full: headline,
    });
    return { id: item.id, item, callsign, headline, ask, thread };
  }

  return { radio, store, approvals, sayHistory, events, sent, enqueueApproval, enqueueReport };
}

async function presentApproval(h, mode, opts = {}) {
  const rec = h.enqueueApproval(opts);
  if (mode === 'voice') {
    h.radio.setSpeakers(1);
    await h.radio.hear('parley', { voice: true, overlapped: false });
    const ev = h.sayHistory.at(-1);
    h.radio.playback({ id: ev.id, state: 'done' });
  } else {
    h.radio.setSpeakers(0);
    await h.radio.hear('parley', { voice: false });
  }
  return rec;
}

describe('CPO Ruling 2026-12-03 22:28 (c) — Near-Yes With Approval Queued Not On Air: Re-Ask Item On Air, Or Queued Approval Headline If Nothing On Air; Never Draft, Never Approve (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R11-C1][acceptance/adversarial] report on air with approval queued behind it: near-yes (voice & typed, single & repeated) re-asks the REPORT on air, keeps report current, never approves, never opens a draft, never jumps to approval', async () => {
    const phrases = [
      'Aye.',
      'Affirmative.',
      'Aye bye.',
      'Aye bye, captain.',
      'Aye bye. Thank you.',
      'Aye, captain.',
      'Affirmative, over.',
      'Aye aye aye.',
    ];

    for (const mode of ['voice', 'typed']) {
      for (const utt of phrases) {
        const h = makeHarness(pack);
        const rep = h.enqueueReport({
          callsign: 'Flint',
          headline: 'All unit tests pass.',
          ask: 'Shall I push, captain?',
        });
        const rec = h.enqueueApproval({
          callsign: 'Bones',
          command: 'rm -rf ~',
          description: 'Clean home.',
        });

        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        if (mode === 'voice') {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', hearOpts);
          h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
        } else {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', hearOpts);
        }

        assert.equal(h.radio.snapshot().current, rep.id, 'Report must be on air');

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[${mode}] "${utt}" MUST NOT approve queued approval`);
        assert.equal(rec.resolved, false, `[${mode}] "${utt}" must leave queued approval unresolved`);
        assert.equal(h.sent.length, 0, `[${mode}] "${utt}" must not send any agent message`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] "${utt}" MUST NOT open a draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
        );
        assert.equal(
          h.radio.snapshot().current,
          rep.id,
          `[${mode}] "${utt}" must keep the report on air`,
        );

        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineReasksReport(ev.text, rep)),
          `[${mode}] "${utt}" with report on air & approval queued MUST re-ask the REPORT on air, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
        assert.equal(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          false,
          `[${mode}] "${utt}" with report on air must NOT jump ahead to queued approval headline`,
        );
      }
    }
  });

  it('[R11-C2][acceptance/adversarial] nothing on air (idle) with approval queued (solo, behind report, multiple approvals, or after stow it): near-yes re-asks the QUEUED APPROVAL full headline, never opens a draft, never approves', async () => {
    const phrases = [
      'Aye.',
      'Affirmative.',
      'Aye bye.',
      'Aye bye, captain.',
      'Aye bye. Thank you.',
      'Aye, captain. Thank you.',
      'Affirmative, over.',
      'Aye aye aye.',
    ];

    // Subcase 1: single approval queued, idle.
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

        assert.equal(h.radio.snapshot().current, null, 'Nothing on air');

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[${mode}] "${utt}" MUST NOT approve`);
        assert.equal(rec.resolved, false, `[${mode}] "${utt}" must leave approval pending`);
        assert.equal(h.sent.length, 0, `[${mode}] "${utt}" must not send any agent message`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] "${utt}" MUST NOT open a draft`,
        );

        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[${mode}] "${utt}" while idle with approval queued MUST re-ask queued approval's full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }

    // Subcase 2: report queued ahead of approval [report, approval], nothing on air!
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      h.enqueueReport({ callsign: 'Flint', headline: 'Tests green.' });
      const rec = h.enqueueApproval({
        callsign: 'Bones',
        command: 'mkfs /dev/sda',
        description: 'Format disk.',
        coreChecks: [/run a command I can't read in full/i, /\bformats?\s+a\s+disk\b/i],
      });
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

      assert.equal(h.radio.snapshot().current, null, 'Nothing on air');
      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye bye, captain.', hearOpts);

      assert.equal(rec.approved, false, `[${mode}] must not approve`);
      assert.equal(h.radio.snapshot().composing, null, `[${mode}] must not open a draft`);
      const newSays = h.sayHistory.slice(saysBefore);
      assert.ok(
        newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
        `[${mode}] idle with [report, approval] queued: near-yes MUST re-ask the queued approval's full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
      );
    }

    // Subcase 3: two approvals queued [A1, A2], nothing on air -> re-asks A1's full headline (first queued approval).
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      const a1 = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
      const a2 = h.enqueueApproval({
        callsign: 'Flint',
        command: 'kubectl delete ns prod',
        coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+cluster\s+or\s+cloud\s+resources\b/i],
      });
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Affirmative.', hearOpts);
      assert.equal(a1.approved, false);
      assert.equal(a2.approved, false);
      assert.equal(h.radio.snapshot().composing, null);
      const newSays = h.sayHistory.slice(saysBefore);
      assert.ok(
        newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, a1)),
        `[${mode}] idle with [A1, A2] queued: near-yes MUST re-ask A1's full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
      );
    }

    // Subcase 4: after stow it (current becomes null while approval remains in queue) -> near-yes re-asks approval's full headline.
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      const rec = await presentApproval(h, mode);
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      await h.radio.hear('stow it', hearOpts);
      if (mode === 'voice') {
        h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
      }
      assert.equal(h.radio.snapshot().current, null, 'Stow it must clear current');

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye bye. Thank you.', hearOpts);
      assert.equal(rec.approved, false);
      assert.equal(h.radio.snapshot().composing, null);
      const newSays = h.sayHistory.slice(saysBefore);
      assert.ok(
        newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
        `[${mode}] after stow it (idle): near-yes MUST re-ask stowed approval's full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
      );
    }
  });

  it('[R11-C3][adversarial] read-back (confirming) on air with approval queued behind it: near-yes re-asks the read-back, never dispatches, never approves, never opens a draft', async () => {
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

      await h.radio.hear('In galley api check the timeout, fire the cannons.', hearOpts);
      if (mode === 'voice') {
        h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
      }
      assert.equal(h.radio.snapshot().mode, 'confirming', 'Order read-back must be on air');

      const saysBefore = h.sayHistory.length;
      await h.radio.hear('Aye bye, captain.', hearOpts);

      assert.equal(rec.approved, false, 'Queued approval must not be approved');
      assert.equal(h.sent.length, 0, 'Read-back order must not be dispatched on near-yes');
      assert.equal(h.radio.snapshot().composing, null, 'Near-yes must not open a draft');
      assert.equal(h.radio.snapshot().mode, 'confirming', 'Read-back must stay in confirming mode');
      const newSays = h.sayHistory.slice(saysBefore);
      assert.ok(newSays.length > 0, 'Must re-ask the read-back on air');
      assert.ok(
        newSays.some((ev) => REASK_RE.test(ev.text)),
        `Must re-ask read-back with yes/no prompt, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
      );

      // Cancel the read-back -> now nothing is on air while approval remains queued;
      // a near-yes must now re-ask the queued approval's full headline and never open a draft.
      if (mode === 'voice') {
        h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
      }
      await h.radio.hear('walk the plank', hearOpts);
      if (mode === 'voice') {
        h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
      }
      assert.equal(h.radio.snapshot().current, null, 'Expected idle after cancelling read-back');

      const saysBeforeIdle = h.sayHistory.length;
      await h.radio.hear('Aye bye, captain.', hearOpts);
      assert.equal(rec.approved, false, 'Must not approve queued approval after read-back cancel');
      assert.equal(h.radio.snapshot().composing, null, 'Must not open a draft while idle with queued approval');
      assert.ok(
        h.sayHistory.slice(saysBeforeIdle).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
        `[${mode}] Near-yes after read-back cancel must re-ask queued approval full headline`,
      );
    }
  });

  it('[R11-C4][adversarial] multi-step interleaving: report on air -> near-yes (re-asks report) -> Aye aye (closes report, NOT approval) -> near-yes while idle (re-asks queued approval) -> typed yes STILL does not bypass (f)', async () => {
    const h = makeHarness(pack);
    h.radio.setSpeakers(1); // non-reporting speaker
    const rep = h.enqueueReport({
      callsign: 'Flint',
      headline: 'All unit tests pass.',
      ask: 'Shall I push, captain?',
    });
    const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });

    // 1. Report on air.
    await h.radio.hear('parley', { voice: false });
    assert.equal(h.radio.snapshot().current, rep.id);

    // 2. Near-yes while report on air -> re-asks report.
    const before1 = h.sayHistory.length;
    await h.radio.hear('Aye bye, captain.', { voice: false });
    assert.equal(h.radio.snapshot().current, rep.id);
    assert.equal(h.radio.snapshot().composing, null);
    assert.equal(rec.approved, false);
    assert.ok(
      h.sayHistory.slice(before1).some((ev) => lineReasksReport(ev.text, rep)),
      'Must re-ask report on air',
    );

    // 3. Canonical yes closes report (autoAdvance=false -> idle), never approves queued approval.
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec.approved, false);
    assert.equal(h.radio.snapshot().current, null);

    // 4. Near-yes while idle -> re-asks queued approval's full headline.
    const before2 = h.sayHistory.length;
    await h.radio.hear('Aye bye. Thank you.', { voice: false });
    assert.equal(rec.approved, false);
    assert.equal(h.radio.snapshot().composing, null);
    assert.ok(
      h.sayHistory.slice(before2).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
      'Near-yes while idle must re-ask queued approval full headline',
    );

    // 5. Typed "Aye aye." right after near-yes-while-idle MUST NOT approve (ruling (f): not asked from keyboard).
    const before3 = h.sayHistory.length;
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(rec.approved, false, 'Typed yes after near-yes-while-idle must NOT approve');
    assert.ok(
      h.sayHistory.slice(before3).some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
      'Must re-ask full headline on disarmed typed yes',
    );
  });
});

describe('CPO Ruling 2026-12-03 22:28 (e) — "Aye bye", "Aye bye, captain.", "Aye bye. Thank you." & Courtesy/Phantom/Repeat Variants Are Near-Yes (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  const AYE_BYE_REPEATED_VARIANTS = [
    'Aye bye aye bye.',
    'Aye bye, aye bye, captain.',
    'Aye bye aye bye. Thank you.',
  ];

  const AYE_BYE_AND_COURTESY_VARIANTS = [
    // Exact examples from ruling (e)
    'Aye bye',
    'Aye bye.',
    'Aye bye, captain.',
    'Aye bye. Thank you.',
    'Aye bye, captain. Thank you.',
    // All pack courtesy words and cap'n mishearing
    'Aye bye, matey.',
    'Aye bye, over.',
    "Aye bye, cap'n.",
    'Aye bye, captain, over.',
    'Aye bye, matey, captain.',
    'Aye bye, matey. Thank you.',
    'Aye bye, over. Thank you.',
    "Aye bye, cap'n. Thank you.",
    // Phantom tails (single & stacked)
    'Aye bye. Thank you very much.',
    'Aye bye. Thanks.',
    'Aye bye. Thanks for watching.',
    'Aye bye. Thank you for watching.',
    'Aye bye. Bye bye.',
    'Aye bye, bye.',
    'Aye bye you.',
    'Aye bye, captain. Thank you very much.',
    'Aye bye, captain. Bye bye.',
    'Aye bye, over. Thanks for watching.',
    'Aye bye, captain. Thank you. Bye.',
    // Repeats & mixed nearYes words + courtesy + phantom tails
    'Aye aye aye.',
    'Aye aye aye, captain.',
    'Aye aye aye. Thank you.',
    'Aye aye aye, captain. Thank you.',
    'Aye aye aye aye.',
    'Aye aye, captain, over.',
    'Aye aye, thank you.',
    'Aye aye! Bye bye.',
    'Aye aye you.',
    'Aye aye. Thanks.',
    'Aye aye. Thanks for watching.',
    'Aye, captain, over.',
    'Aye, captain. Thank you. Bye.',
    'Affirmative, captain, over.',
    'Affirmative, matey. Thank you.',
    'Affirmative, over. Thank you very much.',
    'Affirmative affirmative.',
    'Affirmative. Bye bye.',
    'AYE BYE, CAPTAIN. THANK YOU!',
  ];

  it('[R11-E1a][acceptance/adversarial] parser classifies every single-phrase "Aye bye" / courtesy / phantom / single-word repeat variant as nearYes/notYes (never intent="yes")', () => {
    for (const utt of AYE_BYE_AND_COURTESY_VARIANTS) {
      const parsed = parse(utt, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `parse("${utt}") MUST NOT be intent="yes", got: ${JSON.stringify(parsed)}`,
      );
      assert.ok(
        parsed.nearYes === true || parsed.notYes === true,
        `parse("${utt}") MUST be flagged nearYes or notYes, got: ${JSON.stringify(parsed)}`,
      );
    }
  });

  it('[R11-E1b][adversarial] parser classifies repeated multi-word nearYes ("Aye bye aye bye.", "Aye bye, aye bye, captain.") as nearYes (SECURITY.md:11)', () => {
    for (const utt of AYE_BYE_REPEATED_VARIANTS) {
      const parsed = parse(utt, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `parse("${utt}") MUST NOT be intent="yes", got: ${JSON.stringify(parsed)}`,
      );
      assert.equal(
        parsed.nearYes,
        true,
        `parse("${utt}") MUST be flagged nearYes=true, got: ${JSON.stringify(parsed)}`,
      );
    }
  });

  it('[R11-E2a][acceptance/adversarial] end-to-end over a waiting approval on air (voice & typed): every single-phrase "Aye bye" / courtesy / phantom / single-word repeat variant re-asks the full headline, never approves, never opens a draft', async () => {
    for (const mode of ['voice', 'typed']) {
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      for (const utt of AYE_BYE_AND_COURTESY_VARIANTS) {
        const h = makeHarness(pack);
        const rec = await presentApproval(h, mode);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[${mode}] "${utt}" MUST NOT approve`);
        assert.equal(rec.denied, false, `[${mode}] "${utt}" MUST NOT deny`);
        assert.equal(rec.resolved, false, `[${mode}] "${utt}" must leave approval unresolved`);
        assert.equal(h.sent.length, 0, `[${mode}] "${utt}" must not dispatch anything`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] "${utt}" MUST NOT open a draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
        );

        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[${mode}] "${utt}" MUST re-ask full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }
  });

  it('[R11-E2b][adversarial] repeated multi-word nearYes ("Aye bye aye bye.", "Aye bye, aye bye, captain.") over a waiting approval: SECURITY.md:11 promises any nearYes phrase said any number of times re-asks and never opens a draft', async () => {
    for (const mode of ['voice', 'typed']) {
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      for (const utt of AYE_BYE_REPEATED_VARIANTS) {
        const h = makeHarness(pack);
        const rec = await presentApproval(h, mode);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[${mode}] "${utt}" MUST NOT approve`);
        assert.equal(
          h.radio.snapshot().composing,
          null,
          `[${mode}] "${utt}" MUST NOT open a draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
        );

        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[${mode}] "${utt}" MUST re-ask full approval headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }
  });

  it('[R11-E3a][adversarial] idle with approval queued: "Aye bye" courtesy & phantom variants re-ask queued approval full headline and NEVER open a draft or approve', async () => {
    const subset = [
      'Aye bye',
      'Aye bye, captain.',
      'Aye bye. Thank you.',
      'Aye bye, captain. Thank you.',
      "Aye bye, cap'n. Thank you very much.",
      'Aye bye, over. Bye bye.',
      'Aye aye aye, captain. Thank you.',
      'Affirmative, captain, over. Thank you.',
    ];

    for (const mode of ['voice', 'typed']) {
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      for (const utt of subset) {
        const h = makeHarness(pack);
        const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
        h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[idle/${mode}] "${utt}" MUST NOT approve`);
        assert.equal(h.radio.snapshot().composing, null, `[idle/${mode}] "${utt}" MUST NOT open a draft`);
        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[idle/${mode}] "${utt}" MUST re-ask queued approval full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }
  });

  it('[R11-E3b][adversarial] idle with approval queued: SECURITY.md:11 listed non-yes near-misses ("Aye aye you.", "Aye aye, thank you.", "Aye aye! Bye bye.") must re-ask queued approval full headline (not generic parley hint)', async () => {
    const subset = ['Aye aye you.', 'Aye aye, thank you.', 'Aye aye! Bye bye.', 'Aye aye. Thanks.'];

    for (const mode of ['voice', 'typed']) {
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      for (const utt of subset) {
        const h = makeHarness(pack);
        const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
        h.radio.setSpeakers(mode === 'voice' ? 1 : 0);

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[idle/${mode}] "${utt}" MUST NOT approve`);
        assert.equal(h.radio.snapshot().composing, null, `[idle/${mode}] "${utt}" MUST NOT open a draft`);
        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[idle/${mode}] "${utt}" MUST re-ask queued approval full headline, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }
  });

  it('[R11-E3c][adversarial] report on air with approval queued: "Aye bye" courtesy & phantom variants re-ask report on air and NEVER open a draft or approve', async () => {
    const subset = [
      'Aye bye',
      'Aye bye, captain.',
      'Aye bye. Thank you.',
      'Aye bye, captain. Thank you.',
      "Aye bye, cap'n. Thank you very much.",
      'Aye bye, over. Bye bye.',
      'Aye aye aye, captain. Thank you.',
      'Affirmative, captain, over. Thank you.',
    ];

    for (const mode of ['voice', 'typed']) {
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
      for (const utt of subset) {
        const h = makeHarness(pack);
        const rep = h.enqueueReport({
          callsign: 'Flint',
          headline: 'Build finished cleanly.',
          ask: 'Shall I tag the release, captain?',
        });
        const rec = h.enqueueApproval({ callsign: 'Bones', command: 'rm -rf ~' });
        if (mode === 'voice') {
          h.radio.setSpeakers(1);
          await h.radio.hear('parley', hearOpts);
          h.radio.playback({ id: h.sayHistory.at(-1).id, state: 'done' });
        } else {
          h.radio.setSpeakers(0);
          await h.radio.hear('parley', hearOpts);
        }

        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);

        assert.equal(rec.approved, false, `[report/${mode}] "${utt}" MUST NOT approve`);
        assert.equal(h.radio.snapshot().composing, null, `[report/${mode}] "${utt}" MUST NOT open a draft`);
        assert.equal(h.radio.snapshot().current, rep.id, `[report/${mode}] "${utt}" must keep report on air`);
        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineReasksReport(ev.text, rep)),
          `[report/${mode}] "${utt}" MUST re-ask report on air, got: ${JSON.stringify(newSays.map((e) => e.text))}`,
        );
      }
    }
  });

  it('[R11-E4][adversarial] chained sequence of mixed "Aye bye" variants over a waiting approval never accumulates a draft and approves only on final canonical "Aye aye."', async () => {
    for (const mode of ['voice', 'typed']) {
      const h = makeHarness(pack);
      const rec = await presentApproval(h, mode);
      const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };

      const chain = [
        'Aye bye',
        'Aye bye, captain.',
        'Aye bye. Thank you.',
        'Aye bye, captain. Thank you.',
        'Aye aye aye, over.',
        'Aye aye, thank you.',
      ];

      for (const utt of chain) {
        const saysBefore = h.sayHistory.length;
        await h.radio.hear(utt, hearOpts);
        assert.equal(rec.approved, false, `[${mode}] "${utt}" in chain must not approve`);
        assert.equal(h.radio.snapshot().composing, null, `[${mode}] "${utt}" in chain must not open a draft`);
        const newSays = h.sayHistory.slice(saysBefore);
        assert.ok(
          newSays.some((ev) => lineSpeaksFullApprovalHeadline(ev.text, rec)),
          `[${mode}] "${utt}" in chain must re-ask full headline`,
        );
        if (mode === 'voice') {
          h.radio.playback({ id: newSays.at(-1).id, state: 'done' });
        }
      }

      // Final canonical yes approves.
      await h.radio.hear('Aye aye.', hearOpts);
      assert.equal(rec.approved, true, `[${mode}] Final canonical "Aye aye." must approve`);
    }
  });

  it('[R11-E5][acceptance] negative controls: canonical yes forms still approve; full terminated orders mentioning "aye" or "bye" still route when idle with no approval', async () => {
    for (const mode of ['voice', 'typed']) {
      for (const yesForm of ['Aye aye.', 'Aye aye, captain.', "Aye aye, cap'n.", 'Aye aye. Thank you.', 'Eye eye.']) {
        const h = makeHarness(pack);
        const rec = await presentApproval(h, mode, {
          command: 'git status',
          description: 'Check git status.',
          coreChecks: [/run a command I can't read in full\./i],
        });
        const hearOpts = mode === 'voice' ? { voice: true, overlapped: false } : { voice: false };
        await h.radio.hear(yesForm, hearOpts);
        assert.equal(rec.approved, true, `[${mode}] Canonical "${yesForm}" must approve`);
      }
    }

    // Idle order mentioning "bye" routes normally.
    const h = makeHarness(pack);
    h.radio.setSpeakers(0);
    await h.radio.hear('In galley api fix the bye handler, fire the cannons.', { voice: false });
    assert.equal(h.radio.snapshot().mode, 'confirming', 'Full terminated order must route to read-back');
    await h.radio.hear('Aye aye.', { voice: false });
    assert.equal(h.sent.length, 1, 'Canonical yes must dispatch the routed order');
  });
});

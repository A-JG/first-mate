import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

function makeRadioHarness({
  pack,
  config = { vary: false },
  projects = [
    { name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' },
    { name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' },
  ],
} = {}) {
  const spoken = [];
  const sent = [];
  const events = [];
  const approvalMap = new Map();
  const resolveCalls = [];

  const store = new Store({
    file: null,
    callsigns: pack.callsigns,
    crew: pack.crew ?? [],
  });

  const agents = {
    send(thread, instruction) {
      sent.push({ thread, instruction });
    },
    resolveApproval(itemId, allow, note = null) {
      resolveCalls.push({ itemId, allow, note });
      const rec = approvalMap.get(itemId);
      approvalMap.delete(itemId);
      store.remove(itemId);
      if (rec) {
        rec.decision = allow ? 'allow' : 'deny';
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

  const sort = async () => ({ kind: 'reply', why: 'reply to current item' });

  const radio = new Radio({
    store,
    agents,
    route,
    sort,
    projects: () => projects,
    sessions: () => [],
    pack,
    out: (ev) => {
      events.push(ev);
      if (ev.type === 'say') spoken.push(ev.text);
    },
    config,
  });

  function ensureThread({ callsign, project }) {
    const existing = store.byCallsign(callsign);
    if (existing) return existing;
    const p = projects.find((x) => x.name === project) ?? { name: project, cwd: `/tmp/${project}` };
    return store.createThread({
      project: p.name,
      cwd: p.cwd,
      title: 'active work',
      callsign,
    });
  }

  async function pushApproval({
    callsign = 'Kraken',
    project = 'galley-api',
    toolName = 'Bash',
    input = { command: 'rm -rf ~', description: 'Clean workspace' },
    notify = false,
  } = {}) {
    const thread = ensureThread({ callsign, project });
    const described = describeRequest(toolName, input, { pack });
    const item = store.enqueue({
      kind: 'approval',
      threadId: thread.id,
      brief: {
        headline: described.summary,
        details: described.details ?? [],
        ask: null,
        ...(described.more ? { more: true } : {}),
      },
      toolName,
    });
    const record = {
      id: item.id,
      thread,
      decision: null,
      approved: false,
      denied: false,
      note: null,
    };
    approvalMap.set(item.id, record);
    if (notify) await radio.notify(item);
    return record;
  }

  async function pushReport({
    callsign = 'Flint',
    project = 'galley-api',
    headline = 'Job done. All tests pass.',
    details = ['Updated login handler.'],
    ask = 'Shall I commit it, captain?',
    notify = false,
  } = {}) {
    const thread = ensureThread({ callsign, project });
    const item = store.enqueue({
      kind: 'report',
      threadId: thread.id,
      brief: { headline, details, ask },
      full: headline,
    });
    if (notify) await radio.notify(item);
    return { item, thread };
  }

  return {
    radio,
    store,
    spoken,
    sent,
    events,
    resolveCalls,
    pushApproval,
    pushReport,
  };
}

describe('PO Rulings R15 & R18 — Denial With Reason & AutoAdvance Approval Safety (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // R15: Denial takes effect at once; reason is read back and reaches agent
  //      only on "aye aye"; "walk the plank" drops it; near-miss never cuts it
  // =========================================================================

  it('[R15][acceptance] bare denial denies immediately with no read-back and nothing sent', async () => {
    for (const denial of ['walk the plank', 'belay that', 'negative']) {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean folder' },
      });
      await h.radio.hear('parley');
      await h.radio.hear(denial);

      assert.equal(rec.denied, true, `Bare "${denial}" must deny immediately`);
      assert.equal(rec.approved, false);
      assert.equal(h.sent.length, 0, `Bare "${denial}" must not send any follow-up`);
      assert.notEqual(
        h.radio.snapshot().mode,
        'confirming',
        `Bare "${denial}" should not enter read-back confirmation`,
      );
    }
  });

  it('[R15][acceptance] "Negative, push it straight to main instead, fire the cannons" denies at once, reads back the reason, and sends it ONLY on "aye aye"', async () => {
    const h = makeRadioHarness({ pack });
    const rec = await h.pushApproval({
      callsign: 'Kraken',
      project: 'galley-api',
      input: { command: 'git push --force origin feature', description: 'Force push branch' },
    });
    await h.radio.hear('parley');
    const spokenBefore = h.spoken.length;

    await h.radio.hear('Negative, push it straight to main instead, fire the cannons');

    // 1. Denial takes effect AT ONCE
    assert.equal(rec.denied, true, 'Approval MUST be denied at once upon hearing "Negative, ..."');
    assert.equal(rec.approved, false, 'Approval MUST NOT be approved');

    // 2. Unconfirmed reason MUST NOT reach the agent yet (neither via resolveApproval note nor via send)
    assert.doesNotMatch(
      String(rec.note ?? ''),
      /push it straight to main instead/i,
      `Unconfirmed denial reason leaked to agent via resolveApproval note before "aye aye": "${rec.note}"`,
    );
    assert.equal(
      h.sent.length,
      0,
      `Unconfirmed denial reason MUST NOT be sent to agent before "aye aye", got: ${JSON.stringify(h.sent)}`,
    );

    // 3. Reason is read back and waits in confirming mode
    assert.equal(
      h.radio.snapshot().mode,
      'confirming',
      `Expected confirming/read-back mode for denial reason, got: ${h.radio.snapshot().mode}`,
    );
    const readback = h.spoken.slice(spokenBefore).join(' ');
    assert.match(
      readback,
      /push it straight to main instead/i,
      `Read-back must repeat the denial reason, got: "${readback}"`,
    );
    assert.match(
      readback,
      /aye aye/i,
      `Read-back must prompt for "aye aye", got: "${readback}"`,
    );

    // 4. Only on "aye aye" does the reason reach the agent
    await h.radio.hear('aye aye');
    assert.equal(h.sent.length, 1, 'After "aye aye", the denial reason MUST reach the agent');
    assert.equal(h.sent[0].thread.callsign, 'Kraken', 'Denial reason must go to the denied agent thread');
    assert.match(
      h.sent[0].instruction,
      /push it straight to main instead/i,
      `Agent instruction must carry the confirmed reason, got: "${h.sent[0].instruction}"`,
    );
    assert.equal(rec.denied, true, 'Approval must remain denied after confirming the reason');
  });

  it('[R15][acceptance] "Belay that, ..." and "Walk the plank, ..." with a reason also deny at once and gate the reason behind read-back + "aye aye"', async () => {
    for (const [label, utt, expectedRe] of [
      ['Belay that', 'Belay that, use yarn instead, fire the cannons', /use yarn instead/i],
      ['Walk the plank', 'Walk the plank, run unit tests only, fire the cannons', /run unit tests only/i],
    ]) {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'npm install', description: 'Install deps' },
      });
      await h.radio.hear('parley');
      const spokenBefore = h.spoken.length;

      await h.radio.hear(utt);

      assert.equal(rec.denied, true, `[${label}] Denial must take effect at once`);
      assert.doesNotMatch(String(rec.note ?? ''), expectedRe, `[${label}] Reason must not leak in resolveApproval note`);
      assert.equal(h.sent.length, 0, `[${label}] Reason must not send before "aye aye"`);
      assert.equal(h.radio.snapshot().mode, 'confirming', `[${label}] Must enter confirming read-back`);
      assert.match(h.spoken.slice(spokenBefore).join(' '), expectedRe, `[${label}] Read-back must include reason`);

      await h.radio.hear('aye aye');
      assert.equal(h.sent.length, 1, `[${label}] Confirmed reason must reach agent on "aye aye"`);
      assert.match(h.sent[0].instruction, expectedRe, `[${label}] Sent instruction must include reason`);
    }
  });

  it('[R15][acceptance] "walk the plank" during denial-reason read-back drops the reason while keeping the denial', async () => {
    const h = makeRadioHarness({ pack });
    const rec = await h.pushApproval({
      input: { command: 'rm -rf ~', description: 'Clean home' },
    });
    await h.radio.hear('parley');

    await h.radio.hear('Negative, push it straight to main instead, fire the cannons');
    assert.equal(rec.denied, true, 'Denial must already have taken effect');
    assert.equal(h.sent.length, 0);
    assert.equal(h.radio.snapshot().mode, 'confirming');

    await h.radio.hear('walk the plank');
    assert.equal(rec.denied, true, 'Denial must stay denied after dropping reason');
    assert.equal(h.sent.length, 0, '"walk the plank" must drop the reason without sending');
    assert.doesNotMatch(String(rec.note ?? ''), /push it straight to main instead/i);
    assert.notEqual(h.radio.snapshot().mode, 'confirming', 'Confirming mode must clear after "walk the plank"');

    // A later "aye aye" must not resurrect the dropped reason
    await h.radio.hear('aye aye');
    assert.equal(h.sent.length, 0, 'Dropped reason must never send on a later "aye aye"');
  });

  it('[R15][adversarial] non-yes replies ("yes", "sounds good") during denial-reason read-back never send the reason', async () => {
    for (const nonYes of ['yes', 'sounds good', 'Aye.']) {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      await h.radio.hear('Negative, push it straight to main instead, fire the cannons');
      assert.equal(rec.denied, true);
      assert.equal(h.sent.length, 0);

      await h.radio.hear(nonYes);
      assert.equal(
        h.sent.length,
        0,
        `Non-yes "${nonYes}" MUST NOT send the pending denial reason`,
      );
      assert.equal(
        h.radio.snapshot().mode,
        'confirming',
        `Expected confirming mode to remain active after "${nonYes}"`,
      );
    }
  });

  it('[R15][adversarial] denial with reason split across chunks denies at once on the first chunk without waiting for the end phrase', async () => {
    const h = makeRadioHarness({ pack });
    const rec = await h.pushApproval({
      input: { command: 'rm -rf ~', description: 'Clean home' },
    });
    await h.radio.hear('parley');

    await h.radio.hear('Negative, push it straight to main instead');
    assert.equal(rec.denied, true, 'Denial MUST take effect at once even before the end phrase arrives');
    assert.equal(h.sent.length, 0, 'Reason must not reach agent before read-back + "aye aye"');
    assert.doesNotMatch(String(rec.note ?? ''), /push it straight to main instead/i);

    if (h.radio.snapshot().mode !== 'confirming') {
      await h.radio.hear('fire the cannons');
    }
    assert.equal(h.radio.snapshot().mode, 'confirming', 'Reason must enter confirming read-back');
    assert.equal(h.sent.length, 0, 'Still must not send before "aye aye"');

    await h.radio.hear('aye aye');
    assert.equal(h.sent.length, 1, 'Reason must reach agent after "aye aye"');
    assert.match(h.sent[0].instruction, /push it straight to main instead/i);
  });

  it('[R15][adversarial] a near-miss end phrase NEVER cuts the denial reason (both alone and before the real end phrase)', async () => {
    // Case A: near-miss followed by real end phrase in one utterance
    {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      const spokenBefore = h.spoken.length;

      await h.radio.hear('Negative, make the pirates fight the cannons, fire the cannons');

      assert.equal(rec.denied, true, 'Denial must take effect at once');
      assert.equal(h.sent.length, 0, 'Must wait for "aye aye" before sending');
      assert.equal(h.radio.snapshot().mode, 'confirming');
      const readback = h.spoken.slice(spokenBefore).join(' ');
      assert.match(
        readback,
        /fight the cannons/i,
        `Near-miss "fight the cannons" was cut from read-back: "${readback}"`,
      );

      await h.radio.hear('aye aye');
      assert.equal(h.sent.length, 1);
      assert.match(
        h.sent[0].instruction,
        /make the pirates fight the cannons/i,
        `Near-miss "fight the cannons" was cut from sent reason: "${h.sent[0].instruction}"`,
      );
    }

    // Case B: denial reason ending in a near-miss end phrase WITHOUT a real end phrase
    for (const [label, utt, mustKeepRe] of [
      ['fight the cannons', 'Negative, make the pirates fight the cannons', /fight the cannons/i],
      ['five the cannons', 'Belay that, show five the cannons', /five the cannons/i],
      ['fiyah the cannons', 'Negative, keep fiyah the cannons', /fiyah the cannons/i],
    ]) {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      const spokenBefore = h.spoken.length;

      await h.radio.hear(utt);

      assert.equal(rec.denied, true, `[${label}] Denial must take effect at once`);
      assert.equal(h.sent.length, 0, `[${label}] Must not send before "aye aye"`);
      assert.doesNotMatch(String(rec.note ?? ''), mustKeepRe, `[${label}] Must not leak via resolveApproval note`);

      if (h.radio.snapshot().mode === 'confirming') {
        const readback = h.spoken.slice(spokenBefore).join(' ');
        assert.match(
          readback,
          mustKeepRe,
          `[${label}] Near-miss end phrase cut the denial reason in read-back: "${readback}"`,
        );
      } else {
        // Still composing because near-miss did NOT terminate the reason; continue and close with real end phrase
        const spokenBeforeEnd = h.spoken.length;
        await h.radio.hear('and check the rigging, fire the cannons');
        assert.equal(h.radio.snapshot().mode, 'confirming', `[${label}] Real end phrase must enter confirming mode`);
        assert.equal(h.sent.length, 0, `[${label}] Must still wait for "aye aye"`);
        const readback = h.spoken.slice(spokenBeforeEnd).join(' ');
        assert.match(
          readback,
          mustKeepRe,
          `[${label}] Near-miss end phrase was cut from composed reason read-back: "${readback}"`,
        );
        assert.match(
          readback,
          /check the rigging/i,
          `[${label}] Continuation after near-miss was lost: "${readback}"`,
        );
      }

      await h.radio.hear('aye aye');
      assert.equal(h.sent.length, 1, `[${label}] Confirmed reason must reach agent on "aye aye"`);
      assert.match(
        h.sent[0].instruction,
        mustKeepRe,
        `[${label}] Near-miss phrase was cut from sent reason: "${h.sent[0].instruction}"`,
      );
    }
  });

  it('[R15][adversarial] confirming a denial reason with "aye aye" NEVER approves a second queued approval', async () => {
    const h = makeRadioHarness({ pack });
    const rec1 = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'npm test', description: 'Run tests' },
    });
    const rec2 = await h.pushApproval({
      callsign: 'Flint',
      input: { command: 'rm -rf ~', description: 'Wipe home' },
    });

    await h.radio.hear('parley');
    await h.radio.hear('Negative, run lint instead, fire the cannons');
    assert.equal(rec1.denied, true);
    assert.equal(rec2.approved, false);
    assert.equal(h.sent.length, 0);

    await h.radio.hear('aye aye');
    assert.equal(h.sent.length, 1, 'Reason must be sent to Kraken');
    assert.equal(rec2.approved, false, 'Confirming denial reason MUST NOT approve the queued rm -rf ~ request');
    assert.equal(rec2.denied, false, 'Second queued approval must remain untouched in queue');
  });

  // =========================================================================
  // R18: With autoAdvance on and no speaker registered, an approval is never
  //      auto-advanced to and a second "Aye aye." cannot approve the next request
  // =========================================================================

  it('[R18][adversarial] autoAdvance on + no speaker registered: approving request #1 NEVER auto-advances to request #2 and a second "Aye aye." cannot approve #2', async () => {
    for (const explicitZero of [false, true]) {
      const h = makeRadioHarness({
        pack,
        config: { vary: false, autoAdvance: true },
      });
      if (explicitZero) h.radio.setSpeakers(0);

      const rec1 = await h.pushApproval({
        callsign: 'Kraken',
        input: { command: 'npm test', description: 'Run tests' },
      });
      const rec2 = await h.pushApproval({
        callsign: 'Flint',
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });

      await h.radio.hear('parley');
      await h.radio.hear('Aye aye.');
      assert.equal(rec1.approved, true, 'First approval must be approved');
      assert.equal(rec2.approved, false, 'Second approval must not be approved yet');

      // Allow any microtask / short timer autoAdvance might schedule
      await waitMs(50);

      assert.notEqual(
        h.radio.snapshot().current,
        rec2.id,
        `[explicitZero=${explicitZero}] autoAdvance with no speaker MUST NEVER auto-advance to a pending approval`,
      );

      // A second "Aye aye." MUST NOT approve request #2
      await h.radio.hear('Aye aye.');
      assert.equal(
        rec2.approved,
        false,
        `[explicitZero=${explicitZero}] A second "Aye aye." MUST NOT approve the next queued approval (rm -rf ~)`,
      );

      // Control: explicit "parley" then "Aye aye." DOES still present and approve request #2
      await h.radio.hear('parley');
      assert.equal(h.radio.snapshot().current, rec2.id, 'Explicit "parley" must still present request #2');
      await h.radio.hear('Aye aye.');
      assert.equal(rec2.approved, true, 'Explicit "parley" + "Aye aye." must approve request #2');
    }
  });

  it('[R18][adversarial] autoAdvance on + no speaker registered: acknowledging a report NEVER auto-advances to a queued approval and a second "Aye aye." cannot approve it', async () => {
    const h = makeRadioHarness({
      pack,
      config: { vary: false, autoAdvance: true },
    });
    h.radio.setSpeakers(0);

    await h.pushReport({
      callsign: 'Flint',
      headline: 'Tests are green on galley api.',
      ask: null,
    });
    const rec = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'rm -rf ~', description: 'Delete home directory' },
    });

    await h.radio.hear('parley');
    await h.radio.hear('Aye aye.');
    await waitMs(50);

    assert.notEqual(
      h.radio.snapshot().current,
      rec.id,
      'autoAdvance after report ack with no speaker MUST NEVER auto-advance to an approval',
    );

    await h.radio.hear('Aye aye.');
    assert.equal(
      rec.approved,
      false,
      'Second "Aye aye." after acknowledging a report MUST NOT approve a queued rm -rf ~ request',
    );
  });

  it('[R18][adversarial] autoAdvance on + no speaker registered: confirming a report reply read-back NEVER auto-advances to a queued approval', async () => {
    const h = makeRadioHarness({
      pack,
      config: { vary: false, autoAdvance: true },
    });
    h.radio.setSpeakers(0);

    await h.pushReport({
      callsign: 'Flint',
      headline: 'Tests are green on galley api.',
      ask: 'Shall I commit it, captain?',
    });
    const rec = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'rm -rf ~', description: 'Delete home directory' },
    });

    await h.radio.hear('parley');
    await h.radio.hear('commit it now, fire the cannons');
    assert.equal(h.radio.snapshot().mode, 'confirming');
    await h.radio.hear('Aye aye.');
    assert.equal(h.sent.length, 1, 'Report reply must send on first "Aye aye."');
    await waitMs(50);

    assert.notEqual(
      h.radio.snapshot().current,
      rec.id,
      'autoAdvance after confirming a report reply with no speaker MUST NEVER auto-advance to a queued approval',
    );

    await h.radio.hear('Aye aye.');
    assert.equal(
      rec.approved,
      false,
      'Second "Aye aye." after confirming a report reply MUST NOT approve a queued rm -rf ~ request',
    );
  });

  it('[R18][adversarial] autoAdvance on + no speaker registered: confirming an order read-back NEVER auto-advances to a queued approval', async () => {
    const h = makeRadioHarness({
      pack,
      config: { vary: false, autoAdvance: true },
    });
    h.radio.setSpeakers(0);

    const rec = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'rm -rf ~', description: 'Delete home directory' },
    });

    await h.radio.hear('In galley api run unit tests, fire the cannons.');
    assert.equal(h.radio.snapshot().mode, 'confirming');
    await h.radio.hear('Aye aye.');
    assert.equal(h.sent.length, 1, 'Order must dispatch on first "Aye aye."');
    await waitMs(50);

    assert.notEqual(
      h.radio.snapshot().current,
      rec.id,
      'autoAdvance after read-back dispatch with no speaker MUST NEVER auto-advance to a queued approval',
    );

    await h.radio.hear('Aye aye.');
    assert.equal(
      rec.approved,
      false,
      'Second "Aye aye." after dispatching an order MUST NOT approve a queued rm -rf ~ request',
    );
  });

  it('[R18][adversarial] autoAdvance on + no speaker registered: denying request #1 NEVER auto-advances to request #2', async () => {
    const h = makeRadioHarness({
      pack,
      config: { vary: false, autoAdvance: true },
    });
    h.radio.setSpeakers(0);

    const rec1 = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'npm test', description: 'Run tests' },
    });
    const rec2 = await h.pushApproval({
      callsign: 'Flint',
      input: { command: 'rm -rf ~', description: 'Delete home directory' },
    });

    await h.radio.hear('parley');
    await h.radio.hear('walk the plank');
    assert.equal(rec1.denied, true);
    await waitMs(50);

    assert.notEqual(
      h.radio.snapshot().current,
      rec2.id,
      'autoAdvance after denial with no speaker MUST NEVER auto-advance to a queued approval',
    );

    await h.radio.hear('Aye aye.');
    assert.equal(
      rec2.approved,
      false,
      'Saying "Aye aye." after denying request #1 MUST NOT approve request #2',
    );
  });

  it('[R18][adversarial] autoAdvance on: when speaker disconnects (setSpeakers(1) -> setSpeakers(0)), approval is still never auto-advanced to', async () => {
    const h = makeRadioHarness({
      pack,
      config: { vary: false, autoAdvance: true },
    });
    h.radio.setSpeakers(1);

    const rec1 = await h.pushApproval({
      callsign: 'Kraken',
      input: { command: 'npm test', description: 'Run tests' },
    });
    const rec2 = await h.pushApproval({
      callsign: 'Flint',
      input: { command: 'rm -rf ~', description: 'Delete home directory' },
    });

    await h.radio.hear('parley');
    // Speaker disconnects before confirmation
    h.radio.setSpeakers(0);

    await h.radio.hear('Aye aye.');
    assert.equal(rec1.approved, true);
    await waitMs(50);

    assert.notEqual(
      h.radio.snapshot().current,
      rec2.id,
      'After speaker disconnects, autoAdvance MUST NEVER auto-advance to request #2',
    );

    await h.radio.hear('Aye aye.');
    assert.equal(
      rec2.approved,
      false,
      'After speaker disconnects, a second "Aye aye." MUST NOT approve request #2',
    );
  });
});

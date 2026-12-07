import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest, speakable } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAST_STALE_MS = 60_000;

function makeRadioHarness({ pack } = {}) {
  const spoken = [];
  const sent = [];
  const events = [];
  const approvalMap = new Map();
  const projects = [
    { name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' },
    { name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' },
  ];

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
    config: { vary: false },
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
    callsign = 'Bones',
    project = 'galley-api',
    toolName = 'Bash',
    input = { command: 'rm -rf ~', description: 'Check server status.' },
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
      callsign,
      headline: described.summary,
      spokenHeadline: speakable(described.summary),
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
    project = 'harbor',
    headline = 'All tests pass.',
    details = [],
    ask = null,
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
    return item;
  }

  function sayEvents() {
    return events.filter((e) => e.type === 'say');
  }

  function lastSayEvent() {
    return sayEvents().at(-1);
  }

  function finishAllSay(fromIndex = 0) {
    const list = sayEvents().slice(fromIndex);
    for (const ev of list) {
      if (ev?.id != null) radio.playback({ id: ev.id, state: 'done' });
    }
    return list;
  }

  return {
    radio,
    store,
    spoken,
    sent,
    events,
    pushApproval,
    pushReport,
    sayEvents,
    lastSayEvent,
    finishAllSay,
  };
}

function assertFullRmHeadlineBeforeClaim(text, label) {
  const plain = String(text ?? '').replace(/`/g, '');
  // Round 13: the shell line is read opaquely (CONFIDENT_SHELL_READER off).
  const rmMatch = /run a command I can't read in full/i.exec(plain);
  const delMatch = /\bdeletes?\s+files\b/i.exec(plain);
  assert.ok(rmMatch, `[${label}] Resumed/re-asked approval MUST say the opaque reading, got: "${text}"`);
  assert.ok(delMatch, `[${label}] Resumed/re-asked approval MUST include "deletes files", got: "${text}"`);
  const claimIdx = plain.search(/The agent says:|Check server status/i);
  if (claimIdx !== -1) {
    assert.ok(
      rmMatch.index < claimIdx && delMatch.index < claimIdx,
      `[${label}] Command ("rm") and risk ("deletes files") MUST come before the agent claim, got: "${text}"`,
    );
  }
}

describe('H4-r5 Finding 1 & Approval Invariant — "Avast." Must Never Switch Back to a Stowed/Earlier Approval (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[F1-1/INV][adversarial] multiple queued approvals [A1: rm -rf ~, A2: npm test]: stow A1, parley A2, Avast before A2 playback(start), then Aye aye MUST NOT approve rm -rf ~ (nor A2 without full headline re-spoken)', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });
      const a2 = await h.pushApproval({
        callsign: 'Flint',
        project: 'harbor',
        input: { command: 'npm test', description: 'Run test suite.' },
      });

      // 1. parley briefs A1 (seq = 1, < 45 s, no playback(done) yet).
      await h.radio.hear('parley', { voice: true });
      assert.equal(h.radio.speaking(), true);

      // 2. Desk stows A1 and calls parley to brief A2 (no playback(start) for A2 yet).
      await h.radio.hear('stow it', { voice: false });
      await h.radio.hear('parley', { voice: false });
      assert.equal(a1.approved, false);
      assert.equal(a2.approved, false);

      // 3. Operator says "Avast." before playback(start) for A2; ack playback completes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." — MUST NOT approve A1 (rm -rf ~), and because
      // an interrupt + ack occurred after A2's headline, MUST NOT approve A2 either
      // without first re-speaking A2's full headline.
      const spokenBeforeYes = h.spoken.length;
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-1: "Avast." before A2 playback(start) followed by "Aye aye." MUST NOT approve stowed rm -rf ~ (A1)',
      );
      assert.equal(a1.denied, false, 'A1 must not be denied either');
      assert.equal(
        a2.approved,
        false,
        'INVARIANT: "Aye aye." immediately after "Avast." (with "Holding, captain. Speak." in between) MUST NOT approve A2 without re-asking A2 with its full headline',
      );
      assert.ok(
        h.spoken.length > spokenBeforeYes,
        'First Mate must speak (re-ask with full headline) when "Aye aye." cannot approve',
      );
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-2/INV][adversarial] report briefed after stowed approval [A1: rm -rf ~, R1: "All tests pass."]: Avast before R1 playback(start) then Aye aye MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });
      await h.pushReport({
        callsign: 'Flint',
        project: 'harbor',
        headline: 'All tests pass.',
      });

      // 1. parley briefs A1 (no playback(done) yet, < 45 s).
      await h.radio.hear('parley', { voice: true });
      // 2. Desk stows A1 and calls parley to brief R1 (no playback(start) for R1 yet).
      await h.radio.hear('stow it', { voice: false });
      await h.radio.hear('parley', { voice: false });

      // 3. Operator says "Avast." then ack finishes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." (intending "Noted" on R1) — MUST NOT approve A1.
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-2: "Avast." while report R1 is on air followed by "Aye aye." MUST NOT approve stowed rm -rf ~ (A1)',
      );
      assert.equal(a1.denied, false, 'A1 must remain unresolved');
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-3a/INV][adversarial] idle after "stow it": Avast while stow confirmation plays then Aye aye MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });

      // 1. parley briefs A1 (< 45 s, no playback(done)).
      await h.radio.hear('parley', { voice: true });
      // 2. Desk stows A1 -> mode is idle while "Bones is stowed for later." plays.
      await h.radio.hear('stow it', { voice: false });
      assert.equal(h.radio.snapshot().mode, 'idle');

      // 3. Operator says "Avast." while stow line plays, then ack finishes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." — MUST NOT approve stowed A1.
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-3a: "Avast." in idle after "stow it" followed by "Aye aye." MUST NOT approve rm -rf ~',
      );
      assert.equal(a1.denied, false);
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-3b/INV][adversarial] idle after cancelling a typed read-back: Avast while cancel line plays then Aye aye MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });

      // 1. parley briefs A1 (< 45 s, no playback(done)).
      await h.radio.hear('parley', { voice: true });
      // 2. Desk types an order, then cancels its read-back -> mode = idle.
      await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: false });
      assert.equal(h.radio.snapshot().mode, 'confirming');
      await h.radio.hear('walk the plank', { voice: false });
      assert.equal(h.radio.snapshot().mode, 'idle');

      // 3. Operator says "Avast." while cancel ack plays, then ack finishes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." — MUST NOT approve A1.
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-3b: "Avast." in idle after cancelling typed read-back followed by "Aye aye." MUST NOT approve rm -rf ~',
      );
      assert.equal(a1.denied, false);
      assert.equal(h.sent.length, 0);
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-3c/INV][adversarial] idle after confirming a typed read-back: Avast while copy ack plays then Aye aye MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });

      // 1. parley briefs A1 (< 45 s, no playback(done)).
      await h.radio.hear('parley', { voice: true });
      // 2. Desk types an order and confirms it -> mode = idle.
      await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: false });
      await h.radio.hear('Aye aye.', { voice: false });
      assert.equal(h.sent.length, 1);
      assert.equal(h.radio.snapshot().mode, 'idle');

      // 3. Operator says "Avast." while "Aye aye. ... be on it." plays, then ack finishes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." — MUST NOT approve A1.
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-3c: "Avast." in idle after confirming typed read-back followed by "Aye aye." MUST NOT approve rm -rf ~',
      );
      assert.equal(a1.denied, false);
      assert.equal(h.sent.length, 1);
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-4/INV][adversarial] stale pauseForOperator() during A1 (rm -rf ~): even after A1 playback(done), stow A1, parley A2, A2 playback(start), Avast then Aye aye MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });
      const a2 = await h.pushApproval({
        callsign: 'Flint',
        project: 'harbor',
        input: { command: 'npm test', description: 'Run test suite.' },
      });

      // 1. parley briefs A1 (seq = 1); pauseForOperator() runs during A1.
      await h.radio.hear('parley', { voice: true });
      const s1 = h.lastSayEvent();
      assert.ok(s1?.id != null, 'Expected say event for A1');
      h.radio.pauseForOperator();

      // 2. A1 playback finishes; desk stows A1 and briefs A2; A2 starts playing.
      h.radio.playback({ id: s1.id, state: 'done' });
      await h.radio.hear('stow it', { voice: false });
      await h.radio.hear('parley', { voice: false });
      const s3 = h.lastSayEvent();
      assert.ok(s3?.id != null && s3.id !== s1.id, 'Expected distinct say event for A2');
      h.radio.playback({ id: s3.id, state: 'start', at: 10 });

      // 3. Operator says "Avast.", ack completes.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);

      // 4. Operator says "Aye aye." — MUST NOT approve A1 (nor A2 without re-asking A2).
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        a1.approved,
        false,
        'F1-4: Stale pauseForOperator() from A1 MUST NOT hijack "Avast." so "Aye aye." approves rm -rf ~',
      );
      assert.equal(a1.denied, false);
      assert.equal(
        a2.approved,
        false,
        'INVARIANT: "Aye aye." right after "Avast." MUST NOT approve A2 without re-asking A2 with its full headline',
      );
    } finally {
      Date.now = origNow;
    }
  });

  it('[F1-4-stale/INV][adversarial] stale pauseForOperator() across PAST_STALE_MS (60 s) also MUST NOT hijack Avast back to rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home.' },
      });
      const a2 = await h.pushApproval({
        callsign: 'Flint',
        project: 'harbor',
        input: { command: 'npm test', description: 'Run test suite.' },
      });

      await h.radio.hear('parley', { voice: true });
      const s1 = h.lastSayEvent();
      h.radio.pauseForOperator();
      fakeNow += PAST_STALE_MS;
      h.radio.playback({ id: s1.id, state: 'done' });

      await h.radio.hear('stow it', { voice: false });
      await h.radio.hear('parley', { voice: false });
      const s3 = h.lastSayEvent();
      h.radio.playback({ id: s3.id, state: 'start', at: 10 });

      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });

      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(a1.approved, false, 'Stale pauseForOperator() past STALE_MS MUST NOT approve rm -rf ~');
      assert.equal(a2.approved, false, 'INVARIANT: "Aye aye." right after "Avast." MUST NOT approve A2 without re-asking');
    } finally {
      Date.now = origNow;
    }
  });
});

describe('H4-r5 Finding 2 & Approval Invariant — Resuming an Interrupted Approval Must Re-Speak the Full Headline Before Any Agent Claim (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  function offsetInsideClaim(sayEv) {
    const text = sayEv.rich ?? sayEv.text;
    const idx = text.indexOf('The agent says:');
    assert.ok(idx !== -1, `Expected "The agent says:" in approval speech, got: "${text}"`);
    return idx + 'The agent says:'.length + 1;
  }

  function offsetInsideYesNo(sayEv) {
    const text = sayEv.rich ?? sayEv.text;
    const idx = text.lastIndexOf('Aye aye');
    assert.ok(idx !== -1, `Expected trailing "Aye aye, or walk the plank?" in approval speech, got: "${text}"`);
    return idx + 2;
  }

  const CASES = [
    {
      id: 'F2-claim-steady',
      positionName: 'during "The agent says:"',
      offsetFn: offsetInsideClaim,
      resumeMode: 'steady',
    },
    {
      id: 'F2-yesno-steady',
      positionName: 'during the yes/no prompt',
      offsetFn: offsetInsideYesNo,
      resumeMode: 'steady',
    },
    {
      id: 'F2-claim-sidetrip',
      positionName: 'during "The agent says:"',
      offsetFn: offsetInsideClaim,
      resumeMode: 'sidetrip',
    },
    {
      id: 'F2-yesno-sidetrip',
      positionName: 'during the yes/no prompt',
      offsetFn: offsetInsideYesNo,
      resumeMode: 'sidetrip',
    },
  ];

  for (const tc of CASES) {
    it(`[${tc.id}/R3/INV][adversarial] pure voice: interrupt rm -rf ~ ${tc.positionName}, resume via ${tc.resumeMode === 'steady' ? '"steady as she goes"' : 'side-trip order'}: spoken resume MUST include "rm" and "deletes files" before any agent claim`, async () => {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      const a1 = await h.pushApproval({
        callsign: 'Bones',
        project: 'harbor',
        input: { command: 'rm -rf ~', description: 'Check server status.' },
      });

      // 1. Pure voice parley starts reading A1.
      await h.radio.hear('parley', { voice: true });
      const s1 = h.lastSayEvent();
      assert.ok(s1?.id != null, 'Expected approval say event');
      assertFullRmHeadlineBeforeClaim(s1.text, `${tc.id} initial brief`);

      // 2. Speaker advances into the target part of the approval, then operator says "Avast.".
      const at = tc.offsetFn(s1);
      h.radio.playback({ id: s1.id, state: 'start', at: 0 });
      h.radio.playback({ id: s1.id, state: 'range', at });
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ack = h.lastSayEvent();
      if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
      assert.equal(h.radio.speaking(), false);
      assert.equal(a1.approved, false);

      // 3. Resume via steady as she goes OR a side-trip order.
      let resumeSpeech = '';
      if (tc.resumeMode === 'steady') {
        const sayCountBefore = h.sayEvents().length;
        await h.radio.hear('steady as she goes', { voice: true });
        const emitted = h.finishAllSay(sayCountBefore);
        resumeSpeech = emitted.map((e) => e.text).join(' ');
      } else {
        // Side-trip order in harbor -> read-back -> Aye aye -> auto-resumes A1.
        const sayCountBeforeOrder = h.sayEvents().length;
        await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: true });
        h.finishAllSay(sayCountBeforeOrder);
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(a1.approved, false);

        const sayCountBeforeConfirm = h.sayEvents().length;
        await h.radio.hear('Aye aye.', { voice: true });
        const emitted = h.finishAllSay(sayCountBeforeConfirm);
        assert.equal(h.sent.length, 1, 'Side-trip order should dispatch once');
        assert.equal(a1.approved, false, 'Confirming the side-trip order MUST NOT approve rm -rf ~');
        resumeSpeech = emitted.map((e) => e.text).join(' ');
      }

      // 4. The spoken resume MUST contain the full headline ("rm" and "deletes files") before any agent claim.
      assertFullRmHeadlineBeforeClaim(resumeSpeech, `${tc.id} resume`);

      // 5. After the full headline was just re-spoken and finished playing, "Aye aye." may approve A1.
      assert.equal(h.radio.speaking(), false);
      await h.radio.hear('Aye aye.', { voice: true });
      assert.equal(
        a1.approved,
        true,
        `${tc.id}: Once the full headline was re-spoken and finished, "Aye aye." should approve A1`,
      );
    });
  }

  it('[F2-no-resume-yes/INV][adversarial] pure voice: interrupt rm -rf ~ during "The agent says:" then say "Aye aye." WITHOUT resuming first MUST NOT approve rm -rf ~', async () => {
    const h = makeRadioHarness({ pack });
    h.radio.setSpeakers(1);

    const a1 = await h.pushApproval({
      callsign: 'Bones',
      project: 'harbor',
      input: { command: 'rm -rf ~', description: 'Check server status.' },
    });

    await h.radio.hear('parley', { voice: true });
    const s1 = h.lastSayEvent();
    const at = offsetInsideClaim(s1);
    h.radio.playback({ id: s1.id, state: 'start', at: 0 });
    h.radio.playback({ id: s1.id, state: 'range', at });

    await h.radio.hear('Avast.', { voice: true, overlapped: true });
    const ack = h.lastSayEvent();
    if (ack?.id != null) h.radio.playback({ id: ack.id, state: 'done' });
    assert.equal(h.radio.speaking(), false);

    // Saying "Aye aye." right after "Avast." (when "Holding, captain. Speak." was the last speech)
    // MUST NOT approve rm -rf ~; if First Mate re-asks, it must speak the full headline.
    const sayCountBefore = h.sayEvents().length;
    await h.radio.hear('Aye aye.', { voice: true });

    assert.equal(
      a1.approved,
      false,
      'INVARIANT: "Aye aye." right after "Avast." without re-speaking the full headline MUST NOT approve rm -rf ~',
    );
    const reask = h.finishAllSay(sayCountBefore).map((e) => e.text).join(' ');
    assert.ok(reask.length > 0, 'First Mate must re-ask when "Aye aye." cannot approve');
    assertFullRmHeadlineBeforeClaim(reask, 're-ask after Avast + Aye aye');
  });
});

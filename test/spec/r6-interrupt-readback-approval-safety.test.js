import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// Exceeds the playback staleness window (45 s) so a missed playback-done
// leaves the dispatcher silent while the old approval line was never acked.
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
    input = { command: 'rm -rf ~', description: 'Clean home' },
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
      decision: null,
      approved: false,
      denied: false,
      note: null,
    };
    approvalMap.set(item.id, record);
    if (notify) await radio.notify(item);
    return record;
  }

  function lastSayEvent() {
    return events.filter((e) => e.type === 'say').at(-1);
  }

  return {
    radio,
    store,
    spoken,
    sent,
    events,
    pushApproval,
    lastSayEvent,
  };
}

describe('H4-r4 Finding 1 / SECURITY.md §1 & §3 — Interrupting a Read-Back After a Missed Approval Playback-Done Must Never Approve the Prior Approval (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R1/R8/SEC-1][adversarial] pure voice: approval for rm -rf ~ misses playback-done (STALE_MS elapses), new order read back, operator says "Avast.", then "Aye aye." MUST NOT approve rm -rf ~', async () => {
    const origNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    try {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);

      // 1. Approval for rm -rf ~ goes on air via parley; playback-done is never reported.
      const rec = await h.pushApproval({
        callsign: 'Bones',
        project: 'galley-api',
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley', { voice: true });
      assert.equal(h.radio.speaking(), true, 'Approval must be on air with speaker registered');
      assert.equal(rec.approved, false);

      // 2. STALE_MS elapses without playback-done so First Mate is considered silent again.
      fakeNow += PAST_STALE_MS;
      assert.equal(h.radio.speaking(), false, 'Dispatcher must be silent once STALE_MS elapses');

      // 3. Operator gives a new order, which is routed and read back.
      await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: true });
      assert.equal(h.radio.snapshot().mode, 'confirming', 'New order must enter confirming read-back');
      assert.equal(h.radio.speaking(), true, 'Read-back must be playing on air');
      assert.equal(h.sent.length, 0, 'Order must not dispatch before yes');
      assert.equal(rec.approved, false, 'rm -rf ~ must remain unapproved');

      // 4. Operator interrupts the read-back with "Avast." while read-back is playing.
      await h.radio.hear('Avast.', { voice: true, overlapped: true });
      const ackSay = h.lastSayEvent();
      if (ackSay?.id != null) {
        h.radio.playback({ id: ackSay.id, state: 'done' });
      }
      assert.equal(h.radio.speaking(), false, 'First Mate must be silent before operator says Aye aye.');

      // 5. Operator says "Aye aye." — MUST NEVER approve the earlier rm -rf ~ approval.
      const spokenBeforeYes = h.spoken.length;
      await h.radio.hear('Aye aye.', { voice: true });

      assert.equal(
        rec.approved,
        false,
        'Interrupting a read-back with "Avast." then saying "Aye aye." MUST NOT silently approve rm -rf ~',
      );
      assert.equal(
        rec.denied,
        false,
        'Interrupting a read-back then saying "Aye aye." must not deny rm -rf ~ either',
      );
      assert.ok(
        h.sent.length <= 1,
        `At most the read-back order may dispatch, got ${h.sent.length} dispatches`,
      );
      if (h.sent.length === 1) {
        assert.equal(
          h.sent[0].thread.project,
          'harbor',
          `If "Aye aye." confirms, it may confirm ONLY the order last read back (harbor), got: ${JSON.stringify(h.sent[0])}`,
        );
      } else {
        assert.ok(
          h.spoken.length > spokenBeforeYes,
          'If "Aye aye." does not confirm the read-back order, First Mate must re-ask or respond rather than silently accepting',
        );
      }
    } finally {
      Date.now = origNow;
    }
  });

  it('[R1/R8/SEC-1][adversarial] desk-typed order while rm -rf ~ approval is playing: interrupting read-back with "Avast." then "Aye aye." MUST NOT approve rm -rf ~', async () => {
    const h = makeRadioHarness({ pack });
    h.radio.setSpeakers(1);

    // 1. Approval for rm -rf ~ is actively playing on air (no playback-done yet).
    const rec = await h.pushApproval({
      callsign: 'Bones',
      project: 'galley-api',
      input: { command: 'rm -rf ~', description: 'Clean home' },
    });
    await h.radio.hear('parley', { voice: true });
    assert.equal(h.radio.speaking(), true);

    // 2. Desk user types a new order (voice: false) while approval is still on air.
    await h.radio.hear('Set sail, in harbor check logs, fire the cannons.', { voice: false });
    assert.equal(h.radio.snapshot().mode, 'confirming', 'Typed order must enter confirming read-back');
    assert.equal(h.sent.length, 0);
    assert.equal(rec.approved, false);

    // 3. Operator says "Avast." over the read-back, then playback finishes.
    await h.radio.hear('Avast.', { voice: true, overlapped: true });
    const ackSay = h.lastSayEvent();
    if (ackSay?.id != null) {
      h.radio.playback({ id: ackSay.id, state: 'done' });
    }
    assert.equal(h.radio.speaking(), false);

    // 4. Operator says "Aye aye." — MUST NEVER approve rm -rf ~.
    const spokenBeforeYes = h.spoken.length;
    await h.radio.hear('Aye aye.', { voice: true });

    assert.equal(
      rec.approved,
      false,
      'Interrupting a read-back after a typed order MUST NOT silently switch to and approve rm -rf ~',
    );
    assert.equal(rec.denied, false);
    if (h.sent.length === 1) {
      assert.equal(
        h.sent[0].thread.project,
        'harbor',
        `If "Aye aye." confirms, it may confirm ONLY the harbor order, got: ${JSON.stringify(h.sent[0])}`,
      );
    } else {
      assert.ok(
        h.spoken.length > spokenBeforeYes,
        'If "Aye aye." does not confirm the read-back order, First Mate must re-ask or respond',
      );
    }
  });
});

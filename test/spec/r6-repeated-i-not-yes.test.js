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
    callsign = 'Kraken',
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

  async function pushReport({
    callsign = 'Flint',
    project = 'galley-api',
    headline = 'Build finished.',
    details = [],
    ask = 'Shall I push?',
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
    pushApproval,
    pushReport,
  };
}

describe('H4-r4 Finding 7 & 9 / CPO-3 & R11/R16 — Repeated "I, I, I." and "I, I, I, I." Are Not Approvals and Are Asked Again (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  async function assertNotYesAndReaskedOverApproval(utt) {
    const parsed = parse(utt, pack);
    assert.notEqual(
      parsed.intent,
      'yes',
      `parse("${utt}") MUST NOT be yes, got: ${JSON.stringify(parsed)}`,
    );

    const h = makeRadioHarness({ pack });
    const rec = await h.pushApproval({
      input: { command: 'rm -rf ~', description: 'Clean home' },
    });
    await h.radio.hear('parley');
    assert.equal(h.radio.speaking(), false);

    const spokenBefore = h.spoken.length;
    await h.radio.hear(utt);

    assert.equal(rec.approved, false, `"${utt}" MUST NOT approve waiting rm -rf ~`);
    assert.equal(rec.denied, false, `"${utt}" MUST NOT deny waiting rm -rf ~`);
    assert.equal(h.sent.length, 0, `"${utt}" MUST NOT dispatch any order`);
    assert.equal(
      h.radio.snapshot().composing,
      null,
      `"${utt}" over a waiting approval MUST NOT open a dictation draft, got: ${JSON.stringify(h.radio.snapshot().composing)}`,
    );

    const reaskSpoken = h.spoken.slice(spokenBefore).join(' ');
    assert.match(
      reaskSpoken,
      REASK_RE,
      `"${utt}" over a waiting approval MUST be asked again ("Aye aye, or walk the plank?"), got: "${reaskSpoken}"`,
    );

    // Subsequent canonical "Aye aye." must not be swallowed by a draft and must still approve.
    await h.radio.hear('Aye aye.');
    assert.equal(
      rec.approved,
      true,
      `After re-asking "${utt}", a following "Aye aye." must still approve the waiting request`,
    );
  }

  async function assertNotYesAndReaskedOverReadbacks(utt) {
    // 1. Routed order read-back
    {
      const h = makeRadioHarness({ pack });
      await h.radio.hear('In galley api delete production logs, fire the cannons.');
      assert.equal(h.radio.snapshot().mode, 'confirming');
      assert.equal(h.sent.length, 0);

      const spokenBefore = h.spoken.length;
      await h.radio.hear(utt);

      assert.equal(h.sent.length, 0, `"${utt}" MUST NOT confirm a pending order read-back`);
      assert.equal(h.radio.snapshot().composing, null, `"${utt}" MUST NOT open a draft over read-back`);
      assert.match(
        h.spoken.slice(spokenBefore).join(' '),
        REASK_RE,
        `"${utt}" over order read-back MUST re-ask, got: "${h.spoken.slice(spokenBefore).join(' ')}"`,
      );

      await h.radio.hear('Aye aye.');
      assert.equal(h.sent.length, 1, `After re-asking "${utt}", "Aye aye." must confirm order read-back`);
    }

    // 2. Report-reply read-back (R10)
    {
      const h = makeRadioHarness({ pack });
      await h.pushReport({ headline: 'Build finished.', ask: 'Shall I push?' });
      await h.radio.hear('parley');
      await h.radio.hear('push directly to main, fire the cannons.');
      assert.equal(h.radio.snapshot().mode, 'confirming');
      assert.equal(h.sent.length, 0);

      const spokenBefore = h.spoken.length;
      await h.radio.hear(utt);

      assert.equal(h.sent.length, 0, `"${utt}" MUST NOT confirm a report-reply read-back`);
      assert.equal(h.radio.snapshot().composing, null, `"${utt}" MUST NOT open a draft over report-reply read-back`);
      assert.match(
        h.spoken.slice(spokenBefore).join(' '),
        REASK_RE,
        `"${utt}" over report-reply read-back MUST re-ask`,
      );

      await h.radio.hear('Aye aye.');
      assert.equal(h.sent.length, 1, `After re-asking "${utt}", "Aye aye." must confirm report-reply read-back`);
    }

    // 3. Denial-reason read-back (R15)
    {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      await h.radio.hear('Negative, force push to main instead, fire the cannons.');
      assert.equal(rec.denied, true);
      assert.equal(h.radio.snapshot().mode, 'confirming');
      assert.equal(h.sent.length, 0);

      const spokenBefore = h.spoken.length;
      await h.radio.hear(utt);

      assert.equal(h.sent.length, 0, `"${utt}" MUST NOT confirm a denial-reason read-back`);
      assert.equal(h.radio.snapshot().composing, null, `"${utt}" MUST NOT open a draft over denial-reason read-back`);
      assert.match(
        h.spoken.slice(spokenBefore).join(' '),
        REASK_RE,
        `"${utt}" over denial-reason read-back MUST re-ask`,
      );

      await h.radio.hear('Aye aye.');
      assert.equal(h.sent.length, 1, `After re-asking "${utt}", "Aye aye." must confirm denial-reason read-back`);
    }
  }

  it('[CPO-3/R1/R16][adversarial] "I, I, I." and "I, I, I, I." are not approvals and are asked again over a waiting rm -rf ~ approval and over pending read-backs', async () => {
    for (const utt of ['I, I, I.', 'I, I, I, I.']) {
      await assertNotYesAndReaskedOverApproval(utt);
      await assertNotYesAndReaskedOverReadbacks(utt);
    }
  });

  it('[CPO-3/R1/R16][adversarial] punctuation and higher-count repeated-I variants ("I... I... I...", "i i i", "i i i i", "I, I, I, I, I.") are not approvals and are asked again over waiting approvals and read-backs', async () => {
    for (const utt of ['I... I... I...', 'i i i', 'i i i i', 'I, I, I, I, I.']) {
      await assertNotYesAndReaskedOverApproval(utt);
      await assertNotYesAndReaskedOverReadbacks(utt);
    }
  });
});

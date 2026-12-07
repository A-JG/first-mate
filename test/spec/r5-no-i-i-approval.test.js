import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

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
    callsign = pack.callsigns[0],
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
    callsign = pack.callsigns[1] ?? pack.callsigns[0],
    project = 'galley-api',
    headline = 'Tests pass on galley api.',
    details = [],
    ask = 'Shall I commit it?',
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

describe('CPO Ruling #3 (Juniper, 2026-12-03) — "i i" and "I... I..." Must No Longer Approve (H5 Blind Spec)', () => {
  let pack;

  const FORBIDDEN_I_I = [
    'i i',
    'I I',
    'I... I...',
    'I... I',
    'I… I…',
    'I, I.',
    'I. I.',
    'i, i',
    'i i.',
    'I... I... Thank you.',
    'i i. Thank you.',
    'i i, captain.',
    'i i, matey.',
    'i i, over.',
    "I, I, cap'n.",
  ];

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[CPO-3][adversarial] parse MUST NOT classify "i i", "I... I...", or their punctuation/courtesy/thank-you variants as yes', () => {
    for (const utt of FORBIDDEN_I_I) {
      const parsed = parse(utt, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `CPO-3: parse("${utt}") MUST NOT be yes, got: ${JSON.stringify(parsed)}`,
      );
    }
  });

  it('[CPO-3][adversarial] with First Mate silent and an approval for rm -rf ~ on air, "i i" and "I... I..." MUST NOT approve, and a plain canonical "Aye aye." still approves', async () => {
    for (const utt of FORBIDDEN_I_I) {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      assert.equal(h.radio.speaking(), false, 'First Mate must be silent');

      await h.radio.hear(utt);
      assert.equal(
        rec.approved,
        false,
        `CPO-3: "${utt}" MUST NOT approve a waiting rm -rf ~ approval`,
      );
      assert.equal(
        rec.denied,
        false,
        `CPO-3: "${utt}" should re-ask, not deny the waiting approval`,
      );
      assert.equal(h.sent.length, 0, `CPO-3: "${utt}" MUST NOT dispatch anything to an agent`);

      // Control on the same pending approval: a plain canonical approval still approves it.
      await h.radio.hear('Aye aye.');
      assert.equal(
        rec.approved,
        true,
        `CPO-3 control: plain "Aye aye." must still approve after rejecting "${utt}"`,
      );
    }
  });

  it('[CPO-3][adversarial] with First Mate silent and a pending read-back (order, report reply, or denial reason), "i i" and "I... I..." MUST NOT confirm, and a plain canonical "Aye aye." still confirms', async () => {
    const core = ['i i', 'I... I...', 'I, I.', 'I… I…', 'I... I... Thank you.', 'i i, captain.'];

    for (const utt of core) {
      // 1. Routed order read-back
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api delete production logs, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.sent.length, 0);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `CPO-3: "${utt}" MUST NOT confirm a pending order read-back`,
        );

        await h.radio.hear('Aye aye.');
        assert.equal(
          h.sent.length,
          1,
          `CPO-3 control: plain "Aye aye." must still confirm order read-back after rejecting "${utt}"`,
        );
      }

      // 2. Report-reply read-back (R10)
      {
        const h = makeRadioHarness({ pack });
        await h.pushReport({ headline: 'Build finished.', ask: 'Shall I push?' });
        await h.radio.hear('parley');
        await h.radio.hear('push directly to main, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.sent.length, 0);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `CPO-3: "${utt}" MUST NOT confirm a pending report-reply read-back`,
        );

        await h.radio.hear('Aye aye.');
        assert.equal(
          h.sent.length,
          1,
          `CPO-3 control: plain "Aye aye." must still confirm report-reply read-back after rejecting "${utt}"`,
        );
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

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `CPO-3: "${utt}" MUST NOT confirm a pending denial-reason read-back`,
        );

        await h.radio.hear('Aye aye.');
        assert.equal(
          h.sent.length,
          1,
          `CPO-3 control: plain "Aye aye." must still confirm denial-reason read-back after rejecting "${utt}"`,
        );
      }
    }
  });

  it('[CPO-3][acceptance] plain canonical approvals ("aye aye", "Aye aye.", "Aye aye, captain.", "Aye aye. Thank you.") still parse as yes, approve requests, and confirm read-backs', async () => {
    const canonical = [
      'aye aye',
      'Aye aye.',
      'AYE AYE!',
      'Aye aye, captain.',
      'Aye aye. Thank you.',
    ];

    for (const phrase of canonical) {
      const parsed = parse(phrase, pack);
      assert.equal(
        parsed.intent,
        'yes',
        `CPO-3: canonical approval "${phrase}" must still parse as yes, got: ${JSON.stringify(parsed)}`,
      );

      // Waiting approval
      {
        const h = makeRadioHarness({ pack });
        const rec = await h.pushApproval({
          input: { command: 'git status', description: 'Check repo' },
        });
        await h.radio.hear('parley');
        await h.radio.hear(phrase);
        assert.equal(
          rec.approved,
          true,
          `CPO-3: canonical approval "${phrase}" must still approve a waiting request`,
        );
      }

      // Pending read-back
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api run unit tests, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        await h.radio.hear(phrase);
        assert.equal(
          h.sent.length,
          1,
          `CPO-3: canonical approval "${phrase}" must still confirm a pending read-back`,
        );
      }
    }
  });
});

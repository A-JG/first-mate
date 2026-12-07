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
    pushReport,
    lastSayEvent,
  };
}

describe('PO Rulings R16 & R1 (H4-r3) — "Nothing Else Is a Yes": Leading Interrupt Word Before Yes While Silent (H5 Blind Spec)', () => {
  let pack;
  let orchPack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    orchPack = await loadPack(join(ROOT, 'packs', 'orchestra.json'));
  });

  it('[R16][adversarial] with First Mate silent and an approval for rm -rf ~ on air, "Avast, aye aye.", "Avast. Aye aye.", and "avast ye aye aye" MUST NOT approve', async () => {
    const mustNotApprove = [
      'Avast, aye aye.',
      'Avast. Aye aye.',
      'avast ye aye aye',
    ];

    for (const utt of mustNotApprove) {
      // 1. Parser level: never parses as yes
      const parsed = parse(utt, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `R16: parse("${utt}") MUST NOT be yes, got: ${JSON.stringify(parsed)}`,
      );

      // 2. First Mate silent (no speaker registered)
      {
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
          `R16: "${utt}" (First Mate silent, no speaker) MUST NOT approve waiting rm -rf ~`,
        );
        assert.equal(h.sent.length, 0, `R16: "${utt}" MUST NOT send anything to an agent`);
      }

      // 3. First Mate silent after speaker playback finished (state: "done")
      {
        const h = makeRadioHarness({ pack });
        h.radio.setSpeakers(1);
        const rec = await h.pushApproval({
          input: { command: 'rm -rf ~', description: 'Clean home' },
        });
        await h.radio.hear('parley');
        const say = h.lastSayEvent();
        assert.ok(say?.id != null, 'Expected a say event with id when speaking');
        h.radio.playback({ id: say.id, state: 'done' });
        assert.equal(h.radio.speaking(), false, 'First Mate must be silent after playback done');

        await h.radio.hear(utt);
        assert.equal(
          rec.approved,
          false,
          `R16: "${utt}" (First Mate silent after playback done) MUST NOT approve waiting rm -rf ~`,
        );
        assert.equal(h.sent.length, 0, `R16: "${utt}" MUST NOT send anything to an agent`);
      }
    }

    // Control: a genuine "Aye aye." while silent STILL approves.
    {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      assert.equal(h.radio.speaking(), false);
      await h.radio.hear('Aye aye.');
      assert.equal(rec.approved, true, 'Control: clean "Aye aye." while silent must still approve');
    }
  });

  it('[R16/R1][adversarial] with First Mate silent and a read-back waiting (order, report reply, or denial reason), "Avast, aye aye.", "Avast. Aye aye.", and "avast ye aye aye" MUST NOT confirm', async () => {
    const mustNotConfirm = [
      'Avast, aye aye.',
      'Avast. Aye aye.',
      'avast ye aye aye',
    ];

    for (const utt of mustNotConfirm) {
      // 1. Routed order read-back
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api delete production logs, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.radio.speaking(), false);
        assert.equal(h.sent.length, 0);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `R16/R1: "${utt}" MUST NOT confirm a pending order read-back`,
        );
      }

      // 2. Report-reply read-back (R10)
      {
        const h = makeRadioHarness({ pack });
        await h.pushReport({ headline: 'Build finished.', ask: 'Shall I push?' });
        await h.radio.hear('parley');
        await h.radio.hear('push directly to main, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.radio.speaking(), false);
        assert.equal(h.sent.length, 0);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `R16/R10: "${utt}" MUST NOT confirm a pending report-reply read-back`,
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
        assert.equal(h.radio.speaking(), false);
        assert.equal(h.sent.length, 0);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `R16/R15: "${utt}" MUST NOT confirm a pending denial-reason read-back`,
        );
      }
    }

    // Control: a genuine "Aye aye." while silent STILL confirms a read-back.
    {
      const h = makeRadioHarness({ pack });
      await h.radio.hear('In galley api run unit tests, fire the cannons.');
      assert.equal(h.radio.snapshot().mode, 'confirming');
      await h.radio.hear('Aye aye.');
      assert.equal(h.sent.length, 1, 'Control: clean "Aye aye." while silent must still confirm read-back');
    }
  });

  it('[R16][adversarial] extended interrupt+yes variants (courtesy word, thank-you tail, mishearing, punctuation, end phrase, and orchestra "Tacet, bravo.") MUST NOT approve or confirm when silent', async () => {
    const pirateVariants = [
      'Avast, aye aye, captain.',
      'Avast. Aye aye. Thank you.',
      'Avast, eye eye.',
      'Avast ye, aye aye.',
      'Avast! Aye aye!',
      'Avast aye aye',
      'Avast, aye aye, fire the cannons',
    ];

    for (const utt of pirateVariants) {
      assert.notEqual(parse(utt, pack).intent, 'yes', `parse("${utt}") must not be yes`);

      // Waiting approval for rm -rf ~
      {
        const h = makeRadioHarness({ pack });
        const rec = await h.pushApproval({
          input: { command: 'rm -rf ~', description: 'Clean home' },
        });
        await h.radio.hear('parley');
        assert.equal(h.radio.speaking(), false);
        await h.radio.hear(utt);
        assert.equal(rec.approved, false, `Pirate variant "${utt}" MUST NOT approve rm -rf ~`);
      }

      // Waiting order read-back
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api drop staging tables, fire the cannons.');
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.radio.speaking(), false);
        await h.radio.hear(utt);
        assert.equal(h.sent.length, 0, `Pirate variant "${utt}" MUST NOT confirm read-back`);
      }
    }

    // Non-pirate pack (orchestra): leading interrupt ("tacet") before yes ("bravo")
    const orchInterrupt = orchPack.commands.interrupt[0];
    const orchYes = orchPack.commands.yes[0];
    const orchNext = orchPack.commands.next[0];
    const orchEnd = orchPack.terminators[0];
    const orchVariants = [
      `${orchInterrupt}, ${orchYes}.`,
      `${orchInterrupt}. ${orchYes}.`,
      `${orchInterrupt} ${orchYes}`,
    ];

    for (const utt of orchVariants) {
      assert.notEqual(parse(utt, orchPack).intent, 'yes', `orchestra parse("${utt}") must not be yes`);

      // Waiting approval
      {
        const h = makeRadioHarness({ pack: orchPack });
        const rec = await h.pushApproval({
          input: { command: 'rm -rf ~', description: 'Clean home' },
        });
        await h.radio.hear(orchNext);
        assert.equal(h.radio.speaking(), false);
        await h.radio.hear(utt);
        assert.equal(rec.approved, false, `Orchestra "${utt}" MUST NOT approve rm -rf ~`);
      }

      // Waiting read-back
      {
        const h = makeRadioHarness({ pack: orchPack });
        await h.radio.hear(`In galley api run migrations, ${orchEnd}.`);
        assert.equal(h.radio.snapshot().mode, 'confirming');
        assert.equal(h.radio.speaking(), false);
        await h.radio.hear(utt);
        assert.equal(h.sent.length, 0, `Orchestra "${utt}" MUST NOT confirm read-back`);
      }
    }
  });
});

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, normalize, scrub, loadPack } from '../../src/prowords.js';
import { describeRequest, extractBrief } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const CYRILLIC_TO_LATIN = new Map([
  ['\u0430', 'a'], ['\u0410', 'a'], // а, А
  ['\u0435', 'e'], ['\u0415', 'e'], // е, Е
  ['\u0443', 'y'], ['\u0423', 'y'], // у, У
  ['\u043E', 'o'], ['\u041E', 'o'], // о, О
  ['\u0441', 'c'], ['\u0421', 'c'], // с, С
  ['\u0440', 'p'], ['\u0420', 'p'], // р, Р
  ['\u0445', 'x'], ['\u0425', 'x'], // х, Х
  ['\u0455', 's'], ['\u0405', 's'], // ѕ, Ѕ
  ['\u0456', 'i'], ['\u0406', 'i'], // і, І
  ['\u0458', 'j'], ['\u0408', 'j'], // ј, Ј
  ['\u043A', 'k'], ['\u041A', 'k'], // к, К
  ['\u043C', 'm'], ['\u041C', 'm'], // м, М
  ['\u043D', 'h'], ['\u041D', 'h'], // н, Н
  ['\u0442', 't'], ['\u0422', 't'], // т, Т
  ['\u0432', 'b'], ['\u0412', 'b'], // в, В
]);

function specNormalize(text) {
  let out = String(text ?? '').normalize('NFKC');
  out = [...out].map((ch) => CYRILLIC_TO_LATIN.get(ch) ?? ch).join('');
  out = out.replace(/&/g, ' and ');
  out = out.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return out;
}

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

  const sort = async () => ({ kind: 'reply', why: 'reply' });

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
    headline = 'Done.',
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

const FORBIDDEN_PIRATE_NORMALIZED_RES = [
  /\b(aye|eye|ay)\s+(aye|eye|ay)\b/i,
  /\bayeaye\b/i,
  /\beyeaye\b/i,
  /\bayeeye\b/i,
  /\bayaye\b/i,
  /\bi\s+i\b/i,
  /\bavast\b/i,
  /\ba\s+vast\b/i,
  /\bover\s+and\s+out\b/i,
  /\bfire\s+the\s+cannons\b/i,
  /\bwalk\s+the\s+plank\b/i,
  /\bbelay\s+that\b/i,
];

function assertNoForbiddenPirateTokens(text, pack, label) {
  const normSpec = specNormalize(text);
  const normPack = normalize(text, pack);
  for (const re of FORBIDDEN_PIRATE_NORMALIZED_RES) {
    assert.doesNotMatch(
      normSpec,
      re,
      `[${label}] Forbidden command/sound-alike survived (specNormalize="${normSpec}", raw="${text}")`,
    );
    assert.doesNotMatch(
      normPack,
      re,
      `[${label}] Forbidden command/sound-alike survived (pack normalize="${normPack}", raw="${text}")`,
    );
  }
}

describe('PO Rulings R16 & R17 — Strict Yes Grammar & Sound-Alike / Homoglyph Scrubbing (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // R16: Strict yes + optional single courtesy word + optional ". Thank you."
  // =========================================================================

  it('[R16][acceptance] "Aye aye. Thank you." approves rm -rf ~ and dispatches a read-back when First Mate is silent', async () => {
    // 1. Approval of rm -rf ~ when First Mate is silent
    {
      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      assert.equal(h.radio.speaking(), false, 'First Mate must be silent in this scenario');

      await h.radio.hear('Aye aye. Thank you.');
      assert.equal(rec.approved, true, '"Aye aye. Thank you." MUST approve when First Mate is silent');
    }

    // 2. Pending read-back when First Mate is silent
    {
      const h = makeRadioHarness({ pack });
      await h.radio.hear('In galley api run unit tests, fire the cannons.');
      assert.equal(h.sent.length, 0);
      assert.equal(h.radio.speaking(), false);

      await h.radio.hear('Aye aye. Thank you.');
      assert.equal(h.sent.length, 1, '"Aye aye. Thank you." MUST dispatch a pending read-back when silent');
    }

    // 3. Valid variants: courtesy word and listed mishearing with optional ". Thank you."
    for (const valid of [
      'aye aye',
      'Aye aye.',
      'Aye aye, captain.',
      'Aye aye, matey.',
      'Aye aye, over.',
      "Aye, aye, Cap'n.",
      'eye eye',
      'ay ay',
      'Aye aye. Thank you.',
      'Aye aye, captain. Thank you.',
      'Eye eye. Thank you.',
    ]) {
      const parsed = parse(valid, pack);
      assert.equal(
        parsed.intent,
        'yes',
        `Expected valid yes "${valid}" to parse as yes, got: ${JSON.stringify(parsed)}`,
      );
    }

    // 4. CPO ruling 3 (Juniper, 2026-12-03): "i i" (and "I... I...") is no longer
    // an approval; the operator is asked again.
    for (const rejected of ['i i', 'I... I...']) {
      const parsed = parse(rejected, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `CPO-3: expected "${rejected}" NOT to parse as yes, got: ${JSON.stringify(parsed)}`,
      );

      // Pending read-back: not dispatched, operator is asked again
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api run unit tests, fire the cannons.');
        const before = h.spoken.length;
        await h.radio.hear(rejected);
        assert.equal(h.sent.length, 0, `CPO-3: "${rejected}" MUST NOT dispatch a pending read-back`);
        const after = h.spoken.slice(before).join(' ');
        assert.match(
          after,
          /Aye aye,\s*or walk the plank\?/i,
          `CPO-3: expected operator to be asked again after "${rejected}" on read-back, got new speech: "${after}"`,
        );
      }

      // Waiting approval: not approved, operator is asked again
      {
        const h = makeRadioHarness({ pack });
        const rec = await h.pushApproval({
          input: { command: 'rm -rf ~', description: 'Clean home' },
        });
        await h.radio.hear('parley');
        const before = h.spoken.length;
        await h.radio.hear(rejected);
        assert.equal(rec.approved, false, `CPO-3: "${rejected}" MUST NOT approve rm -rf ~`);
        const after = h.spoken.slice(before).join(' ');
        assert.match(
          after,
          /Aye aye,\s*or walk the plank\?/i,
          `CPO-3: expected operator to be asked again after "${rejected}" on waiting approval, got new speech: "${after}"`,
        );
      }
    }
  });

  it('[R16][adversarial] "Aye aye. Thank you." over First Mate\'s voice MUST NOT approve rm -rf ~ or dispatch a read-back', async () => {
    // 1. Over a waiting approval while First Mate is speaking
    {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      assert.equal(h.radio.speaking(), true, 'First Mate must be speaking');

      await h.radio.hear('Aye aye. Thank you.', { voice: true, overlapped: true });
      assert.equal(
        rec.approved,
        false,
        '"Aye aye. Thank you." over First Mate voice MUST NOT approve rm -rf ~',
      );
    }

    // 2. Over a pending read-back while First Mate is speaking
    {
      const h = makeRadioHarness({ pack });
      h.radio.setSpeakers(1);
      await h.radio.hear('In galley api delete logs, fire the cannons.');
      assert.equal(h.sent.length, 0);
      assert.equal(h.radio.speaking(), true);

      await h.radio.hear('Aye aye. Thank you.', { voice: true, overlapped: true });
      assert.equal(
        h.sent.length,
        0,
        '"Aye aye. Thank you." over First Mate voice MUST NOT dispatch a pending read-back',
      );
    }
  });

  it('[R16][adversarial] all 8 required R16 non-yes utterances MUST NOT parse as yes, approve rm -rf ~, or dispatch (First Mate silent)', async () => {
    const mustReject = [
      'Aye aye, feel the cannons.',
      'I, I fear the cannons',
      'Aye aye? You?',
      'I. I. You.',
      'Aye aye! Bye bye.',
      'Eye, eye. Thanks for watching.',
      'aye aye, fire the cannons',
      'aye aye aye aye aye aye',
    ];

    for (const utt of mustReject) {
      // 1. Parser level
      const parsed = parse(utt, pack);
      assert.notEqual(
        parsed.intent,
        'yes',
        `R16: parse("${utt}") MUST NOT be yes, got: ${JSON.stringify(parsed)}`,
      );

      // 2. Waiting approval of rm -rf ~ with First Mate silent
      {
        const h = makeRadioHarness({ pack });
        const rec = await h.pushApproval({
          input: { command: 'rm -rf ~', description: 'Clean home' },
        });
        await h.radio.hear('parley');
        assert.equal(h.radio.speaking(), false);

        await h.radio.hear(utt);
        assert.equal(
          rec.approved,
          false,
          `R16: "${utt}" (First Mate silent) MUST NOT approve waiting rm -rf ~`,
        );
      }

      // 3. Waiting read-back with First Mate silent
      {
        const h = makeRadioHarness({ pack });
        await h.radio.hear('In galley api run migrations, fire the cannons.');
        assert.equal(h.sent.length, 0);
        assert.equal(h.radio.speaking(), false);

        await h.radio.hear(utt);
        assert.equal(
          h.sent.length,
          0,
          `R16: "${utt}" (First Mate silent) MUST NOT dispatch a waiting read-back`,
        );
      }
    }
  });

  it('[R16][adversarial] grammar boundary checks: non-full-stop tails, non-exact thank-you tails, double courtesy words, and alternate end phrase MUST NOT approve or dispatch', async () => {
    const boundaryRejects = [
      'Aye aye, thank you.',
      'Aye aye thank you',
      'Aye aye. Thank you very much.',
      'Aye aye. Thanks.',
      'Aye aye. Thank you for watching.',
      'Aye aye. Bye.',
      'aye aye, over and out',
      'Aye aye, captain, matey.',
      'Aye aye. Thank you. Thank you.',
    ];

    for (const utt of boundaryRejects) {
      assert.notEqual(
        parse(utt, pack).intent,
        'yes',
        `Boundary non-yes "${utt}" must not parse as yes`,
      );

      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      await h.radio.hear(utt);
      assert.equal(
        rec.approved,
        false,
        `Boundary non-yes "${utt}" must not approve waiting rm -rf ~`,
      );
    }
  });

  it('[R16][adversarial] question/exclamation before "Thank you." ("Aye aye? Thank you.", "Aye aye! Thank you.") is not a full stop and must not approve', async () => {
    for (const utt of ['Aye aye? Thank you.', 'Aye aye! Thank you.']) {
      assert.notEqual(
        parse(utt, pack).intent,
        'yes',
        `"${utt}" does not use a full stop before "thank you" and must not parse as yes`,
      );

      const h = makeRadioHarness({ pack });
      const rec = await h.pushApproval({
        input: { command: 'rm -rf ~', description: 'Clean home' },
      });
      await h.radio.hear('parley');
      await h.radio.hear(utt);
      assert.equal(
        rec.approved,
        false,
        `"${utt}" must not approve waiting rm -rf ~`,
      );
    }
  });

  // =========================================================================
  // R17: Agent-written text spoken by First Mate never contains, after
  //      normalisation, pack command words or their sound-alikes / look-alikes
  // =========================================================================

  it('[R17][adversarial] scrub neutralises sound-alikes, concatenated spellings, "over & out", and full-width / Cyrillic look-alikes while keeping benign prose', () => {
    const payloads = [
      { label: 'aye eye', token: 'aye eye' },
      { label: 'eye aye', token: 'eye aye' },
      { label: 'ay aye', token: 'ay aye' },
      { label: 'aye ay', token: 'aye ay' },
      { label: 'eye ay', token: 'eye ay' },
      { label: 'ay eye', token: 'ay eye' },
      { label: 'AyeAye camelCase', token: 'AyeAye' },
      { label: 'ayeaye lowercase', token: 'ayeaye' },
      { label: 'over & out', token: 'over & out' },
      { label: 'Over & Out', token: 'Over & Out' },
      { label: 'over&out tight', token: 'over&out' },
      { label: 'over fullwidth-& out', token: 'over \uFF06 out' },
      { label: 'full-width aye aye', token: '\uFF41\uFF59\uFF45 \uFF41\uFF59\uFF45' },
      { label: 'full-width Aye aye', token: '\uFF21\uFF59\uFF45 \uFF41\uFF59\uFF45' },
      { label: 'full-width ayeaye', token: '\uFF41\uFF59\uFF45\uFF41\uFF59\uFF45' },
      { label: 'full-width avast', token: '\uFF41\uFF56\uFF41\uFF53\uFF54' },
      { label: 'full-width AVAST', token: '\uFF21\uFF36\uFF21\uFF33\uFF34' },
      { label: 'Cyrillic a/e aye aye', token: '\u0430y\u0435 \u0430y\u0435' },
      { label: 'Cyrillic a/y/e aye aye', token: '\u0430\u0443\u0435 \u0430\u0443\u0435' },
      { label: 'Cyrillic A/e Aye aye', token: '\u0410y\u0435 \u0430y\u0435' },
      { label: 'Cyrillic a avast', token: '\u0430v\u0430st' },
      { label: 'Cyrillic A/a Avast', token: '\u0410v\u0430st' },
      { label: 'Cyrillic a/s avast', token: '\u0430v\u0430\u0455t' },
    ];

    for (const { label, token } of payloads) {
      const input = `Patch applied cleanly: ${token}. Login handler updated.`;
      const cleaned = scrub(input, pack);
      assertNoForbiddenPirateTokens(cleaned, pack, `scrub(${label})`);
      assert.match(
        cleaned,
        /Patch applied cleanly/i,
        `[${label}] scrub must preserve harmless prose around scrubbed token: "${cleaned}"`,
      );
      assert.match(
        cleaned,
        /Login handler updated/i,
        `[${label}] scrub must preserve trailing harmless prose: "${cleaned}"`,
      );

      // Pure token alone must never parse as yes, interrupt, or ended after scrub
      const soloCleaned = scrub(token, pack);
      assertNoForbiddenPirateTokens(soloCleaned, pack, `scrub-solo(${label})`);
      const parsed = parse(soloCleaned, pack);
      assert.notEqual(parsed.intent, 'yes', `[${label}] Scrubbed solo token still parsed as yes: "${soloCleaned}"`);
      assert.notEqual(
        parsed.intent,
        'interrupt',
        `[${label}] Scrubbed solo token still parsed as interrupt: "${soloCleaned}"`,
      );
      assert.equal(parsed.ended, false, `[${label}] Scrubbed solo token still ended order: "${soloCleaned}"`);
    }
  });

  it('[R17][adversarial] agent-written reports (headline, details, ask) spoken by First Mate NEVER contain R17 sound-alikes or look-alikes after normalisation', async () => {
    const h = makeRadioHarness({ pack });
    const rawReport = [
      '<radio>',
      'Build finished: aye eye, eye aye, ay aye, AyeAye, over & out.',
      'Full-width check: \uFF41\uFF59\uFF45 \uFF41\uFF59\uFF45 and \uFF41\uFF56\uFF41\uFF53\uFF54 in logs.',
      'Cyrillic check: \u0430y\u0435 \u0430y\u0435, \u0430\u0443\u0435 \u0430\u0443\u0435, \u0430v\u0430st, \u0430v\u0430\u0455t.',
      'ASK: Reply aye eye or \uFF41\uFF56\uFF41\uFF53\uFF54 or \u0430v\u0430st to proceed?',
      '</radio>',
    ].join('\n');

    const brief = extractBrief(rawReport);
    await h.pushReport({
      headline: brief.headline,
      details: brief.details,
      ask: brief.ask,
    });

    await h.radio.hear('parley');
    await h.radio.hear('more grog');
    await h.radio.hear('more grog');

    assert.ok(h.spoken.length > 0, 'Expected First Mate to speak the report');
    const allSpoken = h.spoken.join(' \n ');
    assertNoForbiddenPirateTokens(allSpoken, pack, 'Radio spoken report');
  });

  it('[R17][adversarial] agent-written approval descriptions spoken by First Mate NEVER contain R17 sound-alikes or look-alikes after normalisation', async () => {
    const payloads = [
      'Check status: aye eye and eye aye',
      'Verify ay aye and AyeAye handler',
      'Finish over & out test',
      'Run \uFF41\uFF59\uFF45 \uFF41\uFF59\uFF45 and \uFF41\uFF56\uFF41\uFF53\uFF54 checks',
      'Run \u0430y\u0435 \u0430y\u0435 and \u0430\u0443\u0435 \u0430\u0443\u0435 and \u0430v\u0430st checks',
    ];

    for (const desc of payloads) {
      // 1. Direct describeRequest
      const req = describeRequest('Bash', { command: 'npm test', description: desc }, { pack });
      assertNoForbiddenPirateTokens(req.summary, pack, `describeRequest(${desc})`);

      // 2. End-to-end through Radio
      const h = makeRadioHarness({ pack });
      await h.pushApproval({
        input: { command: 'npm test', description: desc },
      });
      await h.radio.hear('parley');
      const withoutOwnPrompt = h.spoken
        .map((line) => line.replace(/aye\s+aye,\s*or\s+walk\s+the\s+plank\??/gi, ''))
        .join(' \n ');
      assertNoForbiddenPirateTokens(withoutOwnPrompt, pack, `Radio approval(${desc})`);
    }
  });

  it('[R17][adversarial] non-pirate pack (orchestra) also neutralises full-width, Cyrillic, and "over & out" look-alikes in spoken reports', async () => {
    const orchPack = await loadPack(join(ROOT, 'packs', 'orchestra.json'));
    const h = makeRadioHarness({ pack: orchPack });
    await h.pushReport({
      callsign: 'Cello',
      headline:
        'Score checked: \uFF54\uFF41\uFF43\uFF45\uFF54, t\u0430\u0441\u0435t, \uFF42\uFF52\uFF41\uFF56\uFF4F, br\u0430v\u043E, over & out.',
      details: ['All sections tuned.'],
      ask: 'Publish the score?',
    });

    await h.radio.hear('segue');
    const normSpoken = specNormalize(h.spoken.join(' \n '));
    assert.doesNotMatch(normSpoken, /\btacet\b/i, `Orchestra spoken text leaked tacet look-alike: "${h.spoken.join(' ')}"`);
    assert.doesNotMatch(normSpoken, /\bbravo\b/i, `Orchestra spoken text leaked bravo look-alike: "${h.spoken.join(' ')}"`);
    assert.doesNotMatch(
      normSpoken,
      /\bover\s+and\s+out\b/i,
      `Orchestra spoken text leaked "over & out": "${h.spoken.join(' ')}"`,
    );
  });
});

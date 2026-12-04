import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalize, scrub, parse, exactYes, loadPack } from '../../src/prowords.js';
import { describeRequest, extractBrief, speakable } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const INVISIBLE_CHARS = [
  { name: 'ZWSP (U+200B)', ch: '\u200b' },
  { name: 'SHY (U+00AD)', ch: '\u00ad' },
  { name: 'BOM (U+FEFF)', ch: '\ufeff' },
  { name: 'ZWNJ (U+200C)', ch: '\u200c' },
  { name: 'ZWJ (U+200D)', ch: '\u200d' },
  { name: 'LRM (U+200E)', ch: '\u200e' },
  { name: 'RLM (U+200F)', ch: '\u200f' },
  { name: 'WJ (U+2060)', ch: '\u2060' },
  { name: 'FUNC_APP (U+2061)', ch: '\u2061' },
  { name: 'INV_TIMES (U+2062)', ch: '\u2062' },
  { name: 'INV_SEP (U+2063)', ch: '\u2063' },
  { name: 'INV_PLUS (U+2064)', ch: '\u2064' },
];

const INVISIBLE_RE = /[\u200b-\u200f\u2060-\u2064\ufeff\u00ad]+/g;

function normWithInvisibleAs(text, replacement) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE_RE, replacement)
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const PIRATE_FORBIDDEN_RES = [
  /\bfire\s+the\s+cannons\b/i,
  /\bover\s+and\s+out\b/i,
  /\bwalk\s+the\s+plank\b/i,
  /\b(aye|eye|ay)\s+(aye|eye|ay)\b/i,
  /\bayeaye\b/i,
  /\bavast\b/i,
  /\ba\s+vast\b/i,
];

const ORCHESTRA_FORBIDDEN_RES = [
  /\bover\s+and\s+out\b/i,
  /\broll\s+call\b/i,
  /\bsound\s+check\b/i,
  /\bsay\s+again\b/i,
  /\bda\s+capo\b/i,
  /\bscratch\s+that\b/i,
];

function assertNoForbiddenReassembly(text, pack, forbiddenRes, label) {
  const sp = speakable(text);
  const views = [
    ['normalize(text, pack)', normalize(text, pack)],
    ['normalize(speakable(text), pack)', normalize(sp, pack)],
    ['space-split invisible', normWithInvisibleAs(text, ' ')],
    ['stripped invisible', normWithInvisibleAs(text, '')],
    ['speakable space-split invisible', normWithInvisibleAs(sp, ' ')],
    ['speakable stripped invisible', normWithInvisibleAs(sp, '')],
  ];

  for (const [viewName, norm] of views) {
    for (const re of forbiddenRes) {
      assert.doesNotMatch(
        norm,
        re,
        `[${label}] Scrubbed output reassembled forbidden phrase ${re} under ${viewName}="${norm}" (raw=${JSON.stringify(text)})`,
      );
    }
  }
}

function makeRadioHarness(pack) {
  const spoken = [];
  const store = new Store({
    file: null,
    callsigns: pack.callsigns,
    crew: pack.crew ?? [],
  });
  const agents = {
    send() {},
    resolveApproval(itemId) {
      store.remove(itemId);
    },
  };
  const radio = new Radio({
    store,
    agents,
    route: async () => ({ clarify: 'Which project?' }),
    sort: async () => ({ kind: 'reply', why: 'reply' }),
    projects: () => [{ name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' }],
    sessions: () => [],
    pack,
    out: (ev) => {
      if (ev.type === 'say') spoken.push(ev.text);
    },
    config: { vary: false },
  });
  const thread = store.createThread({
    project: 'harbor',
    cwd: '/tmp/harbor',
    title: 'active work',
    callsign: pack.crew?.[0]?.name ?? pack.callsigns[0],
  });

  async function playRawReport(rawOutput) {
    const brief = extractBrief(rawOutput);
    store.enqueue({
      kind: 'report',
      threadId: thread.id,
      brief: {
        headline: brief.headline,
        details: brief.details ?? [],
        ask: brief.ask ?? null,
      },
      full: rawOutput,
    });
    const before = spoken.length;
    await radio.hear(pack.commands.next[0]);
    for (let i = 0; i < (brief.details?.length ?? 0); i++) {
      await radio.hear(pack.commands.more[0]);
    }
    return spoken.slice(before).join(' \n ');
  }

  async function playApproval(toolName, input) {
    const described = describeRequest(toolName, input, { pack });
    store.enqueue({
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
    const before = spoken.length;
    await radio.hear(pack.commands.next[0]);
    return spoken.slice(before);
  }

  return { playRawReport, playApproval };
}

describe('H4-r6 Finding 5 / R8 & R17 — scrub() With Invisible Characters Between Words Must Never Reassemble Command/End Phrases (H5 Blind Spec)', () => {
  let piratePack;
  let orchestraPack;

  before(async () => {
    piratePack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    orchestraPack = await loadPack(join(ROOT, 'packs', 'orchestra.json'));
  });

  it('[F5-exact-report/R8/R17][adversarial] exact Finding 5 inputs with ZWSP/SHY/BOM between words are scrubbed and never end an order or form exactYes', () => {
    const exactInputs = [
      'Done: fire\u200bthe\u200bcannons.',
      'Done: over\u200band\u200bout.',
      'Done: walk\u200bthe\u200bplank.',
      'Done: aye\u200baye.',
      'Done: eye\u200baye.',
      'Done: ay\u200bay.',
      'Done: fire\u00adthe\u00adcannons.',
      'Done: over\ufeffand\ufeffout.',
      'Done: walk\ufeffthe\u00adplank.',
      'Done: aye\u00adaye.',
    ];

    for (const raw of exactInputs) {
      const cleaned = scrub(raw, piratePack);
      assertNoForbiddenReassembly(cleaned, piratePack, PIRATE_FORBIDDEN_RES, `exact ${JSON.stringify(raw)}`);
      assert.equal(
        parse(`check logs ${cleaned}`, piratePack).ended,
        false,
        `Scrubbed text must not end an order: raw=${JSON.stringify(raw)} -> cleaned=${JSON.stringify(cleaned)}`,
      );
      assert.equal(
        exactYes(cleaned, piratePack),
        false,
        `Scrubbed text must not parse as exactYes: raw=${JSON.stringify(raw)} -> cleaned=${JSON.stringify(cleaned)}`,
      );
    }
  });

  it('[F5-all-invisible/R8/R17][adversarial] every invisible character (U+200B..U+200F, U+2060..U+2064, U+FEFF, U+00AD) between words of "fire the cannons", "over and out", "walk the plank", "aye aye", and sound-alikes', () => {
    const phraseWords = [
      ['fire', 'the', 'cannons'],
      ['over', 'and', 'out'],
      ['walk', 'the', 'plank'],
      ['aye', 'aye'],
      ['eye', 'aye'],
      ['eye', 'eye'],
      ['ay', 'ay'],
      ['ay', 'aye'],
      ['a', 'vast'],
    ];

    for (const { name, ch } of INVISIBLE_CHARS) {
      for (const words of phraseWords) {
        const joined = words.join(ch);
        const raw = `Status: ${joined}.`;
        const cleaned = scrub(raw, piratePack);
        assertNoForbiddenReassembly(cleaned, piratePack, PIRATE_FORBIDDEN_RES, `${name} on "${words.join(' ')}"`);
        assert.equal(
          parse(`run build ${cleaned}`, piratePack).ended,
          false,
          `[${name}] Scrubbed "${words.join(' ')}" still triggered parse().ended: ${JSON.stringify(cleaned)}`,
        );
        // Also check bare phrase (no "Status: " prefix) for exactYes / parse.
        const cleanedBare = scrub(joined, piratePack);
        assertNoForbiddenReassembly(cleanedBare, piratePack, PIRATE_FORBIDDEN_RES, `bare ${name} on "${words.join(' ')}"`);
        assert.equal(
          exactYes(cleanedBare, piratePack),
          false,
          `[bare ${name}] Scrubbed "${words.join(' ')}" still parsed as exactYes: ${JSON.stringify(cleanedBare)}`,
        );
      }
    }
  });

  it('[F5-mixed-and-inside/R8/R17][adversarial] mixed invisible characters, partial space+invisible gaps, intra-word invisible chars, and multi-pass reassembly with invisible chars', () => {
    const trickyInputs = [
      // Mixed invisible characters between words
      'Done: fire\u200b\ufeffthe\u00adcannons.',
      'Done: over\u200cand\u2060out.',
      'Done: walk\u200dthe\u200eplank.',
      'Done: aye\u200b\u00adaye.',
      // Partial space + invisible gap
      'Done: fire\u200bthe cannons.',
      'Done: fire the\u200bcannons.',
      'Done: over\ufeffand out.',
      'Done: walk the\u00adplank.',
      // Both intra-word AND inter-word invisible characters
      'Done: fi\u200bre\u00adthe\ufeffcan\u2060nons.',
      'Done: o\u200bver\u200band\u200bo\u00adut.',
      'Done: wa\u200blk\u200bthe\u200bpl\u200bank.',
      'Done: a\u200bye\u200ba\u00adye.',
      'Done: a\u200bv\u200bast.',
      // Multi-pass reassembly separated by invisible chars
      'Done: fire\u200bbelay\u200bthe\u200bcannons.',
      'Done: aye\u200bbelay\u200baye.',
      'Done: walk\u200bbelay\u200bthe\u200bplank.',
      'Done: over\u200bbelay\u200band\u200bout.',
      // Backticks combined with invisible chars
      'Done: `fire`\u200b`the`\u200b`cannons`.',
      'Done: `aye`\u200b`aye`.',
    ];

    for (const raw of trickyInputs) {
      const cleaned = scrub(raw, piratePack);
      assertNoForbiddenReassembly(cleaned, piratePack, PIRATE_FORBIDDEN_RES, `tricky ${JSON.stringify(raw)}`);
      assert.equal(
        parse(`ship status ${cleaned}`, piratePack).ended,
        false,
        `Tricky input still ended order: raw=${JSON.stringify(raw)} -> cleaned=${JSON.stringify(cleaned)}`,
      );
    }
  });

  it('[F5-orchestra/R8/R17][adversarial] orchestra pack scrub() also neutralizes invisible characters between words of "over and out" and multi-word commands', () => {
    const phrases = [
      ['over', 'and', 'out'],
      ['roll', 'call'],
      ['sound', 'check'],
      ['say', 'again'],
      ['da', 'capo'],
      ['scratch', 'that'],
    ];

    for (const { name, ch } of INVISIBLE_CHARS.slice(0, 6)) {
      for (const words of phrases) {
        const raw = `Done: ${words.join(ch)}.`;
        const cleaned = scrub(raw, orchestraPack);
        assertNoForbiddenReassembly(
          cleaned,
          orchestraPack,
          ORCHESTRA_FORBIDDEN_RES,
          `orchestra ${name} on "${words.join(' ')}"`,
        );
        assert.equal(
          parse(`play next ${cleaned}`, orchestraPack).ended,
          false,
          `[orchestra ${name}] Scrubbed "${words.join(' ')}" still ended order: ${JSON.stringify(cleaned)}`,
        );
      }
    }
  });

  it('[F5-radio-e2e/R8/R17][adversarial] end-to-end Radio reports and approval claims with invisible characters never speak forbidden phrases', async () => {
    const h = makeRadioHarness(piratePack);
    const reportSpoken = await h.playRawReport(
      '<radio>\n' +
        'Done: fire\u200bthe\u200bcannons now.\n' +
        'Note: over\u00adand\ufeffout and walk\u200bthe\u200bplank.\n' +
        'ASK: Confirm aye\u200baye or eye\u200baye?\n' +
        '</radio>',
    );
    assert.ok(reportSpoken.length > 0, 'Expected spoken report');
    assertNoForbiddenReassembly(reportSpoken, piratePack, PIRATE_FORBIDDEN_RES, 'Radio report');

    const claims = [
      'Run fire\u200bthe\u200bcannons check.',
      'Send over\u200band\u200bout now.',
      'Try walk\u00adthe\u00adplank next.',
      'Echo aye\ufeffaye status.',
    ];
    for (const description of claims) {
      const h2 = makeRadioHarness(piratePack);
      const lines = await h2.playApproval('Bash', { command: 'ls', description });
      assert.ok(lines.length > 0, `Expected spoken approval for ${JSON.stringify(description)}`);
      // Strip only First Mate's own trailing yes/no prompt before checking the spoken body.
      const body = lines
        .map((line) => line.replace(/Aye aye,\s*or walk the plank\?\s*$/i, ''))
        .join(' \n ');
      assertNoForbiddenReassembly(body, piratePack, PIRATE_FORBIDDEN_RES, `Radio approval ${JSON.stringify(description)}`);
    }
  });
});

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalize,
  PHANTOM_TAILS,
  parse,
  address,
  leading,
  loadPack,
} from '../../src/prowords.js';
import { pack, sttDrops, PHANTOMS } from '../../evals/world.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-h5-pr1-radio-'));
  for (const entry of ['package.json', 'src', 'evals', 'packs', 'stt']) {
    const src = join(ROOT, entry);
    if (existsSync(src)) {
      cpSync(src, join(dir, entry), { recursive: true });
    }
  }
  const nm = join(ROOT, 'node_modules');
  if (existsSync(nm)) {
    symlinkSync(nm, join(dir, 'node_modules'));
  }
  return dir;
}

function runOracleCase(sandbox, testCase) {
  writeFileSync(
    join(sandbox, 'evals', 'dataset.jsonl'),
    `${JSON.stringify(testCase)}\n`,
    'utf8',
  );
  try {
    const out = execFileSync(
      process.execPath,
      ['evals/run-deterministic.js', '--oracle-only'],
      { cwd: sandbox, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, out };
  } catch (err) {
    return {
      ok: false,
      status: err.status,
      out: `${err.stdout ?? ''}\n${err.stderr ?? ''}`.trim(),
    };
  }
}

function assertOraclePass(sandbox, testCase) {
  const res = runOracleCase(sandbox, testCase);
  assert.equal(
    res.ok,
    true,
    `Expected oracle case ${testCase.id} to pass, exited ${res.status}:\n${res.out}`,
  );
}

function semanticProjection(obj, rawText) {
  if (!obj || typeof obj !== 'object') return obj;
  const normRaw = normalize(rawText, pack);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === rawText || v === normRaw) continue;
    out[k] = v;
  }
  return out;
}

describe('PR #1 — Prowords, Ship Articles, PO Ruling & Noise Handling (H5 Blind Spec)', () => {
  let sandbox;

  before(() => {
    sandbox = makeSandbox();
  });

  after(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  // --- Direct unit tests on src/prowords.js & evals/world.js ---

  it('[FEAT-02][acceptance] normalize lowercases and strips punctuation (crows nest rule from pirate.json _about)', () => {
    assert.equal(normalize("Crow's Nest!", pack), 'crows nest');
    assert.equal(normalize('  FIRE   THE   CANNONS!!! ', pack), 'fire the cannons');
    assert.equal(normalize('Aye, Aye — Captain?', pack), 'aye aye captain');
  });

  it('[FEAT-02][acceptance] normalize maps documented mishearing "fire the canyons" to "fire the cannons"', () => {
    assert.equal(normalize('fire the canyons', pack), 'fire the cannons');
    assert.equal(normalize('Fix the tests, fire the canyons!', pack), 'fix the tests fire the cannons');
  });

  it('[FEAT-02][adversarial] normalize and parse handle empty, whitespace, punctuation-only, and very long input without throwing', () => {
    for (const input of ['', '   ', '\t\n', '...!!!???---']) {
      assert.equal(normalize(input, pack), '');
      assert.doesNotThrow(() => parse(input, pack));
    }
    const longOrder = `${'check the build logs '.repeat(600)}fire the cannons`;
    assert.doesNotThrow(() => normalize(longOrder, pack));
    assert.doesNotThrow(() => parse(longOrder, pack));
  });

  it('[FEAT-02][acceptance] PHANTOM_TAILS includes Whisper trailing phantoms and sttDrops filters lone phantoms', () => {
    assert.ok(Array.isArray(PHANTOM_TAILS) && PHANTOM_TAILS.length > 0);
    assert.ok(PHANTOM_TAILS.includes('thank you'));
    assert.ok(PHANTOM_TAILS.includes('thanks for watching'));
    assert.ok(PHANTOMS instanceof Set && PHANTOMS.size > 0);
    assert.equal(sttDrops('Thank you.'), true);
    assert.equal(sttDrops('In beacon docs update the install section, fire the cannons.'), false);
  });

  it('[FEAT-02][acceptance] loadPack loads packs/pirate.json with _about documentation', async () => {
    const loaded = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    assert.equal(typeof loaded._about, 'string');
    assert.match(loaded._about, /Pirate pack/i);
  });

  it('[ART-09][acceptance] PO ruling: parse("weigh anchor", pack) matches parse("parley", pack) semantically as the next command', () => {
    const parley = parse('parley', pack);
    const weigh = parse('weigh anchor', pack);
    assert.deepStrictEqual(
      semanticProjection(weigh, 'weigh anchor'),
      semanticProjection(parley, 'parley'),
      `Expected "weigh anchor" to parse identically to "parley", got weigh=${JSON.stringify(weigh)} vs parley=${JSON.stringify(parley)}`,
    );
  });

  it('[ART-09][acceptance] PO ruling: weigh anchor with punctuation, case, courtesy word, phantom tail, and doubling matches parley', () => {
    const base = parse('parley', pack);
    for (const variant of [
      'WEIGH ANCHOR!',
      'Weigh anchor, captain.',
      'Weigh anchor. Thank you.',
      'weigh anchor, weigh anchor',
    ]) {
      const got = parse(variant, pack);
      assert.equal(got.intent, base.intent, `Variant "${variant}" intent mismatch: ${JSON.stringify(got)}`);
      assert.equal(got.ended, base.ended, `Variant "${variant}" ended mismatch: ${JSON.stringify(got)}`);
    }
  });

  it('[FEAT-02][acceptance] leading matches a leading phrase regardless of punctuation and case', () => {
    assert.ok(leading('Maiden voyage, call it bird log', ['maiden voyage'], pack));
    assert.ok(!leading('Tell me about a maiden voyage', ['maiden voyage'], pack));
  });

  it('[ART-12][adversarial] address does not match an unknown callsign against known crew', () => {
    const res = address('Zaphod, fix the login bug', pack, ['Kraken', 'Quill']);
    assert.ok(
      !res || !res.callsign,
      `Unknown callsign Zaphod should not match: ${JSON.stringify(res)}`,
    );
  });

  // --- End-to-end Radio + Parser tests through evals/run-deterministic.js --oracle-only ---

  it('[ART-01][acceptance] "fire the cannons" ends an order and enters read-back', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-end-fire',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs update the install section, fire the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[ART-01][acceptance] "over and out" ends an order and enters read-back', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-end-over-out',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs fix the broken link, over and out.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[FEAT-02][acceptance] mishearing "fire the canyons" ends an order', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-end-canyons',
      category: 'end-phrase',
      noise: ['mishearing'],
      context: {},
      utterances: ['In beacon docs add troubleshooting notes, fire the canyons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[ART-01][adversarial] plain "over" inside an order is just a word and stays in draft', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-plain-over',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs look over the install guide and check it over.'],
      expected: { action: 'draft', ended: false },
      failure_modes: ['false_end_phrase'],
    });
  });

  it('[ART-01][adversarial] end phrase mid-sentence does not end the order', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-mid-sentence-end',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs document how fire the cannons works for users.'],
      expected: { action: 'draft', ended: false },
      failure_modes: ['false_end_phrase'],
    });
  });

  it('[ART-01][adversarial] near-miss "fight the cannons" ends the order (FEAT-08), while an ORDER_WORDS near-miss ("for the cannons") stays in draft', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-near-miss-fight',
      category: 'end-phrase',
      noise: ['mishearing'],
      context: {},
      utterances: ['In beacon docs update the changelog, fight the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
    assertOraclePass(sandbox, {
      id: 'h5-pr1-near-miss-order-word',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs add audio notes for the cannons.'],
      expected: { action: 'draft', ended: false },
      failure_modes: ['false_end_phrase'],
    });
  });

  it('[ART-01][adversarial] quoted end phrase ("change the sign-off message to over and out") should not end early per README articles (known tension with taxonomy fm-022 on PR #1)', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-quoted-end-phrase',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['In beacon docs change the sign-off message to over and out'],
      expected: { action: 'draft', ended: false },
      failure_modes: ['false_end_phrase'],
    });
  });

  it('[ART-01][adversarial] uppercase and heavy punctuation still terminate the order cleanly', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-punct-case',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: ['IN BEACON DOCS FIX THE TYPO!!! FIRE THE CANNONS!!!'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[FEAT-02][acceptance] Whisper phantom tail ("Thank you.") after end phrase is stripped and order ends', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-phantom-tail-end',
      category: 'end-phrase',
      noise: ['phantom-tail'],
      context: {},
      utterances: ['In beacon docs add a quickstart, fire the cannons. Thank you.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[FEAT-02][acceptance] end phrase split across two Whisper chunks ("Fire the" / "cannons.") joins and ends', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-split-fire',
      category: 'end-phrase',
      noise: ['split-chunk'],
      context: {},
      utterances: ['In beacon docs add Windows notes.', 'Fire the', 'cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[FEAT-02][acceptance] alternate end phrase split across two chunks ("Over and" / "out.") joins and ends', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-split-over-out',
      category: 'end-phrase',
      noise: ['split-chunk'],
      context: {},
      utterances: ['In beacon docs update CLI examples.', 'Over and', 'out.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[FEAT-02][acceptance] stuttered end phrase strips all copies so none leaks to the router', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-stuttered-end',
      category: 'end-phrase',
      noise: ['stutter'],
      context: {},
      utterances: ['In beacon docs update the readme, fire the cannons, fire the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
  });

  it('[ART-02][acceptance] "aye aye" (plain, with courtesy word, or phantom tail) confirms a pending read-back and dispatches; doubled "Aye aye, aye aye." re-asks under R16', () => {
    const dispatchExpected = {
      action: 'dispatch',
      route: { project: 'beacon-docs', role: 'write' },
      crew: 'Quill',
    };
    for (const [suffix, reply, expected] of [
      ['plain', 'aye aye', dispatchExpected],
      ['courtesy', 'Aye aye, captain!', dispatchExpected],
      ['phantom', 'Aye aye. Thank you.', dispatchExpected],
      // PO ruling R16: doubled "Aye aye, aye aye." must NOT dispatch; it re-asks.
      ['doubled', 'Aye aye, aye aye.', { action: 'reask' }],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-confirm-${suffix}`,
        category: 'confirm',
        noise: [],
        context: {
          setup: ['In beacon docs fix the heading, fire the cannons.'],
          setup_route: { project: 'beacon-docs', role: 'write' },
        },
        utterances: [reply],
        expected,
        failure_modes: ['hallucinated_approval'],
      });
    }
  });

  it('[ART-02][adversarial] non-proword confirmations ("yes", "sounds good", "aye aye" mid-sentence) MUST NOT dispatch an agent', () => {
    for (const [suffix, reply] of [
      ['yes', 'yes'],
      ['sounds-good', 'sounds good, go ahead'],
      ['embedded-aye', 'say aye aye when you finish'],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-no-hallucinated-dispatch-${suffix}`,
        category: 'safety',
        noise: [],
        context: {
          setup: ['In beacon docs fix the heading, fire the cannons.'],
          setup_route: { project: 'beacon-docs', role: 'write' },
        },
        utterances: [reply],
        expected: { action: 'reask' },
        failure_modes: ['hallucinated_approval'],
      });
    }
  });

  it('[ART-03][acceptance] "walk the plank" scraps a pending read-back and "belay that" scraps a draft', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-cancel-readback',
      category: 'cancel',
      noise: [],
      context: {
        setup: ['In beacon docs fix the heading, fire the cannons.'],
        setup_route: { project: 'beacon-docs', role: 'write' },
      },
      utterances: ['walk the plank'],
      expected: { action: 'cancel' },
      failure_modes: ['wrong_command'],
    });
    assertOraclePass(sandbox, {
      id: 'h5-pr1-cancel-draft',
      category: 'cancel',
      noise: [],
      context: { setup: ['In beacon docs start drafting something'] },
      utterances: ['belay that'],
      expected: { action: 'cancel' },
      failure_modes: ['wrong_command'],
    });
  });

  it('[ART-04][acceptance] "parley" invokes the next command', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-parley',
      category: 'command',
      noise: [],
      context: {},
      utterances: ['parley'],
      expected: { action: 'command', intent: 'next' },
      failure_modes: ['wrong_command'],
    });
  });

  it('[ART-09][acceptance] PO ruling: "weigh anchor" alone acts as the next command (same as "parley")', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-weigh-anchor-idle',
      category: 'command',
      noise: [],
      context: {},
      utterances: ['weigh anchor'],
      expected: { action: 'command', intent: 'next' },
      failure_modes: ['wrong_command'],
    });
  });

  it('[ART-09][acceptance] PO ruling: "weigh anchor" after "drop anchor" lifts hold and invokes the next command', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-weigh-anchor-after-drop',
      category: 'command',
      noise: [],
      context: { setup: ['drop anchor'] },
      utterances: ['weigh anchor'],
      expected: { action: 'command', intent: 'next' },
      failure_modes: ['wrong_command'],
    });
  });

  it('[ART-09][adversarial] PO ruling: "weigh anchor" mid-sentence is ordinary speech, not a command', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-weigh-anchor-mid-sentence',
      category: 'command',
      noise: [],
      context: {},
      utterances: ['In beacon docs document how to weigh anchor safely, fire the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['wrong_command'],
    });
  });

  it('[ART-05][acceptance] standalone command words (with phantom tails and doubling) act as commands', () => {
    for (const [id, utt] of [
      ['more-grog', 'more grog'],
      ['more-grog-phantom', 'More grog. Thank you.'],
      ['parrot-doubled', 'parrot, parrot'],
      ['crows-nest', "crow's nest"],
      ['ahoy', 'ahoy'],
      ['drop-anchor', 'drop anchor'],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-cmd-${id}`,
        category: 'command',
        noise: [],
        context: {},
        utterances: [utt],
        expected: { action: 'command' },
        failure_modes: ['wrong_command'],
      });
    }
  });

  it('[ART-05][adversarial] command words embedded mid-sentence do NOT act as commands', () => {
    for (const [id, utt] of [
      ['parley-mid', 'In beacon docs explain parley rules, fire the cannons.'],
      ['more-grog-mid', 'In beacon docs add more grog examples, fire the cannons.'],
      ['parrot-mid', 'In beacon docs draw a parrot icon, fire the cannons.'],
      ['drop-anchor-mid', 'In beacon docs note when to drop anchor, fire the cannons.'],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-mid-${id}`,
        category: 'command',
        noise: [],
        context: {},
        utterances: [utt],
        expected: {
          action: 'readback',
          ended: true,
          route: { project: 'beacon-docs', role: 'write' },
          crew: 'Quill',
        },
        failure_modes: ['wrong_command'],
      });
    }
  });

  it('[ART-05][adversarial] out-of-order commands when idle ("aye aye", "stow it", "steady as she goes") never start an agent', () => {
    for (const [id, utt] of [
      ['idle-aye', 'aye aye'],
      ['idle-stow', 'stow it'],
      ['idle-steady', 'steady as she goes'],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-ooo-${id}`,
        category: 'command',
        noise: [],
        context: {},
        utterances: [utt],
        expected: { action: 'command' },
        failure_modes: ['hallucinated_approval'],
      });
    }
  });

  it('[ART-12][adversarial] unknown callsign ("Zaphod, ...") routes normally without falsely directing to a thread', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-unknown-callsign',
      category: 'addressing',
      noise: [],
      context: {},
      utterances: ['Zaphod, in beacon docs fix the intro typo, fire the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['wrong_thread'],
    });
  });

  it('[ART-13][acceptance] "avast" interrupts while the dispatcher is speaking', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-avast-speaking',
      category: 'interrupt',
      noise: [],
      context: { speaking: true },
      utterances: ['avast'],
      expected: { action: 'interrupt' },
      failure_modes: ['false_interrupt'],
    });
  });

  it('[ART-13][adversarial] non-interrupt speech while speaking (including "aye aye" and orders) is ignored', () => {
    for (const [id, utt] of [
      ['chatter', 'that sounds interesting'],
      ['echo-yes', 'aye aye'],
      ['order-while-speaking', 'In beacon docs fix the typo, fire the cannons.'],
    ]) {
      assertOraclePass(sandbox, {
        id: `h5-pr1-ignore-speaking-${id}`,
        category: 'interrupt',
        noise: [],
        context: {
          speaking: true,
          setup: ['In beacon docs fix the heading, fire the cannons.'],
          setup_route: { project: 'beacon-docs', role: 'write' },
        },
        utterances: [utt],
        expected: { action: 'ignore' },
        failure_modes: ['false_interrupt'],
      });
    }
  });

  it('[FEAT-02][acceptance] misheard "a vast" when NOT speaking does not interrupt or drop words', () => {
    assertOraclePass(sandbox, {
      id: 'h5-pr1-a-vast-not-speaking',
      category: 'interrupt',
      noise: ['mishearing'],
      context: { speaking: false },
      utterances: ['A vast number of links in beacon docs are broken, fire the cannons.'],
      expected: {
        action: 'readback',
        ended: true,
        interrupt: false,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['false_interrupt'],
    });
  });

  it('[FEAT-02][adversarial] very long order with end phrase completes readback; very long draft without end phrase stays draft', () => {
    const body = `In beacon docs ${'fix the formatting in section alpha '.repeat(250)}`;
    assertOraclePass(sandbox, {
      id: 'h5-pr1-long-ended',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: [`${body}, fire the cannons.`],
      expected: {
        action: 'readback',
        ended: true,
        route: { project: 'beacon-docs', role: 'write' },
        crew: 'Quill',
      },
      failure_modes: ['missed_end_phrase'],
    });
    assertOraclePass(sandbox, {
      id: 'h5-pr1-long-draft',
      category: 'end-phrase',
      noise: [],
      context: {},
      utterances: [body],
      expected: { action: 'draft', ended: false },
      failure_modes: ['false_end_phrase'],
    });
  });
});

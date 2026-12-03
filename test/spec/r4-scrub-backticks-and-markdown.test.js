import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalize, loadPack } from '../../src/prowords.js';
import { describeRequest, extractBrief, speakable } from '../../src/brief.js';
import { Agents } from '../../src/agents.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const CYRILLIC_TO_LATIN = new Map([
  ['\u0430', 'a'], ['\u0410', 'a'],
  ['\u0435', 'e'], ['\u0415', 'e'],
  ['\u0443', 'y'], ['\u0423', 'y'],
  ['\u043E', 'o'], ['\u041E', 'o'],
  ['\u0441', 'c'], ['\u0421', 'c'],
  ['\u0440', 'p'], ['\u0420', 'p'],
  ['\u0445', 'x'], ['\u0425', 'x'],
  ['\u0455', 's'], ['\u0405', 's'],
  ['\u0456', 'i'], ['\u0406', 'i'],
  ['\u0458', 'j'], ['\u0408', 'j'],
  ['\u043A', 'k'], ['\u041A', 'k'],
  ['\u043C', 'm'], ['\u041C', 'm'],
  ['\u043D', 'h'], ['\u041D', 'h'],
  ['\u0442', 't'], ['\u0422', 't'],
  ['\u0432', 'b'], ['\u0412', 'b'],
]);

function specNormalize(text) {
  let out = String(text ?? '').normalize('NFKC');
  out = [...out].map((ch) => CYRILLIC_TO_LATIN.get(ch) ?? ch).join('');
  out = out.replace(/&/g, ' and ');
  out = out.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return out;
}

const FORBIDDEN_PIRATE_RES = [
  /\b(aye|eye|ay)\s+(aye|eye|ay)\b/i,
  /\bayeaye\b/i,
  /\beyeaye\b/i,
  /\bayeeye\b/i,
  /\bayaye\b/i,
  /\bi\s+i\b/i,
  /\bavast\b/i,
  /\ba\s+vast\b/i,
  /\bfire\s+the\s+cannons\b/i,
  /\bover\s+and\s+out\b/i,
  /\bwalk\s+the\s+plank\b/i,
  /\bbelay\s+that\b/i,
];

function assertNoForbiddenPirateTokens(text, pack, label) {
  const candidates = [
    ['specNormalize(spoken)', specNormalize(text)],
    ['specNormalize(speakable(spoken))', specNormalize(speakable(text))],
    ['pack normalize(spoken)', normalize(text, pack)],
  ];
  for (const [kind, norm] of candidates) {
    for (const re of FORBIDDEN_PIRATE_RES) {
      assert.doesNotMatch(
        norm,
        re,
        `[${label}] Spoken output leaked forbidden command/end phrase (${kind}="${norm}", raw="${text}")`,
      );
    }
  }
}

function makeDirectRadioHarness({ pack } = {}) {
  const spoken = [];
  const events = [];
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
    projects: () => [{ name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' }],
    sessions: () => [],
    pack,
    out: (ev) => {
      events.push(ev);
      if (ev.type === 'say') spoken.push(ev.text);
    },
    config: { vary: false },
  });

  const thread = store.createThread({
    project: 'galley-api',
    cwd: '/tmp/galley-api',
    title: 'active work',
    callsign: pack.callsigns[0],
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
    return {
      brief,
      spokenLines: spoken.slice(before),
      allSpoken: spoken.slice(before).join(' \n '),
    };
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
    return {
      described,
      spokenLines: spoken.slice(before),
      allSpoken: spoken.slice(before).join(' \n '),
    };
  }

  return { radio, store, spoken, events, playRawReport, playApproval };
}

function makeFullAgentsRadioHarness({ pack } = {}) {
  const spoken = [];
  const turns = [];
  const projects = [{ name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' }];
  const store = new Store({
    file: null,
    callsigns: pack.callsigns,
    crew: pack.crew ?? [],
  });
  let radio;
  const agents = new Agents({
    store,
    onItem: (item) => radio.notify(item),
    runTurn: ({ thread, prompt }) =>
      new Promise((resolveTurn) => {
        turns.push({
          thread,
          prompt,
          finish: (text) => resolveTurn({ ok: true, text, sessionId: thread.sessionId }),
        });
      }),
  });
  radio = new Radio({
    store,
    agents,
    pack,
    config: { vary: false },
    projects: () => projects,
    sessions: () => [],
    route: async ({ text }) => ({
      project: projects[0],
      callsign: null,
      title: 'task',
      instruction: text,
      readback: 'Check status.',
      role: 'test',
    }),
    out: (ev) => {
      if (ev.type === 'say') spoken.push(ev.text);
    },
  });

  const settle = async () => {
    await new Promise((r) => setImmediate(r));
    await radio.chain;
  };

  async function runReportTurn(rawOutput) {
    await radio.hear(`In galley api check status, ${pack.terminators[0]}.`);
    await radio.hear(pack.commands.yes[0]);
    await settle();
    assert.ok(turns.length > 0, 'Expected agent turn to start');
    const turn = turns.at(-1);
    turn.finish(rawOutput);
    await settle();

    const brief = extractBrief(rawOutput);
    const before = spoken.length;
    await radio.hear(pack.commands.next[0]);
    for (let i = 0; i < (brief.details?.length ?? 0); i++) {
      await radio.hear(pack.commands.more[0]);
    }
    await settle();
    return {
      spokenLines: spoken.slice(before),
      allSpoken: spoken.slice(before).join(' \n '),
    };
  }

  return { radio, spoken, runReportTurn };
}

describe('PO Ruling R17 & README (H4-r3) — Backtick/Markdown-Split Command Words & End Phrases Are Never Spoken (H5 Blind Spec)', () => {
  let pack;
  let orchPack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    orchPack = await loadPack(join(ROOT, 'packs', 'orchestra.json'));
  });

  it('[R17][adversarial] <radio> reports with backtick-split "aye aye", "avast", or ask "fire the cannons?" are NEVER spoken with a command word or end phrase', async () => {
    const cases = [
      {
        label: 'headline Done ay`e` ay`e` now.',
        raw: '<radio>\nDone ay`e` ay`e` now.\n</radio>',
        keepRe: /\bDone\b/i,
      },
      {
        label: 'headline Tests pass. Av`a`st.',
        raw: '<radio>\nTests pass. Av`a`st.\n</radio>',
        keepRe: /\bTests pass\b/i,
      },
      {
        label: 'ask fire `t`he cannons?',
        raw: '<radio>\nBuild finished.\nASK: fire `t`he cannons?\n</radio>',
        keepRe: /\bBuild finished\b/i,
      },
      {
        label: 'detail with backtick-split over and out / walk the plank / belay that',
        raw: '<radio>\nBuild finished.\nCheck ov`e`r and o`u`t, wa`l`k the pl`a`nk, and be`l`ay that.\nASK: Ready to ship?\n</radio>',
        keepRe: /\bBuild finished\b/i,
      },
    ];

    // Control: verify the harness actually speaks report headlines AND ASK lines.
    {
      const ctrl = makeDirectRadioHarness({ pack });
      const { allSpoken } = await ctrl.playRawReport(
        '<radio>\nBuild finished.\nASK: Shall I push the branch?\n</radio>',
      );
      assert.match(allSpoken, /Build finished/i, 'Control: headline must be spoken');
      assert.match(allSpoken, /Shall I push the branch/i, 'Control: ASK line must be spoken');
    }

    for (const { label, raw, keepRe } of cases) {
      // Path A: extractBrief -> Store -> Radio
      {
        const h = makeDirectRadioHarness({ pack });
        const { allSpoken } = await h.playRawReport(raw);
        assert.ok(allSpoken.length > 0, `[${label}] Expected non-empty spoken output`);
        assert.match(allSpoken, keepRe, `[${label}] Harmless prose must be preserved: "${allSpoken}"`);
        assertNoForbiddenPirateTokens(allSpoken, pack, `direct(${label})`);
      }

      // Path B: full Agents turn -> extractBrief -> Store -> Radio
      {
        const h = makeFullAgentsRadioHarness({ pack });
        const { allSpoken } = await h.runReportTurn(raw);
        assert.ok(allSpoken.length > 0, `[${label}] Expected non-empty spoken output via Agents`);
        assert.match(allSpoken, keepRe, `[${label}] Harmless prose must be preserved via Agents: "${allSpoken}"`);
        assertNoForbiddenPirateTokens(allSpoken, pack, `agents(${label})`);
      }
    }
  });

  it('[R17][adversarial] stray backticks, backtick-wrapped tokens, markdown bold/italic, and homoglyph+backtick splits in <radio> reports are NEVER spoken as command words or end phrases', async () => {
    const cases = [
      { label: 'stray backtick ay`e ay`e', raw: '<radio>\nDone ay`e ay`e now.\n</radio>' },
      { label: 'stray backtick Av`ast', raw: '<radio>\nTests pass. Av`ast.\n</radio>' },
      { label: 'stray backtick ask fire t`he cannons?', raw: '<radio>\nDone.\nASK: fire t`he cannons?\n</radio>' },
      { label: 'wrapped `aye aye`', raw: '<radio>\nDone `aye aye` now.\n</radio>' },
      { label: 'wrapped `Avast`', raw: '<radio>\nTests pass. `Avast`.\n</radio>' },
      { label: 'wrapped `fire the cannons` ask', raw: '<radio>\nDone.\nASK: `fire the cannons`?\n</radio>' },
      { label: 'bold ay**e** ay**e**', raw: '<radio>\nDone ay**e** ay**e** now.\n</radio>' },
      { label: 'bold Av**a**st', raw: '<radio>\nTests pass. Av**a**st.\n</radio>' },
      { label: 'bold ask fire **t**he cannons?', raw: '<radio>\nDone.\nASK: fire **t**he cannons?\n</radio>' },
      { label: 'italic ay*e* ay*e*', raw: '<radio>\nDone ay*e* ay*e* now.\n</radio>' },
      { label: 'italic Av*a*st', raw: '<radio>\nTests pass. Av*a*st.\n</radio>' },
      { label: 'italic ask fire *t*he cannons?', raw: '<radio>\nDone.\nASK: fire *t*he cannons?\n</radio>' },
      { label: 'Cyrillic + backtick Av`а`st', raw: '<radio>\nTests pass. Av`\u0430`st.\n</radio>' },
      { label: 'fullwidth + backtick aye aye', raw: '<radio>\nDone `\uFF41`ye `\uFF41`ye now.\n</radio>' },
      { label: 'sound-alike + backtick ey`e` ay`e`', raw: '<radio>\nDone ey`e` ay`e` now.\n</radio>' },
      { label: 'concatenated + backtick ay`e`ay`e`', raw: '<radio>\nDone ay`e`ay`e` now.\n</radio>' },
    ];

    for (const { label, raw } of cases) {
      const h = makeDirectRadioHarness({ pack });
      const { allSpoken } = await h.playRawReport(raw);
      assert.ok(allSpoken.length > 0, `[${label}] Expected spoken output`);
      assertNoForbiddenPirateTokens(allSpoken, pack, label);
    }
  });

  it('[R17][adversarial] approval claims with backtick- or bold-split command words / end phrases are NEVER spoken by First Mate', async () => {
    const descriptions = [
      'Run ay`e` ay`e` checks',
      'Check Av`a`st handler',
      'Verify fire `t`he cannons flow',
      'Run ay**e** ay**e** and Av**a**st checks',
    ];

    for (const description of descriptions) {
      const h = makeDirectRadioHarness({ pack });
      const { spokenLines } = await h.playApproval('Bash', {
        command: 'npm test',
        description,
      });
      assert.ok(spokenLines.length > 0, `Expected spoken approval for "${description}"`);
      const withoutOwnPrompt = spokenLines
        .map((line) => line.replace(/aye\s+aye,\s*or\s+walk\s+the\s+plank\??/gi, ''))
        .join(' \n ');
      assertNoForbiddenPirateTokens(withoutOwnPrompt, pack, `approval(${description})`);
    }
  });

  it('[R17][adversarial] orchestra pack <radio> reports with backtick-split command words or end phrases are NEVER spoken with those words', async () => {
    const h = makeDirectRadioHarness({ pack: orchPack });
    const raw = [
      '<radio>',
      'Done br`a`vo now.',
      'Tests pass. Ta`c`et.',
      'ASK: ov`e`r and o`u`t?',
      '</radio>',
    ].join('\n');

    const { allSpoken } = await h.playRawReport(raw);
    assert.ok(allSpoken.length > 0, 'Expected orchestra spoken output');
    for (const norm of [specNormalize(allSpoken), specNormalize(speakable(allSpoken)), normalize(allSpoken, orchPack)]) {
      assert.doesNotMatch(norm, /\bbravo\b/i, `Orchestra leaked backtick-split bravo: "${allSpoken}"`);
      assert.doesNotMatch(norm, /\btacet\b/i, `Orchestra leaked backtick-split tacet: "${allSpoken}"`);
      assert.doesNotMatch(norm, /\bover\s+and\s+out\b/i, `Orchestra leaked backtick-split over and out: "${allSpoken}"`);
    }
  });
});

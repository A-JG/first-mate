import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalize, scrub, parse, exactYes, loadPack } from '../../src/prowords.js';
import { describeRequest, extractBrief, speakable } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function specNormalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const FORBIDDEN_RES = [
  /\b(aye|eye|ay)\s+(aye|eye|ay)\b/i,
  /\bayeaye\b/i,
  /\bavast\b/i,
  /\ba\s+vast\b/i,
  /\bfire\s+the\s+cannons\b/i,
  /\bwalk\s+the\s+plank\b/i,
  /\bover\s+and\s+out\b/i,
];

function assertNoForbiddenPhrase(text, pack, label) {
  const views = [
    ['specNormalize(text)', specNormalize(text)],
    ['specNormalize(speakable(text))', specNormalize(speakable(text))],
    ['normalize(text, pack)', normalize(text, pack)],
  ];
  for (const [kind, norm] of views) {
    for (const re of FORBIDDEN_RES) {
      assert.doesNotMatch(
        norm,
        re,
        `[${label}] Spoken output contained forbidden phrase matching ${re} (${kind}="${norm}", raw="${text}")`,
      );
    }
  }
}

function makeRadioHarness({ pack } = {}) {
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

describe('H4-r5 Finding 6 / R8 & R17 — scrub() Must Neutralize Lone-Apostrophe Window Inflation and >32-Pass Deep Nesting (H5 Blind Spec)', () => {
  let piratePack;
  let orchestraPack;

  before(async () => {
    piratePack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    orchestraPack = await loadPack(join(ROOT, 'packs', 'orchestra.json'));
  });

  it('[F6-apostrophes/R8/R17][adversarial] scrub() directly never lets lone apostrophes preserve "aye aye", "a vast"/"avast", "fire the cannons", "walk the plank", or "over and out" (pirate pack)', () => {
    const inputs = [
      "Done: aye ' ' ' ' ' ' aye now.",
      "Done: aye ’ ’ ’ ’ ’ ’ aye now.",
      "Check aye ' ' ' ' ' ' aye status.",
      "Done: a ' ' ' ' ' ' vast now.",
      "Done: fire ' ' ' ' ' the cannons.",
      "Done: walk ' ' ' ' ' the plank.",
      "Done: over ' ' ' ' ' and out.",
    ];

    for (const raw of inputs) {
      const cleaned = scrub(raw, piratePack);
      assertNoForbiddenPhrase(cleaned, piratePack, `pirate scrub("${raw}")`);
      assert.equal(exactYes(cleaned, piratePack), false, `Cleaned text must not parse as exactYes: "${cleaned}"`);
      assert.equal(parse(`foo ${cleaned}`, piratePack).ended, false, `Cleaned text must not carry an end phrase: "${cleaned}"`);
    }
  });

  it('[F6-apostrophes-orchestra/R8/R17][adversarial] scrub() directly never lets lone apostrophes preserve "over and out" in orchestra pack', () => {
    const inputs = [
      "Done: over ' ' and out.",
      "Done: over ' ' ' ' ' and out.",
      "Done: over ’ ’ and out.",
    ];

    for (const raw of inputs) {
      const cleaned = scrub(raw, orchestraPack);
      assertNoForbiddenPhrase(cleaned, orchestraPack, `orchestra scrub("${raw}")`);
      assert.equal(parse(`foo ${cleaned}`, orchestraPack).ended, false, `Cleaned orchestra text must not end an order: "${cleaned}"`);
    }
  });

  it('[F6-deep-nesting/R8/R17][adversarial] scrub() directly handles >32-deep nested reassembly without leaving "aye aye", "avast"/"a vast", "fire the cannons", "walk the plank", or "over and out"', () => {
    const inputs = [
      {
        label: '31-pair nested aye / a belay vast / aye (231 chars)',
        raw: `Done: aye ${'a '.repeat(31)}belay ${'vast '.repeat(31)}aye now.`,
      },
      {
        label: '32-pair nested aye / a belay vast / aye',
        raw: `Done: aye ${'a '.repeat(32)}belay ${'vast '.repeat(32)}aye now.`,
      },
      {
        label: '35-pair nested fire / a belay vast / the cannons',
        raw: `Done: fire ${'a '.repeat(35)}belay ${'vast '.repeat(35)}the cannons.`,
      },
      {
        label: '35-pair nested walk / a belay vast / the plank',
        raw: `Done: walk ${'a '.repeat(35)}belay ${'vast '.repeat(35)}the plank.`,
      },
      {
        label: '35-pair nested over / a belay vast / and out',
        raw: `Done: over ${'a '.repeat(35)}belay ${'vast '.repeat(35)}and out.`,
      },
    ];

    for (const { label, raw } of inputs) {
      const cleaned = scrub(raw, piratePack);
      assertNoForbiddenPhrase(cleaned, piratePack, label);
      assert.equal(parse(`foo ${cleaned}`, piratePack).ended, false, `[${label}] Cleaned text must not carry an end phrase: "${cleaned}"`);
    }
  });

  it('[F6-reports/R8/R17][adversarial] <radio> reports with lone apostrophes and 31-deep nesting never speak forbidden phrases', async () => {
    const reports = [
      {
        label: 'pirate report: apostrophe aye aye + a vast + fire the cannons',
        pack: piratePack,
        raw: "<radio>\nDone: aye ' ' ' ' ' ' aye now.\nNote: a ' ' ' ' ' ' vast and walk ' ' ' ' ' the plank.\nASK: fire ' ' ' ' ' the cannons?\n</radio>",
      },
      {
        label: 'pirate report: 31-pair deep nesting in headline',
        pack: piratePack,
        raw: `<radio>\nDone: aye ${'a '.repeat(31)}belay ${'vast '.repeat(31)}aye now.\n</radio>`,
      },
      {
        label: 'orchestra report: apostrophe over and out',
        pack: orchestraPack,
        raw: "<radio>\nDone: over ' ' and out.\n</radio>",
      },
    ];

    for (const { label, pack, raw } of reports) {
      const h = makeRadioHarness({ pack });
      const allSpoken = await h.playRawReport(raw);
      assert.ok(allSpoken.length > 0, `[${label}] Expected spoken report`);
      assertNoForbiddenPhrase(allSpoken, pack, label);
    }
  });

  it('[F6-approval-claims/R8/R17][adversarial] double-scrubbed approval claims with lone apostrophes never speak forbidden phrases', async () => {
    const claims = [
      "Check aye ' ' ' ' ' ' aye status.",
      "Check a ' ' ' ' ' ' vast status.",
      "Check fire ' ' ' ' ' the cannons status.",
      "Check walk ' ' ' ' ' the plank status.",
      "Check over ' ' ' ' ' and out status.",
    ];

    for (const description of claims) {
      const h = makeRadioHarness({ pack: piratePack });
      const spokenLines = await h.playApproval('Bash', {
        command: 'ls',
        description,
      });
      assert.ok(spokenLines.length > 0, `Expected spoken approval for "${description}"`);
      // Strip only First Mate's own trailing yes/no prompt before checking the spoken body.
      const body = spokenLines
        .map((line) => line.replace(/Aye aye,\s*or walk the plank\?\s*$/i, ''))
        .join(' \n ');
      assertNoForbiddenPhrase(body, piratePack, `approval("${description}")`);
    }
  });
});

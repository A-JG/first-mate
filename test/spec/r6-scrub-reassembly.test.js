import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalize, scrub, loadPack } from '../../src/prowords.js';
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
  /\bover\s+and\s+out\b/i,
  /\bwalk\s+the\s+plank\b/i,
  /\bbelay\s+that\b/i,
  /\bbelay\b/i,
];

function assertNoReassembledCommandWords(text, pack, label) {
  const views = [
    ['specNormalize(spoken)', specNormalize(text)],
    ['specNormalize(speakable(spoken))', specNormalize(speakable(text))],
    ['normalize(spoken, pack)', normalize(text, pack)],
  ];
  for (const [kind, norm] of views) {
    for (const re of FORBIDDEN_RES) {
      assert.doesNotMatch(
        norm,
        re,
        `[${label}] Spoken output contained reassembled command/end phrase (${kind}="${norm}", raw="${text}")`,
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
    callsign: 'Bones',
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
    await radio.hear('parley');
    for (let i = 0; i < (brief.details?.length ?? 0); i++) {
      await radio.hear('more grog');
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
    await radio.hear('parley');
    return spoken.slice(before);
  }

  return { playRawReport, playApproval };
}

describe('H4-r4 Finding 4 / R8 & R17 — scrub() Must Not Reassemble Command Words or End Phrases Across Passes (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  it('[R8/R17][adversarial] scrub() directly never leaves reassembled "aye aye", "avast"/"a vast", "fire the cannons", or "walk the plank"', () => {
    const inputs = [
      'Done: aye belay aye now.',
      'fire belay the cannons?',
      'Done: a belay vast.',
      'Check aye walk belay the plank aye status.',
      'Check a walk belay the plank vast status.',
      'Done: walk belay the plank now.',
      'Done: walk avast the plank now.',
      'Done: fire avast the cannons now.',
      'Done: aye walk avast the plank aye now.',
    ];

    for (const raw of inputs) {
      const cleaned = scrub(raw, pack);
      assertNoReassembledCommandWords(cleaned, pack, `scrub("${raw}")`);
    }
  });

  it('[R8/R17][adversarial] <radio> report headlines, details, and ASK lines never speak reassembled "aye aye", "avast"/"a vast", "fire the cannons", or "walk the plank"', async () => {
    const reports = [
      {
        label: 'headline aye belay aye + ASK fire belay the cannons?',
        raw: '<radio>\nDone: aye belay aye now.\nASK: fire belay the cannons?\n</radio>',
      },
      {
        label: 'headline a belay vast',
        raw: '<radio>\nDone: a belay vast.\n</radio>',
      },
      {
        label: 'detail walk belay the plank + aye walk avast the plank aye',
        raw: '<radio>\nDone.\nNote: walk belay the plank and aye walk avast the plank aye.\nASK: Ready?\n</radio>',
      },
    ];

    for (const { label, raw } of reports) {
      const h = makeRadioHarness({ pack });
      const allSpoken = await h.playRawReport(raw);
      assert.ok(allSpoken.length > 0, `[${label}] Expected non-empty spoken output`);
      assertNoReassembledCommandWords(allSpoken, pack, `report(${label})`);
    }
  });

  it('[R8/R17][adversarial] double-scrubbed approval claims never speak reassembled "aye aye", "avast"/"a vast", "fire the cannons", or "walk the plank"', async () => {
    const claims = [
      'Check aye walk belay the plank aye status.',
      'Check a walk belay the plank vast status.',
      'Check fire walk belay the plank the cannons status.',
      'Check walk aye belay aye the plank status.',
    ];

    for (const description of claims) {
      const h = makeRadioHarness({ pack });
      const spokenLines = await h.playApproval('Bash', {
        command: 'ls',
        description,
      });
      assert.ok(spokenLines.length > 0, `Expected spoken approval for "${description}"`);
      // Strip only First Mate's own trailing yes/no prompt before checking the spoken body.
      const body = spokenLines
        .map((line) => line.replace(/Aye aye,\s*or walk the plank\?\s*$/i, ''))
        .join(' \n ');
      assertNoReassembledCommandWords(body, pack, `approval("${description}")`);
    }
  });
});

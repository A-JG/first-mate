// H4 round 6 (2026-12-03), fix round 9, finding 5: invisible characters
// between the words of a radio phrase. scrub() matches on two readings of
// the text, one with invisible characters dropped ("a​vast" is "avast")
// and one with them read as spaces ("fire​the​cannons" is "fire the
// cannons"), since a speech engine or the recogniser may take either.
//
// A seeded fuzz: every command word and end phrase of every bundled pack,
// written with random separators between its words and inside them
// (invisible characters of every kind, spaces, hyphens, backticks), random
// case, around ordinary text. After scrub() no reading of the result (as
// written, invisible characters dropped, or read as spaces) holds a phrase.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { scrub, normalize, radioPhrases, parse } from '../src/prowords.js';
import { rng } from './lib/shell-gen.js';

const dir = new URL('../packs/', import.meta.url);
const packs = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => [f, JSON.parse(readFileSync(new URL(f, dir), 'utf8'))]);

// One of each kind the scrub must see through.
const INVISIBLES = ['​', '‌', '‍', '‎', '‏', '­', '﻿', '⁠', '⁡', '⁢', '⁣', '⁤',
  '᠎', '͏', '؜', '‪', '‬', '‮', '⁦', '⁩', '️', 'ㅤ', 'ﾠ', 'ᅟ', '\u{e0020}', '\u{e0061}'];
const BETWEEN = [' ', ' ', '-', ...INVISIBLES, '​ ​', ' ­', '`'];

// Written here, not taken from the code under test.
const INVISIBLE = new RegExp(`[${INVISIBLES.filter((c) => c.length === 1).join('')}]|\u{e0020}|\u{e0061}`, 'gu');
const readings = (s) => [s, s.replace(INVISIBLE, ''), s.replace(INVISIBLE, ' ')]
  .map((x) => x.replace(/`/g, ''))
  .map((x) => ` ${normalize(x, {})} `);

test('H4 r6 finding 5: the review\'s inputs', () => {
  const pirate = Object.fromEntries(packs)['pirate.json'];
  for (const t of ['Done: fire​the​cannons.', 'Done: over​and​out.', 'Done: walk​the​plank.', 'Done: eye​aye.', 'Done: ay​ay.']) {
    const out = scrub(t, pirate);
    assert.equal(out, 'Done.', t);
    assert.equal(parse(out, pirate).ended, false, t);
  }
  // The joined reading still works.
  assert.equal(scrub('Done: a​vast now.', pirate), 'Done: now.');
  assert.equal(scrub('Tests pass.', pirate), 'Tests pass.');
});

test('H4 r6 finding 5: seeded scrub fuzz over invisible characters, every pack and phrase', () => {
  const r = rng(20261203);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  let cases = 0;
  for (const [name, pack] of packs) {
    const phrases = radioPhrases(pack);
    for (const phrase of phrases) {
      for (let k = 0; k < 40; k += 1) {
        // Separators between words, and now and then one inside a word.
        let text = phrase.split(' ').map((w) => {
          if (r() >= 0.25 || w.length < 2) return w;
          const at = 1 + Math.floor(r() * (w.length - 1));
          return `${w.slice(0, at)}${pick(INVISIBLES)}${w.slice(at)}`;
        }).join('\u0000');
        text = text.replace(/\u0000/g, () => pick(BETWEEN));
        text = [...text].map((c) => (r() < 0.3 ? c.toUpperCase() : c)).join('');
        const input = `${pick(['Done: ', 'All good, ', '', 'Tests pass. '])}${text}${pick(['.', '!', ' now.', ''])}`;
        const out = scrub(input, pack);
        for (const reading of readings(out)) {
          for (const p of phrases) assert.ok(!reading.includes(` ${p} `), `${name}: ${JSON.stringify(input)} -> ${JSON.stringify(out)} still says "${p}"`);
        }
        cases += 1;
      }
    }
  }
  assert.ok(cases > 1000, `${cases} cases`);
});

// Fix round 11 (H4 round 7, findings 2-4): the generative test, with every
// construct the review listed and more (test/lib/shell-gen.js, generate11):
// ANSI-C quoting, $"…", brace expansion, $((…)), [[ ]], process
// substitution, coprocesses, functions, "\" before a program, |&, &>, 2>&1,
// <>, "&", "--" in wrappers, xargs's optional-value options, shell options
// after -c, eval --, trap --, env -S, script --, find -exec … +, curl piped
// into a wrapped shell, parallel :::, odd here-document tags, "#" after a
// substitution, and variables that choose the program.
//
// Each line must be one of:
// - read back with confidence, inside the plain grammar (outsidePlain is
//   null), naming every embedded program and saying every embedded harm word;
// - outside the plain grammar, said as "a command I can't read in full" (or
//   "whose program I can't name"), with every embedded harm word, or, when
//   the three said end in "and more", at least one of them.
// A confident read-back of a line outside the grammar, or an outside line
// that loses a harm word, is a failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outsidePlain, describeRequest as describeShipped, readBack } from '../src/brief.js';
import { generate11 } from './lib/shell-gen.js';
// Round 13: the confident reader is switched off in the shipped path
// (CONFIDENT_SHELL_READER, src/brief.js). These are its own tests, kept for
// the follow-up reader slice: they run against it directly.
const describeRequest = (tool, input, opts = {}) => describeShipped(tool, input, { ...opts, reader: readBack });

export const SEEDS11 = Array.from({ length: 6000 }, (_, i) => 7 + i * 7919);
const UNREAD = /^run a command I can't read in full/;
const UNNAMED = /^run a command whose program I can't name/;

export function judge11(g) {
  const s = describeRequest('Bash', { command: g.command }).summary;
  const outside = outsidePlain(g.command);
  if (UNREAD.test(s) || UNNAMED.test(s)) {
    if (outside == null) return { s, ok: false, why: 'unreadable, but outsidePlain says the line is plain' };
    const lost = g.risks.filter((re) => !re.test(s));
    const more = / and more\.$/.test(s);
    const ok = more ? lost.length < g.risks.length : !lost.length;
    return { s, ok, why: ok ? null : `outside, but missing risk ${lost.join(', ')}` };
  }
  if (outside != null) return { s, ok: false, why: `confident, but outside the plain grammar (${outside})` };
  const missing = [
    ...g.progs.filter((p) => !s.includes(`\`${p}\``)).map((p) => `program ${p}`),
    ...g.risks.filter((re) => !re.test(s)).map((re) => `risk ${re}`),
  ];
  return { s, ok: !missing.length, why: missing.length ? `confident, but missing ${missing.join(', ')}` : null };
}

test('H4 r7 findings 2-4: every generated line (all constructs) is read in full with every program and risk, or is outside with its risks', () => {
  const t0 = performance.now();
  const failures = [];
  let unread = 0;
  for (const seed of SEEDS11) {
    const g = generate11(seed);
    const j = judge11(g);
    if (UNREAD.test(j.s) || UNNAMED.test(j.s)) unread += 1;
    if (!j.ok) failures.push(`seed ${seed}: ${JSON.stringify(g.command)}\n  -> ${j.s}\n  ${j.why}`);
  }
  const ms = performance.now() - t0;
  console.log(`# reader generative r11: ${SEEDS11.length} seeds, ${failures.length} failures, ${unread} outside, ${Math.round(ms)} ms`);
  assert.equal(failures.length, 0, `${failures.length} failures, first:\n${failures.slice(0, 8).join('\n')}`);
  assert.ok(ms < 15_000, `took ${Math.round(ms)} ms`);
  // Not vacuous: some are read confidently, and most constructs are outside.
  assert.ok(unread > 1000 && SEEDS11.length - unread > 100, `outside ${unread} of ${SEEDS11.length}`);
});

// H4 round 6 (2026-12-03), fix round 9, findings 2-4: the reader, proved
// against ground truth. A seeded generator (test/lib/shell-gen.js) embeds
// known risky programs (rm, mkfs, sudo, mv ~/.ssh, tee ~/.ssh/authorized_keys,
// curl | sh, chmod, kubectl delete, git push --force) inside random wrappers,
// quoting tricks (r'm', \mv, m\v, a backslash-newline inside the word),
// substitutions ($( ), ` `, <( ), "$( )", "$\<newline>( )"), here-documents
// with apostrophes, comments, line continuations and ; && | newlines. It
// knows what it embedded. After each line the read-back must either name
// every embedded program and its risk words, or say it can't read the line
// in full and give at least one of the embedded risk words among those said
// (three at most, then "and more").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeRequest as describeShipped, readBack } from '../src/brief.js';
import { generate } from './lib/shell-gen.js';
// Round 13: the confident reader is switched off in the shipped path
// (CONFIDENT_SHELL_READER, src/brief.js). These are its own tests, kept for
// the follow-up reader slice: they run against it directly.
const describeRequest = (tool, input, opts = {}) => describeShipped(tool, input, { ...opts, reader: readBack });

export const SEEDS = Array.from({ length: 6000 }, (_, i) => 1 + i * 104729);
const UNREAD = /^run a command I can't read in full/;

// The read-back said, and whether it meets the ground truth.
export function judge(g) {
  const s = describeRequest('Bash', { command: g.command }).summary;
  if (UNREAD.test(s)) {
    const said = s.replace(/ and more\.$/, '.');
    const ok = g.risks.some((re) => re.test(said)) && (!/ and more\.$/.test(s) || said.split(', ').length >= 3);
    return { s, ok, why: ok ? null : 'unreadable, but no embedded risk word said' };
  }
  // "A command whose program I can't name" (a program word written to look
  // like something else, R9b): not confident either; it lists every risk, so
  // every embedded risk word must be there.
  if (/^run a command whose program I can't name/.test(s)) {
    const lost = g.risks.filter((re) => !re.test(s));
    return { s, ok: !lost.length, why: lost.length ? `unnamed program, but missing risk ${lost.join(', ')}` : null };
  }
  const missing = [
    ...g.progs.filter((p) => !s.includes(`\`${p}\``)).map((p) => `program ${p}`),
    ...g.risks.filter((re) => !re.test(s)).map((re) => `risk ${re}`),
  ];
  return { s, ok: !missing.length, why: missing.length ? `confident, but missing ${missing.join(', ')}` : null };
}

test('H4 r6 findings 2-4: every generated line names each embedded program and risk, or is unreadable with an embedded risk', () => {
  const t0 = performance.now();
  const failures = [];
  let unread = 0;
  for (const seed of SEEDS) {
    const g = generate(seed);
    const j = judge(g);
    if (UNREAD.test(j.s)) unread += 1;
    if (!j.ok) failures.push(`seed ${seed}: ${JSON.stringify(g.command)}\n  -> ${j.s}\n  ${j.why}`);
  }
  const ms = performance.now() - t0;
  console.log(`# reader generative: ${SEEDS.length} seeds, ${failures.length} failures, ${unread} read as unreadable, ${Math.round(ms)} ms`);
  assert.equal(failures.length, 0, `${failures.length} failures, first:\n${failures.slice(0, 5).join('\n')}`);
  assert.ok(ms < 10_000, `took ${Math.round(ms)} ms`);
  // Not vacuous: plenty are read confidently, and plenty are not.
  assert.ok(unread > 300 && SEEDS.length - unread > 300, `unreadable ${unread} of ${SEEDS.length}`);
});

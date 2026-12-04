// The plain grammar's tables (src/plain.js) as the lines SECURITY.md lists
// them in. test/r11-plain-grammar.test.js checks SECURITY.md has each line,
// and no other line of the same kinds, so the two never drift apart.
import {
  WORD_CHARS, OPERATORS, REDIRECTS, NAMES, PROGRAMS, SHELLS, SHELL_FLAGS, INTERPRETERS, INLINE, WRAPPERS, LEAD_WORDS, CLOSE_WORDS,
} from '../../src/plain.js';

const tick = (xs) => xs.map((x) => `\`${x}\``).join(' ');
const short = (letters) => [...(letters ?? '')].map((l) => `-${l}`);
const long = (names) => (names ?? []).map((n) => `--${n}`);
const parts = (list) => list.filter(([, xs]) => xs.length).map(([label, xs]) => `${label} ${tick(xs)}`);

export const INDENT = '     - ';

export function grammarLines() {
  const lines = [
    `Word characters, outside quotes: ${tick(WORD_CHARS.split(' '))}.`,
    `Operators between steps: ${tick(OPERATORS)}.`,
    `Redirects: ${tick(REDIRECTS)}.`,
    `Grammar words that open a step: ${tick(LEAD_WORDS)}; that close one, alone: ${tick(CLOSE_WORDS)}.`,
    `Variable names: ${tick(NAMES)}.`,
    `Programs: ${tick(Object.keys(PROGRAMS))}.`,
    `Shells: ${tick(SHELLS)}; option letters ${tick([...SHELL_FLAGS])}.`,
    `Interpreters: ${tick(INTERPRETERS)}; the first word a file or ${tick(INLINE)}.`,
  ];
  for (const [name, spec] of Object.entries(PROGRAMS)) {
    const p = parts([
      ['subcommands', spec.subcommands ?? []],
      ['options before the subcommand', spec.global ?? []],
      ['outside', spec.outside ?? []],
      ['clauses', spec.clauses ?? []],
    ]);
    if (spec.code === 'words') p.push('its words read as a command line, no option');
    if (p.length) lines.push(`Program \`${name}\`: ${p.join('; ')}.`);
  }
  for (const [name, spec] of Object.entries(WRAPPERS)) {
    const p = parts([
      ['options with a value', short(spec.opts)],
      ['flags', short(spec.flags)],
      ['long options with a value', long(spec.long)],
      ['long flags', long(spec.longFlags)],
      ['long options with a value only after `=`', long(spec.longOptional)],
      ['outside', spec.outside ?? []],
      ['code in', spec.code ? [`-${spec.code}`] : []],
    ]);
    if (spec.positional) p.push(`${spec.positional} plain word before the program`);
    if (spec.assign) p.push('NAME=value words');
    if (spec.shell) p.push('runs a shell, not a program');
    lines.push(`Wrapper \`${name}\`: ${p.length ? p.join('; ') : 'no options'}.`);
  }
  return lines.map((l) => INDENT + l);
}

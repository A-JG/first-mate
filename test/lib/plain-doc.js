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
  // A program's options (fix round 12: every option spelled in full).
  const options = (spec) => {
    const p = parts([
      ['flags', short(spec.flags)],
      ['options with a value', short(spec.opts)],
      ['long flags', long(spec.longFlags)],
      ['long options with a value', long(spec.long)],
      ['long options with a value only after `=`', long(spec.longOptional)],
      ['operators', spec.operators ?? []],
      ['tests and actions with a value', spec.primaries?.[0] ?? []],
      ['tests and actions', spec.primaries?.[1] ?? []],
    ]);
    if (spec.go) p.push('Go-style (`-name` or `--name`)');
    if (spec.numeric) p.push('`-N` a number');
    if (spec.signals) p.push('`-SIGNAL`');
    if (spec.leading) p.push('options only before its first other word');
    if (spec.operands != null) p.push(`at most ${spec.operands} other word${spec.operands === 1 ? '' : 's'}`);
    return p;
  };
  for (const [name, spec] of Object.entries(PROGRAMS)) {
    const p = parts([
      ['subcommands', Object.keys(spec.subcommands ?? {})],
      ['options before the subcommand', spec.global ?? []],
      ['outside', spec.outside ?? []],
      ['clauses', spec.clauses ?? []],
    ]);
    if (spec.code === 'words') p.push('its words read as a command line, no option');
    if (!spec.subcommands && spec.code !== 'words') p.push(...options(spec));
    lines.push(`Program \`${name}\`: ${p.length ? p.join('; ') : 'no options'}.`);
    for (const [sub, s2] of Object.entries(spec.subcommands ?? {})) {
      const q = options(s2);
      lines.push(`Program \`${name} ${sub}\`: ${q.length ? q.join('; ') : 'no options'}.`);
    }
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
    if (spec.positional) p.push(`${spec.positional} plain word before the program${spec.priority ? ', only if digits' : ''}`);
    if (spec.assign) p.push('NAME=value words');
    if (spec.shell) p.push('runs a shell, not a program');
    lines.push(`Wrapper \`${name}\`: ${p.length ? p.join('; ') : 'no options'}.`);
  }
  return lines.map((l) => INDENT + l);
}

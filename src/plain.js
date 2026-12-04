// The plain grammar: the part of shell grammar a command line must keep to
// for the dispatcher to read it back with confidence (SECURITY.md, "The plain
// grammar"). It is an allowlist. A line is inside only if it tokenizes
// completely under the small grammar below, and every program word, every
// wrapper option and every program's subcommand is in the tables below.
// Anything not positively recognised (a character, an operator, an option
// form, a program, a wrapper usage) puts the line outside, and the line is
// read back as "a command I can't read in full", with the risk words found by
// scanning the whole text (salvageRisks in src/brief.js).
//
// The tables here are what SECURITY.md lists: test/r11-plain-grammar.test.js
// checks the two say the same, item by item.
//
// Narrow on purpose (CPO, 2026-12-03: ship it narrow; widening is the next
// slice): a false "can't read in full" costs the operator a "more grog"; a
// confident read-back that leaves out a step can cost a home folder.
import { basename } from 'node:path';

// ---- tokens ----
// Characters a word may have outside quotes.
export const WORD_CHARS = 'A-Z a-z 0-9 _ @ % + = : , . / ~ -';
const WORD = /^[A-Za-z0-9_@%+=:,./~-]$/;
// What separates the steps of a line.
export const OPERATORS = [';', '&&', '||', '|', 'newline'];
// Redirects, each to a plain word (no quotes): N is one digit, written on
// with no space ("2>/dev/null"); "N>&M" joins two streams.
export const REDIRECTS = ['<', '>', '>>', 'N<', 'N>', 'N>>', '>&M', 'N>&M', '<<TAG', '<<-TAG'];
// A here-document tag: a plain word, quoted whole or not at all.
const TAG = /^(-)?(?:([A-Za-z0-9_]+)|'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)")(?=[ \t\n;|&<>]|$)/;
// What a here-document body may not have in it: a quote, a backslash, a
// backtick or a `$` (no expansion of any kind, so nothing in it runs).
const ODD_BODY = /['"\\`$]/;

// ---- programs ----
// Programs that run nothing they are given, whatever their arguments, except
// as listed: `subcommands`, the only subcommands taken (the first argument;
// anything else, an option before it included, is outside: a plugin or an
// alias could be any program); `outside`, arguments that run a program or
// code of their own ("git -c core.pager=…", "npm exec"): the argument itself,
// or with its value joined on ("-cX", "--exec=X").
export const PROGRAMS = {
  // reading and printing
  // printf -v and test -v / -R take a variable name, and bash evaluates an
  // array subscript in it ("a[$(…)]"): outside.
  ls: {}, cat: {}, echo: {}, printf: { outside: ['-v'] }, pwd: {}, cd: {}, true: {}, false: {}, test: { outside: ['-v', '-R'] }, sleep: {},
  head: {}, tail: {}, wc: {}, grep: {}, egrep: {}, fgrep: {}, rg: { outside: ['--pre'] }, cut: {}, tr: {},
  sort: { outside: ['--compress-program'] }, uniq: {}, diff: {}, cmp: {}, comm: {}, file: {}, stat: {}, du: {}, df: {},
  date: {}, whoami: {}, id: {}, uname: {}, hostname: {}, which: {}, basename: {}, dirname: {}, realpath: {}, readlink: {},
  tree: {}, jq: {}, seq: {}, tac: {}, nl: {}, paste: {}, fold: {}, md5sum: {}, sha1sum: {}, sha256sum: {}, base64: {},
  xxd: {}, od: {}, strings: {}, ps: {}, free: {}, uptime: {}, kill: {}, mkdir: {}, touch: {},
  // changing files and disks (each has its harm words)
  rm: {}, rmdir: {}, unlink: {}, shred: {}, cp: {}, mv: {}, ln: {}, install: {}, chmod: {}, chown: {}, chgrp: {},
  tee: {}, dd: {}, truncate: {}, mkfs: {}, 'mkfs.ext4': {}, 'mkfs.xfs': {}, 'mkfs.btrfs': {}, 'mkfs.vfat': {},
  mke2fs: {}, mkswap: {}, wipefs: {},
  // the network
  // -K / --config read options from a file (an output path among them)
  curl: { outside: ['-K', '--config'] },
  // tools with subcommands
  git: {
    subcommands: ['status', 'diff', 'log', 'show', 'add', 'commit', 'push', 'pull', 'fetch', 'checkout', 'switch', 'restore',
      'branch', 'merge', 'rebase', 'reset', 'stash', 'tag', 'rm', 'mv', 'clean', 'remote', 'blame', 'grep', 'init',
      'cherry-pick', 'revert', 'rev-parse', 'ls-files', 'describe', 'shortlog', 'reflog'],
    // git's own options before the subcommand: these, and no others.
    global: ['-C', '--no-pager', '-P', '--git-dir', '--work-tree', '--bare', '-p', '--paginate', '--no-optional-locks'],
    outside: ['-c', '--config-env', '--exec-path', '--exec', '-x', '-O', '--open-files-in-pager', '--upload-pack', '--receive-pack', '--ext-diff'],
  },
  npm: {
    subcommands: ['install', 'i', 'ci', 'test', 't', 'run', 'run-script', 'start', 'ls', 'list', 'outdated', 'audit', 'version', 'view', 'pack', 'publish', 'uninstall'],
    outside: ['--script-shell', '--node-options', '--call', '-c', '--shell'],
  },
  cargo: { subcommands: ['build', 'test', 'check', 'run', 'fmt', 'clippy', 'doc', 'clean', 'update', 'add', 'remove', 'tree', 'bench'], outside: ['--config', '-Z'] },
  go: { subcommands: ['build', 'test', 'run', 'vet', 'fmt', 'mod', 'get', 'install', 'version', 'env', 'list', 'clean', 'doc'], outside: ['-exec', '-toolexec'] },
  kubectl: { subcommands: ['get', 'describe', 'delete', 'apply', 'logs', 'rollout', 'scale', 'drain', 'cordon', 'uncordon', 'create', 'label', 'annotate', 'patch', 'version', 'top', 'explain'] },
  helm: { subcommands: ['install', 'upgrade', 'uninstall', 'delete', 'list', 'status', 'get', 'repo', 'template', 'rollback', 'history', 'show', 'search'] },
  terraform: { subcommands: ['plan', 'apply', 'destroy', 'init', 'validate', 'fmt', 'output', 'show', 'state', 'import', 'version'] },
  tofu: { subcommands: ['plan', 'apply', 'destroy', 'init', 'validate', 'fmt', 'output', 'show', 'state', 'import', 'version'] },
  // run a file of code (said as "runs code hidden inside it")
  source: {}, '.': {},
  // run their words as code, read as a command line of their own: no option
  eval: { code: 'words' },
  // run a command per file found: every -exec, -execdir, -ok and -okdir
  // clause is a command of its own, ended by ";" or by "{}" then "+"
  find: { clauses: ['-exec', '-execdir', '-ok', '-okdir'], outside: ['-fprint', '-fprint0', '-fprintf', '-fls'] },
};
// POSIX shells: options are letters from SHELL_FLAGS, alone or in a group,
// before anything else; a group with "c" in it takes the next word as code
// (read as a command line of its own), and that word must not start with "-"
// or "+". Without "c" the first word is a script file.
export const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh'];
export const SHELL_FLAGS = 'celuvx';
// Interpreters: run code from a file, or inline (-c, -e, -p, -m … : "runs
// code hidden inside it"). The first word after the name is a file, or one of
// INLINE: anything else is outside.
export const INTERPRETERS = ['python', 'python3', 'node', 'perl', 'ruby', 'php', 'deno', 'bun', 'lua'];
export const INLINE = ['-c', '-e', '-E', '-p', '-r', '-m', '--eval', '--print', 'run'];

// Programs that run another program given to them: the one named first is
// not the one that does the work. For each: `opts`, the short options that
// take a value (joined on, "-uroot", or the next word); `flags`, the short
// options that take none; `long` / `longFlags`, the same for long options
// (a long option with a value takes it after "=" or as the next word);
// `code`, the option that hands it code as a string; `positional`, how many
// plain words come before the program it runs (they may be mixed with
// options: "flock /tmp/l -c CODE"); `shell`: what follows is not a program
// it runs but a user name or a file and the arguments of a shell (su;
// runuser without -u; script); `assign`: it takes NAME=value words before
// the program (env, sudo); `outside`: options whose use puts the line outside
// (they run a program of their own: "su -s PROGRAM"; or split a string into
// words: "env -S"; or end the options where the table cannot follow: "script
// --"). "--" ends the options: the positional words, then the program.
// An option not listed here puts the line outside the plain grammar.
export const WRAPPERS = {
  sudo: {
    opts: 'ugCDhpRrtUT', flags: 'AbEeHiKklnPSsVv', assign: true,
    long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'],
    longFlags: ['askpass', 'background', 'preserve-env', 'edit', 'set-home', 'login', 'remove-timestamp', 'reset-timestamp', 'list', 'non-interactive', 'preserve-groups', 'stdin', 'shell', 'validate', 'bell'],
  },
  doas: { opts: 'uC', flags: 'nsL' },
  su: {
    opts: 'sgGwc', flags: 'lmpfP', code: 'c', shell: true, outside: ['-s', '--shell'],
    long: ['command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], longFlags: ['login', 'preserve-environment', 'pty', 'fast'],
  },
  runuser: {
    opts: 'ugGswc', flags: 'lmpfP', code: 'c', shell: true, outside: ['-s', '--shell'],
    long: ['user', 'command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], longFlags: ['login', 'preserve-environment', 'pty', 'fast'],
  },
  env: { opts: 'uCS', flags: 'i0v', code: 'S', assign: true, long: ['unset', 'chdir', 'split-string'], longFlags: ['ignore-environment', 'null', 'debug'], outside: ['-S', '--split-string'] },
  xargs: {
    opts: 'InPLsaEd', flags: '0rtpx', long: ['max-args', 'delimiter', 'max-procs', 'max-chars', 'arg-file', 'process-slot-var'],
    longFlags: ['null', 'no-run-if-empty', 'verbose', 'interactive', 'exit', 'open-tty'],
    // GNU xargs: a value only after "=", none when bare.
    longOptional: ['replace', 'eof', 'max-lines'],
  },
  nohup: {},
  nice: { opts: 'n', long: ['adjustment'] },
  ionice: { opts: 'cnp', flags: 't', long: ['class', 'classdata', 'pid'], longFlags: ['ignore'] },
  timeout: { opts: 'sk', flags: 'v', long: ['signal', 'kill-after'], longFlags: ['preserve-status', 'foreground', 'verbose'], positional: 1 },
  exec: { opts: 'a', flags: 'cl' },
  command: { flags: 'p' },
  builtin: {},
  time: { opts: 'fo', flags: 'pvaq', long: ['format', 'output'], longFlags: ['portability', 'verbose', 'append', 'quiet'] },
  stdbuf: { opts: 'ioe', long: ['input', 'output', 'error'] },
  setsid: { flags: 'cfw', longFlags: ['ctty', 'fork', 'wait'] },
  chroot: { positional: 1, long: ['userspec', 'groups'], longFlags: ['skip-chdir'] },
  flock: { opts: 'wEc', flags: 'sxunoFv', code: 'c', long: ['wait', 'timeout', 'conflict-exit-code', 'command'], longFlags: ['shared', 'exclusive', 'unlock', 'nonblock', 'nb', 'close', 'no-fork', 'verbose'], positional: 1 },
  unbuffer: { flags: 'p' },
  chrt: { opts: 'TPD', flags: 'abdfiorRmpv', positional: 1 },
  taskset: { flags: 'acp', positional: 1 },
  script: {
    opts: 'EIOTBc', flags: 'aefqk', code: 'c', shell: true, outside: ['--'],
    long: ['echo', 'log-in', 'log-out', 'log-timing', 'log-io', 'command'], longFlags: ['append', 'return', 'flush', 'force', 'quiet'],
  },
};
// Long options that hand a wrapper code as a string.
const CODE_LONG = /^--(command|session-command|split-string)(=|$)/;
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// The variables a line may set (NAME=value, before a program, alone, or after
// env / sudo). Any other name puts the line outside: a variable can choose
// the program run ("PATH=/tmp/x", "PAGER=…", "GIT_SSH_COMMAND=…"), load code
// into it ("LD_PRELOAD=…", "NODE_OPTIONS=…", "BASH_ENV=…") or run code when the
// shell shows it ("PS4='$(…)'"). The line is still read, and its programs named.
export const NAMES = ['CI', 'DEBUG', 'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL', 'RUST_LOG', 'RUST_BACKTRACE', 'GOOS', 'GOARCH', 'CGO_ENABLED'];
const named = (x) => NAMES.includes(x.replace(/\+?=.*/s, ''));

// An argument matching one listed: the same, or with its value joined on.
const matches = (arg, x) => arg === x || arg.startsWith(`${x}=`) || (/^-[A-Za-z]$/.test(x) && arg.startsWith(x));

// Where the program a wrapper runs starts; the code it was handed as a
// string, if any (su -c, flock -c, script -c), and the index after it; and
// why the words are outside the table, if they are (`unknown`).
export function wrapped(base, w, i, spec = WRAPPERS[base]) {
  let k = i;
  let code = null;
  let rest = w.length; // the words after the code string
  let unknown = null;
  let positional = spec.positional ?? 0;
  // su, runuser (without -u) and script run a shell: the words after their
  // options go to it, so nothing after is a program.
  const shell = spec.shell && !(base === 'runuser' && w.slice(i).some((x) => /^-[lmpfP]*u/.test(x) || /^--user(=|$)/.test(x)));
  const takesLong = (name) => spec.long?.includes(name);
  let ended = false; // "--" seen: no more options
  while (k < w.length) {
    const x = w[k];
    // An option that puts the line outside is still read past, so the
    // whole-text scan finds what the wrapper runs.
    if (!ended && (spec.outside ?? []).some((o) => matches(x, o) || (/^-[A-Za-z]$/.test(o) && /^-[A-Za-z]+$/.test(x) && x.includes(o[1])))) {
      unknown = unknown ?? `\`${base} ${x}\`, which the plain grammar does not take`;
    }
    if (!ended && x === '--') {
      k++;
      ended = true;
      // script [file] -- COMMAND: the words after "--" are a command.
      if (base === 'script') return { at: k, code, rest, unknown };
      continue;
    }
    if (!ended && spec.assign && ASSIGN.test(x)) { k++; continue; }
    if (!ended && x === '-' && base === 'su') { k++; continue; } // su -: a login shell
    if (!ended && /^-[^-]/.test(x)) {
      // A cluster ("-vu root", "-uroot"): letters until the first that takes
      // a value; the rest of the word is that value, or else the next word is.
      const letters = x.slice(1);
      let step = 1;
      for (let p = 0; p < letters.length; p++) {
        const takes = spec.opts?.includes(letters[p]);
        if (!takes && !spec.flags?.includes(letters[p])) { unknown = unknown ?? `\`${base} -${letters[p]}\``; }
        if (takes) {
          if (spec.code && letters[p] === spec.code) {
            code = p === letters.length - 1 ? (w[k + 1] ?? '') : letters.slice(p + 1);
            rest = p === letters.length - 1 ? k + 2 : k + 1;
          }
          if (p === letters.length - 1) {
            step = 2;
            if (k + 1 >= w.length) unknown = unknown ?? `\`${base} ${x}\` with no value`;
          }
          break;
        }
      }
      k += step;
      continue;
    }
    if (!ended && /^--./.test(x)) {
      const long = x.slice(2).replace(/=.*/, '');
      const optional = spec.longOptional?.includes(long);
      if (!takesLong(long) && !spec.longFlags?.includes(long) && !optional) unknown = unknown ?? `\`${base} --${long}\``;
      if (spec.longFlags?.includes(long) && x.includes('=')) unknown = unknown ?? `\`${base} --${long}=\``;
      const next = !x.includes('=') && takesLong(long);
      if (next && k + 1 >= w.length) unknown = unknown ?? `\`${base} ${x}\` with no value`;
      if (spec.code && CODE_LONG.test(x)) { code = next ? (w[k + 1] ?? '') : x.slice(x.indexOf('=') + 1); rest = next ? k + 2 : k + 1; }
      k += next ? 2 : 1;
      continue;
    }
    if (shell) { k++; continue; } // the user name or file, then the shell's own arguments
    if (positional > 0) { positional--; k++; continue; } // "timeout 5", "flock FILE": options may follow
    break;
  }
  return { at: shell || code != null ? w.length : Math.min(w.length, k), code, rest, unknown };
}

// ---- the check ----

// A here-document tag at src[j…] (just after "<<"), read as bash reads it:
// "-" first strips leading tabs; then the tag word, made of plain characters
// (letters, digits, "_" and "!"), with any part quoted ('…', "…" or "\x"),
// which bash takes out. { tag, strip, end } (end: the index after the word),
// or null for one this reader does not take.
export function hereTag(src, j) {
  let k = j;
  const strip = src[k] === '-';
  if (strip) k++;
  while (src[k] === ' ' || src[k] === '\t') k++;
  const start = k;
  let tag = '';
  while (k < src.length) {
    const ch = src[k];
    if (/[A-Za-z0-9_!]/.test(ch)) { tag += ch; k++; continue; }
    if (ch === "'" || ch === '"') {
      const e = src.indexOf(ch, k + 1);
      if (e < 0) return null;
      tag += src.slice(k + 1, e);
      k = e + 1;
      continue;
    }
    if (ch === '\\' && src[k + 1] !== undefined && src[k + 1] !== '\n') { tag += src[k + 1]; k += 2; continue; }
    break;
  }
  if (k === start || !/^[A-Za-z0-9_!]+$/.test(tag)) return null;
  if (k < src.length && !/[ \t\n;|&<>()]/.test(src[k])) return null;
  return { tag, strip, end: k };
}

// Words bash reads as grammar at the start of a step, before a program.
export const LEAD_WORDS = ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '('];
const LEAD = new Set(LEAD_WORDS);
// Words that close one: nothing but more of them may follow in the step.
export const CLOSE_WORDS = ['fi', 'done', '}'];
const CLOSE = new Set(CLOSE_WORDS);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// What a substitution's code may not have in it (so none is nested, and the
// reader's own reading of it, substitutions() in src/brief.js, is exact).
const ODD_SUB = /[()'"`$\\#\n{}]/;

// The line as tokens: steps of words ({ text, raw, sub }), or why it is outside.
function tokens(src, depth) {
  const steps = [];
  const targets = []; // redirect targets
  let words = [];
  let text = '';
  let raw = '';
  let has = false; // a word is under way (an empty quoted word counts)
  let sub = false; // the word has a substitution in it
  let brace = false; // the word has a "{" or "}" in it
  let redirect = false; // the next word is a redirect target
  let waiting = []; // here-documents whose body starts after this line
  let parens = 0;
  const endWord = () => {
    if (has && brace && /,|\.\./.test(text)) return 'a brace expansion (a word with `{`, `}` and `,` or `..`)';
    if (has) {
      if (redirect) {
        if (raw !== text) return 'a redirect to a quoted word or a substitution';
        targets.push(text);
        redirect = false;
      } else words.push({ text, raw, sub });
    }
    text = '';
    raw = '';
    has = false;
    sub = false;
    brace = false;
    return null;
  };
  // An empty step ("a; ; b") names no program and hides none.
  const endStep = () => {
    const why = endWord();
    if (why) return why;
    if (redirect) return 'a redirect with no target';
    if (words.length) steps.push(words);
    words = [];
    return null;
  };
  const word = (t) => { const why = endWord(); if (why) return why; words.push({ text: t, raw: t, sub: false }); return null; };
  const delim = (c) => c === undefined || /[ \t\n;|&)]/.test(c);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (WORD.test(ch)) { text += ch; raw += ch; has = true; continue; }
    if (ch === "'" || ch === '"') {
      const end = src.indexOf(ch, i + 1);
      if (end < 0) return { why: 'a quote never closed' };
      const inside = src.slice(i + 1, end);
      if (inside.includes('\n')) return { why: 'a newline inside quotes' };
      if (ch === '"' && /[\\`$]/.test(inside)) return { why: 'a `\\`, `` ` `` or `$` inside double quotes' };
      text += inside;
      raw += src.slice(i, end + 1);
      has = true;
      i = end;
      continue;
    }
    if (ch === '$' && next === "'") {
      // $'…' only with "\'" or "\\" in it: those mean a quote and a
      // backslash, as in the reader; any other escape is outside.
      let j = i + 2;
      let value = '';
      for (; j < src.length && src[j] !== "'"; j++) {
        if (src[j] === '\n') return { why: "a newline inside $'…'" };
        if (src[j] === '\\') {
          if (src[j + 1] !== "'" && src[j + 1] !== '\\') return { why: "an escape other than \\' or \\\\ inside $'…'" };
          j++;
        }
        value += src[j];
      }
      if (j >= src.length) return { why: 'a quote never closed' };
      text += value;
      raw += src.slice(i, j + 1);
      has = true;
      i = j;
      continue;
    }
    if ((ch === '$' && next === '(' && src[i + 2] !== '(') || ch === '`') {
      // A substitution: plain code, nothing nested, held to the plain
      // grammar on its own (one level deeper).
      const from = ch === '`' ? i + 1 : i + 2;
      const end = src.indexOf(ch === '`' ? '`' : ')', from);
      if (end < 0) return { why: 'a substitution never closed' };
      const code = src.slice(from, end);
      if (ODD_SUB.test(code)) return { why: 'a substitution with a quote, bracket, brace, `$`, backtick, backslash, `#` or newline in it' };
      const inner = check(code, depth + 1);
      if (inner) return { why: `a substitution: ${inner.why}` };
      text += src.slice(i, end + 1);
      raw += src.slice(i, end + 1);
      has = true;
      sub = true;
      i = end;
      continue;
    }
    if (ch === ' ' || ch === '\t') { const why = endWord(); if (why) return { why }; continue; }
    if (ch === '\n') {
      const why = endStep();
      if (why) return { why };
      // The bodies of the here-documents opened on this line.
      let at = i + 1;
      for (const { tag, strip } of waiting) {
        const lines = src.slice(at).split('\n');
        const end = lines.findIndex((l) => (strip ? l.replace(/^\t+/, '') : l) === tag);
        if (end < 0) return { why: 'a here-document never ended' };
        if (ODD_BODY.test(lines.slice(0, end).join('\n'))) return { why: 'a here-document with a quote, backslash, backtick or `$` in it' };
        for (let k = 0; k <= end; k++) at += lines[k].length + 1;
      }
      if (waiting.length) i = at - 1;
      waiting = [];
      continue;
    }
    if (ch === ';') {
      if (next === ';') return { why: '`;;`' };
      const why = endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '&' || ch === '|') {
      if (next === ch) { const why = endStep(); if (why) return { why }; i++; continue; }
      if (ch === '&') return { why: next === '>' ? '`&>`' : 'a `&` (a command left running)' };
      if (next === '&') return { why: '`|&`' };
      const why = endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '(') {
      // "name()" or "name ()": a function definition.
      const m = /^[ \t]*\)/.exec(src.slice(i + 1));
      if (m) { const why = word('()'); if (why) return { why }; i += m[0].length; continue; }
      if (has) return { why: 'a `(` inside a word' };
      // "((…))" is arithmetic, which can run code in an array subscript.
      if (next === '(') return { why: '`((`, arithmetic' };
      // A subshell: a step boundary, and grammar.
      const why = endStep();
      if (why) return { why };
      parens++;
      words.push({ text: '(', raw: '(', sub: false });
      continue;
    }
    if (ch === ')') {
      if (!parens) return { why: 'a `)` with no `(`' };
      parens--;
      const why = endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '{' || ch === '}') {
      // A word of its own: grammar ("{ a; }"). Inside a word: a letter, as
      // long as the word has no "," or ".." (which would make it a brace
      // expansion: "{rm,-rf,~}").
      if (!has && ((ch === '{' && /[ \t\n]/.test(next ?? '')) || (ch === '}' && delim(next)))) {
        const why = word(ch);
        if (why) return { why };
        continue;
      }
      text += ch;
      raw += ch;
      has = true;
      brace = true;
      continue;
    }
    if (ch === '<' || ch === '>') {
      // An fd number written on: "2>file", "2>&1".
      const fd = has && /^[0-9]$/.test(raw);
      if (has && !fd) { const why = endWord(); if (why) return { why }; }
      if (fd) { text = ''; raw = ''; has = false; }
      if (redirect) return { why: 'a redirect with no target' };
      if (ch === '<' && next === '<') {
        if (fd) return { why: 'a here-document on a numbered stream' };
        if (src[i + 2] === '<') return { why: 'a here-string (`<<<`)' };
        const t = hereTag(src, i + 2);
        if (!t) return { why: 'a here-document with a tag that is not a plain word' };
        waiting.push(t);
        i = t.end - 1;
        continue;
      }
      if (ch === '>' && next === '&') {
        let j = i + 2;
        while (/[0-9]/.test(src[j] ?? '')) j++;
        if (j === i + 2 || !delim(src[j])) return { why: '`>&` to something other than a stream number' };
        i = j - 1;
        continue;
      }
      if (ch === '<' && (next === '>' || next === '&' || next === '(')) return { why: `\`<${next}\`` };
      if (ch === '>' && (next === '|' || next === '(')) return { why: `\`>${next}\`` };
      if (ch === '>' && next === '>') i++;
      redirect = true;
      continue;
    }
    return { why: /[\x20-\x7e]/.test(ch) ? `a \`${ch}\` outside quotes` : 'a character outside printable ASCII' };
  }
  const why = endStep();
  if (why) return { why };
  if (parens) return { why: 'a `(` never closed' };
  if (waiting.length) return { why: 'a here-document never ended' };
  return { steps, targets };
}

// Why one step's words, from word k, are outside the plain grammar, or null.
// `lead`: at the start of a step, where grammar words, a function definition
// and variable settings may come before the program. `defined`: functions
// defined earlier on the line (their bodies were read where they stand).
// A reason with `kind: 'program'` is a program or subcommand the tables do
// not list, on a line that is otherwise read.
// `ctx`: { defined, unlisted }; `unlisted` keeps the first variable set
// whose name NAMES does not list (the step is still read on).
function program(words, k, depth, ctx, lead = true) {
  const { defined } = ctx;
  if (lead) {
    while (k < words.length) {
      const { text, raw } = words[k];
      if (raw !== text) break;
      if (LEAD.has(text)) { k++; continue; }
      if (CLOSE.has(text)) {
        if (words.slice(k).some((x) => !CLOSE.has(x.text) || x.raw !== x.text)) return { why: `words after \`${text}\`` };
        return null;
      }
      if (text === 'for') {
        // for NAME [in WORDS]: names no program; "do" starts the next step.
        const rest = words.slice(k + 1);
        if (!rest.length || !NAME.test(rest[0].text) || (rest.length > 1 && rest[1].text !== 'in')) return { why: '`for` not followed by a name and `in`' };
        if (rest.some((x) => x.text === 'do' || x.sub)) return { why: '`for` with `do` or a substitution on its line' };
        return null;
      }
      if (text === 'function' || words[k + 1]?.text === '()') {
        // function NAME [()] {  /  NAME() {
        const at = text === 'function' ? k + 1 : k;
        const name = words[at]?.text;
        let body = at + 1;
        if (words[body]?.text === '()') body++;
        if (!name || !NAME.test(name) || words[body]?.text !== '{') return { why: 'a function definition other than `NAME() { …; }`' };
        defined.add(name);
        k = body + 1;
        continue;
      }
      if (ASSIGN.test(text)) { // NAME=value before the program
        if (!named(text)) ctx.unlisted = ctx.unlisted ?? { why: `\`${text.replace(/=.*/s, '')}=\`, a variable the plain grammar does not list`, kind: 'program' };
        k++;
        continue;
      }
      break;
    }
  }
  if (k >= words.length) return null;
  const { text, raw, sub } = words[k];
  if (sub) return { why: 'a substitution in a program word' };
  if (raw !== text) return { why: 'a quote in a program word' };
  if (ASSIGN.test(text)) return { why: 'a variable set after a wrapper' };
  if (['()', '{', '}', '{}', '('].includes(text)) return { why: `\`${text}\` where a program should be` };
  const base = basename(text);
  const args = words.slice(k + 1).map((x) => x.text);
  const w = words.map((x) => x.text);
  if (defined.has(text)) return null; // a function defined on this line
  if (WRAPPERS[base]) {
    const { at, code, unknown } = wrapped(base, w, k + 1);
    // NAME=value among env's or sudo's options: the same table.
    for (let j = k + 1; WRAPPERS[base].assign && j < at; j++) {
      if (ASSIGN.test(w[j]) && !named(w[j])) ctx.unlisted = ctx.unlisted ?? { why: `\`${w[j].replace(/=.*/s, '')}=\`, a variable the plain grammar does not list`, kind: 'program' };
    }
    if (unknown) return { why: /, which/.test(unknown) ? unknown : `${unknown}, an option its table does not list` };
    if (code != null) { const why = check(code, depth + 1); if (why) return why; }
    return program(words, at, depth, ctx, false);
  }
  if (SHELLS.includes(base)) {
    let c = -1;
    for (let j = 0; j < args.length; j++) {
      const x = args[j];
      if (!/^[-+]/.test(x)) break;
      if (!/^-[a-z]+$/.test(x) || [...x.slice(1)].some((l) => !SHELL_FLAGS.includes(l))) return { why: `\`${base} ${x}\`, an option the plain grammar does not list` };
      if (x.includes('c')) { c = j; break; }
    }
    if (c >= 0) {
      const code = args[c + 1];
      if (code === undefined || /^[-+]/.test(code)) return { why: `\`${base} ${args[c]}\` not followed by its code` };
      return check(code, depth + 1);
    }
    return null;
  }
  if (INTERPRETERS.includes(base)) {
    if (args.length && args[0].startsWith('-') && !INLINE.some((x) => matches(args[0], x) || (/^-[A-Za-z]$/.test(x) && args[0].startsWith(x)))) {
      return { why: `\`${base} ${args[0]}\`, an option the plain grammar does not list` };
    }
    return null;
  }
  const spec = PROGRAMS[base];
  if (!spec) return { why: `\`${base}\`, a program the plain grammar does not list`, kind: 'program' };
  const hit = args.find((x) => (spec.outside ?? []).some((o) => matches(x, o)));
  if (hit) return { why: `\`${base} ${hit}\`, which runs a program of its own` };
  if (spec.subcommands) {
    let j = 0;
    while (spec.global && j < args.length && args[j].startsWith('-')) {
      if (!spec.global.includes(args[j].replace(/=.*/, ''))) return { why: `\`${base} ${args[j]}\` before the subcommand` };
      j += ['-C', '--git-dir', '--work-tree'].includes(args[j]) ? 2 : 1;
    }
    const s = args[j];
    if (s === undefined || !spec.subcommands.includes(s)) return { why: `\`${base}${s === undefined ? '' : ` ${s}`}\`, a subcommand the plain grammar does not list`, kind: 'program' };
  }
  if (spec.code === 'words') {
    if (args.some((x) => x.startsWith('-'))) return { why: `\`${base}\` with an option` };
    return args.length ? check(args.join(' '), depth + 1) : null;
  }
  if (spec.clauses) {
    for (let j = 0; j < args.length; j++) {
      if (!spec.clauses.includes(args[j])) continue;
      let end = j + 1;
      while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
      if (end >= args.length) return { why: `\`${base} ${args[j]}\` never ended` };
      const clause = words.slice(k + 2 + j, k + 1 + end + (args[end] === '+' ? -1 : 0));
      if (!clause.length) return { why: `\`${base} ${args[j]}\` with no command` };
      // A clause runs a program, never a function defined on the line.
      const inner = { defined: new Set(), unlisted: null };
      const why = program(clause, 0, depth + 1, inner, false);
      ctx.unlisted = ctx.unlisted ?? inner.unlisted;
      if (why) return why;
      j = end;
    }
  }
  return null;
}

// Why the command line is outside the plain grammar ({ why, kind }), or null
// when it is inside. `kind: 'program'`: the line is read, but a program or
// subcommand in it is not one the tables list. `depth`: code strings and
// substitutions are held to it too, at most three levels deep.
export function check(command, depth = 0) {
  if (depth > 3) return { why: 'code nested more than three deep' };
  const src = String(command ?? '').replace(/\r\n?/g, '\n');
  const t = tokens(src, depth);
  if (t.why) return { why: t.why };
  // Paths: no "." or ".." segment (but a leading "./"), no "~user".
  for (const text of [...t.steps.flat().map((x) => x.text), ...t.targets]) {
    for (const part of text.split(/[=:,]/)) {
      if (/^~[^/]/.test(part)) return { why: 'a path into a named home (~user, ~+, ~-)' };
      if (part.split('/').some((x, k) => x === '..' || (x === '.' && k > 0))) return { why: 'a path with a "." or ".." in it' };
    }
  }
  const ctx = { defined: new Set(), unlisted: null };
  let unknown = null;
  for (const words of t.steps) {
    const why = program(words, 0, depth, ctx);
    // A program the tables do not list: still read on, so a reason of any
    // other kind later in the line wins.
    if (why?.kind === 'program') unknown = unknown ?? why;
    else if (why) return why;
  }
  return unknown ?? ctx.unlisted;
}

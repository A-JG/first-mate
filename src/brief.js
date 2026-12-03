// Turns an agent's written output into something worth hearing.
import { basename, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { scrub } from './prowords.js';

// When no pack is given, an agent's claim is cleaned of the radio words of
// every bundled pack, so it is safe whichever one the dispatcher speaks.
const PACKS = new URL('../packs/', import.meta.url).pathname;
let allPacks = null;
function bundledWords() {
  if (allPacks) return allPacks;
  const packs = readdirSync(PACKS).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(PACKS, f), 'utf8')));
  const commands = {};
  for (const p of packs) for (const [k, v] of Object.entries(p.commands ?? {})) commands[k] = [...(commands[k] ?? []), ...v];
  allPacks = {
    commands,
    terminators: packs.flatMap((p) => p.terminators ?? []),
    mishearings: Object.assign({}, ...packs.map((p) => p.mishearings ?? {})),
    soundalikes: Object.assign({}, ...packs.map((p) => p.soundalikes ?? {})),
  };
  return allPacks;
}

// Agents are told (skills/radio-brief) to end each turn with:
//   <radio>
//   headline
//   detail
//   detail
//   ASK: one question
//   </radio>
export function extractBrief(text) {
  const blocks = [...String(text).matchAll(/<radio>([\s\S]*?)<\/radio>/gi)];
  if (blocks.length) {
    const lines = blocks.at(-1)[1].split('\n').map((l) => speakable(l)).filter(Boolean);
    const askLine = lines.find((l) => /^ask\s*:/i.test(l));
    const rest = lines.filter((l) => l !== askLine);
    if (rest.length) {
      return {
        headline: rest[0],
        details: rest.slice(1),
        ask: askLine ? askLine.replace(/^ask\s*:\s*/i, '') : null,
      };
    }
  }
  return fallbackBrief(text);
}

// No radio block: read the first few sentences, cleaned up.
export function fallbackBrief(text) {
  const clean = speakable(String(text).replace(/```[\s\S]*?```/g, ' '));
  const sentences = clean.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return { headline: 'Finished with nothing to report.', details: [], ask: null };
  return { headline: sentences[0], details: sentences.slice(1, 4), ask: null };
}

// Strip what a voice cannot say: markdown, links, paths, long identifiers.
// Backtick pairs survive: they mark technical terms for the screen and are
// removed before anything is spoken.
export function speakable(s) {
  return String(s)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/(?<!\w)(?:~|\.{1,2})?\/(?:[\w.-]+\/)*([\w.-]+)/g, '$1')
    .replace(/(?:[\w.-]+\/)+([\w-]+\.\w{1,5})\b/g, '$1')
    .replace(/[*_#>|]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\b[0-9a-f]{12,}\b/gi, 'an id')
    .replace(/\s+/g, ' ')
    .replace(/`\s*`/g, '')
    .trim()
    // Backticks mark a term for on-screen highlighting; a stray one is noise.
    .replace(/`/g, (m, i, all) => ((all.match(/`/g).length % 2) ? '' : m))
    .replace(/\s+/g, ' ');
}


// ---- shell commands, read for an approval ----
// Programs that run another program given to them: the one named first is not
// the one that does the work. Both are named. For each: the short options that
// take a value (joined on, "-uroot", or the next word), the long options that
// take the next word as their value when not given "=value", the option that
// hands it code as a string, and how many plain words come before the program
// it runs. `shell`: what follows is not a program it runs but a user name and
// the arguments of that user's shell (su; runuser without -u).
const WRAPPERS = {
  sudo: { opts: 'ugCDhpRrtUT', long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'] },
  doas: { opts: 'uC' },
  su: { opts: 'sgGwc', code: 'c', long: ['command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], shell: true },
  runuser: { opts: 'ugGswc', code: 'c', long: ['user', 'command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], shell: true },
  env: { opts: 'uCSa', code: 'S', long: ['unset', 'chdir', 'split-string', 'argv0'] },
  xargs: { opts: 'IndPLsaEd', long: ['max-args', 'max-lines', 'replace', 'delimiter', 'max-procs', 'max-chars', 'arg-file', 'eof', 'process-slot-var'] },
  parallel: { opts: 'jSa', long: ['jobs', 'sshlogin', 'arg-file'] }, nohup: {}, nice: { opts: 'n', long: ['adjustment'] },
  ionice: { opts: 'cnp', long: ['class', 'classdata', 'pid'] }, timeout: { opts: 'sk', long: ['signal', 'kill-after'], positional: 1 }, exec: { opts: 'a' },
  command: {}, builtin: {}, time: { opts: 'fo', long: ['format', 'output'] },
  watch: { opts: 'nd', long: ['interval'] }, stdbuf: { opts: 'ioe', long: ['input', 'output', 'error'] }, setsid: {}, chroot: { positional: 1, long: ['userspec', 'groups'] },
  flock: { opts: 'wEc', code: 'c', long: ['wait', 'timeout', 'conflict-exit-code', 'command'], positional: 1 },
  unbuffer: {}, chrt: { opts: 'TPD', positional: 1 }, taskset: { positional: 1 }, script: { opts: 'EIOTBc', code: 'c', long: ['echo', 'log-in', 'log-out', 'log-timing', 'log-io', 'command'] },
  strace: { opts: 'oepsSuIEbX', long: ['output', 'user', 'env'] }, busybox: {},
};
// Long options that hand a wrapper code as a string.
const CODE_LONG = /^--(command|session-command|split-string)(=|$)/;
const AS_ROOT = new Set(['sudo', 'doas', 'su', 'runuser']);
// Shell grammar: the word after one of these is a program.
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'esac', 'coproc', '{', '}', '(', ')', '!']);
// Shell grammar whose step names no program at all.
// (`function name` is followed by its body, which is read like any other step.)
const CONTROL_STEP = new Set(['for', 'select', 'case', '[[', ']]']);
// Words that open a compound command (after "coproc NAME").
const COMPOUND_OPEN = new Set(['{', 'if', 'for', 'while', 'until', 'case', 'select', '[[']);
// Interpreters: given code inline (-c, -e, --eval ...), on standard input (<,
// a here-document or a here-string), they run code nobody sees in the headline.
const INTERPRETER = /^(?:(?:ba|z|da|k|fi|c|tc|a|mk|yash|rbash|lk)?sh|python[0-9.]*|pypy[0-9.]*|node|nodejs|perl[0-9.]*|ruby|irb|php[0-9.]*|deno|bun|osascript|pwsh|powershell|lua[0-9.]*|luajit|Rscript|R|tclsh|wish|julia|guile|racket|elixir|erl|ghci|runghc|swift|kotlin|scala|groovy|jshell)$/;
// -c / -e / -E / -r / -p, alone, in a group or with the code joined on
// ("-c'import os'"); --eval / --print / --command / --exec, alone or "=code".
const INLINE_FLAG = /^(?:-[a-zA-Z]*[ceErp]|--(?:eval|print|command|exec)(?:=|$)|eval$)/;
const EVAL = new Set(['eval', 'source', '.', 'trap']);
const SUBCOMMAND = /^(git|npm|npx|pnpm|yarn|docker|cargo|go|uv|pip|pip3|gh|cf|wrangler|kubectl|systemctl|brew|apt|apt-get|dnf|pacman|helm|terraform|tofu)$/;
const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'wipe']);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// What the shell expands before it knows the program: no name can be given for it.
const OPAQUE = /[$`{}*?[]/;
// A backslash in a program word only quotes: "\\mv" and "m\\v" run mv. The
// word is still not named (it is written to look like something else), but it
// is read as the program it is, with every risk check.
const ESCAPED = /\\/;
const SINK = /^\/dev\/(null|stdout|stderr|tty|fd\/[12])$/;
// Home and system folders: moving, emptying or overwriting these is a risk.
const HOME = /^(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/root|\/Users\/[^/]+)(?:\/|$)/;
const SYSTEM = /^\/(?:$|(?:etc|usr|bin|sbin|lib|lib32|lib64|boot|var|opt|dev|sys|proc|srv|System|Library|Applications)(?:\/|$))/;
// "~//.ssh" is "~/.ssh".
const oneSlash = (p) => String(p).replace(/\/{2,}/g, '/');
const homeOrSystem = (p) => HOME.test(oneSlash(p)) || SYSTEM.test(oneSlash(p));

// Where a write lands, said plainly when it is somewhere that matters.
function writeRisk(path) {
  const p = oneSlash(path);
  if (/^(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/root|\/Users\/[^/]+)\/\.ssh(?:\/|$)/.test(p)) return `writes to your SSH folder at ${said(p)}`;
  if (/^(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/root|\/Users\/[^/]+)\/\.[^/]/.test(p)) return `writes to the start-up or settings file ${said(p)}`;
  if (/^\/etc(?:\/|$)/.test(p)) return `writes to the system file ${said(p)}`;
  return `writes to ${said(p)}`;
}

// Splits a command into steps (on newlines, ; && || | &) and words, outside
// quotes. Each step: { words, raws (as typed, quotes and all), writes, input
// (a "<" redirect), code (a here-document or here-string feeds it) }. Also
// notes what makes it more than a list of programs: command substitution,
// redirects, here-documents (and their bodies, in `docs`).
export function readShell(command) {
  const src = String(command ?? '').replace(/\r\n?/g, '\n');
  const steps = [];
  const fresh = () => ({ words: [], raws: [], writes: [], input: false, code: false });
  let cur = fresh();
  let word = '';
  let raw = '';
  let quoted = false; // the current word had quotes (so it is never a control word)
  let q = null;
  const marks = new Set();
  const writes = [];
  const docs = []; // here-document bodies and here-strings: code nobody sees in the headline
  let redirect = null; // '>' / '<' / 'doc' / 'str' while the next word is a redirect target
  let waiting = []; // here-documents whose body starts after this line
  const endWord = () => {
    if (word || quoted) {
      if (redirect === 'doc') { /* the tag of a here-document */ } else if (redirect === 'str') docs.push(word);
      else if (redirect) {
        if (redirect === '<' || !SINK.test(word)) marks.add('redirect');
        if (redirect === '<') cur.input = true;
        if (redirect === '>' && !SINK.test(word)) { writes.push(word); cur.writes.push(word); }
      } else { cur.words.push(word); cur.raws.push(raw); }
      redirect = null;
    }
    word = '';
    raw = '';
    quoted = false;
  };
  const endStep = () => {
    endWord();
    // A redirect with no target is cut off by the end of its step: it never
    // takes the first word of the next one.
    if (redirect) marks.add('unbalanced');
    redirect = null;
    if (cur.words.length || cur.writes.length || cur.input || cur.code) steps.push(cur);
    cur = fresh();
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (q === "'") { raw += ch; if (ch === "'") q = null; else word += ch; continue; }
    // $'…' (ANSI-C quoting): a backslash escapes the next character, a quote too.
    if (q === "$'") {
      raw += ch;
      if (ch === "'") { q = null; continue; }
      if (ch === '\\' && next) { word += next; raw += next; i++; continue; }
      word += ch;
      continue;
    }
    if (q === '"') {
      raw += ch;
      if (ch === '"') { q = null; continue; }
      if (ch === '\\' && next) { word += next; raw += next; i++; continue; }
      if (ch === '$' && next === '(') {
        // Inside double quotes a substitution has quotes of its own: it is
        // taken whole, to its closing bracket. One this reader cannot follow
        // (a comment, a here-document or `case` inside, or never closed) makes
        // the line unreadable.
        marks.add('substitution');
        const { end, odd } = substEnd(src, i + 1);
        if (odd || end < 0) { marks.add('unbalanced'); word += ch; continue; }
        word += src.slice(i, end + 1);
        raw += src.slice(i + 1, end + 1);
        i = end;
        continue;
      }
      // "${…}" has quoting of its own inside the braces ("${x:-"'"}"): one
      // with a quote, bracket, backslash or another "${…}" in it is not
      // followed.
      if (ch === '$' && next === '{' && oddBraces(src, i + 1)) marks.add('unbalanced');
      if (ch === '`') {
        // A double quote inside backticks inside double quotes: unreadable.
        marks.add('substitution');
        const end = src.indexOf('`', i + 1);
        if (end < 0 || src.slice(i + 1, end).includes('"')) marks.add('unbalanced');
      }
      word += ch;
      continue;
    }
    if (ch === '$' && next === "'") { q = "$'"; quoted = true; raw += "$'"; i++; continue; }
    if (ch === "'" || ch === '"') { q = ch; quoted = true; raw += ch; continue; }
    if (ch === '\\' && next) {
      if (next === '\n') { i++; continue; } // a line continuation
      word += next; raw += ch + next; i++; continue;
    }
    if (ch === '$' && next === '{' && oddBraces(src, i + 1)) marks.add('unbalanced');
    if (ch === '`') { marks.add('substitution'); word += ch; raw += ch; continue; }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') { marks.add('substitution'); word += ch + next; raw += ch + next; i++; continue; }
    // A subshell or a function body: grammar, and a step boundary.
    if (ch === '(' || ch === ')') {
      endWord();
      // "name()" or "function name()" defines a function: the name is not run
      // there, and the body after it is read as steps of its own.
      const define = ch === '(' && /^[ \t]*\)/.test(src.slice(i + 1))
        && (cur.words.length === 1 || (cur.words.length === 2 && cur.words[0] === 'function' && cur.raws[0] === 'function'));
      // "coproc NAME ( … )": NAME is the coprocess, not a program.
      const coproc = ch === '(' && cur.words.length === 2 && cur.words[0] === 'coproc' && cur.raws[0] === 'coproc';
      if (define) { cur = fresh(); i = src.indexOf(')', i); } else if (coproc) cur = fresh();
      endStep();
      marks.add('control');
      continue;
    }
    if (ch === '\n') {
      endStep();
      for (const doc of waiting) {
        // The body runs to a line that is exactly the tag.
        const lines = src.slice(i + 1).split('\n');
        let skip = 0;
        const body = [];
        for (const line of lines) {
          skip += line.length + 1;
          if ((doc.strip ? line.replace(/^\t+/, '') : line) === doc.tag) break;
          body.push(line);
        }
        docs.push(body.join('\n'));
        i += skip;
      }
      waiting = [];
      continue;
    }
    if (ch === ';' || ch === '|' || (ch === '&' && next !== '>' && src[i - 1] !== '>')) {
      endStep();
      if ((ch === '|' || ch === '&') && next === ch) i++;
      else if (ch === ';' && next === ';') i++;
      continue;
    }
    if (ch === '>' || ch === '<' || (ch === '&' && next === '>')) {
      // A redirect: "N>&M" just joins two streams.
      let j = i;
      let op = '';
      while ('<>&|'.includes(src[j]) && src[j]) { op += src[j]; j++; }
      const fdOnly = /^[<>]&$|^>&$/.test(op) && /^[0-9-]/.test(src[j] ?? '');
      if (/^\d+$/.test(word) && !quoted) { word = ''; raw = ''; } // "2>" belongs to the redirect
      endWord();
      i = j - 1;
      if (fdOnly) { while (/[0-9-]/.test(src[i + 1] ?? '')) i++; continue; }
      if (op.startsWith('<<')) {
        marks.add('redirect');
        cur.code = true;
        if (op === '<<<') { marks.add('herestring'); redirect = 'str'; continue; }
        marks.add('heredoc');
        // Only a plain word (quoted whole, or not at all) is read as the tag.
        // Anything else and the body is read as commands, since bash may end
        // it somewhere else.
        const m = /^(-)?[ \t]*(?:([A-Za-z0-9_]+)|'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)")(?=[\s;|&<>)]|$)/.exec(src.slice(j));
        if (m) { waiting.push({ tag: m[2] ?? m[3] ?? m[4], strip: Boolean(m[1]) }); i = j + m[0].length - 1; } else {
          marks.add('oddtag');
          redirect = 'doc';
        }
        continue;
      }
      redirect = op.includes('>') ? '>' : '<';
      continue;
    }
    // A comment runs to the end of the line, and a quote, backtick or
    // backslash in it means nothing to bash. Read as words, two such quotes
    // in two comments would pair up and hide every line between them; the
    // line is not read as if it were whole.
    // Nothing else in it is read either: a "<", ">", "<<<" or "<<EOF" in a
    // comment is not a redirect or a here-document, so the comment is passed
    // over whole, to its newline.
    if (ch === '#' && !word && !raw && !quoted) {
      const eol = src.indexOf('\n', i);
      if (/['"`\\]|\$\(/.test(src.slice(i, eol < 0 ? src.length : eol))) marks.add('unbalanced');
      i = (eol < 0 ? src.length : eol) - 1;
      continue;
    }
    if (/\s/.test(ch)) { endWord(); continue; }
    word += ch;
    raw += ch;
  }
  endStep();
  if (q) marks.add('unbalanced');
  if (substitutions(src).open) marks.add('unbalanced');
  return { steps, marks, writes, docs };
}

// A "${…}" whose "{" is at `start` holds what this reader does not follow: a
// quote, a bracket, a backslash, a backtick or a "${…}" inside it, or it never
// closes. ("${x:-$HOME}" is followed.)
function oddBraces(src, start) {
  const close = src.indexOf('}', start + 1);
  return close < 0 || /["'`\\(){]/.test(src.slice(start + 1, close));
}

// The code inside $( ), ` `, <( ) and >( ), outside single quotes.
// `open` is set when one of them is never closed.
function substitutions(src) {
  const out = [];
  let open = false;
  let q = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (q === "$'") { if (ch === '\\') i++; else if (ch === "'") q = null; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && src[i + 1] === "'" && !q) { q = "$'"; i++; continue; }
    if (ch === "'" && !q) { q = "'"; continue; }
    if (ch === '"') { q = q === '"' ? null : '"'; continue; }
    if (ch === '`') {
      const end = src.indexOf('`', i + 1);
      if (end < 0) open = true;
      out.push(src.slice(i + 1, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end;
      continue;
    }
    if ('$<>'.includes(ch) && src[i + 1] === '(') {
      const { end, odd } = substEnd(src, i + 1);
      if (odd || end < 0) open = true;
      const j = end < 0 ? src.length : end;
      out.push(src.slice(i + 2, j));
      i = j;
    }
  }
  out.open = open;
  return out;
}

// The closing bracket of the substitution whose "(" is at `start`, outside
// quotes, or -1. `odd` is set when the body holds what this reader cannot
// follow: a comment, a here-document, `case` (its "x)" is not a closing
// bracket), a substitution inside double quotes inside it, or a "${…}" with
// quotes, brackets or another expansion in it.
function substEnd(src, start) {
  let depth = 0;
  let q = null;
  let odd = false;
  const wordStart = (j) => j === start + 1 || /[\s;|&()]/.test(src[j - 1]);
  for (let j = start; j < src.length; j++) {
    const ch = src[j];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (q === "$'") { if (ch === '\\') j++; else if (ch === "'") q = null; continue; }
    if (ch === '\\') { j++; continue; }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === '`' || (ch === '$' && src[j + 1] === '(')) odd = true;
      else if (ch === '$' && src[j + 1] === '{' && oddBraces(src, j + 1)) odd = true;
      continue;
    }
    if (ch === '$' && src[j + 1] === "'") { q = "$'"; j++; continue; }
    // "${a:-)}": the ")" is not the closing bracket.
    if (ch === '$' && src[j + 1] === '{') {
      if (oddBraces(src, j + 1)) odd = true;
      else { j = src.indexOf('}', j + 2); continue; }
    }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { if (--depth === 0) return { end: j, odd }; }
    else if (ch === '#' && wordStart(j)) odd = true;
    else if (ch === '<' && src[j + 1] === '<') { if (src[j + 2] === '<') j += 2; else odd = true; }
    else if (ch === 'c' && wordStart(j) && /^case(?=[\s;|&()]|$)/.test(src.slice(j))) odd = true;
  }
  return { end: -1, odd };
}

const shorten = (p, n = 60) => (p.length > n ? `${p.slice(0, n / 2 - 1)}…${p.slice(-(n / 2 - 1))}` : p);
const saidIn = (n) => (p) => `\`${shorten(String(p), n).replace(/`/g, "'")}\``;
const said = saidIn(60);
const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const ordinal = (n) => (n === 1 ? 'one more' : `${n} more`);

// Where the program a wrapper runs starts, and whether the wrapper itself was
// handed code as a string (su -c, flock -c, env -S).
function wrapped(base, w, i) {
  const spec = WRAPPERS[base];
  let k = i;
  let code = false;
  // su and runuser (without -u) run a shell: the words after the user name go
  // to it, so their options are read to the end and nothing after is a program.
  const shell = spec.shell && !(base === 'runuser' && w.slice(i).some((x) => x === '-u' || /^--user(=|$)/.test(x)));
  while (k < w.length) {
    const x = w[k];
    if (x === '--') { k++; if (shell) continue; break; }
    if (base === 'env' && ASSIGN.test(x)) { k++; continue; }
    if (x === '-') { k++; continue; } // su -: a login shell
    if (/^-[^-]/.test(x)) {
      // A cluster ("-vu root", "-uroot"): letters until the first that takes
      // a value; the rest of the word is that value, or else the next word is.
      const letters = x.slice(1);
      let step = 1;
      for (let p = 0; p < letters.length; p++) {
        if (spec.code && letters[p] === spec.code) code = true;
        if (spec.opts?.includes(letters[p])) { if (p === letters.length - 1) step = 2; break; }
      }
      k += step;
      continue;
    }
    if (/^--./.test(x)) {
      if (spec.code && CODE_LONG.test(x)) code = true;
      const long = x.slice(2);
      k += !long.includes('=') && spec.long?.includes(long) ? 2 : 1;
      continue;
    }
    if (shell) { k++; continue; } // the user name, then the shell's own arguments
    break;
  }
  return { at: shell ? w.length : Math.min(w.length, k + (spec.positional ?? 0)), code };
}

// Where cp, mv, install and ln put things: -t DIR / --target-directory DIR
// (or "=DIR", or joined on, "-tDIR"), else the last operand. `files` are the
// other operands, with option values taken out.
const VALUE_OPTS = { cp: 'S', mv: 'S', ln: 'S', install: 'SmogC' };
function operands(base, args) {
  const files = [];
  let target = null;
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (x === '--') { files.push(...args.slice(k + 1)); break; }
    if (/^--target-directory(=|$)/.test(x)) { target = x.includes('=') ? x.slice(x.indexOf('=') + 1) : args[++k]; continue; }
    if (/^--(suffix|mode|owner|group)$/.test(x)) { k++; continue; }
    if (/^--/.test(x)) continue;
    if (/^-./.test(x)) {
      const letters = x.slice(1);
      for (let p = 0; p < letters.length; p++) {
        const takes = letters[p] === 't' || (VALUE_OPTS[base] ?? '').includes(letters[p]);
        if (!takes) continue;
        const value = p < letters.length - 1 ? letters.slice(p + 1) : args[++k];
        if (letters[p] === 't') target = value;
        break;
      }
      continue;
    }
    files.push(x);
  }
  if (target != null) return { target, files };
  return { target: files.length >= 2 ? files.at(-1) : null, files: files.length >= 2 ? files.slice(0, -1) : files };
}

// git's subcommand, after its own options ("git -C /repo clean -fd").
function gitSub(args) {
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'].includes(x)) { k++; continue; }
    if (x.startsWith('-')) continue;
    return x;
  }
  return null;
}

// Each "-exec … ;" / "-execdir … +" / "-ok …" / "-okdir …" clause of find:
// the words of the command it runs.
function findClauses(args) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    if (!/^-(exec|execdir|ok|okdir)$/.test(args[k])) continue;
    let end = k + 1;
    while (end < args.length && args[end] !== ';' && args[end] !== '+') end++;
    if (end > k + 1) out.push(args.slice(k + 1, end));
    k = end;
  }
  return out;
}
// Words put back together as a command line, each one quoted as it was read.
const requote = (words) => words.map((x) => `'${x.replace(/'/g, "'\\''")}'`).join(' ');

// Reads a command: the programs it runs, in order, and what it can harm.
function analyze(command, depth = 0, { salvage = true } = {}) {
  const { steps, marks, writes, docs } = readShell(command);
  const reasons = new Set(marks);
  const programs = []; // a name, or null for one that cannot be named
  // Per program: 'wrapper' (sudo, env, timeout, xargs...: not counted as a
  // program), 'wrapped' (what a wrapper runs: always named) or 'plain'.
  const roles = [];
  const add = (name, role) => { programs.push(name); roles.push(role); };
  const risks = [];
  const texts = [];
  const writeTo = [...writes];
  const touched = []; // [verb, path] for home and system paths
  for (const step of steps) {
    const w = step.words;
    const r = step.raws;
    let i = 0;
    if (!w.length) { if (step.writes.length) reasons.add('bare'); continue; }
    const from = programs.length;
    const wrappedRole = () => (roles.length > from && roles.at(-1) === 'wrapper' ? 'wrapped' : 'plain');
    while (i < w.length) {
      const name = w[i];
      if (ASSIGN.test(name) && !/^\W/.test(r[i])) { reasons.add('environment'); i++; continue; }
      if (CONTROL_STEP.has(name) && !/^['"]/.test(r[i])) {
        reasons.add('control');
        // "for x do …; done" needs no ";" before "do": what follows it runs.
        const d = name === 'for' || name === 'select' ? w.findIndex((x, k) => k > i && x === 'do' && r[k] === 'do') : -1;
        if (d > 0) { i = d + 1; continue; }
        i = w.length;
        break;
      }
      // "function name { body; }": the name is defined, not run; the body is read.
      if (name === 'function' && r[i] === 'function') { reasons.add('control'); i += 2; continue; }
      // "coproc NAME { body; }" likewise: NAME is the coprocess, the body runs.
      if (name === 'coproc' && r[i] === 'coproc') {
        reasons.add('control');
        i += /^[A-Za-z_]\w*$/.test(w[i + 1] ?? '') && COMPOUND_OPEN.has(w[i + 2]) && !/^['"]/.test(r[i + 2]) ? 2 : 1;
        continue;
      }
      if (CONTROL.has(name) && !/^['"]/.test(r[i])) { reasons.add('control'); i++; continue; }
      if (OPAQUE.test(r[i]) && name !== '[') { reasons.add('opaque'); add(null, wrappedRole()); i = w.length; break; }
      const base = basename(name);
      if (WRAPPERS[base]) {
        reasons.add('wrapper');
        if (ESCAPED.test(r[i])) reasons.add('opaque');
        if (AS_ROOT.has(base)) risks.push('runs as root');
        add(ESCAPED.test(r[i]) ? null : base, 'wrapper');
        const { at, code } = wrapped(base, w, i + 1);
        if (code) reasons.add('inline');
        i = at;
        continue;
      }
      break;
    }
    if (i >= w.length) {
      // A wrapper that runs nothing ("sudo -v", "env") is the program itself.
      if (roles.length > from && roles.at(-1) === 'wrapper') roles[roles.length - 1] = 'plain';
      continue;
    }
    const name = w[i];
    const base = basename(name);
    const args = w.slice(i + 1);
    texts.push([base, ...args].join(' '));
    if (EVAL.has(base)) reasons.add('eval');
    if (INTERPRETER.test(base)) {
      if (args.some((x) => INLINE_FLAG.test(x))) reasons.add('inline');
      if (step.input || step.code) reasons.add('inline');
    }
    if (step.code) reasons.add('inline'); // a here-document is code nobody sees in the headline
    const sub = base === 'git' ? gitSub(args) : (SUBCOMMAND.test(base) && args[0] && !args[0].startsWith('-') ? args[0] : null);
    if (ESCAPED.test(r[i])) { reasons.add('opaque'); add(null, wrappedRole()); } else add(name.includes('/') ? name : base + (SUBCOMMAND.test(base) && sub ? ` ${sub}` : ''), wrappedRole());
    if (base === 'git' && (sub === 'clean' || sub === 'rm')) risks.push('deletes files');
    if (base === 'find') {
      // Every -exec clause runs a command of its own, read like any other.
      for (const clause of findClauses(args)) {
        reasons.add('wrapper');
        const inner = analyze(requote(clause), depth, { salvage: false });
        programs.push(...inner.programs);
        roles.push(...inner.roles.map((x) => (x === 'plain' ? 'wrapped' : x)));
        risks.push(...inner.risks);
        for (const x of inner.reasons) if (x !== 'bare') reasons.add(x);
        texts.push(...inner.texts);
        writeTo.push(...inner.writes);
      }
      if (args.includes('-delete')) risks.push('deletes files');
    }
    const plain = args.filter((x) => !x.startsWith('-'));
    if (base === 'tee') writeTo.push(...plain);
    if (base === 'dd') {
      for (const x of args.filter((y) => y.startsWith('of='))) { if (homeOrSystem(x.slice(3))) touched.push(['overwrites', x.slice(3)]); else writeTo.push(x.slice(3)); }
    }
    // A copy into the project is ordinary work; into home or system folders it is a write worth saying.
    const ops = ['cp', 'mv', 'install', 'ln'].includes(base) ? operands(base, args) : null;
    if (ops?.target != null && homeOrSystem(ops.target)) writeTo.push(ops.target);
    if (base === 'rsync' && plain.length >= 2 && homeOrSystem(plain.at(-1))) writeTo.push(plain.at(-1));
    if (base === 'mv') for (const p of ops.files) if (homeOrSystem(p)) touched.push(['moves', p]);
    if (base === 'truncate') for (const p of plain.filter((x) => !/^\d/.test(x))) if (homeOrSystem(p)) touched.push(['empties', p]); else writeTo.push(p);
    if (base === 'shred') for (const p of plain) if (homeOrSystem(p)) touched.push(['destroys', p]);
    if (/^mkfs(\.\w+)?$|^mke2fs$|^mkswap$|^wipefs$/.test(base)) risks.push('formats a disk');
  }
  // Code inside substitutions and here-documents: its programs and harm count too.
  const subs = substitutions(String(command ?? ''));
  // Deeper than this the code is not read: the line is not read as if whole.
  if (depth >= 3 && (subs.length || docs.length)) reasons.add('unbalanced');
  if (depth < 3) {
    for (const body of subs) {
      const inner = analyze(body, depth + 1);
      programs.push(...inner.programs);
      roles.push(...inner.roles);
      risks.push(...inner.risks);
      for (const x of inner.reasons) if (x !== 'bare') reasons.add(x);
      texts.push(...inner.texts);
    }
    for (const body of docs) {
      const inner = analyze(body, depth + 1);
      risks.push(...inner.risks);
      texts.push(...inner.texts);
    }
  }
  // Risks are looked for in every word, including inside substitutions and wrappers.
  const all = steps.flatMap((s) => s.words).flatMap((x) => x.split(/[\s`$();|&]+/)).filter(Boolean);
  const text = texts.join('\n');
  if (all.some((x) => DELETERS.has(basename(x))) || /\s-delete\b/.test(text) || /\bgit\s+(clean|rm)\b/.test(text)) risks.push('deletes files');
  for (const [verb, p] of touched) risks.push(`${verb} ${said(p)}`);
  for (const target of [...new Set(writeTo)]) risks.push(writeRisk(target));
  const raw = String(command ?? '');
  if (/\b(curl|wget)\b/.test(raw) && /\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(ba|z)?sh\s+<\(/.test(raw)) risks.push('runs code downloaded from the internet');
  if (all.some((x) => ['chmod', 'chown', 'chgrp'].includes(basename(x)))) risks.push('changes file permissions');
  if (/\bgit\b[^\n]*\spush\b[^\n]*\s(-f\b|-[a-zA-Z]*f\b|--force\b|--force-with-lease\b|\+\S)/.test(text)) risks.push('force-pushes');
  if (/\bgit\b[^\n]*\sreset\b[^\n]*\s--hard\b/.test(text)) risks.push('throws away uncommitted work');
  if (/\b(kubectl|oc)\b[^\n]*\s(delete|drain)\b|\bhelm\b[^\n]*\s(delete|uninstall)\b|\b(terraform|tofu)\b[^\n]*\s(destroy|-destroy)\b/.test(text)) risks.push('deletes cluster or cloud resources');
  if (reasons.has('environment') && !reasons.has('wrapper')) risks.push('changes its environment first');
  if (['inline', 'eval', 'substitution', 'heredoc', 'herestring'].some((x) => reasons.has(x))) risks.unshift('runs code hidden inside it');
  // A line whose quotes or substitutions are never closed: the quoting can hide
  // the rest of it ("echo 'hi; mv ~/.ssh /tmp/x"). Every risk check also reads it
  // with the quotes and backslashes taken out, so whatever it might run is
  // warned about too. Only risks are taken from that reading, never programs;
  // a false warning is the safe direction.
  // Three readings, since a quote or backslash may split a word or join two
  // ("m\"v\"", "~/.s\"s\"h"): with them taken out, taken out with every
  // substitution bracket read as a step break (so code nested deeper than is
  // followed, or after a "case x)", is read too), and with them as spaces.
  // The joined readings come first: only three risks are said.
  if (salvage && reasons.has('unbalanced')) {
    const gone = raw.replace(/['"\\]/g, '');
    for (const text of [gone.replace(/`/g, ''), gone.replace(/[$<>]\(|[`()]/g, ' ; '), raw.replace(/['"`\\]/g, ' ')]) {
      risks.push(...analyze(text, depth, { salvage: false }).risks);
    }
  }
  return { programs, roles, risks: [...new Set(risks)], reasons, texts, writes: [...new Set(writeTo)] };
}

const COMPOUND = ['substitution', 'redirect', 'unbalanced', 'control', 'wrapper', 'eval', 'inline', 'environment', 'opaque', 'heredoc', 'herestring', 'bare'];

// Says it. `count` names how many programs instead of which; `brief` sums up
// the places written to instead of naming each.
function render(a, { count = false, brief = false } = {}) {
  const named = [...new Set(a.programs.filter(Boolean))];
  const total = a.programs.length;
  let risks = a.risks;
  if (brief) {
    const writes = risks.filter((x) => x.startsWith('writes to') || /^(moves|empties|overwrites|destroys) `/.test(x));
    risks = risks.filter((x) => !writes.includes(x));
    if (writes.length) risks.push(`writes to or changes ${writes.length === 1 ? 'one file' : `${writes.length} files`}`);
  }
  const which = risks.length ? `, which ${list(risks)}` : '';
  const compound = COMPOUND.some((r) => a.reasons.has(r));
  if (!compound) {
    if (!total) return `run a command${which}.`;
    if (count || total > 4) return `run ${total} programs${count ? '' : `: ${a.programs.slice(0, 4).map(said).join(', ')}, and ${ordinal(total - 4)}`}${which}.`;
    if (total <= 3) return `run ${a.programs.map(said).join(', then ')}${which}.`;
    return `run ${total} programs: ${a.programs.map(said).join(', ')}${which}.`;
  }
  // R9b: wrappers (sudo, env, timeout, xargs...) are named in order but not
  // counted, and the program a wrapper runs is named even when the rest are counted.
  const run = a.programs.filter((_, k) => a.roles[k] !== 'wrapper');
  const counted = run.length;
  const ran = [...new Set(run.filter(Boolean))];
  const inner = [...new Set(a.programs.filter((x, k) => x && a.roles[k] === 'wrapped'))];
  const say = brief ? saidIn(30) : said;
  const among = !inner.length ? '' : `, among them ${inner.length > 3 ? `${inner.slice(0, 3).map(say).join(', ')} and others` : list(inner.map(say))}`;
  const names = count || ran.length > 3
    ? (counted === 1 && ran.length ? ` using ${said(ran[0])}` : counted ? ` of ${counted === 1 ? 'one program' : `${counted} programs`}${among}` : '')
    : (named.length ? ` using ${list(named.map(said))}` : '');
  // Quotes or a substitution never closed: what was found is not the whole of
  // it, so no part of it is named as if it were.
  // Every risk found is said, up to three, then "and more".
  if (a.reasons.has('unbalanced')) {
    const said3 = risks.length > 3 ? `, which ${risks.slice(0, 3).join(', ')} and more` : which;
    return `run a command I can't read in full${said3}.`;
  }
  if (a.reasons.has('opaque')) return `run a command whose program I can't name${names.replace(/^ using/, ', along with').replace(/^ of/, ', one of')}${which}.`;
  if (!total) return `run a compound command with no program${which}.`;
  return `run a compound command${names}${which}.`;
}

// What a shell command does, for the operator's ear. A plain list of programs
// is named in order. Anything more (a wrapper, a redirect, a substitution,
// hidden code) is a compound command: its programs are still named (the
// wrapped one too), or counted past three, with what it can harm, and the
// operator is told to say "more grog" for all of it. { summary, more, forms }:
// `forms` are shorter wordings for when the headline runs long.
export function describeShell(command) {
  const a = analyze(command);
  const compound = COMPOUND.some((r) => a.reasons.has(r));
  const forms = [render(a, { count: true }), render(a, { count: true, brief: true })];
  const full = render(a);
  const more = compound || a.programs.length > 4 || /…/.test(full);
  // The fullest wording that fits the headline on its own.
  let summary = [full, ...forms].find((x) => x.length <= HEADLINE_MAX) ?? forms.at(-1);
  if (summary.length > HEADLINE_MAX) summary = `${summary.slice(0, HEADLINE_MAX - 1).replace(/\s+\S*$/, '')}…`;
  return { summary, more: more || summary !== full, forms };
}

// The agent's own account of a request, which a prompt injection can write:
// its first sentence, without the pack's command words and end phrases, at
// most 120 characters, no markup.
export function claim(description, pack = bundledWords()) {
  const text = speakable(description ?? '').replace(/`/g, '');
  const first = scrub(text.split(/(?<=[.!?])\s+/)[0] ?? '', pack);
  if (first.length <= 120) return first;
  const cut = first.slice(0, 119);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 60 ? cut.lastIndexOf(' ') : 119).replace(/[\s,;:–-]+$/, '')}…`;
}

// The spoken headline is at most this long. When it says "more grog for all of
// it" (added by the radio) that sentence fits inside the limit too.
export const HEADLINE_MAX = 220;
const MORE_HINT_ROOM = 30;

// One spoken sentence describing what an agent is asking permission to do.
//   { summary, details, more }: `more` is true when the summary leaves out
//   some of what runs, which the details give in full.
//   pack: the language pack whose words are removed from the agent's claim
//   (default: every bundled pack).
// Names (programs, files, addresses, tools) are in backticks: the radio says a
// command word inside them as "radio word" instead of dropping it.
export function describeRequest(toolName, input = {}, { pack } = {}) {
  if (toolName === 'Bash') {
    // Say what runs first: that part is fact. The description is the agent's
    // own words (and a prompt injection can write it), so it comes second,
    // framed as the agent's claim. The full command is a detail ("more grog").
    const cmd = String(input.command ?? '');
    const shell = describeShell(cmd);
    let { more } = shell;
    const c = claim(input.description, pack ?? bundledWords());
    const says = c ? ` The agent says: ${c}${/[.!?…]$/.test(c) ? '' : '.'}` : '';
    const full = cmd.trim().replace(/\s*\n\s*/g, '; ').replace(/`/g, "'");
    const details = full ? [`In full: \`${full.length > 600 ? `${full.slice(0, 600)}\`, and more on the screen` : `${full}\``}`] : [];
    const fits = (s, m = more) => s.length <= HEADLINE_MAX - (m ? MORE_HINT_ROOM : 0);
    // R9: the agent's claim never costs a fact. The fullest wording of the
    // command that fits on its own is chosen first; the claim is added only if
    // it fits whole beside it, and is otherwise left out.
    const pick = (must) => {
      for (const form of [shell.summary, ...shell.forms]) {
        const m = must || form !== shell.summary;
        if (fits(form, m)) return [form, m];
      }
      return [`${shell.forms.at(-1).slice(0, HEADLINE_MAX - MORE_HINT_ROOM - 1).replace(/\s+\S*$/, '')}…`, true];
    };
    let summary;
    [summary, more] = pick(more);
    if (says && fits(`${summary}${says}`)) summary = `${summary}${says}`;
    // A claim left out is more to hear: the wording is picked again with
    // room for "more grog" in the headline.
    else if (says && !more) [summary, more] = pick(true);
    return { summary, details, more };
  }
  const name = (s) => said(String(s));
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const file = input.file_path ?? input.notebook_path;
    return { summary: `change the file ${file ? name(file) : 'with no name'}, outside the usual project area.`, details: [] };
  }
  if (toolName === 'Read') {
    return { summary: `read the file ${name(input.file_path ?? '')}, outside the project.`, details: [] };
  }
  if (toolName === 'WebFetch') {
    let host = null;
    try { host = new URL(input.url).hostname; } catch { /* keep default */ }
    return { summary: `fetch a page from ${host ? name(host) : 'a website'}.`, details: [] };
  }
  if (toolName === 'WebSearch') {
    return { summary: `search the web for ${input.query ? name(speakable(input.query)) : 'something'}.`, details: [] };
  }
  if (toolName.startsWith('mcp__')) {
    const [, server, tool] = toolName.split('__');
    return { summary: `use the tool ${name(tool ?? '')} from ${name(server ?? '')}.`, details: [] };
  }
  return { summary: `use the tool ${name(toolName)}.`, details: [] };
}

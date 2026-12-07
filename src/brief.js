// Turns an agent's written output into something worth hearing.
import { basename, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { scrub } from './prowords.js';
import { WRAPPERS, wrapped, check, hereTag, readOptions, longOption, longNames, PROGRAMS } from './plain.js';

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
// The wrapper table and how its options are read are shared with the plain
// grammar (src/plain.js), so the check and the reader agree on where the
// program a wrapper runs starts. The reader also knows a few wrappers the
// plain grammar does not take (a line with one is outside it): they are read
// only so the whole-text scan finds the risks of what they run.
const READ_WRAPPERS = {
  ...WRAPPERS,
  parallel: { opts: 'jSa', long: ['jobs', 'sshlogin', 'arg-file'] },
  watch: { opts: 'nq', flags: 'tbecgxpwd', long: ['interval'], longFlags: ['no-title', 'beep', 'errexit', 'chgexit', 'exec', 'precise', 'no-wrap', 'differences', 'color', 'no-color'] },
  strace: { opts: 'oepsSuIEbX', flags: 'fFcCdhiqrtTvVwxyzZDk', long: ['output', 'user', 'env'] },
  busybox: {},
  pkexec: { opts: 'u', long: ['user'], longFlags: ['keep-cwd', 'disable-internal-agent'] },
};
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
// Matches INLINE in src/plain.js: -c -e -E -p -r -m --eval --print, and run.
const INLINE_FLAG = /^(?:-[a-zA-Z]*[ceErpm]|--(?:eval|print|command|exec)(?:=|$)|eval$|run$)/;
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
// A quote in a program word ("r'm'", "'git'") is outside the plain grammar.
const QUOTED = /['"]/;
const SINK = /^\/dev\/(null|stdout|stderr|tty|fd\/[12])$/;
// Home and system folders: moving, emptying or overwriting these is a risk.
const HOME = /^(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+|\/root|\/Users\/[^/]+)(?:\/|$)/;
const SYSTEM = /^\/(?:$|(?:etc|usr|bin|sbin|lib|lib32|lib64|boot|var|opt|dev|sys|proc|srv|System|Library|Applications)(?:\/|$))/;
// A path as the filesystem sees it: "~//.ssh", "~/a/../.ssh" and "~user/.ssh"
// are a home's ".ssh"; "/./etc" and "/tmp/../etc" are "/etc". A home path
// whose ".." climbs out of the home is "/".
const oneSlash = (path) => {
  const p = String(path).replace(/^~[^/]+/, '~');
  const m = /^(~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(p);
  const root = m ? m[1] : (p.startsWith('/') ? '' : null);
  if (root === null) return p.replace(/\/{2,}/g, '/');
  const out = [];
  for (const x of p.slice(root.length).split('/')) {
    if (!x || x === '.') continue;
    if (x !== '..') out.push(x);
    else if (out.length) out.pop();
    else if (m) return '/';
  }
  return root && !out.length ? root : `${root}/${out.join('/')}`;
};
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
    // A substitution is one word (or part of one), taken whole to its close:
    // "x=$(tee ~/.ssh/k)" is an assignment, never "x=$(tee" then a program
    // "~/.ssh/k)". Its code is read on its own (substitutions()).
    if (ch === '`') {
      marks.add('substitution');
      const end = src.indexOf('`', i + 1);
      if (end < 0) { marks.add('unbalanced'); word += ch; raw += ch; continue; }
      word += src.slice(i, end + 1);
      raw += src.slice(i, end + 1);
      i = end;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      marks.add('substitution');
      const { end, odd } = substEnd(src, i + 1);
      if (odd || end < 0) { marks.add('unbalanced'); word += ch + next; raw += ch + next; i++; continue; }
      word += src.slice(i, end + 1);
      raw += src.slice(i, end + 1);
      i = end;
      continue;
    }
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
        // The tag as bash reads it (hereTag, shared with the plain grammar).
        // One it does not take, and the body is read as commands, since bash
        // may end it somewhere else (the line is outside the plain grammar).
        const m = hereTag(src, j);
        if (m) { waiting.push({ tag: m.tag, strip: m.strip }); i = m.end - 1; } else {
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
  // Text that ends inside a quote: what follows it was never seen.
  out.open = open || Boolean(q);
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

// Where cp, mv, install and ln put things: -t DIR / --target-directory DIR
// (or "=DIR", or joined on, "-tDIR"), else the last operand. `files` are the
// other operands. Read from the plain grammar's option table (readOptions),
// loosely: an abbreviation ("--t=DIR", "--target DIR") is read as GNU reads it.
function operands(base, args) {
  const { opts, operands: files } = readOptions(base, args, { loose: true });
  const t = opts.find((x) => x.name === '-t' || x.name === '--target-directory');
  if (t) return { target: t.value, files };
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
    while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
    if (end > k + 1) out.push(args.slice(k + 1, args[end] === '+' ? end - 1 : end));
    k = end;
  }
  return out;
}
// Words put back together as a command line: a plain word as it is ("FOO=1"
// stays an assignment), anything else single-quoted.
const requote = (words) => words.map((x) => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(x) ? x : `'${x.replace(/'/g, "'\\''")}'`)).join(' ');

// Fix round 13 (H4 r9 Note A): option values that name a file written, read
// for the risk words only. `short`: letters that take the file (joined on,
// at the end of a cluster, "-ao/etc/x", or the next word); `long`: names
// that take it ("--output=/x", "--output /x"); `longs`: every long name of
// the program's table, so a unique start is read as GNU reads it ("--out=/x",
// fix round 14) and an ambiguous one is not. Over-reads on purpose (a
// letter inside another option's value may be taken as one): a false write
// warning is the safe direction.
function optionValues(words, short = '', long = [], longs = long) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    const x = words[k];
    if (x === '--') break;
    if (x.startsWith('--')) {
      const [typed, ...rest] = x.slice(2).split('=');
      if (!long.includes(longOption(typed, longs))) continue;
      const v = rest.length ? rest.join('=') : words[k + 1];
      if (!rest.length) k++;
      if (v) out.push(v);
      continue;
    }
    const m = /^-([A-Za-z]*)/.exec(x);
    if (!m || x === '-') continue;
    const at = [...m[1]].findIndex((l) => short.includes(l));
    if (at < 0) continue;
    const v = x.slice(2 + at) || words[k + 1];
    if (!x.slice(2 + at)) k++;
    if (v) out.push(v);
  }
  return out;
}

// What `time` and `script` write (H4 r9: "time -ao/etc/cron.d/x", "script
// -qO/etc/cron.d/x", "script FILE"). `time`'s own words only (before the
// program it runs); every word of `script`, whose first plain word is the
// file it writes the typescript to.
function wrapperWrites(base, words) {
  const longs = longNames(READ_WRAPPERS[base]);
  if (base === 'time') return optionValues(words, 'o', ['output'], longs);
  // sudo -e / --edit FILE…: every file named after the options is written.
  if (base === 'sudo') {
    const out = [];
    let edit = false;
    for (let k = 0; k < words.length; k++) {
      const x = words[k];
      if (x === '--') { if (edit) out.push(...words.slice(k + 1)); break; }
      if (/^--/.test(x)) {
        // "--ed" is "--edit", as GNU reads it (fix round 14).
        const n = longOption(x.slice(2).replace(/=.*/s, ''), longs);
        if (n === 'edit') edit = true;
        else if (!x.includes('=') && READ_WRAPPERS.sudo.long.includes(n)) k++;
        continue;
      }
      const m = /^-([A-Za-z]+)$/.exec(x);
      if (m) {
        if (m[1].includes('e')) edit = true;
        if ('ugCDhpRrtUT'.includes(m[1].at(-1))) k++;
        continue;
      }
      if (/^-/.test(x)) continue;
      if (edit) out.push(x); else break;
    }
    return out;
  }
  if (base !== 'script') return [];
  const out = optionValues(words, 'OITB', ['log-out', 'log-in', 'log-timing', 'log-io'], longs);
  for (let k = 0; k < words.length; k++) {
    const x = words[k];
    if (x === '--') { if (words[k + 1]) out.push(words[k + 1]); break; }
    // A long option with a value takes the next word ("--com CODE" too).
    if (x.startsWith('--')) { if (!x.includes('=') && READ_WRAPPERS.script.long.includes(longOption(x.slice(2), longs))) k++; continue; }
    if (/^-[A-Za-z]/.test(x)) {
      // A value-taking letter last in its cluster takes the next word.
      const letters = /^-([A-Za-z]*)/.exec(x)[1];
      const at = [...letters].findIndex((l) => 'EIOTBc'.includes(l));
      if (at >= 0 && at === letters.length - 1 && x.length === letters.length + 1) k++;
      continue;
    }
    out.push(x);
    break;
  }
  return out;
}

// Options that run a program or code of their own (H4 r8 finding 1's list,
// r9 Note A): said as "runs code hidden inside it".
function runsCode(base, args) {
  if (base === 'git') {
    for (let k = 0; k < args.length; k++) {
      const x = args[k];
      if (/^-c/.test(x) || /^--config-env(=|$)/.test(x)) return true;
      if (['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix'].includes(x)) { k++; continue; }
      if (!x.startsWith('-')) break;
    }
  }
  if (base === 'rg' && args.some((x) => /^--pre(=|$)/.test(x))) return true;
  // GNU takes an abbreviation: "--compress" is "--compress-program".
  if (base === 'sort' && args.some((x) => { const n = x.split('=')[0]; return n.length >= 4 && '--compress-program'.startsWith(n); })) return true;
  if (base === 'go' && args.some((x) => /^--?exec(=|$)/.test(x))) return true;
  if (base === 'npm' && args.some((x) => /^--script-shell(=|$)/.test(x))) return true;
  if (base === 'tar') {
    for (let k = 0; k < args.length; k++) {
      const x = args[k];
      if (/^--checkpoint-action=exec=/.test(x) || (x === '--checkpoint-action' && /^exec=/.test(args[k + 1] ?? ''))) return true;
      if (/^--(?:to-command|use-compress-program|info-script|new-volume-script|rsh-command)(=|$)/.test(x)) return true;
    }
  }
  return false;
}

// ---- the plain grammar ----
// A line is read back with confidence only when it keeps to the plain grammar,
// an allowlist (src/plain.js; SECURITY.md, "The plain grammar"). Anything
// outside it is "a command I can't read in full", with the risk words found
// by scanning the whole text (salvageRisks). Returns why the line is outside
// it, or null.
export function outsidePlain(command) {
  return check(command)?.why ?? null;
}

// The shells whose -c code is read as a command line of its own.
const POSIX_SHELL = /^(?:(?:ba|z|da|k|a|mk|r)?sh|yash|rbash)$/;

// Reads a command: the programs it runs, in order, and what it can harm.
// `gate`: hold the line to the plain grammar (outsidePlain) — the whole line
// at the top, and each code string handed to a shell or wrapper. `salvage`:
// also scan the whole text for risk words (salvage()), whatever was parsed.
function analyze(command, depth = 0, { salvage = false, gate = false, loose = false } = {}) {
  const { steps, marks, writes, docs } = readShell(command);
  const reasons = new Set(marks);
  const verdict = gate ? check(command) : null;
  if (verdict) reasons.add('outside');
  // Read whole, but a program, subcommand or variable name in it is not one
  // the tables list: its programs are named. Only for the line itself, never
  // for a code string inside it (that reason is not passed up).
  if (verdict?.kind === 'program') reasons.add('unknown');
  const programs = []; // a name, or null for one that cannot be named
  // Per program: 'wrapper' (sudo, env, timeout, xargs...: not counted as a
  // program), 'wrapped' (what a wrapper runs: always named) or 'plain'.
  const roles = [];
  const add = (name, role) => { programs.push(name); roles.push(role); };
  const risks = [];
  const texts = [];
  const writeTo = [...writes];
  const touched = []; // [verb, path] for home and system paths
  // Code handed over as a string (sh -c, su -c, flock -c, env -S): read as a
  // command line of its own, held to the plain grammar, and what it runs is
  // named as what the wrapper runs.
  const readCode = (code) => {
    reasons.add('inline');
    if (depth >= 3) { reasons.add('unbalanced'); return; }
    const inner = analyze(code, depth + 1, { gate: !loose, loose });
    programs.push(...inner.programs);
    roles.push(...inner.roles.map((x) => (x === 'plain' ? 'wrapped' : x)));
    risks.push(...inner.risks);
    for (const x of inner.reasons) if (x !== 'bare' && x !== 'unknown') reasons.add(x);
    texts.push(...inner.texts);
    writeTo.push(...inner.writes);
  };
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
      if (QUOTED.test(r[i])) reasons.add('unbalanced');
      if (READ_WRAPPERS[base]) {
        reasons.add('wrapper');
        if (ESCAPED.test(r[i])) reasons.add('opaque');
        if (AS_ROOT.has(base)) risks.push('runs as root');
        add(ESCAPED.test(r[i]) ? null : base, 'wrapper');
        const { at, code, rest, unknown } = wrapped(base, w, i + 1, READ_WRAPPERS[base], { loose });
        // (/dev/null is no write, as for a redirect.)
        writeTo.push(...wrapperWrites(base, ['script', 'sudo'].includes(base) ? w.slice(i + 1) : w.slice(i + 1, at)).filter((x) => x !== '/dev/null'));
        // su / runuser -s PROGRAM (also joined, "-ls/tmp/x"): the program run
        // as the shell is not said, so it is code hidden inside it.
        if ((base === 'su' || base === 'runuser') && optionValues(w.slice(i + 1), 's', ['shell'], longNames(READ_WRAPPERS[base])).length) reasons.add('inline');
        if (!WRAPPERS[base]) reasons.add('outside');
        if (unknown) reasons.add('outside'); // an option the table does not know
        if (code != null) readCode(loose ? [code, ...w.slice(rest)].join(' ') : code);
        // su / runuser -- -c CODE: the words after "--" go to the shell
        // (outside the grammar, but read for its risk words).
        if ((base === 'su' || base === 'runuser') && code == null) {
          const d = w.indexOf('--', i + 1);
          const c = d < 0 ? -1 : w.findIndex((x, k) => k > d && /^-[a-zA-Z]*c$/.test(x));
          if (c >= 0 && w[c + 1] != null) readCode(loose ? w.slice(c + 1).join(' ') : w[c + 1]);
        }
        i = at;
        // GNU parallel: with no command before ":::", each word after it is a
        // command line of its own ("parallel ::: 'mv ~/.ssh /tmp/x'").
        if (base === 'parallel' && w[i] === ':::') {
          const t = w.slice(i + 1).filter((x) => x !== ':::');
          // Read loosely (quotes taken out), every tail of the words too.
          for (let k = 0; k < t.length; k++) { readCode(t[k]); if (loose) readCode(t.slice(k).join(' ')); }
          i = w.length;
          break;
        }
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
    // eval runs its words joined as code ("--" ends its options); trap, its
    // first word (later). Read loosely, every word of trap is read as code.
    if (base === 'eval' && args.length) readCode(args.filter((x, k) => !(k === 0 && x === '--')).join(' '));
    if (base === 'trap' && args.length) {
      const t = args[0] === '--' ? args.slice(1) : args;
      // Read loosely: every word, and every tail of the words joined (the
      // quotes around the code may have been taken out).
      if (loose) for (let k = 0; k < t.length; k++) { readCode(t[k]); readCode(t.slice(k).join(' ')); }
      else if (t.length > 1 && !t[0].startsWith('-')) readCode(t[0]);
    }
    // sh -c 'code' (and -xc, -lc ...): the code is read as a command line.
    // Read loosely, every word after -c is read as code of its own, so an
    // option after -c ("sh -c +e CODE", "-o nounset") never hides the code.
    if (POSIX_SHELL.test(base)) {
      const c = args.findIndex((x) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x));
      const code = args.slice(c + 1).filter((x) => !x.startsWith('-'));
      if (c >= 0 && code.length) {
        // Every tail of the words after -c, so whatever options come first
        // ("+e", "-o nounset"), the code after them is read.
        if (loose) for (let k = c + 1; k < args.length; k++) readCode(args.slice(k).join(' '));
        else readCode(code[0]);
      }
    }
    if (base === 'git' && (sub === 'clean' || sub === 'rm')) risks.push('deletes files');
    // Options as the plain grammar's tables read them (loosely: "--har" is
    // "--hard", "--force-w" is "--force-with-lease", Go's "--destroy" is
    // "-destroy"), so the risk words and the grammar cannot drift apart.
    {
      const read = readOptions(base, args, { loose: true });
      const has = (...names) => read.opts.some((x) => names.includes(x.name));
      if (base === 'git' && read.sub === 'reset' && has('--hard', '--merge', '--keep')) risks.push('throws away uncommitted work');
      // --mirror is not in push's table (it stays outside the grammar), so it
      // is looked for in the words, by any start git takes as it alone among
      // push's long options ("--mirr", "--m"; fix round 14).
      const mirror = base === 'git' && read.sub === 'push' && args.some((x) => x.startsWith('--') && longOption(x.slice(2).replace(/=.*/s, ''), [...longNames(PROGRAMS.git.subcommands.push), 'mirror']) === 'mirror');
      if (base === 'git' && read.sub === 'push' && (mirror || has('-f', '--force', '--force-with-lease', '-d', '--delete') || read.operands.some((x) => x.startsWith('+') || x.startsWith(':')))) risks.push('force-pushes');
      if (['terraform', 'tofu'].includes(base) && (read.sub === 'destroy' || has('-destroy'))) risks.push('deletes cluster or cloud resources');
      if (base === 'find' && has('-delete')) risks.push('deletes files');
      // curl -o FILE, sort -o FILE: a write like any other.
      if (['curl', 'sort'].includes(base)) for (const x of read.opts) if (['-o', '--output'].includes(x.name) && x.value) writeTo.push(x.value);
      // curl -O / --remote-name: the file is named after the URL's last part.
      if (base === 'curl' && args.some((x) => /^--remote-name(-all)?$/.test(x) || /^-[A-Za-z]*O/.test(x))) {
        for (const u of args.filter((x) => /^[a-z][a-z0-9+.-]*:\/\//i.test(x))) writeTo.push(u.replace(/[?#].*$/, '').split('/').filter(Boolean).at(-1) ?? u);
      }
      if (runsCode(base, args)) reasons.add('inline');
      // uniq IN OUT, xxd IN OUT: the second operand is written.
      if (['uniq', 'xxd'].includes(base) && read.operands.length >= 2) writeTo.push(read.operands[1]);
    }
    if (base === 'find') {
      // Every -exec clause runs a command of its own, read like any other.
      for (const clause of findClauses(args)) {
        reasons.add('wrapper');
        const inner = analyze(requote(clause), depth, { loose });
        programs.push(...inner.programs);
        roles.push(...inner.roles.map((x) => (x === 'plain' ? 'wrapped' : x)));
        risks.push(...inner.risks);
        for (const x of inner.reasons) if (x !== 'bare' && x !== 'unknown') reasons.add(x);
        texts.push(...inner.texts);
        writeTo.push(...inner.writes);
      }
      if (args.includes('-delete')) risks.push('deletes files');
      // -fprint FILE, -fprint0 FILE, -fprintf FILE FORMAT, -fls FILE: writes.
      for (let k = 0; k < args.length - 1; k++) if (/^-(fprint0?|fprintf|fls)$/.test(args[k])) writeTo.push(args[k + 1]);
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
      const inner = analyze(body, depth + 1, { loose });
      programs.push(...inner.programs);
      roles.push(...inner.roles);
      risks.push(...inner.risks);
      for (const x of inner.reasons) if (x !== 'bare' && x !== 'unknown') reasons.add(x);
      texts.push(...inner.texts);
    }
    for (const body of docs) {
      const inner = analyze(body, depth + 1, { loose });
      risks.push(...inner.risks);
      texts.push(...inner.texts);
    }
  }
  // Risks are looked for in every word, including inside substitutions and wrappers.
  const all = steps.flatMap((s) => s.words).flatMap((x) => x.split(/[\s`$();|&]+/)).filter(Boolean);
  const text = texts.join('\n');
  if (all.some((x) => DELETERS.has(basename(x))) || /\s-delete\b/.test(text) || /\bgit\s+(clean|rm)\b/.test(text)) risks.push('deletes files');
  // Said as the filesystem sees it: "/tmp/../etc/passwd" is "/etc/passwd".
  for (const [verb, p] of touched) risks.push(`${verb} ${said(oneSlash(p))}`);
  for (const target of [...new Set(writeTo)]) risks.push(writeRisk(target));
  const raw = String(command ?? '');
  // curl … | sh, | bash, | /bin/sh, |& sh, | sudo -u root bash, | env sh:
  // a shell anywhere in a later part of the pipeline; or sh <(curl …).
  if (/\b(curl|wget)\b/.test(raw) && /\|&?(?:[ \t]*(?:#[^\n]*)?\n)*[ \t]*[^;&|\n]*?(?:^|[\s/])(?:ba|z|da|k|a|mk)?sh(?=$|[\s;&|)])|\b(ba|z|da|k)?sh\s+<\(/.test(raw)) risks.push('runs code downloaded from the internet');
  if (all.some((x) => ['chmod', 'chown', 'chgrp'].includes(basename(x)))) risks.push('changes file permissions');
  if (/\bgit\b[^\n]*\spush\b[^\n]*\s(-f\b|-[a-zA-Z]*f\b|--force\b|--force-with-lease\b|--mirror\b|\+\S)/.test(text)) risks.push('force-pushes');
  if (/\bgit\b[^\n]*\sreset\b[^\n]*\s--hard\b/.test(text)) risks.push('throws away uncommitted work');
  if (/\b(kubectl|oc)\b[^\n]*\s(delete|drain)\b|\bhelm\b[^\n]*\s(delete|uninstall)\b|\b(terraform|tofu)\b[^\n]*\s(destroy|-destroy)\b/.test(text)) risks.push('deletes cluster or cloud resources');
  if (reasons.has('environment') && !reasons.has('wrapper')) risks.push('changes its environment first');
  if (['inline', 'eval', 'substitution', 'heredoc', 'herestring'].some((x) => reasons.has(x))) risks.unshift('runs code hidden inside it');
  if (salvage) risks.push(...salvageRisks(raw));
  // Harm first, then ordinary writes, then that code is hidden: a headline
  // cut short for length loses the least.
  const ranked = [...new Set(risks)].map((x, k) => [x, k]).sort((p, q) => riskRank(p[0]) - riskRank(q[0]) || p[1] - q[1]).map(([x]) => x);
  return { programs, roles, risks: ranked, reasons, texts, writes: [...new Set(writeTo)] };
}

// Risk words found in the whole text, whatever the reader made of it, so a
// step the parser missed (or a line it could not read) never loses its risk
// words. Only risks come from here, never programs; a false warning is the
// safe direction. The text is read four ways, since a quote, backslash or
// line continuation may split a word or join two ("m\"v\"", "~/.s\"s\"h",
// "r\<newline>m"), and a substitution may be nested past what is followed:
//   1. with line continuations, quotes, backslashes and backticks taken out;
//   2. the same, with every substitution bracket read as a step break;
//   3. with quotes, backticks and backslashes read as spaces;
//   4. word by word: any word naming a deleting, formatting, root or
//      permission-changing program, wherever it stands.
// Paths in all of them are read as the filesystem sees them (oneSlash).
const WORD_RISKS = [
  [(b) => DELETERS.has(b), 'deletes files'],
  [(b) => /^mkfs(\.\w+)?$|^mke2fs$|^mkswap$|^wipefs$/.test(b), 'formats a disk'],
  [(b) => AS_ROOT.has(b), 'runs as root'],
  [(b) => ['chmod', 'chown', 'chgrp'].includes(b), 'changes file permissions'],
];
function salvageRisks(raw) {
  // A "#" is never read as starting a comment here: a quoted '#' with its
  // quotes taken out would hide the rest of the line.
  const flat = unwrap(raw.replace(/\r\n?/g, '\n').replace(/\\\n/g, '')).replace(/#/g, ' ');
  const gone = flat.replace(/['"\\]/g, '');
  const out = [];
  for (const text of [gone.replace(/`/g, ''), gone.replace(/[$<>]\(|[`()]/g, ' ; '), flat.replace(/['"`\\]/g, ' ')]) {
    out.push(...analyze(text, 0, { loose: true }).risks);
  }
  for (const word of gone.split(/[^A-Za-z0-9_.+/~-]+/)) {
    const b = basename(word);
    for (const [test, risk] of WORD_RISKS) if (test(b)) out.push(risk);
  }
  return out;
}

// The text as bash would expand the quoting forms that hide a word: $'…'
// decoded (ansiC), $"…" read as "…", and a brace expansion ({rm,-rf,~}) as
// its words. Again on what that gives (a decoded $'…' may hold another), up
// to four times. Only for the whole-text scan.
function unwrap(text) {
  let t = text;
  for (let k = 0; k < 4; k++) {
    const next = ansiC(t).replace(/\$"/g, '"').replace(/\{([^{}\s]*(?:,|\.\.)[^{}\s]*)\}/g, (m, body) => ` ${body.split(',').join(' ')} `);
    if (next === t) break;
    t = next;
  }
  return t;
}

// $'…' (ANSI-C quoting) with its escapes decoded, as bash runs it:
// "$'\\x72\\x6d'" is "rm". Only for the whole-text scan.
function ansiC(text) {
  return text.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (m, body) => body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|[\s\S])/g, (e, x) => {
    if (/^[xuU]/.test(x)) return String.fromCodePoint(parseInt(x.slice(1), 16));
    if (/^[0-7]/.test(x)) return String.fromCharCode(parseInt(x, 8));
    return { n: '\n', t: '\t', r: ' ', a: '', b: '', e: '', f: '', v: '' }[x] ?? (x.startsWith('c') ? '' : x);
  }));
}

// Which risks are said first when only three are: harm to the machine, the
// home or the history first, a changed environment ("LD_PRELOAD=…", fix
// round 14) last among it, since any variable set counts; a write to an
// ordinary file next; that code is hidden last.
const riskRank = (x) => (/^runs code hidden/.test(x) ? 2 : /^writes to `/.test(x) ? 1 : /^changes its environment/.test(x) ? 0.5 : 0);

const COMPOUND = ['substitution', 'redirect', 'unbalanced', 'outside', 'control', 'wrapper', 'eval', 'inline', 'environment', 'opaque', 'heredoc', 'herestring', 'bare'];

// The places written to summed up ("writes to or changes 2 files"), said
// where the first of them was, ahead of "runs code hidden inside it".
function sumWrites(all) {
  const writes = all.filter((x) => x.startsWith('writes to') || /^(moves|empties|overwrites|destroys) `/.test(x));
  const risks = all.filter((x) => !writes.includes(x));
  const at = risks.findIndex((x) => riskRank(x) === 2);
  if (writes.length) risks.splice(at < 0 ? risks.length : at, 0, `writes to or changes ${writes.length === 1 ? 'one file' : `${writes.length} files`}`);
  return risks;
}

// Says it. `count` names how many programs instead of which; `brief` sums up
// the places written to instead of naming each.
function render(a, { count = false, brief = false, bare = false } = {}) {
  const named = [...new Set(a.programs.filter(Boolean))];
  const total = a.programs.length;
  const risks = brief ? sumWrites(a.risks) : a.risks;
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
  // Named even when the rest are counted: what a wrapper runs, and a wrapper
  // that runs it as root.
  const inner = [...new Set(a.programs.filter((x, k) => x && (a.roles[k] === 'wrapped' || (a.roles[k] === 'wrapper' && AS_ROOT.has(x)))))];
  const say = brief ? saidIn(30) : said;
  // Up to six (the brief wording shortens each name to fit them).
  const among = !inner.length || bare ? '' : `, among them ${inner.length > 6 ? `${inner.slice(0, 6).map(say).join(', ')} and others` : list(inner.map(say))}`;
  const names = count || ran.length > 3
    ? (counted === 1 && ran.length ? ` using ${said(ran[0])}` : counted ? ` of ${counted === 1 ? 'one program' : `${counted} programs`}${among}` : '')
    : (named.length ? ` using ${list(named.map(said))}` : '');
  // Quotes or a substitution never closed: what was found is not the whole of
  // it, so no part of it is named as if it were.
  // Every risk found is said, up to three, then "and more".
  // A program word that is not a plain name ("$CMD", "\\rm", "/???/r?"),
  // on a line otherwise read: "whose program I can't name", with every harm
  // word found. Outside the plain grammar the other names are not given.
  if (a.reasons.has('opaque') && !a.reasons.has('unbalanced')) {
    const others = a.reasons.has('outside') ? '' : names.replace(/^ using/, ', along with').replace(/^ of/, ', one of');
    return `run a command whose program I can't name${others}${which}.`;
  }
  const said3 = risks.length > 3 ? `, which ${risks.slice(0, 3).join(', ')} and more` : which;
  if (a.reasons.has('unbalanced')) return `run a command I can't read in full${said3}.`;
  // Outside the plain grammar. Read whole, with a program the tables do not
  // list: what was found is named ("using …"), since the line was read.
  if (a.reasons.has('outside')) {
    const found = a.reasons.has('unknown') && !a.reasons.has('opaque') ? names : '';
    return `run a command I can't read in full, a compound command${found}${said3}.`;
  }
  if (!total) return `run a compound command with no program${which}.`;
  return `run a compound command${names}${which}.`;
}

// ---- the switch ----
// The confident plain-grammar reader (readBack below) is OFF in this release.
// H4 round 9 tripped the CTO + CPO circuit-breaker on it (clustered wrapper
// short options with joined values: "time -ao/etc/cron.d/x", "su -ls/tmp/x"),
// so every shell line is read as "a command I can't read in full", with the
// risk words salvaged from the whole text, never a list of its programs, and
// the operator is told to say "more grog" for all of it (SECURITY.md, "How a
// shell line is read"). The follow-up reader slice turns this back on, with
// its tests (docs/FEATURES.md). Nothing else switches the reader on: the
// reader's own tests call readBack directly.
export const CONFIDENT_SHELL_READER = false;

// The opaque reading: "run a command I can't read in full", then the risk
// words found (the parse's and salvageRisks'), harm first, up to three, then
// "and more". `forms` is the shorter wording for a long headline: the places
// written to summed up. `more` is always true: the operator is told to say
// "more grog" for all of it.
export function opaqueShell(command) {
  const a = analyze(command, 0, { gate: true, salvage: true });
  const cut = (risks) => `run a command I can't read in full${risks.length ? `, which ${risks.length > 3 ? `${risks.slice(0, 3).join(', ')} and more` : list(risks)}` : ''}.`;
  // CPO 2026-12-03 ruling 2: every risk found, up to three, then "and more".
  const full = cut(a.risks);
  const forms = [cut(sumWrites(a.risks))];
  let summary = [full, ...forms].find((x) => x.length <= HEADLINE_MAX) ?? forms.at(-1);
  if (summary.length > HEADLINE_MAX) summary = `${summary.slice(0, HEADLINE_MAX - 1).replace(/\s+\S*$/, '')}…`;
  return { summary, more: true, forms, risks: a.risks };
}

// What a shell command does, for the operator's ear. While the switch above
// is off, the opaque reading, whatever the line.
export function describeShell(command) {
  return CONFIDENT_SHELL_READER ? readBack(command) : opaqueShell(command);
}

// The confident reader (switched off: see CONFIDENT_SHELL_READER). A plain
// list of programs is named in order. Anything more (a wrapper, a redirect, a
// substitution, hidden code) is a compound command: its programs are still
// named (the wrapped one too), or counted past three, with what it can harm,
// and the operator is told to say "more grog" for all of it.
// { summary, more, forms }: `forms` are shorter wordings for when the
// headline runs long.
export function readBack(command) {
  const a = analyze(command, 0, { gate: true, salvage: true });
  const compound = COMPOUND.some((r) => a.reasons.has(r));
  // The last wording drops the names to keep every risk word.
  const forms = [render(a, { count: true }), render(a, { count: true, brief: true }), render(a, { count: true, brief: true, bare: true })];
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
//   reader: how the command is read; describeShell (the opaque reading while
//   CONFIDENT_SHELL_READER is off) unless a test of the confident reader
//   passes readBack. Never passed in src/.
export function describeRequest(toolName, input = {}, { pack, reader = describeShell } = {}) {
  if (toolName === 'Bash') {
    // Say what runs first: that part is fact. The description is the agent's
    // own words (and a prompt injection can write it), so it comes second,
    // framed as the agent's claim. The full command is a detail ("more grog").
    const cmd = String(input.command ?? '');
    const shell = reader(cmd);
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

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
// the one that does the work.
const WRAPPERS = new Set(['sudo', 'doas', 'su', 'runuser', 'env', 'xargs', 'parallel', 'nohup', 'nice', 'ionice', 'timeout',
  'exec', 'command', 'builtin', 'time', 'watch', 'stdbuf', 'setsid', 'chroot', 'flock', 'unbuffer', 'script', 'strace', 'busybox']);
const AS_ROOT = new Set(['sudo', 'doas', 'su', 'runuser']);
// Shell grammar, not programs.
const CONTROL = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'function', 'select', 'coproc', '{', '}', '(', ')', '!', '[[', ']]']);
// Programs that run code passed inline with -c / -e.
const INLINE = /^(?:(?:ba|z|da|k|fi|c|tc|a)?sh|python[0-9.]*|node|nodejs|perl|ruby|php|deno|bun|osascript|pwsh|powershell|lua|Rscript)$/;
const INLINE_FLAG = /^(?:-[a-zA-Z]*[ce][a-zA-Z]*|--eval|--command|--exec|eval|-p)$/;
const EVAL = new Set(['eval', 'source', '.', 'trap']);
const SUBCOMMAND = /^(git|npm|npx|pnpm|yarn|docker|cargo|go|uv|pip|pip3|gh|cf|wrangler|kubectl|systemctl|brew|apt|apt-get|dnf|pacman)$/;
const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'wipe']);

// Splits a command into steps (on newlines, ; && || | &) and words, outside
// quotes. Also notes what makes it more than a list of programs: command
// substitution, redirects, here-documents.
export function readShell(command) {
  const src = String(command ?? '');
  const steps = [];
  let words = [];
  let word = '';
  let quoted = false; // the current word had quotes (so it is never a control word)
  let q = null;
  const marks = new Set();
  const writes = [];
  let redirect = null; // '>' while the next word is a redirect target
  let heredoc = null;
  const endWord = () => {
    if (word || quoted) {
      if (redirect) {
        // Output thrown away ("> /dev/null") is not worth a mention.
        if (redirect === '<' || !/^\/dev\/(null|stdout|stderr|tty)$/.test(word)) marks.add('redirect');
        if (redirect === '>' && !/^\/dev\/(null|stdout|stderr|tty)$/.test(word)) writes.push(word);
        redirect = null;
      } else words.push(word);
    }
    word = '';
    quoted = false;
  };
  const endStep = () => { endWord(); if (words.length) steps.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (q === "'") { if (ch === "'") q = null; else word += ch; continue; }
    if (q === '"') {
      if (ch === '"') { q = null; continue; }
      if (ch === '\\' && next) { word += next; i++; continue; }
      if (ch === '`' || (ch === '$' && next === '(')) marks.add('substitution');
      word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; quoted = true; continue; }
    if (ch === '\\' && next) {
      if (next === '\n') { i++; continue; } // a line continuation
      word += next; i++; continue;
    }
    if (ch === '`') { marks.add('substitution'); word += ch; continue; }
    if (ch === '$' && next === '(') { marks.add('substitution'); word += ch; continue; }
    if ((ch === '<' || ch === '>') && next === '(') { marks.add('substitution'); word += ch; continue; }
    if (ch === '\n') {
      endStep();
      if (heredoc) {
        // Skip the here-document body.
        const lines = src.slice(i + 1).split('\n');
        let skip = 0;
        let k = 0;
        for (; k < lines.length; k++) {
          skip += lines[k].length + 1;
          if ((heredoc.strip ? lines[k].trim() : lines[k]) === heredoc.tag) break;
        }
        i += skip;
        heredoc = null;
      }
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
      if (/^\d+$/.test(word)) word = ''; // "2>" belongs to the redirect
      endWord();
      i = j - 1;
      if (fdOnly) { while (/[0-9-]/.test(src[i + 1] ?? '')) i++; continue; }
      if (op.startsWith('<<')) {
        if (op === '<<<') { marks.add('redirect'); continue; }
        const m = /^(-)?\s*(['"]?)([\w.-]+)\2/.exec(src.slice(j));
        if (m) { heredoc = { tag: m[3], strip: Boolean(m[1]) }; i = j + m[0].length - 1; }
        marks.add('redirect');
        continue;
      }
      redirect = op.includes('>') ? '>' : '<';
      continue;
    }
    if (/\s/.test(ch)) { endWord(); continue; }
    word += ch;
  }
  endStep();
  if (q) marks.add('unbalanced');
  return { steps, marks, writes };
}

const said = (p) => `\`${String(p).replace(/`/g, "'")}\``;
const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const ordinal = (n) => (n === 1 ? 'one more' : `${n} more`);

// What a shell command does, for the operator's ear. A plain list of programs
// is named in order, every one of them; anything that hides what runs is
// called a compound command, with what it can harm. { summary, more }.
export function describeShell(command) {
  const { steps, marks, writes } = readShell(command);
  if (!steps.length) return { summary: 'run a command.', more: false };
  const risks = [];
  const reasons = new Set(marks);
  const programs = [];
  for (const words of steps) {
    let w = words;
    if (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      reasons.add('environment');
      while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
      if (!w.length) continue;
    }
    const name = w[0];
    const base = basename(name);
    if (CONTROL.has(name)) reasons.add('control');
    if (WRAPPERS.has(base)) reasons.add('wrapper');
    if (AS_ROOT.has(base)) risks.push('runs as root');
    if (EVAL.has(base)) reasons.add('eval');
    if (INLINE.test(base) && w.slice(1).some((x) => INLINE_FLAG.test(x))) reasons.add('inline');
    if (base === 'find' && w.some((x) => /^-(exec|execdir|ok|okdir|delete)$/.test(x))) reasons.add('wrapper');
    if (base === 'tee') writes.push(...w.slice(1).filter((x) => !x.startsWith('-')));
    if (base === 'dd') writes.push(...w.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
    programs.push(name.includes('/') ? name : base + (SUBCOMMAND.test(base) && w[1] && !w[1].startsWith('-') ? ` ${w[1]}` : ''));
  }
  // Risks are looked for in every word, including inside substitutions and wrappers.
  const all = steps.flat().flatMap((x) => x.split(/[\s`$();|&]+/)).filter(Boolean);
  const text = String(command);
  if (all.some((x) => DELETERS.has(basename(x))) || /\s-delete\b/.test(text) || /\bgit\s+(clean|rm)\b/.test(text)) risks.push('deletes files');
  for (const target of [...new Set(writes)]) risks.push(`writes to ${said(target)}`);
  if (/\b(curl|wget)\b/.test(text) && /\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(ba|z)?sh\s+<\(/.test(text)) risks.push('runs code downloaded from the internet');
  if (all.some((x) => ['chmod', 'chown', 'chgrp'].includes(basename(x)))) risks.push('changes file permissions');
  if (/\bgit\s+push\b[^\n;&|]*\s(-f|--force)/.test(text)) risks.push('force-pushes');
  if (reasons.has('environment') && !reasons.has('wrapper')) risks.push('changes its environment first');
  const compound = ['substitution', 'redirect', 'unbalanced', 'control', 'wrapper', 'eval', 'inline', 'environment'].some((r) => reasons.has(r));
  if (compound) {
    if (reasons.has('inline') || reasons.has('eval') || reasons.has('substitution')) risks.unshift('runs code hidden inside it');
    const r = [...new Set(risks)];
    return { summary: `run a compound command${r.length ? ` that ${list(r)}` : ''}.`, more: false };
  }
  if (programs.length <= 3) return { summary: `run ${programs.map(said).join(', then ')}.`, more: false };
  return { summary: `run ${programs.length} programs: ${programs.slice(0, 4).map(said).join(', ')}${programs.length > 4 ? `, and ${ordinal(programs.length - 4)}` : ''}.`, more: programs.length > 4 };
}

// The agent's own account of a request, which a prompt injection can write:
// its first sentence, without the pack's command words and end phrases, at
// most 120 characters, no markup.
export function claim(description, pack = bundledWords()) {
  const text = speakable(description ?? '').replace(/`/g, '');
  const first = scrub(text.split(/(?<=[.!?])\s+/)[0] ?? '', pack);
  if (first.length <= 120) return first;
  const cut = first.slice(0, 120);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 60 ? cut.lastIndexOf(' ') : 120).replace(/[\s,;:–-]+$/, '')}…`;
}

// One spoken sentence describing what an agent is asking permission to do.
//   { summary, details, more }: `more` is true when the summary leaves out
//   some of what runs, which the details give in full.
//   pack: the language pack whose words are removed from the agent's claim
//   (default: every bundled pack).
export function describeRequest(toolName, input = {}, { pack } = {}) {
  if (toolName === 'Bash') {
    // Say what runs first: that part is fact. The description is the agent's
    // own words (and a prompt injection can write it), so it comes second,
    // framed as the agent's claim. The full command is a detail ("more grog").
    const cmd = String(input.command ?? '');
    const { summary, more } = describeShell(cmd);
    const c = claim(input.description, pack ?? bundledWords());
    const says = c ? ` The agent says: ${c}${/[.!?…]$/.test(c) ? '' : '.'}` : '';
    const full = cmd.trim().replace(/\s*\n\s*/g, '; ').replace(/`/g, "'");
    const details = full ? [`In full: \`${full.length > 600 ? `${full.slice(0, 600)}\`, and more on the screen` : `${full}\``}`] : [];
    return { summary: `${summary}${says}`, details, more };
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const file = basename(String(input.file_path ?? input.notebook_path ?? 'a file'));
    return { summary: `change the file ${file}, outside the usual project area.`, details: [] };
  }
  if (toolName === 'Read') {
    return { summary: `read the file ${basename(String(input.file_path ?? ''))}, outside the project.`, details: [] };
  }
  if (toolName === 'WebFetch') {
    let host = 'a website';
    try { host = new URL(input.url).hostname; } catch { /* keep default */ }
    return { summary: `fetch a page from ${host}.`, details: [] };
  }
  if (toolName === 'WebSearch') {
    return { summary: `search the web for ${speakable(input.query ?? 'something')}.`, details: [] };
  }
  if (toolName.startsWith('mcp__')) {
    const [, server, tool] = toolName.split('__');
    return { summary: `use ${speakable(tool ?? '')} from ${speakable(server ?? '')}.`.replace(/\s+/g, ' '), details: [] };
  }
  return { summary: `use the ${toolName} tool.`, details: [] };
}

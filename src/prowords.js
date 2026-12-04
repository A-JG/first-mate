// Turns one transcribed utterance into radio procedure: is it a command, does
// it end the transmission, who is it addressed to.

// The same text is normalized several times per utterance (end phrase,
// addressing, quotes; scrub() tries many word windows), so the last results
// are kept per pack.
const memo = new WeakMap();

const swapMemo = new WeakMap();
function swaps(pack) {
  let x = swapMemo.get(pack);
  if (!x) {
    x = Object.entries(pack.mishearings ?? {}).map(([from, to]) => [from, to, new RegExp(`(?<= )${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?= )`, 'g')]);
    swapMemo.set(pack, x);
  }
  return x;
}

export function normalize(text, pack) {
  let seen = memo.get(pack);
  if (!seen) memo.set(pack, (seen = new Map()));
  const hit = seen.get(text);
  if (hit !== undefined) return hit;
  const swap = (s) => {
    // Word by word, so a mishearing said twice in a row ("cap'n, cap'n") is
    // swapped both times (a split on " capn " shares the space between them).
    for (const [from, to, re] of swaps(pack)) if (s.includes(` ${from} `)) s = s.replace(re, to);
    return s;
  };
  const out = swap(swap(` ${text.toLowerCase()} `).replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ')).trim();
  if (seen.size >= 1024) seen.delete(seen.keys().next().value);
  seen.set(text, out);
  return out;
}

// Remove a spoken phrase from the end / start of the original text, keeping the
// casing and punctuation of what remains. Works on whole tokens so that
// "10-4" (one token, two spoken words) is handled.
function stripSuffix(text, phrase, pack) {
  const toks = text.trim().split(/\s+/);
  for (let i = toks.length - 1; i >= 0; i--) {
    const n = normalize(toks.slice(i).join(' '), pack);
    if (n === phrase) return toks.slice(0, i).join(' ').replace(/[\s,;:–-]+$/, '').trim();
    if (n.length > phrase.length) break;
  }
  return text.trim();
}

function stripPrefix(text, phrase, pack) {
  const toks = text.trim().split(/\s+/);
  for (let i = 1; i <= toks.length; i++) {
    const n = normalize(toks.slice(0, i).join(' '), pack);
    if (n === phrase) return toks.slice(i).join(' ').replace(/^[\s,;:.!–-]+/, '').trim();
    if (n.length > phrase.length) break;
  }
  return text.trim();
}

function commandFor(norm, pack) {
  for (const [intent, phrases] of Object.entries(pack.commands)) {
    if (phrases.includes(norm)) return intent;
  }
  return null;
}

// Whisper invents a few words on breath and wind noise after the speaker has
// stopped. The speech worker drops an utterance made only of these
// (PHANTOMS in stt/worker.py); one trailing after an end phrase or a command
// is dropped here, so "Aye aye. Thank you." is still a yes.
export const PHANTOM_TAILS = ['thank you very much', 'thank you for watching', 'thanks for watching', 'thank you', 'thanks', 'bye bye', 'bye', 'you'];

// "aye aye aye aye" -> ["aye", "aye aye"]: recognisers repeat a short phrase
// heard twice. Every unit the phrase is a repeat of, shortest first.
function units(norm) {
  const w = norm.split(' ');
  const out = [];
  for (let k = 1; k <= w.length / 2; k++) {
    if (w.length % k) continue;
    const unit = w.slice(0, k).join(' ');
    let same = true;
    for (let i = k; i < w.length && same; i += k) same = w.slice(i, i + k).join(' ') === unit;
    if (same) out.push(unit);
  }
  return out;
}

// Words that introduce a quotation. An end phrase straight after one of these,
// with no pause (no punctuation) in between, is being quoted, not said:
// "change the sign-off message to over and out", "a button labelled fire the
// cannons". A pack may replace the list (`quoteCues`).
export const QUOTE_CUES = ['to', 'say', 'says', 'saying', 'said', 'read', 'reads', 'reading', 'called', 'named', 'titled',
  'labelled', 'labeled', 'label', 'message', 'text', 'phrase', 'word', 'words', 'string', 'as'];

// Index of the first token of `text` from which the rest normalizes to
// `phrase`, or -1.
function tailStart(toks, phrase, pack) {
  for (let i = toks.length - 1; i >= 0; i--) {
    const n = normalize(toks.slice(i).join(' '), pack);
    if (n === phrase) return i;
    if (n.length > phrase.length) break;
  }
  return -1;
}

// Is the end phrase at the end of `text` a quotation rather than the end of
// the order? It is when it sits inside quotation marks, or follows a quoting
// word with no pause in between. "..., over and out" (a pause) is an end.
export function quotedEnd(text, phrase, pack) {
  const toks = text.trim().split(/\s+/);
  const i = tailStart(toks, phrase, pack);
  if (i <= 0) return false; // the whole utterance is the end phrase, quoted or not
  const before = toks[i - 1];
  // In quotation marks: a quote, unless a full stop comes before it.
  if (/^["“‘]/.test(toks[i])) return !/[.!?]["”’]?$/.test(before);
  if (/[,.;:!?–—-]["”’]?$/.test(before)) return false;
  const cue = normalize(before, pack);
  return (pack.quoteCues ?? QUOTE_CUES).includes(cue);
}

// Everyday words an order can end on before the rest of an end phrase ("sound
// effects for the cannons", "fix the cannons"): never taken for a misheard end word.
export const ORDER_WORDS = ['for', 'from', 'fix', 'fill', 'free', 'feed', 'fit', 'face', 'fuse', 'fund', 'flag', 'fly',
  'off', 'of', 'on', 'or', 'our', 'out', 'over'];

// A word's consonant outline: first letter, then consonants with "gh", vowels,
// "y" and "h" dropped and doubles collapsed. "fire" -> "fr", "fight" -> "ft".
const outline = (w) => w[0] + w.slice(1).replace(/gh/g, '').replace(/[aeiouyh]/g, '').replace(/(.)\1+/g, '$1');

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// A near miss of a multi-word end phrase at the very end of what was said:
// every word but the first matches exactly ("the cannons", "and out" anchor
// it), and the first word sounds like the real one (same first letter,
// consonant outline within one edit) without being an everyday word an order
// could end on. "fight the cannons", "fiyah the cannons", "five the cannons".
// Returns the words as heard, or null. A false end costs a read-back the
// operator scraps with "belay that": orders and replies alike are read back,
// so nothing runs or is sent without a yes.
export function nearEnd(norm, pack) {
  if (pack.nearMiss === false) return null; // set where only the exact end phrase ends a transmission
  const words = norm.split(' ');
  const stop = pack.orderWords ?? ORDER_WORDS;
  for (const t of pack.terminators) {
    const tw = t.split(' ');
    if (tw.length < 3 || words.length < tw.length) continue;
    const tail = words.slice(-tw.length);
    if (tail.slice(1).join(' ') !== tw.slice(1).join(' ')) continue;
    const [heard, real] = [tail[0], tw[0]];
    if (heard === real || heard[0] !== real[0] || stop.includes(heard)) continue;
    if (outline(real).length >= 2 && editDistance(outline(heard), outline(real)) <= 1) return tail.join(' ');
  }
  return null;
}

// The end phrase that ends `bodyNorm`, unless it is quoted. A near miss of one
// counts only when `near` is set and no exact end phrase is there.
function endPhrase(body, bodyNorm, pack, near) {
  const exact = pack.terminators.find((x) => bodyNorm === x || bodyNorm.endsWith(` ${x}`));
  const t = exact ?? (near ? nearEnd(bodyNorm, pack) : null);
  if (!t || quotedEnd(body, t, pack)) return null;
  return t;
}

function parseOnce(text, pack) {
  const norm = normalize(text, pack);
  let ended = false;
  let body = text.trim();
  let bodyNorm = norm;

  // R15: one end phrase per transmission. The exact end phrase if it is there,
  // else a near miss of it, never a second: "make the pirates fight the
  // cannons, fire the cannons" keeps "fight the cannons". A stutter of the
  // same exact phrase ("fire the cannons, fire the cannons") is one end phrase
  // heard twice and is stripped whole; a quoted one ("... to over and out,
  // fire the cannons") stays.
  let first = null;
  for (let round = 0; round < 4; round += 1) {
    const t = endPhrase(body, bodyNorm, pack, first === null);
    if (!t || (first !== null && t !== first)) break;
    first = t;
    ended = true;
    const next = stripSuffix(body, t, pack);
    if (next === body) { bodyNorm = bodyNorm.slice(0, bodyNorm.length - t.length).trim(); break; }
    body = next;
    bodyNorm = normalize(body, pack);
    if (!pack.terminators.includes(t)) break; // a near miss is never repeated
  }
  // A command may carry one courtesy word: "aye aye, captain".
  let cmd = bodyNorm;
  const c = (pack.courtesy ?? []).find((x) => cmd.endsWith(` ${x}`));
  if (c) cmd = cmd.slice(0, -c.length).trim();
  const intent = commandFor(cmd, pack);
  if (intent) return { ended, body, intent };
  // A sound close to yes that is not one (`notYes` in the pack: "i i", "I...
  // I...", "I, I, captain"), on its own or repeated: never a yes, never an
  // order, never the start of dictation. Asked again like any other near yes.
  // One that is a word said twice ("i i") counts said any number of times
  // past that ("I, I, I.").
  const u = units(cmd);
  const said = (x) => {
    if (cmd === x || u.includes(x)) return true;
    const base = units(x)[0];
    return Boolean(base) && u.includes(base) && cmd.split(' ').length >= x.split(' ').length;
  };
  if ((pack.notYes ?? []).some(said)) return { ended, body, intent: null, notYes: true };
  // A near yes (nearYes() below): no yes, and no command. Over an approval
  // waiting for its answer the radio asks again with the whole headline
  // instead of taking it as the start of dictation; elsewhere it is words.
  const nearYes = isNearYes(cmd, pack);
  return { ended, body, intent: u.map((x) => commandFor(x, pack)).find(Boolean) ?? null, ...(nearYes ? { nearYes } : {}) };
}

// The only forms of yes: the pack's yes ("aye aye"), with at most one
// courtesy word ("aye aye, captain") or as a listed mishearing ("eye eye",
// "ay ay"; never "i i" or "I, I, I.", which are `notYes`), optionally followed, after a full stop, by exactly "thank you"
// (Whisper adds it on breath noise). Nothing else is a yes: no end phrase or
// near miss of one ("aye aye, fire the cannons"), no other trailing words
// ("you", "bye", "thanks for watching"), no repeats ("aye aye aye aye").
export function exactYes(text, pack) {
  let t = String(text ?? '').trim();
  const m = /^(.*\S)\.\s+thank\s+you\.?$/i.exec(t);
  if (m) t = m[1];
  const norm = normalize(t, pack);
  const yes = pack.commands?.yes ?? [];
  return yes.includes(norm) || (pack.courtesy ?? []).some((c) => yes.some((y) => norm === `${y} ${c}`));
}

// parse("add a test for login, over and out") ->
//   { ended: true, body: "add a test for login", intent: null }
// parse("go ahead") -> { ended: false, body: "go ahead", intent: "next" }
// A plain "over" does not end anything; it may be part of the instruction.
// Something heard as a yes that is not one of the exact forms (exactYes), or
// one of the pack's `notYes` sounds ("i i"), comes back with intent null and
// `notYes: true`.
// One of the pack's `nearYes` words ("aye", "affirmative"), with courtesy
// words or a phantom tail, comes back with intent null and `nearYes: true`.
export function parse(text, pack) {
  const p = parseLoose(text, pack);
  // Heard as a yes but not one of its exact forms: never a yes. One with the
  // shape of a near yes ("Aye aye you.", "Aye aye, thank you.", "Aye aye! Bye
  // bye.") is a near yes as well, so over a queued approval it is asked again
  // with that approval's headline.
  if (p.intent === 'yes' && (p.ended || !exactYes(text, pack))) {
    return { ...p, intent: null, notYes: true, ...(!p.ended && isNearYes(normalize(text, pack), pack) ? { nearYes: true } : {}) };
  }
  return p;
}

// A near yes, the one table SECURITY.md ("The voice safety boundary") states:
// one or more of the pack's `nearYes` phrases ("aye", "affirmative", "aye
// bye"), end to end, said any number of times ("Aye bye aye bye.", "Aye aye
// aye."), then any number of courtesy words (`courtesy`) or phantom words
// (the words of PHANTOM_TAILS: "Aye bye, captain. Thank you.", "Aye aye
// you."). An exact yes is tested first (exactYes): "aye aye" itself is never
// a near yes. `norm`: the words as normalize() gives them.
export function isNearYes(norm, pack) {
  const tail = new Set([...(pack.courtesy ?? []), ...PHANTOM_TAILS.flatMap((x) => x.split(' '))]);
  const words = String(norm ?? '').split(' ').filter(Boolean);
  while (words.length && tail.has(words.at(-1))) words.pop();
  const phrases = (pack.nearYes ?? []).map((x) => x.split(' ').filter(Boolean)).filter((x) => x.length);
  // Phrases end to end from word i to the end (each step is at least one word).
  const from = (i) => i === words.length || phrases.some((ph) => ph.every((x, k) => words[i + k] === x) && from(i + ph.length));
  return words.length > 0 && from(0);
}

function parseLoose(text, pack) {
  const p = parseOnce(text, pack);
  // A near yes is kept only when no phantom tail hides a command: "Aye aye.
  // Thank you." is a yes, not a near one.
  if (p.ended || p.intent || p.notYes) return p;
  const norm = normalize(text, pack);
  for (const tail of PHANTOM_TAILS) {
    if (!norm.endsWith(` ${tail}`)) continue;
    const head = stripSuffix(text, tail, pack);
    const q = parseOnce(head, pack);
    // Yes is held to its exact forms by parse().
    if (q.ended || q.intent || q.notYes) return q;
  }
  return p;
}

// Every phrase the radio acts on: the pack's command words and end phrases.
export function radioPhrases(pack) {
  return [...new Set([...Object.values(pack.commands ?? {}).flat(), ...(pack.terminators ?? [])])];
}

// Letters from other alphabets that look like Latin ones (Cyrillic, Greek).
const LOOKALIKE = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w', ѵ: 'v', ү: 'y',
  ɑ: 'a', ɡ: 'g', ı: 'i', ο: 'o', α: 'a', ε: 'e', ν: 'v', ρ: 'p', τ: 't', υ: 'u', κ: 'k', ι: 'i',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
};
// Characters that show and sound as nothing: zero-width spaces and joiners,
// soft hyphens, byte-order marks, direction marks and isolates, variation
// selectors, fillers, tag characters.
export const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]|\udb40[\udc00-\udc7f]/g;
// Text folded to plain Latin letters for matching: full-width and accented
// letters to their base, look-alike letters to Latin, invisible characters
// dropped (or, with `invisible: ' '`, read as a space: a speech engine or
// the recogniser may take one as a word break), "&" to "and". `from[k]` /
// `to[k]` give the span of the original text that folded character k came
// from.
// With `ticks: false`, backticks are dropped as well: they are not spoken.
export function fold(s, { ticks = true, invisible = '' } = {}) {
  let text = '';
  const from = [];
  const to = [];
  for (let i = 0; i < s.length; i++) {
    const ch = /[\uD800-\uDBFF]/.test(s[i]) && i + 1 < s.length ? s.slice(i, i + 2) : s[i];
    let f = ch.normalize('NFKD').replace(INVISIBLE, invisible).replace(/[\u0300-\u036f]/g, '');
    f = [...f].map((c) => LOOKALIKE[c] ?? c).join('');
    if (f === '&') f = ' and ';
    if (f === '`' && !ticks) f = '';
    for (let k = 0; k < f.length; k++) { text += f[k]; from.push(i); to.push(i + ch.length); }
    i += ch.length - 1;
  }
  return { text, from, to };
}

// Removes the pack's command words and end phrases (and anything heard as
// one: a listed mishearing such as "a vast" for "avast", or a listed
// sound-alike such as "eye aye" or "ayeaye") from text an agent wrote, before
// the First Mate reads it out. Matching is on the words as they will be
// spoken: backticks are not spoken, so they are ignored ("ay`e` ay`e`" is
// "aye aye"), and on the folded text, so "aye-aye", "Fire the cannons!",
// "x/avast", "over & out" and look-alike or full-width letters are all caught.
// With `keepTicks`, text in backticks (a command, a program name) keeps its
// shape: the part of a radio phrase inside backticks is replaced by the words
// "radio word", and the part outside them is removed.
// Taking a phrase out can join the words around it into another ("aye belay
// aye"), so it is done again until nothing more comes out. Text still changing
// after SCRUB_PASSES passes is built to defeat this: none of it is said, and
// `opts.fallback` (default SCRUB_FALLBACK) is returned in its place.
export const SCRUB_PASSES = 32;
export const SCRUB_FALLBACK = "words I won't read out";
const scrubbed = new WeakMap();
export function scrub(text, pack, opts = {}) {
  const fallback = 'fallback' in opts ? opts.fallback : SCRUB_FALLBACK;
  let seen = scrubbed.get(pack);
  if (!seen) scrubbed.set(pack, (seen = new Map()));
  const key = `${opts.keepTicks ? 1 : 0}\u0000${fallback}\u0000${text}`;
  if (seen.has(key)) return seen.get(key);
  let s = String(text ?? '');
  let out = fallback;
  for (let pass = 0; pass < SCRUB_PASSES; pass++) {
    const next = scrubOnce(s, pack, opts);
    if (next === s) { out = s; break; }
    s = next;
  }
  if (seen.size >= 256) seen.delete(seen.keys().next().value);
  seen.set(key, out);
  return out;
}

function scrubOnce(text, pack, { keepTicks = false } = {}) {
  const s = String(text ?? '');
  const phrases = new Set(radioPhrases(pack));
  if (!phrases.size || !s) return s;
  const width = (x) => x.split(' ').length;
  const longest = Math.max(...[...phrases, ...Object.keys(pack.mishearings ?? {})].map(width)) + 1;
  const alike = pack.soundalikes ?? {};
  const sound = (n) => n.split(' ').map((w) => alike[w] ?? w).join(' ');
  const hit = (n) => n && (phrases.has(n) || units(n).some((u) => phrases.has(u)));
  const found = [];
  // Matched twice: with invisible characters dropped ("a\u200bvast" is
  // "avast") and with them read as spaces ("fire\u200bthe\u200bcannons" is
  // "fire the cannons"). Either can be how it is heard. With them dropped, a
  // window is also matched with its spaces taken out, so invisible characters
  // mixed in any way ("fi\u00adre\u200bthe\u200bcannons", each one a word
  // break or not) still find the phrase.
  const flat = new Set([...phrases].map((p) => p.replace(/ /g, '')));
  for (const invisible of ['', ' ']) {
    const { text: f, from: fromAt, to: toAt } = fold(s, { ticks: false, invisible });
    const cut = [];
    // A word has a letter or digit in it: a lone apostrophe is not a word, so
    // it cannot spread a phrase ("aye ' ' ' aye") past the window.
    const words = [...f.matchAll(/[A-Za-z0-9'’]*[A-Za-z0-9][A-Za-z0-9'’]*/g)].map((m) => ({ at: m.index, end: m.index + m[0].length }));
    for (let i = 0; i < words.length; i++) {
      for (let j = Math.min(words.length, i + longest) - 1; j >= i; j--) {
        const n = normalize(f.slice(words[i].at, words[j].end), pack);
        // A window that normalises to the phrase, or to the phrase repeated
        // ("aye aye aye aye"), as written or with its sound-alikes swapped in.
        if (hit(n) || hit(normalize(sound(n), pack)) || (invisible === '' && n.includes(' ') === false && flat.has(n))) {
          const start = fromAt[words[i].at];
          const end = toAt[words[j].end - 1];
          if (cut.length && start < cut.at(-1)[1]) break;
          cut.push([start, end]);
          i = j;
          break;
        }
      }
    }
    found.push(...cut);
  }
  if (!found.length) return s;
  // The two readings' cuts, merged where they overlap.
  const cut = [];
  for (const [a, b] of found.sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (cut.length && a <= cut.at(-1)[1]) cut.at(-1)[1] = Math.max(cut.at(-1)[1], b);
    else cut.push([a, b]);
  }
  // What replaces a cut: with `keepTicks`, each run of it inside backticks is
  // said as "radio word" and the backticks stay; everything else goes.
  const replace = (a, b) => {
    if (!keepTicks) return '';
    let inside = (s.slice(0, a).match(/`/g) ?? []).length % 2 === 1;
    let put = '';
    for (const part of s.slice(a, b).split(/(`)/)) {
      if (part === '`') { put += part; inside = !inside; } else if (part) put += inside ? 'radio word' : ' ';
    }
    return put;
  };
  let out = '';
  let from = 0;
  for (const [a, b] of cut) { out += s.slice(from, a) + replace(a, b); from = b; }
  out += s.slice(from);
  if ((out.match(/`/g) ?? []).length % 2) out = out.replace(/`/g, '');
  return out
    .replace(/`[^`]*`/g, (m) => (/^`\s*`$/.test(m) ? '' : m))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
    .replace(/[,;:]\s*([.!?])/g, '$1')
    .replace(/([.!?])(?:\s*[,;:.!?])+/g, '$1')
    .replace(/^[\s,;:.!?–-]+/, '')
    .replace(/[\s,;:–-]+$/, '')
    .trim();
}

// Who a finished transmission is for.
//   "Bravo, also add tests"       -> { callsign: "Bravo", rest: "also add tests" }
//   "new traffic, in harbor ..."  -> { newTraffic: true, rest: "in harbor ..." }
//   "new project bird log, ..."   -> { newTraffic: true, create: "project", rest: "bird log, ..." }
//   "new thread, in harbor ..."   -> { newTraffic: true, create: "thread", rest: "in harbor ..." }
//   "negative, use yarn"          -> { leading: "no", rest: "use yarn" }
// `known` adds the callsigns of open threads, so a thread named under an
// older pack can still be addressed.
export function address(body, pack, known = []) {
  let rest = body;
  const lead = (phrases = []) => {
    const norm = normalize(rest, pack);
    const hit = [...phrases]
      .sort((a, b) => b.length - a.length)
      .find((p) => norm === p || norm.startsWith(`${p} `));
    if (hit) rest = stripPrefix(rest, hit, pack);
    return Boolean(hit);
  };
  const newTraffic = lead(pack.newTraffic);
  const create = lead(pack.newProject) ? 'project' : lead(pack.newThread) ? 'thread' : null;
  if (create) return { newTraffic: true, create, rest };
  if (newTraffic) return { newTraffic: true, rest };

  const norm = normalize(body, pack);
  const first = norm.split(' ')[0];
  const callsign = [...pack.callsigns, ...known].find((c) => c.toLowerCase() === first);
  if (callsign && norm.includes(' ')) return { callsign, rest: stripPrefix(body, first, pack) };
  // Only "negative, ..." is treated as a leading answer. A leading "copy" or
  // "roger" is too likely to be the first word of a real instruction.
  if (lead(pack.commands.no)) return { leading: 'no', rest };
  return { rest: body };
}

// If `text` starts with one of `phrases`, return what follows (possibly '');
// otherwise null. "Avast, Kraken, use yarn" -> "Kraken, use yarn".
export function leading(text, phrases = [], pack) {
  const norm = normalize(text, pack);
  const hit = [...phrases].sort((a, b) => b.length - a.length).find((p) => norm === p || norm.startsWith(`${p} `));
  if (!hit) return null;
  return stripPrefix(text, hit, pack);
}

export async function loadPack(path) {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(path, 'utf8'));
}

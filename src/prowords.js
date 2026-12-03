// Turns one transcribed utterance into radio procedure: is it a command, does
// it end the transmission, who is it addressed to.

export function normalize(text, pack) {
  let s = ` ${text.toLowerCase()} `;
  for (const [from, to] of Object.entries(pack.mishearings ?? {})) {
    s = s.split(` ${from} `).join(` ${to} `);
  }
  s = s.replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ');
  for (const [from, to] of Object.entries(pack.mishearings ?? {})) {
    s = s.split(` ${from} `).join(` ${to} `);
  }
  return s.trim();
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

// "aye aye aye aye" -> "aye aye": recognisers repeat a short phrase heard twice.
function collapse(norm) {
  const w = norm.split(' ');
  for (let k = 1; k <= w.length / 2; k++) {
    if (w.length % k) continue;
    const unit = w.slice(0, k).join(' ');
    let same = true;
    for (let i = k; i < w.length && same; i += k) same = w.slice(i, i + k).join(' ') === unit;
    if (same) return unit;
  }
  return norm;
}

function parseOnce(text, pack) {
  const norm = normalize(text, pack);
  let ended = false;
  let body = text.trim();
  let bodyNorm = norm;

  // A stuttered end phrase ("fire the cannons, fire the cannons") is stripped whole.
  for (let round = 0; round < 4; round += 1) {
    const t = pack.terminators.find((x) => bodyNorm === x || bodyNorm.endsWith(` ${x}`));
    if (!t) break;
    ended = true;
    const next = stripSuffix(body, t, pack);
    if (next === body) { bodyNorm = bodyNorm.slice(0, bodyNorm.length - t.length).trim(); break; }
    body = next;
    bodyNorm = normalize(body, pack);
  }
  // A command may carry a courtesy word: "affirmative, over".
  let cmd = bodyNorm;
  for (const c of pack.courtesy ?? []) {
    if (cmd.endsWith(` ${c}`)) cmd = cmd.slice(0, -c.length).trim();
  }
  return { ended, body, intent: commandFor(cmd, pack) ?? commandFor(collapse(cmd), pack) };
}

// parse("add a test for login, over and out") ->
//   { ended: true, body: "add a test for login", intent: null }
// parse("go ahead") -> { ended: false, body: "go ahead", intent: "next" }
// A plain "over" does not end anything; it may be part of the instruction.
export function parse(text, pack) {
  const p = parseOnce(text, pack);
  if (p.ended || p.intent) return p;
  const norm = normalize(text, pack);
  for (const tail of PHANTOM_TAILS) {
    if (!norm.endsWith(` ${tail}`)) continue;
    const q = parseOnce(stripSuffix(text, tail, pack), pack);
    if (q.ended || q.intent) return q;
  }
  return p;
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

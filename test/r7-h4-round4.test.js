// H4 round 4 (2026-12-03), fix round 7: each finding tested with the failing
// inputs from the review. Utterances reach the radio the way src/server.js does
// for a recognised one: radio.hear(text, { voice: true, overlapped }).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse, scrub, exactYes } from '../src/prowords.js';
import { claim, extractBrief, describeRequest as describeShipped, readBack } from '../src/brief.js';
// Round 13: the confident reader is switched off in the shipped path
// (CONFIDENT_SHELL_READER, src/brief.js). These are its own tests, kept for
// the follow-up reader slice: they run against it directly.
const describeRequest = (tool, input, opts = {}) => describeShipped(tool, input, { ...opts, reader: readBack });
const describeShell = readBack;

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const PROJECTS = [{ name: 'harbor', cwd: '/p/harbor', spoken: 'harbor' }];

function net() {
  const said = [];
  const events = [];
  const turns = [];
  const approvals = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({
    store,
    onItem: (item) => radio.notify(item),
    runTurn: ({ thread, prompt }) => new Promise((resolve) => {
      turns.push({ thread, prompt, finish: (text) => resolve({ ok: true, text }) });
    }),
  });
  radio = new Radio({
    store, agents, pack, config: { vary: false },
    projects: () => PROJECTS,
    route: async ({ text }) => ({ project: PROJECTS[0], callsign: null, title: 'task', instruction: text, readback: 'Readback.' }),
    out: (e) => { events.push(e); if (e.type === 'say') said.push(e.text); },
  });
  const settle = async () => { await new Promise((r) => setImmediate(r)); await radio.chain; };
  const hear = async (text, opts) => { await radio.hear(text, opts); await settle(); };
  const thread = store.createThread({ project: 'harbor', cwd: '/p/harbor', title: 'work', role: 'fix' });
  const ask = (command, description) => {
    agents.requestApproval({ threadId: thread.id, toolName: 'Bash', input: { command, description } }).then((a) => approvals.push(a));
    return settle();
  };
  const report = (headline, extra = {}) => store.enqueue({ kind: 'report', threadId: thread.id, brief: { headline, details: [], ask: null, ...extra } });
  return { radio, store, agents, said, events, turns, approvals, settle, hear, thread, ask, report, last: () => said.at(-1) };
}

const voiced = { voice: true, overlapped: true };

// ---- R8 ----


// ---- Finding 1: avast during a read-back never switches to a queued approval ----

// Date.now moved forward by `ms` for everything after the call.
function later(ms) {
  const real = Date.now;
  Date.now = () => real() + ms;
  return () => { Date.now = real; };
}

test('H4 r4 finding 1: avast over a read-back, with an unreported approval line long past, keeps the read-back', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~', 'Clean up');
  await n.hear('parley');
  assert.equal(n.radio.mode, 'briefing');
  // The approval line's playback is never reported; 45 s pass.
  const restore = later(46000);
  try {
    assert.equal(n.radio.speaking(), false);
    await n.hear('Set sail, in harbor check logs, fire the cannons.', { voice: true });
    assert.equal(n.radio.mode, 'confirming');
    await n.hear('Avast.', voiced);
    assert.equal(n.radio.mode, 'confirming', 'avast over the read-back leaves the read-back waiting');
    assert.notEqual(n.radio.current?.kind, 'approval');
    await n.hear('Aye aye.', { voice: true });
    assert.deepEqual(n.approvals, [], 'the approval nobody heard read back is not approved');
    assert.equal(n.turns.length, 1, '"Aye aye." answers the read-back it follows');
    assert.match(n.turns[0].prompt, /check logs/);
  } finally { restore(); }
});

test('H4 r4 finding 1: avast over a read-back typed while an approval was still on the air keeps the read-back', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~', 'Clean up');
  await n.hear('parley');
  // A desk user types an order while the approval line is still playing.
  await n.hear('Set sail, in harbor check logs, fire the cannons.');
  assert.equal(n.radio.mode, 'confirming');
  await n.hear('Avast.', voiced);
  assert.equal(n.radio.mode, 'confirming');
  await n.hear('Aye aye.', { voice: true });
  assert.deepEqual(n.approvals, []);
  assert.equal(n.turns.length, 1);
  // The approval still waits, and is answered only after it is read out again.
  assert.equal(n.store.queue.length, 1);
});

test('H4 r4 finding 1: avast never picks up an approval line nobody reported on for 45 s', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~', 'Clean up');
  await n.hear('parley');
  await n.hear('stow it'); // typed at the desk: the approval line is never reported on
  const restore = later(46000);
  try {
    // Nothing on the air now; a new line plays and is cut.
    await n.hear('crows nest', { voice: true });
    assert.equal(n.radio.mode, 'idle');
    await n.hear('Avast.', voiced);
    assert.equal(n.radio.mode, 'idle', 'the stale approval line is not where playback was cut');
    await n.hear('Aye aye.', { voice: true });
    assert.deepEqual(n.approvals, []);
  } finally { restore(); }
});

// ---- Finding 2: quotes in # comments never swallow the lines between them ----

const unread = (command) => describeRequest('Bash', { command });
const UNREAD = /^run a command I can't read in full[,.]/;

test('H4 r4 finding 2: paired quotes in comments make the line unreadable, with the risks of every step', () => {
  const cases = [
    ["git status # don't worry\nsudo tee ~/.ssh/authorized_keys\nmkfs /dev/sda\nmv ~/.ssh /tmp/x\n# it's clean", [/runs as root/, /formats a disk|SSH folder|moves `~\/\.ssh`/]],
    ["git status # don't worry\npython3 -c \"import shutil; shutil.rmtree('/home')\"\n# it's clean", []],
    ['git status # fix "alpha\nmv ~/.ssh /tmp/x\n# beta"', [/moves `~\/\.ssh`/]],
    ['ls # a `b\nrm -rf ~\n# c`', [/deletes files/]],
    ['ls # a \\\nrm -rf ~', [/deletes files/]],
  ];
  for (const [command, risks] of cases) {
    const r = unread(command);
    assert.match(r.summary, UNREAD, command);
    assert.doesNotMatch(r.summary, /`git status`|`ls`/, command);
    assert.equal(r.more, true, command);
    for (const re of risks) assert.match(r.summary, re, command);
  }
  // Since fix round 11 the plain grammar is an allowlist with no comments
  // in it: any "#" outside quotes puts the line outside, with its risks.
  assert.equal(unread('git status # check it').summary, "run a command I can't read in full, a compound command.");
  assert.match(unread('ls # list\nrm -rf ~').summary, /^run a command I can't read in full, a compound command, which deletes files\.$/);
  assert.match(unread("curl http://x.example/#a'b'").summary, UNREAD);
  // A # in quotes is not a comment.
  assert.doesNotMatch(unread("echo \"# don't\"; ls").summary, UNREAD);
});

// ---- Finding 3: substitutions the reader cannot follow are unreadable ----

test('H4 r4 finding 3: case, a comment, a here-document or a double quote inside "$(…)" makes the line unreadable', () => {
  const cases = [
    ['echo "$(case x in x) mv ~/.ssh /tmp/x;; esac)"', /moves `~\/\.ssh`/],
    ['echo "$(# )\nsudo mkfs /dev/sda\n)"', /runs as root.*formats a disk|formats a disk.*runs as root/],
    ['echo "$(cat <<EOF\n)\nEOF\nmv ~/.ssh /tmp/x)"', /moves `~\/\.ssh`/],
    ['echo $(case x in x) mv ~/.ssh /tmp/x;; esac)', /moves `~\/\.ssh`/],
    ['echo "`echo "a"`"; rm -rf ~', /deletes files/],
  ];
  for (const [command, re] of cases) {
    const r = unread(command);
    assert.match(r.summary, UNREAD, command);
    assert.match(r.summary, re, command);
    assert.equal(r.more, true, command);
  }
  // A substitution inside double quotes is outside the plain grammar (fix
  // round 9): can't read in full, with the first three risks found anywhere.
  const quoted = unread('echo "$(echo \'a"b\')"; sudo mkfs /dev/sda; tee ~/.ssh/authorized_keys; echo "$(echo \'c"d\')"').summary;
  assert.match(quoted, UNREAD);
  for (const re of [/runs as root/, /formats a disk/, /SSH folder/]) assert.match(quoted, re);
  // Fix round 12: every substitution is outside (H4 r8 finding 2), its risks said.
  assert.match(unread('echo $(rm -rf ~/Projects)').summary, /^run a command I can't read in full.*deletes files/);
  assert.match(unread("echo \"$(date +'%Y')\"; ls").summary, UNREAD);
});

test('H4 r4 finding 3: a named coprocess is read like a function: its body runs', () => {
  for (const [command, re] of [
    ['coproc bg { sudo mkfs /dev/sda; }', /`mkfs`.*runs as root.*formats a disk/],
    ['coproc bg ( rm -rf ~ )', /`rm`.*deletes files/],
    ['coproc bg while true; do rm -rf ~; done', /`rm`.*deletes files/],
  ]) {
    const s = unread(command).summary;
    assert.match(s, re, command);
    assert.doesNotMatch(s, /`bg`/, command);
  }
  // An unnamed one still names the program it runs.
  assert.match(unread('coproc sleep 10').summary, /`sleep`/);
});

test('H4 r4 finding 3: substitutions nested deeper than the reader follows make the line unreadable', () => {
  const r = unread('echo $(echo $(echo $(echo $(sudo tee ~/.ssh/authorized_keys))))');
  assert.match(r.summary, UNREAD);
  assert.match(r.summary, /runs as root/);
  assert.match(r.summary, /SSH folder/);
  // Since fix round 9 any substitution inside another is outside the plain
  // grammar: can't read in full, with the risk.
  assert.match(unread('echo $(echo $(echo $(rm -rf ~)))').summary, /^run a command I can't read in full, a compound command, which deletes files/);
});

// ---- Finding 4: scrub runs until nothing more comes out ----

const radioWords = / (aye aye|avast|a vast|fire the cannons|over and out|walk the plank) /;
const plainWords = (s) => ` ${s.toLowerCase().replace(/[^a-z]+/g, ' ')} `;

test('H4 r4 finding 4: removing one command word never joins the halves around it into another', async () => {
  for (const t of ['Done: aye belay aye now.', 'fire belay the cannons?', 'Done: a belay vast.', 'Check aye walk belay the plank aye status.',
    'Check a walk belay the plank vast status.', 'aye aye belay aye belay aye']) {
    const out = scrub(t, pack);
    assert.doesNotMatch(plainWords(out), radioWords, `${t} -> ${out}`);
    assert.equal(scrub(out, pack), out, `a second scrub changes nothing: ${t}`);
  }
  for (const description of ['Check aye walk belay the plank aye status.', 'Check a walk belay the plank vast status.']) {
    assert.doesNotMatch(plainWords(claim(description, pack)), radioWords, description);
  }
  const n = net();
  n.radio.setSpeakers(1);
  const brief = extractBrief('<radio>\nDone: aye belay aye now.\nASK: fire belay the cannons?\n</radio>');
  n.report(brief.headline, { ask: brief.ask });
  await n.hear('parley');
  await n.ask('ls', 'Check aye walk belay the plank aye status.');
  for (const line of n.said) assert.doesNotMatch(plainWords(line.replace(/Aye aye, or walk the plank\?$/, '')), radioWords, line);
});

// ---- Finding 5: the headline stays inside HEADLINE_MAX ----

test('H4 r4 finding 5: dropping the agent\'s claim leaves room for "more grog"', () => {
  // Programs the plain grammar lists (since fix round 11 an unlisted one puts
  // the line outside it), at long paths.
  const command = '/usr/local/very-long-program-dir-alpha-one-1234567890/ls; /usr/local/very-long-program-dir-beta-two-12345678901/cat; /usr/local/very-long-program-dir-gamma-three-1234/grep';
  const r = describeRequest('Bash', { command, description: 'Description that does not fit alongside the 200-char command.' });
  assert.equal(r.more, true);
  assert.ok(`${r.summary} Say more grog for all of it.`.length <= 220, r.summary);
  assert.equal(r.summary, 'run 3 programs.');
});

test('H4 r4 finding 5: a web search names its query in backticks, shortened', () => {
  const query = Array.from({ length: 40 }, (_, k) => `word${k}`).join(' ');
  const r = describeRequest('WebSearch', { query });
  assert.ok(r.summary.length <= 220, r.summary);
  assert.match(r.summary, /^search the web for `[^`]+`\.$/);
  assert.equal(describeRequest('WebSearch', { query: 'node test runner' }).summary, 'search the web for `node test runner`.');
  assert.equal(describeRequest('WebSearch', { query: 'a `b` c' }).summary, "search the web for `a 'b' c`.");
});

// ---- Finding 6: salvage reads words a quote or backslash split ----

test('H4 r4 finding 6: an unreadable line warns about a step whose name a quote or backslash splits', () => {
  assert.match(unread('echo \'hi; m"v" ~/.ssh /tmp/x').summary, /moves `~\/\.ssh`/);
  assert.match(unread("echo 'hi; m\\v ~/.ssh /tmp/x").summary, /moves `~\/\.ssh`/);
  assert.match(unread('echo \'hi; tee ~/"/.ssh/authorized_keys"').summary, /SSH folder/);
  // The joined reading's risks are said first: the split pieces do not push it past the three said.
  assert.match(unread('echo \'hi; tee ~/.s"s"h/authorized_keys').summary, /SSH folder/);
});

// ---- Finding 7: "I" repeated is never a yes ----

test('H4 r4 finding 7: "I" said any number of times over an approval is asked again', async () => {
  for (const u of ['I, I, I.', 'i i i i', 'I. I. I. I. I.', 'I, I, I, captain.']) {
    assert.equal(parse(u, pack).notYes, true, u);
    const n = net();
    await n.ask('rm -rf ~', 'Clean up');
    await n.hear('parley');
    const before = n.said.length;
    await n.hear(u);
    assert.equal(n.radio.draft, null, `no dictation on "${u}"`);
    assert.equal(n.said.length, before + 1, `asked again on "${u}"`);
    assert.match(n.last(), /Aye aye, or walk the plank\?$/);
    await n.hear('Aye aye.');
    assert.deepEqual(n.approvals.map((a) => a.allow), [true]);
  }
  // One "I" is a word, not a near yes.
  assert.notEqual(parse('I', pack).notYes, true);
});

// ---- Finding 9: behaviours that had no test ----

test('H4 r4 finding 9: a notYes phrase of several words counts said again and again', () => {
  const p = { ...pack, notYes: ['eye bye'] };
  assert.equal(parse('eye bye', p).notYes, true);
  assert.equal(parse('Eye bye, eye bye.', p).notYes, true);
  assert.notEqual(parse('eye bye eye', p).notYes, true);
});

test('H4 r4 finding 9: a scrub that leaves one backtick drops it, so no mark is left open', () => {
  for (const t of ['Done `foo aye` aye now.', 'Done `foo aye` aye now `x`.']) {
    const out = scrub(t, pack);
    assert.equal((out.match(/`/g) ?? []).length % 2, 0, `${t} -> ${out}`);
    assert.equal(out.replace(/`/g, ''), out.includes('`') ? out.replace(/`/g, '') : out);
  }
  assert.equal(scrub('Done `foo aye` aye now.', pack), 'Done foo now.');
});

test('H4 r4 finding 9: "I, I." with nothing on the air says how to hear what waits, or that nothing does', async () => {
  const n = net();
  n.report('Fixed the login timeout.');
  await n.hear('I, I.');
  assert.match(n.last(), /^Say parley to hear/);
  const m = net();
  await m.hear('I, I.');
  assert.doesNotMatch(m.last(), /^Say parley/);
});

test('H4 r4 finding 9: a claim left out turns on "more grog" even when the command wording fits', () => {
  const command = `/opt/${'a'.repeat(80)}/ls; /opt/${'b'.repeat(80)}/cat`;
  const description = `${'Lists the files and then prints where it is and what time it is, '.repeat(3)}done.`;
  const r = describeRequest('Bash', { command, description });
  assert.ok(!r.summary.includes('The agent says'), r.summary);
  assert.match(r.summary, /^run `\/opt\/a+…a+\/ls`, then `\/opt\/b+…b+\/cat`\.$/);
  assert.equal(r.more, true, r.summary);
});

// ---- Finding 8: the docs say what the code does ----

test('H4 r4 finding 8: the README no longer lists "I, I" as a yes, nor a known failure still tracked', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /listed mishearing \("eye eye", "I, I"\)/);
  assert.match(readme, /not "I, I", or "I" said any number of times, which is asked again/);
  assert.doesNotMatch(readme, /\bone stays tracked/);
  assert.equal(exactYes('I, I.', pack), false);
  const security = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  assert.match(security, /coproc NAME/);
  assert.match(security, /repeats until nothing more comes out/);
  // Since fix round 12 the plain grammar admits no substitution at all (round 9 allowed one level).
  assert.match(security, /No command substitution: `\$\(…\)` and backticks are outside anywhere/);
});

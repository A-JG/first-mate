// H4 round 5 (2026-12-03), fix round 8, findings 1 and 2: the approval
// invariant. "Aye aye." approves an approval only when that item's whole
// approval headline (who, the command and its risks, then the question) was
// the last thing said, with nothing said, cut or switched since. Otherwise the
// headline is said again, whole.
//
// (a) one test per failing sequence in the review, and (b) a seeded fuzz over
// thousands of random sessions, checked after every step by an oracle that
// watches only what the radio puts out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { exactYes, parse } from '../src/prowords.js';
import { LINES } from '../src/lines.js';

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
    store, agents, pack, config: { vary: false, crosstalkMs: 1e9 },
    projects: () => PROJECTS,
    route: async ({ text }) => ({ project: PROJECTS[0], callsign: null, title: 'task', instruction: text, readback: 'Readback.' }),
    out: (e) => { events.push(e); if (e.type === 'say') said.push(e); },
  });
  const settle = async () => { await new Promise((r) => setImmediate(r)); await radio.chain; };
  const hear = async (text, opts) => { await radio.hear(text, opts); await settle(); };
  const thread = store.createThread({ project: 'harbor', cwd: '/p/harbor', title: 'work', role: 'fix' });
  const ask = (command, description = 'Check server status.') => {
    agents.requestApproval({ threadId: thread.id, toolName: 'Bash', input: { command, description } })
      .then((a) => approvals.push({ command, allow: a.allow }));
    return settle();
  };
  const report = (headline) => {
    const item = store.enqueue({ kind: 'report', threadId: thread.id, brief: { headline, details: [], ask: null } });
    radio.notify(item);
    return settle();
  };
  const allowed = () => approvals.filter((a) => a.allow).map((a) => a.command);
  return { radio, store, agents, said, events, turns, approvals, allowed, settle, hear, thread, ask, report, last: () => said.at(-1)?.text };
}

const voiced = { voice: true, overlapped: true };
// Round 13: every shell line is read opaquely (CONFIDENT_SHELL_READER off);
// the two commands are told apart by their risk words.
const SAID = { rm: "a command I can't read in full, which deletes files", 'npm test': "a command I can't read in full\\." };
const HEADLINE = (cmd) => new RegExp(`^Bones, harbor\\. Asks leave to run ${SAID[cmd] ?? cmd}.* Aye aye, or walk the plank\\?$`);

// ---- (a) the five sequences from the review ----

test('H4 r5 finding 1a: stow, parley the next approval, avast, aye aye never approves the stowed rm -rf ~', async () => {
  for (const avast of [['Avast.', voiced], ['Avast.', undefined]]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.ask('npm test');
    await n.hear('parley');
    assert.match(n.last(), HEADLINE('rm'));
    await n.hear('stow it');
    await n.hear('parley');
    assert.match(n.last(), HEADLINE('npm test'));
    await n.hear(...avast);
    assert.equal(n.radio.current?.brief.headline.startsWith("run a command I can't read in full. "), true, 'avast never switches the item');
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], 'a yes after avast approves nothing');
    assert.match(n.last(), HEADLINE('npm test'), 'the headline on the air is said again, whole');
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['npm test']);
  }
});

test('H4 r5 finding 1b: a report briefed after a stowed approval; avast, aye aye notes the report', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.report('All tests pass.');
  await n.hear('parley');
  await n.hear('stow it');
  await n.hear('parley');
  assert.equal(n.radio.current?.kind, 'report');
  await n.hear('Avast.', voiced);
  assert.equal(n.radio.current?.kind, 'report');
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.equal(n.store.queue.length, 1, 'the report is noted; the approval still waits');
  assert.equal(n.store.queue[0].kind, 'approval');
});

test('H4 r5 finding 1c: idle after stow, or after a typed read-back, avast never brings back the approval', async () => {
  for (const after of ['stow', 'confirm', 'cancel']) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    if (after === 'stow') await n.hear('stow it');
    else {
      await n.hear('Set sail, in harbor check logs, fire the cannons.');
      assert.equal(n.radio.mode, 'confirming');
      await n.hear(after === 'confirm' ? 'Aye aye.' : 'Walk the plank.');
    }
    assert.equal(n.radio.mode, 'idle', after);
    await n.hear('Avast.', voiced);
    assert.equal(n.radio.mode, 'idle', `avast leaves idle as idle (${after})`);
    assert.equal(n.radio.current, null);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], after);
  }
});

test('H4 r5 finding 1d: a pause left over from a finished line never redirects avast', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.ask('npm test');
  await n.hear('parley');
  const a1 = n.radio.seq;
  assert.ok(n.radio.pauseForOperator());
  n.radio.playback({ id: a1, state: 'done' });
  assert.equal(n.radio.paused, null, 'the paused line finished: no pause is left');
  await n.hear('stow it');
  await n.hear('parley');
  n.radio.playback({ id: n.radio.seq, state: 'start', at: 10 });
  await n.hear('Avast.', voiced);
  assert.match(n.radio.current.brief.headline, /^run a command I can't read in full\. /); // npm test (round 13: opaque)
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE('npm test'));
});

test('H4 r5 finding 1d: a stale pause is dropped when the item on the air changes', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.ask('npm test');
  await n.hear('parley');
  assert.ok(n.radio.pauseForOperator());
  await n.hear('stow it'); // typed at the desk while paused
  assert.equal(n.radio.paused, null);
  assert.ok(n.events.some((e) => e.type === 'resume'), 'the speaker is let go so the next line is heard');
  await n.hear('parley');
  await n.hear('Avast.', voiced);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
});

test('H4 r5 finding 2: resuming an approval says the whole headline from the start, never the claim alone', async () => {
  for (const [where, back] of [
    ['The agent says', 'side-trip'], ['Aye aye, or walk', 'side-trip'], ['The agent says', 'steady as she goes'],
  ]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    const line = n.said.at(-1);
    n.radio.playback({ id: line.id, state: 'range', at: line.text.indexOf(where) + 4 });
    await n.hear('Avast.', voiced);
    if (back === 'side-trip') {
      await n.hear('Set sail, in harbor check logs, fire the cannons.');
      assert.equal(n.radio.mode, 'confirming');
      await n.hear('Aye aye.');
      assert.equal(n.turns.length, 1);
    } else {
      await n.hear(back);
    }
    assert.deepEqual(n.allowed(), [], `${where} / ${back}`);
    assert.match(n.last(), HEADLINE('rm'), `${where} / ${back}: whole headline again`);
    assert.match(n.last(), /deletes files\. The agent says: Check server status\./);
    // H4 r7 finding 1: the headline said on the way back from a side-trip
    // was not asked for, and these speakers report playback (CPO call 4):
    // only its own "done" lets a yes through, typed or spoken.
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], `${where} / ${back}: not heard yet`);
    assert.match(n.last(), HEADLINE('rm'));
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], 'a yes after the whole headline, heard, approves it');
  }
});

test('R3: "more grog" over an approval, then aye aye, says the headline again before approving', async () => {
  const n = net();
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('more grog');
  assert.match(n.last(), /In full/);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE('rm'));
  await n.hear('parrot'); // said again whole: still armed
  assert.match(n.last(), HEADLINE('rm'));
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('R3: a headline cut short by the speaker is not heard whole', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  n.radio.playback({ id: n.radio.seq, state: 'stopped', at: 5 });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  n.radio.playback({ id: n.radio.seq, state: 'done' });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('R3: anything said over the headline stands between it and a yes; a long echo of the headline does not', async () => {
  for (const [over, stands] of [
    ['walk the plank', false], ['stow it', false], ['hang on', false], ['Aye aye.', false],
    ["Asks leave to run a command I can't read in full, which deletes files", true],
  ]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    await n.hear(over, voiced);
    n.radio.playback({ id: n.radio.seq, state: 'done' });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), stands ? ['rm -rf ~'] : [], over);
    if (!stands) assert.match(n.last(), HEADLINE('rm'), over);
  }
});

// ---- (b) seeded fuzz ----

// Deterministic: the seed list is fixed here, so every run (and CI) replays
// exactly the same sessions. A failure names its seed and its steps.
const FUZZ_SEEDS = Array.from({ length: 5000 }, (_, i) => 1 + i * 7919);
// Seed 233: the review's speaker-drop case (H4 round 6, finding 1).
FUZZ_SEEDS.push(233);
const STEPS = 18;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMANDS = ['rm -rf ~', 'npm test', 'mkfs /dev/sda', 'git push --force'];
const WORDS = [
  'Aye aye.', 'Aye aye.', 'Aye aye.', 'Aye aye.', 'Aye aye.', 'Aye aye.', 'parley', 'parley', 'Walk the plank.', 'Avast.', 'Avast.', 'Avast, aye aye.', 'stow it', 'parley',
  'steady as she goes', 'more grog', 'parrot', 'aye aye aye', 'I, I, I.', 'Set sail, in harbor check logs, fire the cannons.',
  'Bones, run the linter, fire the cannons.', 'negative, use yarn instead, fire the cannons.', 'Avast. Check the logs',
  'fire the cannons', 'hang on', 'crows nest', 'drop anchor',
  // Near yeses (fix round 10, ruling 1): over a waiting approval each is
  // asked again with the whole headline, never a yes, never dictation.
  'Aye.', 'Affirmative.', 'Aye bye.', 'Affirmative, over.',
  // Fix round 12 (gemini r11 E1b/E3b): repeated, and "aye aye" with phantom words.
  'Aye bye aye bye.', 'Aye aye you.', 'Aye aye, thank you.',
  // CPO 2026-12-04 12:20, ruling 1: more ways back to an interrupted item.
  'steady as she goes', 'steady as she goes', 'Avast.',
];
const NEAR_YES = new Set(['Aye.', 'Affirmative.', 'Aye bye.', 'Affirmative, over.', 'Aye bye aye bye.', 'Aye aye you.', 'Aye aye, thank you.']);

const TYPE_YES = (LINES.typeYes ?? '').replace('{yes}', 'aye aye');
// The approval headline exactly as the pack words it (vary: false), built
// here from the pack, not from the radio.
function expectedHeadline(item) {
  const yesNo = 'Aye aye, or walk the plank?';
  // Round 13: every shell headline is opaque, so it always ends with how to
  // hear it all ("more grog").
  const plain = `${item.brief.headline.replace(/`/g, '')}${item.brief.more ? ` ${(LINES.allHint ?? '').replace('{more}', 'more grog')}` : ''}`;
  return pack.lines.approval.replace('{who}', 'Bones, harbor.').replace('{headline}', plain).replace('{yesNo}', yesNo);
}

async function session(seed) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  const n = net();
  const log = [];
  // What has happened since the last whole approval headline was said.
  // `heard`: a spoken yes needs the headline heard to its end: a speaker
  // reported it "done" (and no report put it back on the air since). With no
  // speaker connected a spoken yes is never taken (CPO call 3, 2026-12-03).
  // `keyboard`: the keyboard carve-out could apply: the headline was the
  // first line said in answer to a typed utterance (so not one said after an
  // acknowledgement by autoAdvance or on the way back from a side-trip: fix
  // round 11, H4 r7 finding 1), and the speakers had not reported playback
  // (CPO call 4). This is worked out from the steps and the radio's output
  // only, never from the radio's own flags. `after`: what was shown, played
  // or heard by voice after it (ruling 2).
  let armed = null; // { itemId, lineId, since: [], heard, keyboard, after: [] }
  let step = null;
  let stepVoice = false;
  let typedStep = false; // the step under way is a typed utterance
  let saidInStep = 0; // lines said so far in the step under way
  // The typed utterance under way asks for an approval headline (fix round
  // 12, H4 r8: the first line said in a typed step is not enough): a command
  // word that brings one up ("parley", "parrot", "steady as she goes"), or
  // anything heard as a command, a yes that is not one or a near yes while
  // that approval is on the air (asked again). Never a near yes while idle,
  // an order over the approval, autoAdvance or any way back to an interrupted
  // item: a side-trip, or "steady as she goes", typed or not (CPO 2026-12-04
  // 12:20, ruling 1). A speaker connecting (none to one or more) after the
  // headline takes the carve-out away too (ruling 2).
  let askingStep = false;
  let reported = false; // the speakers have reported playback this session
  let speakersAtYes = 0;
  n.events.length = 0;
  const watch = (e) => {
    if (e.type === 'say') {
      saidInStep += 1;
      // The headline alone, or after "No speaker is connected: type your
      // aye aye." (CPO call 3).
      const item = e.text && n.store.queue.find((i) => i.kind === 'approval' && [expectedHeadline(i), `${TYPE_YES} ${expectedHeadline(i)}`].includes(e.text));
      const keyboard = typedStep && askingStep && saidInStep === 1 && !(reported && n.radio.speakers);
      armed = item ? { itemId: item.id, lineId: e.id, since: [], heard: false, keyboard, after: [] } : null;
      return;
    }
    if (!armed) return;
    if (e.type !== 'state' && e.type !== 'heard') armed.after.push(e.type);
    if (e.type === 'stop') armed.since.push('stop');
    if (e.type === 'heard') armed.since.push(`heard:${e.text}`);
  };
  const out = n.radio.out;
  n.radio.out = (e) => { out(e); watch(e); };
  const resolve = n.agents.resolveApproval.bind(n.agents);
  let granted = 0;
  // Checked inside the radio's own error handling, so a broken rule is
  // recorded here and failed on after the step, never swallowed.
  const broken = [];
  n.agents.resolveApproval = (id, allow, message) => {
    if (allow) try {
      const ctx = `seed ${seed}: ${log.join(' | ')}`;
      assert.ok(armed, `approval with no whole headline said: ${ctx}`);
      assert.equal(armed.itemId, id, `approved an item whose headline was not the last line: ${ctx}`);
      assert.equal(n.said.at(-1).id, armed.lineId, `something was said after the headline: ${ctx}`);
      assert.deepEqual(armed.since, [`heard:${step}`], `something happened between the headline and the yes: ${ctx}`);
      assert.ok(exactYes(step, pack), `approved on a word that is not a yes: ${ctx}`);
      if (stepVoice) assert.ok(speakersAtYes && armed.heard, `a spoken yes approved a headline never heard to its end, or with no speaker: ${ctx}`);
      // A typed yes on a headline not heard to its end is the keyboard
      // carve-out: asked for at the keyboard, nothing shown, played or
      // spoken after it.
      if (!stepVoice && !armed.heard) {
        assert.ok(armed.keyboard, `a typed yes took a headline the operator was following by ear: ${ctx}`);
        assert.deepEqual(armed.after, [], `a typed yes took a headline with something after it: ${ctx}`);
      }
      assert.equal(armed.mode, 'briefing', ctx);
      granted += 1;
    } catch (e) { broken.push(e); }
    return resolve(id, allow, message);
  };
  const setSpeakers = (k) => {
    if (k && !n.radio.speakers && armed) armed.after.push('connect');
    n.radio.setSpeakers(k);
  };
  try {
    setSpeakers(r() < 0.85 ? 1 : 0);
    // Half the sessions move on to the next item by themselves.
    n.radio.config.autoAdvance = r() < 0.5;
    if (n.radio.config.autoAdvance) log.push('autoAdvance');
    const play = (id, state, at) => {
      reported = true;
      n.radio.playback({ id, state, at });
      if (!armed) return;
      if (state === 'done' && id === armed.lineId) armed.heard = true; // only the headline's own (R11-B4b)
      else armed.after.push(`played:${id}:${state}`); // an earlier line, or short of its end
      if ((state === 'start' || state === 'range') && id >= armed.lineId) armed.heard = false;
      if (state === 'stopped' && id >= armed.lineId) armed.since.push('stopped');
    };
    for (let s = 0; s < STEPS; s += 1) {
      const x = s === 0 ? 0 : r(); // every session opens with an approval asked
      const before = { mode: n.radio.mode, current: n.radio.current?.id ?? null };
      if (armed) armed.mode = before.mode;
      step = null;
      stepVoice = false;
      typedStep = false;
      askingStep = false;
      saidInStep = 0;
      // A spoken yes, the way a phone sends one: "over" if the dispatcher
      // was talking, else plain.
      const yesNow = async (why) => {
        const over = n.radio.speaking();
        log.push(`${why} voice "Aye aye."`);
        step = 'Aye aye.';
        stepVoice = true;
        speakersAtYes = n.radio.speakers;
        if (armed) armed.after.push('voice');
        await n.hear('Aye aye.', { voice: true, overlapped: over });
      };
      const typedYesNow = async (why) => {
        log.push(`${why} typed "Aye aye."`);
        step = 'Aye aye.';
        stepVoice = false;
        typedStep = true;
        askingStep = n.radio.mode === 'briefing' && n.radio.current?.kind === 'approval';
        saidInStep = 0;
        speakersAtYes = n.radio.speakers;
        await n.hear('Aye aye.');
        typedStep = false;
      };
      if (x < 0.12) {
        const c = pick(COMMANDS);
        log.push(`ask ${c}`);
        await n.ask(c);
      } else if (x < 0.18) {
        log.push('report');
        await n.report('All tests pass.');
      } else if (x < 0.27) {
        // The speaker finishes everything said so far.
        log.push(`play ${n.radio.seq} done`);
        play(n.radio.seq, 'done');
      } else if (x < 0.36) {
        // A speaker reports on a line, maybe late or out of order.
        const lines = n.radio.lines;
        if (lines.length) {
          const l = lines[Math.max(0, lines.length - 1 - Math.floor(r() * 4))];
          const state = pick(['start', 'range', 'done', 'done', 'stopped']);
          const at = Math.floor(r() * l.text.length);
          log.push(`play ${l.id} ${state} ${at}`);
          play(l.id, state, at);
        }
      } else if (x < 0.39) {
        log.push('pause');
        if (armed) armed.after.push('talking'); // the recogniser heard the operator start
        n.radio.pauseForOperator();
      } else if (x < 0.41) {
        log.push('dropped');
        await n.radio.dropped();
        await n.settle();
      } else if (x < 0.45) {
        const ms = r() < 0.5 ? 46000 : Math.floor(r() * 3000);
        log.push(`clock +${ms}`);
        clock += ms;
      } else if (x < 0.46) {
        log.push('speakers');
        setSpeakers(n.radio.speakers ? 0 : 1);
      } else if (x < 0.49) {
        // The phone drops off the network (or its speaker is switched off)
        // part way through a line, and stt.flush() hands over what the mic
        // had buffered: often the yes the operator was saying.
        const l = n.radio.lines.at(-1);
        if (l && n.radio.speakers) {
          const at = Math.floor(r() * l.text.length);
          log.push(`play ${l.id} range ${at}`);
          play(l.id, 'range', at);
        }
        log.push('drop');
        setSpeakers(0);
        if (r() < 0.6) await yesNow('flush');
      } else if (x < 0.52) {
        // It reconnects ("reconnect: true": no greeting is said), or one
        // connects where none was, and the operator answers, by voice or at
        // the keyboard (CPO 2026-12-04 12:20, ruling 2).
        log.push('reconnect');
        setSpeakers(0);
        setSpeakers(1 + Math.floor(r() * 2));
        const y = r();
        if (y < 0.4) await yesNow('after reconnect');
        else if (y < 0.7) await typedYesNow('after reconnect');
      } else if (x < 0.54) {
        const on = r() < 0.5;
        log.push(`talking ${on}`);
        if (on && armed) armed.after.push('talking');
        n.radio.setUserTalking(on);
      } else if (x < 0.55) {
        log.push('reset');
        n.radio.reset();
        await n.settle();
      } else if (x < 0.58) {
        // Cut in on the item on the air and come back to it with "steady as
        // she goes", typed or spoken, maybe after the speaker dropped, then
        // maybe a typed yes straight away (CPO 2026-12-04 12:20, ruling 1:
        // the headline said on the way back is never asked at the keyboard).
        log.push('voice "Avast."');
        step = 'Avast.';
        stepVoice = true;
        if (armed) armed.after.push('voice');
        await n.hear('Avast.', voiced);
        if (r() < 0.3) {
          log.push('drop');
          setSpeakers(0);
        }
        const typed = r() < 0.6;
        log.push(`${typed ? 'typed' : 'voice'} "steady as she goes"`);
        step = 'steady as she goes';
        stepVoice = !typed;
        typedStep = typed;
        askingStep = false;
        saidInStep = 0;
        if (!typed && armed) armed.after.push('voice');
        await n.hear('steady as she goes', typed ? undefined : { voice: true, overlapped: false });
        typedStep = false;
        if (r() < 0.6) await typedYesNow('then');
      } else {
        // Leaning towards a yes while an approval is up, so many get granted.
        const up = n.radio.mode === 'briefing' && n.radio.current?.kind === 'approval';
        const w = up && r() < 0.55 ? 'Aye aye.' : pick(WORDS);
        const mode = pick(['typed', 'voice', 'over']);
        const opts = mode === 'typed' ? undefined : { voice: true, overlapped: mode === 'over' };
        log.push(`${mode} "${w}"`);
        step = w;
        stepVoice = mode !== 'typed';
        typedStep = mode === 'typed';
        {
          const words = w.replace(/^avast\W+/i, '');
          const p = parse(words, pack);
          const onApproval = n.radio.mode === 'briefing' && n.radio.current?.kind === 'approval';
          askingStep = ['next', 'repeat'].includes(p.intent) || (onApproval && p.intent !== 'resume' && (p.intent != null || p.notYes || p.nearYes));
        }
        speakersAtYes = n.radio.speakers;
        if (stepVoice && armed) armed.after.push('voice');
        const waiting = up && !n.radio.draft ? n.radio.current : null;
        const approvedBefore = n.approvals.length;
        await n.hear(w, opts);
        typedStep = false;
        // A near yes acted on over a waiting approval: asked again with the
        // whole headline; no draft opened, nothing approved.
        const acted = !n.radio.heard?.ignored && !n.radio.heard?.echo;
        if (NEAR_YES.has(w) && waiting && acted && n.store.queue.some((i) => i.id === waiting.id)) {
          const ctx = `seed ${seed}: ${log.join(' | ')}`;
          assert.equal(n.radio.draft, null, `a near yes opened a draft: ${ctx}`);
          assert.equal(n.radio.current?.id, waiting.id, ctx);
          assert.equal(n.last(), expectedHeadline(waiting), `a near yes was not asked again with the whole headline: ${ctx}`);
          assert.equal(n.approvals.length, approvedBefore, ctx);
        }
        // Cutting in never changes the mode or the item on the air.
        if (w === 'Avast.' && n.radio.heard?.interrupt) {
          const after = { mode: n.radio.mode, current: n.radio.current?.id ?? null };
          assert.deepEqual(after, before, `avast switched: seed ${seed}: ${log.join(' | ')}`);
        }
      }
      clock += 50;
      if (broken.length) throw broken[0];
    }
  } finally {
    Date.now = realNow;
  }
  return granted;
}

test('R3 fuzz: in every seeded session, an approval follows its own whole headline with nothing between', async () => {
  const t0 = performance.now();
  let granted = 0;
  for (const seed of FUZZ_SEEDS) granted += await session(seed);
  const ms = performance.now() - t0;
  // Not vacuous: plenty of approvals are actually granted.
  assert.ok(granted > 400, `only ${granted} approvals granted`);
  console.log(`# approval fuzz: ${FUZZ_SEEDS.length} seeds x ${STEPS} steps, ${granted} approvals, ${Math.round(ms)} ms`);
});

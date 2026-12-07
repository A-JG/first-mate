// Fix round 10 (2026-12-03), CPO ruling 2 (Juniper, 21:27): the keyboard
// carve-out. With a speaker connected the screen counts as "the whole headline
// was the last thing shown" only for a typed yes, on a headline asked for at
// the keyboard, when nothing was printed, spoken or played after it. Any voice
// step, any playback reported on the headline short of its end, and any other
// output to the operator after it take that away: the yes is answered by the
// whole headline again. (SECURITY.md, the voice safety boundary, item 3.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const PROJECTS = [{ name: 'harbor', cwd: '/p/harbor', spoken: 'harbor' }];

function net() {
  const said = [];
  const approvals = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({ store, onItem: (item) => radio.notify(item), runTurn: () => new Promise(() => {}) });
  radio = new Radio({
    store, agents, pack, config: { vary: false, crosstalkMs: 1e9 },
    projects: () => PROJECTS,
    route: async ({ text }) => ({ project: PROJECTS[0], callsign: null, title: 'task', instruction: text, readback: 'Readback.' }),
    out: (e) => { if (e.type === 'say') said.push(e); },
  });
  const settle = async () => { await new Promise((r) => setImmediate(r)); await radio.chain; };
  const hear = async (text, opts) => { await radio.hear(text, opts); await settle(); };
  const thread = store.createThread({ project: 'harbor', cwd: '/p/harbor', title: 'work', role: 'fix' });
  const ask = (command) => {
    agents.requestApproval({ threadId: thread.id, toolName: 'Bash', input: { command, description: 'Check server status.' } })
      .then((a) => approvals.push({ command, allow: a.allow }));
    return settle();
  };
  const allowed = () => approvals.filter((a) => a.allow).map((a) => a.command);
  return { radio, said, hear, ask, allowed, settle, last: () => said.at(-1)?.text };
}

const SPOKEN = { voice: true, overlapped: false };
const HEADLINE = /^Bones, harbor\. Asks leave to run a command I can't read in full.*deletes files.* Aye aye, or walk the plank\?$/;

// ---- ruling 2: the keyboard carve-out ----

// A headline asked for at the keyboard, on a speaker that never reports.
async function keyboardHeadline() {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  assert.match(n.last(), HEADLINE);
  return n;
}

test('ruling 2 control: asked for at the keyboard, nothing after it: a typed yes stands, with or without a drop', async () => {
  for (const drop of [false, true]) {
    const n = await keyboardHeadline();
    if (drop) n.radio.setSpeakers(0);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], `drop=${drop}`);
  }
});

test('ruling 2: the operator starts talking and the recogniser drops it (pause, resume): a typed yes is asked again', async () => {
  for (const drop of [false, true]) {
    const n = await keyboardHeadline();
    assert.ok(n.radio.pauseForOperator(), 'the headline is paused for the operator');
    await n.radio.dropped(); // nothing worth acting on: playback resumes
    await n.settle();
    if (drop) n.radio.setSpeakers(0);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], `drop=${drop}`);
    assert.match(n.last(), HEADLINE);
  }
});

test('ruling 2: the recogniser hears the operator talking: a typed yes after it is asked again', async () => {
  const n = await keyboardHeadline();
  n.radio.setSpeakers(0); // quiet, so nothing is paused
  n.radio.setUserTalking(true);
  n.radio.setUserTalking(false);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE);
});

test('ruling 2: anything heard by voice after the headline, even its own echo, takes the carve-out away', async () => {
  const n = await keyboardHeadline();
  await n.hear("Asks leave to run a command I can't read in full, which deletes files", { voice: true, overlapped: true });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE);
});

test('ruling 2: a headline asked for by voice is not read on the screen: a typed yes waits for it to be heard', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  n.radio.playback({ id: n.radio.seq, state: 'done' }); // its notice
  await n.hear('parley', SPOKEN);
  assert.match(n.last(), HEADLINE);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE);
  // Said again in answer to the typed yes: asked for at the keyboard now, but
  // these speakers have reported playback, so it counts only after its own
  // "done" (CPO call 4).
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('ruling 2: a headline said unasked (auto-advance or a notice) to a speaker is not read on the screen', async () => {
  const n = net();
  n.radio.config.autoAdvance = true;
  n.radio.setSpeakers(1);
  const store = n.radio.store;
  const thread = store.open[0];
  store.enqueue({ kind: 'report', threadId: thread.id, brief: { headline: 'All tests pass.', details: [], ask: null } });
  await n.hear('parley');
  await n.ask('rm -rf ~'); // queued behind the report
  await n.hear('Aye aye.'); // notes the report; the approval is briefed unasked
  assert.match(n.last(), HEADLINE);
  // H4 r7 finding 1: no playback report masks it here; typed while the
  // approval came up, it was still not asked for.
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE);
});

test('ruling 2: playback reported on the headline short of its end takes the carve-out away', async () => {
  for (const state of ['start', 'range']) {
    const n = await keyboardHeadline();
    n.radio.playback({ id: n.said.at(-1).id, state, at: 3 });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], state);
    assert.match(n.last(), HEADLINE);
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], `${state}: heard through this time`);
  }
});

test('ruling 2: any later output to the operator (a tone) takes the carve-out away', async () => {
  const n = await keyboardHeadline();
  n.radio.tone('traffic');
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), HEADLINE);
});

test('ruling 2: a screen refresh is not output after the headline', async () => {
  const n = await keyboardHeadline();
  n.radio.emitState();
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

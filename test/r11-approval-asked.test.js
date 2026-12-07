// Fix round 11 (2026-12-03): H4 r7 finding 1 and the CPO's calls 3-5
// (Juniper, 22:28). A yes counts only if the operator could have taken in the
// whole headline on the channel they answer from; in doubt, the headline is
// asked again. A headline is "asked at the keyboard" only when the operator
// asked for it with what they typed: one brought up by autoAdvance, or on the
// way back from a side-trip, never is, whatever was typed when it was said.
// Each test here fails on e8cf78a.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse } from '../src/prowords.js';

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const PROJECTS = [{ name: 'harbor', cwd: '/p/harbor', spoken: 'harbor' }];

function net({ autoAdvance = false } = {}) {
  const said = [];
  const approvals = [];
  const turns = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({ store, onItem: (item) => radio.notify(item), runTurn: ({ prompt }) => new Promise(() => { turns.push(prompt); }) });
  radio = new Radio({
    store, agents, pack, config: { vary: false, crosstalkMs: 1e9, autoAdvance },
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
  const report = (headline) => store.enqueue({ kind: 'report', threadId: thread.id, brief: { headline, details: [], ask: null } });
  const allowed = () => approvals.filter((a) => a.allow).map((a) => a.command);
  return { radio, store, said, turns, hear, ask, report, allowed, settle, last: () => said.at(-1)?.text };
}

const SPOKEN = { voice: true, overlapped: false };
const RM = /^Bones, harbor\. Asks leave to run a command I can't read in full.*deletes files.* Aye aye, or walk the plank\?$/;
const NPM = /^Bones, harbor\. Asks leave to run a command I can't read in full\..* Aye aye, or walk the plank\?$/;

test('H4 r7 finding 1, case 1: autoAdvance after a typed yes on a report brings the approval up unasked', async () => {
  const n = net({ autoAdvance: true });
  n.radio.setSpeakers(1);
  n.report('All tests pass.');
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('Aye aye.'); // notes the report; autoAdvance says the approval
  assert.match(n.last(), RM);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), RM, 'asked again, whole');
});

test('H4 r7 finding 1, case 2: a double-tapped typed yes on reporting speakers never takes the next approval', async () => {
  const n = net({ autoAdvance: true });
  n.radio.setSpeakers(1);
  await n.ask('npm test');
  await n.ask('rm -rf ~');
  await n.hear('parley');
  assert.match(n.last(), NPM);
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['npm test']);
  assert.match(n.last(), RM);
  const ack = n.said.at(-2);
  n.radio.playback({ id: ack.id, state: 'start' }); // "Bones is cleared." still playing
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['npm test']);
  assert.match(n.last(), RM);
});

test('H4 r7 finding 1, case 3: autoAdvance after a typed denial, then a drop: a typed yes is asked again', async () => {
  const n = net({ autoAdvance: true });
  n.radio.setSpeakers(1);
  await n.ask('npm test');
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('Walk the plank.');
  assert.match(n.last(), RM);
  n.radio.setSpeakers(0);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), RM);
  // Now asked for at the keyboard, with no speaker: a typed yes stands.
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('H4 r7 finding 1, case 4: the approval said on the way back from a typed side-trip is not asked at the keyboard', async () => {
  for (const close of ['Aye aye.', 'Walk the plank.']) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' }); // the notice
    await n.hear('parley', SPOKEN);
    assert.match(n.last(), RM);
    n.radio.playback({ id: n.said.at(-1).id, state: 'range', at: 10 });
    await n.hear('Avast.', SPOKEN);
    await n.hear('Set sail, in harbor check logs, fire the cannons.');
    assert.equal(n.radio.mode, 'confirming');
    await n.hear(close); // confirms or scratches the side-trip; back to the approval
    assert.match(n.last(), RM, close);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], close);
    assert.match(n.last(), RM);
  }
});

test('CPO call 4: once the speakers have reported playback, a keyboard-asked headline counts only after its own done', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.hear('crows nest');
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  await n.ask('rm -rf ~');
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' }); // the notice
  await n.hear('parley');
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('CPO call 4: a stale done for an earlier line, arriving after the headline, takes the carve-out away', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.hear('crows nest');
  const earlier = n.said.at(-1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  n.radio.playback({ id: earlier.id, state: 'done' });
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), RM);
});

test('CPO call 4 control: speakers that never report keep the carve-out for a keyboard-asked headline', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('CPO call 5: a near yes with an approval queued and nothing on the air says that approval\'s whole headline, no draft', async () => {
  for (const [how, opts] of [['typed', undefined], ['voice', SPOKEN]]) {
    for (const word of ['Aye.', 'Affirmative, over.', 'Aye bye, captain.', 'Aye bye. Thank you.']) {
      const n = net();
      if (how === 'voice') n.radio.setSpeakers(1);
      await n.ask('rm -rf ~');
      if (how === 'voice') n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
      assert.equal(n.radio.mode, 'idle');
      await n.hear(word, opts);
      assert.equal(n.radio.draft, null, `${how} ${word}`);
      assert.equal(n.radio.mode, 'briefing');
      assert.match(n.last(), RM, `${how} ${word}`);
      assert.deepEqual(n.allowed(), []);
    }
  }
});

test('CPO call 5: a near yes with a report on the air and an approval queued asks the report again, no draft', async () => {
  const n = net();
  n.report('All tests pass.');
  await n.ask('rm -rf ~');
  await n.hear('parley');
  const report = n.radio.current;
  assert.equal(report.kind, 'report');
  await n.hear('Aye, captain.');
  assert.equal(n.radio.draft, null);
  assert.equal(n.radio.current, report);
  assert.equal(n.last(), 'Bones, harbor. All tests pass.', 'the report again, whole (ruling (c), fix round 12)');
  assert.deepEqual(n.allowed(), []);
});

test('near yes: trailing courtesy and phantom words, however many, and "aye aye aye" are near yeses, never a yes', () => {
  for (const word of ['Aye bye, thank you.', 'Aye bye, captain. Thank you.', 'Aye, matey, over.', 'Affirmative, captain, thank you very much.',
    'Aye aye aye.', 'Aye bye bye.', 'Aye, you.', 'aye bye matey thanks']) {
    const p = parse(word, pack);
    assert.equal(p.intent, null, word);
    assert.equal(p.nearYes, true, word);
  }
  for (const word of ['Aye aye.', 'Aye aye. Thank you.', 'Aye aye, captain.']) assert.equal(parse(word, pack).intent, 'yes', word);
  for (const word of ['Thank you.', 'Bye.', 'You.', 'Captain.', 'Aye, fix the login.']) assert.notEqual(parse(word, pack).nearYes, true, word);
});

test('near yes: "Aye bye" with courtesy or phantom words, and "Aye aye aye.", over a waiting approval ask again, no draft', async () => {
  for (const word of ['Aye bye, thank you.', 'Aye bye, captain. Thank you.', 'Aye aye aye.', 'Aye, matey, over.']) {
    const n = net();
    await n.ask('rm -rf ~');
    await n.hear('parley');
    await n.hear(word);
    assert.equal(n.radio.draft, null, word);
    assert.match(n.last(), RM, word);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], word);
  }
});

test('H4 r7 note: greeting a fresh client is a line after the headline: a yes after it waits for the headline again', async () => {
  const n = net();
  await n.ask('rm -rf ~');
  await n.hear('parley');
  n.radio.greet();
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), RM);
});

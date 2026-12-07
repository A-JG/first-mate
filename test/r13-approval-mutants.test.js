// Fix round 13: the two approval mutants H4 round 9 left alive (Note C).
// The production code is right; these tests pin it. Each fails with its
// mutant applied by hand (see the report for round 13).
//   M5  src/radio.js playback(): "id === this.armed.lineId" (the headline's
//       own "done" keeps the keyboard carve-out) mutated to ">=".
//   M20 src/radio.js setSpeakers(0): the unheard headline cut short
//       (#cutShort(this.armed.lineId)) removed.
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
const RM = /^Bones, harbor\. Asks leave to run a command I can't read in full, which deletes files\..* Aye aye, or walk the plank\?$/;

test('M5: with no progress reported yet, a future "done" (id + 1) over a headline asked for at the keyboard takes the carve-out away', async () => {
  for (const ahead of [1, 2, 50]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley'); // typed: the keyboard carve-out is armed
    assert.match(n.last(), RM);
    assert.equal(n.radio.reporting, false, 'no speaker has reported progress yet');
    assert.equal(n.radio.armed?.screen, true, 'the headline is taken as read on the screen');
    const id = n.said.at(-1).id;
    n.radio.playback({ id: id + ahead, state: 'done' }); // not the headline's own
    assert.equal(n.radio.armed?.screen, false, `done for id + ${ahead}`);
    await n.hear('Aye aye.'); // typed
    assert.deepEqual(n.allowed(), [], `a typed yes after a done for id + ${ahead} is asked again`);
    assert.match(n.last(), RM);
  }
});

test('M5 control: the headline\'s own "done" keeps the carve-out, so a typed yes stands', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  assert.equal(n.radio.armed?.screen, true);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('M20: a speaker drops before reporting on the headline, reconnects, then sends "done" for the pre-drop line: a spoken yes is asked again', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' }); // the notice played through
  await n.hear('parley', SPOKEN); // asked for by voice: followed by ear
  assert.match(n.last(), RM);
  const id = n.said.at(-1).id;
  assert.equal(n.radio.onAir, null, 'no start or range was reported');
  n.radio.setSpeakers(0); // drops: the headline was not heard whole
  assert.equal(n.radio.armed, null, 'the unheard headline is cut short');
  n.radio.setSpeakers(1); // reconnects
  n.radio.playback({ id, state: 'done' }); // a late "done" for the pre-drop line
  await n.hear('Aye aye.', SPOKEN);
  assert.deepEqual(n.allowed(), [], 'a late done never makes a cut headline heard');
  assert.match(n.last(), RM);
});

test('M20 control: without the drop, the headline\'s own "done" lets a spoken yes through', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' }); // the notice played through
  await n.hear('parley', SPOKEN);
  n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
  await n.hear('Aye aye.', SPOKEN);
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

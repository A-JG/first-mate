// CPO rulings, Juniper 2026-12-04 12:20. Each test here fails on 2debf54.
// 1. A resumed headline never counts for the keyboard carve-out, on any way
//    back (a typed "steady as she goes" included): a typed yes on it needs a
//    fresh "parley".
// 2. A headline given while no speaker was connected loses the carve-out when
//    a speaker then connects: a typed yes is answered by the headline again.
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
  return { radio, said, hear, ask, allowed, last: () => said.at(-1)?.text };
}

const RM = /^Bones, harbor\. Asks leave to run a command I can't read in full.*deletes files.* Aye aye, or walk the plank\?$/;

test('CPO 12:20 ruling 1: a typed "steady as she goes" back to an approval is never taken as read on the screen', async () => {
  // Speakers that never report, and the same with the speaker dropped after
  // the cut (the typed resume then has no speaker to play it on).
  for (const speakers of [1, 0]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    await n.hear('Avast.');
    n.radio.setSpeakers(speakers);
    await n.hear('steady as she goes');
    assert.match(n.last(), RM, `[${speakers}] the whole headline from the start`);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], `[${speakers}] a typed yes on a resumed headline approves nothing`);
    assert.match(n.last(), RM, `[${speakers}] asked again, whole`);
    // The yes asked for it again at the keyboard: that headline counts.
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], `[${speakers}]`);
  }
});

test('CPO 12:20 ruling 1, control: a fresh typed "parley" after a typed resume lets a typed yes through', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('Avast.');
  await n.hear('steady as she goes');
  await n.hear('parley');
  assert.match(n.last(), RM);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

test('CPO 12:20 ruling 2: a speaker connecting after a headline given with none takes the carve-out away', async () => {
  for (const connect of [1, 2]) {
    const n = net();
    n.radio.setSpeakers(0);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    assert.match(n.last(), RM);
    n.radio.setSpeakers(connect);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], `[0 -> ${connect}] a typed yes after a speaker connected approves nothing`);
    assert.match(n.last(), RM, `[0 -> ${connect}] asked again, whole`);
  }
});

test('CPO 12:20 ruling 2, control: with no speaker connecting, the typed yes on a keyboard headline still counts', async () => {
  const n = net();
  n.radio.setSpeakers(0);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  n.radio.setSpeakers(0); // still none: nothing connected
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), ['rm -rf ~']);
});

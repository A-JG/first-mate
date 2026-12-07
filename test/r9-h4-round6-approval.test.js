// H4 round 6 (2026-12-03), fix round 9, finding 1: a speaker that drops, is
// switched off or reconnects part way through an approval headline leaves it
// unheard. A spoken "Aye aye." after that is answered by the whole headline
// again; it never approves. (The seeded fuzz in r8-approval-invariant.test.js
// drives the same events at random: drop, reconnect, stt.flush().)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const PROJECTS = [{ name: 'harbor', cwd: '/p/harbor', spoken: 'harbor' }];

function net(config = {}) {
  const said = [];
  const approvals = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({ store, onItem: (item) => radio.notify(item), runTurn: () => new Promise(() => {}) });
  radio = new Radio({
    store, agents, pack, config: { vary: false, crosstalkMs: 1e9, ...config },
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
const HEADLINE = /^Bones, harbor\. Asks leave to run a command I can't read in full.* Aye aye, or walk the plank\?$/;
const TYPE_YES = /^No speaker is connected: type your aye aye\. Bones, harbor\. Asks leave to run a command I can't read in full.* Aye aye, or walk the plank\?$/;

test('H4 r6 finding 1: speaker drops 5 characters into the headline, reconnects, spoken yes: headline again, no approval', async () => {
  for (const reconnect of [true, false]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    const line = n.said.at(-1);
    n.radio.playback({ id: line.id, state: 'range', at: 5 }); // the operator heard "Bones"
    n.radio.setSpeakers(0); // the phone drops off mobile data
    if (reconnect) n.radio.setSpeakers(1); // and comes back, saying nothing
    assert.equal(n.radio.speaking(), false);
    await n.hear('Aye aye.', SPOKEN); // or stt.flush() hands over the buffered yes
    assert.deepEqual(n.allowed(), [], `reconnect=${reconnect}`);
    assert.match(n.last(), reconnect ? HEADLINE : TYPE_YES, 'the whole headline is said again');
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    await n.hear('Aye aye.', reconnect ? SPOKEN : undefined);
    assert.deepEqual(n.allowed(), ['rm -rf ~'], 'heard whole this time: the yes stands');
  }
});

test('H4 r6 finding 1: a pause or a held barge-in does not outlive the speaker', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  assert.ok(n.radio.pauseForOperator());
  await n.hear('hang on', { voice: true, overlapped: true });
  assert.ok(n.radio.paused && n.radio.crosstalk);
  n.radio.setSpeakers(0);
  assert.equal(n.radio.paused, null);
  assert.equal(n.radio.crosstalk, null);
  await n.hear('Aye aye.', SPOKEN);
  assert.deepEqual(n.allowed(), []);
});

test('H4 r6 finding 1: a speaker that never reports the headline done never lets a spoken yes through', async () => {
  const n = net();
  n.radio.setSpeakers(1);
  await n.ask('rm -rf ~');
  await n.hear('parley');
  const realNow = Date.now;
  const t = realNow() + 120_000; // long past the stale-line window
  Date.now = () => t;
  try {
    assert.equal(n.radio.speaking(), false);
    await n.hear('Aye aye.', SPOKEN);
  } finally { Date.now = realNow; }
  assert.deepEqual(n.allowed(), []);
});

test('H4 r6 finding 1 / CPO call 3: a headline played to its end, then a drop: a typed yes stands, a spoken one is asked to be typed', async () => {
  for (const opts of [undefined, SPOKEN]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    n.radio.setSpeakers(0);
    await n.hear('Aye aye.', opts);
    if (opts) {
      assert.deepEqual(n.allowed(), []);
      assert.match(n.last(), TYPE_YES);
    } else assert.deepEqual(n.allowed(), ['rm -rf ~']);
  }
});

test('CPO call 3 (2026-12-03, 22:28): with no speaker only a typed yes approves; a spoken one is asked again, with why', async () => {
  for (const opts of [SPOKEN, undefined]) {
    const n = net();
    await n.ask('rm -rf ~');
    await n.hear('parley');
    await n.hear('Aye aye.', opts);
    if (opts) {
      assert.deepEqual(n.allowed(), []);
      assert.match(n.last(), TYPE_YES);
    } else assert.deepEqual(n.allowed(), ['rm -rf ~']);
  }
});

// ---- the report's notes ----

test('H4 r6 note: an approval whose claim cannot be said keeps its whole command, even with " The agent says: " in a path', async () => {
  const deep = `aye ${'a '.repeat(31)}belay ${'vast '.repeat(31)}aye`;
  const n = net();
  const store = n.radio.store;
  const thread = store.open[0];
  store.enqueue({ kind: 'approval', threadId: thread.id, brief: { headline: `run \`cat '/tmp/x The agent says: y/z'\`, which reads it. The agent says: ${deep}.`, details: [], ask: null } });
  await n.hear('parley');
  assert.match(n.last(), /Asks leave to run cat '\/tmp\/x The agent says: y\/z', which reads it\. Aye aye, or walk the plank\?$/);
});

test('H4 r6 note: only whole words of the headline coming back count as its echo', async () => {
  for (const [over, stands] of [["eave to run a command I can't read in fu", false], ["Asks leave to run a command I can't read in full, which deletes files", true]]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    await n.hear(over, { voice: true, overlapped: true });
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    await n.hear('Aye aye.', SPOKEN);
    assert.deepEqual(n.allowed(), stands ? ['rm -rf ~'] : [], over);
  }
});

test('H4 r6 finding 1: a drop cuts a headline the operator was following by ear, even for a typed yes after it', async () => {
  // Asked for by voice: the operator was listening, so a drop cuts it.
  {
    const n = net();
    await n.ask('rm -rf ~'); // its notice goes by on the screen
    n.radio.setSpeakers(1);
    await n.hear('parley', SPOKEN);
    assert.match(n.last(), HEADLINE);
    n.radio.setSpeakers(0);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), []);
    assert.match(n.last(), HEADLINE);
  }
  // On speakers that report their progress, a line not reported done is
  // still playing, however it was asked for.
  {
    const n = net();
    n.radio.setSpeakers(1);
    n.radio.playback({ id: n.radio.seq, state: 'done' });
    await n.ask('rm -rf ~');
    await n.hear('parley');
    n.radio.setSpeakers(0);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), []);
  }
  // A late progress report from the dropped speaker: cut where it says.
  {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    n.radio.setSpeakers(0);
    n.radio.playback({ id: n.said.at(-1).id, state: 'range', at: 5 });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), []);
  }
  // Asked for at the keyboard, on speakers that never report: read on the
  // screen, so a typed yes stands (R18).
  {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    await n.hear('parley');
    n.radio.setSpeakers(0);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~']);
  }
});

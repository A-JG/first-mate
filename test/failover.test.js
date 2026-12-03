// Multi-dispatcher failover: a linked computer that drops off mid-turn and
// comes back inside the 15-minute window, one that goes stale, a peer that
// restarts, an order for a session someone already has open, and crew jobs
// that finish at the same moment. Deterministic: the link is scripted and a
// stand-in clock lets a quarter of an hour pass instantly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Peers } from '../src/peers.js';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const MIN = 60_000;
const text = (t) => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });

// Runs `fn` with Date.now replaced by a clock the scripted link moves forward.
async function withClock(fn) {
  const real = Date.now;
  const clock = { now: real() };
  Date.now = () => clock.now;
  try { return await fn(clock); } finally { Date.now = real; }
}

// A scripted link to a peer. Each request runs the next step: move the clock,
// deliver stream lines (as the peer's NDJSON stream would), then end or fail.
function scriptedLink(clock, steps) {
  const calls = [];
  const request = async (peer, method, path, { onLine } = {}) => {
    calls.push(`${method} ${path}`);
    const step = steps.shift();
    if (!step) throw new Error('the test script ran out of steps');
    clock.now += step.advance ?? 0;
    for (const line of step.lines ?? []) onLine?.(line);
    if (step.fail) throw Object.assign(new Error(step.fail), { status: step.status });
    return step.body ?? {};
  };
  return { request, calls };
}

const peersWith = (request, logged = []) => new Peers({
  peers: [{ name: 'laptop', url: 'http://laptop.example:7777', token: 't'.repeat(32) }],
  request, log: (l) => logged.push(l), retry: { firstMs: 1, maxMs: 2, giveUpMs: 15 * MIN },
});

test('failover: a dispatcher that drops mid-turn and returns inside 15 minutes is reattached, without repeats', async () => {
  await withClock(async (clock) => {
    const { request, calls } = scriptedLink(clock, [
      { lines: [{ type: 'turn', id: 't-1' }, { seq: 1, type: 'event', msg: text('one') }], fail: 'socket hang up' },
      { advance: 5 * MIN, fail: 'connect ECONNREFUSED' },
      { advance: 5 * MIN, fail: 'connect ECONNREFUSED' },
      { advance: 4 * MIN, fail: 'connect ETIMEDOUT' },
      // 14.5 minutes without contact: back. It replays from where the hub asked, plus a duplicate.
      { advance: 0.5 * MIN, lines: [{ seq: 1, type: 'event', msg: text('one') }, { seq: 2, type: 'event', msg: text('two') }, { seq: 3, type: 'result', result: { ok: true, text: 'Report.', sessionId: 's-1' } }] },
    ]);
    const logged = [];
    const events = [];
    const res = await peersWith(request, logged).runTurn('Laptop', { project: 'galley-api', prompt: 'go', onEvent: (m) => events.push(m.message.content[0].text) });
    assert.deepEqual(res, { ok: true, text: 'Report.', sessionId: 's-1' });
    assert.deepEqual(events, ['one', 'two'], 'the replayed event is not delivered twice');
    assert.equal(calls[0], 'POST /peer/turn');
    assert.deepEqual(calls.slice(1), Array(4).fill('GET /peer/turn?id=t-1&after=1'), 'every reattach asks from the last event seen');
    assert.equal(logged.filter((l) => /reattaching/.test(l)).length, 4);
  });
});

test('failover: the 15 minutes count from the last contact, not from the start of the turn', async () => {
  await withClock(async (clock) => {
    const { request, calls } = scriptedLink(clock, [
      { lines: [{ type: 'turn', id: 't-2' }], fail: 'socket hang up' },
      { advance: 10 * MIN, lines: [{ seq: 1, type: 'event', msg: text('still here') }], fail: 'socket hang up' },
      { advance: 10 * MIN, fail: 'connect ECONNREFUSED' },
      { advance: 4 * MIN, lines: [{ seq: 2, type: 'result', result: { ok: true, text: 'Done.' } }] },
    ]);
    const res = await peersWith(request).runTurn('laptop', { project: 'galley-api', prompt: 'go' });
    assert.equal(res.text, 'Done.', '24 minutes in all, but never 15 without a word');
    assert.equal(calls.at(-1), 'GET /peer/turn?id=t-2&after=1');
  });
});

test('failover: a dispatcher silent for more than 15 minutes is given up with a spoken-friendly error', async () => {
  await withClock(async (clock) => {
    const { request, calls } = scriptedLink(clock, [
      { lines: [{ type: 'turn', id: 't-3' }, { seq: 1, type: 'event', msg: text('one') }], fail: 'socket hang up' },
      { advance: 10 * MIN, fail: 'connect ECONNREFUSED' },
      { advance: 6 * MIN, fail: 'connect ECONNREFUSED' },
      { advance: 1 * MIN, lines: [{ seq: 2, type: 'result', result: { ok: true, text: 'too late' } }] },
    ]);
    const res = await peersWith(request).runTurn('laptop', { project: 'galley-api', prompt: 'go' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Lost contact with laptop in the middle of the turn (connect ECONNREFUSED).');
    assert.equal(calls.length, 3, 'no reattach after giving up');
  });
});

test('failover: a dispatcher that restarted and lost the turn, or no longer takes the key, ends the turn at once', async () => {
  await withClock(async (clock) => {
    const restarted = scriptedLink(clock, [
      { lines: [{ type: 'turn', id: 't-4' }], fail: 'socket hang up' },
      { advance: 2 * MIN, fail: 'No such turn.', status: 404 },
    ]);
    const res = await peersWith(restarted.request).runTurn('laptop', { project: 'galley-api', prompt: 'go' });
    assert.equal(res.error, 'laptop lost track of this turn; it may have restarted.');
    const unpaired = scriptedLink(clock, [
      { lines: [{ type: 'turn', id: 't-5' }], fail: 'socket hang up' },
      { advance: 1 * MIN, fail: 'refused the key', status: 401 },
    ]);
    assert.match((await peersWith(unpaired.request).runTurn('laptop', { project: 'galley-api', prompt: 'go' })).error, /refused the key\. Pair it again\./);
  });
});

test('failover: a stale dispatcher keeps its projects, marked asleep, until it answers again', async () => {
  await withClock(async (clock) => {
    const info = { name: 'laptop', projects: [{ name: 'galley-api', cwd: '/srv/fleet/galley-api', spoken: 'galley api' }], sessions: [] };
    const { request } = scriptedLink(clock, [
      { body: info },
      { advance: 16 * MIN, fail: 'connect ETIMEDOUT' },
      { advance: 1 * MIN, body: info },
    ]);
    const logged = [];
    const peers = peersWith(request, logged);
    assert.equal(await peers.refresh(), true);
    assert.equal(peers.projects()[0].name, 'galley-api@laptop');
    assert.equal(peers.projects()[0].online, true);
    assert.equal(await peers.refresh(), true, 'going quiet is a change');
    assert.deepEqual(peers.projects().map((p) => [p.name, p.online]), [['galley-api@laptop', false]]);
    assert.equal(await peers.refresh(), true, 'coming back is a change');
    assert.equal(peers.projects()[0].online, true);
    assert.deepEqual(logged, ['Peer laptop is up (1 projects).', 'Peer laptop is not answering (connect ETIMEDOUT).', 'Peer laptop is up (1 projects).']);
  });
});

// A radio net with the pirate pack, a router that returns `routeTo`, and
// agent turns that finish when the test says so.
function net(routeTo) {
  const said = [];
  const tones = [];
  const turns = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({
    store,
    onItem: (item) => radio.notify(item),
    runTurn: ({ thread, prompt }) => new Promise((resolve) => {
      turns.push({ thread, prompt, finish: (t) => resolve({ ok: true, text: t, sessionId: thread.sessionId }) });
    }),
  });
  radio = new Radio({
    store, agents, pack, config: { vary: false },
    projects: () => [],
    route: async () => routeTo(),
    out: (e) => { if (e.type === 'say') said.push(e.text); if (e.type === 'tone') tones.push(e.name); },
  });
  const settle = async () => { for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); await radio.chain; } };
  const hear = async (...lines) => { for (const l of lines) { await radio.hear(l, { voice: true }); await settle(); } };
  return { radio, store, said, tones, turns, hear, settle, last: () => said.at(-1) };
}

const compass = { name: 'compass-ui', cwd: '/srv/fleet/compass-ui', spoken: 'compass ui' };
const darkMode = { id: '00000000-0000-4000-8000-000000000002', title: 'Dark mode toggle', cwd: '/srv/fleet/compass-ui', live: true, host: null };
const order = (extra = {}) => ({ project: compass, callsign: null, title: 'Keyboard shortcut', instruction: 'Add a keyboard shortcut.', readback: 'Add a keyboard shortcut.', role: 'build', session: darkMode, ...extra });

test('failover: an order for a session that is already open is read back with a spoken copy warning, then forks it', async () => {
  const n = net(() => order());
  await n.hear('Pick up the dark mode toggle session and add a keyboard shortcut, fire the cannons.');
  // The pirate pack's wording of whereSession and sessionOpen (src/lines.js has the plain ones).
  assert.match(n.last(), /compass ui, Chips takes up the "Dark mode toggle" voyage/);
  assert.match(n.last(), /That one be open on this computer this very moment, so Chips sails a copy of it\./);
  assert.equal(n.turns.length, 0, 'nothing runs before the yes');
  await n.hear('Aye aye.');
  assert.equal(n.turns.length, 1);
  const { thread } = n.turns[0];
  assert.equal(thread.sessionId, darkMode.id);
  assert.equal(thread.fork, true, 'a copy, so the two transcripts never tangle');
  assert.equal(thread.started, true, 'resumed, not started fresh');
  assert.equal(thread.cwd, darkMode.cwd);
  // The copy gets its own id after its first turn; later turns resume that.
  n.turns[0].finish('<radio>\nDone, captain.\n</radio>');
  await n.settle();
  assert.equal(n.store.open[0].fork, true, 'still the same id until the branch reports its own');
});

test('failover: a session nobody has open is resumed directly; an open one on a sleeping computer gets both warnings', async () => {
  const closed = net(() => order({ session: { ...darkMode, live: false } }));
  await closed.hear('Pick up the dark mode toggle session and add a keyboard shortcut, fire the cannons.');
  assert.doesNotMatch(closed.last(), /copy of it|be open/);
  await closed.hear('Aye aye.');
  assert.equal(closed.turns[0].thread.fork, false);

  const laptop = { ...compass, name: 'compass-ui@laptop', spoken: 'compass ui on Laptop', host: 'Laptop', remote: 'compass-ui', online: false };
  const asleep = net(() => order({ project: laptop, session: { ...darkMode, host: 'Laptop' } }));
  await asleep.hear('Pick up the dark mode toggle session on the laptop, fire the cannons.');
  const line = asleep.last();
  assert.match(line, /compass ui on Laptop/);
  assert.match(line, /That one be open on Laptop this very moment, so Chips sails a copy of it\./);
  assert.match(line, /Laptop answers no hail right now, so this may founder\./);
  await asleep.hear('Belay that.');
  assert.equal(asleep.turns.length, 0, 'scrapped: nothing sent to the sleeping computer');
});

test('failover: crew jobs that finish at the same moment wait in the order they finished, announced once', async () => {
  const n = net(() => ({ project: compass, callsign: null, title: 't', instruction: 'x', readback: 'Readback.', role: 'build' }));
  const make = (callsign, role, host = null) => n.store.createThread({ project: 'compass-ui', cwd: compass.cwd, title: callsign, role, callsign, host });
  const bones = make('Bones', 'fix');
  const flint = make('Flint', 'test', 'Laptop'); // a job on the other computer
  const quill = make('Quill', 'write');
  for (const t of [bones, flint, quill]) n.radio.agents.send(t, 'go');
  assert.equal(n.turns.length, 3);
  const before = n.said.length;
  // All three finish in the same tick: Flint first, then Quill, then Bones.
  n.turns[1].finish('<radio>\nFlint here. Tests pass.\n</radio>');
  n.turns[2].finish('<radio>\nQuill here. Docs written.\n</radio>');
  n.turns[0].finish('<radio>\nBones here. Bug fixed.\n</radio>');
  await n.settle();
  const names = (q) => q.map((i) => n.store.thread(i.threadId).callsign);
  assert.deepEqual(names(n.store.queue), ['Flint', 'Quill', 'Bones'], 'first finished, first heard');
  const announced = n.said.slice(before);
  assert.equal(announced.length, 1, `one announcement, not three: ${JSON.stringify(announced)}`);
  assert.match(announced[0], /Flint/);
  assert.equal(n.tones.filter((t) => t === 'traffic').length, 3, 'a traffic tone for each');
  // Parley reads them in that order; each report leaves the backlog as it is acknowledged.
  await n.hear('Parley.');
  assert.match(n.last(), /^Flint/);
  await n.hear('Parley.');
  assert.match(n.last(), /^Quill/);
  await n.hear('Parley.');
  assert.match(n.last(), /^Bones/);
  await n.hear('Parley.');
  assert.equal(n.store.queue.length, 0);
});

test('failover: a report that lands while the operator is talking is held, never spoken over them', async () => {
  const n = net(() => ({ project: compass, callsign: null, title: 't', instruction: 'x', readback: 'Readback.', role: 'build' }));
  const t = n.store.createThread({ project: 'compass-ui', cwd: compass.cwd, title: 'x', role: 'fix', callsign: 'Bones' });
  n.radio.agents.send(t, 'go');
  n.radio.setUserTalking(true);
  await n.hear('In compass ui add a footer');
  const before = n.said.length;
  n.turns[0].finish('<radio>\nBones here. Bug fixed.\n</radio>');
  await n.settle();
  assert.equal(n.said.length, before, 'held while the operator is mid-order');
  n.radio.setUserTalking(false);
  await n.hear('Fire the cannons.');
  assert.match(n.last(), /Readback\./, 'the order is read back first; the report waits in the backlog');
  assert.equal(n.store.queue.length, 1);
});

// Fix round 12: see the first test's comment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse, normalize, isNearYes, exactYes } from '../src/prowords.js';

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


// Fix round 12 (2026-12-04): gemini's r11 spec bugs and the approval mutants
// H4 r8 left alive. Each test fails on 7d6c814.

test('R11-B4b: a "done" for a later or future line is not the headline\'s own', async () => {
  for (const ahead of [1, 50]) {
    const n = net();
    n.radio.setSpeakers(1);
    await n.ask('rm -rf ~');
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' }); // the notice
    await n.hear('parley');
    assert.match(n.last(), RM);
    n.radio.playback({ id: n.said.at(-1).id + ahead, state: 'done' });
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], `done for id + ${ahead}`);
    assert.match(n.last(), RM);
    // Its own "done" counts.
    n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
    await n.hear('Aye aye.', SPOKEN);
    assert.deepEqual(n.allowed(), ['rm -rf ~']);
  }
});

test('H4 r8 A13: a typed near yes while idle brings the queued headline up unasked: a typed yes after it is asked again', async () => {
  for (const near of ['Aye.', 'Aye bye aye bye.', 'Aye aye you.', 'Aye aye, thank you.']) {
    const n = net();
    n.radio.setSpeakers(1); // a speaker that never reports
    await n.ask('rm -rf ~');
    assert.equal(n.radio.mode, 'idle');
    await n.hear(near);
    assert.match(n.last(), RM, near);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], near);
    assert.match(n.last(), RM, near);
    // That re-ask was asked for at the keyboard: a typed yes now stands.
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), ['rm -rf ~'], near);
  }
});

test('H4 r8 A14: an order typed over a waiting approval is answered with the headline, not asked for it', async () => {
  const n = net();
  n.radio.setSpeakers(1); // never reports playback: the carve-out could apply
  await n.ask('rm -rf ~');
  await n.hear('parley'); // typed: asked for at the keyboard
  assert.match(n.last(), RM);
  await n.hear('Check the logs first, fire the cannons.');
  assert.match(n.last(), RM);
  await n.hear('Aye aye.');
  assert.deepEqual(n.allowed(), []);
  assert.match(n.last(), RM);
});

test('H4 r8 A8: going back to an interrupted approval after a typed side-trip is not asked, with no playback report to mask it', async () => {
  for (const close of ['Aye aye.', 'Walk the plank.']) {
    const n = net();
    n.radio.setSpeakers(1); // never reports playback: the carve-out could apply
    await n.ask('rm -rf ~');
    await n.hear('parley');
    assert.equal(n.radio.speaking(), true);
    await n.hear('Avast.', SPOKEN);
    await n.hear('Set sail, in harbor check logs, fire the cannons.');
    await n.hear(close);
    assert.match(n.last(), RM, close);
    await n.hear('Aye aye.');
    assert.deepEqual(n.allowed(), [], close);
    assert.match(n.last(), RM, close);
  }
});

test('R11-C1: a near yes over a report on the air, with an approval queued, asks the report again whole', async () => {
  for (const near of ['Aye.', 'Aye bye aye bye.', 'Aye aye you.', 'Affirmative, over.']) {
    const n = net();
    n.radio.setSpeakers(0);
    n.store.enqueue({ kind: 'report', threadId: n.store.open[0].id, brief: { headline: 'All tests pass.', details: [], ask: 'Shall I push?' } });
    await n.ask('rm -rf ~');
    await n.hear('parley');
    const report = n.radio.current;
    assert.equal(report.kind, 'report');
    await n.hear(near);
    assert.equal(n.radio.current?.id, report.id, near);
    assert.equal(n.radio.draft, null, near);
    assert.match(n.last(), /^Bones, harbor\. All tests pass\. Shall I push\?/, near);
    assert.deepEqual(n.allowed(), []);
  }
});

// SECURITY.md's own list, read from SECURITY.md: every example it gives of a
// near yes is one, and every example of a yes is one.
test('near yes: SECURITY.md\'s examples and the code are one table', async () => {
  const doc = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  const line = doc.split('\n').find((l) => l.startsWith('1. **No order runs without a spoken yes.**'));
  const near = /\(a near yes: ([^)]*)\)/.exec(line)?.[1];
  assert.ok(near, 'SECURITY.md states the near yes');
  // The pack's nearYes phrases are the ones the doc names.
  for (const x of pack.nearYes) assert.ok(near.includes(`"${x}"`), `SECURITY.md names "${x}"`);
  const examples = [...near.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((x) => /[A-Z]/.test(x[0]));
  assert.ok(examples.length >= 2);
  for (const x of examples) assert.ok(isNearYes(normalize(x, pack), pack) && !exactYes(x, pack), x);
  // Named as near yeses alongside "aye" and "aye bye": "aye aye you" too.
  const listed = /not "aye", "affirmative", "aye bye" or "aye aye you"/.test(line);
  assert.ok(listed, 'SECURITY.md lists "aye aye you" as a near yes');
  for (const x of ['Aye aye you.', 'Aye aye, thank you.', 'Aye aye! Bye bye.', 'Aye aye. Thanks.', 'Aye bye aye bye.', 'Aye bye Aye. Thanks. Thanks.', "Affirmative, cap'n, cap'n."]) {
    const p = parse(x, pack);
    assert.equal(p.intent, null, x);
    assert.equal(p.nearYes, true, x);
  }
  for (const x of ['Aye aye.', 'Aye aye, captain.', 'Aye aye. Thank you.', 'Eye eye.']) assert.equal(parse(x, pack).intent, 'yes', x);
  for (const x of ['I, I, I.', 'Bye bye.', 'Thank you.', 'Aye, run the tests.']) assert.notEqual(parse(x, pack).nearYes, true, x);
});

test('a mishearing said twice in a row is heard both times', () => {
  assert.equal(normalize("Affirmative, cap'n, cap'n.", pack), 'affirmative captain captain');
  assert.equal(normalize('eye eye eye eye', pack), 'aye aye aye aye');
});

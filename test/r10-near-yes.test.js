// Fix round 10 (2026-12-03), CPO ruling 1 (Juniper, 21:27): a near yes
// ("Aye.", "Affirmative.", "Aye bye.", with courtesy words) over a waiting
// approval is asked again with the whole headline. It never approves and
// never opens a transmission (dictation). Each word by voice and typed. (The
// seeded fuzz in r8-approval-invariant.test.js drives the same words at
// random.) Eval item fm-158 ("Affirmative, over." over an approval) now
// expects "reask" instead of "draft".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse } from '../src/prowords.js';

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
const NEAR_YES = ['Aye.', 'Affirmative.', 'Aye bye.', 'Affirmative, over.', 'Aye, captain.', 'aye matey over'];

// ---- ruling 1: near yes over a waiting approval ----

for (const word of NEAR_YES) {
  for (const how of ['typed', 'voice, no speaker', 'voice, headline played through']) {
    test(`ruling 1: "${word}" (${how}) over a waiting approval is asked again with the whole headline`, async () => {
      const n = net();
      if (how === 'voice, headline played through') n.radio.setSpeakers(1);
      await n.ask('rm -rf ~');
      if (how === 'voice, headline played through') n.radio.playback({ id: n.radio.seq, state: 'done' }); // its notice
      await n.hear('parley', how === 'typed' ? undefined : SPOKEN);
      assert.match(n.last(), HEADLINE);
      if (how === 'voice, headline played through') n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
      const before = n.said.length;
      await n.hear(word, how === 'typed' ? undefined : SPOKEN);
      assert.deepEqual(n.allowed(), [], 'never approves');
      assert.equal(n.radio.draft, null, 'never opens a transmission');
      assert.equal(n.radio.snapshot().composing, null);
      assert.equal(n.radio.mode, 'briefing');
      assert.equal(n.said.length, before + 1, 'answered with one line');
      assert.match(n.last(), HEADLINE, 'the whole headline again');
      // The headline said again is armed like any other: a real yes after it
      // approves, and nothing the near yes said is sent anywhere.
      if (how === 'voice, headline played through') n.radio.playback({ id: n.said.at(-1).id, state: 'done' });
      await n.hear('Aye aye.', how === 'typed' ? undefined : SPOKEN);
      if (how === 'voice, no speaker') {
        // CPO call 3 (2026-12-03, 22:28): with no speaker a spoken yes is
        // never taken; the headline is asked again with why. That headline
        // was asked for by voice, so it is not read on the screen either: a
        // typed yes gets it once more, asked at the keyboard, and the typed
        // yes after that approves.
        assert.deepEqual(n.allowed(), []);
        assert.match(n.last(), /^No speaker is connected: type your aye aye\. Bones, harbor\. Asks leave to run a command I can't read in full.*Aye aye, or walk the plank\?$/);
        await n.hear('Aye aye.');
        assert.deepEqual(n.allowed(), []);
        assert.match(n.last(), HEADLINE);
        await n.hear('Aye aye.');
      }
      assert.deepEqual(n.allowed(), ['rm -rf ~']);
    });
  }
}

test('ruling 1: a near yes is no yes and no command; flagged nearYes', () => {
  for (const word of NEAR_YES) {
    const p = parse(word, pack);
    assert.equal(p.intent, null, word);
    assert.equal(p.nearYes, true, word);
  }
  for (const word of ['Aye aye.', 'yes', 'Aye, fix the login.', 'I.', 'Bye.']) assert.notEqual(parse(word, pack).nearYes, true, word);
});

test('ruling 1: a near yes said in the middle of a transmission stays part of it', async () => {
  const n = net();
  await n.ask('rm -rf ~');
  await n.hear('parley');
  await n.hear('negative, use yarn instead');
  assert.deepEqual(n.radio.draft, ['use yarn instead']);
  await n.hear('Aye.');
  assert.deepEqual(n.radio.draft, ['use yarn instead', 'Aye.']);
  assert.deepEqual(n.allowed(), []);
});

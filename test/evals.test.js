// Noise handling found by the eval suite (evals/), the tracing it relies on,
// and the calibration arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse } from '../src/prowords.js';
import { makeRouter } from '../src/router.js';
import { setExporter, memoryExporter, attr } from '../src/trace.js';
import { metrics } from '../evals/calibrate.js';

const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));
const PROJECTS = [{ name: 'galley-api', cwd: '/p/galley-api', spoken: 'galley api' }];

function net({ route } = {}) {
  const said = [];
  const tones = [];
  const routed = [];
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  let radio;
  const agents = new Agents({ store, onItem: (i) => radio.notify(i), runTurn: () => new Promise(() => {}) });
  radio = new Radio({
    store, agents, pack, config: { vary: false },
    projects: () => PROJECTS,
    route: route ?? (async ({ text }) => {
      routed.push(text);
      return { project: PROJECTS[0], callsign: null, title: 't', instruction: text, readback: 'Readback.', role: 'build' };
    }),
    out: (e) => { if (e.type === 'say') said.push(e.text); if (e.type === 'tone') tones.push(e.name); },
  });
  const hear = async (...lines) => {
    for (const l of lines) { await radio.hear(l, { voice: true }); await new Promise((r) => setImmediate(r)); await radio.chain; }
  };
  return { radio, said, tones, routed, hear };
}

test('noise: a phantom "Thank you" after the end phrase or a command is dropped', () => {
  assert.deepEqual(parse('In galley api add a footer, fire the cannons. Thank you.', pack), { ended: true, body: 'In galley api add a footer', intent: null });
  assert.equal(parse('Aye aye. Thank you.', pack).intent, 'yes');
  assert.equal(parse('More grog. Thanks for watching!', pack).intent, 'more');
  // Inside an order it is just words.
  assert.deepEqual(parse('send the client a note saying thank you', pack), { ended: false, body: 'send the client a note saying thank you', intent: null });
});

test('noise: doubled commands and stuttered end phrases', () => {
  assert.equal(parse('Aye aye, aye aye.', pack).intent, 'yes');
  assert.equal(parse('Parrot, parrot.', pack).intent, 'repeat');
  assert.equal(parse('no no', pack).intent, null, 'everyday words stay inert when doubled');
  assert.deepEqual(parse('In anchor cli bump the dependencies, uh, fire the cannons, fire the cannons.', pack),
    { ended: true, body: 'In anchor cli bump the dependencies, uh', intent: null });
  assert.equal(parse('In galley api add request logging, fire the canyons.', pack).ended, true);
});

test('noise: an end phrase split across two utterances still ends the order', async () => {
  const n = net();
  await n.hear('In galley api update the install section.', 'Fire the', 'cannons.');
  assert.deepEqual(n.routed, ['In galley api update the install section.']);
  assert.equal(n.radio.mode, 'confirming');

  const m = net();
  await m.hear('In galley api add a dry run flag, over and', 'out.');
  assert.deepEqual(m.routed, ['In galley api add a dry run flag']);
  // A lone tail word with no draft before it is just the start of an order.
  const k = net();
  await k.hear('cannons');
  assert.deepEqual(k.radio.draft, ['cannons']);
});

test('noise: a misheard "a vast" only interrupts while the dispatcher is speaking', async () => {
  const n = net();
  await n.hear('A vast number of tests fail on CI in galley api, look into it, fire the cannons.');
  assert.ok(!n.tones.includes('stop'), 'not an interrupt in dictation');
  assert.deepEqual(n.routed, ['A vast number of tests fail on CI in galley api, look into it']);

  const m = net();
  await m.hear('Avast.');
  assert.ok(m.tones.includes('stop'), 'the real word always interrupts');

  const k = net();
  k.radio.setSpeakers(1);
  k.radio.say('A long report about the login timeout.');
  await k.hear('A vast.');
  assert.ok(k.tones.includes('stop'), 'the misheard form interrupts while speaking');
});

test('trace: utterances and router calls become OpenTelemetry gen_ai spans', async () => {
  const exp = memoryExporter();
  setExporter(exp);
  try {
    const route = makeRouter({ routerModel: 'haiku' }, pack.roles, {
      ask: async ({ meta }) => {
        meta.usage = { input_tokens: 812, output_tokens: 64 };
        meta.model = 'claude-haiku-5-5';
        return { project: 'galley-api', thread: 'new', title: 'Footer', instruction: 'Add a footer.', readback: 'Add a footer.', role: 'build' };
      },
    });
    const n = net({ route });
    await n.hear('In galley api add a footer, fire the cannons.');
    const hearSpan = exp.spans.find((s) => s.name === 'firstmate.radio.hear');
    const chat = exp.spans.find((s) => s.name === 'chat haiku');
    assert.ok(hearSpan && chat, 'both spans exported');
    assert.equal(chat.parentSpanId, hearSpan.spanId, 'the router call is a child of the utterance');
    assert.equal(chat.traceId, hearSpan.traceId);
    assert.equal(chat.kind, 3, 'client span');
    assert.equal(attr(chat, 'gen_ai.operation.name'), 'chat');
    assert.equal(attr(chat, 'gen_ai.provider.name'), 'anthropic');
    assert.equal(attr(chat, 'gen_ai.request.model'), 'haiku');
    assert.equal(attr(chat, 'gen_ai.response.model'), 'claude-haiku-5-5');
    assert.equal(attr(chat, 'gen_ai.usage.input_tokens'), 812);
    assert.equal(attr(chat, 'firstmate.routing.project'), 'galley-api');
    assert.equal(attr(chat, 'firstmate.routing.role'), 'build');
    assert.equal(attr(hearSpan, 'firstmate.routing.ended'), true);
    assert.equal(attr(hearSpan, 'firstmate.radio.mode_after'), 'confirming');
    assert.equal(attr(hearSpan, 'firstmate.utterance.text'), undefined, 'what was said stays out by default');
    assert.match(hearSpan.startTimeUnixNano, /^\d{19}$/);
  } finally {
    setExporter(null);
  }
});

test('calibration: confusion matrix, TPR, TNR and Cohen\'s kappa', () => {
  const pairs = [
    ...Array(20).fill({ label: 'pass', verdict: 'pass' }), ...Array(2).fill({ label: 'pass', verdict: 'fail' }),
    ...Array(18).fill({ label: 'fail', verdict: 'fail' }), ...Array(2).fill({ label: 'fail', verdict: 'pass' }),
  ];
  const m = metrics(pairs);
  assert.deepEqual([m.tp, m.fn, m.tn, m.fp, m.n], [20, 2, 18, 2, 42]);
  assert.ok(Math.abs(m.tpr - 20 / 22) < 1e-9);
  assert.ok(Math.abs(m.tnr - 18 / 20) < 1e-9);
  // po = 38/42, pe = (22/42)(22/42) + (20/42)(20/42)
  const po = 38 / 42; const pe = (22 * 22 + 20 * 20) / (42 * 42);
  assert.ok(Math.abs(m.kappa - (po - pe) / (1 - pe)) < 1e-9);
  assert.equal(metrics([{ label: 'pass', verdict: 'pass' }, { label: 'fail', verdict: 'fail' }]).kappa, 1);
});

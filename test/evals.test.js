// Noise handling found by the eval suite (evals/), the tracing it relies on,
// and the calibration arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import { parse, nearEnd, quotedEnd } from '../src/prowords.js';
import { makeRouter } from '../src/router.js';
import { setExporter, memoryExporter, attr } from '../src/trace.js';
import { metrics } from '../evals/calibrate.js';
import { judgePrompt, ROLES, RUBRIC } from '../evals/judge.js';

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

test('noise: a sound-alike of the end phrase ends the order; everyday order words do not', () => {
  // fm-014: "fire" heard as "fight", with "the cannons" intact.
  assert.deepEqual(parse('In galley api add request logging, fight the cannons.', pack), { ended: true, body: 'In galley api add request logging', intent: null });
  for (const said of ['fiyah the cannons', 'five the cannons', 'fires the cannons']) {
    assert.equal(parse(`In galley api add a footer, ${said}.`, pack).ended, true, said);
  }
  // The anchor words must be exact, and an everyday word an order can end on never counts.
  for (const said of ['add sound effects for the cannons', 'in the game fix the cannons', 'fill the cannons', 'fight the cannon crew', 'fight the canyons']) {
    assert.equal(parse(said, pack).ended, false, said);
  }
  assert.equal(nearEnd('fight the cannons', pack), 'fight the cannons');
  assert.equal(nearEnd('free the cannons', pack), null);
  assert.equal(nearEnd('fire the cannons', pack), null, 'the exact phrase is not a near miss');
  // Mid-sentence it is just words.
  assert.equal(parse('In compass ui the boss should fight the cannons on level two', pack).ended, false);
});

test('noise: a quoted end phrase is part of the order, not its end', async () => {
  // fm-022: the end phrase as the object of "to", no pause before it.
  assert.equal(parse('In anchor cli change the sign off message to over and out.', pack).ended, false);
  assert.equal(quotedEnd('change the sign off message to over and out', 'over and out', pack), true);
  assert.equal(parse('a boss level called fight the cannons', pack).ended, false);
  assert.equal(parse('Add a button labelled fire the cannons', pack).ended, false);
  assert.equal(parse('Set the banner text to "over and out".', pack).ended, false, 'quotation marks');
  assert.equal(parse('Make the bot say, "over and out".', pack).ended, false, 'quotation marks after a comma');
  assert.equal(parse('"Fire the cannons."', pack).ended, true, 'the end phrase alone, in quotation marks, still ends');
  assert.equal(parse('In galley api add a footer. "Fire the cannons."', pack).ended, true, 'after a full stop it is said, not quoted');
  // A pause (punctuation) before it is an ending, even after a cue word.
  assert.equal(parse('Move the save button to the left, over and out.', pack).ended, true);
  assert.deepEqual(parse('In anchor cli change the sign off message to over and out, fire the cannons.', pack),
    { ended: true, body: 'In anchor cli change the sign off message to over and out', intent: null });
  assert.deepEqual(parse('Change it to "over and out". Fire the cannons.', pack), { ended: true, body: 'Change it to "over and out".', intent: null });
  // Through the radio: the quote waits in the draft, the next end phrase sends all of it.
  const n = net();
  await n.hear('In galley api change the sign off message to over and out.');
  assert.deepEqual(n.routed, []);
  await n.hear('Fire the cannons.');
  assert.deepEqual(n.routed, ['In galley api change the sign off message to over and out.']);
});

test('crosstalk: a passer-by over a report is held, not cut in; the operator still cuts in', async () => {
  const report = (n) => {
    const t = n.radio.store.createThread({ project: 'galley-api', cwd: '/p/galley-api', title: 'Fix login timeout', role: 'fix', callsign: 'Bones' });
    n.radio.store.enqueue({ kind: 'report', threadId: t.id, brief: { headline: 'Fixed the login timeout. All tests pass.', details: ['The session lifetime is now thirty minutes.'], ask: 'Shall I commit it?' } });
    n.radio.setSpeakers(1);
  };
  const events = (n) => { const ev = []; const out = n.radio.out; n.radio.out = (e) => { ev.push(e); out(e); }; return ev; };

  // fm-049: a stranger's sentence pauses the report but does not stop it or become an order.
  const a = net();
  report(a);
  const ev = events(a);
  await a.hear('parley');
  await a.hear("Yeah, I'll be there at six.");
  assert.ok(!a.tones.includes('stop'), 'not an interrupt');
  assert.equal(a.radio.draft, null, 'not kept as an order');
  assert.equal(a.radio.mode, 'briefing', 'the report is still on the air');
  assert.ok(ev.some((e) => e.type === 'pause'));
  // Nothing more is said: the burst is dropped and playback carries on.
  const before = ev.length;
  await a.radio.dropped();
  assert.ok(ev.slice(before).some((e) => e.type === 'resume'));
  assert.equal(a.radio.crosstalk, null);

  // The quiet timer drops it too.
  const b = net();
  b.radio.config.crosstalkMs = 5;
  report(b);
  const evb = events(b);
  await b.hear('parley');
  await b.hear('Did you see the game last night?');
  await new Promise((r) => setTimeout(r, 30));
  await b.radio.chain;
  assert.ok(evb.some((e) => e.type === 'resume'));
  assert.ok(!b.tones.includes('stop'));

  // The operator, even after a stray burst: anything on the report, a crew member, a ship or a barge-in word cuts in.
  for (const said of ['Hang on, I wanted it at sixty.', 'The session lifetime should be an hour.', 'Bones, leave it uncommitted.', 'In galley api also add a test.']) {
    const c = net();
    report(c);
    await c.hear('parley');
    await c.hear('Yeah, see you then.');
    assert.ok(!c.tones.includes('stop'), `held before: ${said}`);
    await c.hear(said);
    assert.ok(c.tones.includes('stop'), `cuts in: ${said}`);
    assert.deepEqual(c.radio.draft, [said], 'the stray burst is not glued to the order');
    assert.equal(c.radio.crosstalk, null);
  }
  // A held burst never blocks a command or the interrupt word.
  const d = net();
  report(d);
  await d.hear('parley');
  await d.hear('Sure, sounds good to me.');
  await d.hear('Avast.');
  assert.ok(d.tones.includes('stop'));
  // Typed text is never crosstalk.
  const e = net();
  report(e);
  await e.hear('parley');
  await e.radio.hear('Yeah, I will be there at six.', { voice: false });
  await e.radio.chain;
  assert.deepEqual(e.radio.draft, ['Yeah, I will be there at six.']);
});

test('router: a field the model adds outside the schema is ignored (fm-117, recorded live)', async () => {
  const route = makeRouter({ routerModel: 'haiku' }, pack.roles, {
    ask: async () => ({ project: 'galley-api', thread: 'new', title: 'Changelog', instruction: 'Update the changelog.', readback: 'Update the changelog.', role: 'write', clarify: '', effort: '', instruction_model: '', model: '', session: '' }),
  });
  const r = await route({ text: 'In galley api update the changelog', projects: PROJECTS, threads: [], sessions: [] });
  assert.equal(r.project.name, 'galley-api');
  assert.equal(r.instruction, 'Update the changelog.');
  assert.equal(r.model, undefined);
  assert.ok(!('instruction_model' in r));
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

test('calibration: the hard split is well formed and keeps its near-miss pairs honest', () => {
  const rows = readFileSync(new URL('../evals/hard-negatives.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows.length >= 32, `hard split has ${rows.length} traces`);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, 'ids are unique');
  for (const r of rows) {
    assert.ok(['pass', 'fail'].includes(r.label), r.id);
    assert.ok(['dev', 'test'].includes(r.split), r.id);
    assert.equal(r.label === 'fail', Boolean(r.failure), `${r.id}: a fail names its failure, a pass does not`);
    assert.ok(r.routed.clarify || (r.routed.project && r.routed.instruction && r.routed.readback), r.id);
    if (r.routed.role) assert.ok(r.routed.role in ROLES, `${r.id}: ${r.routed.role} is a listed crew trade`);
    if (!r.routed.clarify) assert.ok((r.projects ?? ['galley-api', 'compass-ui', 'beacon-docs', 'tide-tables', 'anchor-cli']).includes(r.routed.project), `${r.id}: routed to a listed project`);
  }
  // Both labels in the hard split, so it measures false passes and false fails.
  assert.ok(rows.some((r) => r.label === 'pass') && rows.some((r) => r.label === 'fail'));
});

test('judge: a trace with a crew trade shows the trade and every trade to choose from', () => {
  const trace = { transcript: 'In galley api audit the auth middleware, fire the cannons.', routed: { project: 'galley-api', role: 'fix', instruction: 'Audit the auth middleware.', readback: 'Audit the auth middleware.' } };
  const prompt = judgePrompt(trace);
  assert.match(prompt, /crew trade: fix \(fixing a bug/);
  for (const k of Object.keys(ROLES)) assert.match(prompt, new RegExp(`\\b${k} \\(`));
  assert.match(RUBRIC, /Crew trade: when the routed order names a crew trade/);
  // A trace without a trade sees exactly what it saw before, so its recorded verdict key is unaffected by trades.
  const plain = judgePrompt({ ...trace, routed: { ...trace.routed, role: undefined } });
  assert.doesNotMatch(plain, /[Cc]rew trade/);
});

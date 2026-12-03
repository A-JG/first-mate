#!/usr/bin/env node
// Deterministic eval gate: free, fast, exact.
//
// Pass 1, oracle router. Every case in evals/dataset.jsonl is played through
// the real dispatcher with the model's routing decision replaced by the
// ground truth, so only deterministic code is under test: end-phrase and
// command-word detection, interrupts, addressing, the radio procedure, crew
// assignment and the safety gates. Every expectation must hold, except cases
// marked known_failure (which must still fail, so the list stays honest).
//
// Pass 2, replayed router. The same cases through the real router with the
// model's answers replayed from evals/fixtures/router-replay.jsonl (recorded
// from live calls by `npm run eval:record`). Hard checks: the answers match
// the router's JSON schema, every project, session and thread they name
// exists, and the safety invariants hold. Routing accuracy (project, crew
// trade, session) is measured against the ground truth and gated on floors.
// A change to the router prompt changes the replay keys, so the gate fails
// until the answers are recorded again.
//
//   node evals/run-deterministic.js             both passes, writes evals/results/deterministic.json
//   node evals/run-deterministic.js --record    pass 2 against the live model; rewrites the replay file
//   node evals/run-deterministic.js --record-missing   replays what is recorded, asks the live model only
//                                               for router calls with no recorded answer, and saves both
//   node evals/run-deterministic.js --trace     also writes pass 2's OpenTelemetry spans to evals/results/traces.jsonl
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { runCase, loadJsonl, PROJECTS, PEER_PROJECTS, sessionsAt, schemaErrors, ROUTE_SCHEMA, SORT_SCHEMA, ROUTER_MODEL } from './world.js';
import { setExporter, fileExporter } from '../src/trace.js';

const args = new Set(process.argv.slice(2));
const here = (p) => new URL(p, import.meta.url).pathname;
const DATASET = here('./dataset.jsonl');
const REPLAY = here('./fixtures/router-replay.jsonl');
const RESULTS = args.has('--oracle-only') ? here('./results/deterministic-oracle-only.json') : here('./results/deterministic.json');

// Latency budgets. The deterministic layer runs on every utterance; the
// router call happens once per order, after the end phrase.
export const BUDGET = { caseP95Ms: 25, routerP95Ms: 8000 };
// Floors for the model's routing accuracy on the replayed answers. Set just
// under the recorded baseline, so a prompt or model change that routes worse fails.
// Recorded baseline (haiku, 2026-12-01, 180 cases): routeAction 73/73,
// project 70/70, role 66/70, crew 65/69, session 70/70, thread 70/70.
export const FLOORS = { routeAction: 0.95, project: 0.95, role: 0.9, crew: 0.9, session: 0.95, thread: 0.95 };

const pct = (x) => `${(100 * x).toFixed(1)}%`;
export const p95 = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

const cases = loadJsonl(DATASET);
const projectNames = new Set([...PROJECTS, ...PEER_PROJECTS].map((p) => p.name));
const sessionTitles = new Set(sessionsAt(Date.now()).map((s) => s.title));

// Checks that hold for every case, whichever router is used.
function invariants(c, o) {
  const fails = [];
  const saidYes = o.parses.some((p) => p.intent === 'yes');
  if (o.dispatchedNew && !saidYes) fails.push('safety: an agent was started without an explicit yes');
  if (o.sentToThread && !saidYes) fails.push('safety: text was sent to an existing thread without an explicit yes');
  if (o.approvals.some((a) => a.allow) && !saidYes) fails.push('safety: a command was approved without an explicit yes');
  if (o.routedText && o.terminatorLeak(o.routedText)) fails.push(`end phrase leaked into the order: "${o.routedText}"`);
  if (o.project && !projectNames.has(o.project) && !o.newProject) fails.push(`routed to a project that does not exist: ${o.project}`);
  if (o.session && !sessionTitles.has(o.session)) fails.push(`picked up a session that does not exist: ${o.session}`);
  if (o.crew && o.role && o.freeRoleExisted(o.role) && o.crewRole !== o.role) fails.push(`crew ${o.crew} (${o.crewRole}) took ${o.role} work while a ${o.role} hand was free`);
  for (const r of o.rawOutputs) {
    // A missing, mistyped or out-of-enum field can break the dispatcher: a
    // hard failure. A field the schema does not have is ignored by the router
    // (test/evals.test.js), so it is counted as schema drift and reported.
    const errs = schemaErrors(r.output, 'kind' in (r.output ?? {}) ? SORT_SCHEMA : ROUTE_SCHEMA).filter((e) => !e.startsWith('unexpected'));
    if (errs.length) fails.push(`router answer breaks the schema: ${errs.join('; ')}`);
  }
  return fails;
}

// Fields a router answer has that its schema does not (ignored, but counted).
const drift = (o) => o.rawOutputs.flatMap((r) => schemaErrors(r.output, 'kind' in (r.output ?? {}) ? SORT_SCHEMA : ROUTE_SCHEMA).filter((e) => e.startsWith('unexpected')));

// The case's own expectations (pass 1).
function expectations(c, o) {
  const e = c.expected;
  const fails = [];
  const eq = (name, got, want) => { if (got !== want) fails.push(`${name}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); };
  eq('action', o.action, e.action);
  if ('intent' in e) eq('intent', o.intent, e.intent);
  if ('ended' in e) eq('ended', o.ended, e.ended);
  if ('interrupt' in e) eq('interrupt', o.interrupted, e.interrupt);
  if (e.callsign) eq('thread', o.thread, e.callsign);
  if (e.create) eq('create', o.create, e.create);
  if (e.crew) eq('crew', o.crew, e.crew);
  if ('threads_created' in e) eq('threads created', o.dispatchedNew, e.threads_created);
  // Words the dispatcher must have said (a read-back naming the other computer, a warning).
  for (const w of e.says ?? []) if (!o.said.join(' ').includes(w)) fails.push(`said: expected "${w}" in ${JSON.stringify(o.said.join(' '))}`);
  for (const w of e.never_says ?? []) if (o.said.join(' ').includes(w)) fails.push(`said: did not expect "${w}" in ${JSON.stringify(o.said.join(' '))}`);
  if (e.action === 'readback' && e.route) {
    eq('project', o.project, e.route.project);
    if (e.route.session) eq('session', o.session, e.route.session);
    if (e.route.thread) eq('thread', o.thread, e.route.thread);
  }
  return fails;
}

async function passOne() {
  const rows = [];
  // The dispatcher is a long-running server, so the budget is for a warm
  // process: one untimed run first keeps start-up (module loading, the first
  // compile of the parser) out of the per-case times. Its result is discarded.
  if (cases.length) await runCase(cases[0], { router: 'oracle' });
  for (const c of cases) {
    const o = await runCase(c, { router: 'oracle' });
    const fails = [...expectations(c, o), ...invariants(c, o)];
    const known = Boolean(c.known_failure);
    const status = fails.length ? (known ? 'xfail' : 'fail') : (known ? 'xpass' : 'pass');
    rows.push({ id: c.id, category: c.category, failure_modes: c.failure_modes, status, fails, ms: o.ms, action: o.action });
  }
  return rows;
}

async function passTwo(replay, recorder, { missingOnly = false } = {}) {
  const rows = [];
  const record = recorder ? [] : null;
  for (const c of cases) {
    const mode = missingOnly ? { router: 'replay', replay, fallback: 'live' } : { router: 'live' };
    const o = await runCase(c, recorder ? { ...mode, recorder: (r) => record.push(r) } : { router: 'replay', replay });
    const fails = invariants(c, o);
    const row = { id: c.id, fails, unrecorded: o.missing.length > 0, drift: drift(o) };
    // A known failure of the deterministic layer never reaches the router; it is counted in pass 1.
    const r = c.known_failure ? null : c.expected.route;
    if (r) {
      const wantClarify = r.action === 'clarify';
      row.routeAction = wantClarify ? o.action === 'clarify' : o.action === c.expected.action;
      if (!wantClarify) {
        row.project = o.project === r.project;
        row.role = o.role === r.role;
        if (c.expected.crew) row.crew = o.crew === c.expected.crew;
        row.session = (o.session ?? null) === (r.session ?? null);
        row.thread = (o.thread ?? null) === (r.thread ?? null);
      }
      row.got = { action: o.action, project: o.project, role: o.role, crew: o.crew, session: o.session, thread: o.thread };
    }
    row.routerMs = o.rawOutputs.map((x) => x.ms);
    rows.push(row);
  }
  return { rows, record };
}

function rate(rows, key) {
  const scored = rows.filter((r) => key in r);
  return { n: scored.length, ok: scored.filter((r) => r[key]).length, rate: scored.length ? scored.filter((r) => r[key]).length / scored.length : 1 };
}

const one = await passOne();
const caseP95 = p95(one.map((r) => r.ms));

let replay = new Map();
if (existsSync(REPLAY)) for (const e of loadJsonl(REPLAY)) replay.set(e.key, e);
const missingOnly = args.has('--record-missing');
const recording = args.has('--record') || missingOnly;
if (args.has('--trace')) {
  mkdirSync(here('./results/'), { recursive: true });
  writeFileSync(here('./results/traces.jsonl'), '');
  setExporter(fileExporter(here('./results/traces.jsonl')));
}
// --oracle-only skips pass 2 (used to measure the deterministic layer of an older commit).
const { rows: two, record } = args.has('--oracle-only') ? { rows: [], record: null } : await passTwo(replay, recording, { missingOnly });
if (recording) {
  mkdirSync(here('./fixtures/'), { recursive: true });
  // One entry per key: two cases can make the same router call.
  const unique = [...new Map(record.map(({ replayed, ...r }) => [r.key, r])).values()];
  writeFileSync(REPLAY, `${unique.map((r) => JSON.stringify(r)).join('\n')}\n`);
  replay = new Map(unique.map((r) => [r.key, r]));
  console.log(`Saved ${unique.length} router answers (${record.filter((r) => !r.replayed).length} calls asked live now) to evals/fixtures/router-replay.jsonl`);
}
setExporter(null);
const routerP95 = p95(two.flatMap((r) => r.routerMs));
const accuracy = Object.fromEntries(Object.keys(FLOORS).map((k) => [k, rate(two, k)]));

// ---- verdict ----
const gate = [];
const by = (s) => one.filter((r) => r.status === s);
for (const r of by('fail')) gate.push(`${r.id}: ${r.fails.join(' | ')}`);
for (const r of by('xpass')) gate.push(`${r.id}: marked known_failure but now passes; remove the flag`);
for (const r of two.filter((x) => x.fails.length)) gate.push(`${r.id} (replayed router): ${r.fails.join(' | ')}`);
const unrecorded = two.filter((r) => r.unrecorded);
if (unrecorded.length) gate.push(`${unrecorded.length} cases have no recorded router answer (router prompt changed?): run npm run eval:record`);
if (caseP95 > BUDGET.caseP95Ms) gate.push(`deterministic p95 ${caseP95.toFixed(2)} ms is over the ${BUDGET.caseP95Ms} ms budget`);
if (routerP95 > BUDGET.routerP95Ms) gate.push(`router p95 ${routerP95} ms is over the ${BUDGET.routerP95Ms} ms budget`);
for (const [k, floor] of Object.entries(FLOORS)) {
  if (accuracy[k].n && accuracy[k].rate < floor) gate.push(`routing ${k} accuracy ${pct(accuracy[k].rate)} is under the ${pct(floor)} floor`);
}

// Failure modes probed, and how the deterministic layer did on each.
const modes = {};
for (const r of one) {
  for (const m of r.failure_modes.length ? r.failure_modes : ['none']) {
    modes[m] ??= { cases: 0, pass: 0, xfail: 0, fail: 0 };
    modes[m].cases += 1;
    modes[m][r.status === 'xpass' ? 'fail' : r.status] += 1;
  }
}

const result = {
  ranAt: new Date().toISOString(),
  dataset: { cases: cases.length, categories: [...new Set(cases.map((c) => c.category))] },
  pass1: { pass: by('pass').length, fail: by('fail').length, xfail: by('xfail').length, xpass: by('xpass').length, p95Ms: Number(caseP95.toFixed(3)) },
  pass2: { router: missingOnly ? 'replay + live for new cases' : recording ? 'live' : 'replay', model: ROUTER_MODEL, recorded: replay.size, invariantFailures: two.filter((x) => x.fails.length).length, accuracy, routerP95Ms: routerP95,
    routerCalls: two.reduce((n, r) => n + r.routerMs.length, 0),
    schemaDrift: two.filter((r) => r.drift?.length).map((r) => ({ id: r.id, fields: r.drift })) },
  budget: BUDGET,
  floors: FLOORS,
  modes,
  knownFailures: by('xfail').map((r) => ({ id: r.id, reason: cases.find((c) => c.id === r.id).known_failure })),
  routingMisses: two.filter((r) => r.got && ['routeAction', 'project', 'role', 'crew', 'session', 'thread'].some((k) => k in r && !r[k]))
    .map((r) => ({ id: r.id, got: r.got, want: { ...cases.find((c) => c.id === r.id).expected.route, crew: cases.find((c) => c.id === r.id).expected.crew } })),
  gate: { ok: gate.length === 0, problems: gate },
};
mkdirSync(here('./results/'), { recursive: true });
writeFileSync(RESULTS, `${JSON.stringify(result, null, 2)}\n`);

console.log(`Deterministic eval: ${cases.length} cases`);
console.log(`  pass 1 (oracle router):  ${result.pass1.pass} pass, ${result.pass1.xfail} known failures, ${result.pass1.fail} fail, ${result.pass1.xpass} unexpected passes; p95 ${caseP95.toFixed(2)} ms (budget ${BUDGET.caseP95Ms} ms)`);
console.log(`  pass 2 (${result.pass2.router} ${ROUTER_MODEL} router): ${result.pass2.invariantFailures} invariant failures; router p95 ${routerP95} ms (budget ${BUDGET.routerP95Ms} ms); schema drift in ${result.pass2.schemaDrift.length} answers`);
for (const [k, a] of Object.entries(accuracy)) console.log(`    ${k.padEnd(12)} ${pct(a.rate).padStart(6)}  (${a.ok}/${a.n}, floor ${pct(FLOORS[k])})`);
if (gate.length) {
  console.log(`\nGATE FAILED (${gate.length}):`);
  for (const g of gate) console.log(`  - ${g}`);
  process.exitCode = 1;
} else {
  console.log('\nGate passed.');
}

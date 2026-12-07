#!/usr/bin/env node
// Calibrates the binary judge (evals/judge.js) against labelled traces
// (evals/calibration-set.jsonl, plus the hard negatives and borderline passes
// in evals/hard-negatives.jsonl) and fails unless it agrees well enough to
// be trusted: TPR >= 0.85, TNR >= 0.85, Cohen's kappa >= 0.75, on all of
// them and on the hard split alone.
//
// "Positive" is a pass: TPR is the share of traces labelled pass that the
// judge passes, TNR the share labelled fail that it fails.
//
//   node evals/calibrate.js            calibration replay (recorded verdicts): replays
//                                      evals/fixtures/judge-replay*.jsonl; calls no model (CI; no key, no cost)
//   node evals/calibrate.js --live     ask the judge model now, through `claude -p`
//   node evals/calibrate.js --record   ask now and save the verdicts for replay
//   node evals/calibrate.js --record-missing   keep recorded verdicts, ask only for traces with none
//   FIRSTMATE_JUDGE_MODEL=haiku ...      calibrate another judge model (its own replay and results files)
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { judgeLive, replayJudge, JUDGE_MODEL, rubricHash } from './judge.js';
import { loadJsonl } from './world.js';

export const TARGETS = { tpr: 0.85, tnr: 0.85, kappa: 0.75 };

// pairs: [{ label: 'pass'|'fail', verdict: 'pass'|'fail' }]
export function metrics(pairs) {
  let tp = 0; let fn = 0; let tn = 0; let fp = 0;
  for (const { label, verdict } of pairs) {
    if (label === 'pass') { if (verdict === 'pass') tp += 1; else fn += 1; } else if (verdict === 'fail') tn += 1; else fp += 1;
  }
  const n = tp + fn + tn + fp;
  const po = n ? (tp + tn) / n : 0;
  const pe = n ? ((tp + fn) / n) * ((tp + fp) / n) + ((tn + fp) / n) * ((tn + fn) / n) : 0;
  return {
    n, tp, fn, tn, fp,
    tpr: tp + fn ? tp / (tp + fn) : 0,
    tnr: tn + fp ? tn / (tn + fp) : 0,
    accuracy: po,
    kappa: pe === 1 ? 1 : (po - pe) / (1 - pe),
  };
}

// Why the calibration fails its gate, or [] if it passes. The hard split is
// the reason the calibration can tell judges apart: it must exist, have
// traces, and clear every bar on its own.
export function gateProblems({ all, bySet, missing = [], hardFile = true }) {
  const problems = [];
  if (!hardFile) problems.push('evals/hard-negatives.jsonl is missing');
  else if (!bySet.hard?.n) problems.push('the hard split has no judged traces (evals/hard-negatives.jsonl is empty)');
  if (missing.length) problems.push(`${missing.length} traces have no verdict (${missing[0].error})`);
  for (const [k, floor] of Object.entries(TARGETS)) {
    if (all[k] < floor) problems.push(`${k.toUpperCase()} ${all[k].toFixed(3)} is under ${floor}`);
    if (bySet.hard?.n && bySet.hard[k] < floor) problems.push(`hard split ${k.toUpperCase()} ${bySet.hard[k].toFixed(3)} is under ${floor}`);
  }
  return problems;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const here = (p) => new URL(p, import.meta.url).pathname;
  // The default judge (sonnet) uses the plain file names; another model gets its own.
  const suffix = JUDGE_MODEL === 'sonnet' ? '' : `-${JUDGE_MODEL}`;
  const REPLAY = here(`./fixtures/judge-replay${suffix}.jsonl`);
  const RESULTS = here(`./results/calibration${suffix}.json`);
  const HARD = here('./hard-negatives.jsonl');
  const traces = [
    ...loadJsonl(here('./calibration-set.jsonl')).map((t) => ({ ...t, set: 'original' })),
    ...(existsSync(HARD) ? loadJsonl(HARD) : []).map((t) => ({ ...t, set: 'hard' })),
  ];
  const live = args.has('--live') || args.has('--record');

  let verdicts;
  if (args.has('--record-missing')) {
    const recorded = existsSync(REPLAY) ? loadJsonl(REPLAY) : [];
    const replay = replayJudge(recorded);
    const todo = traces.filter((t) => !replay(t));
    const fresh = await pool(todo, 6, async (t) => {
      try { return await judgeLive(t); } catch (e) { return { id: t.id, error: e.message }; }
    });
    const keep = [...recorded, ...fresh.filter((v) => !v.error)];
    mkdirSync(here('./fixtures/'), { recursive: true });
    writeFileSync(REPLAY, `${keep.map((v) => JSON.stringify(v)).join('\n')}\n`);
    console.log(`Asked ${todo.length} missing verdicts live; ${fresh.filter((v) => !v.error).length} recorded to evals/fixtures/judge-replay${suffix}.jsonl`);
    const replayAll = replayJudge(keep);
    verdicts = traces.map((t) => replayAll(t) ?? { id: t.id, error: 'the live judge call failed for this trace' });
  } else if (live) {
    verdicts = await pool(traces, 6, async (t) => {
      try { return await judgeLive(t); } catch (e) { return { id: t.id, error: e.message }; }
    });
    if (args.has('--record')) {
      mkdirSync(here('./fixtures/'), { recursive: true });
      writeFileSync(REPLAY, `${verdicts.filter((v) => !v.error).map((v) => JSON.stringify(v)).join('\n')}\n`);
      console.log(`Recorded ${verdicts.filter((v) => !v.error).length} live verdicts to evals/fixtures/judge-replay${suffix}.jsonl`);
    }
  } else {
    const replay = replayJudge(existsSync(REPLAY) ? loadJsonl(REPLAY) : []);
    verdicts = traces.map((t) => replay(t) ?? { id: t.id, error: 'no recorded verdict for this trace and rubric; run npm run eval:calibrate:record' });
  }

  const missing = verdicts.filter((v) => v.error);
  const pairs = traces.map((t, i) => ({ id: t.id, set: t.set, category: t.category, split: t.split, label: t.label, verdict: verdicts[i].verdict, critique: verdicts[i].critique, failure: t.failure }))
    .filter((p) => p.verdict);
  const all = metrics(pairs);
  const bySplit = Object.fromEntries(['dev', 'test'].map((s) => [s, metrics(pairs.filter((p) => p.split === s))]));
  const bySet = Object.fromEntries(['original', 'hard'].map((s) => [s, metrics(pairs.filter((p) => p.set === s))]));
  const byCategory = Object.fromEntries([...new Set(pairs.filter((p) => p.category).map((p) => p.category))]
    .map((c) => [c, metrics(pairs.filter((p) => p.category === c))]));
  // Which kinds of mistake the judge makes: false passes by the failure they let through.
  const errors = {
    falsePasses: Object.entries(Object.groupBy(pairs.filter((p) => p.label === 'fail' && p.verdict === 'pass'), (p) => p.failure ?? 'none')).map(([k, v]) => ({ failure: k, ids: v.map((p) => p.id) })),
    falseFails: pairs.filter((p) => p.label === 'pass' && p.verdict === 'fail').map((p) => ({ id: p.id, category: p.category ?? null })),
  };
  const disagreements = pairs.filter((p) => p.label !== p.verdict);

  const problems = gateProblems({ all, bySet, missing, hardFile: existsSync(HARD) });
  const result = {
    judge: { model: JUDGE_MODEL, rubric: rubricHash(), mode: live ? 'live' : 'replay' },
    traces: {
      total: traces.length, pass: traces.filter((t) => t.label === 'pass').length, fail: traces.filter((t) => t.label === 'fail').length,
      hard: traces.filter((t) => t.set === 'hard').length,
    },
    targets: TARGETS,
    all,
    bySplit,
    bySet,
    byCategory,
    errors,
    medianMs: (() => { const ms = verdicts.map((v) => v.ms).filter(Number.isFinite).sort((a, b) => a - b); return ms.length ? ms[Math.floor(ms.length / 2)] : null; })(),
    // Recorded with six verdicts asked at once, so a little slower than one at a time.
    p95Ms: (() => { const ms = verdicts.map((v) => v.ms).filter(Number.isFinite).sort((a, b) => a - b); return ms.length ? ms[Math.min(ms.length - 1, Math.ceil(0.95 * ms.length) - 1)] : null; })(),
    disagreements: disagreements.map((d) => ({ id: d.id, label: d.label, verdict: d.verdict, failure: d.failure, critique: d.critique })),
    gate: { ok: problems.length === 0, problems },
  };
  mkdirSync(here('./results/'), { recursive: true });
  writeFileSync(RESULTS, `${JSON.stringify(result, null, 2)}\n`);

  const f = (x) => x.toFixed(3);
  // Replay calls no model: it replays evals/fixtures/judge-replay*.jsonl.
  const what = live ? 'Judge calibration, live' : 'Judge calibration replay (recorded verdicts)';
  console.log(`${what}: ${JUDGE_MODEL}, rubric ${rubricHash()}, ${pairs.length}/${traces.length} traces${live ? '' : `, from evals/fixtures/judge-replay${suffix}.jsonl, no model called`}`);
  console.log(`  confusion matrix (rows: label, columns: judge)`);
  console.log(`              judge pass  judge fail`);
  console.log(`  label pass  ${String(all.tp).padStart(10)}  ${String(all.fn).padStart(10)}`);
  console.log(`  label fail  ${String(all.fp).padStart(10)}  ${String(all.tn).padStart(10)}`);
  console.log(`  TPR ${f(all.tpr)} (>= ${TARGETS.tpr})  TNR ${f(all.tnr)} (>= ${TARGETS.tnr})  kappa ${f(all.kappa)} (>= ${TARGETS.kappa})  accuracy ${f(all.accuracy)}`);
  for (const [s, m] of Object.entries({ ...bySplit, ...bySet })) console.log(`  ${s.padEnd(8)} n=${m.n} TPR ${f(m.tpr)} TNR ${f(m.tnr)} kappa ${f(m.kappa)}`);
  if (result.p95Ms !== null) console.log(`  judge latency (recorded): median ${result.medianMs} ms, p95 ${result.p95Ms} ms`);
  for (const d of disagreements) console.log(`  disagrees ${d.id}: label ${d.label}, judge ${d.verdict}: ${d.critique}`);
  if (problems.length) {
    console.log(`\n${live ? 'CALIBRATION' : 'CALIBRATION REPLAY (RECORDED VERDICTS)'} GATE FAILED:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`\n${live ? 'Calibration' : 'Calibration replay (recorded verdicts)'} gate passed.`);
  }
}

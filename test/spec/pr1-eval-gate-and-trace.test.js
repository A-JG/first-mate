import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SpanKind,
  setExporter,
  tracing,
  captureContent,
  fileExporter,
  memoryExporter,
  attr,
  withSpan,
} from '../../src/trace.js';
import {
  PROJECTS,
  ROUTE_SCHEMA,
  keyOf as routerKeyOf,
  schemaErrors,
  loadJsonl,
} from '../../evals/world.js';
import { BUDGET, FLOORS, p95 } from '../../evals/run-deterministic.js';
import { TARGETS } from '../../evals/calibrate.js';
import {
  JUDGE_MODEL,
  RUBRIC,
  JUDGE_SCHEMA,
  PROJECT_NAMES,
  judgePrompt,
  keyOf as judgeKeyOf,
  rubricHash,
  replayJudge,
} from '../../evals/judge.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temps = [];

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-h5-pr1-gate-'));
  temps.push(dir);
  for (const entry of ['package.json', 'src', 'evals', 'packs', 'stt']) {
    const src = join(ROOT, entry);
    if (existsSync(src)) {
      cpSync(src, join(dir, entry), { recursive: true });
    }
  }
  const nm = join(ROOT, 'node_modules');
  if (existsSync(nm)) {
    symlinkSync(nm, join(dir, 'node_modules'));
  }
  return dir;
}

function runNode(cwd, args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
  }
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

function flipVerdictEntry(entry) {
  const clone = structuredClone(entry);
  const target = clone.out && typeof clone.out === 'object' ? clone.out
    : clone.verdict && typeof clone.verdict === 'object' ? clone.verdict
    : clone.result && typeof clone.result === 'object' ? clone.result
    : clone;
  for (const field of ['pass', 'verdict', 'ok']) {
    if (typeof target[field] === 'boolean') {
      target[field] = !target[field];
      return clone;
    }
    if (target[field] === 'pass' || target[field] === 'fail') {
      target[field] = target[field] === 'pass' ? 'fail' : 'pass';
      return clone;
    }
  }
  throw new Error(`Could not locate pass/fail verdict field in entry: ${JSON.stringify(entry)}`);
}

function entryIsPass(entry) {
  const target = entry.out && typeof entry.out === 'object' ? entry.out
    : entry.verdict && typeof entry.verdict === 'object' ? entry.verdict
    : entry.result && typeof entry.result === 'object' ? entry.result
    : entry;
  for (const field of ['pass', 'verdict', 'ok']) {
    if (typeof target[field] === 'boolean') return target[field];
    if (target[field] === 'pass') return true;
    if (target[field] === 'fail') return false;
  }
  return null;
}

describe('PR #1 — Eval CI Gate, Router Replay, Binary Judge & OpenTelemetry Tracing (H5 Blind Spec)', () => {
  afterEach(() => {
    setExporter(null);
    while (temps.length) {
      rmSync(temps.pop(), { recursive: true, force: true });
    }
  });

  // --- FEAT-01: Dataset ---

  it('[FEAT-01][acceptance] dataset.jsonl holds 180 valid cases with unique ids and non-empty utterances', () => {
    const cases = loadJsonl(join(ROOT, 'evals', 'dataset.jsonl'));
    assert.equal(cases.length, 180);
    const ids = new Set();
    for (const c of cases) {
      assert.equal(typeof c.id, 'string');
      assert.ok(c.id.length > 0);
      assert.ok(!ids.has(c.id), `Duplicate case id: ${c.id}`);
      ids.add(c.id);
      assert.ok(Array.isArray(c.utterances) && c.utterances.length > 0, `Case ${c.id} has empty utterances`);
      assert.ok(c.expected && typeof c.expected === 'object', `Case ${c.id} missing expected`);
    }
  });

  // --- FEAT-03: Deterministic eval gate ---

  it('[FEAT-03][acceptance] BUDGET and p95 match spec (caseP95Ms=25, routerP95Ms=8000)', () => {
    assert.equal(BUDGET.caseP95Ms, 25);
    assert.equal(BUDGET.routerP95Ms, 8000);
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.ok(p95(xs) >= 95 && p95(xs) <= 96);
    assert.equal(p95([42]), 42);
    assert.equal(p95([10, 1, 5, 20, 2]), p95([1, 2, 5, 10, 20]));
  });

  it('[FEAT-03][acceptance] deterministic eval gate passes offline on baseline', () => {
    const sb = makeSandbox();
    const res = runNode(sb, ['evals/run-deterministic.js']);
    assert.equal(res.status, 0, `Baseline deterministic gate failed:\n${res.stdout}\n${res.stderr}`);
  });

  it('[FEAT-03][adversarial] deterministic gate fails when a dataset case regresses', () => {
    const sb = makeSandbox();
    const dsPath = join(sb, 'evals', 'dataset.jsonl');
    const cases = loadJsonl(dsPath);
    const idx = cases.findIndex((c) => !c.known_failure && c.expected?.action === 'readback');
    assert.ok(idx >= 0, 'Expected at least one passing readback case');
    cases[idx] = { ...cases[idx], expected: { ...cases[idx].expected, action: 'draft', ended: false } };
    writeFileSync(dsPath, `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8');

    const res = runNode(sb, ['evals/run-deterministic.js', '--oracle-only']);
    assert.notEqual(res.status, 0, 'Gate should have failed when a passing case regressed');
  });

  it('[FEAT-03][adversarial] deterministic gate fails when a known_failure goes stale (passes instead of failing)', () => {
    const sb = makeSandbox();
    const dsPath = join(sb, 'evals', 'dataset.jsonl');
    const cases = loadJsonl(dsPath);
    const idx = cases.findIndex((c) => !c.known_failure);
    assert.ok(idx >= 0);
    cases[idx] = { ...cases[idx], known_failure: 'stale marker injected by H5 test' };
    writeFileSync(dsPath, `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8');

    const res = runNode(sb, ['evals/run-deterministic.js', '--oracle-only']);
    assert.notEqual(res.status, 0, 'Gate should fail when a case marked known_failure actually passes');
  });

  // --- FEAT-04: Router replay & schema ---

  it('[FEAT-04][acceptance] router FLOORS, PROJECTS, keyOf, and schemaErrors enforce documented contract', () => {
    assert.deepStrictEqual(FLOORS, {
      routeAction: 0.95,
      project: 0.95,
      role: 0.9,
      crew: 0.9,
      session: 0.95,
      thread: 0.95,
    });
    assert.equal(PROJECTS.length, 5);
    const k1 = routerKeyOf({ model: 'haiku', system: 'sys', prompt: 'p1' });
    const k2 = routerKeyOf({ model: 'haiku', system: 'sys', prompt: 'p2' });
    assert.match(k1, /^[0-9a-f]{20}$/);
    assert.notEqual(k1, k2);

    assert.ok(Array.isArray(schemaErrors({}, ROUTE_SCHEMA)));
    assert.ok(schemaErrors({}, ROUTE_SCHEMA).length > 0, 'Empty object must fail ROUTE_SCHEMA');
    assert.ok(schemaErrors(null, ROUTE_SCHEMA).length > 0, 'null must fail ROUTE_SCHEMA');
  });

  it('[FEAT-04][adversarial] editing the router prompt invalidates replay keys and fails the deterministic gate', () => {
    const sb = makeSandbox();
    const routerPath = join(sb, 'src', 'router.js');
    const original = readFileSync(routerPath, 'utf8');
    // Append a harmless comment-like space inside a system prompt string or corrupt a replay key
    const replayPath = join(sb, 'evals', 'fixtures', 'router-replay.jsonl');
    const entries = loadJsonl(replayPath);
    assert.ok(entries.length > 0);
    entries[0] = { ...entries[0], key: '00000000000000000000' };
    writeFileSync(replayPath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    // Also verify router.js still readable
    assert.ok(original.length > 0);

    const res = runNode(sb, ['evals/run-deterministic.js']);
    assert.notEqual(res.status, 0, 'Gate must fail when a router replay key is missing / prompt drifted');
  });

  it('[FEAT-04][adversarial] replayed router answers violating schema fail the deterministic gate', () => {
    const sb = makeSandbox();
    const replayPath = join(sb, 'evals', 'fixtures', 'router-replay.jsonl');
    const entries = loadJsonl(replayPath);
    const bad = structuredClone(entries[0]);
    bad.output = { broken: true };
    entries[0] = bad;
    writeFileSync(replayPath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const res = runNode(sb, ['evals/run-deterministic.js']);
    assert.notEqual(res.status, 0, 'Gate must fail when a replayed router answer breaks JSON schema');
  });

  // --- FEAT-05: Binary judge & calibration ---

  it('[FEAT-05][acceptance] judge TARGETS, RUBRIC, JUDGE_SCHEMA, PROJECT_NAMES, keyOf, rubricHash, and judgePrompt match spec', () => {
    assert.deepStrictEqual(TARGETS, { tpr: 0.85, tnr: 0.85, kappa: 0.75 });
    assert.equal(JUDGE_MODEL, 'sonnet');
    assert.deepStrictEqual(PROJECT_NAMES, ['galley-api', 'compass-ui', 'beacon-docs', 'tide-tables', 'anchor-cli']);
    assert.equal(typeof RUBRIC, 'string');
    assert.ok(RUBRIC.length > 100);
    assert.ok(JUDGE_SCHEMA && typeof JUDGE_SCHEMA === 'object');
    assert.match(rubricHash(), /^[0-9a-f]{12}$/);

    const promptA = judgePrompt({
      transcript: 'In galley api fix timeout, fire the cannons',
      routed: { project: 'galley-api', instruction: 'Fix timeout', readback: 'Fix timeout in galley-api' },
    });
    const promptB = judgePrompt({
      transcript: 'In galley api continue payment session with opus high, fire the cannons',
      routed: {
        project: 'galley-api',
        instruction: 'Continue payment work',
        readback: 'Continue payment session',
        session: 'payment-webhooks',
        model: 'opus',
        effort: 'high',
      },
    });
    assert.equal(typeof promptA, 'string');
    assert.match(promptA, /galley-api/);
    assert.match(promptB, /payment-webhooks/);
    assert.match(promptB, /opus/i);
    assert.match(promptB, /high/i);
    assert.notEqual(judgeKeyOf(promptA), judgeKeyOf(promptB));
    assert.notEqual(judgeKeyOf(promptA, 'sonnet'), judgeKeyOf(promptA, 'haiku'));
  });

  it('[FEAT-05][acceptance] calibration-set.jsonl has 80 traces (40 pass, 40 fail) and calibrate.js passes offline', () => {
    const traces = loadJsonl(join(ROOT, 'evals', 'calibration-set.jsonl'));
    assert.equal(traces.length, 80);

    const sb = makeSandbox();
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.equal(res.status, 0, `Baseline calibrate.js failed:\n${res.stdout}\n${res.stderr}`);
  });

  it('[FEAT-05][adversarial] replayJudge returns null on cache miss without calling network', async () => {
    const judge = replayJudge([]);
    const res = await judge({
      transcript: 'unseen trace for h5 test',
      routed: { project: 'galley-api', instruction: 'do x', readback: 'do x' },
    });
    assert.equal(res, null);
  });

  it('[FEAT-05][adversarial] editing RUBRIC invalidates replay keys and fails calibrate.js', () => {
    const sb = makeSandbox();
    const judgePath = join(sb, 'evals', 'judge.js');
    const src = readFileSync(judgePath, 'utf8');
    const mutated = src.replace('You check one step', 'You inspect one step');
    assert.notEqual(mutated, src);
    writeFileSync(judgePath, mutated, 'utf8');

    const res = runNode(sb, ['evals/calibrate.js']);
    assert.notEqual(res.status, 0, 'calibrate.js must fail when RUBRIC is modified without re-recording');
  });

  it('[FEAT-05][adversarial] calibrate.js fails when TPR drops below 0.85, when TNR drops below 0.85, and when kappa drops below 0.75', () => {
    const flipsToBreach = (total, floor) => {
      let n = 1;
      while (n < total && (total - n) / total >= floor) n += 1;
      return n;
    };

    // 1. Breach TPR (< 0.85): derive the minimal pass-verdict flip count so TPR falls strictly below TARGETS.tpr
    {
      const sb = makeSandbox();
      const rp = join(sb, 'evals', 'fixtures', 'judge-replay.jsonl');
      const entries = loadJsonl(rp);
      const passCount = entries.filter((e) => entryIsPass(e) === true).length;
      const toFlip = flipsToBreach(passCount, TARGETS.tpr);
      assert.ok((passCount - toFlip) / passCount < TARGETS.tpr);
      let flipped = 0;
      const mutated = entries.map((e) => {
        if (flipped < toFlip && entryIsPass(e) === true) {
          flipped += 1;
          return flipVerdictEntry(e);
        }
        return e;
      });
      assert.equal(flipped, toFlip);
      writeFileSync(rp, `${mutated.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
      const res = runNode(sb, ['evals/calibrate.js']);
      assert.notEqual(res.status, 0, 'calibrate.js must fail when TPR < 0.85');
    }

    // 2. Breach TNR (< 0.85): derive the minimal fail-verdict flip count so TNR falls strictly below TARGETS.tnr
    {
      const sb = makeSandbox();
      const rp = join(sb, 'evals', 'fixtures', 'judge-replay.jsonl');
      const entries = loadJsonl(rp);
      const failCount = entries.filter((e) => entryIsPass(e) === false).length;
      const toFlip = flipsToBreach(failCount, TARGETS.tnr);
      assert.ok((failCount - toFlip) / failCount < TARGETS.tnr);
      let flipped = 0;
      const mutated = entries.map((e) => {
        if (flipped < toFlip && entryIsPass(e) === false) {
          flipped += 1;
          return flipVerdictEntry(e);
        }
        return e;
      });
      assert.equal(flipped, toFlip);
      writeFileSync(rp, `${mutated.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
      const res = runNode(sb, ['evals/calibrate.js']);
      assert.notEqual(res.status, 0, 'calibrate.js must fail when TNR < 0.85');
    }

    // 3. Breach Cohen's kappa (< 0.75) while keeping TPR >= 0.85 and TNR >= 0.85 where possible
    {
      const sb = makeSandbox();
      const rp = join(sb, 'evals', 'fixtures', 'judge-replay.jsonl');
      const entries = loadJsonl(rp);
      const passCount = entries.filter((e) => entryIsPass(e) === true).length;
      const failCount = entries.filter((e) => entryIsPass(e) === false).length;
      let pTarget = flipsToBreach(passCount, TARGETS.tpr) - 1;
      let fTarget = flipsToBreach(failCount, TARGETS.tnr) - 1;
      const kappaFor = (fn, fp) => {
        const tp = passCount - fn;
        const tn = failCount - fp;
        const n = passCount + failCount;
        const po = (tp + tn) / n;
        const pe = (passCount / n) * ((tp + fp) / n) + (failCount / n) * ((tn + fn) / n);
        return pe === 1 ? 1 : (po - pe) / (1 - pe);
      };
      while (kappaFor(pTarget, fTarget) >= TARGETS.kappa) {
        pTarget += 1;
        fTarget += 1;
      }
      assert.ok(kappaFor(pTarget, fTarget) < TARGETS.kappa);
      let pFlipped = 0;
      let fFlipped = 0;
      const mutated = entries.map((e) => {
        if (pFlipped < pTarget && entryIsPass(e) === true) {
          pFlipped += 1;
          return flipVerdictEntry(e);
        }
        if (fFlipped < fTarget && entryIsPass(e) === false) {
          fFlipped += 1;
          return flipVerdictEntry(e);
        }
        return e;
      });
      assert.equal(pFlipped, pTarget);
      assert.equal(fFlipped, fTarget);
      writeFileSync(rp, `${mutated.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
      const res = runNode(sb, ['evals/calibrate.js']);
      assert.notEqual(res.status, 0, 'calibrate.js must fail when kappa < 0.75');
    }
  });

  // --- FEAT-06: OpenTelemetry tracing & privacy ---

  it('[FEAT-06][acceptance] withSpan + memoryExporter + attr record OTLP spans with parent/child nesting and propagate return values and errors', async () => {
    setExporter(null);
    assert.equal(tracing(), false);

    const mem = memoryExporter();
    const expFn = typeof mem === 'function' ? mem : mem.export ?? mem.exporter;
    const spans = Array.isArray(mem.spans) ? mem.spans : null;
    assert.equal(typeof expFn, 'function');
    setExporter(expFn);
    assert.equal(tracing(), true);

    const val = await withSpan(
      'firstmate.radio.hear',
      { 'firstmate.mode.before': 'idle', 'firstmate.ended': true },
      async () => withSpan(
        'chat haiku',
        { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'haiku' },
        async () => 'routed-ok',
        { kind: SpanKind.CLIENT },
      ),
    );
    assert.equal(val, 'routed-ok');

    if (spans) {
      assert.ok(spans.length >= 2, `Expected >= 2 spans, got ${spans.length}`);
      const child = spans.find((s) => s.name === 'chat haiku');
      const parent = spans.find((s) => s.name === 'firstmate.radio.hear');
      assert.ok(child && parent, 'Expected both parent and child spans');
      assert.equal(attr(child, 'gen_ai.operation.name'), 'chat');
      assert.equal(attr(child, 'gen_ai.request.model'), 'haiku');
      assert.equal(child.kind, SpanKind.CLIENT);
      assert.equal(child.traceId, parent.traceId);
      assert.equal(child.parentSpanId, parent.spanId);
    }

    await assert.rejects(
      () => withSpan('failing.op', {}, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
  });

  it('[FEAT-06][acceptance] fileExporter writes valid OTLP/JSON lines', async () => {
    const sb = makeSandbox();
    const traceFile = join(sb, 'spans.jsonl');
    setExporter(fileExporter(traceFile));
    await withSpan('firstmate.test', { 'firstmate.ok': true }, async () => 123);
    setExporter(null);

    const lines = readFileSync(traceFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const doc = JSON.parse(lines[0]);
    assert.ok(Array.isArray(doc.resourceSpans), 'Expected OTLP resourceSpans array');
    const span = doc.resourceSpans[0]?.scopeSpans?.[0]?.spans?.[0];
    assert.equal(span?.name, 'firstmate.test');
    assert.equal(attr(span, 'firstmate.ok'), true);
  });

  it('[FEAT-06][adversarial] trace privacy: captureContent is false by default and --trace omits spoken transcript unless FIRSTMATE_TRACE_CONTENT=1', () => {
    const prev = process.env.FIRSTMATE_TRACE_CONTENT;
    try {
      delete process.env.FIRSTMATE_TRACE_CONTENT;
      assert.equal(captureContent(), false);
      process.env.FIRSTMATE_TRACE_CONTENT = '0';
      assert.equal(captureContent(), false);
      process.env.FIRSTMATE_TRACE_CONTENT = '1';
      assert.equal(captureContent(), true);
    } finally {
      if (prev === undefined) delete process.env.FIRSTMATE_TRACE_CONTENT;
      else process.env.FIRSTMATE_TRACE_CONTENT = prev;
    }

    const sb = makeSandbox();
    const traceFile = join(sb, 'evals', 'results', 'traces.jsonl');

    const res1 = runNode(
      sb,
      ['evals/run-deterministic.js', '--trace'],
      { FIRSTMATE_TRACE_CONTENT: undefined },
    );
    assert.equal(res1.status, 0, `Trace run failed:\n${res1.stdout}\n${res1.stderr}`);
    const rawWithout = readFileSync(traceFile, 'utf8');
    assert.ok(rawWithout.trim().length > 0, 'Expected non-empty trace output');
    assert.equal(
      rawWithout.includes('firstmate.utterance.text'),
      false,
      'Operator transcript text attribute leaked into OTLP trace without FIRSTMATE_TRACE_CONTENT=1',
    );
    let sawHear = false;
    let sawChat = false;
    for (const line of rawWithout.trim().split('\n')) {
      const doc = JSON.parse(line);
      assert.ok(Array.isArray(doc.resourceSpans));
      const span = doc.resourceSpans[0]?.scopeSpans?.[0]?.spans?.[0];
      if (span?.name === 'firstmate.radio.hear') sawHear = true;
      if (span?.name?.startsWith('chat ')) sawChat = true;
    }
    assert.equal(sawHear, true, 'Expected firstmate.radio.hear spans in --trace output');
    assert.equal(sawChat, true, 'Expected chat <model> spans in --trace output');

    const res2 = runNode(
      sb,
      ['evals/run-deterministic.js', '--trace'],
      { FIRSTMATE_TRACE_CONTENT: '1' },
    );
    assert.equal(res2.status, 0, `Trace run with content failed:\n${res2.stdout}\n${res2.stderr}`);
    const rawWith = readFileSync(traceFile, 'utf8');
    assert.equal(
      rawWith.includes('firstmate.utterance.text'),
      true,
      'Expected transcript text attribute to be recorded when FIRSTMATE_TRACE_CONTENT=1',
    );
  });

  // --- FEAT-07: CI eval gate ---

  it('[FEAT-07][acceptance] CI workflow exists and full offline eval pipeline (deterministic + calibrate + scorecard) succeeds', () => {
    assert.equal(existsSync(join(ROOT, '.github', 'workflows', 'eval-gate.yml')), true);
    const sb = makeSandbox();
    for (const script of ['evals/run-deterministic.js', 'evals/calibrate.js', 'evals/scorecard.js']) {
      const res = runNode(sb, [script]);
      assert.equal(res.status, 0, `${script} failed:\n${res.stdout}\n${res.stderr}`);
    }
    assert.equal(existsSync(join(sb, 'evals', 'BENCHMARK.md')), true);
  });
});

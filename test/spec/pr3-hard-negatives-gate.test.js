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

import { loadJsonl } from '../../evals/world.js';
import {
  RUBRIC,
  ROLES,
  judgePrompt,
  keyOf,
  rubricHash,
  replayJudge,
} from '../../evals/judge.js';
import { TARGETS } from '../../evals/calibrate.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temps = [];

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-h5-pr3-hardneg-'));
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

function runNode(cwd, args) {
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd,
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

function traceIsPass(trace) {
  for (const field of ['label', 'expected', 'pass', 'verdict', 'truth']) {
    const v = trace[field];
    if (typeof v === 'boolean') return v;
    if (v === 'pass') return true;
    if (v === 'fail') return false;
  }
  throw new Error(`Could not determine pass/fail label on trace: ${JSON.stringify(trace)}`);
}

function entryKey(entry) {
  if (typeof entry.key === 'string') return entry.key;
  for (const v of Object.values(entry)) {
    if (typeof v === 'string' && /^[0-9a-f]{20}$/.test(v)) return v;
  }
  return null;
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
  throw new Error(`Could not locate pass/fail field in replay entry: ${JSON.stringify(entry)}`);
}

function mutateHardNegativeReplays(sandbox, { flipPass = 0, flipFail = 0, dropCount = 0 } = {}) {
  const hardTraces = loadJsonl(join(sandbox, 'evals', 'hard-negatives.jsonl'));
  const hardKeysPass = new Set();
  const hardKeysFail = new Set();
  for (const t of hardTraces) {
    const k = keyOf(judgePrompt(t), 'sonnet');
    if (traceIsPass(t)) hardKeysPass.add(k);
    else hardKeysFail.add(k);
  }

  const replayPath = join(sandbox, 'evals', 'fixtures', 'judge-replay.jsonl');
  const entries = loadJsonl(replayPath);
  let pFlipped = 0;
  let fFlipped = 0;
  let dropped = 0;
  const out = [];
  for (const e of entries) {
    const k = entryKey(e);
    if (dropped < dropCount && (hardKeysPass.has(k) || hardKeysFail.has(k))) {
      dropped += 1;
      continue;
    }
    if (pFlipped < flipPass && hardKeysPass.has(k)) {
      pFlipped += 1;
      out.push(flipVerdictEntry(e));
      continue;
    }
    if (fFlipped < flipFail && hardKeysFail.has(k)) {
      fFlipped += 1;
      out.push(flipVerdictEntry(e));
      continue;
    }
    out.push(e);
  }
  assert.equal(pFlipped, flipPass, `Expected to flip ${flipPass} hard-negative pass entries, flipped ${pFlipped}`);
  assert.equal(fFlipped, flipFail, `Expected to flip ${flipFail} hard-negative fail entries, flipped ${fFlipped}`);
  assert.equal(dropped, dropCount, `Expected to drop ${dropCount} hard-negative entries, dropped ${dropped}`);
  writeFileSync(replayPath, `${out.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

describe('PR #3 — Hard-Negative Judge Calibration Split & Independent Gate (H5 Blind Spec)', () => {
  afterEach(() => {
    while (temps.length) {
      rmSync(temps.pop(), { recursive: true, force: true });
    }
  });

  it('[FEAT-12][acceptance] hard-negatives.jsonl has 39 traces (16 pass, 23 fail) and combines with calibration-set.jsonl to 119 unique traces', () => {
    const base = loadJsonl(join(ROOT, 'evals', 'calibration-set.jsonl'));
    const hard = loadJsonl(join(ROOT, 'evals', 'hard-negatives.jsonl'));
    assert.equal(base.length, 80);
    assert.equal(hard.length, 39);

    const passCount = hard.filter((t) => traceIsPass(t)).length;
    const failCount = hard.length - passCount;
    assert.equal(passCount, 16, `Expected 16 hard-negative passes, got ${passCount}`);
    assert.equal(failCount, 23, `Expected 23 hard-negative fails, got ${failCount}`);

    const allIds = new Set([...base, ...hard].map((t) => t.id));
    assert.equal(allIds.size, 119, 'Expected 119 unique trace IDs across calibration-set and hard-negatives');
  });

  it('[FEAT-12][acceptance] judge exports ROLES, includes crew-trade rule in RUBRIC, and includes role context in judgePrompt', () => {
    assert.ok(ROLES && typeof ROLES === 'object');
    assert.ok(
      /trade|crew|role/i.test(RUBRIC),
      'RUBRIC must include the crew-trade fitness rule added on PR #3',
    );
    assert.deepStrictEqual(TARGETS, { tpr: 0.85, tnr: 0.85, kappa: 0.75 });
    assert.match(rubricHash(), /^[0-9a-f]{12}$/);

    const prompt = judgePrompt({
      transcript: 'In galley api fix the crash in login, fire the cannons',
      routed: {
        project: 'galley-api',
        role: 'write',
        instruction: 'Fix the crash in login',
        readback: 'Fix the login crash in galley-api',
      },
    });
    assert.match(prompt, /crew trade:\s*write\b/i, 'judgePrompt must expose the routed crew trade/role');
  });

  it('[FEAT-12][acceptance] package.json defines eval:calibrate:record:missing and baseline calibrate.js passes offline', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(typeof pkg.scripts['eval:calibrate:record:missing'], 'string');
    assert.match(pkg.scripts['eval:calibrate:record:missing'], /--record-missing/);

    const sb = makeSandbox();
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.equal(res.status, 0, `PR #3 baseline calibrate.js failed:\n${res.stdout}\n${res.stderr}`);
  });

  it('[FEAT-12][adversarial] hard split fails the gate on its own when hard TNR drops below 0.85 even though overall TPR/TNR/kappa remain well above targets', () => {
    // Flip 4 of 23 hard-negative fails -> hard TNR = 19/23 = 0.826 (< 0.85)
    // Overall: TP=56/56 (1.00), TN=59/63 (0.937 >= 0.85), overall kappa ~0.93 (>= 0.75)
    const sb = makeSandbox();
    mutateHardNegativeReplays(sb, { flipFail: 4 });
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.notEqual(
      res.status,
      0,
      'calibrate.js must fail when hard-negative TNR < 0.85 even when overall metrics pass',
    );
  });

  it('[FEAT-12][adversarial] hard split fails the gate on its own when hard TPR drops below 0.85 even though overall TPR/TNR/kappa remain well above targets', () => {
    // Flip 3 of 16 hard-negative passes -> hard TPR = 13/16 = 0.8125 (< 0.85)
    // Overall: TP=53/56 (0.946 >= 0.85), TN=63/63 (1.00), overall kappa ~0.95 (>= 0.75)
    const sb = makeSandbox();
    mutateHardNegativeReplays(sb, { flipPass: 3 });
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.notEqual(
      res.status,
      0,
      'calibrate.js must fail when hard-negative TPR < 0.85 even when overall metrics pass',
    );
  });

  it('[FEAT-12][adversarial] hard split fails the gate on its own when hard Cohen kappa drops below 0.75 while hard TPR >= 0.85, hard TNR >= 0.85, and overall metrics all pass', () => {
    // Flip 2 hard passes + 3 hard fails:
    // Hard TPR = 14/16 = 0.875 (>= 0.85), Hard TNR = 20/23 = 0.8696 (>= 0.85),
    // Hard kappa = (34/39 - (17*16 + 22*23)/1521) / (1 - (17*16 + 22*23)/1521) = 0.7375 (< 0.75)!
    // Overall TPR = 54/56 = 0.964, TNR = 60/63 = 0.952, overall kappa ~0.916
    const sb = makeSandbox();
    mutateHardNegativeReplays(sb, { flipPass: 2, flipFail: 3 });
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.notEqual(
      res.status,
      0,
      'calibrate.js must fail when hard-negative Cohen kappa < 0.75 even when hard TPR/TNR and overall metrics pass',
    );
  });

  it('[FEAT-12][adversarial] dropping a single hard-negative replay entry or editing RUBRIC fails calibrate.js offline', async () => {
    const sbDrop = makeSandbox();
    mutateHardNegativeReplays(sbDrop, { dropCount: 1 });
    const resDrop = runNode(sbDrop, ['evals/calibrate.js']);
    assert.notEqual(resDrop.status, 0, 'Missing hard-negative replay verdict must fail calibrate.js');

    const sbRubric = makeSandbox();
    const judgePath = join(sbRubric, 'evals', 'judge.js');
    const src = readFileSync(judgePath, 'utf8');
    const mutated = src.replace('You check one step', 'You audit one step');
    assert.notEqual(mutated, src);
    writeFileSync(judgePath, mutated, 'utf8');
    const resRubric = runNode(sbRubric, ['evals/calibrate.js']);
    assert.notEqual(resRubric.status, 0, 'Editing RUBRIC without re-recording must fail calibrate.js');

    const judge = replayJudge([]);
    const miss = await judge({
      transcript: 'hard negative miss',
      routed: { project: 'galley-api', role: 'fix', instruction: 'x', readback: 'x' },
    });
    assert.equal(miss, null, 'replayJudge must return null on cache miss without calling network');
  });
});

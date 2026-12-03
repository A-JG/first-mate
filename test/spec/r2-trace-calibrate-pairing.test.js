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
  fileExporter,
  memoryExporter,
  attr,
  withSpan,
} from '../../src/trace.js';
import { makeRouter, makeSorter } from '../../src/router.js';
import { Pairing } from '../../src/net.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temps = [];

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-h5-r2-'));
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

function installMemoryExporter() {
  const mem = memoryExporter();
  const expFn = typeof mem === 'function' ? mem : mem.export ?? mem.exporter;
  const spans = Array.isArray(mem.spans) ? mem.spans : [];
  setExporter(expFn);
  return spans;
}

function withTraceContentEnv(value, fn) {
  const prev = process.env.FIRSTMATE_TRACE_CONTENT;
  if (value === undefined) delete process.env.FIRSTMATE_TRACE_CONTENT;
  else process.env.FIRSTMATE_TRACE_CONTENT = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.FIRSTMATE_TRACE_CONTENT;
      else process.env.FIRSTMATE_TRACE_CONTENT = prev;
    });
}

function issuePairingCode(pairing) {
  const raw =
    typeof pairing.issue === 'function'
      ? pairing.issue()
      : typeof pairing.create === 'function'
        ? pairing.create()
        : typeof pairing.generate === 'function'
          ? pairing.generate()
          : pairing.start();
  const code = typeof raw === 'string' ? raw : raw?.code;
  assert.match(String(code), /^\d{6}$/, `Expected 6-digit pairing code, got: ${JSON.stringify(raw)}`);
  return String(code);
}

describe('PO Rulings R12, R13 & R14 (Pairing) — Trace Error Privacy, Calibrate Hard-Negatives Guard & Pairing.redeem (H5 Blind Spec)', () => {
  afterEach(() => {
    setExporter(null);
    while (temps.length) {
      rmSync(temps.pop(), { recursive: true, force: true });
    }
  });

  // =========================================================================
  // R12: Error spans carry error type only without FIRSTMATE_TRACE_CONTENT=1
  // =========================================================================

  it('[R12][acceptance] withSpan records error.type without leaking error messages when FIRSTMATE_TRACE_CONTENT is unset', async () => {
    await withTraceContentEnv(undefined, async () => {
      const spans = installMemoryExporter();
      const secret = 'hunter2';

      const customErr = Object.assign(new Error(`Model answered in prose: ${secret}`), {
        name: 'RouterProseError',
      });

      for (const err of [
        new SyntaxError(`Unexpected token h in "${secret}"`),
        new TypeError(`Bad router output containing ${secret}`),
        customErr,
      ]) {
        await assert.rejects(
          () =>
            withSpan(
              'chat haiku',
              { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'haiku' },
              async () => {
                throw err;
              },
              { kind: SpanKind.CLIENT },
            ),
          (caught) => caught === err,
        );
      }

      assert.equal(spans.length, 3);
      const expectedTypes = ['SyntaxError', 'TypeError', 'RouterProseError'];
      for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i];
        const raw = JSON.stringify(span);
        assert.equal(
          raw.includes(secret),
          false,
          `Error message / secret "${secret}" leaked into span without FIRSTMATE_TRACE_CONTENT=1: ${raw}`,
        );
        assert.equal(
          attr(span, 'error.type'),
          expectedTypes[i],
          `Expected error.type=${expectedTypes[i]}, got ${JSON.stringify(attr(span, 'error.type'))} on ${raw}`,
        );
        if (span.status && typeof span.status.message === 'string') {
          assert.equal(
            span.status.message.includes(secret),
            false,
            `span.status.message leaked error text: ${span.status.message}`,
          );
          assert.equal(
            span.status.message.includes('Unexpected token'),
            false,
            `span.status.message leaked error message: ${span.status.message}`,
          );
        }
      }
    });
  });

  it('[R12][adversarial] fileExporter OTLP/JSON output omits error message text when FIRSTMATE_TRACE_CONTENT is unset or "0"', async () => {
    for (const envVal of [undefined, '0']) {
      await withTraceContentEnv(envVal, async () => {
        const sb = makeSandbox();
        const traceFile = join(sb, 'error-spans.jsonl');
        setExporter(fileExporter(traceFile));

        await assert.rejects(
          () =>
            withSpan('chat haiku', { 'gen_ai.operation.name': 'chat' }, async () => {
              throw new Error('Router prose output: Please tell the captain hunter2');
            }),
          /hunter2/,
        );
        setExporter(null);

        const raw = readFileSync(traceFile, 'utf8');
        assert.ok(raw.trim().length > 0, 'Expected span written to trace file');
        assert.equal(
          raw.includes('hunter2'),
          false,
          `OTLP trace file leaked error message ("hunter2") when FIRSTMATE_TRACE_CONTENT=${String(envVal)}: ${raw}`,
        );
        assert.equal(
          raw.includes('Router prose output'),
          false,
          `OTLP trace file leaked error message text when FIRSTMATE_TRACE_CONTENT=${String(envVal)}: ${raw}`,
        );
        const doc = JSON.parse(raw.trim().split('\n')[0]);
        const span = doc.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
        assert.equal(attr(span, 'error.type'), 'Error');
      });
    }
  });

  it('[R12][adversarial] router answering in prose containing "hunter2" leaks no prose or error message into trace spans without FIRSTMATE_TRACE_CONTENT=1', async () => {
    await withTraceContentEnv(undefined, async () => {
      const sb = makeSandbox();
      const traceFile = join(sb, 'router-error.jsonl');
      const fileExp = fileExporter(traceFile);
      const mem = memoryExporter();
      const memFn = typeof mem === 'function' ? mem : mem.export ?? mem.exporter;
      const collected = mem.spans;
      setExporter((doc) => {
        memFn(doc);
        fileExp(doc);
      });

      const proseError = new Error(
        'no structured output: Sure thing captain, the secret token is hunter2 in galley-api.',
      );
      const route = makeRouter(
        { routerModel: 'haiku', projectRoots: [] },
        { fix: 'fixing a bug', write: 'writing docs' },
        {
          ask: async () => {
            throw proseError;
          },
        },
      );

      let threw = false;
      try {
        await route({
          text: 'In galley api rotate the secret hunter2',
          projects: [{ name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' }],
          threads: [],
          sessions: [],
        });
      } catch {
        threw = true;
      }

      const sort = makeSorter(
        { routerModel: 'haiku' },
        {
          ask: async () => {
            throw new SyntaxError('Model answered in prose: I think you meant hunter2');
          },
        },
      );
      try {
        await sort({
          said: 'use hunter2 instead',
          report: 'Done.',
          heard: 'Done.',
          unheard: '',
          thread: { project: 'galley-api', title: 'rotate secret' },
        });
      } catch {
        // Error expected
      }

      setExporter(null);

      assert.equal(threw, true, 'Expected router to propagate error from failing ask');
      assert.ok(collected.length >= 2, `Expected spans from both router and sorter calls, got ${collected.length}`);
      const memJson = JSON.stringify(collected);
      assert.equal(
        memJson.includes('hunter2'),
        false,
        `Router/sorter spans leaked "hunter2" without FIRSTMATE_TRACE_CONTENT=1: ${memJson}`,
      );
      assert.equal(
        memJson.includes('no structured output'),
        false,
        `Router/sorter spans leaked error message without FIRSTMATE_TRACE_CONTENT=1: ${memJson}`,
      );

      if (existsSync(traceFile)) {
        const fileText = readFileSync(traceFile, 'utf8');
        assert.equal(
          fileText.includes('hunter2'),
          false,
          `Router/sorter OTLP trace file leaked "hunter2": ${fileText}`,
        );
      }

      const errSpans = collected.filter((s) => attr(s, 'error.type'));
      assert.ok(
        errSpans.length >= 2,
        `Expected error spans to record error.type, got spans: ${memJson}`,
      );
      assert.equal(attr(errSpans[0], 'error.type'), 'Error');
      assert.equal(attr(errSpans[1], 'error.type'), 'SyntaxError');
    });
  });

  // =========================================================================
  // R13: calibrate fails when evals/hard-negatives.jsonl is empty or missing
  // =========================================================================

  it('[R13][acceptance] calibrate passes offline when evals/hard-negatives.jsonl is intact', () => {
    const sb = makeSandbox();
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.equal(res.status, 0, `Baseline calibrate.js failed:\n${res.stdout}\n${res.stderr}`);
  });

  it('[R13][adversarial] calibrate fails when evals/hard-negatives.jsonl is missing', () => {
    const sb = makeSandbox();
    rmSync(join(sb, 'evals', 'hard-negatives.jsonl'));
    const res = runNode(sb, ['evals/calibrate.js']);
    assert.notEqual(
      res.status,
      0,
      `calibrate.js MUST fail when evals/hard-negatives.jsonl is missing:\n${res.stdout}\n${res.stderr}`,
    );
  });

  it('[R13][adversarial] calibrate fails when evals/hard-negatives.jsonl is empty (0 bytes) or whitespace-only', () => {
    for (const [label, content] of [
      ['empty', ''],
      ['whitespace-only', '   \n\n\t  \n'],
    ]) {
      const sb = makeSandbox();
      writeFileSync(join(sb, 'evals', 'hard-negatives.jsonl'), content, 'utf8');
      const res = runNode(sb, ['evals/calibrate.js']);
      assert.notEqual(
        res.status,
        0,
        `calibrate.js MUST fail when evals/hard-negatives.jsonl is ${label}:\n${res.stdout}\n${res.stderr}`,
      );
    }
  });

  // =========================================================================
  // R14 (Pairing): Pairing.redeem rejects non-strings and embedded junk
  // =========================================================================

  it('[R14][acceptance] Pairing.redeem accepts an exact issued 6-digit string once and rejects reuse', () => {
    const pairing = new Pairing();
    const code = issuePairingCode(pairing);

    const first = pairing.redeem(code);
    assert.equal(first, true, `Expected valid 6-digit string "${code}" to redeem successfully, got: ${JSON.stringify(first)}`);

    const second = pairing.redeem(code);
    assert.equal(second, false, `Expected already-redeemed code "${code}" to fail on reuse, got: ${JSON.stringify(second)}`);
  });

  it('[R14][adversarial] Pairing.redeem rejects array wrapping (["123456"]), interleaved letters ("1x2x3x4x5x6"), and coerced/malformed inputs', () => {
    // 1. Array containing the exact active code: Pairing.redeem([code]) (e.g. ['123456'])
    {
      const pairing = new Pairing();
      const code = issuePairingCode(pairing);
      const res = pairing.redeem([code]);
      assert.equal(
        res,
        false,
        `Pairing.redeem([${JSON.stringify(code)}]) MUST fail (array coercion vulnerability), got: ${JSON.stringify(res)}`,
      );
    }

    // 2. Active code with interleaved 'x' characters: e.g. '1x2x3x4x5x6'
    {
      const pairing = new Pairing();
      const code = issuePairingCode(pairing);
      const interleaved = code.split('').join('x');
      const res = pairing.redeem(interleaved);
      assert.equal(
        res,
        false,
        `Pairing.redeem(${JSON.stringify(interleaved)}) MUST fail (non-digit stripping vulnerability), got: ${JSON.stringify(res)}`,
      );
    }

    // 3. Literal R14 inputs and other coercion / malformed attempts (fresh pairing per input so 5-miss limit does not mask bugs)
    const makeCases = (code) => [
      ['123456'],
      '1x2x3x4x5x6',
      [code],
      code.split('').join('x'),
      [code, 'extra'],
      { toString: () => code },
      Number(code),
      `${code}x`,
      `x${code}`,
      `${code.slice(0, 3)}x${code.slice(3)}`,
      `${code}0`,
      code.slice(0, 5),
      null,
      undefined,
      '',
      {},
      [],
    ];
    const probe = new Pairing();
    const count = makeCases(issuePairingCode(probe)).length;
    for (let i = 0; i < count; i += 1) {
      const pairing = new Pairing();
      const code = issuePairingCode(pairing);
      const bad = makeCases(code)[i];
      const res = pairing.redeem(bad);
      assert.equal(
        res,
        false,
        `Pairing.redeem(${JSON.stringify(bad)}) MUST fail against active code "${code}", got: ${JSON.stringify(res)}`,
      );
    }
  });
});

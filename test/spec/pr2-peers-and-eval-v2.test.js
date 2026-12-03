import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

import { slug, peerUrl, call, slimEvent } from '../../src/peers.js';
import { loadJsonl, schemaErrors, ROUTE_SCHEMA } from '../../evals/world.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const temps = [];
const servers = [];

function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'fm-h5-pr2-eval-'));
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

async function startServer(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

describe('PR #2 — Peer Transport Helpers, Eval Round Two (180 Cases / 80 Cal) & Schema Drift (H5 Blind Spec)', () => {
  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop();
      await new Promise((r) => s.close(r));
    }
    while (temps.length) {
      rmSync(temps.pop(), { recursive: true, force: true });
    }
  });

  // --- FEAT-10: Peer link helpers ---

  it('[FEAT-10][acceptance] slug normalizes peer names and handles adversarial null/empty/punctuation inputs', () => {
    assert.equal(slug('My Laptop'), 'my-laptop');
    assert.equal(slug('  Work_Station 01!! '), 'work-station-01');
    assert.equal(slug(''), '');
    assert.equal(slug(null), '');
    assert.equal(slug(undefined), '');
    assert.equal(slug('---!!!---'), '');
  });

  it('[FEAT-10][acceptance] peerUrl normalizes hostnames and http URLs without trailing slashes', () => {
    const u1 = peerUrl('http://laptop:7373/');
    assert.equal(u1, 'http://laptop:7373');
    const u2 = peerUrl('http://100.64.0.10:7373');
    assert.equal(u2, 'http://100.64.0.10:7373');
    const u3 = peerUrl('laptop');
    assert.match(u3, /^https?:\/\/laptop(:\d+)?$/);
  });

  it('[FEAT-10][acceptance] call sends x-firstmate-token header and JSON body over HTTP to local loopback mock', async () => {
    let seenToken = null;
    let seenMethod = null;
    let seenPath = null;
    let seenBody = '';
    const url = await startServer((req, res) => {
      seenToken = req.headers['x-firstmate-token'];
      seenMethod = req.method;
      seenPath = req.url;
      req.on('data', (d) => { seenBody += d; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: 'laptop' }));
      });
    });

    const out = await call({ url, token: 'secret-peer-tok' }, 'POST', '/peer/info', {
      body: { ping: 1 },
      idleMs: 2000,
    });
    assert.equal(seenToken, 'secret-peer-tok');
    assert.equal(seenMethod, 'POST');
    assert.equal(seenPath, '/peer/info');
    assert.deepStrictEqual(JSON.parse(seenBody), { ping: 1 });
    assert.deepStrictEqual(out, { ok: true, name: 'laptop' });
  });

  it('[FEAT-10][acceptance] call streams NDJSON events in order via onLine callback', async () => {
    const url = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ seq: 1, type: 'activity', text: 'reading' })}\n`);
      res.write(`${JSON.stringify({ seq: 2, type: 'ping' })}\n`);
      res.end(`${JSON.stringify({ seq: 3, type: 'done', result: 'ok' })}\n`);
    });

    const seen = [];
    await call({ url, token: 'tok' }, 'POST', '/peer/turn', {
      body: { prompt: 'hi' },
      idleMs: 2000,
      onLine: (line) => seen.push(line),
    });
    assert.equal(seen.length, 3);
    assert.deepStrictEqual(
      seen.map((x) => (typeof x === 'string' ? JSON.parse(x).seq : x.seq)),
      [1, 2, 3],
    );
  });

  it('[FEAT-10][adversarial] call rejects on HTTP 401/403/500, idle timeout, and mid-stream connection drop', async () => {
    const urlAuth = await startServer((req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
    });
    await assert.rejects(() => call({ url: urlAuth, token: 'bad' }, 'GET', '/peer/info', { idleMs: 1000 }));

    const urlStall = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      // Never sends data or closes -> must hit idleMs
    });
    await assert.rejects(
      () => call({ url: urlStall, token: 'tok' }, 'POST', '/peer/turn', {
        body: {},
        idleMs: 120,
        onLine: () => {},
      }),
    );

    const urlDrop = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ seq: 1, type: 'activity' })}\n`);
      // Truncated/abruptly destroyed TCP connection
      setTimeout(() => res.destroy(), 20);
    });
    await assert.rejects(
      () => call({ url: urlDrop, token: 'tok' }, 'POST', '/peer/turn', {
        body: {},
        idleMs: 1000,
        onLine: () => {},
      }),
    );
  });

  it('[FEAT-10][adversarial] slimEvent handles malformed or empty messages without throwing', () => {
    for (const msg of [{}, { type: 'unknown' }, { type: 'assistant', message: {} }]) {
      assert.doesNotThrow(() => slimEvent(msg));
    }
  });

  // --- FEAT-01-V2 / FEAT-04-V2 / FEAT-05-V2: Eval Round Two ---

  it('[FEAT-01-V2][acceptance] dataset.jsonl has 180 unique cases, calibration-set.jsonl has 80 traces, and package.json includes eval:record:missing', () => {
    const cases = loadJsonl(join(ROOT, 'evals', 'dataset.jsonl'));
    assert.equal(cases.length, 180);
    const ids = new Set(cases.map((c) => c.id));
    assert.equal(ids.size, 180);

    const cal = loadJsonl(join(ROOT, 'evals', 'calibration-set.jsonl'));
    assert.equal(cal.length, 80);

    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.equal(typeof pkg.scripts['eval:record:missing'], 'string');
    assert.match(pkg.scripts['eval:record:missing'], /--record-missing/);
  });

  it('[FEAT-01-V2][acceptance] full deterministic gate and judge calibration pass offline on PR #2 baseline', () => {
    const sb = makeSandbox();
    const det = runNode(sb, ['evals/run-deterministic.js']);
    assert.equal(det.status, 0, `PR #2 deterministic gate failed:\n${det.stdout}\n${det.stderr}`);
    const cal = runNode(sb, ['evals/calibrate.js']);
    assert.equal(cal.status, 0, `PR #2 calibrate gate failed:\n${cal.stdout}\n${cal.stderr}`);
  });

  it('[FEAT-04-V2][acceptance] schema drift (extra unknown field in router replay) is tolerated without failing the gate, while missing/invalid fields fail', () => {
    // 1. Extra unknown field in a valid replayed answer -> gate still passes (counted as drift, not gated)
    const sbDrift = makeSandbox();
    const rpDrift = join(sbDrift, 'evals', 'fixtures', 'router-replay.jsonl');
    const entries = loadJsonl(rpDrift);
    assert.ok(entries.length > 0);
    const withDrift = structuredClone(entries[0]);
    withDrift.output.unexpected_extra_field = 'drift-test';
    entries[0] = withDrift;
    writeFileSync(rpDrift, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const resDrift = runNode(sbDrift, ['evals/run-deterministic.js']);
    assert.equal(
      resDrift.status,
      0,
      `Extra unknown field (schema drift) should be reported, not gate-failing:\n${resDrift.stdout}\n${resDrift.stderr}`,
    );

    // 2. Missing required field / invalid enum -> schemaErrors reports errors and gate fails
    assert.ok(schemaErrors({}, ROUTE_SCHEMA).length > 0);
    const sbBad = makeSandbox();
    const rpBad = join(sbBad, 'evals', 'fixtures', 'router-replay.jsonl');
    const badEntries = loadJsonl(rpBad);
    const broken = structuredClone(badEntries[0]);
    broken.output = { role: 'not_a_real_role' };
    badEntries[0] = broken;
    writeFileSync(rpBad, `${badEntries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const resBad = runNode(sbBad, ['evals/run-deterministic.js']);
    assert.notEqual(resBad.status, 0, 'Invalid/missing required router schema fields must still fail the gate');
  });
});

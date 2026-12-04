// Lightweight OpenTelemetry-shaped tracing, with no dependencies.
//
// Spans follow the OpenTelemetry data model and the GenAI semantic conventions
// (gen_ai.*), plus First Mate's own firstmate.* attributes. Each finished span
// is written as one OTLP/JSON document ({"resourceSpans": [...]}) per line, so
// an OpenTelemetry Collector can read the file with its otlpjsonfile receiver,
// and the evals can read the same spans from memory.
//
// Tracing is off until an exporter is set:
//   FIRSTMATE_TRACE=data/traces.jsonl npm start      (or "trace" in config.json)
// What the operator said is left out of spans unless FIRSTMATE_TRACE_CONTENT=1,
// in the spirit of OTel's opt-in capture of GenAI message content.
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export const SpanKind = { INTERNAL: 1, SERVER: 2, CLIENT: 3 };
const StatusCode = { UNSET: 0, OK: 1, ERROR: 2 };

const RESOURCE = [
  { key: 'service.name', value: { stringValue: 'first-mate' } },
  { key: 'service.version', value: { stringValue: '0.1.0' } },
];
const SCOPE = { name: 'first-mate', version: '0.1.0' };

const context = new AsyncLocalStorage();
let exporter = null;

// Wall-clock nanoseconds with monotonic precision.
const WALL0 = BigInt(Date.now()) * 1000000n;
const MONO0 = process.hrtime.bigint();
const nowNs = () => WALL0 + (process.hrtime.bigint() - MONO0);

const hex = (bytes) => randomBytes(bytes).toString('hex');

// (doc) => void, called with one OTLP/JSON document per finished span; null turns tracing off.
export function setExporter(fn) { exporter = fn; }
export const tracing = () => Boolean(exporter);
export const captureContent = () => process.env.FIRSTMATE_TRACE_CONTENT === '1';

export function fileExporter(path) {
  return (doc) => {
    try { appendFileSync(path, `${JSON.stringify(doc)}\n`); } catch { /* tracing must never break the radio */ }
  };
}

// Keeps finished spans in memory, flattened, for tests and evals.
export function memoryExporter() {
  const spans = [];
  const fn = (doc) => { for (const rs of doc.resourceSpans) for (const ss of rs.scopeSpans) spans.push(...ss.spans); };
  fn.spans = spans;
  return fn;
}

function encode(value) {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  return { stringValue: String(value) };
}

// Reads an attribute back out of an exported span (for tests and evals).
export function attr(span, key) {
  const a = span.attributes.find((x) => x.key === key);
  if (!a) return undefined;
  const v = a.value;
  if ('intValue' in v) return Number(v.intValue);
  if ('arrayValue' in v) return v.arrayValue.values.map((x) => Object.values(x)[0]);
  return Object.values(v)[0];
}

class Span {
  constructor(name, kind, attributes, parent) {
    this.name = name;
    this.kind = kind;
    this.traceId = parent?.traceId ?? hex(16);
    this.spanId = hex(8);
    this.parentSpanId = parent?.spanId ?? '';
    this.start = nowNs();
    this.attributes = {};
    this.status = { code: StatusCode.UNSET };
    this.setAttributes(attributes);
  }

  setAttribute(key, value) {
    if (value !== undefined && value !== null && value !== '') this.attributes[key] = value;
    return this;
  }

  setAttributes(attrs = {}) {
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    return this;
  }

  // An error message can quote what was said or what a model answered, so it
  // is kept only with FIRSTMATE_TRACE_CONTENT=1; otherwise just its type.
  fail(error) {
    this.status = captureContent()
      ? { code: StatusCode.ERROR, message: String(error?.message ?? error).slice(0, 300) }
      : { code: StatusCode.ERROR };
    this.setAttribute('error.type', error?.name ?? 'Error');
  }

  end() {
    const span = {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: String(this.start),
      endTimeUnixNano: String(nowNs()),
      attributes: Object.entries(this.attributes).map(([key, value]) => ({ key, value: encode(value) })),
      status: this.status,
    };
    exporter?.({ resourceSpans: [{ resource: { attributes: RESOURCE }, scopeSpans: [{ scope: SCOPE, spans: [span] }] }] });
  }
}

const NOOP = { setAttribute() { return this; }, setAttributes() { return this; }, fail() {} };

// Runs fn(span) inside a span; nested calls become its children. With no
// exporter set this costs one function call.
export async function withSpan(name, attributes, fn, { kind = SpanKind.INTERNAL } = {}) {
  if (!exporter) return fn(NOOP);
  const span = new Span(name, kind, attributes, context.getStore());
  try {
    const result = await context.run(span, () => fn(span));
    if (span.status.code === StatusCode.UNSET) span.status = { code: StatusCode.OK };
    return result;
  } catch (e) {
    span.fail(e);
    throw e;
  } finally {
    span.end();
  }
}

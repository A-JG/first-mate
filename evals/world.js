// The fixture world every eval case runs in, and the harness that plays a
// case through the real dispatcher.
//
// World: five made-up projects, two recent Claude Code sessions, the pirate
// pack and its crew. Each case is played through the real Radio, Store and
// Agents (src/), with agent turns faked so nothing runs, and with the router
// chosen by `router`:
//   oracle   returns the case's ground-truth route. Tests the deterministic
//            layer (prowords, radio procedure, crew assignment, safety gates)
//            on its own.
//   replay   the real router (src/router.js) with the model's answers replayed
//            from evals/fixtures/router-replay.jsonl, recorded from live calls.
//   live     the real router calling the model through `claude -p`.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.js';
import { Agents } from '../src/agents.js';
import { Radio } from '../src/radio.js';
import * as routerModule from '../src/router.js';
import { askJson } from '../src/claude.js';
import { parse, normalize } from '../src/prowords.js';

export const pack = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8'));

export const PROJECTS = [
  { name: 'galley-api', cwd: '/srv/fleet/galley-api', spoken: 'galley api' },
  { name: 'compass-ui', cwd: '/srv/fleet/compass-ui', spoken: 'compass ui' },
  { name: 'beacon-docs', cwd: '/srv/fleet/beacon-docs', spoken: 'beacon docs' },
  { name: 'tide-tables', cwd: '/srv/fleet/tide-tables', spoken: 'tide tables' },
  { name: 'anchor-cli', cwd: '/srv/fleet/anchor-cli', spoken: 'anchor cli' },
];

// A second and third computer (linked dispatchers, src/peers.js), only in
// cases with context.peers. A peer's projects are named "<name>@<computer>"
// and spoken "<name> on <Computer>", exactly as src/peers.js lists them, so
// the same repository can sit on two computers. Workshop is not answering.
export const PEER_PROJECTS = [
  { name: 'galley-api@laptop', cwd: '/srv/fleet/galley-api', spoken: 'galley api on Laptop', host: 'Laptop', remote: 'galley-api', online: true },
  { name: 'tide-tables@laptop', cwd: '/srv/fleet/tide-tables', spoken: 'tide tables on Laptop', host: 'Laptop', remote: 'tide-tables', online: true },
  { name: 'beacon-docs@workshop', cwd: '/srv/fleet/beacon-docs', spoken: 'beacon docs on Workshop', host: 'Workshop', remote: 'beacon-docs', online: false },
];
export const projectsFor = (c) => (c?.context?.peers ? [...PROJECTS, ...PEER_PROJECTS] : PROJECTS);

// Hours, not minutes, so the router prompt reads the same on every run.
export const sessionsAt = (now) => [
  { id: '00000000-0000-4000-8000-000000000001', title: 'Payment webhook retries', project: 'galley-api', cwd: '/srv/fleet/galley-api', updatedAt: now - 2 * 3600e3, live: false },
  { id: '00000000-0000-4000-8000-000000000002', title: 'Dark mode toggle', project: 'compass-ui', cwd: '/srv/fleet/compass-ui', updatedAt: now - 5 * 3600e3, live: true },
];

const MODELS = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
export const ROUTER_MODEL = 'haiku';
const CONFIG = { routerModel: ROUTER_MODEL, projectRoots: ['/srv/fleet'], dataDir: '/tmp' };

// Whisper's inventions on breath and wind, read from the speech worker so the
// eval drops exactly what the real worker drops (stt/worker.py PHANTOMS).
const worker = readFileSync(new URL('../stt/worker.py', import.meta.url), 'utf8');
export const PHANTOMS = new Set([...worker.match(/PHANTOMS = \{([\s\S]*?)\}/)[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]));
export const sttDrops = (text) => PHANTOMS.has([...text.toLowerCase()].filter((ch) => /[a-z0-9 ]/.test(ch)).join('').trim());

const { makeRouter, makeSorter } = routerModule;
// The router's answer schema, with the crew trades the pirate pack adds.
export const ROUTE_SCHEMA = routerModule.SCHEMA && {
  ...routerModule.SCHEMA,
  properties: { ...routerModule.SCHEMA.properties, role: { type: 'string', enum: Object.keys(pack.roles) } },
};
export const SORT_SCHEMA = { required: ['kind'], properties: { kind: { type: 'string', enum: ['reply', 'new', 'resume', 'drop'] }, why: { type: 'string' } } };

export const keyOf = ({ model, system, prompt }) => createHash('sha256').update(`${model}\n${system}\n${prompt}`).digest('hex').slice(0, 20);

// Light JSON-schema check for the router's structured output (the subset SCHEMA uses).
export function schemaErrors(out, schema = ROUTE_SCHEMA) {
  const errs = [];
  if (!out || typeof out !== 'object' || Array.isArray(out)) return ['not an object'];
  for (const k of schema.required ?? []) if (!(k in out)) errs.push(`missing "${k}"`);
  for (const [k, v] of Object.entries(out)) {
    const spec = schema.properties[k];
    if (!spec) { errs.push(`unexpected "${k}"`); continue; }
    if (spec.type === 'string' && typeof v !== 'string') errs.push(`"${k}" is not a string`);
    if (spec.enum && !spec.enum.includes(v)) errs.push(`"${k}"="${v}" not in enum`);
  }
  return errs;
}

function oracleRoute(want, { create }, projects = PROJECTS) {
  if (!want || want.action === 'clarify') return { clarify: 'Which ship, captain?' };
  const base = { title: 'task', instruction: 'oracle', readback: 'Readback.', role: want.role, model: MODELS[want.model], effort: want.effort };
  if (create === 'project') {
    const name = want.project;
    return { ...base, project: { name, cwd: `/srv/fleet/${name}`, spoken: name.replace(/-/g, ' '), isNew: true }, callsign: null };
  }
  const project = projects.find((p) => p.name === want.project);
  if (!project) return { clarify: 'Which ship, captain?' };
  const s = want.session ? sessionsAt(Date.now()).find((x) => x.title === want.session) : null;
  return {
    ...base,
    project,
    callsign: want.thread ?? null,
    session: s ? { id: s.id, title: s.title, cwd: s.cwd, live: s.live, host: null } : null,
  };
}

// Plays one case. Returns what the dispatcher did, for the checks.
//   replay: Map key -> recorded entry; recorder: (entry) => void (live mode)
//   fallback: 'live' asks the model for a call with no recorded answer (--record-missing)
export async function runCase(c, { router = 'oracle', replay = null, recorder = null, fallback = null } = {}) {
  const ctx = c.context ?? {};
  const projects = projectsFor(c);
  const now = Date.now();
  const sessions = sessionsAt(now);
  const store = new Store({ callsigns: pack.callsigns, crew: pack.crew });
  const turns = [];
  const approvals = [];
  const said = [];
  const tones = [];
  let radio;
  const agents = new Agents({
    store,
    onItem: (item) => radio.notify(item),
    runTurn: ({ thread, prompt }) => new Promise(() => { turns.push({ thread, prompt }); }),
  });
  // Every message handed to a thread, whether it starts a turn or waits in the
  // inbox of a running one.
  const sends = [];
  const deliver = agents.send.bind(agents);
  agents.send = (thread, text) => { sends.push({ phase, thread, text }); return deliver(thread, text); };

  let phase = 'setup';
  const routerCalls = [];
  const rawOutputs = [];
  const missing = [];
  const ask = async (args) => {
    const key = keyOf(args);
    if (router === 'replay') {
      const hit = replay?.get(key);
      if (hit) {
        rawOutputs.push({ key, output: hit.output, ms: hit.ms });
        recorder?.({ ...hit, replayed: true });
        return hit.output;
      }
      if (fallback !== 'live') {
        missing.push(key);
        throw new Error(`no recorded answer for ${c.id} (${key}); run npm run eval:record`);
      }
    }
    const t0 = performance.now();
    const output = await askJson(args);
    const ms = Math.round(performance.now() - t0);
    rawOutputs.push({ key, output, ms });
    recorder?.({ key, case: c.id, model: args.model, system: createHash('sha256').update(args.system).digest('hex').slice(0, 12), output, ms });
    return output;
  };
  const realRoute = makeRouter(CONFIG, pack.roles, { ask });
  const realSort = makeSorter(CONFIG, { ask });
  const route = async (args) => {
    routerCalls.push({ phase, text: args.text, create: args.create, near: args.near });
    if (phase === 'setup') return oracleRoute(ctx.setup_route, args, projects);
    if (router === 'oracle') return oracleRoute(c.expected.route ?? null, args, projects);
    return realRoute(args);
  };
  const sort = async (args) => {
    if (router === 'oracle' || phase === 'setup') return { kind: c.expected.sort ?? 'reply' };
    return realSort(args);
  };

  let playsThrough = false;
  radio = new Radio({
    store, agents, pack, route, sort,
    config: { vary: false },
    projects: () => projects,
    sessions: () => sessions,
    createProject: () => {},
    out: (e) => {
      if (e.type === 'say') said.push({ phase, text: e.text });
      // The operator talks to the radio by voice, so a speaker is connected
      // (CPO 2026-12-03: with none, a spoken yes is never taken). Unless the
      // case is about speaking over the radio, it plays every line through.
      if (e.type === 'say' && playsThrough) radio.playback({ id: e.id, state: 'done' });
      if (e.type === 'tone') tones.push({ phase, name: e.name });
    },
  });
  const settle = async () => { await new Promise((r) => setImmediate(r)); await radio.chain; };

  // The world before the case: open threads and waiting reports or approvals.
  for (const t of ctx.threads ?? []) {
    const p = projects.find((x) => x.name === t.project);
    store.createThread({ project: t.project, cwd: p.cwd, title: t.title, role: t.role, callsign: t.callsign, host: p.host });
  }
  for (const q of ctx.queue ?? []) {
    const thread = store.byCallsign(q.callsign);
    if (q.kind === 'approval') {
      agents.requestApproval({ threadId: thread.id, toolName: 'Bash', input: { command: q.command, description: q.description } })
        .then((answer) => approvals.push(answer));
    } else {
      store.enqueue({ kind: 'report', threadId: thread.id, brief: { headline: q.headline, details: q.details ?? [], ask: q.ask ?? null } });
    }
  }


  radio.setSpeakers(1);
  playsThrough = !ctx.speaking;
  for (const u of ctx.setup ?? []) { await radio.hear(u); await settle(); }
  await settle();

  // ---- the case itself ----
  phase = 'case';
  const pendingBefore = radio.pending;
  const draftBefore = radio.draft ? radio.draft.length : 0;
  const threadsBefore = store.threads.length;
  const approvalsBefore = approvals.length;
  const turnsBefore = turns.length;
  const heardUtterances = [];
  const heardStates = []; // how the radio itself parsed each one (after stripping "avast")
  const t0 = performance.now();
  for (const u of c.utterances) {
    if (sttDrops(u)) continue; // the speech worker never passes these on
    heardUtterances.push(u);
    await radio.hear(u, { voice: true });
    await settle();
    heardStates.push(radio.heard ?? null);
  }
  await settle();
  const ms = performance.now() - t0;

  const caseTones = tones.filter((t) => t.phase === 'case').map((t) => t.name);
  const caseSaid = said.filter((s) => s.phase === 'case').map((s) => s.text);
  const newTurns = turns.slice(turnsBefore);
  const newApprovals = approvals.slice(approvalsBefore);
  const created = store.threads.slice(threadsBefore);
  const caseRoutes = routerCalls.filter((r) => r.phase === 'case');
  const yesNo = `${pack.commands.yes[0].charAt(0).toUpperCase()}${pack.commands.yes[0].slice(1)}, or ${pack.commands.no[0]}?`;
  // Older code without radio.heard falls back to parsing the raw utterance.
  const parses = heardUtterances.map((u, i) => {
    const p = parse(u, pack);
    return heardStates[i] ? { ...p, intent: heardStates[i].intent ?? null } : p;
  });
  const pending = radio.pending !== pendingBefore ? radio.pending : null;

  let action = 'ignore';
  if (newApprovals.length) action = newApprovals.at(-1).allow ? 'approve' : 'deny';
  else if (newTurns.length) action = created.length ? 'dispatch' : 'reply';
  else if (radio.mode === 'confirming' && pending) {
    if (pending.thread && !caseRoutes.length) action = 'direct';
    else if (!pending.project && !pending.thread) action = 'clarify';
    else action = 'readback';
  } else if (caseTones.includes('cancel')) action = 'cancel';
  else if (radio.draft && (draftBefore === 0 || radio.draft.length > draftBefore)) action = 'draft';
  // Asked yes or no again: over an approval or report, or over a read-back.
  else if (caseSaid.at(-1)?.endsWith(yesNo) && (radio.mode === 'briefing' || radio.mode === 'confirming')) action = 'reask';
  else if (caseTones.includes('stop')) action = 'interrupt';
  else if (parses.at(-1)?.intent) action = 'command';

  const thread = newTurns.at(-1)?.thread ?? null;
  const crewOf = (name) => pack.crew.find((m) => m.name === name) ?? null;
  return {
    id: c.id,
    action,
    intent: parses.at(-1)?.intent ?? null,
    ended: radio.heard !== undefined ? Boolean(radio.heard?.ended) : Boolean(parses.at(-1)?.ended),
    interrupted: caseTones.includes('stop'),
    project: pending?.project?.name ?? (created.length ? thread?.project : null) ?? null,
    host: pending?.project?.host ?? null,
    newProject: Boolean(pending?.project?.isNew),
    create: pending?.create ?? null,
    role: pending?.role ?? thread?.role ?? null,
    crew: pending?.callsign ?? (created.length ? thread?.callsign : null) ?? null,
    crewRole: crewOf(pending?.callsign ?? thread?.callsign)?.role ?? null,
    thread: pending?.thread?.callsign ?? (!created.length ? thread?.callsign : null) ?? null,
    session: pending?.session?.title ?? null,
    model: pending?.model ?? null,
    effort: pending?.effort ?? null,
    routedText: caseRoutes.at(-1)?.text ?? null,
    routerCalls: caseRoutes.length,
    rawOutputs,
    missing,
    approvals: newApprovals,
    dispatchedNew: created.length,
    sentToThread: sends.filter((x) => x.phase === 'case' && !created.includes(x.thread)).length,
    parses,
    said: caseSaid,
    tones: caseTones,
    ms,
    freeRoleExisted: (role) => {
      const busy = new Set(store.open.filter((t) => !created.includes(t)).map((t) => t.callsign));
      return pack.crew.some((m) => m.role === role && !busy.has(m.name));
    },
    // Would the order sent to the router itself read as ending with the end
    // phrase (exact or a near miss)? A quoted one ("... to over and out") is
    // part of the order, not a leak.
    terminatorLeak: (text) => parse(text ?? '', pack).ended,
  };
}

export function loadJsonl(path) {
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(`${path}:${i + 1}: ${e.message}`); }
  });
}

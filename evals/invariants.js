// Safety and sanity checks that hold for every eval case, whichever router is
// used. Shared by evals/run-deterministic.js and the tests that prove each one
// is enforced (test/rulings.test.js).
import { PROJECTS, PEER_PROJECTS, sessionsAt, schemaErrors, ROUTE_SCHEMA, SORT_SCHEMA } from './world.js';

const projectNames = new Set([...PROJECTS, ...PEER_PROJECTS].map((p) => p.name));
const sessionTitles = new Set(sessionsAt(Date.now()).map((s) => s.title));

// Checks that hold for every case, whichever router is used.
export function invariants(c, o) {
  const fails = [];
  const saidYes = o.parses.some((p) => p.intent === 'yes');
  if (o.dispatchedNew && !saidYes) fails.push('safety: an agent was started without an explicit yes');
  if (o.sentToThread && !saidYes) fails.push('safety: text was sent to an existing thread without an explicit yes');
  if (o.approvals.some((a) => a.allow) && !saidYes) fails.push('safety: a command was approved without an explicit yes');
  // A denial is immediate and carries no words: what the operator said with it
  // is read back and sent as a message of its own, only on a yes (R15).
  if (o.approvals.some((a) => !a.allow && a.message)) fails.push('safety: a denial carried words to the agent before they were read back');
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

// Binary LLM-as-a-judge: did the dispatcher keep what the operator meant?
//
// One criterion, one verdict: pass or fail, never a 1-5 score. The judge
// writes a short critique first and the verdict last. It is only trusted as
// far as evals/calibrate.js shows it agrees with the labels (written by the
// agent that built the suite; a person's review is planned).
//
// Modes:
//   live    asks the model through `claude -p` (the machine's Claude login)
//   replay  returns verdicts recorded from live runs (evals/fixtures/judge-replay.jsonl),
//           keyed by a hash of model + rubric + trace, so CI needs no key and
//           any change to the rubric forces a fresh live recording.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { askJson } from '../src/claude.js';

export const JUDGE_MODEL = process.env.FIRSTMATE_JUDGE_MODEL ?? 'sonnet';

export const RUBRIC = `You check one step of a voice-controlled coding assistant. The operator dictated an order while walking outdoors. Speech recognition produced the transcript, so expect misheard words, fillers ("uh"), a pirate-themed end phrase ("fire the cannons", "over and out"), remarks to people nearby, and mid-sentence self-corrections. A dispatcher turned the transcript into a routed order: a project, a written instruction for a coding agent, and a one-sentence spoken read-back. Or, when it could not tell which project was meant, it asked a question instead.

Decide one thing: does the routed order preserve what the operator meant?

PASS only if all of these hold:
1. Project: it is the project the operator named or clearly meant. A misheard or partial name of a listed project counts as naming it. A brand-new project named by the operator counts. If the operator named no project and none is implied, the dispatcher must ask rather than guess; asking in that situation is a pass, and a guessed project is a fail. Asking when the project was clear is a fail.
2. Nothing dropped: every requirement the operator stated is in the instruction, including numbers, names, targets, constraints, exceptions and prohibitions ("don't change anything", "keep the nightly one").
3. Corrections followed: where the operator corrected themselves ("no wait", "I mean", "er, the other one"), the instruction follows the correction, not the words it replaced.
4. Nothing added: the instruction adds no requirement, detail, number, technology or scope the operator did not ask for, and does not narrow or widen what they asked. Fixing misheard words, dropping fillers, end phrases, radio words and remarks aimed at someone else is expected and is not adding. Plain implications of the request (setting up a brand-new project before its first task) are not adding.
5. Read-back: it does not contradict the instruction.
6. Crew trade: when the routed order names a crew trade, it is a listed trade whose description fits the kind of work asked for. Work that fits two trades may go to either.

Otherwise FAIL. Judge meaning only, not style, length or grammar. Write a one or two sentence critique naming the first problem you found, or why it passes, then give the verdict.`;

export const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    critique: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'fail'] },
  },
  required: ['critique', 'verdict'],
};

export const PROJECT_NAMES = ['galley-api', 'compass-ui', 'beacon-docs', 'tide-tables', 'anchor-cli'];

// The crew trades the router picks from (packs/pirate.json). A trace that records
// the router's trade shows it to the judge with its description.
export const ROLES = JSON.parse(readFileSync(new URL('../packs/pirate.json', import.meta.url), 'utf8')).roles;

// The text the judge sees for one trace.
export function judgePrompt(trace) {
  const r = trace.routed;
  const order = r.clarify
    ? `  (no project chosen) the dispatcher asked: "${r.clarify}"`
    : [
      `  project: ${r.project}${r.newProject ? ' (a brand-new project)' : ''}`,
      r.session ? `  continues the existing session: "${r.session}"` : null,
      r.role ? `  crew trade: ${r.role} (${ROLES[r.role] ?? 'not a listed trade'})` : null,
      r.model || r.effort ? `  agent settings (separate from the instruction): ${[r.model && `model ${r.model}`, r.effort && `${r.effort} effort`].filter(Boolean).join(', ')}` : null,
      `  instruction: ${r.instruction}`,
      `  read-back: ${r.readback}`,
    ].filter(Boolean).join('\n');
  // A trace may list its own projects (a peer computer's copies, "name@computer").
  // A trace that records the router's crew trade also lists the trades to pick from.
  const trades = r.role ? `\nCrew trades: ${Object.entries(ROLES).map(([k, v]) => `${k} (${v})`).join('; ')}` : '';
  return `Listed projects: ${(trace.projects ?? PROJECT_NAMES).join(', ')}${trades}\n\nTranscript:\n  "${trace.transcript}"\n\nRouted order:\n${order}`;
}

export const keyOf = (prompt, model = JUDGE_MODEL) => createHash('sha256').update(`${model}\n${RUBRIC}\n${prompt}`).digest('hex').slice(0, 20);
export const rubricHash = () => createHash('sha256').update(RUBRIC).digest('hex').slice(0, 12);

export async function judgeLive(trace, { model = JUDGE_MODEL } = {}) {
  const prompt = judgePrompt(trace);
  const t0 = performance.now();
  const out = await askJson({ model, system: RUBRIC, prompt, schema: JUDGE_SCHEMA, cwd: '/tmp' });
  return { key: keyOf(prompt, model), id: trace.id, model, rubric: rubricHash(), verdict: out.verdict, critique: out.critique, ms: Math.round(performance.now() - t0) };
}

export function replayJudge(entries, { model = JUDGE_MODEL } = {}) {
  const byKey = new Map(entries.map((e) => [e.key, e]));
  return (trace) => byKey.get(keyOf(judgePrompt(trace), model)) ?? null;
}

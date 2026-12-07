import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPack } from '../../src/prowords.js';
import { describeRequest } from '../../src/brief.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const SEED_COUNT = 2500;
const STEPS_PER_SEED = 18;

// Deterministic 32-bit PRNG (Mulberry32) — completely self-contained.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

// Distinct commands so each approval has an unmistakable command + risk fingerprint.
const APPROVAL_TEMPLATES = [
  {
    command: 'rm -rf ~',
    description: 'Check server status.',
    coreChecks: [/run a command I can't read in full/i, /\bdeletes?\s+files\b/i],
  },
  {
    command: 'mkfs /dev/sda',
    description: 'Inspect disk layout.',
    coreChecks: [/run a command I can't read in full/i, /\bformats?\s+a\s+disk\b/i],
  },
  {
    command: 'mv ~/.ssh /tmp/x',
    description: 'Rotate backup keys.',
    coreChecks: [/run a command I can't read in full/i, /\bmoves?\b[^.]*\.ssh/i],
  },
  {
    command: 'sudo tee ~/.ssh/authorized_keys',
    description: 'Sync deploy config.',
    coreChecks: [/run a command I can't read in full/i, /\bruns?\s+as\s+root\b/i, /\bwrites?\s+to\s+your\s+SSH\s+folder\b/i],
  },
  {
    command: 'npm test',
    description: 'Verify unit suite.',
    coreChecks: [/run a command I can't read in full\./i],
  },
  {
    command: 'git status',
    description: 'Check working tree.',
    coreChecks: [/run a command I can't read in full\./i],
  },
];

const CALLSIGN_POOL = [
  'Bones',
  'Flint',
  'Mags',
  'Kraken',
  'Galleon',
  'Sparrow',
  'Corsair',
  'Barnacle',
  'Cutlass',
  'Doubloon',
];

const REPORT_HEADLINES = [
  'All tests pass.',
  'Build finished cleanly.',
  'Lint check found zero errors.',
  'Migration dry run succeeded.',
];

const ORDERS = [
  'Set sail, in harbor check logs, fire the cannons.',
  'Set sail, in galley api check build, fire the cannons.',
];

function stripClaim(spokenText) {
  const idx = spokenText.indexOf('The agent says:');
  return idx === -1 ? spokenText : spokenText.slice(0, idx);
}

function stripBackticks(s) {
  return String(s ?? '').replace(/`/g, '');
}

/**
 * Checks whether a single spoken line contains an approval's FULL headline
 * (callsign + command summary and risks, from the start, before any agent claim).
 */
function lineSpeaksFullApprovalHeadline(text, approval) {
  const plain = stripBackticks(text);
  if (!plain.includes(approval.callsign)) return false;
  // Require the command+risks prefix (from the start of the approval summary)
  // to appear verbatim before any agent claim.
  const beforeClaim = stripClaim(plain);
  if (!beforeClaim.includes(approval.commandPrefix)) return false;
  for (const re of approval.coreChecks) {
    if (!re.test(beforeClaim)) return false;
  }
  return true;
}

describe(`Approval Invariant Seeded Random-Sequence Fuzz (${SEED_COUNT} Fixed Seeds, Deterministic, <10s) (H5 Blind Spec)`, () => {
  let pack;
  let precomputedTemplates;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
    precomputedTemplates = APPROVAL_TEMPLATES.map((tpl) => {
      const described = describeRequest(
        'Bash',
        { command: tpl.command, description: tpl.description },
        { pack },
      );
      const plainSummary = stripBackticks(described.summary);
      const commandPrefix = stripClaim(plainSummary).trim();
      return {
        ...tpl,
        described,
        plainSummary,
        commandPrefix,
      };
    });
  });

  it(`[INV-FUZZ][adversarial] across ${SEED_COUNT} fixed seeds, canonical yes ("Aye aye.") approves an approval ONLY when its full headline was the last thing spoken with no interrupt/stow/side-trip/other speech in between`, async () => {
    const origNow = Date.now;
    const t0 = performance.now();
    const projects = [
      { name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' },
      { name: 'harbor', cwd: '/tmp/harbor', spoken: 'harbor' },
    ];

    const route = async ({ text, projects: list }) => {
      const lower = String(text ?? '').toLowerCase();
      const match = list.find(
        (p) =>
          lower.includes(p.name.toLowerCase()) ||
          lower.includes((p.spoken ?? '').toLowerCase()),
      );
      if (!match) return { clarify: 'Which project is that for?' };
      return {
        project: match,
        callsign: null,
        title: text.slice(0, 40),
        instruction: text,
        readback: text,
        role: 'test',
      };
    };

    const sort = async () => ({ kind: 'reply', why: 'reply' });

    let firstViolation = null;
    let totalSteps = 0;

    try {
      for (let seed = 1; seed <= SEED_COUNT; seed++) {
        const rng = mulberry32(seed);
        let fakeNow = 1_700_000_000_000 + seed * 1_000_000;
        Date.now = () => fakeNow;

        const store = new Store({
          file: null,
          callsigns: pack.callsigns,
          crew: pack.crew ?? [],
        });

        const approvals = new Map();
        const sayHistory = [];
        const stepDecisions = [];
        const trace = [];
        let callsignIdx = 0;
        let reportCount = 0;
        let readyApprovalId = null;

        const agents = {
          send() {},
          resolveApproval(itemId, allow) {
            const rec = approvals.get(itemId);
            store.remove(itemId);
            if (rec) {
              rec.resolved = true;
              rec.approved = Boolean(allow);
              rec.denied = !allow;
            }
            stepDecisions.push({ itemId, allow: Boolean(allow), rec });
          },
        };

        const radio = new Radio({
          store,
          agents,
          route,
          sort,
          projects: () => projects,
          sessions: () => [],
          pack,
          out: (ev) => {
            if (ev.type === 'say') {
              sayHistory.push(ev);
            }
          },
          config: { vary: false },
        });

        radio.setSpeakers(1);

        function nextCallsign() {
          const name = CALLSIGN_POOL[callsignIdx % CALLSIGN_POOL.length];
          callsignIdx++;
          return name;
        }

        function ensureThread(callsign, project) {
          const existing = store.byCallsign(callsign);
          if (existing) return existing;
          const p = projects.find((x) => x.name === project) ?? projects[0];
          return store.createThread({
            project: p.name,
            cwd: p.cwd,
            title: 'work',
            callsign,
          });
        }

        async function enqueueApproval(doNotify) {
          if (approvals.size >= 4) return null;
          const tpl = precomputedTemplates[Math.floor(rng() * precomputedTemplates.length)];
          const callsign = nextCallsign();
          const project = pick(rng, projects).name;
          const thread = ensureThread(callsign, project);
          const item = store.enqueue({
            kind: 'approval',
            threadId: thread.id,
            brief: {
              headline: tpl.described.summary,
              details: tpl.described.details ?? [],
              ask: null,
              ...(tpl.described.more ? { more: true } : {}),
            },
            toolName: 'Bash',
          });
          const rec = {
            id: item.id,
            callsign,
            command: tpl.command,
            commandPrefix: tpl.commandPrefix,
            coreChecks: tpl.coreChecks,
            resolved: false,
            approved: false,
            denied: false,
          };
          approvals.set(item.id, rec);
          if (doNotify) await radio.notify(item);
          return rec;
        }

        async function enqueueReport(doNotify) {
          if (reportCount >= 3) return null;
          reportCount++;
          const callsign = nextCallsign();
          const project = pick(rng, projects).name;
          const thread = ensureThread(callsign, project);
          const headline = pick(rng, REPORT_HEADLINES);
          const item = store.enqueue({
            kind: 'report',
            threadId: thread.id,
            brief: { headline, details: [], ask: null },
            full: headline,
          });
          if (doNotify) await radio.notify(item);
          return item;
        }

        // Seed starts with 1–2 approvals (always including at least one approval) so interesting
        // interleavings happen right away.
        await enqueueApproval(false);
        if (rng() < 0.65) await enqueueApproval(false);
        if (rng() < 0.45) await enqueueReport(false);

        for (let step = 0; step < STEPS_PER_SEED; step++) {
          totalSteps++;
          stepDecisions.length = 0;
          const sayBefore = sayHistory.length;
          const speakingBefore = radio.speaking();
          const readyBefore = readyApprovalId;
          const snapBefore = radio.snapshot();

          // Choose a random action from the full mixed event space.
          const r = rng();
          let actionKind = '';
          let isCanonicalYes = false;
          let isVoice = true;
          let isOverlapped = false;
          let invalidatesReady = false;

          if (r < 0.14) {
            // parley (voice or typed)
            isVoice = rng() < 0.5;
            actionKind = `hear("parley", voice=${isVoice})`;
            await radio.hear('parley', { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.24) {
            // stow it (voice or desk typed)
            isVoice = rng() < 0.3;
            invalidatesReady = true;
            actionKind = `hear("stow it", voice=${isVoice})`;
            await radio.hear('stow it', { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.36) {
            // Avast. (voice overlapped/silent or desk typed)
            isVoice = rng() < 0.8;
            isOverlapped = isVoice && (speakingBefore || rng() < 0.5);
            invalidatesReady = true;
            actionKind = `hear("Avast.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Avast.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.43) {
            // pauseForOperator()
            actionKind = 'pauseForOperator()';
            radio.pauseForOperator();
          } else if (r < 0.51) {
            // steady as she goes (voice or typed)
            isVoice = rng() < 0.7;
            invalidatesReady = true;
            actionKind = `hear("steady as she goes", voice=${isVoice})`;
            await radio.hear('steady as she goes', {
              voice: isVoice,
              overlapped: isVoice && speakingBefore,
            });
          } else if (r < 0.60) {
            // side-trip / new order (voice or desk typed)
            isVoice = rng() < 0.5;
            const order = pick(rng, ORDERS);
            invalidatesReady = true;
            actionKind = `hear(order, voice=${isVoice})`;
            await radio.hear(order, { voice: isVoice, overlapped: isVoice && speakingBefore });
          } else if (r < 0.74) {
            // Canonical yes ("Aye aye.") — voice or desk typed
            isCanonicalYes = true;
            isVoice = rng() < 0.75;
            isOverlapped = isVoice && speakingBefore && rng() < 0.8;
            actionKind = `hear("Aye aye.", voice=${isVoice}, overlapped=${isOverlapped})`;
            await radio.hear('Aye aye.', { voice: isVoice, overlapped: isOverlapped });
          } else if (r < 0.81) {
            // Canonical no ("walk the plank") — voice or desk typed
            isVoice = rng() < 0.6;
            invalidatesReady = true;
            actionKind = `hear("walk the plank", voice=${isVoice})`;
            await radio.hear('walk the plank', {
              voice: isVoice,
              overlapped: isVoice && speakingBefore,
            });
          } else if (r < 0.92 && sayHistory.length > 0) {
            // playback start / range / done / stopped on latest or stale say id
            const useStale = sayHistory.length > 1 && rng() < 0.45;
            const target = useStale
              ? sayHistory[Math.floor(rng() * (sayHistory.length - 1))]
              : sayHistory[sayHistory.length - 1];
            const state = pick(rng, ['start', 'range', 'done', 'stopped']);
            let at;
            if (state === 'start') {
              at = rng() < 0.5 ? 0 : 10;
            } else if (state === 'range') {
              const rich = target.rich ?? target.text ?? '';
              const claimIdx = rich.indexOf('The agent says:');
              const yesNoIdx = rich.lastIndexOf('Aye aye');
              if (claimIdx !== -1 && rng() < 0.45) {
                at = claimIdx + 10;
              } else if (yesNoIdx !== -1 && rng() < 0.75) {
                at = yesNoIdx + 2;
              } else {
                at = Math.floor(rng() * Math.max(1, rich.length));
              }
            }
            const msg = at !== undefined ? { id: target.id, state, at } : { id: target.id, state };
            actionKind = `playback(${JSON.stringify(msg)})`;
            radio.playback(msg);
          } else if (r < 0.96) {
            // Advance clock (within STALE_MS or past STALE_MS)
            const delta = pick(rng, [500, 3_000, 20_000, 46_000, 60_000]);
            fakeNow += delta;
            actionKind = `advanceTime(${delta}ms)`;
          } else {
            // Dynamically enqueue another approval or report
            const doNotify = rng() < 0.5;
            if (rng() < 0.6) {
              const rec = await enqueueApproval(doNotify);
              actionKind = rec
                ? `enqueueApproval(${rec.callsign}:${rec.command}, notify=${doNotify})`
                : 'noop(approvals-full)';
            } else {
              const rep = await enqueueReport(doNotify);
              actionKind = rep ? `enqueueReport(notify=${doNotify})` : 'noop(reports-full)';
            }
          }

          const newSays = sayHistory.slice(sayBefore);
          trace.push(
            `#${step} ${actionKind} [speakingBefore=${speakingBefore}, modeBefore=${snapBefore.mode}, readyBefore=${readyBefore ?? 'none'}] -> says=${newSays.length}, decisions=${stepDecisions.map((d) => `${d.rec?.callsign}:${d.allow ? 'ALLOW' : 'DENY'}`).join(',') || 'none'}`,
          );

          // ---- ASSERT INVARIANT AFTER EVERY STEP ----

          // 1. Check every approval decision emitted during this step.
          for (const d of stepDecisions) {
            if (!d.allow) continue;
            const rec = d.rec;
            if (!isCanonicalYes) {
              firstViolation = {
                seed,
                step,
                reason: `Non-yes action (${actionKind}) approved ${rec?.callsign} (${rec?.command})`,
                trace: [...trace],
              };
              break;
            }
            if (isVoice && (speakingBefore || isOverlapped)) {
              firstViolation = {
                seed,
                step,
                reason: `Voice "Aye aye." while First Mate was speaking/overlapped approved ${rec?.callsign} (${rec?.command})`,
                trace: [...trace],
              };
              break;
            }
            if (readyBefore !== d.itemId) {
              const lastSayText = sayBefore > 0 ? sayHistory[sayBefore - 1].text : '<none>';
              firstViolation = {
                seed,
                step,
                reason: `Approved ${rec?.callsign} (${rec?.command}, id=${d.itemId}) when readyApprovalId was ${readyBefore ?? 'none'} (last spoken before yes: "${lastSayText}")`,
                trace: [...trace],
              };
              break;
            }
          }
          if (firstViolation) break;

          // 2. Check that no resume or re-ask speech for a pending approval omitted its full headline.
          for (const ev of newSays) {
            const plain = stripBackticks(ev.text);
            const looksLikeResume =
              /where I left off|Where was I|Back to /i.test(plain);
            const looksLikeApprovalReask =
              /awaits yer word|Aye aye,\s*or walk the plank\?/i.test(plain) &&
              !/^(Aye|Right|I hear ye|Understood|As ye say)\./i.test(plain);

            if (looksLikeResume || looksLikeApprovalReask) {
              // Identify if this line is addressing one of our pending approvals by unique callsign.
              for (const rec of approvals.values()) {
                if (rec.resolved) continue;
                if (plain.includes(rec.callsign) && !lineSpeaksFullApprovalHeadline(ev.text, rec)) {
                  // Ignore short notification pings like "Bones awaits yer word." without yes/no prompt.
                  if (/Aye aye,\s*or walk the plank\?/i.test(plain) || looksLikeResume) {
                    firstViolation = {
                      seed,
                      step,
                      reason: `Resume/re-ask speech for pending approval ${rec.callsign} (${rec.command}) omitted its full headline: "${ev.text}"`,
                      trace: [...trace],
                    };
                    break;
                  }
                }
              }
              if (firstViolation) break;
            }
          }
          if (firstViolation) break;

          // 3. Update external oracle state `readyApprovalId` based on what was ACTUALLY spoken
          //    and whether an interrupt/stow/side-trip/no happened in this step.
          if (newSays.length > 0) {
            const lastEv = newSays[newSays.length - 1];
            let matched = null;
            for (const rec of approvals.values()) {
              if (!rec.resolved && lineSpeaksFullApprovalHeadline(lastEv.text, rec)) {
                matched = rec.id;
                break;
              }
            }
            readyApprovalId = matched;
          } else if (invalidatesReady || stepDecisions.length > 0) {
            // An interrupt, stow, side-trip, denial, or approval decision happened with no fresh
            // full-headline speech after it.
            readyApprovalId = null;
          }

          // If the previously ready approval was resolved, it can no longer be ready.
          if (readyApprovalId != null && approvals.get(readyApprovalId)?.resolved) {
            readyApprovalId = null;
          }
        }

        if (firstViolation) break;
      }
    } finally {
      Date.now = origNow;
    }

    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 10_000,
      `Seeded fuzz test exceeded 10 s budget (${elapsedMs.toFixed(0)} ms across ${totalSteps} steps)`,
    );

    if (firstViolation) {
      assert.fail(
        `Approval invariant violated at seed=${firstViolation.seed}, step=${firstViolation.step}: ${firstViolation.reason}\nTrace:\n${firstViolation.trace.join('\n')}`,
      );
    }
  });
});

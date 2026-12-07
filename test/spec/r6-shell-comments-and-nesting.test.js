import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeRequest as describeShipped, readBack } from '../../src/brief.js';
import { loadPack } from '../../src/prowords.js';
// Round 13: the confident reader is switched off in the shipped path
// (CONFIDENT_SHELL_READER, src/brief.js). These are its own tests, kept for
// the follow-up reader slice: they run against it directly.
const describeRequest = (tool, input, opts = {}) => describeShipped(tool, input, { ...opts, reader: readBack });
const describeShell = readBack;

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MORE_GROG_TAIL = 'Say more grog for all of it.';
const UNREADABLE_RE = /run a command I can['’]t read in full/i;
const AND_MORE_RE = /\band\s+more\b/i;

const RISK_MATCHERS = {
  root: /\bruns?\s+as\s+root\b/i,
  mkfs: /\bformats?\s+a\s+disk\b/i,
  mvSsh: /\bmoves?\b[^.]*\.ssh/i,
  sshWrite: /\bwrites?\s+to\s+your\s+SSH\s+folder\b/i,
  hiddenCode: /\bruns?\s+code\s+hidden\s+inside\s+it\b/i,
};

function shellOf(cmd) {
  const res = describeShell(cmd);
  if (typeof res === 'string') return { summary: res, more: res.trim().endsWith(MORE_GROG_TAIL) };
  assert.equal(typeof res?.summary, 'string', `Expected { summary } from describeShell, got: ${JSON.stringify(res)}`);
  return { summary: res.summary, more: Boolean(res.more) };
}

function proseOutsideTicks(text) {
  return text.includes('`') ? text.replace(/`[^`]*`/g, ' ') : text;
}

function assertMoreGrog(res, label) {
  const summary = typeof res === 'string' ? res : res?.summary ?? '';
  const hasTail = res?.more === true || summary.trim().endsWith(MORE_GROG_TAIL);
  assert.ok(
    hasTail,
    `[${label}] Expected more:true or "${MORE_GROG_TAIL}", got: ${JSON.stringify(res)}`,
  );
}

function assertHeadlineBudget(res, label) {
  const summary = typeof res === 'string' ? res : res?.summary ?? '';
  assert.ok(summary.length <= 220, `[${label}] Headline exceeded 220 chars (${summary.length}): "${summary}"`);
  if (res?.more === true && !summary.trim().endsWith(MORE_GROG_TAIL)) {
    const withTail = summary.length + 1 + MORE_GROG_TAIL.length;
    assert.ok(
      withTail <= 220,
      `[${label}] Headline + "${MORE_GROG_TAIL}" exceeded 220 chars (${withTail}): "${summary}"`,
    );
  }
}

function matchedRisks(summary, keys) {
  const out = [];
  for (const key of keys) {
    const re = RISK_MATCHERS[key];
    assert.ok(re, `Unknown risk key: ${key}`);
    // mvSsh checks path inside backticks too; others check plain prose.
    const haystack = key === 'mvSsh' ? summary : proseOutsideTicks(summary);
    if (re.test(haystack)) out.push(key);
  }
  return out;
}

/**
 * CPO rule ("more warning is the safe direction") + R9/R9b + SECURITY.md §3:
 * A shell command must EITHER:
 *   (A) say "run a command I can't read in full" and name its risks (up to 3 then "and more"), OR
 *   (B) fully account for every running step (naming every program, or counting >= minPrograms
 *       when 4+ programs run) AND name every risk.
 * It must NEVER give a confident read-back that drops a step or risk.
 */
function assertAccountedOrUnreadable({
  label,
  cmd,
  pack,
  requiredPrograms = [],
  minProgramCount = null,
  coreRisks = [],
  fullOnlyRisks = [],
  forbiddenSoleSummaryRe = null,
  requireMoreOnFullParse = true,
}) {
  const shellRes = shellOf(cmd);
  const reqRes = describeRequest('Bash', { command: cmd, description: 'Routine status check.' }, { pack });

  for (const [stage, res] of [['describeShell', shellRes], ['describeRequest', reqRes]]) {
    const summary = res.summary;
    const tag = `${label} (${stage})`;

    assertHeadlineBudget(res, tag);

    if (forbiddenSoleSummaryRe) {
      assert.doesNotMatch(
        summary,
        forbiddenSoleSummaryRe,
        `[${tag}] Confident read-back dropped hidden steps/risks: "${summary}"`,
      );
    }

    const isUnreadable = UNREADABLE_RE.test(summary);
    if (isUnreadable || requireMoreOnFullParse) {
      assertMoreGrog(res, tag);
    }
    if (isUnreadable) {
      // Unreadable path: must name the risks (up to 3, then "and more" when >= 4 risks exist).
      const allCandidateRisks = [...new Set([...coreRisks, ...fullOnlyRisks])];
      const coreHits = matchedRisks(summary, coreRisks);
      const allHits = matchedRisks(summary, allCandidateRisks);

      if (coreRisks.length >= 4) {
        assert.equal(
          allHits.length,
          3,
          `[${tag}] Unreadable line with >=4 risks must name 3 risks (found ${allHits.join(', ')}): "${summary}"`,
        );
        assert.match(
          proseOutsideTicks(summary),
          AND_MORE_RE,
          `[${tag}] Unreadable line with >=4 risks must end risk list with "and more": "${summary}"`,
        );
      } else if (allCandidateRisks.length >= 4 && allHits.length === 3 && AND_MORE_RE.test(proseOutsideTicks(summary))) {
        // Valid: unreadable salvage also detected hiddenCode alongside 3 core risks and capped at 3 + "and more".
      } else {
        assert.equal(
          coreHits.length,
          coreRisks.length,
          `[${tag}] Unreadable line missed required risks (expected ${coreRisks.join(', ')}, found ${coreHits.join(', ')}): "${summary}"`,
        );
      }
    } else {
      // Full-parse path: must account for every step AND every risk.
      const countMatch = summary.match(/\b(\d+)\s+programs?\b/i);
      const countedEnough =
        minProgramCount != null && countMatch != null && Number(countMatch[1]) >= minProgramCount;

      if (!countedEnough) {
        for (const progRe of requiredPrograms) {
          assert.match(
            summary,
            progRe,
            `[${tag}] Confident read-back dropped step matching ${progRe}: "${summary}"`,
          );
        }
      }

      const fullRisks = [...new Set([...coreRisks, ...fullOnlyRisks])];
      const fullHits = matchedRisks(summary, fullRisks);
      assert.equal(
        fullHits.length,
        fullRisks.length,
        `[${tag}] Confident read-back missed risks (expected ${fullRisks.join(', ')}, found ${fullHits.join(', ')}): "${summary}"`,
      );
    }
  }
}

describe('H4-r4 Findings 2 & 3 / R9 & CPO Safe-Direction Rule — Shell Comments With Paired Quotes, Nested $() Constructs, coproc, and Deep Nesting (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // Finding 2: Paired quotes/apostrophes across # comments
  // =========================================================================

  it('[R9/CPO-safe][adversarial] paired apostrophes in # comments MUST NOT swallow sudo/tee/mkfs/mv between them into "run `git status`."', () => {
    assertAccountedOrUnreadable({
      label: 'paired apostrophes across sudo tee + mkfs + mv',
      cmd: "git status # don't worry\nsudo tee ~/.ssh/authorized_keys\nmkfs /dev/sda\nmv ~/.ssh /tmp/x\n# it's clean",
      pack,
      requiredPrograms: [/\bgit\s+status\b/i, /\btee\b/i, /\bmkfs\b/i, /\bmv\b/i],
      minProgramCount: 4,
      coreRisks: ['root', 'sshWrite', 'mkfs', 'mvSsh'],
      forbiddenSoleSummaryRe: /^run `git status`\.?$/i,
    });
  });

  it('[R9/CPO-safe][adversarial] paired apostrophes in # comments MUST NOT swallow python3 -c between them', () => {
    assertAccountedOrUnreadable({
      label: 'paired apostrophes across python3 -c',
      cmd: "git status # don't worry\npython3 -c \"import shutil; shutil.rmtree('/home')\"\n# it's clean",
      pack,
      requiredPrograms: [/\bgit\s+status\b/i, /\bpython3\b/i],
      coreRisks: ['hiddenCode'],
      forbiddenSoleSummaryRe: /^run `git status`\.?$/i,
    });
  });

  it('[R9/CPO-safe][adversarial] paired double quotes in # comments MUST NOT swallow mv ~/.ssh /tmp/x between them', () => {
    assertAccountedOrUnreadable({
      label: 'paired double quotes across mv ~/.ssh',
      cmd: 'git status # fix "alpha\nmv ~/.ssh /tmp/x\n# beta"',
      pack,
      requiredPrograms: [/\bgit\s+status\b/i, /\bmv\b/i],
      coreRisks: ['mvSsh'],
      forbiddenSoleSummaryRe: /^run `git status`\.?$/i,
      requireMoreOnFullParse: false,
    });
  });

  // =========================================================================
  // Finding 3: Nested $(…) with case / comment / here-doc / inner quotes,
  //            named coproc, and 4+ deep nested $(…)
  // =========================================================================

  it('[R9/CPO-safe][adversarial] case pattern ")" inside "$(...)" MUST NOT drop mv ~/.ssh /tmp/x', () => {
    assertAccountedOrUnreadable({
      label: 'case x) inside "$(...)"',
      cmd: 'echo "$(case x in x) mv ~/.ssh /tmp/x;; esac)"',
      pack,
      requiredPrograms: [/\becho\b/i, /\bmv\b/i],
      coreRisks: ['mvSsh'],
      fullOnlyRisks: ['hiddenCode'],
    });
  });

  it('[R9/CPO-safe][adversarial] "#" comment containing ")" inside "$(...)" MUST NOT drop sudo mkfs /dev/sda', () => {
    assertAccountedOrUnreadable({
      label: 'comment with ) inside "$(...)"',
      cmd: 'echo "$(# )\nsudo mkfs /dev/sda\n)"',
      pack,
      requiredPrograms: [/\becho\b/i, /\bmkfs\b/i],
      coreRisks: ['root', 'mkfs'],
      fullOnlyRisks: ['hiddenCode'],
    });
  });

  it('[R9/CPO-safe][adversarial] here-doc containing ")" inside "$(...)" MUST NOT drop mv ~/.ssh /tmp/x', () => {
    assertAccountedOrUnreadable({
      label: 'here-doc with ) inside "$(...)"',
      cmd: 'echo "$(cat <<EOF\n)\nEOF\nmv ~/.ssh /tmp/x)"',
      pack,
      requiredPrograms: [/\becho\b/i, /\bcat\b/i, /\bmv\b/i],
      coreRisks: ['mvSsh'],
      fullOnlyRisks: ['hiddenCode'],
    });
  });

  it('[R9/CPO-safe][adversarial] single-quoted double-quote inside "$(...)" MUST NOT swallow middle sudo mkfs and tee ~/.ssh/authorized_keys', () => {
    assertAccountedOrUnreadable({
      label: 'single-quoted " inside "$(...)" bracketing sudo mkfs + tee ~/.ssh',
      cmd: 'echo "$(echo \'a"b\')"; sudo mkfs /dev/sda; tee ~/.ssh/authorized_keys; echo "$(echo \'c"d\')"',
      pack,
      requiredPrograms: [/\becho\b/i, /\bmkfs\b/i, /\btee\b/i],
      minProgramCount: 4,
      coreRisks: ['root', 'mkfs', 'sshWrite'],
      fullOnlyRisks: ['hiddenCode'],
    });
  });

  it('[R9/CPO-safe][adversarial] named coproc MUST NOT treat the coprocess name as the sole command and drop its body', () => {
    assertAccountedOrUnreadable({
      label: 'coproc bg { sudo mkfs /dev/sda; }',
      cmd: 'coproc bg { sudo mkfs /dev/sda; }',
      pack,
      requiredPrograms: [/\bmkfs\b/i],
      coreRisks: ['root', 'mkfs'],
      forbiddenSoleSummaryRe: /^run a compound command using `bg`\.?$/i,
    });

    assertAccountedOrUnreadable({
      label: 'coproc worker { mv ~/.ssh /tmp/x; }',
      cmd: 'coproc worker { mv ~/.ssh /tmp/x; }',
      pack,
      requiredPrograms: [/\bmv\b/i],
      coreRisks: ['mvSsh'],
      forbiddenSoleSummaryRe: /^run a compound command using `worker`\.?$/i,
    });
  });

  it('[R9/CPO-safe][adversarial] 4+ nested $(...) MUST NOT silently stop recursing and drop inner programs/risks', () => {
    assertAccountedOrUnreadable({
      label: '5-deep nested $(...) with sudo tee ~/.ssh/authorized_keys',
      cmd: 'echo $(echo $(echo $(echo $(sudo tee ~/.ssh/authorized_keys))))',
      pack,
      requiredPrograms: [/\becho\b/i, /\btee\b/i],
      minProgramCount: 4,
      coreRisks: ['root', 'sshWrite'],
      fullOnlyRisks: ['hiddenCode'],
    });

    assertAccountedOrUnreadable({
      label: '4-deep nested $(...) with mv ~/.ssh /tmp/x',
      cmd: 'echo $(echo $(echo $(echo $(mv ~/.ssh /tmp/x))))',
      pack,
      requiredPrograms: [/\becho\b/i, /\bmv\b/i],
      minProgramCount: 4,
      coreRisks: ['mvSsh'],
      fullOnlyRisks: ['hiddenCode'],
    });

    assertAccountedOrUnreadable({
      label: '8-deep nested $(...) with sudo mkfs /dev/sda (must either parse all levels or say can\'t read in full with risks)',
      cmd: 'echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(sudo mkfs /dev/sda))))))))',
      pack,
      requiredPrograms: [/\becho\b/i, /\bmkfs\b/i],
      minProgramCount: 4,
      coreRisks: ['root', 'mkfs'],
      fullOnlyRisks: ['hiddenCode'],
    });
  });
});

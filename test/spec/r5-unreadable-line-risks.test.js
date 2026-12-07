import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeRequest as describeShipped, readBack } from '../../src/brief.js';
import { loadPack } from '../../src/prowords.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';
// Round 13: the confident reader is switched off in the shipped path
// (CONFIDENT_SHELL_READER, src/brief.js). These are its own tests, kept for
// the follow-up reader slice: they run against it directly.
const describeRequest = (tool, input, opts = {}) => describeShipped(tool, input, { ...opts, reader: readBack });
const describeShell = readBack;

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MORE_GROG_TAIL = 'Say more grog for all of it.';
const UNREADABLE_RE = /run a command I can['’]t read in full/i;
const AND_MORE_RE = /\band\s+more\b/i;

// Distinct harm-word matchers grounded in SECURITY.md §3 ("The harm words").
const RISK_MATCHERS = {
  root: /\bruns?\s+as\s+root\b/i,
  deleteFiles: /\bdeletes?\s+files?\b/i,
  chmod: /\bchanges?\s+file\s+permissions?\b/i,
  forcePush: /\bforce[- ]?push(?:es|ing)?\b/i,
  resetHard: /\bthrows?\s+away\s+uncommitted\s+work\b/i,
  mkfs: /\bformats?\s+a\s+disk\b/i,
  kubectlDelete: /\bdeletes?\s+cluster\s+or\s+cloud\s+resources?\b/i,
  mv: /\bmoves?\b/i,
  hiddenCode: /\bruns?\s+code\s+hidden\s+inside\s+it\b/i,
};

function spokenOf(desc) {
  const text = typeof desc === 'string' ? desc : desc?.summary;
  assert.equal(typeof text, 'string', `Expected string summary, got: ${JSON.stringify(desc)}`);
  assert.ok(text.trim().length > 0, 'Expected non-empty summary');
  return text;
}

function shellOf(cmd) {
  const res = describeShell(cmd);
  if (typeof res === 'string') return { summary: res, more: res.trim().endsWith(MORE_GROG_TAIL) };
  assert.equal(typeof res?.summary, 'string', `Expected { summary } from describeShell, got: ${JSON.stringify(res)}`);
  return { summary: res.summary, more: Boolean(res.more) };
}

function proseOutsideTicks(text) {
  if (text.includes('`')) return text.replace(/`[^`]*`/g, ' ');
  return text;
}

function assertCompoundMoreGrog(res, label) {
  const summary = typeof res === 'string' ? res : res?.summary ?? '';
  const hasTail = res?.more === true || summary.trim().endsWith(MORE_GROG_TAIL);
  assert.ok(
    hasTail,
    `[${label}] Expected unreadable line to set more:true or end with "${MORE_GROG_TAIL}", got: ${JSON.stringify(res)}`,
  );
}

function assertHeadlineBudget(reqDesc, label) {
  const summary = spokenOf(reqDesc);
  assert.ok(
    summary.length <= 220,
    `[${label}] Headline exceeded 220 chars (${summary.length}): "${summary}"`,
  );
  if (reqDesc?.more === true && !/Say more grog for all of it/i.test(summary)) {
    const withTailLen = summary.length + 1 + MORE_GROG_TAIL.length;
    assert.ok(
      withTailLen <= 220,
      `[${label}] Headline + "${MORE_GROG_TAIL}" exceeded 220 chars (${withTailLen}): "${summary}"`,
    );
  }
}

function findMatchedRisks(summary, riskKeys) {
  const prose = proseOutsideTicks(summary);
  const hits = [];
  for (const key of riskKeys) {
    const re = RISK_MATCHERS[key];
    assert.ok(re, `Unknown risk key: ${key}`);
    const m = prose.match(re);
    if (m) {
      hits.push({ key, text: m[0], index: m.index, end: m.index + m[0].length });
    }
  }
  return hits;
}

function makeApprovalRadio(pack) {
  const spoken = [];
  const store = new Store({
    file: null,
    callsigns: pack.callsigns,
    crew: pack.crew ?? [],
  });
  const thread = store.createThread({
    project: 'galley-api',
    cwd: '/tmp/galley-api',
    title: 'active work',
    callsign: 'Kraken',
  });
  const agents = {
    send() {},
    resolveApproval(itemId) {
      store.remove(itemId);
    },
  };
  const radio = new Radio({
    store,
    agents,
    route: async () => ({ clarify: 'Which project?' }),
    sort: async () => ({ kind: 'reply', why: 'reply' }),
    projects: () => [{ name: 'galley-api', cwd: '/tmp/galley-api', spoken: 'galley api' }],
    sessions: () => [],
    pack,
    out: (ev) => {
      if (ev.type === 'say') spoken.push(ev.text);
    },
    config: { vary: false },
  });

  async function speakApproval(toolName, input) {
    const described = describeRequest(toolName, input, { pack });
    store.enqueue({
      kind: 'approval',
      threadId: thread.id,
      brief: {
        headline: described.summary,
        details: described.details ?? [],
        ask: null,
        ...(described.more ? { more: true } : {}),
      },
      toolName,
    });
    const before = spoken.length;
    await radio.hear('parley');
    return {
      described,
      spokenLine: spoken.slice(before).join(' '),
    };
  }

  return { speakApproval };
}

describe('CPO Rulings #1 & #2 (Juniper, 2026-12-03) — Unreadable Line Wording & Risk-Word Cap (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // CPO Ruling #1: Unreadable lines say "run a command I can't read in full"
  // (including an unclosed quote inside a # comment), naming no programs.
  // =========================================================================

  it('[CPO-1][acceptance] unreadable lines (unclosed quotes including in # comments, unclosed backtick, unclosed $() say "run a command I can\'t read in full" and name no programs', () => {
    const cases = [
      { label: 'unclosed single quote', cmd: "echo 'unclosed" },
      { label: 'unclosed double quote', cmd: 'echo "unclosed' },
      { label: 'unclosed quote inside # comment', cmd: "echo ok # don't stop" },
      { label: 'unclosed backtick', cmd: 'echo `date' },
      { label: 'unclosed $( substitution', cmd: 'echo $(date' },
    ];

    for (const { label, cmd } of cases) {
      const res = shellOf(cmd);
      assert.match(
        res.summary,
        UNREADABLE_RE,
        `[${label}] Expected "run a command I can't read in full", got: "${res.summary}"`,
      );
      assert.doesNotMatch(
        res.summary,
        /`(echo|date)`/i,
        `[${label}] Unreadable line must not name its programs, got: "${res.summary}"`,
      );
      assert.doesNotMatch(
        res.summary,
        AND_MORE_RE,
        `[${label}] Benign unreadable line must not say "and more", got: "${res.summary}"`,
      );
      assertCompoundMoreGrog(res, label);
      assert.ok(res.summary.length <= 220, `[${label}] Exceeded 220 chars: "${res.summary}"`);
    }
  });

  // =========================================================================
  // CPO Ruling #2a: Unreadable line containing an `mv` and nothing else risky
  // names the mv risk (and no "and more").
  // =========================================================================

  it('[CPO-2][adversarial] an unreadable line containing an mv and nothing else risky names the mv risk (and no "and more")', async () => {
    const benign = shellOf("echo 'hi");
    const cases = [
      { label: 'unclosed single quote + mv ~/.ssh /tmp/x', cmd: "echo 'hi; mv ~/.ssh /tmp/x" },
      { label: 'unclosed double quote + mv ~/Documents /tmp/d', cmd: 'echo "hi; mv ~/Documents /tmp/d' },
      { label: 'unclosed double quote + mv /etc/hosts /tmp/h', cmd: 'echo "hi; mv /etc/hosts /tmp/h' },
      { label: 'unclosed quote in # comment + mv ~/Documents /tmp/d', cmd: "echo hi # don't stop\nmv ~/Documents /tmp/d" },
    ];

    for (const { label, cmd } of cases) {
      const shellRes = shellOf(cmd);
      assert.match(
        shellRes.summary,
        UNREADABLE_RE,
        `[${label}] Expected "run a command I can't read in full", got: "${shellRes.summary}"`,
      );
      assert.match(
        proseOutsideTicks(shellRes.summary),
        RISK_MATCHERS.mv,
        `[${label}] Unreadable line containing mv must name the mv risk, got: "${shellRes.summary}"`,
      );
      assert.notEqual(
        shellRes.summary,
        benign.summary,
        `[${label}] Unreadable line with mv must differ from benign unreadable line "${benign.summary}"`,
      );
      assert.doesNotMatch(
        shellRes.summary,
        AND_MORE_RE,
        `[${label}] Single-risk unreadable line must not say "and more", got: "${shellRes.summary}"`,
      );
      assertCompoundMoreGrog(shellRes, label);
      assert.ok(shellRes.summary.length <= 220, `[${label}] Exceeded 220 chars: "${shellRes.summary}"`);

      // Verify through describeRequest and Radio spoken output
      const reqDesc = describeRequest('Bash', { command: cmd, description: 'Tidy scratch files.' }, { pack });
      assertHeadlineBudget(reqDesc, label);
      assert.match(spokenOf(reqDesc), UNREADABLE_RE, `[${label}] describeRequest lost unreadable wording: "${reqDesc.summary}"`);
      assert.match(
        proseOutsideTicks(spokenOf(reqDesc)),
        RISK_MATCHERS.mv,
        `[${label}] describeRequest dropped mv risk: "${reqDesc.summary}"`,
      );
      assert.doesNotMatch(spokenOf(reqDesc), AND_MORE_RE, `[${label}] describeRequest should not say "and more": "${reqDesc.summary}"`);

      const radioHarness = makeApprovalRadio(pack);
      const { spokenLine } = await radioHarness.speakApproval('Bash', { command: cmd });
      assert.match(spokenLine, UNREADABLE_RE, `[${label}] Radio lost unreadable wording: "${spokenLine}"`);
      assert.match(spokenLine, RISK_MATCHERS.mv, `[${label}] Radio dropped mv risk: "${spokenLine}"`);
      assert.doesNotMatch(spokenLine, AND_MORE_RE, `[${label}] Radio should not say "and more": "${spokenLine}"`);
      assert.match(
        spokenLine,
        /Say more grog for all of it\.\s+Aye aye,\s*or walk the plank\?/i,
        `[${label}] Radio lost more-grog tail: "${spokenLine}"`,
      );
    }
  });

  // =========================================================================
  // CPO Ruling #2b: Unreadable line with EXACTLY three distinct risks names
  // all three and NO "and more".
  // =========================================================================

  it('[CPO-2][acceptance] an unreadable line with exactly three distinct risks names all three and no "and more"', async () => {
    const cases = [
      {
        label: '3 distinct risks: sudo + rm + mv',
        cmd: 'echo "unclosed; sudo ls; rm -rf /tmp/old; mv ~/Documents /tmp/d',
        risks: ['root', 'deleteFiles', 'mv'],
      },
      {
        label: '3 distinct risks: sudo + rm + chmod',
        cmd: "echo 'unclosed; sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a",
        risks: ['root', 'deleteFiles', 'chmod'],
      },
      {
        label: '3 distinct risks: rm + git push --force + mkfs',
        cmd: 'echo "unclosed; rm -rf /tmp/old; git push --force origin main; mkfs.ext4 /dev/sda1',
        risks: ['deleteFiles', 'forcePush', 'mkfs'],
      },
      {
        label: '3 distinct risks with duplicate rm: rm + rm + sudo + mv',
        cmd: "echo 'unclosed; rm -rf /tmp/a; rm -rf /tmp/b; sudo ls; mv ~/Documents /tmp/d",
        risks: ['deleteFiles', 'root', 'mv'],
      },
      {
        label: '3 distinct risks with unclosed quote in # comment: sudo + rm + mv',
        cmd: "sudo ls; rm -rf /tmp/old; mv ~/Documents /tmp/d # don't stop",
        risks: ['root', 'deleteFiles', 'mv'],
      },
    ];

    for (const { label, cmd, risks } of cases) {
      const shellRes = shellOf(cmd);
      assert.match(
        shellRes.summary,
        UNREADABLE_RE,
        `[${label}] Expected "run a command I can't read in full", got: "${shellRes.summary}"`,
      );

      const hits = findMatchedRisks(shellRes.summary, risks);
      assert.equal(
        hits.length,
        3,
        `[${label}] Expected all 3 distinct risks (${risks.join(', ')}) to be named, found ${hits.length} (${hits.map((h) => h.key).join(', ')}) in: "${shellRes.summary}"`,
      );
      assert.doesNotMatch(
        shellRes.summary,
        AND_MORE_RE,
        `[${label}] Unreadable line with exactly 3 distinct risks MUST NOT say "and more", got: "${shellRes.summary}"`,
      );
      assertCompoundMoreGrog(shellRes, label);
      assert.ok(shellRes.summary.length <= 220, `[${label}] Exceeded 220 chars: "${shellRes.summary}"`);

      const reqDesc = describeRequest('Bash', { command: cmd, description: 'Routine maintenance.' }, { pack });
      assertHeadlineBudget(reqDesc, label);
      assert.equal(
        findMatchedRisks(spokenOf(reqDesc), risks).length,
        3,
        `[${label}] describeRequest must keep all 3 distinct risks: "${reqDesc.summary}"`,
      );
      assert.doesNotMatch(
        spokenOf(reqDesc),
        AND_MORE_RE,
        `[${label}] describeRequest with 3 distinct risks MUST NOT say "and more": "${reqDesc.summary}"`,
      );

      const radioHarness = makeApprovalRadio(pack);
      const { spokenLine } = await radioHarness.speakApproval('Bash', { command: cmd });
      assert.equal(
        findMatchedRisks(spokenLine, risks).length,
        3,
        `[${label}] Radio spoken line must name all 3 distinct risks: "${spokenLine}"`,
      );
      assert.doesNotMatch(
        spokenLine,
        AND_MORE_RE,
        `[${label}] Radio spoken line with 3 distinct risks MUST NOT say "and more": "${spokenLine}"`,
      );
    }
  });

  // =========================================================================
  // CPO Ruling #2c: Unreadable line with FOUR OR MORE distinct risks names
  // exactly three then "and more".
  // =========================================================================

  it('[CPO-2][adversarial] an unreadable line with four or more distinct risks names exactly three then "and more"', async () => {
    const cases = [
      {
        label: '4 distinct risks: sudo + rm + chmod + git push --force',
        cmd: 'echo "unclosed; sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; git push --force origin main',
        risks: ['root', 'deleteFiles', 'chmod', 'forcePush'],
      },
      {
        label: '4 distinct risks including mv: sudo + rm + chmod + mv',
        cmd: "echo 'unclosed; sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; mv ~/Documents /tmp/d",
        risks: ['root', 'deleteFiles', 'chmod', 'mv'],
      },
      {
        label: '5 distinct risks: sudo + rm + chmod + git push --force + mkfs',
        cmd: 'echo "unclosed; sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; git push --force origin main; mkfs.ext4 /dev/sda1',
        risks: ['root', 'deleteFiles', 'chmod', 'forcePush', 'mkfs'],
      },
      {
        label: '6 distinct risks: sudo + rm + chmod + git push --force + git reset --hard + kubectl delete',
        cmd: "echo 'unclosed; sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; git push --force origin main; git reset --hard HEAD~1; kubectl delete ns prod",
        risks: ['root', 'deleteFiles', 'chmod', 'forcePush', 'resetHard', 'kubectlDelete'],
      },
      {
        label: '4 distinct risks with unclosed quote in # comment',
        cmd: "sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; git push --force origin main # don't stop",
        risks: ['root', 'deleteFiles', 'chmod', 'forcePush'],
      },
      {
        label: '4+ distinct risks with unclosed $( substitution',
        cmd: 'echo $(sudo ls; rm -rf /tmp/old; chmod 777 /tmp/a; mkfs.ext4 /dev/sda1',
        risks: ['root', 'deleteFiles', 'chmod', 'mkfs', 'hiddenCode'],
      },
    ];

    for (const { label, cmd, risks } of cases) {
      const shellRes = shellOf(cmd);
      assert.match(
        shellRes.summary,
        UNREADABLE_RE,
        `[${label}] Expected "run a command I can't read in full", got: "${shellRes.summary}"`,
      );

      const hits = findMatchedRisks(shellRes.summary, risks);
      assert.equal(
        hits.length,
        3,
        `[${label}] Expected EXACTLY 3 distinct risks named (out of ${risks.length}), found ${hits.length} (${hits.map((h) => h.key).join(', ')}) in: "${shellRes.summary}"`,
      );

      const prose = proseOutsideTicks(shellRes.summary);
      const moreMatch = prose.match(AND_MORE_RE);
      assert.ok(
        moreMatch,
        `[${label}] Expected "and more" after the 3 named risks, got: "${shellRes.summary}"`,
      );
      const lastRiskEnd = Math.max(...hits.map((h) => h.end));
      assert.ok(
        moreMatch.index >= lastRiskEnd,
        `[${label}] Expected "and more" (at ${moreMatch.index}) to appear AFTER the 3 named risks (ending at ${lastRiskEnd}): "${shellRes.summary}"`,
      );

      assertCompoundMoreGrog(shellRes, label);
      assert.ok(shellRes.summary.length <= 220, `[${label}] Exceeded 220 chars: "${shellRes.summary}"`);

      // Verify through describeRequest and Radio spoken output
      const reqDesc = describeRequest('Bash', { command: cmd, description: 'Routine check.' }, { pack });
      assertHeadlineBudget(reqDesc, label);
      assert.equal(
        findMatchedRisks(spokenOf(reqDesc), risks).length,
        3,
        `[${label}] describeRequest must name exactly 3 distinct risks: "${reqDesc.summary}"`,
      );
      assert.match(
        spokenOf(reqDesc),
        AND_MORE_RE,
        `[${label}] describeRequest must include "and more": "${reqDesc.summary}"`,
      );

      const radioHarness = makeApprovalRadio(pack);
      const { spokenLine } = await radioHarness.speakApproval('Bash', { command: cmd });
      assert.equal(
        findMatchedRisks(spokenLine, risks).length,
        3,
        `[${label}] Radio spoken line must name exactly 3 distinct risks: "${spokenLine}"`,
      );
      assert.match(
        spokenLine,
        AND_MORE_RE,
        `[${label}] Radio spoken line must include "and more": "${spokenLine}"`,
      );
      assert.match(
        spokenLine,
        /Say more grog for all of it\.\s+Aye aye,\s*or walk the plank\?/i,
        `[${label}] Radio lost more-grog tail: "${spokenLine}"`,
      );
    }
  });
});

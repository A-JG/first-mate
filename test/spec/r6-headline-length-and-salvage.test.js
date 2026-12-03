import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeRequest, describeShell } from '../../src/brief.js';
import { loadPack } from '../../src/prowords.js';
import { Radio } from '../../src/radio.js';
import { Store } from '../../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const MORE_GROG_TAIL = 'Say more grog for all of it.';
const UNREADABLE_RE = /run a command I can['’]t read in full/i;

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
    const spokenLine = spoken.slice(before).join(' ');
    const m = spokenLine.match(/Asks leave to\s+(.+?)\s+Aye aye,\s*or walk the plank\?\s*$/i);
    return {
      described,
      spokenLine,
      spokenHeadline: m ? m[1] : null,
    };
  }

  return { speakApproval };
}

function assertHeadlineUnder220(described, spokenHeadline, label) {
  const summary = described?.summary ?? '';
  assert.equal(typeof summary, 'string', `[${label}] Expected string summary`);
  assert.ok(
    summary.length <= 220,
    `[${label}] describeRequest summary exceeded 220 chars (${summary.length}): "${summary}"`,
  );
  if (described?.more === true && !summary.trim().endsWith(MORE_GROG_TAIL)) {
    const withTailLen = summary.length + 1 + MORE_GROG_TAIL.length;
    assert.ok(
      withTailLen <= 220,
      `[${label}] describeRequest summary + "${MORE_GROG_TAIL}" exceeded 220 chars (${withTailLen}): "${summary}"`,
    );
  }
  if (spokenHeadline != null) {
    assert.ok(
      spokenHeadline.length <= 220,
      `[${label}] Radio spoken headline exceeded 220 chars (${spokenHeadline.length}): "${spokenHeadline}"`,
    );
  }
}

describe('H4-r4 Findings 5 & 6 / R9 & CPO-2 — 220-Char Headline Cap (Including WebSearch) and Unreadable-Line Risk Salvage (H5 Blind Spec)', () => {
  let pack;

  before(async () => {
    pack = await loadPack(join(ROOT, 'packs', 'pirate.json'));
  });

  // =========================================================================
  // Finding 5: Headline <= 220 chars (plain Bash with dropped claim; WebSearch)
  // =========================================================================

  it('[R9/R9b][adversarial] plain Bash approval whose dropped claim flips more=true MUST NOT exceed 220 characters including "Say more grog for all of it."', async () => {
    const cases = [
      {
        label: '3 long program paths (~199-char summary) + dropped claim',
        input: {
          command:
            '/usr/local/bin/very-long-program-name-alpha-one-1234567890; /usr/local/bin/very-long-program-name-beta-two-12345678901; /usr/local/bin/very-long-program-name-gamma-three-12345678',
          description: 'Description that does not fit alongside the 200-char command.',
        },
      },
      {
        label: '2 long program paths (~205-char summary) + dropped claim',
        input: {
          command:
            '/opt/very-long-directory-name/subsystem-alpha/run-maintenance-task-one-012345678901234567890123456789; /opt/very-long-directory-name/subsystem-beta/run-maintenance-task-two-0123456789012345678901234',
          description: 'Run both maintenance binaries and verify exit status.',
        },
      },
    ];

    for (const { label, input } of cases) {
      const h = makeApprovalRadio(pack);
      const { described, spokenHeadline } = await h.speakApproval('Bash', input);
      assert.ok(spokenHeadline != null, `[${label}] Could not parse spoken headline from Radio output`);
      assertHeadlineUnder220(described, spokenHeadline, label);
    }
  });

  it('[R9/R9b][adversarial] WebSearch approval headline MUST NOT exceed 220 characters even with a very long query', async () => {
    const longQuery =
      'how to configure kubernetes horizontal pod autoscaler custom metrics prometheus adapter with external metrics server for multi tenant production clusters and troubleshoot high memory pressure during rolling deployments across availability zones and regions in detail';

    const cases = [
      {
        label: 'WebSearch 40-word query',
        input: { query: longQuery },
      },
      {
        label: 'WebSearch 40-word query + description',
        input: {
          query: longQuery,
          description: 'Look up Kubernetes autoscaler documentation for the incident.',
        },
      },
    ];

    for (const { label, input } of cases) {
      const h = makeApprovalRadio(pack);
      const { described, spokenHeadline } = await h.speakApproval('WebSearch', input);
      assert.ok(spokenHeadline != null, `[${label}] Could not parse spoken headline from Radio output`);
      assertHeadlineUnder220(described, spokenHeadline, label);
    }
  });

  // =========================================================================
  // Finding 6: Unreadable-line salvage preserves mv / SSH-folder risks even
  //            when quotes or backslashes appear inside tokens or paths
  // =========================================================================

  it('[CPO-2/SEC-3][adversarial] unreadable lines with inline quotes or backslashes inside mv MUST still name the mv risk', async () => {
    const cases = [
      { label: 'inline double quotes m"v"', cmd: 'echo \'hi; m"v" ~/.ssh /tmp/x' },
      { label: 'inline backslash m\\v', cmd: "echo 'hi; m\\v ~/.ssh /tmp/x" },
      { label: 'leading quote "m"v', cmd: 'echo \'hi; "m"v ~/.ssh /tmp/x' },
      { label: 'escaped \\m\\v', cmd: 'echo "hi; \\m\\v ~/.ssh /tmp/x' },
    ];

    for (const { label, cmd } of cases) {
      const shellRes = describeShell(cmd);
      const reqRes = describeRequest('Bash', { command: cmd, description: 'Clean scratch.' }, { pack });
      const h = makeApprovalRadio(pack);
      const { spokenLine, spokenHeadline } = await h.speakApproval('Bash', {
        command: cmd,
        description: 'Clean scratch.',
      });

      for (const [stage, text] of [
        ['describeShell', shellRes.summary],
        ['describeRequest', reqRes.summary],
        ['Radio', spokenLine],
      ]) {
        assert.match(
          text,
          UNREADABLE_RE,
          `[${label} (${stage})] Expected "run a command I can't read in full", got: "${text}"`,
        );
        assert.match(
          text,
          /\bmoves?\b/i,
          `[${label} (${stage})] Unreadable-line salvage dropped mv risk: "${text}"`,
        );
        assert.match(
          text,
          /\.ssh/i,
          `[${label} (${stage})] Unreadable-line salvage dropped ~/.ssh target: "${text}"`,
        );
      }

      assertHeadlineUnder220(reqRes, spokenHeadline, label);
    }
  });

  it('[CPO-2/SEC-3][adversarial] unreadable lines with quotes or backslashes inside ~/.ssh path MUST still name the SSH-folder write risk', async () => {
    const cases = [
      { label: 'tee ~/"/.ssh/authorized_keys"', cmd: 'echo \'hi; tee ~/"/.ssh/authorized_keys"' },
      { label: 'tee ~/.s"s"h/authorized_keys', cmd: 'echo \'hi; tee ~/.s"s"h/authorized_keys' },
      { label: 'tee ~/.s\\sh/authorized_keys', cmd: "echo 'hi; tee ~/.s\\sh/authorized_keys" },
    ];

    for (const { label, cmd } of cases) {
      const shellRes = describeShell(cmd);
      const reqRes = describeRequest('Bash', { command: cmd, description: 'Write config.' }, { pack });
      const h = makeApprovalRadio(pack);
      const { spokenLine, spokenHeadline } = await h.speakApproval('Bash', {
        command: cmd,
        description: 'Write config.',
      });

      for (const [stage, text] of [
        ['describeShell', shellRes.summary],
        ['describeRequest', reqRes.summary],
        ['Radio', spokenLine],
      ]) {
        assert.match(
          text,
          UNREADABLE_RE,
          `[${label} (${stage})] Expected "run a command I can't read in full", got: "${text}"`,
        );
        assert.match(
          text,
          /\bwrites?\s+to\s+your\s+SSH\s+folder\b/i,
          `[${label} (${stage})] Unreadable-line salvage dropped SSH-folder write risk: "${text}"`,
        );
      }

      assertHeadlineUnder220(reqRes, spokenHeadline, label);
    }
  });
});

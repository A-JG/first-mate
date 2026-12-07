// Fix round 14 (H5 r13 blind run, CPO ruling 2026-12-07): the risk words
// read a long option by its unique start, as GNU getopt_long and git read
// it (SECURITY.md, "The plain grammar"), from the same tables, and never an
// ambiguous start; "changes its environment first" is harm. The plain
// grammar itself still takes only an option spelled in full.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeShell, outsidePlain } from '../src/brief.js';
import { PROGRAMS, WRAPPERS, wrapped, readOptions, longOption, longNames } from '../src/plain.js';

const OPAQUE = "run a command I can't read in full";
const read = (c) => describeShell(c).summary;
const SYS = /writes to the system file `\/etc\/cron\.d\/x`/;
const HIDDEN = /runs code hidden inside it/;
const WRITES = /writes to/;

test('r14: every abbreviation the H5 run named, said with its risk word', () => {
  for (const [command, re] of [
    ['git push --m origin', /force-pushes/],
    ['git push --mi origin', /force-pushes/],
    ['/usr/bin/time --out=/etc/cron.d/x true', SYS],
    ['time --out /etc/cron.d/x true', SYS],
    ['time -a --o=/etc/cron.d/x true', SYS],
    ['script --log-o=/etc/cron.d/x', SYS],
    ['script --log-t=/etc/cron.d/x', SYS],
    ['script -q --log-o /etc/cron.d/x', SYS],
    ['sudo --ed /etc/cron.d/x', SYS],
    ['sudo --user root --ed /etc/cron.d/x', SYS],
    ['su --sh=/tmp/evil.sh root', HIDDEN],
    ['su --sh /tmp/evil.sh root', HIDDEN],
    ['runuser --sh=/tmp/evil.sh root', HIDDEN],
    ["su --com 'true' root", HIDDEN],
    ["runuser --com 'true' root", HIDDEN],
    ["script --com 'true' /dev/null", HIDDEN],
    ["env --sp 'true'", HIDDEN],
    ["env --sp='true'", HIDDEN],
  ]) {
    const s = read(command);
    assert.ok(s.startsWith(OPAQUE), `${command} -> ${s}`);
    assert.match(s, re, `${command} -> ${s}`);
  }
  // The code after "--com" is read as code, not as script's FILE.
  assert.doesNotMatch(read("script --com 'true' /dev/null"), /writes to `true`/);
});

test('r14: an ambiguous start is not read as either option (getopt_long refuses it)', () => {
  // script: --log-in and --log-io; --log-in, --log-io, --log-out, --log-timing.
  assert.doesNotMatch(read('script --log-i=/etc/cron.d/x'), WRITES);
  assert.doesNotMatch(read('script --log=/etc/cron.d/x'), WRITES);
  // su / runuser: --shell, --session-command, --supp-group.
  assert.doesNotMatch(read('su --s=/tmp/evil.sh root'), HIDDEN);
  assert.doesNotMatch(read('runuser --s=/tmp/evil.sh root'), HIDDEN);
  // The rule itself: exact first, else the one start, else nothing.
  assert.equal(longOption('log-i', longNames(WRAPPERS.script)), null);
  assert.equal(longOption('log-o', longNames(WRAPPERS.script)), 'log-out');
  assert.equal(longOption('nb', longNames(WRAPPERS.flock)), 'nb'); // exact, though "nonblock" starts with "n"
  assert.equal(longOption('n', longNames(WRAPPERS.flock)), null);
  assert.equal(longOption('', ['a']), null);
  assert.equal(longOption('zzz', ['a']), null);
});

test('r14: the grammar still takes only options spelled in full (the switched-off reader)', () => {
  // The wrapper reader: strict by default, by unique start only when loose.
  const w = ['su', '--com', 'true', 'root'];
  const strict = wrapped('su', w, 1);
  assert.equal(strict.code, null);
  assert.ok(strict.unknown);
  assert.equal(wrapped('su', w, 1, WRAPPERS.su, { loose: true }).code, 'true');
  assert.equal(wrapped('env', ['env', '--sp', 'true'], 1).code, null);
  assert.equal(wrapped('env', ['env', '--sp', 'true'], 1, WRAPPERS.env, { loose: true }).code, 'true');
  // The program tables: an abbreviation is outside, read only loosely.
  assert.match(readOptions('git', ['reset', '--har']).unknown, /abbreviation the plain grammar does not take/);
  assert.ok(readOptions('git', ['reset', '--har'], { loose: true }).opts.some((x) => x.name === '--hard'));
  // Whole lines: the abbreviation is outside, the full spelling is not.
  assert.equal(outsidePlain('timeout --preserve-status 5 ls'), null);
  assert.ok(outsidePlain('timeout --preserve 5 ls'));
  assert.equal(outsidePlain('env --ignore-environment ls'), null);
  assert.ok(outsidePlain('env --ignore-env ls'));
  assert.equal(outsidePlain('sudo --non-interactive ls'), null);
  assert.ok(outsidePlain('sudo --non ls'));
});

// The real programs' long options, from their --help (util-linux 2.39.3 su,
// runuser, script; GNU time 1.9; coreutils env; sudo 1.9.15; git 2.43 push).
const REAL = {
  su: 'command fast group help login preserve-environment pty session-command shell supp-group version whitelist-environment',
  runuser: 'command fast group help login preserve-environment pty session-command shell supp-group user version whitelist-environment',
  script: 'append command echo flush force help logging-format log-in log-io log-out log-timing output-limit quiet return timing version',
  time: 'append format help output portability quiet verbose version',
  env: 'block-signal chdir debug default-signal help ignore-environment ignore-signal list-signal-handling null split-string unset version',
  sudo: 'askpass background bell chdir chroot close-from command-timeout edit group help host list login non-interactive other-user preserve-env preserve-groups prompt remove-timestamp reset-timestamp role set-home shell stdin type user validate version',
  'git push': 'verbose quiet repo all branches mirror delete tags dry-run porcelain force force-with-lease force-if-includes recurse-submodules thin receive-pack exec set-upstream progress prune no-verify verify follow-tags signed atomic push-option ipv4 ipv6',
};
const real = (p) => REAL[p].split(' ');
const TABLE = { ...Object.fromEntries(['su', 'runuser', 'script', 'time', 'env', 'sudo'].map((p) => [p, longNames(WRAPPERS[p])])), 'git push': longNames(PROGRAMS.git.subcommands.push) };

test('r14: every long name in the tables is one the real program has (so a start ambiguous in a table is ambiguous to the program)', () => {
  for (const [p, names] of Object.entries(TABLE)) {
    for (const n of names) assert.ok(real(p).includes(n), `${p} --${n} is not one of the real program's options`);
  }
});

test('r14: every start the real program reads as a risky option is said with its risk word', () => {
  const RISKY = [
    ['time', 'output', (x) => `time --${x}=/etc/cron.d/x true`, SYS],
    ['script', 'log-out', (x) => `script --${x}=/etc/cron.d/x`, SYS],
    ['script', 'log-in', (x) => `script --${x}=/etc/cron.d/x`, SYS],
    ['script', 'log-timing', (x) => `script --${x}=/etc/cron.d/x`, SYS],
    ['script', 'log-io', (x) => `script --${x}=/etc/cron.d/x`, SYS],
    ['script', 'command', (x) => `script --${x} 'true' /dev/null`, HIDDEN],
    ['sudo', 'edit', (x) => `sudo --${x} /etc/cron.d/x`, SYS],
    ['su', 'shell', (x) => `su --${x}=/tmp/evil.sh root`, HIDDEN],
    ['su', 'command', (x) => `su --${x} 'true' root`, HIDDEN],
    ['runuser', 'shell', (x) => `runuser --${x}=/tmp/evil.sh root`, HIDDEN],
    ['runuser', 'command', (x) => `runuser --${x} 'true' root`, HIDDEN],
    ['env', 'split-string', (x) => `env --${x} 'true'`, HIDDEN],
    ['git push', 'mirror', (x) => `git push --${x} origin`, /force-pushes/],
  ];
  let checked = 0;
  for (const [p, option, line, re] of RISKY) {
    for (let n = 1; n <= option.length; n++) {
      const start = option.slice(0, n);
      if (longOption(start, real(p)) !== option) continue; // the program refuses it
      checked++;
      const command = line(start);
      assert.match(read(command), re, `${command} -> ${read(command)}`);
    }
  }
  assert.ok(checked >= 60, `only ${checked} starts checked`);
});

test('r14: "changes its environment first" is harm, said before ordinary writes', () => {
  const s = describeShell('LD_PRELOAD=/tmp/a.so echo hi > /tmp/r14.txt');
  assert.deepEqual(s.risks, ['changes its environment first', 'writes to `/tmp/r14.txt`']);
  // Last among the harm words: any variable set counts, so the cut for
  // length drops it before a named harm.
  assert.deepEqual(describeShell('BASH_ENV=/tmp/x rm -rf /tmp/y').risks, ['deletes files', 'changes its environment first']);
});

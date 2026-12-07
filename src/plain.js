// The plain grammar: the part of shell grammar a command line must keep to
// for the dispatcher to read it back with confidence (SECURITY.md, "The plain
// grammar"). It is an allowlist. A line is inside only if it tokenizes
// completely under the small grammar below, and every program word, every
// wrapper option and every program's subcommand is in the tables below.
// Anything not positively recognised (a character, an operator, an option
// form, a program, a wrapper usage) puts the line outside, and the line is
// read back as "a command I can't read in full", with the risk words found by
// scanning the whole text (salvageRisks in src/brief.js).
//
// The tables here are what SECURITY.md lists: test/r11-plain-grammar.test.js
// checks the two say the same, item by item.
//
// Narrow on purpose (CPO, 2026-12-03: ship it narrow; widening is the next
// slice): a false "can't read in full" costs the operator a "more grog"; a
// confident read-back that leaves out a step can cost a home folder.
import { basename } from 'node:path';

// ---- tokens ----
// Characters a word may have outside quotes.
export const WORD_CHARS = 'A-Z a-z 0-9 _ @ % + = : , . / ~ -';
// The tokenizer reads these tables themselves (WORD_CHARS, OPERATORS,
// REDIRECTS), so what SECURITY.md lists is what is taken.
const WORD = new RegExp(`^[${WORD_CHARS.split(' ').join('')}]$`);
// What separates the steps of a line.
export const OPERATORS = [';', '&&', '||', '|', 'newline'];
// Redirects, each to a plain word (no quotes): N is one digit, written on
// with no space ("2>/dev/null"); "N>&M" joins two streams.
export const REDIRECTS = ['<', '>', '>>', 'N<', 'N>', 'N>>', '>&M', 'N>&M', '<<TAG', '<<-TAG'];
// What a here-document body may not have in it: a quote, a backslash, a
// backtick or a `$` (no expansion of any kind, so nothing in it runs).
const ODD_BODY = /['"\\`$]/;

// ---- programs ----
// Programs that run nothing they are given, whatever their arguments, except
// as listed. Each has its options, spelled in full (no abbreviation: GNU and
// git take "--t" for "--target-directory" and "--har" for "--hard", so an
// abbreviation is outside, as is any option not listed): `flags`, short
// options with no value (alone or in a cluster, "-rf"); `opts`, short options
// that take one (joined on, "-n5", or the next word); `longFlags`, long
// options with no value; `long`, long options that take one ("=X" or the
// next word); `longOptional`, long options whose value comes only after "="
// ("--color=auto"); `numeric`: "-5" is an option ("head -5"); `signals`:
// "-KILL" is one (kill); `go`: options are Go-style, "-name" and "--name"
// the same option, a value after "=" or as the next word, "=true"/"=false"
// for a flag. `leading`: options only before the first other word (echo,
// printf: what follows is printed). `operands`: at most this many other
// words (xxd and uniq write to a second one). `subcommands`: the only
// subcommands taken (the first word after the program's own `global`
// options), each with its own options as above (a plugin or an alias could
// be any program). `outside`: arguments that run a program or code of their
// own, or write somewhere the read-back does not say ("git -c
// core.pager=…", "sort -o FILE"): the argument itself, or with its value
// joined on ("-cX", "--exec=X"). The risk words (src/brief.js) read options
// from these same tables (readOptions), so the two cannot drift.
const o = (flags = '', opts = '', longFlags = '', long = '', more = {}) => ({
  flags, opts, longFlags: longFlags.split(' ').filter(Boolean), long: long.split(' ').filter(Boolean), ...more,
});
const lopt = (s) => ({ longOptional: s.split(' ') });
const GREP = o('EFGPivwxclLnhHoqsrRZzabIUT', 'efmABC', 'extended-regexp fixed-strings basic-regexp perl-regexp ignore-case invert-match word-regexp line-regexp count files-with-matches files-without-match line-number with-filename no-filename only-matching quiet silent no-messages recursive dereference-recursive null null-data text byte-offset initial-tab',
  'regexp file max-count after-context before-context context include exclude exclude-dir label', { numeric: true, ...lopt('color colour') });
const SUMS = o('bctwz', '', 'binary check tag text quiet status strict warn zero ignore-missing');
const MKFS = o('Vqv', 'tLb', '', 'type label');
const CARGO_BUILD = o('qv', 'pj', 'release all-features no-default-features workspace all-targets verbose quiet locked offline frozen lib bins tests', 'package features target bin example jobs profile');
const GO_BUILD = o('', '', 'v x a n race work trimpath', 'tags ldflags gcflags mod p asmflags buildmode', { go: true });
const GO_TEST = o('', '', 'v x a n race work trimpath short failfast json cover benchmem', 'tags ldflags gcflags mod p run bench count timeout cpu parallel skip covermode coverpkg benchtime', { go: true });
const KN = (flags = '', opts = '', longFlags = '', long = '') => o(`A${flags}`, `n${opts}`, `all-namespaces ${longFlags}`, `namespace context ${long}`);
const HN = (flags = '', opts = '', longFlags = '', long = '') => o(flags, `n${opts}`, longFlags, `namespace ${long}`);
const TF = (flags, long) => o('', '', `input lock no-color compact-warnings json ${flags}`, `var var-file target parallelism lock-timeout ${long}`, { go: true });
const TF_SUBS = {
  plan: TF('destroy refresh-only refresh detailed-exitcode', ''), apply: TF('auto-approve destroy refresh-only refresh', ''),
  destroy: TF('auto-approve refresh', ''), init: TF('upgrade reconfigure migrate-state get', 'backend-config'), validate: TF('', ''),
  fmt: TF('recursive check diff', ''), output: TF('raw', ''), show: TF('', ''), state: TF('', ''), import: TF('', ''), version: TF('', ''),
};
export const PROGRAMS = {
  // reading and printing
  ls: o('alhRtrSdF1iAGgnopsuUvXcmx', '', 'all almost-all human-readable recursive reverse directory classify inode size numeric-uid-gid group-directories-first full-time no-group',
    'ignore hide', lopt('color sort time format time-style block-size indicator-style')),
  cat: o('AbeEnstTuv', '', 'show-all number-nonblank number squeeze-blank show-ends show-tabs show-nonprinting'),
  echo: o('neE', '', '', '', { leading: true }),
  // printf -v and test -v / -R take a variable name, and bash evaluates an
  // array subscript in it ("a[$(…)]"): outside.
  printf: o('', '', '', '', { leading: true, outside: ['-v'] }),
  pwd: o('LP'), cd: o('LPe'), true: o(), false: o(),
  // test: its operators.
  test: { operators: ['-e', '-f', '-d', '-s', '-r', '-w', '-x', '-n', '-z', '-L', '-h', '-b', '-c', '-p', '-S', '-t', '-g', '-u', '-k', '-O', '-G', '-N', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef', '-a', '-o'], numeric: true, outside: ['-v', '-R'] },
  sleep: o(),
  head: o('qvz', 'nc', 'quiet silent verbose zero-terminated', 'lines bytes', { numeric: true }),
  tail: o('fFqvz', 'ncs', 'quiet silent verbose zero-terminated retry', 'lines bytes sleep-interval pid', { numeric: true, ...lopt('follow') }),
  wc: o('clmwL', '', 'bytes chars lines words max-line-length'),
  grep: GREP, egrep: GREP, fgrep: GREP,
  rg: o('iSswvlcnNFxuUoLHqz', 'egtTmABCjM', 'ignore-case smart-case case-sensitive word-regexp invert-match files-with-matches count line-number no-line-number fixed-strings line-regexp unrestricted only-matching follow with-filename no-filename quiet hidden files no-ignore json vimgrep no-heading heading null',
    'regexp glob iglob type type-not max-count after-context before-context context threads max-columns max-depth', { outside: ['--pre'] }),
  cut: o('sz', 'bcfd', 'complement only-delimited zero-terminated', 'bytes characters fields delimiter output-delimiter'),
  tr: o('cCdst', '', 'complement delete squeeze-repeats truncate-set1'),
  // -o / --output FILE: said as a write to FILE (src/brief.js).
  sort: o('bdfghiMnRrVcCsuz', 'ktSTo', 'ignore-leading-blanks dictionary-order ignore-case general-numeric-sort human-numeric-sort numeric-sort random-sort reverse stable unique zero-terminated version-sort check month-sort',
    'key field-separator buffer-size parallel temporary-directory output', { outside: ['--compress-program'] }),
  uniq: o('cdDiuz', 'fsw', 'count repeated ignore-case unique zero-terminated', 'skip-fields skip-chars check-chars', { operands: 1, ...lopt('all-repeated group') }),
  diff: o('uqsiwbBNarpEy', 'UC', 'brief report-identical-files ignore-case ignore-all-space ignore-space-change ignore-blank-lines recursive new-file text side-by-side unified', 'context exclude', lopt('color')),
  cmp: o('blsq', 'in', 'print-bytes verbose silent quiet', 'ignore-initial bytes'),
  comm: o('123iz', '', 'check-order nocheck-order zero-terminated', 'output-delimiter'),
  file: o('bLhiNzk', 'fF', 'brief mime mime-type mime-encoding dereference no-dereference keep-going'),
  stat: o('LftZ', 'c', 'dereference file-system terse', 'format printf'),
  du: o('ahsckxLPHbmS0D', 'dBt', 'all human-readable summarize total apparent-size one-file-system dereference bytes si count-links null', 'max-depth block-size threshold exclude', lopt('time')),
  df: o('ahHiklPT', 'tBx', 'all human-readable si inodes local portability print-type total', 'type exclude-type block-size', lopt('output')),
  // date -s / --set set the clock: not listed.
  date: o('uR', 'dfr', 'utc universal rfc-email', 'date file reference', lopt('iso-8601 rfc-3339')),
  whoami: o(), id: o('ugGnrza'), uname: o('asnrvmpio', '', 'all kernel-name nodename kernel-release kernel-version machine processor hardware-platform operating-system'),
  // hostname NAME sets the host name: no other word.
  hostname: o('sfiIdA', '', 'short fqdn ip-address all-ip-addresses domain', '', { operands: 0 }),
  which: o('as'), basename: o('az', 's', 'multiple zero', 'suffix'), dirname: o('z', '', 'zero'),
  realpath: o('eEmsqLPz', '', 'canonicalize-existing canonicalize-missing strip no-symlinks quiet logical physical zero', 'relative-to relative-base'),
  readlink: o('fenmqsvz', '', 'canonicalize canonicalize-existing canonicalize-missing no-newline quiet silent verbose zero'),
  // tree -o FILE writes one: not listed.
  tree: o('adfilpsughDFrtvUCnAQNx', 'LPI', 'dirsfirst noreport'),
  jq: o('rcnsSjeCMa', '', 'raw-output compact-output null-input slurp sort-keys join-output exit-status color-output monochrome-output ascii-output tab raw-input', 'indent'),
  seq: o('w', 'fs', 'equal-width', 'format separator', { numeric: true }),
  tac: o('br', 's', 'before regex', 'separator'), nl: o('p', 'bvinws'),
  paste: o('sz', 'd', 'serial zero-terminated', 'delimiters'), fold: o('bs', 'w', 'bytes spaces', 'width'),
  md5sum: SUMS, sha1sum: SUMS, sha256sum: SUMS,
  base64: o('di', 'w', 'decode ignore-garbage', 'wrap', { operands: 1 }),
  // xxd INFILE OUTFILE writes the second.
  xxd: o('rpuie', 'cglso', '', '', { operands: 1 }),
  od: o('bcdfiloxv', 'AjNtSw'), strings: o('afw', 'nte'),
  ps: o('aeAfFlHjLTwxZM', 'oOpuUgGtC', 'forest', 'sort format'),
  free: o('bkmghltwv', 'sc', 'human mega giga kilo bytes total wide'), uptime: o('ps', '', 'pretty since'),
  kill: o('lL', 'sn', '', '', { numeric: true, signals: true }),
  mkdir: o('pv', 'm', 'parents verbose', 'mode'), touch: o('acmh', 'dtr', 'no-create no-dereference', 'date reference'),
  // changing files and disks (each has its harm words)
  rm: o('rRfivdI', '', 'recursive force verbose dir one-file-system no-preserve-root preserve-root'),
  rmdir: o('pv', '', 'parents verbose ignore-fail-on-non-empty'), unlink: o(),
  shred: o('fuvxz', 'ns', 'force verbose exact zero', 'iterations size', lopt('remove')),
  cp: o('aRrfiInPLHsldpuvxbT', 'tS', 'archive recursive force interactive no-clobber parents dereference no-dereference symbolic-link link verbose one-file-system no-target-directory strip-trailing-slashes remove-destination attributes-only',
    'target-directory suffix', lopt('preserve no-preserve reflink sparse backup update')),
  mv: o('finuvbT', 'tS', 'force interactive no-clobber verbose no-target-directory strip-trailing-slashes', 'target-directory suffix', lopt('backup update')),
  ln: o('sfinvrbTPL', 'tS', 'symbolic force interactive no-dereference verbose relative no-target-directory logical physical', 'target-directory suffix', lopt('backup')),
  install: o('bCcDdpsvT', 'gmotS', 'compare directory preserve-timestamps strip verbose no-target-directory', 'group mode owner target-directory suffix', lopt('backup')),
  // chmod -x, -w, -rwx …: a mode, not an option.
  chmod: o('RcfvrwxXst', '', 'recursive changes silent quiet verbose no-preserve-root preserve-root', 'reference'),
  chown: o('RcfvhHLP', '', 'recursive changes silent quiet verbose dereference no-dereference no-preserve-root preserve-root', 'reference from'),
  chgrp: o('RcfvhHLP', '', 'recursive changes silent quiet verbose dereference no-dereference no-preserve-root preserve-root', 'reference'),
  tee: o('aip', '', 'append ignore-interrupts', '', lopt('output-error')),
  dd: o(), truncate: o('co', 'sr', 'no-create io-blocks', 'size reference'),
  mkfs: MKFS, 'mkfs.ext4': MKFS, 'mkfs.xfs': MKFS, 'mkfs.btrfs': MKFS, 'mkfs.vfat': MKFS, mke2fs: MKFS, mkswap: MKFS,
  wipefs: o('afnq', 'ot', 'all force no-act quiet', 'offset types'),
  // the network
  // -K / --config read options from a file; -o / -O and the like write one.
  // -o / --output FILE: said as a write to FILE (src/brief.js reads it from
  // this table).
  curl: o('sSLfIivkN', 'XHmAeuwro', 'silent show-error location fail head include verbose insecure compressed globoff no-buffer', 'request header max-time connect-timeout user-agent referer user write-out retry range output',
    { outside: ['-K', '--config', '-O', '--remote-name', '--output-dir', '-D', '--dump-header', '-c', '--cookie-jar'] }),
  // tools with subcommands
  git: {
    subcommands: {
      status: o('sbuvz', '', 'short branch long verbose', '', lopt('porcelain untracked-files ignored')),
      diff: o('pRwbz', 'U', 'cached staged stat name-only name-status no-color patch numstat shortstat summary ignore-all-space ignore-space-change no-index exit-code quiet minimal', '', lopt('color word-diff unified')),
      log: o('p', 'n', 'oneline graph all stat name-only name-status patch no-merges merges first-parent reverse follow abbrev-commit no-color', 'author since until grep max-count skip', { numeric: true, ...lopt('decorate color date pretty format abbrev') }),
      show: o('sp', '', 'stat name-only name-status patch no-patch oneline quiet', '', lopt('color pretty format')),
      add: o('AunfvN', '', 'all update dry-run force verbose intent-to-add no-all'),
      commit: o('aqsvn', 'mF', 'all amend quiet signoff verbose no-verify allow-empty no-edit dry-run', 'message file author date'),
      push: o('fuqvnd', '', 'force tags all delete set-upstream dry-run quiet verbose no-verify follow-tags prune atomic', '', lopt('force-with-lease')),
      pull: o('qv', '', 'no-rebase ff-only no-ff ff quiet verbose autostash all tags prune', '', lopt('rebase')),
      fetch: o('aqvpt', '', 'all prune quiet verbose tags no-tags dry-run force unshallow', 'depth'),
      checkout: o('fqm', 'bB', 'force quiet detach merge ours theirs'),
      switch: o('fqd', 'cC', 'detach force discard-changes quiet', 'create force-create'),
      restore: o('SWq', 's', 'staged worktree quiet ours theirs', 'source'),
      branch: o('adDmMrvlfqc', 'u', 'all delete move remotes verbose list force show-current merged no-merged copy', 'set-upstream-to sort contains'),
      merge: o('qv', 'm', 'no-ff ff-only ff squash abort continue no-edit quiet verbose no-verify no-commit', 'message'),
      rebase: o('q', '', 'continue abort skip quiet autosquash autostash no-autosquash root', 'onto'),
      reset: o('q', '', 'soft mixed hard keep merge quiet'),
      stash: o('uqk', 'm', 'include-untracked keep-index quiet all staged', 'message'),
      tag: o('adlf', 'm', 'annotate delete list force', 'message sort'),
      rm: o('rfqn', '', 'cached force quiet dry-run'), mv: o('fnkv', '', 'force dry-run verbose'),
      clean: o('dfxXnq', 'e', 'force dry-run quiet', 'exclude'),
      remote: o('v', '', 'verbose'), blame: o('lswcfpe', 'L'),
      grep: o('ilvwcEFPhHnq', 'e', 'ignore-case line-number count files-with-matches name-only untracked cached'),
      init: o('q', 'b', 'bare quiet', 'initial-branch'),
      'cherry-pick': o('nxs', 'm', 'continue abort skip no-commit'), revert: o('n', 'm', 'continue abort skip no-commit no-edit'),
      'rev-parse': o('q', '', 'show-toplevel git-dir verify is-inside-work-tree show-prefix absolute-git-dir quiet', '', lopt('short abbrev-ref')),
      'ls-files': o('mocdizt', '', 'modified others cached deleted ignored exclude-standard stage', 'exclude'),
      describe: o('', '', 'tags always all long', 'match', lopt('dirty abbrev')),
      shortlog: o('snec', '', 'summary numbered email'), reflog: o('', 'n', '', '', { numeric: true }),
    },
    // git's own options before the subcommand: these, and no others.
    global: ['-C', '--no-pager', '-P', '--git-dir', '--work-tree', '--bare', '-p', '--paginate', '--no-optional-locks'],
    outside: ['-c', '--config-env', '--exec-path', '--exec', '-x', '-O', '--open-files-in-pager', '--upload-pack', '--receive-pack', '--ext-diff'],
  },
  npm: {
    subcommands: {
      install: o('DgSE', '', 'save-dev save save-exact global no-save legacy-peer-deps ignore-scripts production'),
      i: o('DgSE', '', 'save-dev save save-exact global no-save legacy-peer-deps ignore-scripts production'),
      ci: o('', '', 'legacy-peer-deps ignore-scripts production'), test: o(), t: o(),
      run: o('', '', 'if-present silent'), 'run-script': o('', '', 'if-present silent'), start: o(),
      ls: o('a', '', 'all json', 'depth'), list: o('a', '', 'all json', 'depth'), outdated: o('', '', 'json long'),
      audit: o('', '', 'json production', 'audit-level'), version: o('', '', 'no-git-tag-version json'), view: o('', '', 'json'),
      pack: o('', '', 'dry-run json'), publish: o('', '', 'dry-run', 'tag access otp'), uninstall: o('gD', '', 'global save-dev'),
    },
    outside: ['--script-shell', '--node-options', '--call', '-c', '--shell'],
  },
  cargo: {
    subcommands: {
      build: CARGO_BUILD, test: CARGO_BUILD, check: CARGO_BUILD, run: CARGO_BUILD, clippy: CARGO_BUILD, doc: CARGO_BUILD, bench: CARGO_BUILD,
      fmt: o('', '', 'all check'), clean: o('', '', 'release doc'), update: o('p', '', '', 'package'),
      add: o('', '', 'dev build', 'features'), remove: o('', '', 'dev build'), tree: o('p', '', '', 'package'),
    },
    outside: ['--config', '-Z'],
  },
  // go build -o and go test -o write a file: not listed.
  go: {
    subcommands: {
      build: GO_BUILD, test: GO_TEST, run: GO_BUILD, vet: GO_BUILD, install: GO_BUILD, fmt: o('', '', 'n x', '', { go: true }), mod: o('', '', 'v', '', { go: true }),
      get: o('', '', 'u t d v x', '', { go: true }), version: o('', '', 'm v', '', { go: true }), env: o('', '', 'json', '', { go: true }),
      list: o('', '', 'json m e', 'f', { go: true }), clean: o('', '', 'i r n x cache testcache modcache', '', { go: true }), doc: o('', '', 'all short src u c cmd', '', { go: true }),
    },
    outside: ['-exec', '-toolexec'],
  },
  // --kubeconfig can name a credential plugin to run: not listed.
  kubectl: {
    subcommands: {
      get: KN('w', 'ol', 'watch show-labels', 'output selector'), describe: KN('', 'l', '', 'selector'),
      delete: KN('', 'lf', 'all force', 'selector filename grace-period'), apply: KN('', 'f', '', 'filename'),
      logs: KN('fp', 'c', 'follow previous timestamps', 'tail since container'), rollout: KN(), scale: KN('', '', '', 'replicas'),
      drain: KN('', '', 'ignore-daemonsets delete-emptydir-data force'), cordon: KN(), uncordon: KN(), create: KN('', 'f', '', 'filename'),
      label: KN('', '', 'overwrite'), annotate: KN('', '', 'overwrite'), patch: KN('', 'p', '', 'patch type'), version: o('', '', 'client'),
      top: KN(), explain: o('', '', 'recursive'),
    },
  },
  // --post-renderer runs a program: not listed.
  helm: {
    subcommands: {
      install: HN('', 'f', 'wait atomic create-namespace dry-run', 'values set version'), upgrade: HN('i', 'f', 'install wait atomic create-namespace dry-run', 'values set version'),
      uninstall: HN('', '', 'dry-run keep-history'), delete: HN('', '', 'dry-run keep-history'), list: HN('aA', '', 'all all-namespaces'), status: HN(),
      get: HN(), repo: HN(), template: HN('', 'f', '', 'values set version'), rollback: HN(), history: HN(), show: HN(), search: HN(),
    },
  },
  terraform: { subcommands: TF_SUBS },
  tofu: { subcommands: TF_SUBS },
  // run a file of code (said as "runs code hidden inside it")
  source: o(), '.': o(),
  // run their words as code, read as a command line of their own: no option
  eval: { code: 'words' },
  // run a command per file found: every -exec, -execdir, -ok and -okdir
  // clause is a command of its own, ended by ";" or by "{}" then "+". Its
  // other words: paths, then its tests and actions (`primaries`, the first
  // list taking a value) and the operators "!", "(", ")" and ",".
  find: {
    clauses: ['-exec', '-execdir', '-ok', '-okdir'], outside: ['-fprint', '-fprint0', '-fprintf', '-fls'],
    primaries: [['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-type', '-xtype', '-maxdepth', '-mindepth', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-size', '-perm', '-user', '-group', '-newer', '-samefile', '-links', '-inum', '-uid', '-gid', '-printf', '-regextype', '-used', '-fstype'],
      ['-print', '-print0', '-delete', '-prune', '-quit', '-empty', '-executable', '-readable', '-writable', '-depth', '-follow', '-mount', '-xdev', '-true', '-false', '-not', '-a', '-and', '-o', '-or', '-nouser', '-nogroup', '-ls', '-daystart', '-noleaf', '-L', '-H', '-P']],
  },
};
// POSIX shells: options are letters from SHELL_FLAGS, alone or in a group,
// before anything else; a group with "c" in it takes the next word as code
// (read as a command line of its own), and that word must not start with "-"
// or "+". Without "c" the first word is a script file.
export const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh'];
export const SHELL_FLAGS = 'celuvx';
// Interpreters: run code from a file, or inline (-c, -e, -p, -m … : "runs
// code hidden inside it"). The first word after the name is a file, or one of
// INLINE: anything else is outside.
export const INTERPRETERS = ['python', 'python3', 'node', 'perl', 'ruby', 'php', 'deno', 'bun', 'lua'];
export const INLINE = ['-c', '-e', '-E', '-p', '-r', '-m', '--eval', '--print', 'run'];

// Programs that run another program given to them: the one named first is
// not the one that does the work. For each: `opts`, the short options that
// take a value (joined on, "-uroot", or the next word); `flags`, the short
// options that take none; `long` / `longFlags`, the same for long options
// (a long option with a value takes it after "=" or as the next word);
// `code`, the option that hands it code as a string; `positional`, how many
// plain words come before the program it runs (they may be mixed with
// options: "flock /tmp/l -c CODE"); `shell`: what follows is not a program
// it runs but a user name or a file and the arguments of a shell (su;
// runuser without -u; script); `assign`: it takes NAME=value words before
// the program (env, sudo); `outside`: options whose use puts the line outside
// (they run a program of their own: "su -s PROGRAM"; or split a string into
// words: "env -S"; or end the options where the table cannot follow: "script
// --"). "--" ends the options: the positional words, then the program.
// An option not listed here puts the line outside the plain grammar.
export const WRAPPERS = {
  sudo: {
    // -e / --edit (sudoedit) writes the files named: outside.
    opts: 'ugCDhpRrtUT', flags: 'AbEeHiKklnPSsVv', assign: true, outside: ['-e', '--edit'],
    long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'],
    longFlags: ['askpass', 'background', 'preserve-env', 'edit', 'set-home', 'login', 'remove-timestamp', 'reset-timestamp', 'list', 'non-interactive', 'preserve-groups', 'stdin', 'shell', 'validate', 'bell'],
  },
  doas: { opts: 'uC', flags: 'nsL' },
  su: {
    // "--" hands every word after it to the shell ("su root -- -c CODE").
    opts: 'sgGwc', flags: 'lmpfP', code: 'c', shell: true, outside: ['-s', '--shell', '--'],
    long: ['command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], longFlags: ['login', 'preserve-environment', 'pty', 'fast'],
  },
  runuser: {
    opts: 'ugGswc', flags: 'lmpfP', code: 'c', shell: true, outside: ['-s', '--shell', '--'],
    long: ['user', 'command', 'session-command', 'shell', 'group', 'supp-group', 'whitelist-environment'], longFlags: ['login', 'preserve-environment', 'pty', 'fast'],
  },
  env: { opts: 'uCS', flags: 'i0v', code: 'S', assign: true, long: ['unset', 'chdir', 'split-string'], longFlags: ['ignore-environment', 'null', 'debug'], outside: ['-S', '--split-string'] },
  xargs: {
    opts: 'InPLsaEd', flags: '0rtpx', long: ['max-args', 'delimiter', 'max-procs', 'max-chars', 'arg-file', 'process-slot-var'],
    longFlags: ['null', 'no-run-if-empty', 'verbose', 'interactive', 'exit', 'open-tty'],
    // GNU xargs: a value only after "=", none when bare.
    longOptional: ['replace', 'eof', 'max-lines'],
  },
  nohup: {},
  nice: { opts: 'n', long: ['adjustment'] },
  ionice: { opts: 'cnp', flags: 't', long: ['class', 'classdata', 'pid'], longFlags: ['ignore'] },
  timeout: { opts: 'sk', flags: 'v', long: ['signal', 'kill-after'], longFlags: ['preserve-status', 'foreground', 'verbose'], positional: 1 },
  exec: { opts: 'a', flags: 'cl' },
  command: { flags: 'p' },
  builtin: {},
  // -o / --output write a file: outside.
  time: { opts: 'fo', flags: 'pvaq', long: ['format', 'output'], longFlags: ['portability', 'verbose', 'append', 'quiet'], outside: ['-o', '--output'] },
  stdbuf: { opts: 'ioe', long: ['input', 'output', 'error'] },
  setsid: { flags: 'cfw', longFlags: ['ctty', 'fork', 'wait'] },
  chroot: { positional: 1, long: ['userspec', 'groups'], longFlags: ['skip-chdir'] },
  flock: { opts: 'wEc', flags: 'sxunoFv', code: 'c', long: ['wait', 'timeout', 'conflict-exit-code', 'command'], longFlags: ['shared', 'exclusive', 'unlock', 'nonblock', 'nb', 'close', 'no-fork', 'verbose'], positional: 1 },
  unbuffer: { flags: 'p' },
  // The priority is optional ("chrt -o cp …"): a word is taken as it only
  // when it is digits (`priority`).
  chrt: { opts: 'TPD', flags: 'abdfiorRmpv', positional: 1, priority: true },
  taskset: { flags: 'acp', positional: 1 },
  script: {
    // Its log options and a FILE word write where they say: outside.
    opts: 'EIOTBc', flags: 'aefqk', code: 'c', shell: true, outside: ['--', '-O', '--log-out', '-I', '--log-in', '-T', '--log-timing', '-B', '--log-io'],
    long: ['echo', 'log-in', 'log-out', 'log-timing', 'log-io', 'command'], longFlags: ['append', 'return', 'flush', 'force', 'quiet'],
  },
};
// Long options that hand a wrapper code as a string.
const CODE_LONG = /^--(command|session-command|split-string)(=|$)/;
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// The variables a line may set (NAME=value, before a program, alone, or after
// env / sudo). Any other name puts the line outside: a variable can choose
// the program run ("PATH=/tmp/x", "PAGER=…", "GIT_SSH_COMMAND=…"), load code
// into it ("LD_PRELOAD=…", "NODE_OPTIONS=…", "BASH_ENV=…") or run code when the
// shell shows it ("PS4='$(…)'"). The line is still read, and its programs named.
export const NAMES = ['CI', 'DEBUG', 'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL', 'RUST_LOG', 'RUST_BACKTRACE', 'GOOS', 'GOARCH', 'CGO_ENABLED'];
const named = (x) => NAMES.includes(x.replace(/\+?=.*/s, ''));

// An argument matching one listed: the same, or with its value joined on.
const matches = (arg, x) => arg === x || arg.startsWith(`${x}=`) || (/^-[A-Za-z]$/.test(x) && arg.startsWith(x));

// Fix round 14: a long option as GNU getopt_long reads it, from a table's
// long names: the name itself, else the one listed name it is the start of;
// null for none, and for an ambiguous start ("--log-i" for script's
// "--log-in" and "--log-io"), which the program refuses. Only for the risk
// words; the plain grammar takes an option spelled in full.
export function longOption(name, longs) {
  if (!name) return null;
  if (longs.includes(name)) return name;
  const starts = [...new Set(longs.filter((l) => l.startsWith(name)))];
  return starts.length === 1 ? starts[0] : null;
}
// Every long name a table lists.
export const longNames = (spec = {}) => [...(spec.long ?? []), ...(spec.longFlags ?? []), ...(spec.longOptional ?? [])];

// Where the program a wrapper runs starts; the code it was handed as a
// string, if any (su -c, flock -c, script -c), and the index after it; and
// why the words are outside the table, if they are (`unknown`). `loose`
// (the risk words only, fix round 14): a long option is read by its unique
// start, as GNU does ("su --com CODE", "env --sp CODE").
export function wrapped(base, w, i, spec = WRAPPERS[base], { loose = false } = {}) {
  let k = i;
  let code = null;
  let rest = w.length; // the words after the code string
  let unknown = null;
  let positional = spec.positional ?? 0;
  // su, runuser (without -u) and script run a shell: the words after their
  // options go to it, so nothing after is a program.
  const shell = spec.shell && !(base === 'runuser' && w.slice(i).some((x) => /^-[lmpfP]*u/.test(x) || /^--user(=|$)/.test(x)));
  const takesLong = (name) => spec.long?.includes(name);
  let ended = false; // "--" seen: no more options
  let shellWords = 0;
  while (k < w.length) {
    const x = w[k];
    // An option that puts the line outside is still read past, so the
    // whole-text scan finds what the wrapper runs.
    // runuser -u USER -- PROGRAM runs a program, not a shell: its "--" is fine.
    if (!ended && (spec.outside ?? []).some((o) => (o !== '--' || shell) && (matches(x, o) || (/^-[A-Za-z]$/.test(o) && /^-[A-Za-z]+$/.test(x) && x.includes(o[1]))))) {
      unknown = unknown ?? `\`${base} ${x}\`, which the plain grammar does not take`;
    }
    if (!ended && x === '--') {
      k++;
      ended = true;
      // script [file] -- COMMAND: the words after "--" are a command.
      if (base === 'script') return { at: k, code, rest, unknown };
      continue;
    }
    if (!ended && spec.assign && ASSIGN.test(x)) { k++; continue; }
    if (!ended && x === '-' && base === 'su') { k++; continue; } // su -: a login shell
    if (!ended && /^-[^-]/.test(x)) {
      // A cluster ("-vu root", "-uroot"): letters until the first that takes
      // a value; the rest of the word is that value, or else the next word is.
      const letters = x.slice(1);
      let step = 1;
      for (let p = 0; p < letters.length; p++) {
        const takes = spec.opts?.includes(letters[p]);
        if (!takes && !spec.flags?.includes(letters[p])) { unknown = unknown ?? `\`${base} -${letters[p]}\``; }
        if (takes) {
          if (spec.code && letters[p] === spec.code) {
            code = p === letters.length - 1 ? (w[k + 1] ?? '') : letters.slice(p + 1);
            rest = p === letters.length - 1 ? k + 2 : k + 1;
          }
          if (p === letters.length - 1) {
            step = 2;
            if (k + 1 >= w.length) unknown = unknown ?? `\`${base} ${x}\` with no value`;
          }
          break;
        }
      }
      k += step;
      continue;
    }
    if (!ended && /^--./.test(x)) {
      const typed = x.slice(2).replace(/=.*/, '');
      const long = loose ? (longOption(typed, longNames(spec)) ?? typed) : typed;
      const optional = spec.longOptional?.includes(long);
      if (!takesLong(long) && !spec.longFlags?.includes(long) && !optional) unknown = unknown ?? `\`${base} --${long}\``;
      if (spec.longFlags?.includes(long) && x.includes('=')) unknown = unknown ?? `\`${base} --${long}=\``;
      const next = !x.includes('=') && takesLong(long);
      if (next && k + 1 >= w.length) unknown = unknown ?? `\`${base} ${x}\` with no value`;
      if (spec.code && CODE_LONG.test(`--${long}`)) { code = next ? (w[k + 1] ?? '') : x.slice(x.indexOf('=') + 1); rest = next ? k + 2 : k + 1; }
      k += next ? 2 : 1;
      continue;
    }
    if (shell) {
      // su / runuser: the user name, and nothing after it (words after it go
      // to the shell: a script to run). script: no FILE (it writes to it).
      shellWords++;
      if ((base === 'script' && x !== '/dev/null') || shellWords > 1) unknown = unknown ?? `\`${base} ${x}\`, which the plain grammar does not take`;
      k++;
      continue;
    }
    if (positional > 0 && spec.priority && !/^\d+$/.test(x)) positional = 0; // chrt with no priority: the program
    if (positional > 0) { positional--; k++; continue; } // "timeout 5", "flock FILE": options may follow
    break;
  }
  return { at: shell || code != null ? w.length : Math.min(w.length, k), code, rest, unknown };
}

// ---- the check ----

// A here-document tag at src[j…] (just after "<<"), read as bash reads it:
// "-" first strips leading tabs; then the tag word, made of plain characters
// (letters, digits, "_" and "!"), with any part quoted ('…', "…" or "\x"),
// which bash takes out. { tag, strip, end } (end: the index after the word),
// or null for one this reader does not take.
export function hereTag(src, j) {
  let k = j;
  const strip = src[k] === '-';
  if (strip) k++;
  while (src[k] === ' ' || src[k] === '\t') k++;
  const start = k;
  let tag = '';
  while (k < src.length) {
    const ch = src[k];
    if (/[A-Za-z0-9_!]/.test(ch)) { tag += ch; k++; continue; }
    if (ch === "'" || ch === '"') {
      const e = src.indexOf(ch, k + 1);
      if (e < 0) return null;
      tag += src.slice(k + 1, e);
      k = e + 1;
      continue;
    }
    if (ch === '\\' && src[k + 1] !== undefined && src[k + 1] !== '\n') { tag += src[k + 1]; k += 2; continue; }
    break;
  }
  if (k === start || !/^[A-Za-z0-9_!]+$/.test(tag)) return null;
  if (k < src.length && !/[ \t\n;|&<>()]/.test(src[k])) return null;
  return { tag, strip, end: k };
}

// Words bash reads as grammar at the start of a step, before a program.
export const LEAD_WORDS = ['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '('];
const LEAD = new Set(LEAD_WORDS);
// Words that close one: nothing but more of them may follow in the step.
export const CLOSE_WORDS = ['fi', 'done', '}'];
const CLOSE = new Set(CLOSE_WORDS);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The line as tokens: steps of words ({ text, raw }), or why it is outside.
function tokens(src) {
  const steps = [];
  const targets = []; // redirect targets
  let words = [];
  let text = '';
  let raw = '';
  let has = false; // a word is under way (an empty quoted word counts)
  let brace = false; // the word has a "{" or "}" in it
  let redirect = false; // the next word is a redirect target
  let waiting = []; // here-documents whose body starts after this line
  let parens = 0;
  const endWord = () => {
    if (has && brace && /,|\.\./.test(text)) return 'a brace expansion (a word with `{`, `}` and `,` or `..`)';
    if (has) {
      if (redirect) {
        if (raw !== text) return 'a redirect to a quoted word';
        targets.push(text);
        redirect = false;
      } else words.push({ text, raw });
    }
    text = '';
    raw = '';
    has = false;
    brace = false;
    return null;
  };
  // An empty step ("a; ; b") names no program and hides none.
  const endStep = () => {
    const why = endWord();
    if (why) return why;
    if (redirect) return 'a redirect with no target';
    if (words.length) steps.push(words);
    words = [];
    return null;
  };
  const word = (t) => { const why = endWord(); if (why) return why; words.push({ text: t, raw: t }); return null; };
  // An operator or a redirect is taken only as the tables list it.
  const op = (x) => (OPERATORS.includes(x) ? null : `\`${x}\`, an operator the plain grammar does not list`);
  const redir = (x) => (REDIRECTS.includes(x) ? null : `\`${x}\`, a redirect the plain grammar does not list`);
  const delim = (c) => c === undefined || /[ \t\n;|&)]/.test(c);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (WORD.test(ch)) { text += ch; raw += ch; has = true; continue; }
    if (ch === "'" || ch === '"') {
      const end = src.indexOf(ch, i + 1);
      if (end < 0) return { why: 'a quote never closed' };
      const inside = src.slice(i + 1, end);
      if (inside.includes('\n')) return { why: 'a newline inside quotes' };
      if (ch === '"' && /[\\`$]/.test(inside)) return { why: 'a `\\`, `` ` `` or `$` inside double quotes' };
      text += inside;
      raw += src.slice(i, end + 1);
      has = true;
      i = end;
      continue;
    }
    if (ch === '$' && next === "'") {
      // $'…' only with "\'" or "\\" in it: those mean a quote and a
      // backslash, as in the reader; any other escape is outside.
      let j = i + 2;
      let value = '';
      for (; j < src.length && src[j] !== "'"; j++) {
        if (src[j] === '\n') return { why: "a newline inside $'…'" };
        if (src[j] === '\\') {
          if (src[j + 1] !== "'" && src[j + 1] !== '\\') return { why: "an escape other than \\' or \\\\ inside $'…'" };
          j++;
        }
        value += src[j];
      }
      if (j >= src.length) return { why: 'a quote never closed' };
      text += value;
      raw += src.slice(i, j + 1);
      has = true;
      i = j;
      continue;
    }
    // Command substitution, anywhere (an argument, a redirect target, a
    // wrapper's word): outside, until a slice reads it safely. What it prints
    // becomes words, an option or a path nobody can hear in the read-back.
    if ((ch === '$' && next === '(') || ch === '`') return { why: 'a command substitution (`$(…)` or backticks)' };
    if (ch === ' ' || ch === '\t') { const why = endWord(); if (why) return { why }; continue; }
    if (ch === '\n') {
      const why = op('newline') ?? endStep();
      if (why) return { why };
      // The bodies of the here-documents opened on this line.
      let at = i + 1;
      for (const { tag, strip } of waiting) {
        const lines = src.slice(at).split('\n');
        const end = lines.findIndex((l) => (strip ? l.replace(/^\t+/, '') : l) === tag);
        if (end < 0) return { why: 'a here-document never ended' };
        if (ODD_BODY.test(lines.slice(0, end).join('\n'))) return { why: 'a here-document with a quote, backslash, backtick or `$` in it' };
        for (let k = 0; k <= end; k++) at += lines[k].length + 1;
      }
      if (waiting.length) i = at - 1;
      waiting = [];
      continue;
    }
    if (ch === ';') {
      if (next === ';') return { why: '`;;`' };
      const why = op(';') ?? endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '&' || ch === '|') {
      if (next === ch) { const why = op(ch + ch) ?? endStep(); if (why) return { why }; i++; continue; }
      if (ch === '&') return { why: next === '>' ? '`&>`' : 'a `&` (a command left running)' };
      if (next === '&') return { why: '`|&`' };
      // A pipe carried on to the next line: outside (a line break there hides
      // what the pipe feeds, "curl … |" then "sh").
      if (/^[ \t]*\n/.test(src.slice(i + 1))) return { why: 'a newline after `|`' };
      const why = op('|') ?? endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '(') {
      // "name()" or "name ()": a function definition, outside (a function
      // can take the name of any program, and the reader would have to know
      // which one each later word runs).
      const m = /^[ \t]*\)/.exec(src.slice(i + 1));
      if (m) { const why = word('()'); if (why) return { why }; i += m[0].length; continue; }
      if (has) return { why: 'a `(` inside a word' };
      // "((…))" is arithmetic, which can run code in an array subscript.
      if (next === '(') return { why: '`((`, arithmetic' };
      // A subshell: a step boundary, and grammar.
      const why = endStep();
      if (why) return { why };
      parens++;
      words.push({ text: '(', raw: '(' });
      continue;
    }
    if (ch === ')') {
      if (!parens) return { why: 'a `)` with no `(`' };
      parens--;
      const why = endStep();
      if (why) return { why };
      continue;
    }
    if (ch === '{' || ch === '}') {
      // A word of its own: grammar ("{ a; }"). Inside a word: a letter, as
      // long as the word has no "," or ".." (which would make it a brace
      // expansion: "{rm,-rf,~}").
      if (!has && ((ch === '{' && /[ \t\n]/.test(next ?? '')) || (ch === '}' && delim(next)))) {
        const why = word(ch);
        if (why) return { why };
        continue;
      }
      text += ch;
      raw += ch;
      has = true;
      brace = true;
      continue;
    }
    if (ch === '<' || ch === '>') {
      // An fd number written on: "2>file", "2>&1".
      const fd = has && /^[0-9]$/.test(raw);
      if (has && !fd) { const why = endWord(); if (why) return { why }; }
      if (fd) { text = ''; raw = ''; has = false; }
      if (redirect) return { why: 'a redirect with no target' };
      if (ch === '<' && next === '<') {
        if (fd) return { why: 'a here-document on a numbered stream' };
        if (src[i + 2] === '<') return { why: 'a here-string (`<<<`)' };
        const t = hereTag(src, i + 2);
        if (!t) return { why: 'a here-document with a tag that is not a plain word' };
        const bad = redir(t.strip ? '<<-TAG' : '<<TAG');
        if (bad) return { why: bad };
        waiting.push(t);
        i = t.end - 1;
        continue;
      }
      if (ch === '>' && next === '&') {
        let j = i + 2;
        while (/[0-9]/.test(src[j] ?? '')) j++;
        if (j === i + 2 || !delim(src[j])) return { why: '`>&` to something other than a stream number' };
        const bad = redir(fd ? 'N>&M' : '>&M');
        if (bad) return { why: bad };
        i = j - 1;
        continue;
      }
      if (ch === '<' && (next === '>' || next === '&' || next === '(')) return { why: `\`<${next}\`` };
      if (ch === '>' && (next === '|' || next === '(')) return { why: `\`>${next}\`` };
      const form = `${fd ? 'N' : ''}${ch}${ch === '>' && next === '>' ? '>' : ''}`;
      const bad = redir(form);
      if (bad) return { why: bad };
      if (ch === '>' && next === '>') i++;
      redirect = true;
      continue;
    }
    return { why: /[\x20-\x7e]/.test(ch) ? `a \`${ch}\` outside quotes` : 'a character outside printable ASCII' };
  }
  const why = endStep();
  if (why) return { why };
  if (parens) return { why: 'a `(` never closed' };
  if (waiting.length) return { why: 'a here-document never ended' };
  return { steps, targets };
}

// A program's arguments read against its option table (PROGRAMS above):
// { sub, known, opts: [{ name, value }], operands, unknown }. `name` is the
// option as the table spells it ("-t", "--target-directory", Go's
// "-destroy"); `sub` the subcommand (`known`: the table lists it); `unknown`
// why an argument is not in the table, or null. `loose` is for the risk
// words of a line outside the grammar (src/brief.js): a long option that is
// the start of exactly one listed option is read as it, as GNU and git read
// it ("--t=" for "--target-directory", "--har" for "--hard"), and any other
// option is passed over as a flag.
export function readOptions(base, args, { loose = false } = {}) {
  const top = PROGRAMS[base];
  const out = { sub: null, known: false, opts: [], operands: [], unknown: null };
  const bad = (why) => { out.unknown = out.unknown ?? why; };
  if (!top) return out;
  let j = 0;
  let spec = top;
  if (top.subcommands) {
    while (j < args.length && args[j].startsWith('-')) {
      const g = args[j].replace(/=.*/s, '');
      if (!top.global?.includes(g)) bad(`\`${base} ${args[j]}\` before the subcommand`);
      j += !args[j].includes('=') && ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'].includes(g) ? 2 : 1;
    }
    out.sub = args[j] ?? null;
    out.known = out.sub != null && Object.hasOwn(top.subcommands, out.sub);
    if (!out.known) return out;
    spec = top.subcommands[out.sub];
    j++;
  }
  spec = { flags: '', opts: '', longFlags: [], long: [], ...spec };
  const longs = [...spec.longFlags, ...spec.long, ...(spec.longOptional ?? [])];
  const said = (x, why) => bad(`\`${base}${out.sub ? ` ${out.sub}` : ''} ${x}\`, ${why}`);
  let ended = false;
  for (let k = j; k < args.length; k++) {
    const x = args[k];
    if (spec.clauses?.includes(x)) {
      // find -exec …: the clause's words are a command of its own (read by check()).
      let end = k + 1;
      while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
      out.opts.push({ name: x, value: args.slice(k + 1, end), at: k });
      k = end;
      continue;
    }
    if (ended || x === '-' || !x.startsWith('-') || (spec.leading && out.operands.length)) {
      if (spec.primaries && ['!', '(', ')', ','].includes(x)) continue;
      out.operands.push(x);
      continue;
    }
    if (x === '--' && !spec.primaries && !spec.operators) { ended = true; continue; }
    if (spec.numeric && /^-\d+$/.test(x)) { out.opts.push({ name: x, value: null }); continue; }
    if (spec.signals && /^-(SIG)?[A-Z][A-Z0-9+-]*$/.test(x)) { out.opts.push({ name: x, value: null }); continue; }
    if (spec.operators) {
      if (spec.operators.includes(x)) out.opts.push({ name: x, value: null });
      else if (!(spec.outside ?? []).some((o) => matches(x, o))) said(x, 'an operator its table does not list');
      continue;
    }
    if (spec.primaries) {
      const [valued, flags] = spec.primaries;
      if (valued.includes(x)) { out.opts.push({ name: x, value: args[k + 1] ?? null }); if (k + 1 >= args.length) said(x, 'with no value'); k++; continue; }
      if (flags.includes(x)) { out.opts.push({ name: x, value: null }); continue; }
      if (!(spec.outside ?? []).some((o) => matches(x, o))) said(x, 'a test or action its table does not list');
      continue;
    }
    if (spec.go) {
      // Go's flag package: "-name" and "--name" are the same option.
      const m = /^--?([^=]+)(?:=(.*))?$/s.exec(x);
      const name = m[1];
      if (spec.longFlags.includes(name)) {
        if (m[2] !== undefined && !/^(true|false)$/.test(m[2])) said(x, 'a flag given a value');
        out.opts.push({ name: `-${name}`, value: m[2] ?? null });
      } else if (spec.long.includes(name)) {
        const value = m[2] ?? args[++k];
        if (value === undefined) said(x, 'with no value');
        out.opts.push({ name: `-${name}`, value: value ?? null });
      } else if (!loose) said(x, 'an option its table does not list');
      continue;
    }
    if (x.startsWith('--')) {
      const m = /^--([^=]+)(=(.*))?$/s.exec(x);
      let name = m[1];
      if (!longs.includes(name)) {
        const starts = longs.filter((l) => l.startsWith(name));
        if (loose && longOption(name, longs)) name = longOption(name, longs);
        else { said(x, starts.length ? 'an abbreviation the plain grammar does not take' : 'an option its table does not list'); continue; }
      }
      if (spec.longFlags.includes(name)) {
        if (m[2]) said(x, 'a flag given a value');
        out.opts.push({ name: `--${name}`, value: null });
      } else if (spec.long.includes(name)) {
        const value = m[2] ? m[3] : args[++k];
        if (value === undefined) said(x, 'with no value');
        out.opts.push({ name: `--${name}`, value: value ?? null });
      } else out.opts.push({ name: `--${name}`, value: m[2] ? m[3] : null });
      continue;
    }
    // A cluster ("-rf", "-n5", "-tDIR"): letters until the first that takes
    // a value; the rest of the word is that value, or else the next word is.
    const letters = x.slice(1);
    for (let q = 0; q < letters.length; q++) {
      const l = letters[q];
      if (spec.flags.includes(l)) { out.opts.push({ name: `-${l}`, value: null }); continue; }
      if (spec.opts.includes(l)) {
        const value = q < letters.length - 1 ? letters.slice(q + 1) : args[++k];
        if (value === undefined) said(x, 'with no value');
        out.opts.push({ name: `-${l}`, value: value ?? null });
        break;
      }
      if (!loose) said(`-${l}`, 'an option its table does not list');
    }
  }
  if (spec.operands != null && out.operands.length > spec.operands) bad(`\`${base}\` with more than ${spec.operands === 0 ? 'no' : spec.operands} other word${spec.operands === 1 ? '' : 's'}`);
  return out;
}

// Why one step's words, from word k, are outside the plain grammar, or null.
// `lead`: at the start of a step, where grammar words and variable settings
// may come before the program. A function definition is outside (a function
// can take the name of any program).
// A reason with `kind: 'program'` is a program or subcommand the tables do
// not list, on a line that is otherwise read.
// `ctx`: { unlisted }: the first variable set whose name NAMES does not list
// (the step is still read on).
function program(words, k, depth, ctx, lead = true) {
  if (lead) {
    while (k < words.length) {
      const { text, raw } = words[k];
      if (raw !== text) break;
      if (LEAD.has(text)) { k++; continue; }
      if (CLOSE.has(text)) {
        if (words.slice(k).some((x) => !CLOSE.has(x.text) || x.raw !== x.text)) return { why: `words after \`${text}\`` };
        return null;
      }
      if (text === 'for') {
        // for NAME [in WORDS]: names no program; "do" starts the next step.
        const rest = words.slice(k + 1);
        if (!rest.length || !NAME.test(rest[0].text) || (rest.length > 1 && rest[1].text !== 'in')) return { why: '`for` not followed by a name and `in`' };
        if (rest.some((x) => x.text === 'do')) return { why: '`for` with `do` on its line' };
        return null;
      }
      if (text === 'function' || words[k + 1]?.text === '()') {
        // A function definition: outside (a function can take the name of
        // any program, so which one a later word runs is not read). The line
        // is still read, its body too, and the programs found are named.
        ctx.unlisted = ctx.unlisted ?? { why: 'a function definition', kind: 'program' };
        const at = text === 'function' ? k + 1 : k;
        let body = at + 1;
        if (words[body]?.text === '()') body++;
        if (!NAME.test(words[at]?.text ?? '') || words[body]?.text !== '{') return { why: 'a function definition other than `NAME() { …; }`' };
        k = body + 1;
        continue;
      }
      if (ASSIGN.test(text)) { // NAME=value before the program
        if (!named(text)) ctx.unlisted = ctx.unlisted ?? { why: `\`${text.replace(/=.*/s, '')}=\`, a variable the plain grammar does not list`, kind: 'program' };
        k++;
        continue;
      }
      break;
    }
  }
  if (k >= words.length) return null;
  const { text, raw } = words[k];
  if (raw !== text) return { why: 'a quote in a program word' };
  if (ASSIGN.test(text)) return { why: 'a variable set after a wrapper' };
  if (['()', '{', '}', '{}', '('].includes(text)) return { why: `\`${text}\` where a program should be` };
  if (words.slice(k + 1).some((x) => x.text === '()' && x.raw === '()')) return { why: '`()` where a word should be' };
  const base = basename(text);
  const args = words.slice(k + 1).map((x) => x.text);
  const w = words.map((x) => x.text);
  if (WRAPPERS[base]) {
    const { at, code, unknown } = wrapped(base, w, k + 1);
    // NAME=value among env's or sudo's options: the same table.
    for (let j = k + 1; WRAPPERS[base].assign && j < at; j++) {
      if (ASSIGN.test(w[j]) && !named(w[j])) ctx.unlisted = ctx.unlisted ?? { why: `\`${w[j].replace(/=.*/s, '')}=\`, a variable the plain grammar does not list`, kind: 'program' };
    }
    if (unknown) return { why: /, which/.test(unknown) ? unknown : `${unknown}, an option its table does not list` };
    if (code != null) { const why = check(code, depth + 1); if (why) return why; }
    return program(words, at, depth, ctx, false);
  }
  if (SHELLS.includes(base)) {
    let c = -1;
    for (let j = 0; j < args.length; j++) {
      const x = args[j];
      if (!/^[-+]/.test(x)) break;
      if (!/^-[a-z]+$/.test(x) || [...x.slice(1)].some((l) => !SHELL_FLAGS.includes(l))) return { why: `\`${base} ${x}\`, an option the plain grammar does not list` };
      if (x.includes('c')) { c = j; break; }
    }
    if (c >= 0) {
      const code = args[c + 1];
      if (code === undefined || /^[-+]/.test(code)) return { why: `\`${base} ${args[c]}\` not followed by its code` };
      return check(code, depth + 1);
    }
    return null;
  }
  if (INTERPRETERS.includes(base)) {
    if (args.length && args[0].startsWith('-') && !INLINE.some((x) => matches(args[0], x) || (/^-[A-Za-z]$/.test(x) && args[0].startsWith(x)))) {
      return { why: `\`${base} ${args[0]}\`, an option the plain grammar does not list` };
    }
    return null;
  }
  const spec = PROGRAMS[base];
  if (!spec) return { why: `\`${base}\`, a program the plain grammar does not list`, kind: 'program' };
  if (spec.code === 'words') {
    if (args.some((x) => x.startsWith('-'))) return { why: `\`${base}\` with an option` };
    return args.length ? check(args.join(' '), depth + 1) : null;
  }
  // Go's options may be written "--name" for "-name".
  const outsideHit = (x) => (spec.outside ?? []).some((o) => matches(x, o) || (/^-[a-z]{2,}$/.test(o) && matches(x.replace(/^--/, '-'), o)));
  const hit = args.find(outsideHit);
  if (hit) return { why: `\`${base} ${hit}\`, which the plain grammar does not take: it runs a program of its own or writes a file the read-back does not say` };
  const read = readOptions(base, args);
  // An option, subcommand or word the table does not list: outside, but the
  // line is still read and its programs named ("a command I can't read in
  // full, a compound command using …"), as for a program not listed.
  if (spec.subcommands && !read.known) {
    if (read.unknown) return { why: read.unknown, kind: 'program' };
    return { why: `\`${base}${read.sub == null ? '' : ` ${read.sub}`}\`, a subcommand the plain grammar does not list`, kind: 'program' };
  }
  if (read.unknown) return { why: read.unknown, kind: 'program' };
  for (const { name, value } of read.opts) {
    if (!spec.clauses?.includes(name)) continue;
    const { at } = read.opts.find((x) => x.value === value);
    const plus = value.length && value.at(-1) === '{}' && args[at + value.length + 1] === '+';
    if (args[at + value.length + 1] !== ';' && !plus) return { why: `\`${base} ${name}\` never ended` };
    const clause = words.slice(k + 2 + at, k + 2 + at + value.length - (plus ? 1 : 0));
    if (!clause.length) return { why: `\`${base} ${name}\` with no command` };
    // A clause runs a program, never anything defined on the line.
    const inner = { unlisted: null };
    const why = program(clause, 0, depth + 1, inner, false);
    ctx.unlisted = ctx.unlisted ?? inner.unlisted;
    if (why) return why;
  }
  return null;
}

// Why the command line is outside the plain grammar ({ why, kind }), or null
// when it is inside. `kind: 'program'`: the line is read, but a program or
// subcommand in it is not one the tables list. `depth`: code strings and
// substitutions are held to it too, at most three levels deep.
export function check(command, depth = 0) {
  if (depth > 3) return { why: 'code nested more than three deep' };
  const src = String(command ?? '').replace(/\r\n?/g, '\n');
  const t = tokens(src);
  if (t.why) return { why: t.why };
  // Paths: no "." or ".." segment (but a leading "./"), no "~user".
  for (const text of [...t.steps.flat().map((x) => x.text), ...t.targets]) {
    for (const part of text.split(/[=:,]/)) {
      if (/^~[^/]/.test(part)) return { why: 'a path into a named home (~user, ~+, ~-)' };
      if (part.split('/').some((x, k) => x === '..' || (x === '.' && k > 0))) return { why: 'a path with a "." or ".." in it' };
    }
  }
  const ctx = { unlisted: null };
  let unknown = null;
  for (const words of t.steps) {
    const why = program(words, 0, depth, ctx);
    // A program the tables do not list: still read on, so a reason of any
    // other kind later in the line wins.
    if (why?.kind === 'program') unknown = unknown ?? why;
    else if (why) return why;
  }
  return unknown ?? ctx.unlisted;
}

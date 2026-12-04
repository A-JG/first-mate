// The radio net: a conversation between one operator and many agent threads.
// Finished work waits on the backlog and is handled first come, first served;
// nothing is announced while the operator is talking.
//
//   idle        listening. A transmission here is a new instruction.
//   confirming  an instruction has been read back and awaits yes / no.
//   briefing    one backlog item is on the air; replies go to its thread.
//
// In any mode the operator may be mid-transmission (draft != null): speech
// accumulates until it ends with "over and out". A plain "over" is just a word.
//
// While the dispatcher is speaking, the only thing it listens for is the
// interrupt word ("avast") said on its own. That stops playback and remembers
// where; what the operator says next is sorted (a reply to that agent, a new
// thread, or carry on) and read back, and the interrupted report picks up
// again afterwards.
import { parse, address, leading, normalize, scrub, exactYes } from './prowords.js';
import { LINES } from './lines.js';
import { withSpan, captureContent } from './trace.js';

// Lines heavy with numbers or technical names are read more slowly.
export const isDense = (rich) => /\d/.test(rich) || (rich.match(/`[^`]+`/g) ?? []).length >= 2 || rich.split(/\s+/).length > 24;

// The rich text of `rich` from the start of the sentence containing plain-text
// offset `at`, keeping backtick marks balanced.
export function fromSentence(rich, at) {
  const plain = rich.replace(/`/g, '');
  if (!at || at <= 0) return rich;
  let start = 0;
  const re = /[.!?]\s+/g;
  let m;
  while ((m = re.exec(plain)) && m.index + m[0].length <= at) start = m.index + m[0].length;
  let p = 0;
  let r = 0;
  let ticks = 0;
  while (r < rich.length && p < start) {
    if (rich[r] === '`') ticks += 1; else p += 1;
    r += 1;
  }
  return (ticks % 2 ? '`' : '') + rich.slice(r);
}

const STALE_MS = 45000; // a line nobody reported on is assumed finished after this
const CROSSTALK_MS = 4000; // playback held by a barge-in cue resumes after this long without more speech

// How people start to cut into someone talking. Over the dispatcher's voice an
// utterance that starts with one of these keeps playback paused for a moment
// (so the operator can say "avast"); it is never acted on as words.
export const BARGE_IN = ['wait', 'hang on', 'hold on', 'hold it', 'stop', 'no', 'nope', 'sorry', 'actually', 'excuse me',
  'hey', 'question', 'quick question', 'one sec', 'one second', 'but', 'first mate', 'go back', 'say again', 'repeat that',
  'slow down', 'never mind', 'scratch that', 'skip', 'what', 'why', 'how'];

export class Radio {
  // R3, the approval invariant, enforced in #approve(): "aye aye" approves an
  // approval only when that item's whole approval headline (who, the command
  // summary and its risk words, then the question) was the last line said, and
  // nothing has been said, heard, cut or switched since. say() arms it only for
  // that line; any other line, any utterance but an exact yes (even one
  // ignored over the dispatcher's voice), an interrupt, a cut in playback, or a
  // change of mode or of the item on the air disarms it. A yes that finds it disarmed is
  // answered by saying the whole headline again.
  // The rule behind all of it (CPO 2026-12-03): a yes counts only if the
  // operator could have taken in the whole headline on the channel they
  // answer from; in doubt, the headline is asked again.
  // For a spoken yes, "said" means heard to its end: the headline counts only
  // once a speaker reports it played through ("done", for that line). A
  // speaker that drops, is switched off, reconnects, or never reports leaves
  // it unheard, and a spoken yes after that is answered by the headline again.
  // With no speaker connected a spoken yes never approves: the headline is
  // asked again with "type your yes" (CPO call 3).
  // The keyboard carve-out (`screen`, CPO ruling 2026-12-03): the screen
  // counts as the whole headline being the last thing shown, but only for a
  // typed yes, on a headline the operator asked for at the keyboard (`asked`,
  // passed down explicitly: a headline said by autoAdvance, by going back to
  // an interrupted item (after a side-trip, or on "steady as she goes", typed
  // or spoken), or by a notice is never asked, whatever was typed when it was
  // said), when nothing was printed, spoken or played after it, and no speaker
  // connected after it. Once the speakers have reported playback (`reporting`)
  // a headline counts only after its own "done" (CPO call 4). Any later output
  // to the operator (a tone, a pause or resume of playback; any other line
  // disarms outright), any voice step (an utterance heard by voice, even its
  // own echo; the operator starting to talk) and any playback report other
  // than the headline's own "done" (a stale "done" for an earlier line
  // included) take it away. A drop part way through cuts it as below
  // (setSpeakers).
  #mode = 'idle';
  #current = null;
  get mode() { return this.#mode; }
  set mode(v) { if (v !== this.#mode) this.#switched(); this.#mode = v; }
  get current() { return this.#current; }
  set current(v) { if (v !== this.#current) this.#switched(); this.#current = v; }
  // A change of mode or item: nothing heard before it is approved by a yes
  // after it, and a pause taken over the old line is let go.
  #switched() {
    this.armed = null;
    if (this.paused) this.#unpause();
  }

  constructor({ store, agents, route, sort, projects, sessions, createProject, pack, out, config = {} }) {
    this.store = store;
    this.agents = agents;
    this.route = route;
    // sort({ said, report, heard, unheard, thread }) -> { kind: 'reply' | 'new' | 'resume' | 'drop' }
    this.sort = sort ?? (async () => ({ kind: 'reply' }));
    this.projects = projects; // () => [{ name, cwd, spoken, host? }]; host: the peer computer it lives on
    this.sessions = sessions ?? (() => []); // () => recent Claude Code sessions the operator may pick up
    this.createProject = createProject ?? (() => {}); // ({ name, cwd }) => void, makes the folder
    this.pack = pack;
    // (event) => void. Everything shown or played to the operator passes here,
    // so the keyboard carve-out can see anything that follows a headline.
    this.out = (e) => { this.#shown(e); out(e); };
    this.config = config;
    this.mode = 'idle';
    this.draft = null;
    this.draftDenial = null; // { item, thread }: the draft is the reason for an approval already denied
    this.pending = null;
    this.current = null;
    this.detail = 0;
    this.held = false;
    this.lastSaid = '';
    this.chain = Promise.resolve();
    // Playback tracking, reported by whichever device is doing the speaking.
    this.seq = 0;
    this.lines = [];
    this.doneUpTo = 0;
    this.onAir = null;
    this.speakers = 0;
    this.reporting = false; // a speaker has reported playback (so its lines are in flight until done)
    this.typing = false; // the utterance being handled was typed
    this.interrupted = null; // { line, at, itemId }
    this.lastPick = new Map();
    this.userTalking = false; // the recogniser hears the operator right now
    this.heldNotice = null; // an announcement waiting for a gap in the conversation
    this.paused = null; // { line, at }: playback paused because the operator started talking
    this.epoch = 0; // bumped by reset(); utterances queued before it are dropped
    this.heard = null; // how the last utterance parsed: { intent, ended, interrupt, ignored, crosstalk }, for traces and evals
    this.crosstalk = null; // a barge-in cue heard over the dispatcher: playback stays paused until avast or quiet
    this.crosstalkTimer = null;
    this.armed = null; // { itemId, lineId }: see the approval invariant above
  }

  // ---- vocabulary ----
  // Everything spoken comes from a line template (src/lines.js, overridable by
  // the pack) filled with the pack's own command words, so swapping the pack
  // changes both what the dispatcher listens for and how it talks.
  #w(intent) { return this.pack.commands[intent]?.[0] ?? intent; }
  #cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  #t(key, vars = {}) {
    const words = {
      yes: this.#w('yes'), no: this.#w('no'), next: this.#w('next'), more: this.#w('more'),
      Yes: this.#cap(this.#w('yes')), More: this.#cap(this.#w('more')),
      end: this.pack.terminators[0],
    };
    const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
    const line = (k) => this.#pick(k, this.pack.lines?.[k] ?? LINES[k]);
    return fill(line(key), { ...words, yesNo: fill(line('yesNo'), words), ...vars });
  }

  // A line may have several wordings; pick one at random, never the same
  // one twice in a row, so the radio does not sound like a recording.
  #pick(key, options) {
    if (!Array.isArray(options)) return options;
    if (this.config.vary === false || options.length === 1) return options[0];
    let i = Math.floor(Math.random() * options.length);
    if (i === this.lastPick.get(key)) i = (i + 1) % options.length;
    this.lastPick.set(key, i);
    return options[i];
  }

  // ---- output ----
  // `text` is what is spoken; `rich` keeps the backtick marks around technical
  // terms so a screen can highlight them. Each line gets an id so the device
  // speaking it can report progress.
  //   meta.itemId   the backlog item this line reads out (makes it resumable)
  //   meta.overlap  the operator may talk over this line (short acknowledgements)
  //   meta.body     for a resumed line: the report text inside it, and where it starts
  say(rich, meta = {}) {
    const id = ++this.seq;
    const text = rich.replace(/`/g, '');
    this.lastSaid = rich;
    // `listened`: said to a speaker, not in answer to something typed at the
    // screen: the operator is following it by ear.
    // `screen`: the keyboard carve-out (see the invariant above).
    // `asked`: the operator asked for this headline with what they typed.
    const screen = meta.asked === true && Boolean(this.typing) && !(this.reporting && this.speakers);
    const listened = Boolean(this.speakers) && !screen;
    this.armed = meta.arm && meta.itemId
      ? { itemId: meta.itemId, lineId: id, heard: false, listened, screen }
      : null;
    // A report is read in the voice of the crew member who wrote it.
    const item = meta.itemId && this.store.queue.find((i) => i.id === meta.itemId);
    const speaker = meta.speaker ?? (item ? this.store.thread(item.threadId)?.callsign : null) ?? null;
    this.lines.push({ id, rich, text, itemId: meta.itemId ?? null, overlap: Boolean(meta.overlap), body: meta.body ?? null, arm: Boolean(this.armed), t: Date.now() });
    if (this.lines.length > 40) this.lines.shift();
    if (!this.speakers) this.doneUpTo = id;
    this.out({ type: 'say', id, text, rich, dense: isDense(rich), speaker });
  }
  tone(name) { this.out({ type: 'tone', name }); }

  // Output after the armed headline. A line said re-arms or disarms in say(),
  // an utterance shown ("heard") disarms in #hear() unless it is the exact yes
  // itself, and a screen refresh ("state") shows nothing new in the
  // conversation; anything else (a tone, a pause or resume of playback, a
  // stop) was shown or played after the headline, so the screen no longer
  // counts as it being the last thing shown.
  #shown(e) {
    if (!this.armed || e.type === 'state' || e.type === 'heard' || (e.type === 'say' && e.id === this.armed.lineId)) return;
    this.armed.screen = false;
  }
  emitState() { this.out({ type: 'state', state: this.snapshot() }); }

  snapshot() {
    const cut = this.interrupted && this.store.queue.find((i) => i.id === this.interrupted.itemId);
    return {
      mode: this.mode,
      composing: this.draft ? this.draft.join(' ') : null,
      held: this.held,
      current: this.current?.id ?? null,
      interrupted: cut ? this.#callsign(cut) : null,
      queue: this.store.queue.map((i) => ({
        id: i.id, kind: i.kind, callsign: this.store.thread(i.threadId)?.callsign, headline: i.brief.headline,
      })),
      threads: this.store.open.map((t) => {
        const items = this.store.queue.filter((i) => i.threadId === t.id);
        const member = this.store.crew.find((c) => c.name === t.callsign);
        return {
          callsign: t.callsign, project: t.project, title: t.title, status: t.status, lastTool: t.lastTool,
          activity: t.activity ?? null, since: t.turnStarted ?? null,
          waiting: items.some((i) => i.kind === 'report'), asking: items.some((i) => i.kind === 'approval'),
          squall: items.some((i) => i.kind === 'error'), onAir: items.some((i) => i.id === this.current?.id),
          crew: member ? { title: member.title, role: member.role, color: member.color, look: member.look, personality: member.personality } : null,
        };
      }),
      // The whole crew, aboard or not, for the ship display.
      crew: this.store.crew.map((c) => ({ name: c.name, title: c.title, role: c.role, color: c.color, look: c.look, personality: c.personality })),
    };
  }

  // ---- playback ----
  // The speaking device reports: start / range (at = character offset) / done / stopped.
  playback({ id, state, at = 0 }) {
    // Speakers here report progress: from now on a line said while one is
    // connected is still playing until it is reported done.
    this.reporting = true;
    if (state === 'start' || state === 'range') {
      // A report that comes with no speaker registered is from one that has
      // dropped: the line stopped where it says, short of its end.
      if (!this.speakers) this.#cutShort(id);
      // The headline on the air again (a report after its "done"): it is
      // being heard now, not yet to its end.
      if (this.armed && id >= this.armed.lineId) this.armed.heard = false;
      this.onAir = { id, at };
      this.doneUpTo = Math.max(this.doneUpTo, id - 1);
    } else if (state === 'done' || state === 'stopped') {
      this.doneUpTo = Math.max(this.doneUpTo, id);
      if (this.onAir && this.onAir.id <= id) this.onAir = null;
      // A headline cut short was not heard whole; one played to its end was.
      if (state === 'stopped') this.#cutShort(id);
      if (state === 'done' && this.armed && id === this.armed.lineId) this.armed.heard = true;
    }
    // Anything but the headline's own "done" (the headline reported short of
    // its end, an earlier line still playing, a stale "done" for an earlier
    // line): the operator is hearing lines, not reading the headline, so the
    // keyboard carve-out no longer applies (CPO call 4).
    if (this.armed && !(state === 'done' && id === this.armed.lineId)) this.armed.screen = false;
    if (state === 'done' || state === 'stopped') {
      // The paused line finished after all (a speaker that cannot pause).
      if (this.paused?.line && id >= this.paused.line.id) this.paused = null;
      this.#releaseNotice();
    }
  }

  // The operator started talking while the dispatcher was: pause it, and wait
  // to hear what they say. Noise or its own echo resumes playback exactly where
  // it stopped; anything else is the operator cutting in.
  pauseForOperator() {
    // The recogniser heard the operator start to talk: a voice step.
    if (this.armed) this.armed.screen = false;
    if (this.paused || !this.speaking()) return false;
    this.paused = this.#cutPoint() ?? { line: null, at: 0 };
    this.out({ type: 'pause' });
    return true;
  }

  // The recogniser heard nothing worth acting on (too quiet, too unsure).
  dropped() {
    this.chain = this.chain.then(() => {
      if (this.crosstalk) return this.#releaseCrosstalk();
      if (this.paused && !this.draft) this.#unpause();
    });
    return this.chain;
  }

  // ---- speech over the dispatcher ----
  // While the dispatcher speaks only "avast" acts. Anything else heard over its
  // voice (the operator, a passer-by, its own echo) is shown greyed out and
  // ignored: no command runs and no draft starts. An utterance that opens with
  // a barge-in cue ("wait", "hang on") keeps playback paused for a moment so the
  // operator can say "avast"; if it goes quiet, the report carries on.
  #bargeIn(text) {
    const norm = normalize(text, this.pack);
    return Boolean(norm) && BARGE_IN.some((c) => norm === c || norm.startsWith(`${c} `));
  }

  #holdCrosstalk(text) {
    if (!this.paused) {
      this.paused = this.#cutPoint() ?? { line: null, at: 0 };
      this.out({ type: 'pause' });
    }
    this.crosstalk = text;
    this.heard = { ...this.heard, crosstalk: true };
    this.#armCrosstalk();
  }

  #armCrosstalk() {
    clearTimeout(this.crosstalkTimer);
    this.crosstalkTimer = null;
    if (!this.crosstalk || this.userTalking) return;
    this.crosstalkTimer = setTimeout(() => {
      this.crosstalkTimer = null;
      this.chain = this.chain.then(() => this.#releaseCrosstalk()).then(() => this.emitState());
    }, this.config.crosstalkMs ?? CROSSTALK_MS);
    this.crosstalkTimer.unref?.();
  }

  // Forget the held burst; playback picks up where it paused.
  #releaseCrosstalk() {
    clearTimeout(this.crosstalkTimer);
    this.crosstalkTimer = null;
    if (!this.crosstalk) return;
    this.crosstalk = null;
    if (!this.draft) this.#unpause();
  }

  // The operator said "avast" after a cue: drop the hold, keep the pause.
  #clearCrosstalk() {
    clearTimeout(this.crosstalkTimer);
    this.crosstalkTimer = null;
    this.crosstalk = null;
  }

  #unpause() {
    if (!this.paused) return;
    this.paused = null;
    this.out({ type: 'resume' });
  }

  // The recogniser hears the operator start or stop talking.
  setUserTalking(on) {
    this.userTalking = on;
    // A voice step: the keyboard carve-out no longer applies.
    if (on && this.armed) this.armed.screen = false;
    this.#armCrosstalk();
    if (!on) this.#releaseNotice();
  }

  #releaseNotice() {
    if (!this.heldNotice || this.userTalking || this.speaking()) return;
    const item = this.heldNotice;
    this.heldNotice = null;
    this.notify(item);
  }

  // A speaker that drops or is switched off mid-line stops that line where it
  // was, like a "stopped" report: a headline on the air is cut short, and
  // nothing is paused or held over it. One not yet reported on stays unheard,
  // so only a typed yes (at the screen) can take it (see the invariant above).
  setSpeakers(n) {
    // A speaker connecting (none to one or more) over a headline: the
    // operator may now be following it by ear from part way, so the screen no
    // longer counts as it read; a typed yes is answered by the whole headline
    // again (CPO 2026-12-04 12:20, ruling 2).
    if (n && !this.speakers && this.armed) this.armed.screen = false;
    this.speakers = n;
    if (!n) {
      // Playback stops where it was: a headline on the air is cut short, and
      // so is one not yet reported done that the operator was following by
      // ear, or on speakers that report their progress. Only a headline asked
      // for at the keyboard, on speakers that never report, is taken as read
      // on the screen.
      if (this.onAir) this.#cutShort(this.onAir.id);
      if (this.armed && !this.armed.heard && (this.reporting || this.armed.listened)) this.#cutShort(this.armed.lineId);
      this.doneUpTo = this.seq;
      this.onAir = null;
      this.paused = null;
      this.#clearCrosstalk();
    }
  }

  // Playback of line `id` (and what came before it) stopped before its end:
  // an approval headline among them was not heard whole.
  #cutShort(id) {
    if (this.armed && id >= this.armed.lineId) this.armed = null;
  }

  speaking() {
    if (!this.speakers) return false;
    const now = Date.now();
    return this.lines.some((l) => l.id > this.doneUpTo && !l.overlap && now - l.t < STALE_MS);
  }

  // Where playback was cut: the line on the air, or the latest one still to
  // play. A line nobody reported on for STALE_MS is not on the air any more.
  // Only a line of the item now being briefed counts as a line of an item: an
  // older line of another item (stowed, finished, or behind a read-back) is
  // never where the operator cut in, so it never becomes the item on the air.
  #cutPoint() {
    const now = Date.now();
    const pending = this.lines.filter((l) => l.id > this.doneUpTo && now - l.t < STALE_MS);
    if (!pending.length) return null;
    const onAir = this.onAir ? pending.find((l) => l.id === this.onAir.id) ?? null : null;
    const mine = (l) => this.mode === 'briefing' && Boolean(this.current) && l.itemId === this.current.id;
    if (onAir && mine(onAir)) return { line: onAir, at: this.onAir.at };
    const itemLine = pending.findLast(mine);
    if (itemLine) return { line: itemLine, at: 0 };
    return { line: onAir ?? pending.at(-1), at: onAir ? this.onAir.at : 0 };
  }

  // The microphone picked up the dispatcher's own voice.
  #isEcho(text) {
    const heard = normalize(text, this.pack);
    if (!heard) return true;
    const recent = this.lines.slice(-4).map((l) => normalize(l.text, this.pack)).join(' ');
    if (recent.includes(heard)) return true;
    const words = heard.split(' ');
    const vocab = new Set(recent.split(' '));
    const hits = words.filter((w) => vocab.has(w)).length;
    return words.length >= 3 && hits / words.length >= 0.7;
  }

  // A long stretch of the approval headline coming back through the mic is
  // that headline, and leaves it standing. A short phrase that could be an
  // echo or could be the operator ("walk the plank") counts as said (R3).
  #echoOfHeadline(text) {
    const line = this.armed && this.lines.find((l) => l.id === this.armed.lineId);
    const heard = normalize(text, this.pack);
    // Whole words only: "eave to run rm whic" is not an echo of it.
    return Boolean(line) && heard.split(' ').length >= 5 && ` ${normalize(line.text, this.pack)} `.includes(` ${heard} `);
  }

  // ---- input ----
  // One utterance. `voice` is true for speech recognition (subject to the
  // talking-over rule), false for typed text. Utterances are handled in order.
  hear(text, opts = {}) {
    const epoch = this.epoch;
    this.chain = this.chain
      .then(() => (epoch === this.epoch ? this.#tracedHear(String(text ?? '').trim(), opts) : undefined))
      .catch((e) => { this.say(this.#t('error')); console.error(e); })
      .then(() => this.emitState());
    return this.chain;
  }

  // One span per utterance (firstmate.radio.hear); a router call it makes is
  // its child span.
  #tracedHear(text, opts) {
    const attrs = {
      'firstmate.radio.mode': this.mode,
      'firstmate.radio.drafting': Boolean(this.draft),
      'firstmate.utterance.chars': text.length,
      'firstmate.utterance.voice': Boolean(opts.voice),
      ...(captureContent() ? { 'firstmate.utterance.text': text } : {}),
    };
    return withSpan('firstmate.radio.hear', attrs, async (span) => {
      this.heard = null;
      this.typing = !opts.voice;
      // A voice step: the keyboard carve-out no longer applies.
      if (opts.voice && this.armed) this.armed.screen = false;
      try { await this.#hear(text, opts); } finally { this.typing = false; }
      span.setAttributes({
        'firstmate.routing.intent': this.heard?.intent ?? 'none',
        'firstmate.routing.ended': Boolean(this.heard?.ended),
        'firstmate.routing.interrupt': Boolean(this.heard?.interrupt),
        'firstmate.radio.ignored': Boolean(this.heard?.ignored),
        'firstmate.radio.crosstalk': Boolean(this.heard?.crosstalk),
        'firstmate.radio.mode_after': this.mode,
        'firstmate.radio.drafting_after': Boolean(this.draft),
      });
    });
  }

  // "avast" at the start of an utterance: what follows it, or null. A misheard
  // form ("a vast", "uh vast") only counts while the dispatcher is speaking; in
  // dictation, "A vast number of tests fail" is just words.
  #interruptRest(text) {
    const phrases = this.pack.commands.interrupt;
    const rest = leading(text, phrases, this.pack);
    if (rest === null || this.paused || this.speaking()) return rest;
    return leading(text, phrases, { ...this.pack, mishearings: {} });
  }

  // A gust can split the end phrase across two utterances ("fire the" /
  // "cannons"). If `text` is only the tail of an end phrase and the last chunk
  // of the draft holds the rest, returns that chunk without it; else null.
  #splitEnd(text) {
    const tail = normalize(text, this.pack);
    if (!tail || !this.pack.terminators.some((t) => t !== tail && t.endsWith(` ${tail}`))) return null;
    const joined = `${this.draft.at(-1)} ${text}`;
    const j = parse(joined, this.pack);
    if (this.draftDenial && !this.#endsExactly(joined)) return null;
    return j.ended ? j.body : null;
  }

  // The whole utterance is the interrupt word (a courtesy word, a repeat or a
  // phantom "thank you" allowed): "Avast!", "avast, captain".
  #bareInterrupt(text) {
    const p = parse(text, this.pack);
    return p.intent === 'interrupt' && !p.ended;
  }

  // `overlapped`: the utterance began or ran while the dispatcher was speaking.
  async #hear(text, { voice = false, overlapped = false } = {}) {
    if (!text) return;

    const join = Boolean(this.draft); // continues a transmission already under way
    if (voice && (this.paused || overlapped || this.speaking())) {
      // Its own voice coming back through the mic: carry on as if nothing
      // happened. Checked first, so its own "avast" or "aye aye" never acts.
      if (this.#isEcho(text)) {
        this.heard = { echo: true };
        if (!this.#echoOfHeadline(text)) this.armed = null;
        if (!this.draft && !this.crosstalk) this.#unpause();
        return;
      }
      // Over its voice only a bare "avast" acts; nothing said with it runs.
      if (this.#bareInterrupt(text)) {
        this.#clearCrosstalk();
        this.heard = { interrupt: true };
        this.out({ type: 'heard', text, join });
        return this.#interrupt(true);
      }
      // Heard over the dispatcher: shown greyed out, never acted on. Still,
      // the operator said something after the headline, so a yes must follow
      // the headline said again (R3).
      this.out({ type: 'heard', text, join: false, ignored: 'spoken over the First Mate' });
      this.heard = { ignored: true };
      this.armed = null;
      // A barge-in cue ("wait", or "avast" with more words after it) keeps
      // playback paused a moment, so the operator can say "avast" on its own.
      // With no speaker connected nothing is playing, so nothing is held
      // (as when one drops: setSpeakers).
      if (this.speakers && (this.crosstalk || this.#bargeIn(text) || this.#interruptRest(text) !== null)) return this.#holdCrosstalk(text);
      this.#unpause();
      return;
    }

    // Typed, or spoken while the dispatcher is quiet. Anything but an exact
    // yes stands between the headline and a yes that comes after it (R3).
    if (!exactYes(text, this.pack)) this.armed = null;
    const whole = text;
    const rest = this.#interruptRest(text);
    if (rest !== null) {
      this.#clearCrosstalk();
      this.heard = { interrupt: true };
      this.out({ type: 'heard', text, join });
      this.#interrupt(!rest);
      if (!rest) return;
      text = rest;
    } else {
      this.out({ type: 'heard', text, join });
    }

    let p = parse(text, this.pack);
    // R16: yes is held to its exact forms on the whole utterance: "Avast, aye
    // aye." interrupts, and is asked again, never a yes.
    if (p.intent === 'yes' && text !== whole && !exactYes(whole, this.pack)) p = { ...p, intent: null, notYes: true };
    // A misheard "avast" ("a vast", "uh-vast") only interrupts while the
    // dispatcher speaks (#interruptRest); otherwise it is ordinary words.
    if (p.intent === 'interrupt') p = { ...p, intent: null };
    this.heard = { ...this.heard, intent: p.intent, ended: p.ended };

    // The item on the air can vanish underneath us (an approval whose agent
    // turn ended). Do not let a stale "yes" land on something else.
    if (this.mode === 'briefing' && !this.store.queue.some((i) => i.id === this.current?.id)) {
      this.current = null;
      this.mode = 'idle';
      if (!this.draft && (p.intent === 'yes' || p.intent === 'no')) {
        return this.say(`${this.#t('expired')}${this.#waiting()}`);
      }
    }

    // Heard as a yes, but not one of its exact forms ("aye aye aye aye", "aye
    // aye, fire the cannons", "Aye aye! Bye bye."): never a yes, and never an
    // order either. Asked again. A near yes ("Aye.", "Affirmative.", "Aye
    // bye.") over an approval waiting for its answer is asked again too, with
    // the whole headline: it never opens a transmission there.
    // An approval waiting anywhere (on the air or queued) counts (CPO call
    // 5): the item on the air is asked again; with nothing on the air, the
    // queued approval's whole headline is said.
    const approvalWaits = this.store.queue.some((i) => i.kind === 'approval');
    if ((p.notYes || (p.nearYes && approvalWaits)) && !this.draft) {
      this.heard = { ...this.heard, intent: null, reask: true };
      if (this.mode === 'briefing' || this.mode === 'confirming') return this.#reask();
      if (p.nearYes && approvalWaits) {
        // Not asked for: the queued headline comes up in answer to a near
        // yes, so it is never taken as read on the screen (H4 r8 A13).
        const item = this.store.queue.find((i) => i.kind === 'approval');
        this.current = item;
        this.detail = 0;
        this.mode = 'briefing';
        return this.#sayApproval(item);
      }
      return this.say(this.#t(this.store.queue.length ? 'hintNext' : 'nothingWaiting'));
    }

    // The words given with a denial end only on the exact end phrase: the
    // approval is already denied, so waiting costs nothing, and a near miss
    // ("make the pirates fight the cannons") stays in the reason (R15).
    const nearOnly = p.ended && !this.#endsExactly(text);

    if (this.draft) {
      if (p.intent === 'no' && !p.ended) {
        const denial = this.#takeDraft();
        this.tone('cancel');
        // The approval stays denied; only the words given with it are scratched.
        if (denial) return this.#closeCurrent(this.#t('denied', { callsign: denial.thread?.callsign ?? this.#callsign(denial.item) }));
        return this.say(this.#t('scratched'));
      }
      if (!p.ended || (this.draftDenial && nearOnly)) {
        const rest = this.#splitEnd(text);
        if (rest === null) { this.draft.push(text); return; }
        this.heard.ended = true;
        return this.#endDraft([...this.draft.slice(0, -1), rest].filter(Boolean).join(' '));
      }
      return this.#endDraft([...this.draft, p.body].filter(Boolean).join(' '));
    }

    if (p.intent) return this.#command(p.intent, { voice });
    // R15: "negative, <reason>" over an approval denies it at once, even when
    // the end phrase comes in a later chunk. The words that follow are the
    // reason: read back once the end phrase is heard, sent only on "aye aye".
    const item = this.mode === 'briefing' ? this.current : null;
    if (item?.kind === 'approval' && (!p.ended || nearOnly)) {
      const a = address(text, this.pack, this.store.open.map((t) => t.callsign));
      if (a.leading === 'no' && a.rest) {
        this.interrupted = null;
        this.agents.resolveApproval(item.id, false);
        this.current = null;
        this.mode = 'idle';
        this.tone('cancel');
        this.draft = [a.rest];
        this.draftDenial = { item, thread: this.store.thread(item.threadId) };
        return;
      }
    }
    if (p.ended) return p.body ? this.#transmission(p.body) : this.say(this.#t('nothingReceived'));
    // A read-back waits for yes or no. Anything else (no proword, no end
    // phrase) is asked again, never kept as a silent correction: a correction
    // is "belay that, <new words>, fire the cannons", or ends with the end phrase.
    if (this.#awaitingYesNo()) {
      this.heard = { ...this.heard, reask: true };
      return this.say(this.#t('yesNo'));
    }
    this.draft = [text];
  }

  // Ends on the exact end phrase, not a near miss of it.
  #endsExactly(text) {
    return parse(text, { ...this.pack, nearMiss: false }).ended;
  }

  // Clears the transmission under way; returns the approval it denies, if any.
  #takeDraft() {
    const denial = this.draftDenial;
    this.draft = null;
    this.draftDenial = null;
    return denial;
  }

  // The end phrase closed the transmission under way.
  #endDraft(full) {
    const denial = this.#takeDraft();
    if (denial) {
      if (!full) return this.#closeCurrent(this.#t('denied', { callsign: denial.thread?.callsign ?? this.#callsign(denial.item) }));
      return this.#readBackDenial(denial.item, denial.thread, full);
    }
    return full ? this.#transmission(full) : this.say(this.#t('nothingReceived'));
  }

  // The operator cleared the screen: stop talking, forget anything half-said
  // or half-asked, and go back to listening. The backlog, the crew and their
  // work are left alone; "standby" stays as the operator set it.
  // This does not wait its turn behind earlier utterances: a stuck one (a
  // router call that never answers) is exactly what it is for.
  reset() {
    this.epoch += 1;
    this.paused = null;
    this.#clearCrosstalk();
    this.chain = Promise.resolve();
    this.draft = null;
    this.draftDenial = null;
    this.pending = null;
    this.current = null;
    this.detail = 0;
    this.mode = 'idle';
    this.interrupted = null;
    this.paused = null;
    this.heldNotice = null;
    this.doneUpTo = this.seq;
    this.onAir = null;
    this.out({ type: 'stop' });
    this.emitState();
  }

  // ---- interruption ----
  // Stops playback and remembers where, if it was a line of the item being
  // briefed. It never changes the mode or the item on the air: a read-back
  // stays waiting, idle stays idle, and the item briefed stays the item.
  #interrupt(ack) {
    const cut = this.paused?.line ? this.paused : (this.speaking() ? this.#cutPoint() : null);
    this.paused = null;
    this.armed = null;
    this.out({ type: 'stop' });
    this.doneUpTo = this.seq;
    this.onAir = null;
    const ours = this.mode === 'briefing' && this.current && cut?.line.itemId === this.current.id;
    const item = ours && this.store.queue.find((i) => i.id === this.current.id);
    if (item) {
      // A resumed line carries a "back to ..." prefix; remember the report text under it.
      const { body } = cut.line;
      const line = body ? { ...cut.line, rich: body.rich, text: body.rich.replace(/`/g, '') } : cut.line;
      const at = body ? Math.max(0, cut.at - body.offset) : cut.at;
      this.interrupted = { line, at, itemId: item.id };
    }
    this.tone('stop');
    if (ack) this.say(this.#t('interrupted'), { overlap: true });
  }

  #resume({ asked = false } = {}) {
    const it = this.interrupted;
    this.interrupted = null;
    const item = it && this.store.queue.find((i) => i.id === it.itemId);
    if (!item) return this.say(this.#t('nothingToResume'));
    this.current = item;
    this.mode = 'briefing';
    // An approval is never picked up mid-sentence: the whole headline again,
    // command and risks first, so "aye aye" answers what was just heard.
    if (item.kind === 'approval') return this.#sayApproval(item, { asked });
    const text = fromSentence(it.line.rich, it.at);
    const full = this.#t('resumeFrom', { callsign: this.#callsign(item), text });
    const offset = full.replace(/`/g, '').length - text.replace(/`/g, '').length;
    return this.say(full, { itemId: item.id, body: { rich: text, offset } });
  }

  // After a side-trip (a new thread, a message to another thread) go back to
  // the report that was interrupted.
  #backToReport() {
    if (this.interrupted) return this.#resume();
  }

  // What the agent is told when the operator cut into its report.
  #withContext(said, it, item) {
    const heard = it.line.text.slice(0, it.at).trim();
    const unheard = it.line.text.slice(it.at).trim();
    const later = item.brief.details.slice(this.detail);
    const lines = ['The operator interrupted your spoken report to say something.'];
    lines.push(heard ? `They had heard up to: "${heard}"` : 'They cut in before hearing this line.');
    if (unheard) lines.push(`They did not hear: "${unheard}"`);
    if (later.length) lines.push(`They have not heard ${later.length} further detail line${later.length > 1 ? 's' : ''} of the report.`);
    lines.push('', `What they said: ${said}`);
    return lines.join('\n');
  }

  // A read-back (or a direct message) is on the table, waiting for yes or no.
  // A clarifying question ("which project?") is not: its answer is an order.
  #awaitingYesNo() {
    return this.mode === 'confirming' && Boolean(this.pending?.project || this.pending?.thread);
  }

  // ---- commands (a whole utterance that is a proword) ----
  async #command(intent, { voice = false } = {}) {
    // "next" ("parley", "weigh anchor") always lifts a hold ("drop anchor"),
    // whether the hold was set while idle, while a report was on the air, or
    // while a read-back waits for its answer.
    if (intent === 'next') this.held = false;
    // Waiting on a read-back only yes and no act; "repeat" says it again.
    // Every other command word is answered by asking yes or no again.
    if (this.#awaitingYesNo() && !['yes', 'no', 'repeat'].includes(intent)) return this.say(this.#t('yesNo'));
    switch (intent) {
      case 'repeat':
        // Said again whole, the approval headline still stands to be answered.
        if (this.lines.at(-1)?.arm && this.mode === 'briefing' && this.current?.id === this.lines.at(-1).itemId) return this.#sayApproval(this.current, { asked: true });
        return this.say(this.lastSaid || this.#t('nothingToRepeat'));
      case 'radiocheck':
        return this.say(this.#t('soundCheck'));
      case 'sitrep':
        return this.say(this.sitrep());
      case 'standby':
        this.held = true;
        return this.say(this.#t('holding'));
      case 'resume':
        // A resumed headline is never asked at the keyboard, even when
        // "steady as she goes" was typed (CPO 2026-12-04 12:20, ruling 1):
        // a typed yes on it needs a fresh "parley".
        return this.#resume();
    }

    if (this.mode === 'confirming') {
      if (intent === 'yes') return this.#dispatch();
      if (intent === 'no') {
        this.pending = null;
        this.mode = 'idle';
        this.tone('cancel');
        this.say(`${this.#t('scratched')}${this.interrupted ? '' : this.#waiting()}`);
        return this.#backToReport();
      }
      return this.say(this.#t('yesNo'));
    }

    // Any other command moves on from an interrupted report.
    this.interrupted = null;

    if (this.mode === 'briefing') {
      const item = this.current;
      const cs = this.#callsign(item);
      if (intent === 'more') {
        const line = item.brief.details[this.detail];
        if (!line) return this.say(this.#t('endOfReport'));
        this.detail += 1;
        return this.say(this.#agentText(line, item) || this.#t('endOfReport'), { itemId: item.id });
      }
      if (intent === 'skip') {
        this.store.toBack(item.id);
        this.current = null;
        this.mode = 'idle';
        return this.say(`${this.#t('movedBack', { callsign: cs })}${this.#waiting()}`);
      }
      if (item.kind === 'approval') {
        if (intent === 'yes') return this.#approve(item, { voice });
        if (intent === 'no') {
          this.agents.resolveApproval(item.id, false);
          return this.#closeCurrent(this.#t('denied', { callsign: cs }));
        }
        return this.#reask();
      }
      if (intent === 'yes' || intent === 'next') {
        this.store.remove(item.id);
        return this.#closeCurrent(intent === 'next' ? '' : this.#t('noted'), intent === 'next');
      }
      if (intent === 'out') {
        this.store.closeThread(item.threadId);
        this.store.remove(item.id);
        return this.#closeCurrent(this.#t('signedOff', { callsign: cs }));
      }
      if (intent === 'no') return this.say(this.#t('giveReply', { callsign: cs }));
    }

    // idle
    if (intent === 'next') return this.#briefNext({ asked: true });
    return this.say(this.#t(this.store.queue.length ? 'hintNext' : 'nothingWaiting'));
  }

  // ---- a finished transmission ("... over and out") ----
  async #transmission(body) {
    const a = address(body, this.pack, this.store.open.map((t) => t.callsign));

    if (this.mode === 'confirming') {
      const raw = `${this.pending.raw}\nCorrection from the operator: ${body}`;
      if (this.pending.reply?.denial) return this.#readBackDenial(this.pending.reply.item, this.pending.thread, raw);
      if (this.pending.reply) return this.#readBackReply(this.pending.reply.item, this.pending.thread, raw, this.pending.reply.context);
      return this.#route(raw, this.pending.thread?.callsign, this.pending.create, this.pending.near);
    }

    // A callsign only addresses a thread if that thread exists; otherwise it
    // is just the first word of the instruction.
    const addressed = a.callsign ? this.store.byCallsign(a.callsign) : null;
    const elsewhere = !a.newTraffic && addressed && addressed.id !== this.current?.threadId;

    if (this.mode === 'briefing' && !a.newTraffic && !elsewhere) {
      const item = this.current;
      const cs = this.#callsign(item);
      if (item.kind === 'approval') {
        if (a.leading === 'no') {
          // Denied at once. Words given with the denial are an order like any
          // other: read back, and sent to the agent only on "aye aye".
          this.interrupted = null;
          this.agents.resolveApproval(item.id, false);
          if (!a.rest) return this.#closeCurrent(this.#t('denied', { callsign: cs }));
          return this.#readBackDenial(item, this.store.thread(item.threadId), a.rest);
        }
        // Anything else over a waiting approval is answered with its whole
        // headline: a question ending "aye aye, or walk the plank?" is only
        // ever the headline itself, so the yes after it answers what was heard.
        // The operator asked for something else, not this headline: it is
        // not taken as read on the screen.
        return this.#sayApproval(item);
      }
      const thread = this.store.thread(item.threadId);
      const said = addressed ? a.rest : body;
      const it = this.interrupted?.itemId === item.id ? this.interrupted : null;

      if (it) {
        // Cut in on a report: work out what the operator meant.
        this.tone('working');
        let kind = 'reply';
        try {
          ({ kind } = await this.sort({
            said,
            report: [item.brief.headline, item.brief.ask, ...item.brief.details].filter(Boolean).join(' '),
            heard: it.line.text.slice(0, it.at),
            unheard: it.line.text.slice(it.at),
            thread,
          }));
        } catch (e) {
          console.error('sort failed:', e.message);
        }
        if (kind === 'resume' || kind === 'drop') return this.#resume();
        if (kind === 'new') {
          this.current = null;
          return this.#route(said, null, 'thread', thread?.project);
        }
      }
      // A reply is an order like any other: read back, sent only on "aye aye".
      return this.#readBackReply(item, thread, said, it);
    }

    // New instruction. Leaves any item on the air where it is in the backlog;
    // an interrupted report resumes once this is dispatched or scratched.
    this.current = null;
    if (a.create) return this.#route(a.rest, null, a.create);
    return this.#route(a.newTraffic || addressed ? a.rest : body, addressed?.callsign);
  }

  // create: 'project' = the operator asked for a brand new project (and thread);
  //         'thread'  = force a new thread in whichever project is meant.
  // near:   project to assume when the operator names none.
  async #route(raw, callsign, create = null, near = null) {
    const direct = !create && callsign && this.store.byCallsign(callsign);
    if (direct) {
      this.pending = { raw, thread: direct, instruction: raw };
      this.mode = 'confirming';
      return this.say(this.#t('direct', { callsign: direct.callsign, text: raw }));
    }

    this.tone('working');
    let r;
    try {
      r = await this.route({ text: raw, projects: this.projects(), threads: this.store.open, create, near, sessions: create === 'project' ? [] : this.sessions() });
    } catch (e) {
      console.error('route failed:', e.message);
      this.mode = 'idle';
      this.pending = null;
      this.say(this.#t('routeFailed'));
      return this.#backToReport();
    }
    this.mode = 'confirming';
    if (r.clarify) {
      this.pending = { raw, create, near };
      return this.say(r.clarify);
    }
    const thread = !create && r.callsign ? this.store.byCallsign(r.callsign) : null;
    // Who will take it on: the free crew member whose trade fits the task.
    const crew = thread ? null : this.store.nextCallsign(r.role);
    this.pending = {
      raw, create, near, thread, project: r.project, title: r.title, instruction: r.instruction,
      model: r.model, effort: r.effort, role: r.role, callsign: crew, session: thread ? null : r.session ?? null,
    };
    const { session } = this.pending;
    const host = r.project.host ?? 'this computer';
    const names = { project: r.project.spoken, callsign: thread?.callsign, crew, session: session?.title, host };
    let where = this.#t('whereNewThread', names);
    if (thread) where = this.#t('whereThread', names);
    else if (session) where = this.#t('whereSession', names);
    else if (r.project.isNew) where = this.#t('whereNewProject', names);
    // Picking up a session someone has open would tangle the two transcripts.
    const warnings = [];
    if (session?.live) warnings.push(this.#t('sessionOpen', names));
    if (r.project.online === false) warnings.push(this.#t('peerAsleep', names));
    const readback = [r.readback, ...warnings].join(' ');
    return this.say(this.#t('readback', { where, readback }));
  }

  // A reply to a report waits for yes or no. The report stays in the backlog
  // until the reply is sent; "walk the plank" goes back to it.
  #readBackReply(item, thread, said, context) {
    this.current = null;
    this.mode = 'confirming';
    this.pending = {
      raw: said, thread, instruction: context ? this.#withContext(said, context, item) : said,
      reply: { item, context },
    };
    return this.say(this.#t('direct', { callsign: thread?.callsign ?? this.#callsign(item), text: said }));
  }

  // The words given with a denial ("negative, use yarn instead"): the request
  // is already denied; these wait for yes or no like a reply to a report.
  #readBackDenial(item, thread, said) {
    this.current = null;
    this.mode = 'confirming';
    this.pending = {
      raw: said, thread,
      instruction: `The operator denied your last permission request. Their orders: ${said}`,
      reply: { item, context: null, denial: true },
    };
    const callsign = thread?.callsign ?? this.#callsign(item);
    return this.say(`${this.#t('denied', { callsign })} ${this.#t('direct', { callsign, text: said.trim().replace(/[.!?]+$/, '') })}`);
  }

  async #dispatch() {
    const { pending } = this;
    if (pending.reply) {
      this.pending = null;
      this.interrupted = null;
      this.store.remove(pending.reply.item.id);
      this.agents.send(pending.thread, pending.instruction);
      this.tone('sent');
      return this.#closeCurrent(this.#t('copies', { callsign: pending.thread.callsign }));
    }
    if (!pending.thread && !pending.project) return this.say(this.#t('tellProject'));
    if (!pending.thread && pending.project.isNew) {
      try {
        await this.createProject(pending.project);
      } catch (e) {
        console.error('create project failed:', e.message);
        return this.say(this.#t('createFailed'));
      }
    }
    const { project, session } = pending;
    const thread = pending.thread ?? this.store.createThread({
      project: project.name, cwd: session?.cwd ?? project.cwd, title: session?.title ?? pending.title,
      model: pending.model, effort: pending.effort, role: pending.role, callsign: pending.callsign,
      host: project.host, remote: project.remote,
      session: session && { id: session.id, fork: session.live },
    });
    this.agents.send(thread, pending.instruction);
    this.pending = null;
    this.mode = 'idle';
    this.tone('sent');
    this.say(`${this.#t('copies', { callsign: thread.callsign })}${this.interrupted ? '' : this.#waiting()}`);
    return this.#backToReport();
  }

  // ---- backlog ----
  #callsign(item) { return this.store.thread(item?.threadId)?.callsign ?? 'Unknown'; }

  #waiting() {
    const n = this.store.queue.length;
    if (!n || this.held) return '';
    return ` ${this.#t('waiting', { n })}`;
  }

  // `asked`: the operator asked for the next item ("next"); autoAdvance and
  // notices bring one up unasked.
  #briefNext({ asked = false } = {}) {
    const item = this.store.queue[0];
    if (!item) {
      this.current = null;
      this.mode = 'idle';
      return this.say(this.#t('nothingWaiting'));
    }
    const thread = this.store.thread(item.threadId);
    this.current = item;
    this.detail = 0;
    this.mode = 'briefing';
    if (item.kind === 'approval') return this.#sayApproval(item, { asked });
    return this.#sayReport(item);
  }

  // A report from the start: who, the headline, the ask.
  #sayReport(item) {
    const thread = this.store.thread(item.threadId);
    const who = this.#t('who', { callsign: thread?.callsign ?? 'Unknown', project: this.#spoken(thread) });
    const more = item.brief.details.length ? ` ${this.#t('moreHint')}` : '';
    const headline = this.#agentText(item.brief.headline, item) || this.#t('nothingReported');
    const ask = item.brief.ask ? this.#agentText(item.brief.ask, item) : '';
    return this.say(`${who} ${headline}${ask ? ` ${ask}` : ''}${more}`, { itemId: item.id });
  }

  // The whole approval headline, from the start: who asks, the command and
  // its risks, then the question. The only line that arms a yes (R3).
  // `asked`: in answer to what the operator just asked for (see the invariant
  // above); `before`: a reason said first, in the same line.
  #sayApproval(item, { asked = false, before = '' } = {}) {
    const thread = this.store.thread(item.threadId);
    const who = this.#t('who', { callsign: thread?.callsign ?? 'Unknown', project: this.#spoken(thread) });
    // Too many programs to name: say how to hear every one.
    const all = item.brief.more ? ` ${this.#t('allHint')}` : '';
    const line = this.#t('approval', { who, headline: `${this.#agentText(item.brief.headline, item)}${all}` });
    return this.say(before ? `${before} ${line}` : line, { itemId: item.id, arm: true, asked });
  }

  // Asked again: over an approval, its whole headline (which ends with the
  // question), so the yes that follows answers what was just heard.
  // Over a report, the report whole (who, headline and ask: CPO 2026-12-03
  // 22:28, ruling (c)), never only "aye aye, or walk the plank?".
  #reask() {
    if (this.mode === 'briefing' && this.current?.kind === 'approval') return this.#sayApproval(this.current, { asked: true });
    if (this.mode === 'briefing' && this.current && this.store.queue.some((i) => i.id === this.current.id)) return this.#sayReport(this.current);
    return this.say(this.#t('yesNo'));
  }

  // The one place an approval is granted. Unless this item's whole headline
  // is the last thing said, with nothing cut or switched since, the yes is not
  // taken: the headline is said again, whole, and waits for a fresh yes.
  #approve(item, { voice = false } = {}) {
    const a = this.armed;
    // Heard to its end, or (typed only) read on the screen under the keyboard
    // carve-out.
    // With no speaker a spoken yes is never taken: nothing could have played
    // the headline to the operator's ear (CPO call 3).
    if (voice && !this.speakers) {
      this.heard = { ...this.heard, reask: true };
      return this.#sayApproval(item, { asked: true, before: this.#t('typeYes') });
    }
    const whole = Boolean(a) && (a.heard || (!voice && a.screen)) && a.itemId === item.id && this.lines.at(-1)?.id === a.lineId
      && this.mode === 'briefing' && this.current?.id === item.id && !this.interrupted;
    if (!whole) {
      this.heard = { ...this.heard, reask: true };
      return this.#sayApproval(item, { asked: true });
    }
    this.agents.resolveApproval(item.id, true);
    return this.#closeCurrent(this.#t('cleared', { callsign: this.#callsign(item) }));
  }

  // Text an agent wrote, made safe to say: the pack's command words and end
  // phrases are removed, so the First Mate never says them for an agent. In an
  // approval the parts in backticks (program names, the full command) keep
  // their shape and a radio phrase in them is said as "radio word"; the
  // agent's claim around them loses those words outright.
  // Text built so taking the words out keeps forming new ones (scrub() runs
  // out of passes) is not said: an approval is said without the agent's claim,
  // or failing that as a command it can't read; anything else, a fixed line.
  #agentText(rich, item) {
    const approval = item?.kind === 'approval';
    const said = scrub(rich, this.pack, { keepTicks: approval, fallback: null });
    if (said !== null) return said;
    if (!approval) return this.#t('unsayable');
    // The claim is the last part: a path in the command may hold the words.
    const at = rich.lastIndexOf(' The agent says: ');
    const bare = scrub(at < 0 ? rich : rich.slice(0, at), this.pack, { keepTicks: true, fallback: null });
    return bare ?? this.#t('unsayableApproval');
  }

  #spoken(thread) {
    const p = this.projects().find((x) => x.name === thread?.project);
    return p?.spoken ?? (thread?.project ?? '').replace(/[-_]+/g, ' ');
  }

  #closeCurrent(ack, advance = false) {
    this.current = null;
    this.mode = 'idle';
    // autoAdvance waits until a device that speaks has registered: with none,
    // nothing tells an echo or a second "aye aye" from the operator's answer,
    // so the next item (an approval, maybe) is never moved onto by itself.
    if ((advance || (this.config.autoAdvance && this.speakers)) && this.store.queue.length && !this.held) {
      if (ack) this.say(ack);
      // Moved on by autoAdvance, the next item was not asked for.
      return this.#briefNext({ asked: advance });
    }
    const text = `${ack}${this.#waiting()}`.trim();
    return this.say(text || this.#t('nothingMore'));
  }

  // A new backlog item arrived. Only announce it when the air is clear.
  notify(item) {
    this.chain = this.chain.then(() => {
      if (this.userTalking || this.speaking()) {
        if (this.store.queue.some((i) => i.id === item.id)) this.heldNotice = item;
        this.emitState();
        return;
      }
      const clear = this.mode === 'idle' && !this.draft && !this.held;
      if (clear) {
        this.tone('traffic');
        // Announce the report at the head of the backlog. Several jobs can
        // finish in the same moment and all be queued before the first notice
        // runs; the first of them is still announced, the rest wait.
        if (this.store.queue[0]?.id === item.id) this.say(this.#t(item.kind === 'approval' ? 'needsApproval' : 'ready', { callsign: this.#callsign(item) }));
      }
      this.emitState();
    });
    return this.chain;
  }

  greeting() { return this.#t('greeting', { sitrep: this.sitrep() }); }
  // A fresh client is greeted (server.js): a line said after any headline,
  // so a yes after it waits for the headline again (H4 r7 note).
  greet() {
    this.armed = null;
    return this.greeting();
  }

  sitrep() {
    const running = this.store.open.filter((t) => t.status === 'running');
    const n = this.store.queue.length;
    const parts = [];
    if (running.length) {
      const items = running.map((t) => this.#t('workingItem', { callsign: t.callsign, project: this.#spoken(t) }));
      const names = `${items.slice(0, 3).join(', ')}${items.length > 3 ? this.#t('andOthers') : ''}`;
      parts.push(this.#t('working', { n: running.length, names }));
    }
    if (n) parts.push(this.#t('waitingFor', { n, first: this.#callsign(this.store.queue[0]) }));
    if (this.mode === 'confirming') parts.push(this.#t('awaitingYes'));
    return parts.length ? parts.join(' ') : this.#t('allQuiet');
  }
}

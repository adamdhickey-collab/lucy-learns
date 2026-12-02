// The guided activity player. One instruction per screen, and one question at
// the end.
//
// Phases: step (1..n, walked once) → ask (did it go well?) → done. A round
// opened from the activity screen starts on step one, because that screen has
// already said what the level is and what to bring. `ready` is shown only
// when the done screen carries straight on into a level nobody has read yet.
//
// A round is one walk through the steps. The answer to the one question saves
// the round and decides the level: went well opens the next one, not yet keeps
// this one. See `wentWell` in metrics.js.
//
// This screen used to carry a great deal more: reps counted in a loop, a
// second question about how excited the dog was, a detail form, steps read
// aloud, steps that turned on a clock, and seven verdicts. Each was reasonable
// alone. Together they were a control panel in front of somebody holding a
// leash, and the level moved on a rule nobody could read off the screen.

import {
  activityBySlug,
  isAvailable,
  IMAGES,
  VERDICT_ART,
  stepsForLevel,
  levelOf,
  TRAINER,
} from '../content.js';
import { addSession, getDog, isStorageOk, resolveCue, sessionsFor, setLevel } from '../store.js';
import { currentLevel, roundResult } from '../metrics.js';
import { programProgress, programGain } from '../program.js';
import { levelPips } from '../programui.js';
import { primeChime, playChime } from '../chime.js';
import {
  html,
  join,
  icon,
  cadenceWords,
  toast,
  focusOnNavigate,
  trapModal,
  confirmSheet,
  withTransition,
} from '../ui.js';

let session = null;
let wakeLock = null;

function begin(activity, level, phase = 'step') {
  session = {
    slug: activity.slug,
    levelNumber: level.number,
    phase,
    stepIndex: 0,
    startedAt: Date.now(),
    // Set when the round is stopped from "too excited". It is the only thing
    // recorded about a round besides the answer.
    endedEarly: false,
    // How many rounds of this level were already logged when this one began.
    // Fixed here rather than read from the log on each render: saving the
    // round adds one, and a step that alternates would flip under the done
    // screen. See `alternate` in stepsForLevel.
    roundsBefore: sessionsFor(activity.id).filter((s) => s.levelNumber === level.number).length,
    saved: null,
    result: null,
    gain: null,
    sheetOpen: false,
    releaseTrap: null,
  };
  resetTimer();
}

let wakeAsked = false;

/** Asked on every step screen, so it has to be safe to ask twice. */
async function keepAwake() {
  if (wakeLock || wakeAsked) return;
  wakeAsked = true;
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    /* not supported, or the tab lost focus. Practice still works. */
  }
  wakeAsked = false;
}

function releaseAwake() {
  if (wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

function closeSheet() {
  if (!session) return;
  session.sheetOpen = false;
  refresh();
}

// ---------------------------------------------------------------------------
// The step timer
// ---------------------------------------------------------------------------
//
// A step that asks for a length of time carries `timer`, in seconds. The
// screen shows the clock, one button starts it, and when it runs out the
// player moves on by itself, so nobody is counting under their breath or
// looking for a stopwatch with a leash in one hand.
//
// At module scope beside the session because a re-render must not restart it:
// opening "too excited" redraws the screen, and the clock has to come back
// showing what is left.
//
// Kept as a deadline rather than a count of ticks. A phone that throttles the
// page while the screen is dim would otherwise run a thirty second stay long.

const timer = { step: -1, total: 0, left: 0, deadline: 0, tick: 0 };

const timerRunning = () => timer.tick !== 0;

function resetTimer() {
  if (timer.tick) clearInterval(timer.tick);
  timer.tick = 0;
  timer.step = -1;
  timer.total = 0;
  timer.left = 0;
}

function pauseTimer() {
  if (!timerRunning()) return;
  clearInterval(timer.tick);
  timer.tick = 0;
  timer.left = Math.max(timer.deadline - Date.now(), 0);
  paintTimer();
}

function startTimer() {
  if (timerRunning() || !timer.total) return;
  // Finished and pressed again is a second go at the same step.
  if (timer.left <= 0) timer.left = timer.total;
  timer.deadline = Date.now() + timer.left;
  timer.tick = setInterval(() => {
    timer.left = timer.deadline - Date.now();
    if (timer.left > 0) {
      paintTimer();
      return;
    }
    resetTimer();
    // A sound, and a buzz where the phone has one, because the handler is
    // watching the dog. See chime.js for what the sound may and may not be.
    playChime();
    if (navigator.vibrate) navigator.vibrate(200);
    advance();
  }, 200);
  paintTimer();
}

const clockText = (ms) => {
  const seconds = Math.ceil(Math.max(ms, 0) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Spoken length, for the button and the screen reader: "30 seconds", "2 minutes". */
const lengthWords = (seconds) => {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = seconds / 60;
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
};

/** Paint the clock in place. Never a re-render: it runs five times a second. */
function paintTimer() {
  const clock = document.querySelector('[data-timer-clock]');
  if (!clock) return;
  clock.textContent = clockText(timer.left);
  const fill = document.querySelector('[data-timer-fill]');
  if (fill) {
    const done = timer.total ? 1 - Math.max(timer.left, 0) / timer.total : 0;
    fill.style.width = `${(done * 100).toFixed(2)}%`;
  }
  const button = document.querySelector('[data-timer-toggle]');
  if (button) {
    button.textContent = timerRunning()
      ? 'Pause'
      : timer.left < timer.total
        ? 'Resume'
        : 'Start timer';
  }
}

/** Line the timer up with the step on screen. Called from every wire. */
function syncTimer(steps) {
  if (session.phase !== 'step') {
    resetTimer();
    return;
  }
  const seconds = steps[session.stepIndex].timer || 0;
  if (timer.step !== session.stepIndex) {
    resetTimer();
    timer.step = session.stepIndex;
    timer.total = seconds * 1000;
    timer.left = timer.total;
  }
  paintTimer();
}

/** On from the step on screen: the next step, or the question after the last. */
function advance() {
  if (!session || session.phase !== 'step') return;
  const activity = activityBySlug(session.slug);
  const steps = stepsForLevel(activity, levelOf(activity, session.levelNumber), session.roundsBefore);
  if (session.stepIndex < steps.length - 1) session.stepIndex += 1;
  else session.phase = 'ask';
  refresh('forward');
}

// ---------------------------------------------------------------------------
// The back-button guard
// ---------------------------------------------------------------------------
//
// The phases where leaving costs something that was never written down.
// Shared, so the close button and the back gesture can never disagree about
// what counts as unsaved.
const UNSAVED_PHASES = ['step', 'ask'];

const isUnsaved = () => Boolean(session) && UNSAVED_PHASES.includes(session.phase);

/**
 * Back out of a live round and it is gone, unwritten.
 *
 * The close button asks first. Back did not, because with hash routing it
 * simply changes the hash and the router tears the player down before
 * anything can object. On Android, back is the primary way people leave
 * anything, so the same reflex that closes a dialog also silently threw away
 * a round.
 *
 * The fix is a duplicate history entry pushed when practice starts. It carries
 * the same hash as the real one, so landing back on it fires `popstate` but no
 * `hashchange` — the router never runs, the screen never changes, and the
 * press becomes an event we can answer instead of a navigation we have to
 * undo. Answering it means pushing the duplicate again, so the guard survives
 * as long as the round does.
 */
let guardArmed = false;
let popHandler = null;
let confirmClose = null;

function askToLeave() {
  // One question at a time: a second press while the sheet is up would
  // otherwise stack another copy of it behind the first.
  if (confirmClose) return;
  // A clock that ran out behind the question would turn the screen over
  // under it.
  pauseTimer();
  confirmClose = confirmSheet({
    title: 'Leave practice?',
    body: 'This round is not saved yet.',
    confirmLabel: 'Leave',
    cancelLabel: 'Keep going',
    onConfirm: () => {
      confirmClose = null;
      leavePlayer();
    },
    onDismiss: () => {
      confirmClose = null;
    },
  });
}

function armExitGuard() {
  if (guardArmed) return;
  guardArmed = true;
  history.pushState(null, '', location.hash);

  popHandler = () => {
    if (!isUnsaved()) {
      disarmExitGuard();
      return;
    }
    // The press consumed the duplicate, so put it back before anything else:
    // whatever the answer turns out to be, the player has to still be here
    // while the question is on screen.
    history.pushState(null, '', location.hash);

    // Back closes what is on top first.
    if (session.sheetOpen) {
      closeSheet();
      return;
    }
    askToLeave();
  };

  window.addEventListener('popstate', popHandler);
}

/**
 * @param {boolean} consume  Also spend the duplicate entry. Pass true only
 *   when the player is staying put — a round that just saved, say. The
 *   duplicate is otherwise left behind and the next back press goes to it
 *   instead of anywhere, which reads on Android as a button that did nothing.
 *   Not safe while navigating away: the pop would be racing the hash change
 *   that is already leaving, and there the leftover entry is harmless anyway.
 */
function disarmExitGuard(consume = false) {
  if (!guardArmed) return;
  guardArmed = false;
  window.removeEventListener('popstate', popHandler);
  popHandler = null;
  if (confirmClose) {
    confirmClose();
    confirmClose = null;
  }
  // The listener is already gone, and the entry carries the player's own
  // hash, so this pops quietly: no hashchange, no route, nothing on screen.
  if (consume) history.back();
}

/** Leave a live round for the activity it belongs to, guard and all. */
function leavePlayer() {
  disarmExitGuard();
  resetTimer();
  releaseAwake();
  const slug = session ? session.slug : null;
  session = null;
  location.hash = slug ? `#/activity/${slug}` : '#/activities';
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

function topBar(label, value, max) {
  return html`
    <div class="player-top">
      <button class="icon-btn" type="button" data-exit aria-label="Leave practice">
        ${icon('close')}
      </button>
      <div
        class="progress-track"
        role="progressbar"
        aria-valuenow="${value}"
        aria-valuemin="0"
        aria-valuemax="${max}"
        aria-label="${label}"
      >
        <span style="transform: scaleX(${max ? Math.min(value / max, 1).toFixed(3) : 0})"></span>
      </div>
      <span class="badge">${label}</span>
    </div>
  `;
}

function readyScreen(activity, level) {
  const cover = IMAGES[activity.coverImage];
  const steps = stepsForLevel(activity, level);

  return html`
    ${topBar('Get ready', 0, 1)}
    <div class="player-scroll">
      <div class="player-inner">
        <figure class="step-figure">
          <img src="${cover.src}" alt="${cover.alt}" />
        </figure>
        <p class="step-count">
          Level ${level.number} · ${level.title}${level.cadence ? ` · ${cadenceWords(level.cadence)}` : ''}
        </p>
        <h1 class="step-instruction">${level.setup}</h1>
        <p class="section-note" style="margin-top: var(--s-3)">
          ${steps.length} steps, about ${activity.estimatedMinutes} minutes. If it goes well,
          the next level opens.
        </p>
        <div class="result-group">
          <h2>You need</h2>
          <ul class="checklist">
            ${join(activity.equipment.map((item) => html`<li>${item}</li>`))}
          </ul>
        </div>
      </div>
    </div>
    <div class="player-foot">
      <button class="btn btn--lg btn--block" type="button" data-start>Start</button>
    </div>
  `;
}

function stepScreen(activity, level) {
  const steps = stepsForLevel(activity, level, session.roundsBefore);
  const step = steps[session.stepIndex];
  const img = step.image ? IMAGES[step.image] : null;
  const isLast = session.stepIndex === steps.length - 1;
  const label = `Step ${session.stepIndex + 1} of ${steps.length}`;

  return html`
    ${topBar(label, session.stepIndex, steps.length)}
    <div class="player-scroll">
      <div class="player-inner">
        ${/* One step in the app shows both outcomes. `avoid` on the step is
              what asks for it. Two <figure>s rather than one with two images:
              each picture needs its own caption, and the caption is the only
              thing saying which of the two is which. */ ''}
        ${img && step.avoid && IMAGES[step.avoid]
          ? html`<div class="step-pair">
              <figure class="step-pair-item">
                <img src="${img.src}" alt="${img.alt}" />
                <figcaption>Like this</figcaption>
              </figure>
              <figure class="step-pair-item step-pair-item--avoid">
                <img src="${IMAGES[step.avoid].src}" alt="${IMAGES[step.avoid].alt}" />
                <figcaption>Not this</figcaption>
              </figure>
            </div>`
          : img
            ? html`<figure class="step-figure">
                <img src="${img.src}" alt="${img.alt}" />
              </figure>`
            : ''}

        ${/* Which exercise this is, on every step. Without it nothing here
              said: "Ask Lucy to lie down" is a Stay step, a Crawl step and a
              Settle step, and somebody landing on it from a link, a reload or
              a glance back at the phone had only the instruction to guess
              from. The same line the question screen already carries. */ ''}
        <p class="step-count">${activity.title} · Level ${level.number}</p>
        <h1 class="step-instruction">${step.instruction}</h1>

        ${step.cue
          ? html`<div class="say">
              <span class="label">Say</span>
              <span class="cue">“${resolveCue(step.cue)}”</span>
            </div>`
          : ''}

        ${/* The clock is silent to a screen reader while it runs: a number
              changing every second is noise, and the step turning over is
              announced by the next instruction taking focus. */ ''}
        ${step.timer
          ? html`<div
              class="step-timer"
              role="group"
              aria-label="Timer, ${lengthWords(step.timer)}"
            >
              <span class="step-timer-clock" data-timer-clock aria-hidden="true"
                >${clockText(step.timer * 1000)}</span
              >
              <div class="meter" aria-hidden="true"><span data-timer-fill style="width: 0%"></span></div>
              <p class="section-note">A chime plays and the next step comes up when the time is up.</p>
            </div>`
          : ''}

        ${step.helper
          ? html`<details class="disclosure">
              <summary>More about this step</summary>
              <div class="disclosure-body">${step.helper}</div>
            </details>`
          : ''}

        <div class="panic-slot">
          <button class="btn btn--caution panic" type="button" data-panic>
            ${getDog().name} is too excited
          </button>
        </div>
      </div>
    </div>
    ${/* Two buttons, always: back, and the way on. On a timed step the way on
          is the timer, and moving on without it is the quiet link beside it. */ ''}
    <div class="player-foot">
      ${step.timer
        ? html`<button class="btn btn--ghost btn--block step-timer-skip" type="button" data-next>
            Skip the timer
          </button>`
        : ''}
      <div class="btn-row btn-row--split">
        <button
          class="btn btn--quiet"
          type="button"
          data-prev
          ${session.stepIndex === 0 ? 'disabled' : ''}
        >
          Previous
        </button>
        ${step.timer
          ? html`<button class="btn" type="button" data-timer-toggle>Start timer</button>`
          : html`<button class="btn" type="button" data-next>${isLast ? 'Done' : 'Next'}</button>`}
      </div>
    </div>
  `;
}

function fallbackSheet(activity) {
  const img = IMAGES[activity.fallbackImage];
  return html`
    <div class="sheet-backdrop" data-sheet-backdrop>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        <h2 id="sheet-title">Take the pressure off</h2>
        <p>None of this is a failure. Make it easier and finish on a win.</p>
        <img src="${img.src}" alt="${img.alt}" />
        <ul class="notes-list notes-list--calm">
          ${join(activity.fallbackSteps.map((s) => html`<li>${s}</li>`))}
        </ul>
        <p class="sheet-trainer">
          Still stuck after making it easier? That is exactly what your trainer is
          for.${TRAINER.phone
            ? html` Bring it to your next lesson, or
                <a href="tel:${TRAINER.phone}">call ${TRAINER.name}</a>.`
            : html` Bring it to your next lesson with ${TRAINER.name}.`}
        </p>
        <div class="btn-row" style="margin-top: var(--s-5)">
          <button class="btn btn--quiet" type="button" data-sheet-close>Keep going</button>
          <button class="btn" type="button" data-sheet-end>Stop for now</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * The one question. Either answer saves the round.
 *
 * What "went well" means is printed above the two answers, because that is
 * the moment it is needed. The two buttons are the same size on purpose: the
 * honest answer must not be the harder one to give.
 */
function askScreen(activity, level) {
  const criteria = level.successCriteria || [];
  return html`
    ${topBar('Last thing', 1, 1)}
    <div class="player-scroll">
      <div class="player-inner">
        <p class="step-count">${activity.title} · Level ${level.number}</p>
        <h1 class="step-instruction" id="round-question">Did it go well?</h1>
        ${criteria.length
          ? html`<div class="result-group">
              <h2>Went well means</h2>
              <ul class="criteria">
                ${join(criteria.map((c) => html`<li>${c}</li>`))}
              </ul>
            </div>`
          : ''}
        <button class="btn btn--ghost btn--block" type="button" data-back-steps
          style="margin-top: var(--s-5)">
          Back to the steps
        </button>
      </div>
    </div>
    <div class="player-foot">
      <div class="tally-answers" role="group" aria-labelledby="round-question">
        <button class="btn btn--quiet tally-miss" type="button" data-answer="0">Not yet</button>
        <button class="btn btn--lg tally-good" type="button" data-answer="1">Went well</button>
      </div>
    </div>
  `;
}

function doneScreen(activity) {
  const result = session.result;
  const gain = session.gain;
  // The verdict is a picture of Lucy, keyed by the result. The explicit width
  // and height are the 1448×482 the file is, so the box exists before the
  // JPEG does and the title beneath does not jump when it arrives.
  const art = VERDICT_ART[result.key];
  const wentWell = session.saved.successfulRepetitions > 0;
  // A finished activity points at the one the program wants next.
  const upNext = gain && gain.completedActivity && gain.upNext ? gain.upNext.activity : null;

  return html`
    ${topBar('Done', 1, 1)}
    <div class="player-scroll">
      <div class="player-inner">
        <div class="recommend">
          <img class="verdict-art" src="${art.src}" alt="${art.alt}" width="1448" height="482" />
          <h1>${result.title}</h1>
          <p>${result.body}</p>
          ${gain ? html`<p class="done-pips">${levelPips(gain.stage)}</p>` : ''}
        </div>
        ${upNext
          ? html`<a class="btn btn--quiet btn--block" href="#/activity/${upNext.slug}">
              Next in the program: ${upNext.title}
            </a>`
          : ''}
      </div>
    </div>
    <div class="player-foot">
      ${result.nextLevel
        ? html`<div class="btn-row">
            <button class="btn btn--quiet" type="button" data-finish>Finish</button>
            <button class="btn" type="button" data-next-level>
              Start level ${result.nextLevel}
            </button>
          </div>`
        : wentWell || session.endedEarly
          ? html`<button class="btn btn--lg btn--block" type="button" data-finish>Finish</button>`
          : html`<div class="btn-row">
              <button class="btn btn--quiet" type="button" data-finish>Finish</button>
              <button class="btn" type="button" data-again>Try again</button>
            </div>`}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Render + behavior
// ---------------------------------------------------------------------------

function render({ slug }) {
  const activity = activityBySlug(slug);
  if (!activity) return html`<div class="screen"><p>Activity not found.</p></div>`;
  // A parked activity resolves by slug perfectly well, so /play has to check
  // availability itself rather than trusting that no screen links here.
  if (!isAvailable(activity)) {
    return html`<div class="screen">
      <div class="screen-head">
        <p class="eyebrow">Coming soon</p>
        <h1>${activity.title}</h1>
        <p>This one is not in the app yet. It arrives with the next handout.</p>
      </div>
      <a class="btn btn--quiet" href="#/activities">Back to activities</a>
    </div>`;
  }

  if (!session || session.slug !== slug) {
    begin(activity, currentLevel(activity));
  }
  const level = levelOf(activity, session.levelNumber);

  let body;
  if (session.phase === 'ready') body = readyScreen(activity, level);
  else if (session.phase === 'step') body = stepScreen(activity, level);
  else if (session.phase === 'ask') body = askScreen(activity, level);
  else body = doneScreen(activity);

  return html`<div class="player">${body}</div>
    ${session.sheetOpen ? fallbackSheet(activity) : ''}`;
}

/**
 * Re-render the player in place. `direction` choreographs the change:
 * 'forward' and 'back' slide with the direction of travel; omitted means an
 * in-place update with no motion, which keeps its scroll position.
 */
function refresh(direction) {
  const update = () => {
    const root = document.getElementById('app');
    const scroller = direction ? null : root.querySelector('.player-scroll');
    const top = scroller ? scroller.scrollTop : 0;
    root.innerHTML = String(render({ slug: session.slug }));
    if (top) {
      const next = root.querySelector('.player-scroll');
      if (next) next.scrollTop = top;
    }
    wire(root);
  };
  if (direction) withTransition(update, direction);
  else update();
}

/** Fetch the next step's illustration while this one is being read. */
function preloadUpcoming(steps) {
  const next = steps[session.stepIndex + 1];
  if (next && next.image) new Image().src = IMAGES[next.image].src;
  if (next && next.avoid && IMAGES[next.avoid]) new Image().src = IMAGES[next.avoid].src;
}

function wire(root) {
  const activity = activityBySlug(session.slug);
  const level = levelOf(activity, session.levelNumber);
  const steps = stepsForLevel(activity, level, session.roundsBefore);

  const on = (selector, event, handler) =>
    root.querySelectorAll(selector).forEach((el) => el.addEventListener(event, handler));

  // The guard belongs to the round, not to a screen, so it is armed from
  // whichever render first has something to lose and stays armed across every
  // re-render until the round is saved or abandoned.
  if (isUnsaved()) armExitGuard();
  else disarmExitGuard(true);

  on('[data-exit]', 'click', () => {
    if (isUnsaved()) askToLeave();
    else leavePlayer();
  });

  on('[data-start]', 'click', () => {
    session.phase = 'step';
    session.stepIndex = 0;
    session.startedAt = Date.now();
    refresh('forward');
  });

  // Steps ---------------------------------------------------------------------
  on('[data-next]', 'click', advance);

  on('[data-prev]', 'click', () => {
    if (session.stepIndex > 0) {
      session.stepIndex -= 1;
      refresh('back');
    }
  });

  on('[data-timer-toggle]', 'click', () => {
    // Inside the tap, which is the only moment a phone grants sound.
    primeChime();
    if (timerRunning()) pauseTimer();
    else startTimer();
  });

  on('[data-back-steps]', 'click', () => {
    session.phase = 'step';
    session.stepIndex = steps.length - 1;
    refresh('back');
  });

  // Too excited ---------------------------------------------------------------
  on('[data-panic]', 'click', () => {
    pauseTimer();
    session.sheetOpen = true;
    refresh();
  });

  on('[data-sheet-close]', 'click', closeSheet);

  on('[data-sheet-backdrop]', 'click', (e) => {
    if (e.target === e.currentTarget) closeSheet();
  });

  on('[data-sheet-end]', 'click', () => {
    session.sheetOpen = false;
    session.endedEarly = true;
    saveRound(false);
  });

  // The answer ----------------------------------------------------------------
  on('[data-answer]', 'click', (e) => saveRound(e.currentTarget.dataset.answer === '1'));

  function saveRound(good) {
    // Snapshot the program first, so the done screen can show the level
    // filling in.
    const programBefore = programProgress(activity.programId);
    session.saved = addSession({
      activityId: activity.id,
      levelNumber: level.number,
      durationSeconds: Math.round((Date.now() - session.startedAt) / 1000),
      // One round is one repetition, so every screen that reads a count or a
      // rate from the log keeps working.
      repetitions: 1,
      successfulRepetitions: good ? 1 : 0,
      // Recorded only when the round was stopped for it. A round that ran to
      // its question makes no claim about how excited the dog was.
      arousalLevel: session.endedEarly ? 4 : null,
      recoverySeconds: null,
      behaviorsObserved: [],
      assistanceUsed: session.endedEarly ? ['session_ended'] : ['none'],
      context: { location: 'home', distractionLevel: Math.min(level.number, 5) },
      note: '',
    });
    session.result = roundResult(activity, level, session.saved);
    // The rule, acted on rather than described: went well, next level.
    if (session.result.nextLevel) setLevel(activity.id, session.result.nextLevel);
    session.gain = programGain(activity, level.number, programBefore);

    session.phase = 'done';
    resetTimer();
    releaseAwake();
    if (!isStorageOk()) toast('Not saved. Storage is unavailable on this device.');
    refresh('forward');
  }

  // Done ----------------------------------------------------------------------
  on('[data-next-level]', 'click', () => {
    // The get-ready screen again, because the next level's setup is new.
    begin(activity, levelOf(activity, session.result.nextLevel), 'ready');
    refresh('forward');
  });

  on('[data-again]', 'click', () => {
    begin(activity, level);
    refresh('forward');
  });

  on('[data-finish]', 'click', () => {
    session = null;
    location.hash = '#/activities';
  });

  // The screen stays on for as long as there are steps to read.
  if (session.phase === 'step') keepAwake();

  syncTimer(steps);

  if (session.phase === 'step') preloadUpcoming(steps);
  if (session.phase === 'ready' && steps[0] && steps[0].image) {
    new Image().src = IMAGES[steps[0].image].src;
  }

  // A sheet is modal: trap it, and never let focus land on the screen behind.
  if (session.releaseTrap) {
    session.releaseTrap({ restoreFocus: false });
    session.releaseTrap = null;
  }

  if (session.sheetOpen) {
    const backdrop = root.querySelector('.sheet-backdrop');
    if (backdrop) {
      session.releaseTrap = trapModal(backdrop, {
        onEscape: closeSheet,
        initialFocus: backdrop.querySelector('.sheet h2'),
      });
    }
  } else {
    focusOnNavigate(root.querySelector('.step-instruction, .recommend h1'));
  }
}

function mount(root) {
  // render() bails before begin() for a missing or parked activity, so there is
  // no session to wire up. wire() dereferences session immediately and would
  // throw straight into the error boundary.
  if (!session) return;
  wire(root);
}

export function cancelSession() {
  // The router calls this on any navigation away from the player, including
  // the ones that never touched the guard. Left armed, its popstate listener
  // would outlive the round and answer for a screen that is no longer here.
  disarmExitGuard();
  // A clock that outlives the screen that started it would turn over
  // whatever screen came next.
  resetTimer();
  releaseAwake();
  if (session && session.releaseTrap) session.releaseTrap({ restoreFocus: false });
  session = null;
}

export default { render, mount, tab: null, fullscreen: true };

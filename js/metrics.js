// Mastery, progression, and weekly summary calculations.

import { LIVE_ACTIVITIES, activityById, levelOf } from './content.js';
import { getState, chosenLevel, getDog } from './store.js';

export const MASTERY = {
  learning: { id: 'learning', label: 'Learning', rank: 0, short: 'Learning' },
  improving: { id: 'improving', label: 'Improving', rank: 1, short: 'Improving' },
  almost: { id: 'almost', label: 'Almost there', rank: 2, short: 'Almost' },
  reliable: { id: 'reliable', label: 'Reliable', rank: 3, short: 'Reliable' },
  untouched: { id: 'untouched', label: 'Not started', rank: -1, short: 'Not started' },
};

/**
 * The four earnable rungs in order. "Not started" is deliberately absent: it
 * is the absence of a rung, not the bottom one, and putting it on the ladder
 * would make standing at the bottom look like an achievement.
 */
export const MASTERY_LADDER = [
  MASTERY.learning,
  MASTERY.improving,
  MASTERY.almost,
  MASTERY.reliable,
];

const WATCH = ['barked', 'jumped', 'nipped', 'pulled', 'broke_position'];

/**
 * The one rule a level moves on.
 *
 * A round is one walk through the steps, and it ends on one question: did it
 * go well? Yes clears the level and opens the next one. Not yet keeps the
 * level for next time. Nothing else decides a level.
 *
 * The app used to weigh a rep floor, an 80% rate, an arousal ceiling and a
 * nipping tag, with a softer bar for level one, and the household could not
 * tell from the screen why a good session had left the level where it was.
 *
 * The three quarters is for sessions logged before this rule, which counted
 * several reps each. A round logged now is one rep, so it is 1 of 1 or 0 of 1.
 */
export const wentWell = (session) => {
  const reps = session.repetitions || 0;
  return reps > 0 && (session.successfulRepetitions || 0) / reps >= 0.75;
};

/**
 * Total repetitions behind a set of sessions — the denominator under every
 * percentage this app prints.
 *
 * Exported because a rate without its count is a claim without its weight:
 * 77% of thirteen reps and 77% of two hundred are the same number and
 * different evidence, and the screens that hand a percentage to a trainer
 * should be able to say which one they mean.
 */
export const repCount = (sessions) =>
  sessions.reduce((n, s) => n + (s.repetitions || 0), 0);

export const successRate = (sessions) => {
  const reps = repCount(sessions);
  if (!reps) return null;
  const ok = sessions.reduce((n, s) => n + (s.successfulRepetitions || 0), 0);
  return ok / reps;
};

const countTag = (sessions, tag) =>
  sessions.filter((s) => (s.behaviorsObserved || []).includes(tag)).length;

const heavyAssist = (s) =>
  (s.assistanceUsed || []).some((a) => ['treat_lure', 'leash_guidance', 'reduced_distance'].includes(a));

/** Sessions for one activity at one level, newest first. */
export function sessionsAt(activityId, levelNumber) {
  return getState()
    .sessions.filter((s) => s.activityId === activityId && s.levelNumber === levelNumber)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The level the household is currently working, defaulting to the highest practiced. */
export function currentLevel(activity) {
  const override = chosenLevel(activity.id);
  if (override) return levelOf(activity, override);
  const practiced = getState()
    .sessions.filter((s) => s.activityId === activity.id)
    .map((s) => s.levelNumber);
  if (!practiced.length) return activity.levels[0];
  return levelOf(activity, Math.max(...practiced));
}

/** Mastery for a specific level of an activity. */
export function masteryFor(activityId, levelNumber) {
  const sessions = sessionsAt(activityId, levelNumber);
  if (!sessions.length) return MASTERY.untouched;

  const rate = successRate(sessions) ?? 0;
  const nipped = countTag(sessions, 'nipped');
  const jumped = countTag(sessions, 'jumped');

  if (rate < 0.5) return MASTERY.learning;
  if (rate < 0.75) return MASTERY.improving;
  if (rate < 0.9 || nipped > 0) return MASTERY.almost;

  // Reliable is deliberately hard: it needs repetition across days and contexts.
  //
  // This used to also require two different handlers, because a behavior that
  // only holds for one person has not generalised. With a single handler that
  // clause could never be satisfied and Reliable would be unreachable, so the
  // spread moved onto the axis that is still available: three separate days
  // rather than two. The bar stays high, and it stays earnable.
  const recent = sessions.slice(0, 3);
  const days = new Set(recent.map((s) => s.startedAt.slice(0, 10))).size;
  const light = recent.every((s) => !heavyAssist(s));
  if (recent.length >= 3 && days >= 3 && light && !nipped && !jumped) {
    return MASTERY.reliable;
  }
  return MASTERY.almost;
}

/** Best mastery reached anywhere in the activity, for library cards. */
export function activityMastery(activityId) {
  const activity = activityById(activityId);
  if (!activity) return MASTERY.untouched;
  let best = MASTERY.untouched;
  activity.levels.forEach((level) => {
    const m = masteryFor(activityId, level.number);
    if (m.rank > best.rank) best = m;
  });
  return best;
}

/**
 * What the done screen says after a round. Three outcomes, and the round's own
 * answer picks between them.
 *
 * `key` names the picture the done screen draws above the title, in
 * VERDICT_ART in content.js. `pilot.mjs verify` checks every key written here
 * has a picture.
 *
 * `nextLevel` is set when there is a level above this one to open.
 */
export function roundResult(activity, level, session) {
  if (session.arousalLevel >= 4) {
    return {
      key: 'good-call-stopping',
      title: 'Good call stopping',
      body: 'Stopping early is a training decision, not a failure. Try this level again when {dog} is calm.',
    };
  }
  if (!wentWell(session)) {
    return {
      key: 'coming-along',
      title: 'Not yet',
      body: `Level ${level.number} again next time. Make it shorter or calmer, and stop on a win.`,
    };
  }
  if (level.number < activity.levels.length) {
    const next = levelOf(activity, level.number + 1);
    return {
      key: 'ready-for-next-step',
      title: `Level ${level.number} done`,
      body: `Level ${next.number} is next: ${next.title}.`,
      nextLevel: next.number,
    };
  }
  return {
    key: 'nice-progress',
    title: `${activity.title} is finished`,
    body: 'Every level done.',
  };
}

// ---------------------------------------------------------------------------
// Weekly summary
// ---------------------------------------------------------------------------

const startOfDay = (d) => {
  const c = new Date(d);
  c.setHours(0, 0, 0, 0);
  return c;
};

export function daysAgo(n) {
  const d = startOfDay(new Date());
  d.setDate(d.getDate() - n);
  return d;
}

export function sessionsBetween(from, to) {
  return getState().sessions.filter((s) => {
    const t = new Date(s.startedAt);
    return t >= from && t < to;
  });
}

export function weekSummary(offset = 0) {
  const from = daysAgo(7 * (offset + 1) - 1);
  const to = new Date(daysAgo(7 * offset - 1).getTime() + 24 * 60 * 60 * 1000);
  const sessions = sessionsBetween(from, to);
  const incidents = getState().incidents.filter((i) => {
    const t = new Date(i.occurredAt);
    return t >= from && t < to;
  });

  // A round no longer asks how excited the dog was; only stopping early
  // records it. The calm rate is over the sessions that said, so a week of
  // rounds with no reading is no rate rather than 0%.
  const rated = sessions.filter((s) => s.arousalLevel);
  const calm = rated.filter((s) => s.arousalLevel <= 2).length;
  const recoveries = sessions
    .map((s) => s.recoverySeconds)
    .filter((n) => typeof n === 'number');

  // The average level practiced, so the calm rate can say whether two weeks are
  // comparable. `calmRate` is a flat count of calm sessions over all sessions,
  // and nothing in it knows that level 1 is easier than level 5 — so a week
  // spent on early rungs scores higher than a week spent on late ones for the
  // same dog, and the screen was presenting that as improvement.
  //
  // Found by asking three people to read the Progress screen cold. All three
  // answered "yes, she is getting calmer" off the headline and then, unprompted,
  // pointed out that the two weeks were not the same work.
  const levels = sessions.map((s) => s.levelNumber).filter((n) => typeof n === 'number');

  return {
    from,
    to,
    sessions,
    incidents,
    count: sessions.length,
    calmRate: rated.length ? calm / rated.length : null,
    avgLevel: levels.length ? levels.reduce((a, b) => a + b, 0) / levels.length : null,
    successRate: successRate(sessions),
    jumps: sessions.filter((s) => (s.behaviorsObserved || []).includes('jumped')).length,
    nips: sessions.filter((s) => (s.behaviorsObserved || []).includes('nipped')).length,
    avgRecovery: recoveries.length
      ? Math.round(recoveries.reduce((a, b) => a + b, 0) / recoveries.length)
      : null,
  };
}

/** Seven bars: how many sessions happened on each of the last seven days. */
export function practiceByDay() {
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const day = daysAgo(i);
    const next = new Date(day.getTime() + 24 * 60 * 60 * 1000);
    out.push({
      date: day,
      label: day.toLocaleDateString(undefined, { weekday: 'narrow' }),
      count: sessionsBetween(day, next).length,
    });
  }
  return out;
}

export function currentStreak() {
  let streak = 0;
  for (let i = 0; i < 60; i++) {
    const day = daysAgo(i);
    const next = new Date(day.getTime() + 24 * 60 * 60 * 1000);
    const count = sessionsBetween(day, next).length;
    if (count) streak++;
    else if (i > 0) break; // today not practiced yet is fine
  }
  return streak;
}

/**
 * One sentence worth reading, chosen over decorative charts.
 *
 * Returns `{ text, tone }`. The tone exists because this line sits next to a
 * sunburst: "Jumping showed up in 2 sessions" under a cheerful icon is the same
 * flattery the branch order was just fixed to stop, done with a graphic instead
 * of a sentence.
 */
export function headlineInsight() {
  const say = (text, tone = 'good') => ({ text, tone });
  const week = weekSummary(0);
  const prior = weekSummary(1);

  if (!week.count && !prior.count) {
    return say(`Log a few sessions and ${getDog().name}’s trends will show up here.`);
  }
  // A watch behavior getting worse outranks everything, including good news.
  //
  // Every branch in this function used to be a positive framing — jumping
  // *down*, no nipping, goal met, calm rate — with one exception for a success
  // rate that dipped. There was a "jumping is down" branch and no "jumping is
  // up" branch, so a week where she practiced plenty and nipped for the first
  // time in a month opened with "Goal met." A household reading that gets told
  // the thing that flatters them, on a screen they hand to their trainer.
  //
  // Nipping is checked before the success rate, not after. This app already
  // treats nipping as the marker of a dog over threshold — `roundResult()`
  // drops everything else and says take the pressure off — so a week that
  // opened "success rate is up 10 points" while she nipped for the first time
  // would be cheerier than the app's own advice about the same sessions.
  const worse = (now, before, word, advice = '') => {
    if (now <= before) return null;
    const s = now === 1 ? 'session' : 'sessions';
    return before === 0
      ? `${word} showed up in ${now} ${s} this week, after none last week.${advice}`
      : `${word} is up from ${before} to ${now} sessions this week.${advice}`;
  };

  const nipping = worse(week.nips, prior.nips, 'Nipping', ' Drop back a level and add distance.');
  if (nipping) return say(nipping, 'watch');

  if (week.successRate !== null && prior.successRate !== null) {
    const delta = Math.round((week.successRate - prior.successRate) * 100);
    if (delta >= 5) return say(`${getDog().name}’s success rate is up ${delta} points on last week.`);
    if (delta <= -5) return say(`Success dipped ${Math.abs(delta)} points this week. Try dropping back a level.`, 'watch');
  }

  const jumping = worse(week.jumps, prior.jumps, 'Jumping');
  if (jumping) return say(jumping, 'watch');

  if (prior.jumps > 0 && week.jumps < prior.jumps) {
    return say(`Jumping is down from ${prior.jumps} sessions to ${week.jumps} this week.`);
  }
  if (week.nips === 0 && prior.nips > 0) return say('No nipping at all this week.');
  if (week.count >= getState().weeklyGoal) return say(`${week.count} sessions this week. Goal met.`);
  if (week.calmRate !== null) {
    return say(`${Math.round(week.calmRate * 100)}% of this week’s sessions stayed calm.`);
  }
  return say('Keep going. Short sessions beat long ones.');
}

/** What Today suggests practicing next. */
export function suggestedActivity() {
  const state = getState();
  // Only what can be opened: suggesting a parked activity would send the
  // household to a screen with no way to start.
  const scored = LIVE_ACTIVITIES.map((activity) => {
    const level = currentLevel(activity);
    const sessions = state.sessions.filter((s) => s.activityId === activity.id);
    const last = sessions.length
      ? Math.max(...sessions.map((s) => new Date(s.startedAt).getTime()))
      : 0;
    const mastery = masteryFor(activity.id, level.number);
    return { activity, level, last, mastery, sessions, cadence: cadenceFor(activity, level) };
  });

  // What the handout asks for today outranks everything below.
  //
  // A curriculum written as frequencies has an answer to "what now" that
  // mastery cannot see: an exercise due daily and not done today is wanted
  // more than one due weekly that was practiced this morning, however much
  // less far along it is. Ordered by how overdue rather than by how new —
  // a daily one missed is more pressing than a weekly one missed, because
  // the window closes sooner.
  //
  // Only packs that declare a cadence reach this. Every level in the door
  // pack returns null from cadenceFor, `dueNow` is empty, and the two rules
  // below decide exactly as they always have.
  const dueNow = scored
    .filter((s) => s.cadence && s.cadence.due)
    .sort((a, b) => {
      const window = (c) => (c.per === 'day' ? 0 : 1);
      return window(a.cadence) - window(b.cadence) || a.last - b.last;
    });
  if (dueNow.length) return dueNow[0];

  // Anything untouched at the earliest point in the program comes first.
  const untouched = scored.find((s) => s.mastery === MASTERY.untouched);
  const inProgress = scored
    .filter((s) => s.mastery !== MASTERY.untouched && s.mastery !== MASTERY.reliable)
    .sort((a, b) => a.last - b.last)[0];

  if (inProgress && untouched && inProgress.last < Date.now() - 36 * 60 * 60 * 1000) {
    return inProgress;
  }
  return inProgress || untouched || scored[0];
}

// ---------------------------------------------------------------------------
// Cadence
// ---------------------------------------------------------------------------

/**
 * How often a level asks to be practiced, and whether it has been.
 *
 * The handout this pack came from is written as frequencies rather than as
 * repetitions -- "DO THIS daily", "once or twice a week" -- and that is the
 * spine of it: the same Stay exercise is weekly at step one and daily at step
 * two, and a household that runs everything once a week is not doing the
 * program. Those sentences used to live in prose inside each level's `setup`,
 * where they could be read and nothing could act on them.
 *
 * Absent means no opinion, which is what every level in the door pack has. A
 * level with no `cadence` returns null and every caller falls back to what it
 * did before, so nothing about that app changes.
 *
 * Counted per activity rather than per level. The frequency belongs to the
 * exercise -- the handout says how often to practice Stay, not how often to
 * practice Stay at step three -- and a level change mid-week would otherwise
 * reset the count and mark a household late for work they had just done.
 *
 * The week is the rolling seven days ending today, which is what weekSummary
 * and the streak already mean by a week. A second definition of "this week"
 * living in this file would be a second answer to "did we do it".
 *
 * `sessions` is a test seam, the same shape approve.mjs uses for its
 * filesystem. What is being computed here is date arithmetic against a rolling
 * window, which is the kind that is wrong by one day for a week before anybody
 * notices, and it cannot be pinned by a test that has to stand up a whole
 * store first. Nothing in the app passes it.
 */
export function cadenceFor(activity, level, sessions = null) {
  const cadence = level && level.cadence;
  if (!cadence) return null;
  const { min, max, per } = cadence;
  const from = per === 'day' ? daysAgo(0) : daysAgo(6);
  const log = sessions || getState().sessions;
  const done = log.filter(
    (s) => s.activityId === activity.id && new Date(s.startedAt) >= from
  ).length;
  return { min, max, per, done, due: done < min, met: done >= min, ahead: done >= max };
}

export function lastPracticed(activityId) {
  const sessions = getState().sessions.filter((s) => s.activityId === activityId);
  if (!sessions.length) return null;
  return new Date(Math.max(...sessions.map((s) => new Date(s.startedAt).getTime())));
}

export function relativeDay(date) {
  if (!date) return 'Not yet practiced';
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'Last week';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

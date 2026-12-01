// The one sound the app makes: two soft rising notes when a step's timer ends.
//
// The timer is the one thing here that happens by itself, on a screen nobody
// is looking at, because the handler is watching the dog. On an iPhone there
// is no vibration to fall back on, so sound is the only way to say "time".
//
// What it may sound like is narrow, and docs/sound-design.md is why. The
// training content is sounds — a bell, a knock, a name, a release word — and
// a dog hears a sharp edge better than anything. So: nothing bell-like, no
// click, a slow attack, and all of its energy under 2 kHz.
//
// Made here rather than shipped as a file. A sound that is missing in a
// hallway with no signal is worse than none, and thirty lines of arithmetic
// cannot fail to download.
//
// An <audio> element rather than Web Audio, on purpose: iOS silences Web
// Audio with the ringer switch and plays a media element regardless, and a
// phone in a training session is usually on silent.

const RATE = 22050;
// Silence before the first note. Priming plays the element for an instant
// inside the tap and stops it; this is what that instant lands on.
const LEAD = 0.15;
// C5 then E5. High enough for a phone speaker, which gives up below about
// 400 Hz, and low enough to stay soft. Each note carries a quiet octave above
// it, which is what makes it warm rather than a test tone.
const NOTES = [
  { at: 0, hz: 523.25 },
  { at: 0.3, hz: 659.25 },
];
const NOTE_LENGTH = 0.55;
const ATTACK = 0.03;

function wavUrl() {
  const seconds = LEAD + NOTES[NOTES.length - 1].at + NOTE_LENGTH;
  const count = Math.ceil(seconds * RATE);
  const view = new DataView(new ArrayBuffer(44 + count * 2));
  const text = (offset, s) => [...s].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));

  text(0, 'RIFF');
  view.setUint32(4, 36 + count * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, count * 2, true);

  for (let i = 0; i < count; i++) {
    const t = i / RATE - LEAD;
    let sample = 0;
    for (const note of NOTES) {
      const local = t - note.at;
      if (local < 0 || local > NOTE_LENGTH) continue;
      // Rises over the attack, then dies away, and is at nothing by the end
      // of the note so the file never stops on a step.
      const rise = Math.min(local / ATTACK, 1);
      const fall = Math.exp(-local * 6) * Math.min((NOTE_LENGTH - local) / 0.05, 1);
      const wave =
        Math.sin(2 * Math.PI * note.hz * local) + 0.2 * Math.sin(4 * Math.PI * note.hz * local);
      sample += 0.4 * rise * fall * wave;
    }
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }
  return URL.createObjectURL(new Blob([view], { type: 'audio/wav' }));
}

let player = null;
let primed = false;

/**
 * Get permission to make the sound later. Call it from the tap that starts
 * the timer.
 *
 * A phone browser plays sound only from a gesture, and the timer ends long
 * after the tap that started it. Playing the element for an instant inside
 * the tap, on its silent lead-in, is what lets it play by itself afterwards.
 */
export function primeChime() {
  if (primed) return;
  try {
    if (!player) {
      player = new Audio(wavUrl());
      player.preload = 'auto';
    }
    const started = player.play();
    if (!started) return;
    started
      .then(() => {
        player.pause();
        player.currentTime = 0;
        primed = true;
      })
      .catch(() => {});
  } catch {
    /* No sound on this device. The screen still turns over. */
  }
}

/** Play it. Silent, never an error, where the browser will not allow it. */
export function playChime() {
  if (!player) return;
  try {
    player.currentTime = 0;
    const started = player.play();
    if (started) started.catch(() => {});
  } catch {
    /* as above */
  }
}

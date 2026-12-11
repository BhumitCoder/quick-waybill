import { readSound, type SoundChoice, type SoundKind } from "./scanSounds";

let audioCtx: AudioContext | null = null;
let unlocked = false;

function getCtx(): AudioContext {
  if (!audioCtx) {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    audioCtx = new Ctx();
  }
  return audioCtx;
}

export function unlockAudio() {
  if (unlocked) return;
  try {
    const ctx = getCtx();
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    unlocked = true;
  } catch {
    /* ignore */
  }
}

/** Play one of the scan sounds (also used to try a sound on the setup screen). */
export function playSound(sound: SoundChoice) {
  try {
    const ctx = getCtx();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const t0 = ctx.currentTime + 0.01;
    for (const tone of sound.tones) {
      const start = t0 + tone.at / 1000;
      const end = start + tone.ms / 1000;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = tone.wave;
      osc.frequency.setValueAtTime(tone.freq, start);
      if (tone.to) osc.frequency.exponentialRampToValueAtTime(tone.to, end);
      // Sine tones sound quieter than square/sawtooth at the same level
      const level = tone.wave === "sine" || tone.wave === "triangle" ? 0.4 : 0.25;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(level, start + 0.005);
      if (tone.ring) {
        gain.gain.exponentialRampToValueAtTime(0.001, end);
      } else {
        gain.gain.setValueAtTime(level, Math.max(start + 0.005, end - 0.01));
        gain.gain.linearRampToValueAtTime(0, end);
      }
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.01);
    }
  } catch {
    /* ignore */
  }
}

const play = (kind: SoundKind) => playSound(readSound(kind));

/** A good scan: the phone's chosen success sound. */
export function beep() {
  play("success");
}

/** A problem (not found, locked, server error…): the phone's chosen failure sound. */
export function errorBeep() {
  play("failure");
}

export function vibrate(ms = 50) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* ignore */
  }
}

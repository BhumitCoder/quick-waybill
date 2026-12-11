/**
 * The scan sounds a phone can choose (client, 2026-12-11: 4 for a good scan,
 * 4 for a problem). Made with Web Audio, no sound files. The choice is saved
 * on the phone (localStorage), like "Scan With".
 */
export type SoundKind = "success" | "failure";

/** One tone: starts `at` ms into the sound, lasts `ms`; `to` slides the pitch; `ring` fades out like a bell. */
export type Tone = {
  at: number;
  ms: number;
  freq: number;
  to?: number;
  wave: OscillatorType;
  ring?: boolean;
};
export type SoundChoice = { id: string; label: string; tones: Tone[] };

export const SUCCESS_SOUNDS: SoundChoice[] = [
  { id: "beep", label: "Beep", tones: [{ at: 0, ms: 100, freq: 1046, wave: "square" }] },
  {
    id: "double",
    label: "Double chirp",
    tones: [
      { at: 0, ms: 70, freq: 1318, wave: "square" },
      { at: 95, ms: 90, freq: 1760, wave: "square" },
    ],
  },
  {
    id: "ding",
    label: "Ding",
    tones: [
      { at: 0, ms: 450, freq: 1568, wave: "sine", ring: true },
      { at: 0, ms: 450, freq: 3136, wave: "sine", ring: true },
    ],
  },
  {
    id: "rise",
    label: "Rising",
    tones: [{ at: 0, ms: 160, freq: 700, to: 1800, wave: "triangle" }],
  },
];

export const FAILURE_SOUNDS: SoundChoice[] = [
  {
    id: "buzz",
    label: "Double buzz",
    tones: [
      { at: 0, ms: 180, freq: 280, wave: "square" },
      { at: 210, ms: 180, freq: 220, wave: "square" },
    ],
  },
  { id: "long", label: "Long buzz", tones: [{ at: 0, ms: 550, freq: 150, wave: "sawtooth" }] },
  {
    id: "triple",
    label: "Triple beep",
    tones: [0, 150, 300].map((at) => ({ at, ms: 100, freq: 440, wave: "square" as const })),
  },
  {
    id: "fall",
    label: "Falling",
    tones: [{ at: 0, ms: 450, freq: 620, to: 140, wave: "sawtooth" }],
  },
];

const LIST: Record<SoundKind, SoundChoice[]> = { success: SUCCESS_SOUNDS, failure: FAILURE_SOUNDS };
const KEY: Record<SoundKind, string> = {
  success: "awb_sound_success",
  failure: "awb_sound_failure",
};

/** The chosen sound (the first one, today's sound, if nothing or something unknown is saved). */
export function readSound(kind: SoundKind): SoundChoice {
  let id: string | null = null;
  try {
    id = localStorage.getItem(KEY[kind]);
  } catch {
    /* no storage */
  }
  return LIST[kind].find((s) => s.id === id) ?? LIST[kind][0];
}

export function writeSound(kind: SoundKind, id: string): void {
  if (!LIST[kind].some((s) => s.id === id)) return;
  try {
    localStorage.setItem(KEY[kind], id);
  } catch {
    /* lasts this session only */
  }
}

/** How long a sound lasts (ms). */
export const soundLength = (s: SoundChoice) => Math.max(...s.tones.map((t) => t.at + t.ms));

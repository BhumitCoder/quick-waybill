import { describe, it, expect, beforeEach } from "vitest";
import { readSound, writeSound, SUCCESS_SOUNDS, FAILURE_SOUNDS, soundLength } from "./scanSounds";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  } as Storage;
});

describe("scan sounds", () => {
  it("offers four of each, with unique ids", () => {
    expect(SUCCESS_SOUNDS).toHaveLength(4);
    expect(FAILURE_SOUNDS).toHaveLength(4);
    for (const list of [SUCCESS_SOUNDS, FAILURE_SOUNDS])
      expect(new Set(list.map((s) => s.id)).size).toBe(4);
  });
  it("starts on today's sounds and keeps each phone's choice", () => {
    expect(readSound("success").id).toBe("beep");
    expect(readSound("failure").id).toBe("buzz");
    writeSound("success", "ding");
    writeSound("failure", "fall");
    expect(readSound("success").id).toBe("ding");
    expect(readSound("failure").id).toBe("fall");
  });
  it("ignores an unknown sound", () => {
    writeSound("success", "nope");
    expect(readSound("success").id).toBe("beep");
    store.set("awb_sound_failure", "gone");
    expect(readSound("failure").id).toBe("buzz");
  });
  it("every sound is short enough not to overlap the next scan", () => {
    for (const s of [...SUCCESS_SOUNDS, ...FAILURE_SOUNDS])
      expect(soundLength(s)).toBeLessThanOrEqual(600);
  });
});

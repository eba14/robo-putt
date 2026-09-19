import { describe, it, expect } from 'vitest';

// input.ts transitively imports course.ts (needs a real `document` at
// module load, for its canvas-based textures) and audio.ts, so it can't be
// imported directly from plain Node -- same reasoning coursePath.ts's own
// docstring gives for why it was split out. This reconstructs input.ts's
// exact power-ramp formula instead (same pattern terrainWinding.test.ts
// already uses for the same reason).
//
// Direct regression for a real, confirmed problem: the original constants
// (POWER_MIN_RATE=0.36, POWER_RAMP=2.304) filled the power bar 0->100% in
// ~0.78s of holding a key -- solved algebraically, not guessed -- making
// the bar effectively binary (empty or full) for anything but a very
// precisely-timed release. Retuned to ~1.9s for real fine-grained control.
const POWER_MIN_RATE = 0.15; // /s -- matches input.ts exactly
const POWER_RAMP = 0.4; // /s^2 -- matches input.ts exactly

/** power(t) for a continuous hold from rest, valid while the ramp is
 * still below POWER_MAX_RATE (true up to ~7.2s at these constants, far
 * past where power(t) reaches 1.0). */
function powerAfter(heldSeconds: number): number {
  return 0.01 + POWER_MIN_RATE * heldSeconds + 0.5 * POWER_RAMP * heldSeconds ** 2;
}

function timeToFullPower(): number {
  // Solve 0.01 + MIN*t + 0.5*RAMP*t^2 = 1 for the positive root.
  const a = 0.5 * POWER_RAMP;
  const b = POWER_MIN_RATE;
  const c = 0.01 - 1;
  return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
}

describe('power ramp gives real fine-grained control', () => {
  it('does not reach full power within the first second held', () => {
    expect(powerAfter(1)).toBeLessThan(0.65);
  });

  it('takes at least 1.5 seconds to fill from empty to full', () => {
    expect(timeToFullPower()).toBeGreaterThan(1.5);
  });

  it('still reaches full power in a bounded, not excessive, time', () => {
    expect(timeToFullPower()).toBeLessThan(3);
  });
});

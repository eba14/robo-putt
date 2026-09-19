import { describe, it, expect } from 'vitest';
import {
  MIN_OBSTACLE_GAP,
  safeObstacleLength,
  safeIslandRadius,
  safeSandRadius,
  safeWindmillBladeHalfLength,
} from '../../src/hazards';

// Every clamp guarantees a passable gap of at least MIN_OBSTACLE_GAP on
// the open side of the obstacle, regardless of what's requested -- this
// is the actual gameplay-critical invariant (a hole must never be
// unwinnable because an obstacle can request itself into a full wall).

describe('safeObstacleLength', () => {
  it('never eats the guaranteed gap even for a huge requested length', () => {
    // The wall's body is centered at `lateralOffset` from the centerline
    // and extends +/-length around that center (see hazards.ts's
    // spawnObstacle default case) -- the open side's clear gap is
    // therefore `laneHalfWidth + lateralOffset - length`, not
    // `laneHalfWidth - (lateralOffset + length)`.
    const laneHalfWidth = 0.5;
    const lateralOffset = 0.2;
    const length = safeObstacleLength(lateralOffset, 100, laneHalfWidth);
    const gap = laneHalfWidth + lateralOffset - length;
    expect(gap).toBeGreaterThanOrEqual(MIN_OBSTACLE_GAP - 1e-9);
  });

  it('still returns a sane positive length for a reasonable request', () => {
    expect(safeObstacleLength(0.1, 0.15, 0.5)).toBeGreaterThan(0);
  });
});

// Direct regression for a real, confirmed bug (found via code review, not
// guessed): every safe* function used to compute
// `Math.max(floor, Math.min(requested, ceiling))` directly -- on a lane
// narrow enough that `ceiling < floor`, that composition let `floor`
// silently win, returning a size BIGGER than the lane could safely fit
// and defeating the entire point of the function. Dormant in the current
// 9-hole roster (the narrowest lane carrying an obstacle is hole 6's 0.4,
// nowhere near this), but nothing stopped a future hole from tripping it.
describe('safe* clamps respect a tight ceiling even when it undercuts the normal floor', () => {
  it('safeWindmillBladeHalfLength never exceeds a ceiling below its own 0.05 floor', () => {
    // laneHalfWidth=0.16, MIN_OBSTACLE_GAP=0.13 -> true ceiling = 0.03,
    // below the 0.05 floor. The old buggy code returned 0.05 here --
    // bigger than the lane's own safe ceiling.
    const result = safeWindmillBladeHalfLength(1, 0.16);
    expect(result).toBeLessThanOrEqual(0.03 + 1e-9);
  });

  it('safeObstacleLength never exceeds a ceiling below its own 0.03 floor', () => {
    // lateralOffset=0.02, laneHalfWidth=0.1, minGap=0.13 -> true ceiling
    // = 0.02+0.1-0.13 = -0.01 (negative -- no size can satisfy it at all).
    // Never returns a size above a tiny positive floor in that case, and
    // never negative/zero either.
    const result = safeObstacleLength(0.02, 1, 0.1);
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThanOrEqual(0.03 + 1e-9);
  });

  it('still behaves exactly as before whenever the ceiling comfortably exceeds the floor', () => {
    // Every obstacle actually shipped in HOLES lives here -- this locks in
    // no regression for the normal, non-degenerate case.
    expect(safeWindmillBladeHalfLength(0.22, 0.4)).toBeCloseTo(0.22, 9);
    expect(safeSandRadius(0.18, 0.5)).toBeCloseTo(0.18, 9);
  });
});

describe('safeIslandRadius / safeSandRadius / safeWindmillBladeHalfLength', () => {
  const laneHalfWidth = 0.4;
  for (const [name, fn] of [
    ['safeIslandRadius', safeIslandRadius],
    ['safeSandRadius', safeSandRadius],
    ['safeWindmillBladeHalfLength', safeWindmillBladeHalfLength],
  ] as const) {
    it(`${name} clamps a huge request to leave the guaranteed gap`, () => {
      const r = fn(100, laneHalfWidth);
      expect(r).toBeLessThanOrEqual(laneHalfWidth - MIN_OBSTACLE_GAP + 1e-9);
    });

    it(`${name} never returns zero/negative even on a tiny lane`, () => {
      const r = fn(100, 0.2);
      expect(r).toBeGreaterThan(0);
    });
  }
});

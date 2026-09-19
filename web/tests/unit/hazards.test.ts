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

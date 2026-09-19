import { describe, it, expect } from 'vitest';
import { powerToDistance, powerToSpeed, powerColor, isSunk, distanceXY } from '../../src/ball';

describe('distanceXY', () => {
  it('measures plain 2D distance', () => {
    expect(distanceXY(0, 0, 3, 4)).toBeCloseTo(5, 10);
    expect(distanceXY(1, 1, 1, 1)).toBe(0);
  });
});

describe('powerToDistance', () => {
  it('is monotonically non-decreasing across the whole 0..1 range', () => {
    let prev = powerToDistance(0);
    for (let p = 0.01; p <= 1; p += 0.01) {
      const d = powerToDistance(p);
      expect(d).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = d;
    }
  });

  it('clamps power outside [0, 1] instead of extrapolating', () => {
    expect(powerToDistance(-1)).toBe(powerToDistance(0));
    expect(powerToDistance(2)).toBe(powerToDistance(1));
  });

  it('max power reaches a real, generous distance (the whole point of the recalibration)', () => {
    // Confirmed via scripts/calibrate-ball.mjs's own extended sweep -- max
    // power must not regress back below the table's old, too-low
    // hardcoded ceiling (2.3592m) that prompted this fix in the first
    // place.
    expect(powerToDistance(1)).toBeGreaterThan(4.5);
  });
});

describe('powerToSpeed', () => {
  it('is monotonically non-decreasing across the whole 0..1 range', () => {
    let prev = powerToSpeed(0);
    for (let p = 0.01; p <= 1; p += 0.01) {
      const s = powerToSpeed(p);
      expect(s).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = s;
    }
  });

  it('never returns a negative or NaN speed', () => {
    for (let p = 0; p <= 1; p += 0.1) {
      const s = powerToSpeed(p);
      expect(Number.isFinite(s)).toBe(true);
      expect(s).toBeGreaterThan(0);
    }
  });
});

describe('powerColor', () => {
  it('returns valid 0..1 RGB channels across the whole power range', () => {
    for (let p = 0; p <= 1; p += 0.05) {
      const c = powerColor(p);
      for (const channel of [c.r, c.g, c.b]) {
        expect(channel).toBeGreaterThanOrEqual(0);
        expect(channel).toBeLessThanOrEqual(1);
      }
    }
  });

  it('is green-leaning at low power and red-leaning at max power', () => {
    const low = powerColor(0.1);
    const high = powerColor(1.0);
    expect(low.g).toBeGreaterThan(low.r);
    expect(high.r).toBeGreaterThan(high.g);
  });
});

describe('isSunk', () => {
  it('sinks a ball within radius at a reasonable speed', () => {
    expect(isSunk(1.0, 1.0, [1.0, 1.0], 0.06, 0.5)).toBe(true);
  });

  it('does not sink a ball outside the cup radius', () => {
    expect(isSunk(1.0, 1.0, [1.5, 1.0], 0.06, 0.5)).toBe(false);
  });

  it('does not sink a ball crossing too fast to drop in (skips over the cup)', () => {
    expect(isSunk(1.0, 1.0, [1.0, 1.0], 0.06, 3.0)).toBe(false);
  });
});

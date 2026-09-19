import { describe, it, expect } from 'vitest';
import { bumpHeight } from '../../src/terrain';

describe('bumpHeight', () => {
  it('is deterministic for the same (u, v)', () => {
    expect(bumpHeight(0.37, -0.21)).toBe(bumpHeight(0.37, -0.21));
  });

  it('stays within a sane bound across the whole u,v in [-1,1] domain', () => {
    // Amplitude is documented as 0.07m per term-max; three summed terms
    // (0.5+0.3+0.35 relative weights) can't exceed roughly that sum times
    // the base amplitude (max possible: 1.15*0.07=0.0805) -- a generous
    // bound, just guarding against a future tuning change accidentally
    // producing a cliff instead of a gentle roll (which would silently
    // break terrain.ts's own "well under the wall height" assumption).
    let maxAbs = 0;
    for (let u = -1; u <= 1; u += 0.05) {
      for (let v = -1; v <= 1; v += 0.05) {
        maxAbs = Math.max(maxAbs, Math.abs(bumpHeight(u, v)));
      }
    }
    expect(maxAbs).toBeLessThan(0.09); // well under WALL_HEIGHT (0.1)
  });

  it('is not perfectly flat (there is an actual hill to roll on)', () => {
    const samples = [bumpHeight(-1, -1), bumpHeight(0, 0), bumpHeight(1, 1), bumpHeight(0.5, -0.5)];
    const distinct = new Set(samples.map((v) => v.toFixed(6)));
    expect(distinct.size).toBeGreaterThan(1);
  });

  it('is exactly zero at u=-1 and u=+1 for every v (tapers flush with a flat neighbor segment)', () => {
    // Direct regression for a confirmed, real bug: the untapered version
    // was NOT zero at its own u=+/-1 edges, meaning a hilly segment's
    // height didn't actually match its flat neighbor's at the boundary
    // between them -- a genuine collider/mesh discontinuity, not just a
    // visual one. Confirmed from a user screenshot: a hard dark seam
    // exactly at that boundary, and a ball that vanished after crossing
    // it. This must hold for every v, not just v=0, since the whole
    // width of that boundary has to be flush, not just its centerline.
    for (let v = -1; v <= 1; v += 0.1) {
      expect(bumpHeight(-1, v)).toBeCloseTo(0, 10);
      expect(bumpHeight(1, v)).toBeCloseTo(0, 10);
    }
  });
});

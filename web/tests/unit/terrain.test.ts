import { describe, it, expect } from 'vitest';
import { bumpHeight, slopeHeight } from '../../src/terrain';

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

  // Direct regression for a real, confirmed bug (from a user screenshot):
  // the raw sine sum genuinely goes negative in places -- a real "rolling
  // hill" shape on paper, but with only a flat top-down camera and vertex-
  // color-only shading (no real per-facet lighting -- see
  // terrainFlatNormals.test.ts for why that's deliberate), a downward dip
  // reads as a dark crater/pit punched into the green, not a valley.
  // bumpHeight is now shifted to only ever bump upward from its own base,
  // never dip below it.
  it('never goes negative anywhere in the u,v domain -- bumps only, never dips', () => {
    for (let u = -1; u <= 1; u += 0.05) {
      for (let v = -1; v <= 1; v += 0.05) {
        expect(bumpHeight(u, v)).toBeGreaterThanOrEqual(-1e-12);
      }
    }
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

// A real uphill-then-downhill (see coursePath.ts's 'slope' terrain, added
// per direct user feedback wanting genuine uphills/downhills, not just
// bumpHeight's smaller oscillating bumps) -- same "reuse buildHillySegment's
// machinery, just a different height function" implementation, so it needs
// the same flush-taper/amplitude-bound guarantees bumpHeight already has.
describe('slopeHeight', () => {
  it('is deterministic for the same (u, v)', () => {
    expect(slopeHeight(0.3, 0.1)).toBe(slopeHeight(0.3, 0.1));
  });

  it('stays within bumpHeight\'s same amplitude bound (shares the vertex-color normalization)', () => {
    let maxAbs = 0;
    for (let u = -1; u <= 1; u += 0.05) {
      maxAbs = Math.max(maxAbs, Math.abs(slopeHeight(u, 0)));
    }
    expect(maxAbs).toBeLessThan(0.09); // well under WALL_HEIGHT (0.1), same bound as bumpHeight
  });

  it('never goes negative -- one clean rise and fall, not a dip below its own base', () => {
    for (let u = -1; u <= 1; u += 0.05) {
      expect(slopeHeight(u, 0)).toBeGreaterThanOrEqual(-1e-12);
    }
  });

  it('is exactly zero at u=-1 and u=+1 (tapers flush with a flat neighbor segment)', () => {
    expect(slopeHeight(-1, 0)).toBeCloseTo(0, 10);
    expect(slopeHeight(1, 0)).toBeCloseTo(0, 10);
  });

  it('is a genuine single uphill-then-downhill, not multiple bumps -- rises monotonically to one peak, then falls monotonically', () => {
    const samples: number[] = [];
    for (let u = -1; u <= 1; u += 0.02) samples.push(slopeHeight(u, 0));
    const peakIndex = samples.indexOf(Math.max(...samples));
    for (let i = 1; i <= peakIndex; i++) expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1] - 1e-9);
    for (let i = peakIndex + 1; i < samples.length; i++) expect(samples[i]).toBeLessThanOrEqual(samples[i - 1] + 1e-9);
  });

  it('is independent of v -- an uphill/downhill feels the same across the whole lane width', () => {
    for (let u = -1; u <= 1; u += 0.2) {
      expect(slopeHeight(u, -0.9)).toBeCloseTo(slopeHeight(u, 0.9), 10);
    }
  });
});

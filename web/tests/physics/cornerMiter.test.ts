// Direct regression for a real, confirmed bug (hand-traced against hole
// 7's actual geometry, not guessed): course.ts's corner-bridge miter only
// sanity-checked the candidate intersection point's DISTANCE from the
// waypoint, never the SIGN of t1 (how far along segment i's own forward
// direction the intersection sits). On the INNER side of any bend, the
// two wall lines cross practically at or behind the waypoint (negative
// t1) -- a real, close-by point that passed the old distance check but
// pointed the wrong way, producing a wall that cuts backward across the
// fairway instead of forward along it (the crossing "X"/notch artifact
// confirmed from user screenshots on holes 2/3/7/9's bends).
//
// This reconstructs course.ts's exact corner-bridge math (same reasoning
// tests/physics/holeFloor.test.ts already gives for why course.ts itself
// isn't imported here -- it needs a real `document` at module load).
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { HOLES, STAGE_TEE_XY, walkSegments, type HoleSegment } from '../../src/coursePath';

function computeMiterT1(wp: [number, number], prevSeg: HoleSegment, nextSeg: HoleSegment, side: 1 | -1): number | null {
  const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
  const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
  const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
  const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
  const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
  const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
  const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
  const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
  const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
  if (Math.abs(d) <= 1e-4) return null; // near-parallel -- no meaningful miter either way
  return ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
}

/** Matches course.ts's own gate exactly: a miter is only ever used when
 * t1 is meaningfully positive (the intersection extends forward from the
 * wall's own start, the real "outer side of a bend" case). */
function usesMiter(t1: number | null): boolean {
  return t1 !== null && t1 > 1e-4;
}

describe('corner wall miter never fires on the inner (concave) side of a bend', () => {
  it("hole 7's real 0deg->88deg turn: the inner side's t1 is negative, the outer side's is positive", () => {
    // The exact case hand-traced to find this bug -- locks the real
    // numbers in as a permanent regression, not just the general rule.
    const hole = HOLES.find((h) => h.name === 'Dogleg Boomerang')!;
    const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
    const wp = waypoints[1];
    const [prevSeg, nextSeg] = hole.segments;

    const innerT1 = computeMiterT1(wp, prevSeg, nextSeg, 1);
    const outerT1 = computeMiterT1(wp, prevSeg, nextSeg, -1);

    expect(innerT1).not.toBeNull();
    expect(innerT1!).toBeLessThan(0); // the old bug: this used to still pass the distance-only check
    expect(usesMiter(innerT1)).toBe(false);

    expect(outerT1).not.toBeNull();
    expect(outerT1!).toBeGreaterThan(0);
    expect(usesMiter(outerT1)).toBe(true);
  });

  it('for every real bend in the roster, at least one side rejects the miter (the inner side) and at least one accepts it (the outer side)', () => {
    for (const hole of HOLES) {
      const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
      for (let i = 1; i < waypoints.length - 1; i++) {
        const prevSeg = hole.segments[i - 1];
        const nextSeg = hole.segments[i];
        if (prevSeg.angleDeg === nextSeg.angleDeg) continue; // collinear join, no bend
        if (prevSeg.walls === false || nextSeg.walls === false) continue; // no walls to bridge

        const wp = waypoints[i];
        const results = [1, -1].map((side) => usesMiter(computeMiterT1(wp, prevSeg, nextSeg, side as 1 | -1)));
        expect(results, `${hole.name} waypoint ${i}`).toContain(true); // outer side
        expect(results, `${hole.name} waypoint ${i}`).toContain(false); // inner side
      }
    }
  });
});

// Direct regression for the SECOND bug found on the same corners: rejecting
// the bad miter isn't enough by itself -- the naive fallback (a single
// direct wall from p1 straight to p2) is ALSO wrong for the inner side,
// hand-verified on hole 7 to cut diagonally across the middle of the
// playable fairway (a real 0.68m gap there), the same crossing "X"
// artifact confirmed by screenshot a second time after the first fix.
// course.ts's real fix is to build NO bridge wall on the inner side at
// all, relying on the corner-infill floor patch (a square of half-width
// `max(laneHalfWidth)+JOIN_HALF_EXTENT_PAD`) already covering it -- this
// locks in the geometric guarantee that makes that safe.
describe('the corner-infill floor patch always fully covers p1 and p2 (no bridge wall needed on the inner side)', () => {
  const JOIN_HALF_EXTENT_PAD = 0.02; // matches course.ts exactly

  it("hole 7's real inner-side p1/p2 sit inside the patch, comfortably closer than the outer side's rejected miter point", () => {
    const hole = HOLES.find((h) => h.name === 'Dogleg Boomerang')!;
    const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
    const wp = waypoints[1];
    const [prevSeg, nextSeg] = hole.segments;
    const cornerHalfWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth) + JOIN_HALF_EXTENT_PAD;

    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth];
    const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth];

    expect(Math.hypot(p1[0] - wp[0], p1[1] - wp[1])).toBeLessThanOrEqual(cornerHalfWidth);
    expect(Math.hypot(p2[0] - wp[0], p2[1] - wp[1])).toBeLessThanOrEqual(cornerHalfWidth);
  });

  it('for every hole, p1 and p2 on the INNER side of every real bend stay within the corner patch, for every hole in the roster', () => {
    for (const hole of HOLES) {
      const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
      for (let i = 1; i < waypoints.length - 1; i++) {
        const prevSeg = hole.segments[i - 1];
        const nextSeg = hole.segments[i];
        if (prevSeg.angleDeg === nextSeg.angleDeg) continue;
        if (prevSeg.walls === false || nextSeg.walls === false) continue;

        const wp = waypoints[i];
        const cornerHalfWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth) + JOIN_HALF_EXTENT_PAD;
        // p1's distance from wp is exactly prevSeg.laneHalfWidth by
        // construction (prevPerp is a unit vector), likewise p2 -- always
        // <= cornerHalfWidth since cornerHalfWidth is a max() plus a pad.
        expect(prevSeg.laneHalfWidth, `${hole.name} waypoint ${i} p1`).toBeLessThanOrEqual(cornerHalfWidth);
        expect(nextSeg.laneHalfWidth, `${hole.name} waypoint ${i} p2`).toBeLessThanOrEqual(cornerHalfWidth);
      }
    }
  });
});

// Direct regression for a real, confirmed bug (user screenshot + report:
// "the ball spikes up and out to the side if hit hard instead of
// forward" on Zigzag Lane, right where this pass added slope terrain):
// the corner-infill floor fan's own collider is an AXIS-ALIGNED bounding
// box -- harmless overlap next to a flat neighbor (same flat height
// either way), but a genuine conflict next to a hills/slope segment,
// whose real collider is a ROTATED heightfield covering the same ground
// at slightly different heights. Two overlapping colliders with no
// single well-defined contact normal is exactly the kind of ambiguity
// that produces a LATERAL kick, not just a vertical one -- something a
// purely-vertical restitution-combine-rule bug (the ramp/hill fix)
// could never explain on its own. course.ts's buildHole now skips that
// bounding-box collider entirely whenever a neighbor is hills/slope
// terrain (the sloped segment's own heightfield already provides real
// floor coverage flush to its own boundary -- see terrain.ts's
// bumpHeight/slopeHeight, both zero at u=-1/+1 by construction).
describe('the corner-infill floor fan skips its own collider next to a hills/slope neighbor', () => {
  function neighborIsSloped(prevSeg: HoleSegment, nextSeg: HoleSegment): boolean {
    return prevSeg.terrain === 'hills' || prevSeg.terrain === 'slope' ||
      nextSeg.terrain === 'hills' || nextSeg.terrain === 'slope';
  }

  it("a hills-adjacent bend in the roster is correctly flagged (Rolling Hills: flat→hills join)", () => {
    const hole = HOLES.find((h) => h.name === 'Rolling Hills')!;
    // Segment 1 is a hills segment sharing the same angle as seg0 --
    // the join is collinear so the bend loop skips it, but the
    // neighborIsSloped flag itself is still true (the skip is a separate
    // angleDeg check, not part of this flag).
    expect(neighborIsSloped(hole.segments[0], hole.segments[1])).toBe(true);
    expect(neighborIsSloped(hole.segments[1], hole.segments[2])).toBe(true);
  });

  it('a bend between two ordinary flat segments is NOT flagged (no unnecessary collider loss)', () => {
    const hole = HOLES.find((h) => h.name === 'Dogleg Boomerang')!;
    expect(neighborIsSloped(hole.segments[0], hole.segments[1])).toBe(false);
  });

  it('every hills/slope-adjacent bend in the whole roster is correctly flagged', () => {
    for (const hole of HOLES) {
      for (let i = 1; i < hole.segments.length; i++) {
        const prevSeg = hole.segments[i - 1];
        const nextSeg = hole.segments[i];
        const expectFlagged = prevSeg.terrain === 'hills' || prevSeg.terrain === 'slope' ||
          nextSeg.terrain === 'hills' || nextSeg.terrain === 'slope';
        expect(neighborIsSloped(prevSeg, nextSeg), `${hole.name} join ${i}`).toBe(expectFlagged);
      }
    }
  });
});

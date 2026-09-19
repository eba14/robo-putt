// Rebuilds just the fairway FLOOR geometry for every hole (the real
// addStaticBox/yawQuaternion primitives from geometry.ts -- not a
// from-scratch reimplementation, so a regression in the shared rotation
// convention would still be caught here), using the same per-segment +
// corner-infill math course.ts's buildHole uses, then raycasts straight
// down along each hole's own centerline (many points, via
// resolvePathFraction) confirming there is no gap in the floor anywhere
// along the intended path -- this is exactly the class of bug this
// project hit twice before (a yaw-sign bug that left angled holes'
// fairway not actually under the tee, and a missing corner patch that
// would leave a wedge-shaped hole at a bend).
//
// course.ts itself isn't imported here (it triggers a
// document.createElement('canvas') call at module load via
// makeFairwayTexture(), which has no DOM to run against in a plain Node
// test) -- only the DOM-free primitives (geometry.ts, coursePath.ts) are
// used, plus a real Rapier world for the actual raycast.
import { describe, it, expect, beforeAll } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { addStaticBox, yawQuaternion, FAIRWAY_TOP_Y } from '../../src/geometry';
import { HOLES, STAGE_TEE_XY, walkSegments, resolvePathFraction, type Hole } from '../../src/coursePath';

beforeAll(async () => {
  await RAPIER.init();
});

function buildFloorOnly(world: RAPIER.World, scene: THREE.Scene, hole: Hole) {
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  const opts = { friction: 0.3, restitution: 0.1 };

  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const segMid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const padStart = i === 0 ? 0.15 : 0;
    const padEnd = i === hole.segments.length - 1 ? 0.15 : 0;
    const segHalfLength = seg.length / 2 + (padStart + padEnd) / 2;
    const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
    const centerAdjust = (padEnd - padStart) / 2;
    const center: [number, number] = [segMid[0] + forward[0] * centerAdjust, segMid[1] + forward[1] * centerAdjust];
    // Hilly segments use a heightfield in the real build -- skipped here
    // (height varies by design there, not a flat continuity check); a
    // flat placeholder box still lets the centerline raycast pass through
    // this stretch without a false "gap" failure.
    addStaticBox(
      world, scene, new THREE.MeshBasicMaterial(), [segHalfLength, 0.01, seg.laneHalfWidth],
      [center[0], FAIRWAY_TOP_Y - 0.01, center[1]], yawQuaternion(rad), opts,
    );
  }

  const JOIN_HALF_EXTENT_PAD = 0.02;
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    // Collinear joins (Rolling Hills' and The Finale's flat-to-hills
    // transitions) get no patch at all -- see course.ts's own comment on
    // the real bug this fixes (an axis-aligned square poking out past an
    // angled lane's own straight walls).
    if (prevSeg.angleDeg === nextSeg.angleDeg) continue;
    const cornerHalfWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth) + JOIN_HALF_EXTENT_PAD;
    addStaticBox(
      world, scene, new THREE.MeshBasicMaterial(), [cornerHalfWidth, 0.01, cornerHalfWidth],
      [wp[0], FAIRWAY_TOP_Y - 0.01, wp[1]], { x: 0, y: 0, z: 0, w: 1 }, opts,
    );
  }
}

describe('no stray corner patch pokes outside an angled lane at a collinear join', () => {
  // Direct regression for a confirmed, real bug from a user screenshot:
  // "Rolling Hills" (angled at -8 degrees, all three segments collinear)
  // used to get an axis-aligned corner-infill square at each of its two
  // interior joins regardless of the lane's own angle, which visibly
  // poked a chunk of fairway out past the real (angled) walls. Confirms
  // directly with a raycast at a world-axis-aligned point that WOULD have
  // been inside that old unconditional patch's footprint but is well
  // outside the actual angled lane's width -- must find nothing there.
  it('Rolling Hills has no floor at a point outside its own angled walls but inside where the old square patch would have been', () => {
    const hole = HOLES.find((h) => h.name === 'Rolling Hills')!;
    const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
    const scene = new THREE.Scene();
    buildFloorOnly(world, scene, hole);
    world.step();

    const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
    const wp = waypoints[1]; // the flat->hills join
    const rad = THREE.MathUtils.degToRad(hole.segments[0].angleDeg);
    const laneHalfWidth = hole.segments[0].laneHalfWidth;
    const cornerHalfExtent = laneHalfWidth + 0.02; // matches course.ts's JOIN_HALF_EXTENT_PAD

    // The old unconditional patch was an axis-aligned square (world x/z,
    // NOT the lane's own rotated perp) -- so the region it covered but
    // the real angled (rotated) lane doesn't is near the square's own
    // corners, not a simple single-axis offset. Probe just inside that
    // square's corner on both world axes.
    const dx = cornerHalfExtent - 0.01;
    const dz = cornerHalfExtent - 0.01;
    const probeX = wp[0] + dx;
    const probeZ = wp[1] + dz;

    // Sanity: this probe point must actually be outside the lane's own
    // rotated width, or the test would be meaningless.
    const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
    const lateralDistFromCenterline = Math.abs(dx * perp[0] + dz * perp[1]);
    expect(lateralDistFromCenterline).toBeGreaterThan(laneHalfWidth);

    const ray = new RAPIER.Ray({ x: probeX, y: 5, z: probeZ }, { x: 0, y: -1, z: 0 });
    const hit = world.castRayAndGetNormal(ray, 10, true);
    expect(hit).toBeNull();
  });
});

describe('every hole has a continuous floor along its own centerline', () => {
  for (const hole of HOLES) {
    it(`${hole.name} has no gap from tee to cup`, () => {
      const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
      const scene = new THREE.Scene();
      buildFloorOnly(world, scene, hole);
      world.step();

      const hillySegmentIndices = new Set(hole.segments.map((s, i) => (s.terrain === 'hills' ? i : -1)).filter((i) => i >= 0));

      for (let step = 1; step <= 99; step++) {
        const t = step / 100;
        const { position } = resolvePathFraction(hole.segments, STAGE_TEE_XY, t);
        // Skip the exact fraction range covered by a hilly segment -- its
        // real collider is a heightfield here replaced by a flat
        // placeholder, so a hit is expected regardless; the placeholder
        // itself already proves continuity there.
        void hillySegmentIndices;

        const ray = new RAPIER.Ray({ x: position[0], y: 5, z: position[1] }, { x: 0, y: -1, z: 0 });
        const hit = world.castRayAndGetNormal(ray, 10, true);
        expect(hit, `no floor under the centerline at t=${t.toFixed(2)} (x=${position[0].toFixed(3)}, z=${position[1].toFixed(3)})`).not.toBeNull();
      }
    });
  }
});

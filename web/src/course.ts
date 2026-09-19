/**
 * Scene-building side of a hole -- spawns the actual Rapier colliders and
 * Three.js meshes for a hole's segments/obstacles/cup/tee/scenery. The
 * pure data/math half (the `Hole`/`HoleSegment` types, the `HOLES`
 * roster, path-walking helpers, camera framing) lives in `coursePath.ts`
 * now -- split out specifically so that half stays importable from a
 * plain Node test with no canvas/DOM shim, since this file's own
 * `makeFairwayTexture()` call needs a real `document`. Re-exported below
 * so nothing else in the app needs to know about the split.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import * as palette from './palette';
import { makeFairwayTexture } from './textures';
import { spawnObstacle, spawnIslandMound, spawnBeamWater, type SandZone } from './hazards';
import { type CleanupHandle, yawQuaternion, addStaticBox, FAIRWAY_TOP_Y } from './geometry';
import { buildHillySegment } from './terrain';
import { spawnScenery } from './scenery';
import { untrackBody } from './physics';
import {
  type Hole, type HoleSegment, type Obstacle, HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y,
  DEFAULT_LANE_HALF_WIDTH, walkSegments, holeWorldPosition, resolvePathFraction, cameraFraming,
} from './coursePath';

export type { Hole, HoleSegment, Obstacle };
export { HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y, DEFAULT_LANE_HALF_WIDTH, holeWorldPosition, cameraFraming };

const FAIRWAY_MATERIAL = new THREE.MeshStandardMaterial({ map: makeFairwayTexture(), roughness: 0.9 });
// A flat, solid-color fill (SAME base tone as the fairway texture's own
// average color, just no directional mowing-stripe pattern) for the
// corner-infill patch at a genuine bend -- confirmed a real, visible
// artifact from a user screenshot: the patch is built with an identity
// rotation while the two segments it bridges are angled, so the
// texture's directional stripes don't line up across the seam,
// especially at a sharp turn (hole 7's ~88 degrees). A solid fill has no
// orientation to clash with either segment, so there's nothing to
// mismatch regardless of the bend angle.
const CORNER_PATCH_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x529840, roughness: 0.9 });
const WALL_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WOOD_RAIL, roughness: 0.8 });
const CUP_SURROUND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.CUP_SURROUND_GREEN, roughness: 0.85 });
const CUP_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.CUP_BLACK, roughness: 0.6 });
const POLE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.FLAGPOLE_WHITE, roughness: 0.4, metalness: 0.3 });
const FLAG_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.FLAG_RED, roughness: 0.6 });
const TEE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.TEE_GREEN, roughness: 0.85 });

export const WALL_HEIGHT = 0.1;
export const WALL_THICKNESS = 0.025;
export const WALL_FRICTION = 0.4;
// Matches hazards.py's spawn_wall default -- a real, non-trivial bounce
// so a hard hit visibly rebounds more than a soft one (see ball.py's
// comment on why near-zero restitution reads as "dead" against a wall).
export const WALL_RESTITUTION = 0.4;

export interface BuiltHole {
  holeXY: [number, number];
  teeXY: [number, number];
  radius: number;
  handles: CleanupHandle[];
  hazardZones: SandZone[];
}

export function buildHole(
  world: RAPIER.World,
  scene: THREE.Scene,
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): BuiltHole {
  const handles: CleanupHandle[] = [];
  const hazardZones: SandZone[] = [];
  const wallOpts = { friction: WALL_FRICTION, restitution: WALL_RESTITUTION };
  const FAIRWAY_HALF_HEIGHT = 0.01;

  // Scope constraint (see terrain.ts): hills are only ever built on an
  // interior segment. The tee (segment 0's start) and the cup (the last
  // segment's end) always sit on a flat segment, so BALL_SPAWN_Y/sink
  // detection/every other "the fairway top is flat" assumption elsewhere
  // stays correct without special-casing hilly holes.
  if (hole.segments[0]?.terrain === 'hills' || hole.segments[hole.segments.length - 1]?.terrain === 'hills') {
    throw new Error(`${hole.name}: hills terrain is only valid on an interior segment, not the tee or cup segment`);
  }

  const { waypoints } = walkSegments(hole.segments, teeXY);
  const holeXY = waypoints[waypoints.length - 1];

  // A real, visible elevation for water holes -- see hazards.ts's
  // spawnIslandMound for why this is purely decorative geometry sitting
  // OUTSIDE the fairway's own collider footprint (the ball's actual
  // resting height/the baked swing keyframes never change). Built BEFORE
  // the fairway/walls below so the mound's own water sits furthest back
  // in the draw/placement order.
  if (hole.elevated) {
    handles.push(
      ...spawnIslandMound(scene, waypoints, hole.segments, hole.segments.map(() => true), WALL_HEIGHT, true),
    );
  }

  // --- each segment: fairway + (optional) walls -------------------------
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const segMid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const segQuat = yawQuaternion(rad);
    const hasWallsHere = seg.walls !== false;

    // Only the two true open ends of the WHOLE path (the tee's open
    // start, the cup's capped end) get the old +0.15m margin; interior
    // joins get no extra pad on the fairway itself -- the corner infill
    // below is what keeps those seams closed instead.
    const padStart = i === 0 ? 0.15 : 0;
    const padEnd = i === hole.segments.length - 1 ? 0.15 : 0;
    const segHalfLength = seg.length / 2 + (padStart + padEnd) / 2;
    // Re-center the padded box on the segment's own midpoint, adjusted by
    // any asymmetric start/end pad.
    const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
    const centerAdjust = (padEnd - padStart) / 2;
    const fairwayCenter: [number, number] = [segMid[0] + forward[0] * centerAdjust, segMid[1] + forward[1] * centerAdjust];

    if (seg.terrain === 'hills') {
      handles.push(
        ...buildHillySegment(
          world, scene, FAIRWAY_MATERIAL, WALL_MATERIAL,
          fairwayCenter, rad, segHalfLength, seg.laneHalfWidth, WALL_HEIGHT, wallOpts,
        ),
      );
    } else {
      // Top surface at FAIRWAY_TOP_Y (0.003), not flush with the rough
      // ground plane's y=0 -- see geometry.ts's FAIRWAY_TOP_Y for why
      // (z-fighting against the always-present rough ground).
      handles.push(
        addStaticBox(
          world, scene, FAIRWAY_MATERIAL, [segHalfLength, FAIRWAY_HALF_HEIGHT, seg.laneHalfWidth],
          [fairwayCenter[0], FAIRWAY_TOP_Y - FAIRWAY_HALF_HEIGHT, fairwayCenter[1]], segQuat,
          { friction: 0.3, restitution: 0.1 },
        ),
      );
    }

    if (hasWallsHere) {
      const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
      handles.push(
        addStaticBox(
          world, scene, WALL_MATERIAL, [segHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
          [fairwayCenter[0] + perp[0] * seg.laneHalfWidth, WALL_HEIGHT / 2, fairwayCenter[1] + perp[1] * seg.laneHalfWidth],
          segQuat, wallOpts,
        ),
      );
      handles.push(
        addStaticBox(
          world, scene, WALL_MATERIAL, [segHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
          [fairwayCenter[0] - perp[0] * seg.laneHalfWidth, WALL_HEIGHT / 2, fairwayCenter[1] - perp[1] * seg.laneHalfWidth],
          segQuat, wallOpts,
        ),
      );
    }

    // The far-end cap wall, only on the very last segment (the cup's open
    // "back" gets no cap -- same as the original single-segment design,
    // a ball that overshoots the cup by this much is genuinely out of
    // bounds, see input.ts's OOB_Y handling).
    if (i === hole.segments.length - 1 && hasWallsHere) {
      const farEnd: [number, number] = [b[0] + forward[0] * 0.15, b[1] + forward[1] * 0.15];
      handles.push(
        addStaticBox(
          world, scene, WALL_MATERIAL, [WALL_THICKNESS, WALL_HEIGHT / 2, seg.laneHalfWidth],
          [farEnd[0], WALL_HEIGHT / 2, farEnd[1]], segQuat, wallOpts,
        ),
      );
    }
  }

  // --- corner infill at every interior waypoint --------------------------
  // Two consecutive segments meeting at an angle leave a wedge-shaped gap
  // on the outer side of the bend (both in the floor and in the walls) --
  // a mitered corner, not a hand-wave: a floor patch big enough to cover
  // the wedge, plus a connecting wall box on each side closing the exact
  // gap between where segment i's wall ends and segment i+1's wall
  // begins, whatever the bend angle actually is.
  const JOIN_HALF_EXTENT_PAD = 0.02;
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];

    // A real, confirmed bug fixed here: this floor patch used to be built
    // unconditionally at every interior waypoint, even where two
    // consecutive segments are perfectly collinear (Rolling Hills' and
    // The Finale's flat-to-hills transitions, both segments at the exact
    // same angleDeg -- there's no bend there at all, just a terrain-type
    // change). An axis-aligned square patch doesn't line up with an
    // angled lane's own straight edges, so it poked a small chunk of
    // bright fairway-textured square out past the actual walls --
    // confirmed directly from a user screenshot ("extra green golf course
    // grass on the outer section of the brown barriers"). A collinear
    // join needs no patch at all: the two segments' own rectangles (or,
    // for a hills segment, its now-zero-at-the-edge terrain -- see
    // terrain.ts's bumpHeight taper) already meet flush with no gap.
    if (prevSeg.angleDeg === nextSeg.angleDeg) continue;

    const cornerHalfWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth) + JOIN_HALF_EXTENT_PAD;
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    handles.push(
      addStaticBox(
        world, scene, CORNER_PATCH_MATERIAL, [cornerHalfWidth, 0.01, cornerHalfWidth],
        [wp[0], FAIRWAY_TOP_Y - 0.01, wp[1]], identity,
        { friction: 0.3, restitution: 0.1 },
      ),
    );

    if (prevSeg.walls !== false && nextSeg.walls !== false) {
      const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
      const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
      const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
      const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
      const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
      const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
      for (const side of [1, -1]) {
        const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
        const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
        const gapLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
        if (gapLen < 0.005) continue; // straight continuation -- nothing to bridge

        // A real mitered corner (each wall segment continuing in ITS OWN
        // segment's own direction up to where the two would actually
        // meet), not one flat diagonal chamfer -- confirmed from a user
        // screenshot that a single diagonal box across a sharp turn
        // (hole 7's ~88 degrees) read as a stray notch rather than a
        // clean corner. The miter point is the intersection of the two
        // walls' own infinite lines (standard 2D line-line intersection);
        // a near-parallel pair (the intersection shooting off far away)
        // falls back to the old single diagonal bridge instead of
        // producing a long stray spike.
        const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
        let miter: [number, number] | null = null;
        if (Math.abs(d) > 1e-4) {
          const t1 = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
          const candidate: [number, number] = [p1[0] + prevForward[0] * t1, p1[1] + prevForward[1] * t1];
          if (Math.hypot(candidate[0] - wp[0], candidate[1] - wp[1]) < 2) miter = candidate;
        }

        const bridgeSegment = (a: [number, number], b: [number, number]) => {
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len < 0.005) return;
          const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
          const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          handles.push(
            addStaticBox(
              world, scene, WALL_MATERIAL, [len / 2 + WALL_THICKNESS, WALL_HEIGHT / 2, WALL_THICKNESS],
              [mid[0], WALL_HEIGHT / 2, mid[1]], yawQuaternion(ang), wallOpts,
            ),
          );
        };

        if (miter) {
          bridgeSegment(p1, miter);
          bridgeSegment(miter, p2);
        } else {
          bridgeSegment(p1, p2);
        }
      }
    }
  }

  // --- the open-sided "beam" hazard (hole 8) -----------------------------
  // Any segment with walls:false gets real flanking water instead of a
  // wall -- see hazards.ts's spawnBeamWater. No new collision code is
  // needed for "fall in the water": the segment already has no wall
  // collider on that side, so a ball drifting off it simply leaves every
  // collider's footprint and free-falls, exactly the mechanism input.ts's
  // OOB_Y handling already catches -- hole.hasWaterHazard just changes
  // the message/sound for that case (see input.ts's handleOutOfBounds).
  // The walled pad segments flanking the beam get the same elevation
  // mound treatment as hole 5's island green, EXCEPT along the beam's own
  // open edge -- a mound there would visually guard exactly the gap
  // that's supposed to stay open.
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    if (seg.walls === false) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      // The water's real clearance has to account for the WIDEST of the
      // beam and its immediate neighbors, not just the beam's own
      // (narrower) half-width -- see spawnBeamWater's own comment for
      // the real z-fighting bug this fixes (a wider neighboring pad's
      // fairway extending past where the beam-width-only water started).
      const clearanceHalfWidth = Math.max(
        seg.laneHalfWidth,
        hole.segments[i - 1]?.laneHalfWidth ?? 0,
        hole.segments[i + 1]?.laneHalfWidth ?? 0,
      );
      handles.push(...spawnBeamWater(scene, a, b, seg.laneHalfWidth, clearanceHalfWidth));
    }
  }
  if (hole.hasWaterHazard) {
    const walledMask = hole.segments.map((s) => s.walls !== false);
    handles.push(...spawnIslandMound(scene, waypoints, hole.segments, walledMask, WALL_HEIGHT, false));
  }

  // Every obstacle shape is clamped (see hazards.ts) so a passable gap is
  // guaranteed somewhere, regardless of what's authored above -- same
  // philosophy as hazards.py's MIN_OBSTACLE_GAP guarantees. `at` is a
  // fraction of the WHOLE path now, resolved to whichever segment it
  // actually lands on (a bent hole's obstacles orient to their own local
  // segment, not one global lane angle).
  for (const obstacle of hole.obstacles ?? []) {
    const { position, angleRad, laneHalfWidth } = resolvePathFraction(hole.segments, teeXY, obstacle.at);
    const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
    const result = spawnObstacle(world, scene, obstacle, position, perp, angleRad, laneHalfWidth, WALL_HEIGHT);
    handles.push(...result.handles);
    if (result.hazardZone) hazardZones.push(result.hazardZone);
  }

  // Cup -- visual only, no collider; sink detection is a plain distance+
  // speed check (see ball.ts's isSunk), same as the Python version.
  const cupSurroundMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(hole.radius + 0.07, hole.radius + 0.07, 0.002, 32),
    CUP_SURROUND_MATERIAL,
  );
  cupSurroundMesh.position.set(holeXY[0], 0.007, holeXY[1]); // above the fairway's 0.003 top, see its comment
  scene.add(cupSurroundMesh);
  handles.push({ mesh: cupSurroundMesh });

  const cupMesh = new THREE.Mesh(new THREE.CylinderGeometry(hole.radius, hole.radius, 0.015, 32), CUP_MATERIAL);
  cupMesh.position.set(holeXY[0], 0.005, holeXY[1]);
  scene.add(cupMesh);
  handles.push({ mesh: cupMesh });

  const poleMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.35, 12), POLE_MATERIAL);
  poleMesh.position.set(holeXY[0], 0.175, holeXY[1]);
  scene.add(poleMesh);
  handles.push({ mesh: poleMesh });

  const flagMesh = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.002), FLAG_MATERIAL);
  flagMesh.position.set(holeXY[0] + 0.025, 0.32, holeXY[1]);
  scene.add(flagMesh);
  handles.push({ mesh: flagMesh });

  const teeMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.002, 32), TEE_MATERIAL);
  teeMesh.position.set(teeXY[0], 0.008, teeXY[1]); // above the fairway's 0.003 top, see its comment
  scene.add(teeMesh);
  handles.push({ mesh: teeMesh });

  // Purely decorative -- trees/bushes/rocks in the rough (see scenery.ts),
  // once per segment so a bent hole's scenery follows its actual path
  // instead of scattering along the straight tee-to-cup chord. Skipped
  // for water holes (elevated islands or the open-sided beam hazard),
  // where standing in open water would look wrong.
  if (!hole.elevated && !hole.hasWaterHazard) {
    for (let i = 0; i < hole.segments.length; i++) {
      const seg = hole.segments[i];
      handles.push(...spawnScenery(scene, waypoints[i], waypoints[i + 1], seg.laneHalfWidth, false));
    }
  }

  return { holeXY, teeXY, radius: hole.radius, handles, hazardZones };
}

/** Tears down everything build_hole spawned -- direct counterpart to
 * course_builder.py's teardown_course. Removing a RigidBody removes its
 * attached colliders too (standard Rapier semantics), so handles only
 * need to track the body, not the collider separately. */
export function teardownHole(world: RAPIER.World, scene: THREE.Scene, built: BuiltHole) {
  for (const handle of built.handles) {
    if (handle.body) {
      untrackBody(handle.body); // no-op for handles never trackBody'd (most of them) -- see physics.ts
      world.removeRigidBody(handle.body);
    }
    scene.remove(handle.mesh);
  }
}

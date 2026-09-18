/**
 * Course layout + one-hole builder. A hole is now an ordered chain of
 * straight `HoleSegment`s (a polyline from tee to cup), not a single
 * fixed-angle lane -- what makes a real dogleg (hole 7), a chicane
 * (hole 3), and an open water "balance beam" (hole 8) possible, instead
 * of every hole being one straight rectangle at some angle.
 *
 * A hole's 2D layout coordinate (x, y) maps onto Three/Rapier's (x, z)
 * ground plane throughout this file -- y is height/up in both engines.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import * as palette from './palette';
import { makeFairwayTexture } from './textures';
import { spawnObstacle, spawnWaterSurround, spawnBeamWater, type SandZone } from './hazards';
import { type CleanupHandle, yawQuaternion, addStaticBox, FAIRWAY_TOP_Y } from './geometry';
import { buildHillySegment } from './terrain';
import { spawnScenery } from './scenery';
import { untrackBody } from './physics';

export interface Obstacle {
  shape?: 'island' | 'sand' | 'ramp' | 'windmill';
  at: number;
  lateralOffset?: number;
  length?: number;
  radius?: number;
  horizontalRun?: number;
  height?: number;
  gapFraction?: number;
}

export interface HoleSegment {
  length: number; // meters, along this segment's own heading
  angleDeg: number; // absolute heading (not relative to the previous segment)
  laneHalfWidth: number;
  walls?: boolean; // default true; false = open sides (hole 8's beam, flanked by water instead)
  terrain?: 'flat' | 'hills'; // default 'flat' -- see terrain.ts; only valid on an interior segment
}

export interface Hole {
  name: string;
  segments: HoleSegment[];
  radius: number; // cup radius
  difficulty: 'easy' | 'medium' | 'hard';
  par: number;
  obstacles?: Obstacle[]; // `at` is a 0..1 fraction of the WHOLE path's length, not one segment's
  elevated?: boolean; // cosmetic water-surround island green (no open-sided hazard)
  hasWaterHazard?: boolean; // a segment with walls:false flanked by real water -- see input.ts's OOB handling
}

export const BALL_RADIUS = 0.02; // matches course/layout.py -- ~real golf ball radius
export const STAGE_TEE_XY: [number, number] = [0.4, 0];
export const DEFAULT_LANE_HALF_WIDTH = 0.5;

// Where the ball's resting Y goes anywhere it's set directly (spawnBall,
// and input.ts's per-hole reset) -- NOT a bare BALL_RADIUS. Using
// BALL_RADIUS alone silently starts the ball embedded FAIRWAY_TOP_Y deep
// *inside* the fairway collider. A fresh spawnBall() shrugs that off fine
// (a brand-new body's first physics step resolves ordinary overlap
// normally), but input.ts's setTranslation on the ball's existing
// CCD-enabled body -- teleporting a long way in one call, same as every
// hole transition does -- does not: confirmed directly (not assumed,
// traced frame-by-frame) that starting already-embedded there left the
// ball in true freefall through the floor, never regaining contact.
// Every hole's tee sits on a flat, non-hilly segment (see buildHole's own
// constraint below), so this single constant is still valid for every
// hole, not just the straight ones.
export const BALL_SPAWN_Y = FAIRWAY_TOP_Y + BALL_RADIUS;

const JOIN_HALF_EXTENT_PAD = 0.02; // small floor-infill margin at each interior waypoint, see buildHole

/** Walks a hole's segment chain from `teeXY`, returning every waypoint
 * (tee, each interior joint, and the cup) plus the total path length --
 * the one shared source of truth every other path-aware helper below
 * (obstacle placement, camera framing, buildHole itself) is built on. */
function walkSegments(
  segments: HoleSegment[],
  teeXY: [number, number],
): { waypoints: [number, number][]; totalLength: number } {
  const waypoints: [number, number][] = [teeXY];
  let cursor = teeXY;
  let totalLength = 0;
  for (const seg of segments) {
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const next: [number, number] = [cursor[0] + seg.length * Math.cos(rad), cursor[1] + seg.length * Math.sin(rad)];
    waypoints.push(next);
    cursor = next;
    totalLength += seg.length;
  }
  return { waypoints, totalLength };
}

export function holeWorldPosition(hole: Hole, teeXY: [number, number] = STAGE_TEE_XY): [number, number] {
  const { waypoints } = walkSegments(hole.segments, teeXY);
  return waypoints[waypoints.length - 1];
}

/** Resolves a 0..1 fraction of the WHOLE path into a world position and
 * that point's local segment heading/half-width -- used for obstacle
 * placement so a wall/ramp on a bent hole orients to the segment it's
 * actually sitting on, not some single global lane angle that stopped
 * being meaningful once holes could bend. */
function pointAndSegmentAtFraction(
  segments: HoleSegment[],
  teeXY: [number, number],
  t: number,
): { position: [number, number]; angleRad: number; laneHalfWidth: number } {
  const { waypoints, totalLength } = walkSegments(segments, teeXY);
  const targetDist = Math.max(0, Math.min(1, t)) * totalLength;
  let covered = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (targetDist <= covered + seg.length || i === segments.length - 1) {
      const localT = seg.length > 0 ? Math.min(1, Math.max(0, (targetDist - covered) / seg.length)) : 0;
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const position: [number, number] = [a[0] + (b[0] - a[0]) * localT, a[1] + (b[1] - a[1]) * localT];
      return { position, angleRad: THREE.MathUtils.degToRad(seg.angleDeg), laneHalfWidth: seg.laneHalfWidth };
    }
    covered += seg.length;
  }
  // Unreachable given the loop above always returns on its last iteration.
  const last = segments[segments.length - 1];
  return { position: waypoints[waypoints.length - 1], angleRad: THREE.MathUtils.degToRad(last.angleDeg), laneHalfWidth: last.laneHalfWidth };
}

/** A default camera pose (position + orbit target) that frames a whole
 * hole -- an oblique 3/4 view from the side, elevated, looking at the
 * path's centroid. Scales the same way for every hole (hole 1's
 * hand-tuned framing is the reference), just off the path's total length
 * and bounding radius now instead of a single straight-line distance, so
 * a bent hole (a dogleg, a chicane) still gets pulled back far enough to
 * fit its whole shape in frame rather than only its straight-line span. */
export function cameraFraming(
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): { position: [number, number, number]; target: [number, number, number] } {
  const { waypoints, totalLength } = walkSegments(hole.segments, teeXY);
  const holeXY = waypoints[waypoints.length - 1];

  const centroid: [number, number] = [0, 0];
  for (const wp of waypoints) {
    centroid[0] += wp[0];
    centroid[1] += wp[1];
  }
  centroid[0] /= waypoints.length;
  centroid[1] /= waypoints.length;

  let boundingRadius = 0;
  for (const wp of waypoints) {
    boundingRadius = Math.max(boundingRadius, Math.hypot(wp[0] - centroid[0], wp[1] - centroid[1]));
  }

  const overallAngle = Math.atan2(holeXY[1] - teeXY[1], holeXY[0] - teeXY[0]);
  const perp: [number, number] = [-Math.sin(overallAngle), Math.cos(overallAngle)];
  const maxLaneHalfWidth = hole.segments.reduce((m, s) => Math.max(m, s.laneHalfWidth), DEFAULT_LANE_HALF_WIDTH);

  const REF_LANE_LENGTH = 2.2; // hole 1's -- the hand-tuned reference shot
  const scale = Math.max(1, totalLength / REF_LANE_LENGTH);
  const widthPad = Math.max(0, maxLaneHalfWidth - DEFAULT_LANE_HALF_WIDTH) * 1.5;
  // At least far enough back to fit the path's own bounding radius, not
  // just its straight-line length -- a sharp dogleg or wide chicane can
  // have a bounding radius well past what totalLength alone would predict.
  const lateralDist = Math.max(2.6 * scale + widthPad, boundingRadius + 1.1);
  // Flatter than the original 1.8x -- confirmed directly (not assumed)
  // that the steeper ratio put the camera's whole frustum below the true
  // horizon (its topmost edge was still ~8 degrees below level), so the
  // backdrop's lake/mountains (see backdrop.ts) were never in view by
  // default, only reachable by manually orbiting up. This ratio puts the
  // horizon just inside the top of frame instead, without flattening the
  // view so much gameplay reads worse.
  const heightDist = Math.max(1.3 * scale, boundingRadius * 0.55 + 0.8);

  return {
    position: [centroid[0] + perp[0] * lateralDist, heightDist, centroid[1] + perp[1] * lateralDist],
    target: [centroid[0], 0.1, centroid[1]],
  };
}

const FAIRWAY_MATERIAL = new THREE.MeshStandardMaterial({ map: makeFairwayTexture(), roughness: 0.9 });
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

  if (hole.elevated) {
    const dx = holeXY[0] - teeXY[0];
    const dy = holeXY[1] - teeXY[1];
    const laneLength = Math.hypot(dx, dy);
    const maxLaneHalfWidth = hole.segments.reduce((m, s) => Math.max(m, s.laneHalfWidth), DEFAULT_LANE_HALF_WIDTH);
    handles.push(
      ...spawnWaterSurround(
        scene, (teeXY[0] + holeXY[0]) / 2, (teeXY[1] + holeXY[1]) / 2, teeXY, holeXY, laneLength, maxLaneHalfWidth,
      ),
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
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    const cornerHalfWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth) + JOIN_HALF_EXTENT_PAD;
    const identity = { x: 0, y: 0, z: 0, w: 1 };
    handles.push(
      addStaticBox(
        world, scene, FAIRWAY_MATERIAL, [cornerHalfWidth, 0.01, cornerHalfWidth],
        [wp[0], FAIRWAY_TOP_Y - 0.01, wp[1]], identity,
        { friction: 0.3, restitution: 0.1 },
      ),
    );

    if (prevSeg.walls !== false && nextSeg.walls !== false) {
      const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
      const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
      const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
      const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
      for (const side of [1, -1]) {
        const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
        const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
        const gapLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
        if (gapLen < 0.005) continue; // straight continuation -- nothing to bridge
        const gapAngle = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]);
        const gapMid: [number, number] = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
        handles.push(
          addStaticBox(
            world, scene, WALL_MATERIAL, [gapLen / 2 + WALL_THICKNESS, WALL_HEIGHT / 2, WALL_THICKNESS],
            [gapMid[0], WALL_HEIGHT / 2, gapMid[1]], yawQuaternion(gapAngle), wallOpts,
          ),
        );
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
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    if (seg.walls === false) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      handles.push(...spawnBeamWater(scene, a, b, seg.laneHalfWidth));
    }
  }

  // Every obstacle shape is clamped (see hazards.ts) so a passable gap is
  // guaranteed somewhere, regardless of what's authored above -- same
  // philosophy as hazards.py's MIN_OBSTACLE_GAP guarantees. `at` is a
  // fraction of the WHOLE path now, resolved to whichever segment it
  // actually lands on (a bent hole's obstacles orient to their own local
  // segment, not one global lane angle).
  for (const obstacle of hole.obstacles ?? []) {
    const { position, angleRad, laneHalfWidth } = pointAndSegmentAtFraction(hole.segments, teeXY, obstacle.at);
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

// --- the 9-hole roster --------------------------------------------------
// Par sequence 4,4,4,4,3,4,5,3,5, with real shape variety: straight
// (1, 2, 6), a chicane S-curve (3), a hilly straight (4), a cosmetic
// water-surround island green (5), an L-shaped dogleg (7), an open water
// "balance beam" (8), and a long combo finale (9). Segment angles are
// absolute headings from STAGE_TEE_XY, not relative to the previous
// segment -- see HoleSegment's own doc comment.
export const HOLES: Hole[] = [
  {
    name: 'The Long Green', difficulty: 'easy', par: 4, radius: 0.075,
    segments: [{ length: 3.4, angleDeg: 0, laneHalfWidth: 0.55 }],
    obstacles: [{ at: 0.6, lateralOffset: 0.22, length: 0.3 }],
  },
  {
    name: 'Bank Shot', difficulty: 'easy', par: 4, radius: 0.07,
    segments: [{ length: 3.2, angleDeg: 25, laneHalfWidth: 0.5 }],
    obstacles: [{ at: 0.5, lateralOffset: 0.2, length: 0.28 }],
  },
  {
    name: 'The Chicane', difficulty: 'medium', par: 4, radius: 0.065,
    segments: [
      { length: 1.9, angleDeg: 18, laneHalfWidth: 0.42 },
      { length: 1.7, angleDeg: -24, laneHalfWidth: 0.42 },
    ],
    obstacles: [
      { at: 0.22, lateralOffset: 0.16, length: 0.2 },
      { shape: 'ramp', at: 0.52 },
      { at: 0.78, lateralOffset: -0.16, length: 0.2 },
    ],
  },
  {
    name: 'Rolling Hills', difficulty: 'medium', par: 4, radius: 0.07,
    segments: [
      { length: 1.0, angleDeg: -8, laneHalfWidth: 0.55 },
      { length: 1.8, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills' },
      { length: 1.0, angleDeg: -8, laneHalfWidth: 0.55 },
    ],
  },
  {
    name: 'Island Green', difficulty: 'medium', par: 3, radius: 0.08,
    elevated: true,
    segments: [{ length: 2.0, angleDeg: 15, laneHalfWidth: 0.5 }],
    obstacles: [{ shape: 'sand', at: 0.75, radius: 0.18 }],
  },
  {
    name: 'The Gauntlet', difficulty: 'hard', par: 4, radius: 0.06,
    segments: [{ length: 4.0, angleDeg: 6, laneHalfWidth: 0.4 }],
    obstacles: [
      { at: 0.22, lateralOffset: 0.16, length: 0.2 },
      { shape: 'windmill', at: 0.5 },
      { at: 0.78, lateralOffset: 0.16, length: 0.2 },
    ],
  },
  {
    name: 'The Dogleg', difficulty: 'hard', par: 5, radius: 0.065,
    segments: [
      { length: 2.6, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 2.6, angleDeg: 88, laneHalfWidth: 0.48 },
    ],
    obstacles: [{ at: 0.46, lateralOffset: 0.3, length: 0.35 }],
  },
  {
    name: 'The Beam', difficulty: 'hard', par: 3, radius: 0.07,
    hasWaterHazard: true,
    segments: [
      { length: 0.8, angleDeg: 0, laneHalfWidth: 0.55 },
      { length: 1.4, angleDeg: 0, laneHalfWidth: 0.22, walls: false },
      { length: 0.9, angleDeg: 0, laneHalfWidth: 0.55 },
    ],
  },
  {
    name: 'The Finale', difficulty: 'hard', par: 5, radius: 0.06,
    segments: [
      { length: 1.1, angleDeg: 0, laneHalfWidth: 0.55 },
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.55, terrain: 'hills' },
      { length: 1.7, angleDeg: -32, laneHalfWidth: 0.45 },
      { length: 1.9, angleDeg: 14, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      { shape: 'sand', at: 0.62, radius: 0.18 },
      { shape: 'ramp', at: 0.85 },
    ],
  },
];

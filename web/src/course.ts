/**
 * Course layout + one-hole builder -- ports robo_putt/course/layout.py's
 * HOLES data shape and course/builder.py's build_hole_course geometry.
 *
 * M6: all 6 holes, real obstacle lists (ported verbatim from
 * course/layout.py), real fairway/rough materials (textures.ts), and
 * hazard variety (hazards.ts) delegated to for every obstacle shape.
 *
 * A hole's 2D layout coordinate (x, y) maps onto Three/Rapier's (x, z)
 * ground plane throughout this file -- y is height/up in both engines.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import * as palette from './palette';
import { makeFairwayTexture } from './textures';
import { spawnObstacle, spawnWaterSurround, type SandZone } from './hazards';
import { type CleanupHandle, yawQuaternion, addStaticBox, FAIRWAY_TOP_Y } from './geometry';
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

export interface Hole {
  name: string;
  distance: number;
  angleDeg: number;
  radius: number;
  difficulty: 'easy' | 'medium' | 'hard';
  par: number;
  laneHalfWidth?: number;
  obstacles?: Obstacle[];
  elevated?: boolean;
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
export const BALL_SPAWN_Y = FAIRWAY_TOP_Y + BALL_RADIUS;

// Ported verbatim from robo_putt/course/layout.py.
export const HOLES: Hole[] = [
  { name: 'The Long Green', distance: 2.2, angleDeg: 0, radius: 0.09, difficulty: 'easy', laneHalfWidth: 0.6, par: 2 },
  {
    name: 'Bank Shot', distance: 2.6, angleDeg: 25, radius: 0.08, difficulty: 'easy', laneHalfWidth: 0.5, par: 2,
    obstacles: [{ at: 0.5, lateralOffset: 0.2, length: 0.28 }],
  },
  {
    name: 'The Chicane', distance: 3.2, angleDeg: -20, radius: 0.07, difficulty: 'medium', laneHalfWidth: 0.4, par: 3,
    obstacles: [
      { at: 0.35, lateralOffset: 0.18, length: 0.22 },
      { shape: 'ramp', at: 0.5 },
      { at: 0.65, lateralOffset: -0.18, length: 0.22 },
    ],
  },
  {
    name: 'Island Green', distance: 3.6, angleDeg: 18, radius: 0.075, difficulty: 'medium', laneHalfWidth: 0.65,
    par: 3, elevated: true,
    obstacles: [
      { shape: 'island', at: 0.55, radius: 0.18 },
      { shape: 'sand', at: 0.8, radius: 0.2 },
    ],
  },
  {
    name: 'The Funnel', distance: 4.3, angleDeg: -14, radius: 0.065, difficulty: 'hard', laneHalfWidth: 0.5, par: 4,
    obstacles: [
      { at: 0.82, lateralOffset: 0.30, length: 0.15 },
      { at: 0.82, lateralOffset: -0.30, length: 0.15 },
    ],
  },
  {
    name: 'The Gauntlet', distance: 5.2, angleDeg: 10, radius: 0.06, difficulty: 'hard', laneHalfWidth: 0.38,
    par: 4, elevated: true,
    obstacles: [
      { at: 0.25, lateralOffset: 0.16, length: 0.2 },
      { shape: 'windmill', at: 0.5 },
      { at: 0.75, lateralOffset: 0.16, length: 0.2 },
    ],
  },
];

export function holeWorldPosition(hole: Hole, teeXY: [number, number] = STAGE_TEE_XY): [number, number] {
  const angle = THREE.MathUtils.degToRad(hole.angleDeg);
  return [teeXY[0] + hole.distance * Math.cos(angle), teeXY[1] + hole.distance * Math.sin(angle)];
}

/** A default camera pose (position + orbit target) that frames a whole
 * hole -- an oblique 3/4 view from the side, elevated, looking at the
 * lane's midpoint. Every hole is a scaled version of the same shot (hole
 * 1's hand-tuned framing is the reference: laneLength=2.2 -> a 2.6-unit
 * lateral offset, 1.8-unit height), scaled by how much longer/shorter
 * each hole's lane actually is so bigger holes pull back further instead
 * of leaving the far end out of frame -- this is what main.ts calls every
 * time a new hole is built, instead of the camera staying frozen on hole
 * 1's framing for the whole round (the actual cause of later holes
 * looking "off": not broken geometry, just a camera that never moved). */
export function cameraFraming(
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): { position: [number, number, number]; target: [number, number, number] } {
  const holeXY = holeWorldPosition(hole, teeXY);
  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const laneLength = Math.hypot(dx, dy);
  const laneAngle = Math.atan2(dy, dx);
  const laneHalfWidth = hole.laneHalfWidth ?? DEFAULT_LANE_HALF_WIDTH;
  const midX = (teeXY[0] + holeXY[0]) / 2;
  const midY = (teeXY[1] + holeXY[1]) / 2;
  const perp: [number, number] = [-Math.sin(laneAngle), Math.cos(laneAngle)];

  const REF_LANE_LENGTH = 2.2; // hole 1's -- the hand-tuned reference shot
  const scale = Math.max(1, laneLength / REF_LANE_LENGTH);
  const widthPad = Math.max(0, laneHalfWidth - DEFAULT_LANE_HALF_WIDTH) * 1.5;
  const lateralDist = 2.6 * scale + widthPad;
  // Flatter than the original 1.8x -- confirmed directly (not assumed)
  // that the steeper ratio put the camera's whole frustum below the true
  // horizon (its topmost edge was still ~8 degrees below level), so the
  // backdrop's lake/mountains (see backdrop.ts) were never in view by
  // default, only reachable by manually orbiting up. This ratio puts the
  // horizon just inside the top of frame instead, without flattening the
  // view so much gameplay reads worse.
  const heightDist = 1.3 * scale;

  return {
    position: [midX + perp[0] * lateralDist, heightDist, midY + perp[1] * lateralDist],
    target: [midX, 0.1, midY],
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

  const holeXY = holeWorldPosition(hole, teeXY);
  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const laneLength = Math.hypot(dx, dy);
  const laneAngle = Math.atan2(dy, dx);
  const midX = (teeXY[0] + holeXY[0]) / 2;
  const midY = (teeXY[1] + holeXY[1]) / 2;
  const laneHalfWidth = hole.laneHalfWidth ?? DEFAULT_LANE_HALF_WIDTH;
  const laneHalfLength = laneLength / 2 + 0.15;
  const laneQuat = yawQuaternion(laneAngle);

  if (hole.elevated) {
    handles.push(...spawnWaterSurround(scene, midX, midY, teeXY, holeXY, laneLength, laneHalfWidth));
  }

  // Top surface at FAIRWAY_TOP_Y (0.003), not flush with the rough ground
  // plane's y=0 -- a flush surface z-fights against the ground (which
  // surface wins varies with camera angle/distance), which is what made
  // the fairway vanish behind the rough on some holes/views but not
  // others. Every ground-hugging layer in this file (water, fairway,
  // sand, cup surround, tee) now sits at its own distinct height above
  // the last, a real gap rather than a coincidental one -- see their own
  // comments for the full stack order. BALL_SPAWN_Y (course.ts) is
  // derived from this same FAIRWAY_TOP_Y, not a separate guess -- keep
  // them in sync if this ever changes.
  const FAIRWAY_HALF_HEIGHT = 0.01;
  handles.push(
    addStaticBox(
      world, scene, FAIRWAY_MATERIAL, [laneHalfLength, FAIRWAY_HALF_HEIGHT, laneHalfWidth],
      [midX, FAIRWAY_TOP_Y - FAIRWAY_HALF_HEIGHT, midY], laneQuat,
      { friction: 0.3, restitution: 0.1 },
    ),
  );

  const perp: [number, number] = [-Math.sin(laneAngle), Math.cos(laneAngle)];
  const forward: [number, number] = [Math.cos(laneAngle), Math.sin(laneAngle)];
  const farEnd: [number, number] = [holeXY[0] + forward[0] * 0.15, holeXY[1] + forward[1] * 0.15];

  const wallOpts = { friction: WALL_FRICTION, restitution: WALL_RESTITUTION };
  handles.push(
    addStaticBox(
      world, scene, WALL_MATERIAL,
      [laneHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
      [midX + perp[0] * laneHalfWidth, WALL_HEIGHT / 2, midY + perp[1] * laneHalfWidth],
      laneQuat, wallOpts,
    ),
  );
  handles.push(
    addStaticBox(
      world, scene, WALL_MATERIAL,
      [laneHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
      [midX - perp[0] * laneHalfWidth, WALL_HEIGHT / 2, midY - perp[1] * laneHalfWidth],
      laneQuat, wallOpts,
    ),
  );
  handles.push(
    addStaticBox(
      world, scene, WALL_MATERIAL,
      [WALL_THICKNESS, WALL_HEIGHT / 2, laneHalfWidth],
      [farEnd[0], WALL_HEIGHT / 2, farEnd[1]],
      laneQuat, wallOpts,
    ),
  );

  // Every obstacle shape is clamped (see hazards.ts) so a passable gap is
  // guaranteed somewhere, regardless of what's authored above -- same
  // philosophy as hazards.py's MIN_OBSTACLE_GAP guarantees.
  for (const obstacle of hole.obstacles ?? []) {
    const obPos: [number, number] = [teeXY[0] + dx * obstacle.at, teeXY[1] + dy * obstacle.at];
    const result = spawnObstacle(world, scene, obstacle, obPos, perp, laneAngle, laneHalfWidth, WALL_HEIGHT);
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

  // Purely decorative -- trees/bushes/rocks in the rough around the lane
  // (see scenery.ts). Torn down with everything else in `handles`;
  // skipped for water holes, where it'd look wrong standing in the water.
  handles.push(...spawnScenery(scene, teeXY, holeXY, laneHalfWidth, hole.elevated ?? false));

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

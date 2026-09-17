/**
 * Course layout + one-hole builder -- ports robo_putt/course/layout.py's
 * HOLES data shape and course/builder.py's build_hole_course geometry.
 *
 * M2 scope: only HOLES[0] ("The Long Green", no obstacles) actually gets
 * built. The other 5 holes are kept here as data (same shape M6 will
 * need) so that milestone doesn't have to redefine the layout format --
 * but hazard shapes (sand/ramp/windmill/water) from hazards.py and
 * builder.py's _spawn_water_surround aren't ported yet; that's M6.
 *
 * A hole's 2D layout coordinate (x, y) maps onto Three/Rapier's (x, z)
 * ground plane throughout this file -- y is height/up in both engines.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export interface Hole {
  name: string;
  distance: number;
  angleDeg: number;
  radius: number;
  difficulty: 'easy' | 'medium' | 'hard';
  par: number;
  laneHalfWidth?: number;
}

export const BALL_RADIUS = 0.02; // matches course/layout.py -- ~real golf ball radius
export const STAGE_TEE_XY: [number, number] = [0.4, 0];
export const DEFAULT_LANE_HALF_WIDTH = 0.5;

// Kept as data for every hole (M6 needs the full set) -- only HOLES[0] is
// passed to buildHole() this milestone.
export const HOLES: Hole[] = [
  { name: 'The Long Green', distance: 2.2, angleDeg: 0, radius: 0.09, difficulty: 'easy', laneHalfWidth: 0.6, par: 2 },
  { name: 'Bank Shot', distance: 2.6, angleDeg: 25, radius: 0.08, difficulty: 'easy', laneHalfWidth: 0.5, par: 2 },
  { name: 'The Chicane', distance: 3.2, angleDeg: -20, radius: 0.07, difficulty: 'medium', laneHalfWidth: 0.4, par: 3 },
  { name: 'Island Green', distance: 3.6, angleDeg: 18, radius: 0.075, difficulty: 'medium', laneHalfWidth: 0.65, par: 3 },
  { name: 'The Funnel', distance: 4.3, angleDeg: -14, radius: 0.065, difficulty: 'hard', laneHalfWidth: 0.5, par: 4 },
  { name: 'The Gauntlet', distance: 5.2, angleDeg: 10, radius: 0.06, difficulty: 'hard', laneHalfWidth: 0.38, par: 4 },
];

export function holeWorldPosition(hole: Hole, teeXY: [number, number] = STAGE_TEE_XY): [number, number] {
  const angle = THREE.MathUtils.degToRad(hole.angleDeg);
  return [teeXY[0] + hole.distance * Math.cos(angle), teeXY[1] + hole.distance * Math.sin(angle)];
}

// Real PBR materials -- flat placeholder colors for M2 (no procedural
// texture yet, that's M6's generate_textures.py equivalent), but already
// lit/shaded through the same pipeline as M1's arm.
const LANE_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x4f8a37, roughness: 0.9 });
const WALL_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x806645, roughness: 0.8 });
const CUP_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x0d0d0d, roughness: 0.6 });
const TEE_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x948a75, roughness: 0.85 });

const WALL_HEIGHT = 0.1;
const WALL_THICKNESS = 0.025;
const WALL_FRICTION = 0.4;
// Matches hazards.py's spawn_wall default -- a real, non-trivial bounce
// so a hard hit visibly rebounds more than a soft one (see ball.py's
// comment on why near-zero restitution reads as "dead" against a wall).
const WALL_RESTITUTION = 0.4;

export interface BuiltHole {
  holeXY: [number, number];
  teeXY: [number, number];
  radius: number;
}

export function buildHole(
  world: RAPIER.World,
  scene: THREE.Scene,
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): BuiltHole {
  const holeXY = holeWorldPosition(hole, teeXY);
  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const laneLength = Math.hypot(dx, dy);
  const laneAngle = Math.atan2(dy, dx);
  const midX = (teeXY[0] + holeXY[0]) / 2;
  const midY = (teeXY[1] + holeXY[1]) / 2;
  const laneHalfWidth = hole.laneHalfWidth ?? DEFAULT_LANE_HALF_WIDTH;
  const laneHalfLength = laneLength / 2 + 0.15;

  addStaticBox(world, scene, LANE_MATERIAL, [laneHalfLength, 0.01, laneHalfWidth], [midX, -0.01, midY], laneAngle, {
    friction: 0.3,
    restitution: 0.1,
  });

  const perp: [number, number] = [-Math.sin(laneAngle), Math.cos(laneAngle)];
  const forward: [number, number] = [Math.cos(laneAngle), Math.sin(laneAngle)];
  const farEnd: [number, number] = [holeXY[0] + forward[0] * 0.15, holeXY[1] + forward[1] * 0.15];

  const wallOpts = { friction: WALL_FRICTION, restitution: WALL_RESTITUTION };
  addStaticBox(
    world, scene, WALL_MATERIAL,
    [laneHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
    [midX + perp[0] * laneHalfWidth, WALL_HEIGHT / 2, midY + perp[1] * laneHalfWidth],
    laneAngle, wallOpts,
  );
  addStaticBox(
    world, scene, WALL_MATERIAL,
    [laneHalfLength, WALL_HEIGHT / 2, WALL_THICKNESS],
    [midX - perp[0] * laneHalfWidth, WALL_HEIGHT / 2, midY - perp[1] * laneHalfWidth],
    laneAngle, wallOpts,
  );
  addStaticBox(
    world, scene, WALL_MATERIAL,
    [WALL_THICKNESS, WALL_HEIGHT / 2, laneHalfWidth],
    [farEnd[0], WALL_HEIGHT / 2, farEnd[1]],
    laneAngle, wallOpts,
  );

  // Cup -- visual only, no collider; sink detection is a plain distance+
  // speed check (see ball.ts's isSunk), same as the Python version.
  const cupMesh = new THREE.Mesh(new THREE.CylinderGeometry(hole.radius, hole.radius, 0.015, 32), CUP_MATERIAL);
  cupMesh.position.set(holeXY[0], 0.005, holeXY[1]);
  scene.add(cupMesh);

  const teeMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.002, 32), TEE_MATERIAL);
  teeMesh.position.set(teeXY[0], 0.002, teeXY[1]);
  scene.add(teeMesh);

  return { holeXY, teeXY, radius: hole.radius };
}

function addStaticBox(
  world: RAPIER.World,
  scene: THREE.Scene,
  material: THREE.Material,
  halfExtents: [number, number, number],
  position: [number, number, number],
  yaw: number,
  opts: { friction: number; restitution: number },
) {
  const [hx, hy, hz] = halfExtents;
  const [x, y, z] = position;
  const rotation = { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };

  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, z).setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
    .setFriction(opts.friction)
    .setRestitution(opts.restitution);
  world.createCollider(colliderDesc, body);

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2), material);
  mesh.position.set(x, y, z);
  mesh.rotation.y = yaw;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
}

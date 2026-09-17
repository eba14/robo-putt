/**
 * Obstacle-shape spawning -- ported shape-for-shape from
 * robo_putt/course/hazards.py. Every shape shares course.ts's `Obstacle`
 * dict convention; spawnObstacle returns { handles, hazardZone? } --
 * hazardZone is only set for shapes needing a live per-step position
 * check against the ball (currently just "sand", same as Python -- it has
 * no collider, so nothing else can tell input.ts it's there).
 *
 * Axis-remapping note (matters for every shape below, not just the
 * ramp): Python is Z-up, this project's established convention maps
 * Python (x, y, z-as-height) -> Three (x, height-as-y, z) throughout
 * (see course.ts's module docstring). A halfExtents tuple ported from
 * Python therefore needs its Y and Z *swapped*, not copied verbatim --
 * confirmed necessary by re-deriving hazards.py's own wall/ramp
 * halfExtents against course.ts's already-working wall convention before
 * writing any of this, not assumed.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import * as palette from './palette';
import { type CleanupHandle, yawQuaternion, addStaticBox, FAIRWAY_TOP_Y } from './geometry';
import type { Obstacle } from './course';

export const MIN_OBSTACLE_GAP = 0.13; // meters -- guaranteed clear width on the open side of every obstacle

export function safeObstacleLength(lateralOffset: number, requestedLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxLength = Math.abs(lateralOffset) + laneHalfWidth - minGap;
  return Math.max(0.03, Math.min(requestedLength, maxLength));
}

export function safeIslandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedRadius, maxRadius));
}

export function safeSandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedRadius, maxRadius));
}

export function safeWindmillBladeHalfLength(requestedHalfLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxHalfLength = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedHalfLength, maxHalfLength));
}

export interface SandZone {
  center: [number, number];
  radius: number;
}

export interface ObstacleResult {
  handles: CleanupHandle[];
  hazardZone?: SandZone;
}

const ISLAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.ISLAND_ROCK, roughness: 0.9 });
const SAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SAND_TAN, roughness: 1.0 });
// DoubleSide -- the ramp's hand-built wedge geometry has no primitive
// helper to get winding guaranteed-right the way BoxGeometry does.
const RAMP_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.RAMP_STONE, roughness: 0.75, side: THREE.DoubleSide });
const WINDMILL_POST_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_POST_GRAY, roughness: 0.5, metalness: 0.4 });
const WINDMILL_BLADE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_BLADE_RED, roughness: 0.6 });
// Lower roughness/higher metalness than before -- with a real environment
// map now in the scene (see main.ts) this actually shows a soft sky
// reflection across the surface instead of reading as a flat blue plane.
const WATER_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WATER_BLUE, roughness: 0.12, metalness: 0.3 });
const SHORE_ROCK_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SHORE_ROCK, roughness: 0.9 });
const WALL_OBSTACLE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WOOD_RAIL, roughness: 0.8 });

function spawnIsland(world: RAPIER.World, scene: THREE.Scene, position: [number, number], laneHalfWidth: number, requestedRadius: number): ObstacleResult {
  const radius = safeIslandRadius(requestedRadius, laneHalfWidth);
  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], 0.06, position[1]);
  const body = world.createRigidBody(bodyDesc);
  world.createCollider(RAPIER.ColliderDesc.cylinder(0.06, radius).setFriction(0.4).setRestitution(0.3), body);

  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.12, 24), ISLAND_MATERIAL);
  mesh.position.set(position[0], 0.06, position[1]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ body, mesh }] };
}

function spawnSand(scene: THREE.Scene, position: [number, number], laneHalfWidth: number, requestedRadius: number): ObstacleResult {
  const radius = safeSandRadius(requestedRadius, laneHalfWidth);
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.002, 32), SAND_MATERIAL);
  mesh.position.set(position[0], 0.005, position[1]); // above the fairway's 0.003 top, see course.ts's comment
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ mesh }], hazardZone: { center: position, radius } };
}

/**
 * A real wedge (6-vertex convex hull), not a tilted box. A tilted BOX's
 * low end is still a flat rectangular end-cap -- even rotated ~12 degrees,
 * that face's own normal barely tips off horizontal, so it's still
 * effectively a small vertical wall sitting right at the ramp's entrance.
 * Confirmed directly (not assumed) by tracing a real putt frame-by-frame,
 * at multiple speeds including full power: the ball never climbed the
 * slope at all, it hit that hidden wall and bounced straight back down --
 * there was no force threshold to tune around, because the geometry never
 * let a ball reach the sloped top face in the first place. A wedge has no
 * such face: it tapers to zero thickness at the low end, so a ball
 * rolling in off the flat fairway transitions onto the slope with nothing
 * to catch on, and only the tuned friction/incline (not a phantom wall)
 * decides whether a given putt carries it across.
 */
function spawnRamp(
  world: RAPIER.World,
  scene: THREE.Scene,
  position: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  horizontalRun: number,
  height: number,
): ObstacleResult {
  const halfLen = horizontalRun / 2;
  // Local space (before yaw): X runs along the lane (low end at -halfLen,
  // matching Python hazards.py's confirmed low-at-entry geometry; high end
  // at +halfLen), Y is height, Z is lane width.
  const vertices = new Float32Array([
    -halfLen, 0, -laneHalfWidth, // 0: low-left
    -halfLen, 0, laneHalfWidth, // 1: low-right
    halfLen, 0, -laneHalfWidth, // 2: high-bottom-left
    halfLen, 0, laneHalfWidth, // 3: high-bottom-right
    halfLen, height, -laneHalfWidth, // 4: high-top-left
    halfLen, height, laneHalfWidth, // 5: high-top-right
  ]);

  // Yaw only -- no separate tilt quaternion needed, the slope is already
  // baked into the vertices. Negated for the same reason every other
  // rotated piece of course geometry negates it (see geometry.ts's
  // yawQuaternion): a "textbook" +laneAngle rotation around +Y sends
  // local +X to world (cos, -sin), not the (cos, +sin) this file's own
  // `perp`/`forward` vectors assume.
  const yawQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -laneAngle);
  const rotation = { x: yawQuat.x, y: yawQuat.y, z: yawQuat.z, w: yawQuat.w };

  // Placed with the wedge's flat bottom (all at local y=0) exactly on the
  // fairway's own top surface -- flush, not buried, not floating -- so
  // there's a smooth, continuous rolling surface with no seam.
  const bodyDesc = RAPIER.RigidBodyDesc.fixed()
    .setTranslation(position[0], FAIRWAY_TOP_Y, position[1])
    .setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.convexHull(vertices);
  if (!colliderDesc) throw new Error('ramp convex hull construction failed');
  // Friction below the fairway's own 0.3 (not above it, as the old tilted
  // box had it) -- a ramp you're meant to be able to cross under power
  // shouldn't ALSO out-grip flat ground; the incline alone is the
  // intended resistance, tunable by how hard the player putts.
  colliderDesc.setFriction(0.2).setRestitution(0.15);
  world.createCollider(colliderDesc, body);

  // Three has no wedge primitive -- hand-built BufferGeometry sharing the
  // same 6 vertices as the collider. DoubleSide so any triangle-winding
  // slip renders anyway instead of going invisible from one side (a
  // mostly-flat-colored obstacle prop has nothing to lose from it).
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setIndex([
    0, 1, 3, 0, 3, 2, // bottom
    0, 1, 5, 0, 5, 4, // sloped top
    2, 3, 5, 2, 5, 4, // high-end back face
    0, 2, 4, // low-left side
    1, 3, 5, // low-right side
  ]);
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, RAMP_MATERIAL);
  mesh.position.set(position[0], FAIRWAY_TOP_Y, position[1]);
  mesh.quaternion.copy(yawQuat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ body, mesh }] };
}

function spawnWindmill(world: RAPIER.World, scene: THREE.Scene, position: [number, number], laneHalfWidth: number, gapFraction: number): ObstacleResult {
  const postHeight = 0.14;
  const postRadius = 0.012;
  const bladeHalfLength = safeWindmillBladeHalfLength(laneHalfWidth * gapFraction, laneHalfWidth);
  const bladeHalfThickness = 0.006;
  const bladeHalfHeight = 0.025;

  const postBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], postHeight / 2, position[1]));
  world.createCollider(RAPIER.ColliderDesc.cylinder(postHeight / 2, postRadius).setFriction(0.4), postBody);
  const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(postRadius, postRadius, postHeight, 12), WINDMILL_POST_MATERIAL);
  postMesh.position.set(position[0], postHeight / 2, position[1]);
  postMesh.castShadow = true;
  scene.add(postMesh);

  // A free-standing kinematic-velocity body -- no joint needed at all
  // (simpler than Python's revolute-joint approach, which needed one
  // specifically because Bullet had no simpler "just spin forever"
  // primitive for an unattached body). Rapier integrates a kinematic-
  // velocity body's motion every step automatically once set.
  const bladeY = postHeight - bladeHalfHeight;
  const bladeBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicVelocityBased().setTranslation(position[0], bladeY, position[1]),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(bladeHalfLength, bladeHalfHeight, bladeHalfThickness).setFriction(0.4),
    bladeBody,
  );
  bladeBody.setAngvel({ x: 0, y: 1.6, z: 0 }, true); // matches hazards.py's targetVelocity=1.6 rad/s

  const bladeMesh = new THREE.Mesh(
    new THREE.BoxGeometry(bladeHalfLength * 2, bladeHalfHeight * 2, bladeHalfThickness * 2),
    WINDMILL_BLADE_MATERIAL,
  );
  bladeMesh.position.set(position[0], bladeY, position[1]);
  bladeMesh.castShadow = true;
  scene.add(bladeMesh);

  return { handles: [{ body: postBody, mesh: postMesh }, { body: bladeBody, mesh: bladeMesh }] };
}

/** Direct port of hazards.py's spawn_obstacle dispatch. `obPos` is the
 * obstacle's (x, y) placement, already resolved from its "at" fraction by
 * course.ts's caller. */
export function spawnObstacle(
  world: RAPIER.World,
  scene: THREE.Scene,
  obstacle: Obstacle,
  obPos: [number, number],
  perp: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  wallHeight: number,
): ObstacleResult {
  switch (obstacle.shape) {
    case 'island':
      return spawnIsland(world, scene, obPos, laneHalfWidth, obstacle.radius ?? 0.15);
    case 'sand':
      return spawnSand(scene, obPos, laneHalfWidth, obstacle.radius ?? 0.2);
    case 'ramp':
      return spawnRamp(world, scene, obPos, laneAngle, laneHalfWidth, obstacle.horizontalRun ?? 0.14, obstacle.height ?? 0.03);
    case 'windmill':
      return spawnWindmill(world, scene, obPos, laneHalfWidth, obstacle.gapFraction ?? 0.55);
    default: {
      // A cross-lane bank-shot wall.
      const lateralOffset = obstacle.lateralOffset ?? 0.15;
      const length = safeObstacleLength(lateralOffset, obstacle.length ?? 0.15, laneHalfWidth);
      const wallX = obPos[0] + perp[0] * lateralOffset;
      const wallY = obPos[1] + perp[1] * lateralOffset;
      const handle = addStaticBox(
        world, scene, WALL_OBSTACLE_MATERIAL,
        [0.03, wallHeight / 2, length],
        [wallX, wallHeight / 2, wallY],
        yawQuaternion(laneAngle),
        { friction: 0.4, restitution: 0.4 },
      );
      return { handles: [handle] };
    }
  }
}

/** Direct port of builder.py's _spawn_water_surround -- see course.ts's
 * call site for why this is purely visual (no collision/physics change
 * at all): a genuinely raised platform would need the ball spawn height,
 * STRIKE_HEIGHT, and every swing keyframe to change too, reintroducing
 * exactly the arm-reachability risk this whole project spent a long time
 * eliminating. The illusion works because the lane's own existing walls
 * (already 0.10m tall) read as "holding the green up" with nothing extra
 * needed. */
export function spawnWaterSurround(
  scene: THREE.Scene,
  midX: number,
  midY: number,
  teeXY: [number, number],
  holeXY: [number, number],
  laneLength: number,
  laneHalfWidth: number,
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  const coverage = laneLength / 2 + 1.8;
  const waterMesh = new THREE.Mesh(new THREE.BoxGeometry(coverage * 2, 0.002, coverage * 2), WATER_MATERIAL);
  waterMesh.position.set(midX, 0.0007, midY);
  scene.add(waterMesh);
  handles.push({ mesh: waterMesh });

  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const perp: [number, number] = [-dy / laneLength, dx / laneLength];
  const rockSpecs: [number, number, number][] = [
    [0.25, 1, 0.04], [0.25, -1, 0.032], [0.55, 1, 0.028],
    [0.55, -1, 0.045], [0.8, 1, 0.035], [0.8, -1, 0.03],
  ];
  for (const [t, side, radius] of rockSpecs) {
    const rx = teeXY[0] + dx * t + perp[0] * (laneHalfWidth + 0.12) * side;
    const ry = teeXY[1] + dy * t + perp[1] * (laneHalfWidth + 0.12) * side;
    const rockMesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), SHORE_ROCK_MATERIAL);
    rockMesh.position.set(rx, radius * 0.6, ry);
    rockMesh.castShadow = true;
    scene.add(rockMesh);
    handles.push({ mesh: rockMesh });
  }

  return handles;
}

/**
 * Low-level static-body spawning shared by course.ts (lane/walls) and
 * hazards.ts (wall/ramp obstacles) -- split into its own module so those
 * two don't import each other (course.ts delegates obstacle spawning to
 * hazards.ts; hazards.ts needs the same box-spawning helper course.ts's
 * own walls use).
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

// The fairway box's own top surface height -- see course.ts's buildHole
// for why it's not 0 (z-fighting against the rough ground plane). Lives
// here, not in course.ts, so hazards.ts (which needs it too, for the
// ramp's low edge -- see spawnRamp) can import it without a course.ts <->
// hazards.ts import cycle (course.ts already imports from hazards.ts).
export const FAIRWAY_TOP_Y = 0.003;

/** A body+mesh pair (or mesh-only, for visual-only props) that
 * teardownHole needs to remove -- direct counterpart to
 * course_builder.py's bodyIds list, just carrying the Three.js mesh
 * alongside since there's no separate "text ids" concept here. */
export interface CleanupHandle {
  body?: RAPIER.RigidBody;
  mesh: THREE.Object3D;
  // Set only by a kinematic-POSITION obstacle (currently hazards.ts's
  // timed gate) that registered itself via physics.ts's
  // registerKinematicUpdater -- teardownHole unregisters it here so a
  // torn-down hole's gate doesn't keep computing (and discarding) poses
  // for a body that no longer exists.
  kinematicUpdater?: (elapsedSeconds: number) => void;
}

/** Every "forward"/"perp" direction in course.ts and hazards.ts is plain
 * 2D trig: `[Math.cos(angle), Math.sin(angle)]`. A quaternion built the
 * "textbook" way for a +yaw rotation around +Y -- {0, sin(yaw/2), 0,
 * cos(yaw/2)} -- does NOT send local +X to that same (cos, sin) world
 * direction in a right-handed Y-up frame; it sends it to
 * (cos, -sin) instead (confirmed directly against THREE's own
 * Vector3.applyQuaternion, not assumed -- a real, previously-undetected
 * bug: every rotated static box built from `laneAngle` -- the fairway,
 * both side walls, the far-end cap, every obstacle wall, the ramp -- was
 * oriented at the *mirrored* angle from where its own position math
 * (which does use the +sin convention) placed it. Harmless right at a
 * box's own center, but for a long box like the fairway/walls, this put
 * the tee end of the collider up to 2x the lane angle away from the
 * actual tee -- outside the box entirely on angled holes, which is why
 * the ball fell straight through the floor on every hole except hole 1
 * (the only one with angleDeg=0, where a mirrored zero is still zero).
 * Negating the angle here is what makes local +X land on the same
 * (cos, sin) direction this file's callers already assume. */
export function yawQuaternion(yaw: number): { x: number; y: number; z: number; w: number } {
  return { x: 0, y: -Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}

/** Creates a fixed box (collider + mesh) and returns its handle.
 * `opts.restitutionCombineRule` is optional and defaults to Rapier's own
 * default (Average) -- deliberately NOT forced to Min everywhere, since
 * walls rely on Average pulling their restitution UP toward the ball's
 * own bouncier 0.7 (an intentional, real bounce -- see course.ts's own
 * WALL_RESTITUTION comment); only floor-type callers that want their own
 * low restitution to actually win (see course.ts's fairway box, the same
 * fix already proven on the ramp and hills/slope terrain) pass Min. */
export function addStaticBox(
  world: RAPIER.World,
  scene: THREE.Scene,
  material: THREE.Material,
  halfExtents: [number, number, number],
  position: [number, number, number],
  rotation: { x: number; y: number; z: number; w: number },
  opts: { friction: number; restitution: number; restitutionCombineRule?: RAPIER.CoefficientCombineRule },
): CleanupHandle {
  const [hx, hy, hz] = halfExtents;
  const [x, y, z] = position;

  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, z).setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
    .setFriction(opts.friction)
    .setRestitution(opts.restitution);
  if (opts.restitutionCombineRule !== undefined) colliderDesc.setRestitutionCombineRule(opts.restitutionCombineRule);
  world.createCollider(colliderDesc, body);

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2), material);
  mesh.position.set(x, y, z);
  mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { body, mesh };
}

/** Same fixed-box collider as addStaticBox, but no THREE.Mesh at all --
 * for callers building their OWN, separate, smooth visual for a run of
 * many small boxes (see terrain.ts's buildHillySegment, whose terrain-
 * following wall used to render each of its many tilted box samples as
 * its own independent, flat-shaded mesh: geometrically flush with zero
 * gaps -- confirmed directly, a full height/position dump along the
 * whole run showed perfectly continuous values -- but each box's own
 * independently-angled flat faces still visibly read as a faceted,
 * "stepped block" silhouette rather than a smooth curve, a real lighting/
 * shading artifact distinct from (and left unexplained by) any actual
 * geometry gap or overlap). Physics doesn't need to care about this --
 * many separate box colliders are exactly as correct as one smooth
 * strip -- so only the mesh side needed replacing. */
export function addStaticBoxColliderOnly(
  world: RAPIER.World,
  halfExtents: [number, number, number],
  position: [number, number, number],
  rotation: { x: number; y: number; z: number; w: number },
  opts: { friction: number; restitution: number; restitutionCombineRule?: RAPIER.CoefficientCombineRule },
): RAPIER.RigidBody {
  const [hx, hy, hz] = halfExtents;
  const [x, y, z] = position;

  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, z).setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
    .setFriction(opts.friction)
    .setRestitution(opts.restitution);
  if (opts.restitutionCombineRule !== undefined) colliderDesc.setRestitutionCombineRule(opts.restitutionCombineRule);
  world.createCollider(colliderDesc, body);

  return body;
}

/**
 * Bumpy hill terrain for a single lane segment -- a real
 * `RAPIER.ColliderDesc.heightfield` (unused elsewhere in this codebase
 * until now; confirmed available in the installed Rapier build) instead
 * of the flat cuboid every other segment uses, paired with a hand-built
 * grid mesh displaced by the *same* height function so the collider and
 * the visual surface can never disagree.
 *
 * Scope, deliberately narrow: only ever called for an *interior* segment
 * (never the one carrying the tee or the one carrying the cup) -- see
 * course.ts's buildHole. That means BALL_SPAWN_Y, sink detection, and
 * every other "the fairway top is a flat plane at FAIRWAY_TOP_Y"
 * assumption elsewhere in this codebase stay correct unchanged; only the
 * ball's actual roll across a hilly middle section is affected.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import { type CleanupHandle, FAIRWAY_TOP_Y, yawQuaternion, addStaticBox } from './geometry';

const BUMP_AMPLITUDE = 0.035; // meters -- enough to visibly roll the ball off a straight line,
                                // not so much it launches the ball airborne (well under the wall height)

/** u, v roughly in [-1, 1] -- u along the segment's length, v across its
 * width. A few non-resonant, non-axis-aligned sine terms (same "avoid a
 * tiled/checkerboard look" reasoning as hazards.ts's water shader), tuned
 * to produce 2-3 real rolling bumps across a segment a few meters long,
 * not high-frequency noise a ball would just average out. */
export function bumpHeight(u: number, v: number): number {
  return (
    Math.sin(u * 3.1 + 0.6) * 0.5 +
    Math.sin(v * 4.2 - 0.4) * 0.3 +
    Math.sin((u + v * 0.7) * 2.3) * 0.35
  ) * BUMP_AMPLITUDE;
}

const LENGTH_SEGS = 28; // subdivisions along the segment's length (local x)
const WIDTH_SEGS = 14; // subdivisions across its width (local z)

/** Builds both the heightfield collider and its exactly-matching visual
 * mesh for one hilly segment, plus a handful of short wall pieces that
 * step down to follow the terrain (a single flat wall box would either
 * float above a dip or bury itself in a rise). `center`/`angleRad` match
 * addStaticBox's convention: local +x runs along the lane (forward),
 * local +z runs across it (width), rotated into world space by
 * `yawQuaternion(angleRad)`. */
export function buildHillySegment(
  world: RAPIER.World,
  scene: THREE.Scene,
  material: THREE.Material,
  wallMaterial: THREE.Material,
  center: [number, number],
  angleRad: number,
  halfLength: number,
  halfWidth: number,
  wallHeight: number,
  wallOpts: { friction: number; restitution: number },
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  const rotation = yawQuaternion(angleRad);

  // --- collider: a genuine heightfield, not a box ----------------------
  // Rapier's 3D heightfield takes (nrows, ncols, heights, scale). The
  // *actual* axis mapping isn't obvious from the .d.ts comment alone (it
  // reads as "rows along x, cols along z") -- confirmed directly instead
  // of trusting that reading: a small headless probe (distinct marker
  // heights + raycasts against known world positions) showed the true
  // mapping is the other way around -- the COLUMN index spans local X
  // (`scale.x`, `ncols` subdivisions) and the ROW index spans local Z
  // (`scale.z`, `nrows` subdivisions), heights stored column-major
  // (index = col*(nrows+1) + row). So here: nrows = WIDTH_SEGS (spans
  // local z / across-lane), ncols = LENGTH_SEGS (spans local x /
  // along-lane) -- matches this project's "local x = along-lane, local z
  // = across-lane" convention (see geometry.ts's addStaticBox) once you
  // read col->x, row->z, not the other way round.
  const heights = new Float32Array((WIDTH_SEGS + 1) * (LENGTH_SEGS + 1));
  for (let lengthIdx = 0; lengthIdx <= LENGTH_SEGS; lengthIdx++) {
    const u = (lengthIdx / LENGTH_SEGS) * 2 - 1;
    for (let widthIdx = 0; widthIdx <= WIDTH_SEGS; widthIdx++) {
      const v = (widthIdx / WIDTH_SEGS) * 2 - 1;
      heights[lengthIdx * (WIDTH_SEGS + 1) + widthIdx] = FAIRWAY_TOP_Y + bumpHeight(u, v);
    }
  }
  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(center[0], 0, center[1]).setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.heightfield(
    WIDTH_SEGS,
    LENGTH_SEGS,
    heights,
    { x: halfLength * 2, y: 1, z: halfWidth * 2 },
  )
    .setFriction(0.3)
    .setRestitution(0.1);
  world.createCollider(colliderDesc, body);

  // --- matching visual mesh --------------------------------------------
  // Hand-built grid geometry directly in the same local frame the
  // collider uses (local x = along-lane, y = height, z = across-lane),
  // rotated by the same plain yaw quaternion with NO separate tilt step
  // -- same reasoning as hazards.ts's ramp wedge mesh (built with height
  // already along local Y, not a tilted flat primitive): a PlaneGeometry
  // tilted -90 degrees about X to lie flat (the pattern every OTHER
  // ground plane in this project uses) puts its in-plane "width" axis on
  // the wrong side once yaw is composed on top, mirroring the bumps
  // relative to where the collider actually put them -- confirmed by
  // tracing the axis mapping through both rotations before writing this,
  // not assumed. Using the collider's own frame directly sidesteps that
  // entirely: the exact same bumpHeight(u, v) call as the collider above,
  // so a mismatch here isn't possible by construction.
  const vertsPerRow = LENGTH_SEGS + 1;
  const vertsPerCol = WIDTH_SEGS + 1;
  const positions = new Float32Array(vertsPerRow * vertsPerCol * 3);
  let vi = 0;
  for (let col = 0; col < vertsPerCol; col++) {
    const v = (col / WIDTH_SEGS) * 2 - 1;
    for (let row = 0; row < vertsPerRow; row++) {
      const u = (row / LENGTH_SEGS) * 2 - 1;
      positions[vi++] = u * halfLength;
      positions[vi++] = FAIRWAY_TOP_Y + bumpHeight(u, v);
      positions[vi++] = v * halfWidth;
    }
  }
  const indices: number[] = [];
  for (let col = 0; col < WIDTH_SEGS; col++) {
    for (let row = 0; row < LENGTH_SEGS; row++) {
      const a = col * vertsPerRow + row;
      const b = col * vertsPerRow + row + 1;
      const c = (col + 1) * vertsPerRow + row;
      const d = (col + 1) * vertsPerRow + row + 1;
      indices.push(a, b, d, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  // A clone, not the shared module-level material itself -- DoubleSide
  // isn't worth hand-verifying a grid's winding against (same pragmatic
  // call the ramp wedge's own material already makes for the identical
  // reason), but mutating the passed-in instance would silently flip
  // every flat fairway segment's material to DoubleSide too.
  const meshMaterial = material.clone();
  meshMaterial.side = THREE.DoubleSide;
  const mesh = new THREE.Mesh(geometry, meshMaterial);
  mesh.position.set(center[0], 0, center[1]);
  mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  scene.add(mesh);
  handles.push({ body, mesh });

  // --- walls that step down to follow the terrain -----------------------
  // A handful of short addStaticBox pieces sampled along the segment's
  // length, each sitting at the terrain's actual local height at its own
  // position -- a single flat wall the height of the fairway's nominal top
  // would either float above a dip (leaving a gap under it) or sit buried
  // in a rise (an invisible ledge). Reuses the same primitive every other
  // wall in this codebase already uses, just more of them.
  const WALL_SAMPLES = 6;
  const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
  const forward: [number, number] = [Math.cos(angleRad), Math.sin(angleRad)];
  const sampleHalfLen = halfLength / WALL_SAMPLES;
  for (let side = -1; side <= 1; side += 2) {
    for (let i = 0; i < WALL_SAMPLES; i++) {
      const u = ((i + 0.5) / WALL_SAMPLES) * 2 - 1;
      const along = u * halfLength;
      const localHeight = FAIRWAY_TOP_Y + bumpHeight(u, side > 0 ? 0.85 : -0.85);
      const wx = center[0] + forward[0] * along + perp[0] * halfWidth * side;
      const wz = center[1] + forward[1] * along + perp[1] * halfWidth * side;
      handles.push(
        addStaticBox(
          world, scene, wallMaterial,
          [sampleHalfLen * 1.08, wallHeight / 2, 0.025],
          [wx, localHeight + wallHeight / 2, wz],
          rotation, wallOpts,
        ),
      );
    }
  }

  return handles;
}

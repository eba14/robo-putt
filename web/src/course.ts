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
import { type CleanupHandle, yawQuaternion, addStaticBox, addStaticBoxColliderOnly, FAIRWAY_TOP_Y } from './geometry';
import { buildHillySegment, bumpHeight, slopeHeight } from './terrain';
import { spawnScenery, type LaneRect } from './scenery';
import { untrackBody, unregisterKinematicUpdater } from './physics';
import {
  type Hole, type HoleSegment, type Obstacle, HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y,
  DEFAULT_LANE_HALF_WIDTH, walkSegments, holeWorldPosition, resolvePathFraction, cameraFraming, defaultAimAngle,
} from './coursePath';

export type { Hole, HoleSegment, Obstacle };
export { HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y, DEFAULT_LANE_HALF_WIDTH, holeWorldPosition, cameraFraming, defaultAimAngle };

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
// DoubleSide -- the corner-infill triangle fan's winding isn't hand-
// verified per bend angle (same pragmatic call this file's ramp/terrain
// grids already make for hand-built geometry).
const CORNER_PATCH_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x529840, roughness: 0.9, side: THREE.DoubleSide });
const WALL_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WOOD_RAIL, roughness: 0.8 });
const CUP_SURROUND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.CUP_SURROUND_GREEN, roughness: 0.85 });
const CUP_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.CUP_WHITE, roughness: 0.5 });
const POLE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.FLAGPOLE_WHITE, roughness: 0.4, metalness: 0.3 });
const FLAG_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.FLAG_RED, roughness: 0.6 });
const TEE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.TEE_GREEN, roughness: 0.85 });

export const WALL_HEIGHT = 0.1;
// Hills/slope segments only -- a real, confirmed bug found via a launch
// sweep (the same technique as tests/physics/trajectoryAudit.test.ts,
// just checking "does the ball ever leave the course" instead of
// "unexplained velocity spikes"): even at the terrain's ORIGINAL default
// amplitude (0.07, before any of this pass's "bigger hills" changes), a
// full-power (8 m/s) shot at the right angle could ride a crest and
// launch high enough to clear the ordinary WALL_HEIGHT (0.1) entirely --
// terrain.ts's buildHillySegment already tracks each wall piece's own
// base to the LOCAL terrain height, but that's still only WALL_HEIGHT
// tall above wherever the ball actually leaves the ground, not enough
// once the launch itself gets big enough. Verified directly: 0.1 still
// leaked at every amplitude tried (including the original 0.07); 0.2
// still leaked once; 0.3 cleared a full speed/heading sweep with zero
// leaks. Only affects hills/slope segments' own walls -- every flat
// segment's wall (including this hole's own tee/cup segments) is
// unaffected.
export const HILLY_WALL_HEIGHT = 0.3;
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

/** Builds ONE combined trimesh floor spanning every segment of a hole
 * whose segments are all flat and share the exact same heading -- see
 * this function's own call site in buildHole for the condition. Separate
 * per-segment box floors are the right default everywhere else (a bend
 * needs its own per-side wall/corner-infill treatment regardless), but a
 * long STRAIGHT run of differently-WIDTH segments (Balancing Act's
 * start -> narrow -> checkpoint -> narrow -> end) exposed a real,
 * confirmed Rapier contact-generation artifact: a ball that's rolled far
 * enough to have built up real spin can, on crossing from one box
 * collider to a separate touching one at a real width change, get a
 * spurious vertical pop -- confirmed via direct experiment NOT explained
 * by (and not fixed by) the prediction-margin fix already applied
 * globally (physics.ts's createWorld), CCD, or even putting both
 * colliders on ONE shared rigid body instead of two -- all three tested
 * directly, none of them changed it at all. Confirmed instead to be tied
 * to how far the ball had already rolled before reaching the seam (a
 * resonant, history-dependent effect: some travel distances triggered a
 * ~1 m/s spike, neighboring ones didn't, with no monotonic pattern), not
 * a simple geometry bug a threshold or an exclusion zone could safely
 * paper over. A single trimesh spanning the whole stepped run removes
 * the seam itself rather than trying to out-tune around it -- verified
 * directly (a standalone repro at the real geometry) to bring the
 * worst-case spike from ~0.98 m/s down to ~0.32 m/s, comfortably under
 * this game's own "sane single-step vy jump" bound (0.6, see
 * tests/physics/trajectoryAudit.test.ts). A flat (zero-thickness)
 * top-surface mesh is enough -- a trimesh collider doesn't need volume,
 * and the ball only ever approaches this floor from above. */
function buildStraightMultiWidthFloor(
  world: RAPIER.World,
  scene: THREE.Scene,
  material: THREE.Material,
  segments: HoleSegment[],
  waypoints: [number, number][],
): CleanupHandle[] {
  const rad = THREE.MathUtils.degToRad(segments[0].angleDeg);
  const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
  const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];

  const vertices: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    // Same tee/cup-only padding as the normal per-segment box floor.
    const padStart = i === 0 ? 0.15 : 0;
    const padEnd = i === segments.length - 1 ? 0.15 : 0;
    const segStart: [number, number] = [a[0] - forward[0] * padStart, a[1] - forward[1] * padStart];
    const segEnd: [number, number] = [b[0] + forward[0] * padEnd, b[1] + forward[1] * padEnd];
    const hw = seg.laneHalfWidth;
    const base = vertices.length / 3;
    const corners: [number, number][] = [
      [segStart[0] + perp[0] * hw, segStart[1] + perp[1] * hw],
      [segEnd[0] + perp[0] * hw, segEnd[1] + perp[1] * hw],
      [segEnd[0] - perp[0] * hw, segEnd[1] - perp[1] * hw],
      [segStart[0] - perp[0] * hw, segStart[1] - perp[1] * hw],
    ];
    for (const [x, z] of corners) vertices.push(x, FAIRWAY_TOP_Y, z);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const colliderDesc = RAPIER.ColliderDesc.trimesh(new Float32Array(vertices), new Uint32Array(indices))
    .setFriction(0.3).setRestitution(0.1).setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
  world.createCollider(colliderDesc, body);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  // DoubleSide -- hand-built geometry, not worth hand-verifying winding
  // against (same pragmatic call this file's corner-fan/the ramp/hill
  // grids already make for the identical reason). A clone, not the
  // shared module-level FAIRWAY_MATERIAL itself, so every OTHER hole's
  // ordinary single-sided fairway boxes aren't silently flipped too.
  const meshMaterial = (material as THREE.MeshStandardMaterial).clone();
  meshMaterial.side = THREE.DoubleSide;
  const mesh = new THREE.Mesh(geometry, meshMaterial);
  mesh.receiveShadow = true;
  scene.add(mesh);

  return [{ body, mesh }];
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

  // Scope constraint (see terrain.ts): hills/slope terrain is only ever
  // built on an interior segment. The tee (segment 0's start) and the cup
  // (the last segment's end) always sit on a flat segment, so
  // BALL_SPAWN_Y/sink detection/every other "the fairway top is flat"
  // assumption elsewhere stays correct without special-casing them.
  const firstTerrain = hole.segments[0]?.terrain;
  const lastTerrain = hole.segments[hole.segments.length - 1]?.terrain;
  if (firstTerrain === 'hills' || firstTerrain === 'slope' || lastTerrain === 'hills' || lastTerrain === 'slope') {
    throw new Error(`${hole.name}: hills/slope terrain is only valid on an interior segment, not the tee or cup segment`);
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

  // A hole whose segments are ALL flat and share the exact same heading
  // (Rolling Hills and Balancing Act both require this already -- see
  // tests/unit/coursePath.test.ts's "deliberately straight" regression
  // test) gets ONE combined trimesh floor instead of the usual one-box-
  // per-segment floor -- see buildStraightMultiWidthFloor's own comment
  // for the real, confirmed Rapier contact-generation bug this exists to
  // route around (a spinning ball crossing from one box collider to a
  // separate touching one, at a real width change, can get a spurious
  // vertical pop that neither the prediction-margin fix nor CCD nor
  // sharing one rigid body across the colliders touched at all). Hills/
  // slope segments (Rolling Hills' own case) keep their existing
  // heightfield collider unchanged either way -- this only replaces the
  // FLAT segments' boxes, and only when literally every segment in the
  // hole is flat (Balancing Act's real case, no heightfield segments at
  // all) does it end up covering the whole floor.
  const mergedFlatFloor = hole.segments.every((s) => !s.terrain || s.terrain === 'flat') &&
    new Set(hole.segments.map((s) => s.angleDeg)).size === 1;
  if (mergedFlatFloor) {
    handles.push(...buildStraightMultiWidthFloor(world, scene, FAIRWAY_MATERIAL, hole.segments, waypoints));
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

    const isHillySegment = seg.terrain === 'hills' || seg.terrain === 'slope';
    if (isHillySegment) {
      // `seg.terrainAmplitude` lets one hole's terrain crest higher than
      // the shared default (direct user request: "hole 4 should have
      // bigger heights with the hills... the hills' peak are a bit
      // small") without touching every other hole's already-tuned
      // bumpHeight/slopeHeight -- a scaled closure over the base height
      // function, plus the SAME scale passed through as peakAmplitude so
      // buildHillySegment's own vertex-color tint stays calibrated to
      // the real peak instead of the shared default.
      const baseHeightFn = seg.terrain === 'slope' ? slopeHeight : bumpHeight;
      const amplitude = seg.terrainAmplitude;
      handles.push(
        ...buildHillySegment(
          world, scene, FAIRWAY_MATERIAL, WALL_MATERIAL,
          fairwayCenter, rad, segHalfLength, seg.laneHalfWidth, HILLY_WALL_HEIGHT, wallOpts,
          amplitude !== undefined ? (u: number, v: number) => baseHeightFn(u, v, amplitude) : baseHeightFn,
          amplitude,
        ),
      );
    } else {
      // Top surface at FAIRWAY_TOP_Y (0.003), not flush with the rough
      // ground plane's y=0 -- see geometry.ts's FAIRWAY_TOP_Y for why
      // (z-fighting against the always-present rough ground).
      //
      // A real, confirmed bug fixed here, found by an automated physics
      // audit (rolling a real ball through every hole and flagging any
      // unexplained velocity spike -- see tests/physics/trajectoryAudit.
      // test.ts), not a guess: this restitution (0.1) never actually
      // applied on its own, the exact same missing-combine-rule bug
      // already fixed on the ramp and the hills/slope heightfield --
      // Rapier's default Average combine rule pulled it up to
      // (0.7+0.1)/2=0.4 against the ball. On plain flat ground that's
      // rarely visible (nothing to bounce off), but the audit caught a
      // real spike at hole 8's pad-to-beam width transition, where two
      // adjacent fairway boxes of different widths meet -- the same class
      // of "two nearly-coincident static colliders, ambiguous contact"
      // issue as the corner-fan bug, just subtler. Min forces this
      // collider's own low restitution to win outright, same fix, same
      // reasoning, now applied everywhere a ball actually rolls, not just
      // the two spots a screenshot happened to catch it.
      // Skipped when mergedFlatFloor already built one combined trimesh
      // covering every flat segment's floor -- see this loop's own
      // preamble and buildStraightMultiWidthFloor for why.
      if (!mergedFlatFloor) {
        handles.push(
          addStaticBox(
            world, scene, FAIRWAY_MATERIAL, [segHalfLength, FAIRWAY_HALF_HEIGHT, seg.laneHalfWidth],
            [fairwayCenter[0], FAIRWAY_TOP_Y - FAIRWAY_HALF_HEIGHT, fairwayCenter[1]], segQuat,
            { friction: 0.3, restitution: 0.1, restitutionCombineRule: RAPIER.CoefficientCombineRule.Min },
          ),
        );
      }
    }

    // A real, confirmed bug fixed here (found via direct raycast
    // identification, not a guess, after multiple earlier fixes aimed at
    // the CORNER/bridge pieces failed to explain a persistent "stub"
    // report): this ran completely unconditionally, regardless of the
    // isHillySegment branch above -- so a hills/slope segment got BOTH
    // its own correct, terrain-following walls (buildHillySegment's own
    // ribbon, built above) AND a second, completely separate, ordinary
    // FLAT wall pair right on top of it (segHalfLength long, WALL_HEIGHT
    // tall, positioned by this segment's own plain 2D perp -- no terrain
    // awareness at all). Two real, independent wall systems occupying the
    // same footprint the whole length of every hills/slope segment, not
    // just at its two corners -- confirmed directly: a raycast at the
    // exact pixel of a still-unexplained "stub" (after the corner-bridge
    // AND terrain-ribbon fixes had already landed) hit a `Y=0.05`,
    // `1.2m`-long ordinary box sitting mid-segment, nowhere near either
    // corner. Skipped for hills/slope segments now -- buildHillySegment's
    // own walls are the only ones that segment should ever get.
    if (hasWallsHere && !isHillySegment) {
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
  // on both sides of the bend (both in the floor and in the walls) -- a
  // mitered corner, not a hand-wave: a floor patch covering exactly that
  // wedge, plus a connecting wall box where a real gap opens up, whatever
  // the bend angle actually is.
  //
  // A real, confirmed bug fixed here: the floor patch used to be a single
  // axis-aligned SQUARE (half-width = max(laneHalfWidth) + pad) centered
  // on the waypoint. A square doesn't hug an angled lane's own straight
  // edges -- at a bend, its own corners stick out past wherever the real
  // (angled) walls actually are, confirmed directly from user feedback
  // ("excess green platform visible OUTSIDE of the brown barriers").
  // Fixed by replacing it with a small triangle FAN per side of the bend
  // (waypoint -> p1 -> [miter ->] p2, the exact same points the wall-
  // bridge logic below already computes) -- this exactly fills each
  // side's real wedge and can never extend past the actual wall line,
  // at any bend angle, because it's built from the same points the walls
  // themselves are anchored to.
  const addCornerFloorFan = (points: [number, number][], skipCollider: boolean) => {
    if (points.length < 3) return;
    // Two real, confirmed bugs fixed here, both traced to the SAME root
    // cause: the collider used to be an AXIS-ALIGNED BOUNDING BOX built
    // via addStaticBox, sized to the fan's own extent PLUS a margin --
    // meaningfully larger than the actual wedge-shaped gap it exists to
    // cover, and overlapping the neighboring segments' own already-solid
    // fairway boxes near the waypoint (both flat, same height -- two
    // coincident static colliders occupying the same space is a known
    // real source of unstable contact resolution, not just a wasted
    // collider). Confirmed directly from a user screenshot + report: a
    // visible square-shaped shadow sitting ON the fairway at hole 7's
    // corner (nowhere near a wall), and the ball spiking when it touches
    // that exact square. Two separate mistakes stacked there:
    // 1. addStaticBox always builds a real THREE.Mesh and unconditionally
    //    sets castShadow=true on it, regardless of the material passed in
    //    -- INVISIBLE_MATERIAL (`visible: false`) hides the mesh's own
    //    surface from the color/beauty pass, but does NOT exempt it from
    //    the shadow-map pass, so this "invisible" box was still casting a
    //    very much visible shadow. Fixed by not creating any THREE.Mesh
    //    for this collider at all (a plain Rapier body+collider, no
    //    addStaticBox call) -- the fan's own separate visual triangle
    //    mesh below already provides everything that needs to be seen.
    // 2. The bounding box was genuinely larger than the wedge and
    //    overlapped existing flat coverage unnecessarily. Fixed by using
    //    a convex hull built from the EXACT fan points (extruded through
    //    a thin Y slab) instead of their bounding box -- the tightest
    //    collider that actually matches the visible shape, touching
    //    existing coverage only at the shared vertices instead of
    //    padding out across it.
    if (skipCollider) {
      // no-op -- the visible triangle fan below still gets built. Also
      // skipped whenever a neighbor is hills/slope terrain -- that
      // segment's own heightfield collider (a ROTATED shape, see
      // terrain.ts's buildHillySegment) already provides real floor
      // coverage flush to its own boundary (bumpHeight/slopeHeight both
      // taper to exactly 0 there), so an additional collider here would
      // only reintroduce the exact two-colliders-one-contact ambiguity
      // this fix exists to remove -- confirmed on The Chicane's new
      // slope segment ("the ball spikes up and out to the side").
    } else {
      const hullVerts: number[] = [];
      for (const p of points) {
        hullVerts.push(p[0], FAIRWAY_TOP_Y - 0.01, p[1]);
        hullVerts.push(p[0], FAIRWAY_TOP_Y, p[1]);
      }
      const cornerBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      const cornerCollider = RAPIER.ColliderDesc.convexHull(new Float32Array(hullVerts));
      if (cornerCollider) {
        cornerCollider.setFriction(0.3).setRestitution(0.1).setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
        world.createCollider(cornerCollider, cornerBody);
        handles.push({ body: cornerBody, mesh: new THREE.Object3D() }); // no visual mesh -- see comment above
      }
    }

    // The VISIBLE floor is a real triangle fan from points[0] (the
    // waypoint), not the bounding box -- DoubleSide since winding isn't
    // hand-verified per bend angle (same pragmatic call this file's ramp/
    // terrain grids already make for hand-built geometry).
    const positions: number[] = [];
    for (const p of points) positions.push(p[0], FAIRWAY_TOP_Y, p[1]);
    const indices: number[] = [];
    for (let k = 1; k < points.length - 1; k++) indices.push(0, k, k + 1);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, CORNER_PATCH_MATERIAL);
    mesh.receiveShadow = true;
    scene.add(mesh);
    handles.push({ mesh });
  };

  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    // See addCornerFloorFan's own comment -- a hills/slope neighbor's
    // real collider is a rotated heightfield already flush to this exact
    // boundary, so this join's own bounding-box collider isn't just
    // unneeded there, it's a real conflict risk.
    const neighborIsSloped = prevSeg.terrain === 'hills' || prevSeg.terrain === 'slope' ||
      nextSeg.terrain === 'hills' || nextSeg.terrain === 'slope';

    // A collinear join (Rolling Hills' and The Finale's flat-to-hills
    // transitions, both segments at the exact same angleDeg) needs no
    // patch at all -- the two segments' own rectangles already meet
    // flush with no gap, there's no bend here, just a terrain change.
    if (prevSeg.angleDeg === nextSeg.angleDeg) continue;

    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
    const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const hasWallsBothSides = prevSeg.walls !== false && nextSeg.walls !== false;

    for (const side of [1, -1]) {
        const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
        const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
        const gapLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
        if (gapLen < 0.005) { addCornerFloorFan([wp, p1, p2], neighborIsSloped); continue; } // straight continuation -- nothing to bridge, still needs its own tiny floor fan

        // A real mitered corner (each wall segment continuing in ITS OWN
        // segment's own direction up to where the two would actually
        // meet), not one flat diagonal chamfer -- confirmed from a user
        // screenshot that a single diagonal box across a sharp turn
        // (hole 7's ~88 degrees) read as a stray notch rather than a
        // clean corner. The miter point is the intersection of the two
        // walls' own infinite lines (standard 2D line-line intersection).
        //
        // `side` visits BOTH edges of the bend every time through this
        // loop -- the OUTER edge (a real gap opens up there; the miter
        // point genuinely sits further along each wall's own forward
        // direction, t1 > 0) and the INNER edge (the lane pinches; the
        // two wall lines cross practically at the waypoint itself, or
        // BEHIND it -- t1 < 0). Two real, confirmed bugs here, found by
        // literally coloring each bridge piece a distinct debug color and
        // screenshotting the result rather than guessing further:
        //
        // 1. The old code only sanity-checked the candidate's DISTANCE
        //    from the waypoint, never the SIGN of t1, so a negative-t1
        //    "miter" (a point BEHIND where segment i's own wall starts)
        //    still passed the distance check and got built -- a wall
        //    cutting backward instead of forward. Fixed by only trusting
        //    a miter when t1 > 0.
        // 2. Rejecting the bad miter isn't enough on its own -- the
        //    fallback (a single direct bridge straight from p1 to p2)
        //    is ALSO wrong for the inner side: hand-verified on hole 7's
        //    real 0deg->88deg turn that p1/p2 are a real 0.68m apart
        //    there, and a straight line between them cuts diagonally
        //    across the middle of the playable fairway, not around its
        //    edge -- exactly the crossing "X" artifact confirmed from a
        //    user screenshot (and confirmed a second time by coloring
        //    this exact piece cyan and watching it slice through the
        //    green in a fresh screenshot).
        //
        // The floor fan below always covers p1/waypoint/p2 (and the
        // miter point too, when there is one) directly -- built from
        // these exact same points, so it can never extend past them,
        // unlike the old fixed-size square. The inner side needs no
        // bridge WALL at all (see below), but it still gets its own
        // small floor fan here so the pinch itself has solid ground.
        const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
        let miter: [number, number] | null = null;
        let isInnerEdge = false;
        if (Math.abs(d) > 1e-4) {
          const t1 = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
          if (t1 > 1e-4) {
            const candidate: [number, number] = [p1[0] + prevForward[0] * t1, p1[1] + prevForward[1] * t1];
            if (Math.hypot(candidate[0] - wp[0], candidate[1] - wp[1]) < 2) miter = candidate;
          } else {
            isInnerEdge = true;
          }
        }
        // A real, confirmed second bug found by the automated trajectory
        // audit, distinct from the one neighborIsSloped originally fixed:
        // that fix is only safe when the join has NO real wedge (the
        // gapLen<0.005 case just above, where p1 and p2 are already
        // touching and the heightfield's own u=+1/u=-1 boundary -- a
        // straight line PERPENDICULAR to the shared forward direction --
        // really does sit flush against it). A genuine bend's wedge is a
        // real 2D area reaching forward into the NEXT segment's own
        // angled territory, which the heightfield (a finite grid that
        // simply stops at its own straight edge) was never going to cover
        // no matter how "flush" that one edge is -- confirmed directly by
        // tracing The Finale's own hills-to-bend join (waypoint 2, hills
        // segment into the -32deg turn): the ball's Y went slightly
        // negative right at the outer wedge (embedding into a real,
        // uncovered gap) before an unexplained lateral kick. Skipping the
        // collider there was never actually safe, just untested for this
        // specific combination (a sloped segment immediately before a
        // BEND, not a straight continuation) -- The Chicane's original
        // "ball spikes sideways" bug that motivated the skip in the first
        // place is now understood to have really been the separate
        // double-contact prediction-margin bug (see physics.ts's
        // createWorld), fixed at its actual source, so this wedge no
        // longer needs to go uncovered to avoid it.
        addCornerFloorFan(miter ? [wp, p1, miter, p2] : [wp, p1, p2], false);

        if (!hasWallsBothSides) continue; // no walls on this hole's join -- floor fan above still built, nothing more to do

        // A real, confirmed bug fixed here (found from a screenshot): this
        // always built at the flat WALL_HEIGHT (0.1), even when bridging
        // a corner next to a hills/slope segment, whose OWN walls are
        // built at the much taller HILLY_WALL_HEIGHT (0.3, see terrain.ts's
        // buildHillySegment) -- a short, stubby, flat-topped box sitting
        // right where a tall terrain-following wall curves down to meet
        // it, reading as a stray extra block rather than a continuous
        // wall (confirmed directly: a collider dump at the exact corner
        // showed the bridge piece's own half-height at 0.05, y-centered
        // at 0.05, right next to slope wall pieces half-height 0.15,
        // y-centered up to 0.214 -- a real, not imagined, height
        // mismatch). Matching neighborIsSloped's own height here is what
        // the corner actually needs to read as one continuous barrier.
        const bridgeHeight = neighborIsSloped ? HILLY_WALL_HEIGHT : WALL_HEIGHT;
        // A real, confirmed bug fixed here (found from a screenshot, after
        // the height-mismatch fix above already landed): even with the
        // right height, this was still a full THREE.BoxGeometry -- a real
        // 3D block with 6 hard-edged, independently flat-shaded faces.
        // Sitting right where terrain.ts's own wall is now a single smooth
        // ribbon mesh (see buildHillySegment's own history -- the exact
        // same "stub" complaint, fixed there by replacing many small boxes
        // with one smooth strip), this lone box's own sharp face-to-face
        // edges read as a stray "+"/cross shape against its now-smooth
        // neighbor, confirmed directly from a follow-up screenshot at
        // this exact corner.
        //
        // A SECOND real, confirmed bug fixed here (found from a LATER
        // screenshot, on Bank Shot -- a hole with NO hills/slope segment
        // anywhere near it): the ribbon fix above only ever needed to run
        // next to a smooth terrain wall, but it was applied unconditionally
        // to every bridge, including ordinary flat-to-flat bends with no
        // smooth neighbor to match at all. A ribbon (outer face + top cap
        // + two end caps -- deliberately no inner face, no bottom face,
        // since the ball/camera only ever approach a wall from its lane
        // side) is inherently more fragile than a solid box: it's only
        // guaranteed opaque from the angles its hand-picked faces actually
        // cover, and a top-down-ish camera looking slightly past the top
        // cap's own edge can see clean through to the fairway behind it --
        // confirmed directly by raycasting the exact circled pixels on
        // Bank Shot's real 30deg bend and finding the ribbon mesh really
        // is there, just not covering every angle a solid box would have.
        // Solid boxes are the oldest, most exercised pattern in this
        // whole codebase (addStaticBox, used everywhere else) for exactly
        // this reason -- guaranteed opaque from every angle, no hand-
        // picked face list to get wrong. Now used for the ordinary case
        // (no smooth neighbor to match), with the ribbon reserved for the
        // one case it was actually built for.
        const bridgeSegment = (a: [number, number], b: [number, number]) => {
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len < 0.005) return;
          const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
          const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const halfLen = len / 2 + WALL_THICKNESS;

          if (!neighborIsSloped) {
            handles.push(
              addStaticBox(
                world, scene, WALL_MATERIAL, [halfLen, bridgeHeight / 2, WALL_THICKNESS],
                [mid[0], bridgeHeight / 2, mid[1]], yawQuaternion(ang), wallOpts,
              ),
            );
            return;
          }

          const body = addStaticBoxColliderOnly(
            world, [halfLen, bridgeHeight / 2, WALL_THICKNESS],
            [mid[0], bridgeHeight / 2, mid[1]], yawQuaternion(ang), wallOpts,
          );
          handles.push({ body, mesh: new THREE.Object3D() });

          const dir: [number, number] = [Math.cos(ang), Math.sin(ang)];
          const perp: [number, number] = [-Math.sin(ang), Math.cos(ang)];
          const positions: number[] = [];
          const indices: number[] = [];
          for (const t of [-halfLen, halfLen]) {
            const cx = mid[0] + dir[0] * t, cz = mid[1] + dir[1] * t;
            const ox = cx + perp[0] * WALL_THICKNESS, oz = cz + perp[1] * WALL_THICKNESS;
            const ix = cx - perp[0] * WALL_THICKNESS, iz = cz - perp[1] * WALL_THICKNESS;
            positions.push(ox, 0, oz, ox, bridgeHeight, oz, ix, bridgeHeight, iz, ix, 0, iz);
          }
          indices.push(0, 4, 1, 1, 4, 5); // outer face
          indices.push(1, 5, 2, 2, 5, 6); // top cap
          indices.push(3, 1, 0, 3, 2, 1); // near-end cap (t=-halfLen)
          indices.push(4, 5, 7, 5, 6, 7); // far-end cap (t=+halfLen)
          const bridgeGeometry = new THREE.BufferGeometry();
          bridgeGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
          bridgeGeometry.setIndex(indices);
          bridgeGeometry.computeVertexNormals();
          const bridgeMaterial = (WALL_MATERIAL as THREE.MeshStandardMaterial).clone();
          bridgeMaterial.side = THREE.DoubleSide;
          const bridgeMesh = new THREE.Mesh(bridgeGeometry, bridgeMaterial);
          bridgeMesh.castShadow = true;
          bridgeMesh.receiveShadow = true;
          scene.add(bridgeMesh);
          handles.push({ mesh: bridgeMesh });
        };

        if (miter) {
          bridgeSegment(p1, miter);
          bridgeSegment(miter, p2);
        } else if (!isInnerEdge) {
          bridgeSegment(p1, p2); // near-parallel fallback -- p1/p2 already close together here
        } else {
          // A real, confirmed bug found by the automated trajectory audit
          // (specifically a NEW check added to it: does a launched ball
          // ever actually leave the course, not just move smoothly --
          // the existing velocity-spike audit couldn't catch this at all,
          // since rolling through an open gap and off the map produces no
          // spike or kick to flag): "no bridge on the inner edge" is only
          // safe when p1/p2 are genuinely close together (hole 7's real
          // 88deg turn -- t1 deeply negative, p1/p2 a real 0.68m apart,
          // but that whole chord sits well INSIDE the playable lane, so
          // building it there would wall off rollable fairway, the
          // original bug this whole no-inner-wall rule exists to avoid).
          // The Finale's hills-to-bend join (a moderate 32deg turn
          // *combined* with a real width change, 0.55->0.45) is a
          // DIFFERENT shape entirely: t1 is negative (isInnerEdge), but
          // p1/p2 are still a real 0.29m apart, and that chord sits right
          // at the lane's own edge, not cutting into it -- confirmed by
          // an OOB sweep (ball launched at a range of speeds/headings)
          // showing it rolling straight through this exact "safe by the
          // old rule" gap and off the course entirely. The sign of t1
          // alone doesn't distinguish "chord cuts into the lane" (unsafe)
          // from "chord merely closes an outer-ish gap" (safe, needed) --
          // this measures it directly: the chord's own perpendicular
          // distance from the waypoint itself, as a FRACTION of the
          // narrower segment's own half-width. A first version of this
          // fix used a flat 0.05 margin (any chord within 0.05 of the
          // half-width got a wall) -- wrong, confirmed directly from a
          // user screenshot: it also fired on The Chicane's two ordinary,
          // equal-width bends (distance 0.388/0.395 against a 0.42
          // half-width), building a real wall angled across the corner
          // that stood up out of the fairway as a visible spike, not the
          // clean boundary this was supposed to produce. The actual
          // distinguishing case, worked out from BOTH real examples: for
          // two EQUAL-width segments, this distance is exactly
          // `halfWidth * cos(bendAngle / 2)` -- it shrinks smoothly and
          // substantially with any real bend angle (Chicane's ~45deg/
          // 40deg turns land at cos(22.5deg)=0.924 and cos(20deg)=0.940
          // of the half-width -- a genuine, if moderate, angular pinch,
          // exactly the case this whole no-inner-wall rule exists for).
          // The Finale's join is a DIFFERENT shape entirely: a width
          // CHANGE (0.55 -> 0.45) dominates the geometry so completely
          // that the distance comes out at 0.449 against a 0.45 half-
          // width -- essentially touching it, a near-parallel width step
          // wearing a bend's clothing, not a real angular pinch. A tight
          // ratio threshold (>=99% of the half-width) catches exactly
          // that near-exact case and nothing looser: Finale clears it
          // (0.449/0.45 = 99.8%), Chicane's real bends don't (92.4%,
          // 94.0%), hole 7's real 88deg turn doesn't either (0.352/0.48 =
          // 73%, unchanged from before this fix existed at all).
          const chordDir = [p2[0] - p1[0], p2[1] - p1[1]];
          const chordLen = Math.hypot(chordDir[0], chordDir[1]);
          if (chordLen > 1e-6) {
            const chordNormal = [-chordDir[1] / chordLen, chordDir[0] / chordLen];
            const wpFromP1 = [wp[0] - p1[0], wp[1] - p1[1]];
            const distFromWp = Math.abs(wpFromP1[0] * chordNormal[0] + wpFromP1[1] * chordNormal[1]);
            const minHalfWidth = Math.min(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth);
            const SAFE_RATIO = 0.99;
            if (distFromWp >= minHalfWidth * SAFE_RATIO) {
              bridgeSegment(p1, p2);
            }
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
    // Every segment's own real lane footprint, for the WHOLE hole -- see
    // scenery.ts's spawnScenery for why each per-segment scatter call
    // needs to check against ALL of these, not just its own segment.
    const allLaneRects: LaneRect[] = hole.segments.map((seg, i) => {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
      return {
        center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
        dir: [Math.cos(rad), Math.sin(rad)],
        halfLen: seg.length / 2 + 0.2,
        halfWidth: seg.laneHalfWidth + 0.1,
      };
    });
    for (let i = 0; i < hole.segments.length; i++) {
      const seg = hole.segments[i];
      handles.push(...spawnScenery(world, scene, waypoints[i], waypoints[i + 1], seg.laneHalfWidth, false, allLaneRects));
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
    if (handle.kinematicUpdater) unregisterKinematicUpdater(handle.kinematicUpdater);
    scene.remove(handle.mesh);
  }
}

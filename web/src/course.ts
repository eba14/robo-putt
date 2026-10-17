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
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import * as ClipperLibNS from 'clipper-lib';
// clipper-lib is a plain CommonJS module (`module.exports = ClipperLib`),
// same real CJS/ESM interop inconsistency this file hit with its previous
// geometry library (polygon-clipping, now fully replaced by this one --
// see PLAN.md-style history in this file's own corner-bridge comments):
// Vitest's own transform flattens the namespace import directly, but
// plain Node ESM (and vite-node, used by scripts/geometry-overlap-
// audit.mjs) wraps the whole CJS exports object under a synthetic
// `.default` instead, leaving the bare namespace's own members
// undefined. Checking for `.default` at runtime and falling back to the
// namespace itself works correctly under both, instead of picking one
// and breaking the other -- confirmed directly against all three
// runtimes this file is actually exercised under (tsc, vitest, vite-
// node) before relying on it here.
const ClipperLib: typeof ClipperLibNS = (ClipperLibNS as unknown as { default?: typeof ClipperLibNS }).default ?? ClipperLibNS;

// Why Clipper, replacing polygon-clipping: the recurring bug class in
// this file's history was never really about which boolean-ops library
// did the UNION -- polygon-clipping's union was always solid -- it was
// that connecting two pieces at a bend required US to hand-derive how
// far each piece needs to reach (requiredWallReach/requiredFloorReach,
// now deleted), and every one of this session's real bugs traced back to
// that derivation being wrong in some new way for some new angle/width
// combination. Clipper ships a dedicated PATH-OFFSETTING operation
// (ClipperOffset, used for exactly this in CAD/CNC software) with a real
// miter join and a built-in miter-limit safety cap -- feed it a path
// through the actual waypoints and it computes the correct reach itself,
// for any angle, instead of us deriving it by hand. Proven out first in
// an isolated spike against this game's three real bend angles (Bank
// Shot 30deg, The Dogleg 88deg, Island Green 100deg) before being wired
// in here. The one piece Clipper does NOT remove: a bridge piece still
// needs genuine AREA overlap with its neighbor to merge in the union,
// not just a touching boundary -- confirmed directly in that same spike
// (a naive bridge came back as its own disjoint polygon) -- so a small,
// fixed, non-tuned overlap margin is still used in a few places below,
// same "a touch isn't an overlap" lesson as this file's very first
// polygon-union attempt, just no longer entangled with the corner TRIG,
// which is Clipper's job now.
const CLIPPER_SCALE = 1e6; // Clipper requires integer coordinates; this file works in meters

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

export function buildHole(
  world: RAPIER.World,
  scene: THREE.Scene,
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): BuiltHole {
  const handles: CleanupHandle[] = [];
  const hazardZones: SandZone[] = [];
  const wallOpts = { friction: WALL_FRICTION, restitution: WALL_RESTITUTION };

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

  // A real, architectural fix (direct user request after the per-corner
  // patching approach below -- union just the TWO pieces meeting at each
  // bend, with a hand-computed "how far should these reach" number --
  // kept failing in new ways: an overlap/gap bug, then a rough-ground
  // gap, then a real physics spike, then a visibly disconnected floating
  // wall fragment on the bend's inner/pinching side, where a too-small
  // computed reach left the two pieces not actually overlapping, so
  // polygon-clipping's own union legitimately returned TWO separate
  // shapes instead of one, and the smaller one rendered as a stray
  // plank). Every one of those was the same root problem from a
  // different angle: *some* hand-picked reach/margin number, decided per
  // corner, per piece. Removed entirely -- every flat segment's own
  // fairway/wall rectangle is now collected at its own true, UNEXTENDED
  // size (rectRing/addPolygonFloor/addPolygonWall, defined just below),
  // and the WHOLE hole's worth of them is unioned in one or two calls
  // after the per-segment loop finishes. Adjacent segments already share
  // exact endpoints by construction (walkSegments), so their rectangles
  // naturally overlap near every corner on their own -- there is no
  // "reach" left to compute, and therefore none left to get wrong.
  // Subsumes the old mergedFlatFloor/buildStraightMultiWidthFloor special
  // case too (that was solving the identical "two touching colliders"
  // problem for same-angle width changes specifically -- this is a
  // strict generalization of it to ANY angle, not just zero).
  const flatFairwayPaths: ClipperLib.Path[] = [];
  const flatWallPaths: ClipperLib.Path[] = [];

  const toClipperPath = (pts: [number, number][]): ClipperLib.Path =>
    pts.map(([x, z]) => ({ X: Math.round(x * CLIPPER_SCALE), Y: Math.round(z * CLIPPER_SCALE) }));
  const fromClipperPath = (path: ClipperLib.Path): [number, number][] =>
    path.map((p) => [p.X / CLIPPER_SCALE, p.Y / CLIPPER_SCALE]);

  // A plain rectangle, symmetric about `center` -- used for every
  // segment's own un-extended floor footprint and for the cup-end cap
  // wall. No Clipper offset call needed for a plain rectangle like this
  // (that machinery earns its keep at corners, not here); same direct
  // corner math this file always used, just emitted as a Clipper Path.
  const rectPath = (
    center: [number, number], angRad: number, halfLen: number, offset: number, halfWidth: number,
  ): ClipperLib.Path => {
    const fx = Math.cos(angRad), fz = Math.sin(angRad);
    const px = -fz, pz = fx;
    const ox = center[0] + px * offset, oz = center[1] + pz * offset;
    return toClipperPath([
      [ox - fx * halfLen - px * halfWidth, oz - fz * halfLen - pz * halfWidth],
      [ox + fx * halfLen - px * halfWidth, oz + fz * halfLen - pz * halfWidth],
      [ox + fx * halfLen + px * halfWidth, oz + fz * halfLen + pz * halfWidth],
      [ox - fx * halfLen + px * halfWidth, oz - fz * halfLen + pz * halfWidth],
    ]);
  };

  // Same shape, but anchored at two explicit endpoints with independent
  // back/forward extension -- used for each segment's own wall rail
  // (extend=0, anchored at the padded tee/cup endpoints) and, extended,
  // for the floor's corner bridge below.
  const wallPath = (
    a: [number, number], b: [number, number], angRad: number,
    extendBack: number, extendForward: number, offset: number, thickness: number,
  ): ClipperLib.Path => {
    const fx = Math.cos(angRad), fz = Math.sin(angRad);
    const px = -fz, pz = fx;
    const sx = a[0] - fx * extendBack + px * offset, sz = a[1] - fz * extendBack + pz * offset;
    const ex = b[0] + fx * extendForward + px * offset, ez = b[1] + fz * extendForward + pz * offset;
    return toClipperPath([
      [sx - px * thickness, sz - pz * thickness],
      [ex - px * thickness, ez - pz * thickness],
      [ex + px * thickness, ez + pz * thickness],
      [sx + px * thickness, sz + pz * thickness],
    ]);
  };

  // Offsets an OPEN polyline (2+ points, in meters) by `delta` meters,
  // using Clipper's own join math at every interior vertex -- this is
  // the actual replacement for the old hand-derived requiredWallReach/
  // requiredFloorReach: instead of computing "how far must this reach"
  // ourselves, we hand Clipper the real path through the real waypoints
  // and let its ClipperOffset (the same operation CAD/CNC tooling uses
  // to thicken a cut path) compute the correct miter itself, for any
  // angle, with a built-in miter-limit safety cap so a near-straight
  // join can never blow up into a runaway spike.
  const offsetOpenPath = (
    pts: [number, number][], delta: number, joinType: ClipperLib.JoinType,
    endType: ClipperLib.EndType = ClipperLib.EndType.etOpenButt,
  ): ClipperLib.Paths => {
    // A real, confirmed bug: arcTolerance (this constructor's 2nd arg,
    // only used when a miter is beveled because it exceeds miterLimit)
    // was 0.25 * CLIPPER_SCALE -- 0.25 METERS, not the small fraction a
    // generic Clipper example's literal "0.25" assumes, since every
    // other distance in this file is pre-multiplied by CLIPPER_SCALE to
    // go from meters to Clipper's own integer space. On a course where
    // real features are 0.025-0.5m, a quarter-meter tolerance is wildly
    // coarse. Found by chasing a real, measured sliver triangle (area
    // 0.00046 for a 0.226m edge) that neither CleanPolygons nor Lighten
    // explained -- this was the actual source: a beveled miter discretized
    // far too coarsely, producing exactly the few extra near-collinear
    // vertices that then earcut turned into a sliver.
    const co = new ClipperLib.ClipperOffset(2, 0.001 * CLIPPER_SCALE);
    co.AddPath(toClipperPath(pts), joinType, endType);
    const solution: ClipperLib.Paths = [];
    co.Execute(solution, delta * CLIPPER_SCALE);
    return solution;
  };

  // Unions a flat array of simple closed paths (already-scaled Clipper
  // Paths) into however many disjoint merged shapes they actually form --
  // e.g. a hole's left rail and right rail, which never touch each
  // other, legitimately come back as two separate paths; addPolygonFloor/
  // addPolygonWall below already handle that (iterate and build every
  // returned path independently), so that's the correct, intended
  // outcome, not an error case.
  const unionPaths = (paths: ClipperLib.Path[]): ClipperLib.Paths => {
    const clipper = new ClipperLib.Clipper();
    for (const p of paths) clipper.AddPath(p, ClipperLib.PolyType.ptSubject, true);
    const solution: ClipperLib.Paths = [];
    clipper.Execute(ClipperLib.ClipType.ctUnion, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    // A real, confirmed bug found by directly inspecting the actual
    // built trimesh's own triangles (not guessed): a union/offset result
    // can carry a short run of near-collinear vertices right where a
    // corner bridge joins (Clipper's own join/arc discretization
    // naturally produces a few of these at a miter), and earcut (THREE.
    // ShapeUtils.triangulateShape, used below) has no obligation to
    // produce a well-shaped triangle from three nearly-collinear points
    // -- it can, and did here, spit out a real sliver (an actual
    // measured case: area 0.00046 for a 0.226m edge, three points that
    // are visually a straight line, each a real 10+cm from the next --
    // not near-duplicates CleanPolygons' own distance-merge would catch;
    // a first attempt using CleanPolygons here confirmed that directly,
    // removing a few true duplicate points elsewhere but leaving this
    // exact sliver untouched). A ball clipping a sliver's near-
    // degenerate, often numerically unstable normal reads as exactly the
    // lateral-kick anomalies the trajectory audit caught on Bank Shot
    // and The Dogleg, right at their own corner bridges. Fixed with the
    // actually-matching Clipper utility -- JS.Lighten drops vertices
    // that deviate from the straight line between their neighbors by
    // less than the given tolerance, regardless of how far apart they
    // are, which is the real shape of this problem.
    return solution.map((path) => ClipperLib.JS.Lighten(path, 0.002 * CLIPPER_SCALE));
  };

  // Do two simple closed paths already share real area, or only touch
  // (or miss entirely)? Used below to skip building a corner bridge on
  // whichever side of a bend doesn't need one at all -- confirmed in an
  // isolated spike (before this was wired in here) that a bend's inner/
  // pinching side usually already has real overlap between the two
  // segments' own un-extended rails with no bridge required, across
  // every real bend angle in this game's roster (30, 88, 100 degrees);
  // only the outer/convex side reliably needs one.
  const pathsAlreadyOverlap = (a: ClipperLib.Path, b: ClipperLib.Path): boolean => unionPaths([a, b]).length === 1;

  // Triangulates every simple path (no holes -- this file's geometry
  // never actually encloses one, since no hole's own layout loops back
  // on itself) via THREE's own earcut-based triangulateShape -- already
  // used elsewhere in this file, no new triangulation code to get wrong
  // -- into one flat mesh at FAIRWAY_TOP_Y, plus a matching trimesh
  // collider.
  const addPolygonFloor = (paths: ClipperLib.Paths) => {
    const vertices: number[] = [];
    const indices: number[] = [];
    for (const path of paths) {
      if (path.length < 3) continue;
      const exterior = fromClipperPath(path).map(([x, z]) => new THREE.Vector2(x, z));
      const tris = THREE.ShapeUtils.triangulateShape(exterior, []);
      const base = vertices.length / 3;
      for (const p of exterior) vertices.push(p.x, FAIRWAY_TOP_Y, p.y);
      for (const [a, b, c] of tris) indices.push(base + a, base + b, base + c);
    }
    if (indices.length === 0) return;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const colliderDesc = RAPIER.ColliderDesc.trimesh(new Float32Array(vertices), new Uint32Array(indices))
      .setFriction(0.3).setRestitution(0.1).setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
    world.createCollider(colliderDesc, body);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices), 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const meshMaterial = (FAIRWAY_MATERIAL as THREE.MeshStandardMaterial).clone();
    meshMaterial.side = THREE.DoubleSide;
    const mesh = new THREE.Mesh(geometry, meshMaterial);
    mesh.receiveShadow = true;
    scene.add(mesh);
    handles.push({ body, mesh });
  };

  // Same idea, extruded from y=0 to y=height instead of flat -- a top
  // cap (triangulated the same way) plus vertical side faces along every
  // edge of every returned path, so the wall is a real, fully enclosed
  // prism -- a strictly more complete shape than the old ribbon's own
  // "outer face + top only" (which worked, but only because its exact
  // visible-face list was hand-picked per camera angle; a genuinely
  // closed prism has no angle it can fail to cover from).
  const addPolygonWall = (paths: ClipperLib.Paths, height: number) => {
    const vertices: number[] = [];
    const indices: number[] = [];
    for (const path of paths) {
      if (path.length < 3) continue;
      const ring2D = fromClipperPath(path);
      const exterior = ring2D.map(([x, z]) => new THREE.Vector2(x, z));
      const tris = THREE.ShapeUtils.triangulateShape(exterior, []);
      let base = vertices.length / 3;
      for (const p of exterior) vertices.push(p.x, height, p.y);
      for (const [a, b, c] of tris) indices.push(base + a, base + b, base + c);
      for (let i = 0; i < ring2D.length; i++) {
        const [x0, z0] = ring2D[i];
        const [x1, z1] = ring2D[(i + 1) % ring2D.length];
        base = vertices.length / 3;
        vertices.push(x0, 0, z0, x1, 0, z1, x1, height, z1, x0, height, z0);
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }
    if (indices.length === 0) return;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const colliderDesc = RAPIER.ColliderDesc.trimesh(new Float32Array(vertices), new Uint32Array(indices))
      .setFriction(wallOpts.friction).setRestitution(wallOpts.restitution);
    world.createCollider(colliderDesc, body);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices), 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const meshMaterial = (WALL_MATERIAL as THREE.MeshStandardMaterial).clone();
    meshMaterial.side = THREE.DoubleSide;
    const mesh = new THREE.Mesh(geometry, meshMaterial);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    handles.push({ body, mesh });
  };

  // --- each segment: fairway + (optional) walls -------------------------
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const segMid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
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
      // Collected into flatFairwayPaths and unioned for the WHOLE hole in
      // one call after this loop -- see this loop's own preamble for why
      // (supersedes a per-segment addStaticBox floor box; adjacent
      // segments' rectangles already share exact endpoints, so the union
      // welds every seam with no extra reach/padding needed).
      flatFairwayPaths.push(rectPath(fairwayCenter, rad, segHalfLength, 0, seg.laneHalfWidth));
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
      // A real, confirmed bug: this used to anchor at the segment's own
      // raw a/b waypoints, NOT the padded fairwayCenter/segHalfLength the
      // floor above uses -- so at the tee's open start and the cup's
      // capped end, the floor reached the true +/-0.15m pad but the side
      // walls stopped 0.15m short of it, leaving a real gap between each
      // side wall's own end and the end-cap wall at the cup (confirmed
      // from a user screenshot circling exactly that corner). Anchored at
      // the same padded endpoints as the floor now, so the two always
      // agree on where the segment "really" starts/ends.
      const padA: [number, number] = [fairwayCenter[0] - forward[0] * segHalfLength, fairwayCenter[1] - forward[1] * segHalfLength];
      const padB: [number, number] = [fairwayCenter[0] + forward[0] * segHalfLength, fairwayCenter[1] + forward[1] * segHalfLength];
      // This segment's own exact, unextended wall footprint -- the
      // precisely-sized bridge pieces that actually close each interior
      // corner are added in a separate pass right after this loop (see
      // its own comment there for why).
      flatWallPaths.push(wallPath(padA, padB, rad, 0, 0, seg.laneHalfWidth, WALL_THICKNESS));
      flatWallPaths.push(wallPath(padA, padB, rad, 0, 0, -seg.laneHalfWidth, WALL_THICKNESS));
    }

    // The far-end cap wall, only on the very last segment (the cup's open
    // "back" gets no cap -- same as the original single-segment design,
    // a ball that overshoots the cup by this much is genuinely out of
    // bounds, see input.ts's OOB_Y handling).
    if (i === hole.segments.length - 1 && hasWallsHere) {
      const farEnd: [number, number] = [b[0] + forward[0] * 0.15, b[1] + forward[1] * 0.15];
      flatWallPaths.push(rectPath(farEnd, rad + Math.PI / 2, seg.laneHalfWidth, 0, WALL_THICKNESS));
    }
  }

  // The lane-edge line for one segment, pushed sideways by `side *
  // laneHalfWidth` -- the line a wall rail for that side actually runs
  // along, before it's thickened into a rail.
  const shiftedSegLine = (segIndex: number, side: number): [[number, number], [number, number]] => {
    const seg = hole.segments[segIndex];
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const px = -Math.sin(rad), pz = Math.cos(rad);
    const off = seg.laneHalfWidth * side;
    const a = waypoints[segIndex], b = waypoints[segIndex + 1];
    return [[a[0] + px * off, a[1] + pz * off], [b[0] + px * off, b[1] + pz * off]];
  };

  // Bridge pieces that close each interior bend's floor AND wall seam --
  // see this file's top-of-file comment on why Clipper's own offset
  // replaces the hand-derived reach formulas that used to live here.
  // Skips a hills/slope neighbor (that corner is the untouched ribbon-
  // bridge path below, not this one) and a collinear join (the two
  // segments' own pieces already meet flush there with no bend to bridge
  // -- Balancing Act/Rolling Hills' only same-angle neighbors are either
  // walls:false or a hills/slope terrain change, so this is a real no-op
  // there, not a gap). The floor bridge runs regardless of either
  // segment's own walls flag -- the wedge-gap is about fairway coverage,
  // not walls, so a walls:false segment still needs its floor seam
  // closed; only the wall bridge below is skipped when either side has
  // no wall to bridge.
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    const neighborIsSloped = prevSeg.terrain === 'hills' || prevSeg.terrain === 'slope' ||
      nextSeg.terrain === 'hills' || nextSeg.terrain === 'slope';
    if (neighborIsSloped || prevSeg.angleDeg === nextSeg.angleDeg) continue;
    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);

    // FLOOR: offset a short, centered 3-point path through this corner
    // (backPt -> wp -> fwdPt, both legs along each segment's own real
    // direction) by the LARGER of the two segments' own half-widths --
    // never the smaller (confirmed in the spike: using the smaller width
    // left a real, visible gap exactly at the wider segment's own edge,
    // just past the corner). A real, confirmed finding from getting this
    // wrong twice tonight: the offset distance (the lane's own
    // half-width, easily 0.4-0.5m) must stay comfortably SMALLER than
    // each leg's own length, or Clipper's miter join folds the output
    // back on itself into a genuinely self-crossing shape (watched this
    // directly: a first short-stretch attempt produced a 15-point path
    // that zigzags back and forth near the corner) -- which, even after
    // the union's own NonZero-fill cleanup, still triangulates into
    // sliver geometry and reads as real lateral-kick anomalies on the
    // trajectory audit, far from any wall (confirming it's the floor's
    // own degenerate shape, not a wall issue). The fix is a properly
    // proportioned stretch (comfortably longer than the offset width, not
    // a small fixed margin) -- gives Clipper a clean, non-self-crossing
    // path to offset, and (confirmed via the same audit) causes no
    // physics issue even though the resulting overlap with each
    // segment's own rect is sizeable: unlike a thin wall rail, two
    // overlapping full-width floor rectangles merge into one simple,
    // chunky region with no thin slivers to begin with.
    const cornerFloorWidth = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth);
    const floorStretch = Math.max(0.3, cornerFloorWidth * 2.5);
    const floorBack: [number, number] = [wp[0] - Math.cos(prevRad) * floorStretch, wp[1] - Math.sin(prevRad) * floorStretch];
    const floorFwd: [number, number] = [wp[0] + Math.cos(nextRad) * floorStretch, wp[1] + Math.sin(nextRad) * floorStretch];
    for (const path of offsetOpenPath([floorBack, wp, floorFwd], cornerFloorWidth, ClipperLib.JoinType.jtMiter)) {
      flatFairwayPaths.push(path);
    }

    if (prevSeg.walls === false || nextSeg.walls === false) continue;

    // WALLS: each side (+1/-1, i.e. left/right of travel direction) of
    // the bend is checked and bridged independently -- build each
    // segment's own un-extended thin rail at that side's real lane-edge
    // offset, check whether the two rails already share real area on
    // their own (skip the bridge entirely if so -- confirmed in the
    // spike, consistently across every real bend angle in this roster,
    // that the inner/pinching side usually already connects on its own
    // and only the outer/convex side reliably needs a bridge; checking
    // both sides empirically instead of assuming that pattern always
    // holds costs one cheap union and is simply more defensible), and if
    // not, build a small, precisely-anchored bridge piece. Unlike the
    // floor above, the wall rail's own offset from centerline (the full
    // lane half-width) is comfortably LARGER than its thickness
    // (WALL_THICKNESS, about 20x smaller), so a short, fixed stretch
    // margin is enough here -- no self-crossing risk the floor's own
    // much-closer-to-scale offset/thickness ratio has.
    const BRIDGE_STRETCH = 0.1;
    for (const side of [1, -1] as const) {
      // A real, confirmed bug found here by tracing one bridge's own
      // raw input coordinates back through every intermediate value: a
      // DOUBLE multiplication by laneHalfWidth. shiftedSegLine already
      // multiplies its own `side` argument by seg.laneHalfWidth
      // internally (see its own comment/body just above) -- it expects
      // the bare +/-1 side value, not a pre-multiplied offset. These two
      // calls were passing `laneHalfWidth * side` anyway, squaring the
      // width into the actual offset (0.5 laneHalfWidth became an
      // offset of 0.25, not 0.5) -- which shifted this bridge's whole
      // anchor line to the wrong place relative to the real rail it was
      // supposed to connect to, producing the same genuinely thin,
      // sliver-triangle-prone geometry chased for a while as a
      // triangulation/Clipper-tuning problem before the actual numbers
      // were traced by hand and the double-multiply became obvious.
      const prevShift = shiftedSegLine(i - 1, side);
      const nextShift = shiftedSegLine(i, side);
      const prevRail = wallPath(prevShift[0], prevShift[1], prevRad, 0, 0, 0, WALL_THICKNESS);
      const nextRail = wallPath(nextShift[0], nextShift[1], nextRad, 0, 0, 0, WALL_THICKNESS);
      if (pathsAlreadyOverlap(prevRail, nextRail)) continue;
      // The bridge polyline must include a real STRETCH of each rail's
      // own true direction (not just its bare endpoint) before Clipper
      // offsets it -- confirmed directly in the spike: offsetting a path
      // built from just the two rails' endpoints only TOUCHES each
      // rail's own boundary, not a real overlapping area, and came back
      // as its own disjoint polygon (the exact "floating plank" bug this
      // whole rewrite exists to remove) -- the same "touch isn't
      // overlap" lesson this file has hit before, just resurfacing here
      // because Clipper fixes the miter TRIG, not this separate
      // requirement.
      // A real, confirmed bug found here by dumping this exact path's own
      // raw points for Bank Shot's real corner: an earlier version routed
      // this bridge THROUGH wp (the centerline waypoint), copying the
      // floor bridge's own construction -- but wp sits a full lane
      // half-width (0.4-0.5m) away from this thin wall rail, so
      // including it created a sharp, nonsensical zigzag/spike right at
      // the join (prevShift[1] on the rail -> wp on the centerline ->
      // nextShift[0] back out on the rail), not a clean corner. Clipper's
      // own NonZero union still happily resolved that into SOME valid,
      // non-self-intersecting final shape, which is exactly why this
      // slipped past the spike's own (too shallow) verification -- but
      // the shape it resolved into was full of thin sliver triangles
      // right at the corner, which the trajectory audit caught as real
      // lateral-kick anomalies on Bank Shot. Fixed by connecting the two
      // rails directly (prevShift[1] -> nextShift[0]), letting Clipper's
      // own miter join compute the corner from the rail geometry itself,
      // never routing through a point nowhere near the rail.
      const prevDir = Math.atan2(prevShift[1][1] - prevShift[0][1], prevShift[1][0] - prevShift[0][0]);
      const nextDir = Math.atan2(nextShift[1][1] - nextShift[0][1], nextShift[1][0] - nextShift[0][0]);
      const prevBack: [number, number] = [prevShift[1][0] - Math.cos(prevDir) * BRIDGE_STRETCH, prevShift[1][1] - Math.sin(prevDir) * BRIDGE_STRETCH];
      const nextFwd: [number, number] = [nextShift[0][0] + Math.cos(nextDir) * BRIDGE_STRETCH, nextShift[0][1] + Math.sin(nextDir) * BRIDGE_STRETCH];
      const bridgePath: [number, number][] = [prevBack, prevShift[1], nextShift[0], nextFwd];
      for (const path of offsetOpenPath(bridgePath, WALL_THICKNESS, ClipperLib.JoinType.jtMiter)) {
        flatWallPaths.push(path);
      }
    }
  }

  if (flatFairwayPaths.length > 0) addPolygonFloor(unionPaths(flatFairwayPaths));
  if (flatWallPaths.length > 0) addPolygonWall(unionPaths(flatWallPaths), WALL_HEIGHT);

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

    // A real, confirmed bug fixed here (found from a user screenshot: a
    // real dark strip of the always-present rough ground plane visible
    // between the mowed fairway and the brown wall/barrier edge, right at
    // a bend's INNER/pinch corner -- exactly where that corner's own p1/
    // p2 boundary points sit but no bridge wall is built at all (see the
    // isInnerEdge branch below: a real wall there risks cutting across
    // the playable fairway on a sharp bend, so it's deliberately
    // skipped). Skipping the wall was the right call, but this fan's own
    // visual footprint used to stop EXACTLY at p1/p2/miter -- the true,
    // tight geometric boundary -- with nothing beyond it to visually
    // absorb the seam, so any camera angle that could see even slightly
    // past that exact edge saw the rough ground plane right there. Fixed
    // by growing ONLY the visual fan a little past its own true boundary
    // (each non-pivot point pushed further from the pivot, points[0],
    // along its own already-established direction) -- the COLLIDER above
    // stays built from the exact, unextended points (no reason to risk
    // a bigger collider footprint just to fix a rendering seam). Same
    // "a little extra overlap is invisible, any gap is a real defect"
    // rule already applied to the wall-join fix above.
    const VISUAL_FAN_MARGIN = 0.04;
    const visualPoints = points.map((p, i) => {
      if (i === 0) return p; // the pivot (waypoint) itself never moves
      const dx = p[0] - points[0][0], dz = p[1] - points[0][1];
      const dist = Math.hypot(dx, dz);
      if (dist < 1e-6) return p;
      const grow = 1 + VISUAL_FAN_MARGIN / dist;
      return [points[0][0] + dx * grow, points[0][1] + dz * grow] as [number, number];
    });

    // The VISIBLE floor is a real triangle fan from points[0] (the
    // waypoint), not the bounding box -- DoubleSide since winding isn't
    // hand-verified per bend angle (same pragmatic call this file's ramp/
    // terrain grids already make for hand-built geometry).
    const positions: number[] = [];
    for (const p of visualPoints) positions.push(p[0], FAIRWAY_TOP_Y, p[1]);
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

  // A real, confirmed bug fixed here (found by a fresh adversarial
  // investigation, not a screenshot this time -- exact geometry traced
  // by hand for Bank Shot's real 30-degree bend): the two bridge pieces
  // meeting at a miter point (bridgeSegment(p1,miter)/bridgeSegment
  // (miter,p2), below) used to pad BOTH their ends by a flat
  // WALL_THICKNESS regardless of the angle between them. A wall piece
  // has its OWN thickness (two faces, +/-WALL_THICKNESS from its
  // centerline) -- extending a flat amount along a piece's own length
  // can make ONE face meet its neighbor while the OTHER face either
  // overlaps (if the flat pad overshoots that face's real requirement)
  // or gaps (if it undershoots) -- confirmed by direct calculation on
  // Bank Shot's 30-degree join: a real ~9mm overlap on the outer face
  // and a real ~6cm GAP on the inner (lane-facing) face at the exact
  // same joint. Fixed with the same real per-corner miter technique
  // already used elsewhere in this codebase (course.ts's own p1/miter/p2
  // intersection just below, and hazards.ts's railBendTrim for the water
  // barrier) -- generalized here to the wall's OWN two thickness faces
  // instead of a lane offset: computes the real intersection of each
  // piece's own two face-lines against its neighbor's, and extends each
  // piece just far enough that its MOST-demanding face is flush (a
  // little extra overlap on the easier face is invisible; any gap is a
  // real, ball-escaping defect -- same "never trade a gap for a smaller
  // one" rule this file already applies at the outer/inner-edge split
  // below).
  const wallJoinExtension = (dirA: number, dirB: number, halfThickness: number): { extendA: number; extendB: number } => {
    const forwardA: [number, number] = [Math.cos(dirA), Math.sin(dirA)];
    const forwardB: [number, number] = [Math.cos(dirB), Math.sin(dirB)];
    const d = forwardA[0] * forwardB[1] - forwardA[1] * forwardB[0];
    if (Math.abs(d) < 1e-4) return { extendA: 0, extendB: 0 }; // parallel -- no angled joint to close
    let extendA = 0, extendB = 0;
    for (const faceSign of [1, -1] as const) {
      const perpA: [number, number] = [-Math.sin(dirA) * faceSign, Math.cos(dirA) * faceSign];
      const perpB: [number, number] = [-Math.sin(dirB) * faceSign, Math.cos(dirB) * faceSign];
      const pA: [number, number] = [perpA[0] * halfThickness, perpA[1] * halfThickness];
      const pB: [number, number] = [perpB[0] * halfThickness, perpB[1] * halfThickness];
      const c1 = ((pB[0] - pA[0]) * forwardB[1] - (pB[1] - pA[1]) * forwardB[0]) / d;
      const c2 = ((pB[0] - pA[0]) * forwardA[1] - (pB[1] - pA[1]) * forwardA[0]) / d;
      extendA = Math.max(extendA, c1);
      extendB = Math.max(extendB, -c2);
    }
    return { extendA: Math.max(0, extendA), extendB: Math.max(0, extendB) };
  };

  // The per-corner hand-rolled miter/bridge/floor-fan system that used to
  // live here is gone -- every ordinary flat-to-flat join is now handled
  // for the WHOLE hole at once, before this loop even starts (see
  // flatFairwayPaths/flatWallPaths/rectPath/wallPath/offsetOpenPath/
  // addPolygonFloor/addPolygonWall up near the top of this function, and
  // this file's own top-of-file comment on why Clipper's real path-
  // offsetting replaces the hand-derived reach formulas that used to
  // live here). Only the hills/slope ribbon-bridging path below is still
  // needed from this loop.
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

    // The whole-hole union before this loop (see its own comment above)
    // already handles every ordinary flat-to-flat bend. The hand-rolled
    // miter/bridge/ribbon system below is kept ONLY for a corner next to
    // hills/slope terrain, where the geometry is a heightfield, not a
    // flat polygon -- already fixed and verified this session, a
    // narrower and lower-risk case to leave alone rather than fold into
    // the rewrite too.
    if (!neighborIsSloped) continue;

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
        // Shared by every bridge-piece builder below (the box path, the
        // ribbon path, and the ribbon path's own collider) so the
        // asymmetric-extension math (extendA != extendB shifts the
        // CENTER, not just the half-length -- see bridgeSegment's own
        // original comment) is computed exactly once, not re-derived
        // (and risk drifting out of sync) at each call site.
        const bridgeExtent = (a: [number, number], b: [number, number], extendA: number, extendB: number) => {
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
          const dir: [number, number] = [Math.cos(ang), Math.sin(ang)];
          const centerShift = (extendB - extendA) / 2;
          const mid: [number, number] = [(a[0] + b[0]) / 2 + dir[0] * centerShift, (a[1] + b[1]) / 2 + dir[1] * centerShift];
          const halfLen = (len + extendA + extendB) / 2;
          return { ang, dir, mid, halfLen };
        };

        // Extracted from bridgeSegment below so the two ribbon pieces
        // meeting at a real miter point can have their RAW geometry
        // merged (and their shared seam vertex-welded) into one mesh
        // before normals are computed, instead of each piece computing
        // its own normals in isolation -- see the miter-branch comment
        // below for why that's the actual fix for the corner-seam issue.
        const buildBridgeRibbonGeometry = (
          a: [number, number], b: [number, number], extendA: number, extendB: number,
        ): { positions: number[]; indices: number[] } => {
          const { ang, dir, mid, halfLen } = bridgeExtent(a, b, extendA, extendB);
          const perp: [number, number] = [-Math.sin(ang), Math.cos(ang)];
          const positions: number[] = [];
          for (const t of [-halfLen, halfLen]) {
            const cx = mid[0] + dir[0] * t, cz = mid[1] + dir[1] * t;
            const ox = cx + perp[0] * WALL_THICKNESS, oz = cz + perp[1] * WALL_THICKNESS;
            const ix = cx - perp[0] * WALL_THICKNESS, iz = cz - perp[1] * WALL_THICKNESS;
            positions.push(ox, 0, oz, ox, bridgeHeight, oz, ix, bridgeHeight, iz, ix, 0, iz);
          }
          const indices = [
            0, 4, 1, 1, 4, 5, // outer face
            1, 5, 2, 2, 5, 6, // top cap
            3, 1, 0, 3, 2, 1, // near-end cap (t=-halfLen)
            4, 5, 7, 5, 6, 7, // far-end cap (t=+halfLen)
          ];
          return { positions, indices };
        };

        const addRibbonMesh = (positions: number[], indices: number[], weld: boolean) => {
          let bridgeGeometry = new THREE.BufferGeometry();
          bridgeGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
          bridgeGeometry.setIndex(indices);
          if (weld) bridgeGeometry = mergeVertices(bridgeGeometry, 1e-3);
          bridgeGeometry.computeVertexNormals();
          const bridgeMaterial = (WALL_MATERIAL as THREE.MeshStandardMaterial).clone();
          bridgeMaterial.side = THREE.DoubleSide;
          const bridgeMesh = new THREE.Mesh(bridgeGeometry, bridgeMaterial);
          bridgeMesh.castShadow = true;
          bridgeMesh.receiveShadow = true;
          scene.add(bridgeMesh);
          handles.push({ mesh: bridgeMesh });
        };

        const bridgeSegment = (
          a: [number, number],
          b: [number, number],
          extendA: number = WALL_THICKNESS,
          extendB: number = WALL_THICKNESS,
        ) => {
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len < 0.005) return;
          const { ang, mid, halfLen } = bridgeExtent(a, b, extendA, extendB);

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

          const { positions, indices } = buildBridgeRibbonGeometry(a, b, extendA, extendB);
          addRibbonMesh(positions, indices, false);
        };

        if (miter) {
          const { extendA: miterExtPrev, extendB: miterExtNext } = wallJoinExtension(prevRad, nextRad, WALL_THICKNESS);
          if (neighborIsSloped) {
            // A real, confirmed cosmetic bug fixed here (found from a
            // user screenshot circling both of The Chicane's bend
            // corners): the ribbon path built p1->miter and miter->p2 as
            // two entirely separate meshes, each calling
            // computeVertexNormals() over only its OWN 8 vertices --
            // normals can never blend across a corner that way, so a
            // genuine bend (however exactly its position is computed)
            // always showed a hard lighting seam right at the miter,
            // even with zero position error (verified separately: the
            // miter math itself is exact). Also still needs the physics
            // COLLIDER built per-piece (each piece has its own real
            // half-length/orientation the ball can actually hit), but
            // the VISUAL geometry is now merged into one buffer first,
            // with mergeVertices() welding the two pieces' own
            // near-but-not-bit-identical miter-end vertices (see
            // wallJoinExtension's own comment for why they're not
            // exactly coincident) within a generous 1mm tolerance BEFORE
            // computeVertexNormals() runs once over the shared buffer --
            // that's what actually blends the shading across the seam,
            // not just concatenating two already-independently-normaled
            // meshes together.
            const extentA = bridgeExtent(p1, miter, WALL_THICKNESS, miterExtPrev);
            const bodyA = addStaticBoxColliderOnly(
              world, [extentA.halfLen, bridgeHeight / 2, WALL_THICKNESS],
              [extentA.mid[0], bridgeHeight / 2, extentA.mid[1]], yawQuaternion(extentA.ang), wallOpts,
            );
            handles.push({ body: bodyA, mesh: new THREE.Object3D() });
            const extentB = bridgeExtent(miter, p2, miterExtNext, WALL_THICKNESS);
            const bodyB = addStaticBoxColliderOnly(
              world, [extentB.halfLen, bridgeHeight / 2, WALL_THICKNESS],
              [extentB.mid[0], bridgeHeight / 2, extentB.mid[1]], yawQuaternion(extentB.ang), wallOpts,
            );
            handles.push({ body: bodyB, mesh: new THREE.Object3D() });

            const piece1 = buildBridgeRibbonGeometry(p1, miter, WALL_THICKNESS, miterExtPrev);
            const piece2 = buildBridgeRibbonGeometry(miter, p2, miterExtNext, WALL_THICKNESS);
            const offset = piece1.positions.length / 3;
            const mergedPositions = [...piece1.positions, ...piece2.positions];
            const mergedIndices = [...piece1.indices, ...piece2.indices.map((idx) => idx + offset)];
            addRibbonMesh(mergedPositions, mergedIndices, true);
          } else {
            bridgeSegment(p1, miter, WALL_THICKNESS, miterExtPrev);
            bridgeSegment(miter, p2, miterExtNext, WALL_THICKNESS);
          }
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

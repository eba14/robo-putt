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
import { spawnObstacle, spawnIslandMound, spawnBeamWater, type SandZone, type WindZone } from './hazards';
import { type CleanupHandle, yawQuaternion, addStaticBox, addStaticBoxColliderOnly, FAIRWAY_TOP_Y } from './geometry';
import { buildHillySegment, bumpHeight, slopeHeight, wavyGradientHeight } from './terrain';
import { spawnScenery, type LaneRect } from './scenery';
import { untrackBody, unregisterKinematicUpdater } from './physics';
import {
  type Hole, type HoleSegment, type Obstacle, HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y,
  DEFAULT_LANE_HALF_WIDTH, walkSegments, holeWorldPosition, resolvePathFraction, cameraFraming, defaultAimAngle, hasTerrain,
} from './coursePath';

export type { Hole, HoleSegment, Obstacle };
export { HOLES, STAGE_TEE_XY, BALL_RADIUS, BALL_SPAWN_Y, DEFAULT_LANE_HALF_WIDTH, holeWorldPosition, cameraFraming, defaultAimAngle };

const FAIRWAY_MATERIAL = new THREE.MeshStandardMaterial({ map: makeFairwayTexture(), roughness: 0.9 });
// Corner-infill triangle fan at every bend -- solid fairway green,
// no margin growth past the wall edge (VISUAL_FAN_MARGIN = 0 below).
// The Clipper-union floor already covers the full bend footprint; this
// fan is kept only for the physics convex-hull collider. The visual
// mesh must stay exactly within the wall boundary -- any growth past
// it shows as a colored patch outside the barrier at some camera angles.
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
  windZones: WindZone[];
}

/** The exact same heightFn-closure logic the hills/slope segment-building
 * loop below already used inline, factored out so the obstacle loop
 * further down can build the IDENTICAL closure for a slider that lands on
 * a hills/slope segment (direct user request: "can the sliders not
 * extend to the curved greens sides too" -- a slider sweeping across a
 * leaning hill needs to follow that exact same height function, not a
 * second, hand-rederived approximation that could quietly drift out of
 * sync with the real terrain). Returns undefined for a flat segment --
 * callers treat that as "no terrain, use the ordinary flat Y." */
function segmentHeightFn(seg: HoleSegment): ((u: number, v: number) => number) | undefined {
  if (!hasTerrain(seg)) return undefined;
  const baseHeightFn = seg.terrain === 'slope' ? slopeHeight
    : seg.terrain === 'gradient' ? wavyGradientHeight
    : bumpHeight; // 'hills'
  const amplitude = seg.terrainAmplitude;
  const lean = seg.terrainLean;
  return (amplitude !== undefined || lean !== undefined)
    ? (u: number, v: number) => baseHeightFn(u, v - (lean ?? 0), amplitude)
    : baseHeightFn;
}

/** The widest laneHalfWidth across segment `i`'s own ENTIRE contiguous
 * walls:false run, plus whichever walled segment bounds that run on each
 * side (if any) -- not just segment i's own immediate neighbors. A real,
 * confirmed bug fixed here, found from a user screenshot circling a
 * visibly stepped/notched water outline, not a clean rectangle: Balancing
 * Act's beam and final green are both open and adjacent (this roster's
 * first hole with two consecutive walls:false segments), but each used to
 * compute clearanceHalfWidth from only ITS OWN immediate neighbors --
 * the beam's widest immediate neighbor is the 0.45 start green, the final
 * green's widest immediate neighbor is the beam itself (0.13), so the two
 * segments' own water ended up offset to two DIFFERENT lateral distances,
 * a real step right at their shared internal boundary. Scanning the whole
 * run (and its true outer bounding neighbors, not just whichever segment
 * happens to be next to segment i) gives every segment in that run the
 * exact same clearance, so their independently-built water planes/
 * barriers now line up into one seamless shape instead of two offset
 * rectangles. A single-segment "run" (every other open segment in this
 * roster) resolves to exactly what the old immediate-neighbor check
 * already gave -- zero behavior change there. */
function openRunClearanceHalfWidth(segments: HoleSegment[], i: number): number {
  let maxHalf = segments[i].laneHalfWidth;
  let lo = i;
  while (lo > 0 && segments[lo - 1].walls === false) {
    lo--;
    maxHalf = Math.max(maxHalf, segments[lo].laneHalfWidth);
  }
  if (lo > 0) maxHalf = Math.max(maxHalf, segments[lo - 1].laneHalfWidth);
  let hi = i;
  while (hi < segments.length - 1 && segments[hi + 1].walls === false) {
    hi++;
    maxHalf = Math.max(maxHalf, segments[hi].laneHalfWidth);
  }
  if (hi < segments.length - 1) maxHalf = Math.max(maxHalf, segments[hi + 1].laneHalfWidth);
  return maxHalf;
}

export function buildHole(
  world: RAPIER.World,
  scene: THREE.Scene,
  hole: Hole,
  teeXY: [number, number] = STAGE_TEE_XY,
): BuiltHole {
  const handles: CleanupHandle[] = [];
  const hazardZones: SandZone[] = [];
  const windZones: WindZone[] = [];
  const wallOpts = { friction: WALL_FRICTION, restitution: WALL_RESTITUTION };

  // Scope constraint (see terrain.ts): hills/slope terrain is only ever
  // built on an interior segment. The tee (segment 0's start) and the cup
  // (the last segment's end) always sit on a flat segment, so
  // BALL_SPAWN_Y/sink detection/every other "the fairway top is flat"
  // assumption elsewhere stays correct without special-casing them.
  const firstSeg = hole.segments[0];
  const lastSeg = hole.segments[hole.segments.length - 1];
  if ((firstSeg && hasTerrain(firstSeg)) || (lastSeg && hasTerrain(lastSeg))) {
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
    // Mask now respects each segment's own `walls` field instead of
    // blanket-enabling every segment -- direct user request for Island
    // Green: "remove one of the barriers near the water so a water hazard
    // can actually happen there." Previously every segment here was
    // walls:true (the decorative elevated water was real-looking but the
    // ball could never actually reach it), so this is a no-op for every
    // hole that still keeps every segment walled; it only changes
    // anything once a hole actually authors a walls:false segment while
    // elevated, same mask logic the hasWaterHazard path below already
    // used correctly from the start.
    const walledMask = hole.segments.map((s) => s.walls !== false);
    handles.push(
      ...spawnIslandMound(scene, waypoints, hole.segments, walledMask, WALL_HEIGHT, true),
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

  // Per-segment, per-end, per-side trim amounts for the straight wall
  // rails built below -- the companion fix to the outer/convex bend
  // bridge further down, for the INNER/concave side instead. A real,
  // confirmed bug (found by dumping and tracing this file's own exported
  // wall polygons for Bank Shot's real 45-degree bend, then confirmed a
  // second time on The Dogleg's 90-degree bend -- two separate user
  // reports, same root cause): the inner side of a bend has always just
  // let both segments' own full-length, UNTRIMMED thin rails cross each
  // other, trusting Clipper's union to "cover it" -- true for the floor
  // (wide enough relative to WALL_THICKNESS that two rects crossing this
  // way never produces a visible artifact, confirmed directly: the real
  // floor polygon dumped for Bank Shot is a clean 7-vertex shape, no
  // spike) but false for the thin wall rails, where two angled THIN
  // strips crossing through each other leave each one's own far corner
  // sticking out PAST the true pinch point as a visible, disconnected-
  // looking floating plank -- recoloring every wall mesh and
  // screenshotting (same technique this file's own history already used
  // for this exact bug class) confirmed it's one single piece of real
  // geometry, not a rendering glitch. Fixed with the same principle the
  // outer bridge already uses -- compute the real point where the two
  // rails' own forward lines actually cross (the same line-line
  // intersection the outer bridge trusts, just evaluated for the INNER
  // side instead of rejected there), and trim each segment's own rail
  // back to stop exactly AT that real corner instead of its own full
  // natural length, the same "use the real geometric corner, not a
  // guess" rule, just shortening instead of extending.
  interface SideTrim { fwdPlus: number; fwdMinus: number; backPlus: number; backMinus: number; }
  const sideTrims: SideTrim[] = hole.segments.map(() => ({ fwdPlus: 0, fwdMinus: 0, backPlus: 0, backMinus: 0 }));
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    if (prevSeg.angleDeg === nextSeg.angleDeg) continue; // collinear -- no bend, nothing to trim
    // Untouched -- the existing hills/slope ribbon-bridge path (further
    // down) owns this corner instead; it already builds its own correct
    // terrain-following walls, not the straight rails this trims.
    if (hasTerrain(prevSeg) || hasTerrain(nextSeg)) continue;
    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
    const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
    if (Math.abs(d) < 1e-4) continue; // parallel -- no real bend
    for (const side of [1, -1] as const) {
      const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
      const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
      // sA: how far PAST p1, along prevSeg's own forward direction, the
      // two rails' lines actually cross (matches the outer bridge's own
      // t1 exactly) -- only the INNER side (sA <= 0, the crossing sits
      // BEHIND p1, i.e. within prevSeg's own natural rail span) gets
      // trimmed here; sA > 0 is the convex/outer side, already handled
      // by the real bridge piece below.
      const sA = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
      if (sA > 1e-4) continue;
      // sB: the same crossing point's parameter along nextSeg's own
      // forward direction, measured from p2 -- symmetric derivation
      // (same 2-line intersection, solved for the other unknown).
      const sB = (prevForward[1] * (p2[0] - p1[0]) - prevForward[0] * (p2[1] - p1[1])) / d;
      const trimPrev = Math.max(0, -sA); // shorten prevSeg's forward (wp-ward) end by this much
      const trimNext = Math.max(0, sB); // shorten nextSeg's backward (wp-ward) end by this much
      if (side === 1) {
        sideTrims[i - 1].fwdPlus = trimPrev;
        sideTrims[i].backPlus = trimNext;
      } else {
        sideTrims[i - 1].fwdMinus = trimPrev;
        sideTrims[i].backMinus = trimNext;
      }
    }
  }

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

    const isHillySegment = hasTerrain(seg);
    if (isHillySegment) {
      // `seg.terrainAmplitude` lets one hole's terrain crest higher than
      // the shared default (direct user request: "hole 4 should have
      // bigger heights with the hills... the hills' peak are a bit
      // small") without touching every other hole's already-tuned
      // bumpHeight/slopeHeight -- a scaled closure over the base height
      // function, plus the SAME scale passed through as peakAmplitude so
      // buildHillySegment's own vertex-color tint stays calibrated to
      // the real peak instead of the shared default.
      const amplitude = seg.terrainAmplitude;
      const heightFn = segmentHeightFn(seg)!; // isHillySegment already guarantees this segment returns a real closure, not undefined
      handles.push(
        ...buildHillySegment(
          world, scene, FAIRWAY_MATERIAL, WALL_MATERIAL,
          fairwayCenter, rad, segHalfLength, seg.laneHalfWidth, HILLY_WALL_HEIGHT, WALL_HEIGHT, wallOpts,
          heightFn,
          amplitude,
          hasWallsHere,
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
      // Each side's own rail gets the matching inner-corner trim computed
      // in the pre-pass above (zero everywhere except a real concave
      // bend), so a sharp inner corner stops exactly at the true
      // geometric pinch point instead of overshooting into a floating
      // ear. A small, fixed overlap margin (0.03) is still added on top,
      // everywhere else the trim is zero (every ordinary interior join),
      // for the same reason the rest of this file uses one: touching
      // isn't overlapping, and a tiny guaranteed overlap is cheap
      // insurance against Clipper leaving two pieces disjoint over a
      // floating-point hair.
      const WALL_RAIL_OVERLAP = 0.03;
      const baseBack = i === 0 ? 0 : WALL_RAIL_OVERLAP;
      const baseForward = i === hole.segments.length - 1 ? 0 : WALL_RAIL_OVERLAP;
      const trim = sideTrims[i];
      flatWallPaths.push(wallPath(padA, padB, rad, baseBack - trim.backPlus, baseForward - trim.fwdPlus, seg.laneHalfWidth, WALL_THICKNESS));
      flatWallPaths.push(wallPath(padA, padB, rad, baseBack - trim.backMinus, baseForward - trim.fwdMinus, -seg.laneHalfWidth, WALL_THICKNESS));
    }

    // The far-end cap wall, only on the very last segment (the cup's open
    // "back" gets no cap -- same as the original single-segment design,
    // a ball that overshoots the cup by this much is genuinely out of
    // bounds, see input.ts's OOB_Y handling).
    if (i === hole.segments.length - 1 && hasWallsHere) {
      const farEnd: [number, number] = [b[0] + forward[0] * 0.15, b[1] + forward[1] * 0.15];
      // See Hole's own farEndWallHeight comment (coursePath.ts). Default
      // (undefined) keeps this piece in the main flatWallPaths union same
      // as always -- every other hole's own cap is completely unchanged.
      // Only when a hole opts in does this piece get pulled OUT of that
      // shared union (which only ever extrudes at one single WALL_HEIGHT
      // for the whole hole) and built as its own separate, shorter static
      // box instead -- Island Cove's own direct request, "decrease the
      // height of the barrier...so that a water hazard can open if the
      // ball overshoots."
      if (hole.farEndWallHeight === undefined) {
        flatWallPaths.push(rectPath(farEnd, rad + Math.PI / 2, seg.laneHalfWidth, 0, WALL_THICKNESS));
      } else {
        handles.push(
          addStaticBox(
            world, scene, WALL_MATERIAL,
            [seg.laneHalfWidth, hole.farEndWallHeight / 2, WALL_THICKNESS],
            [farEnd[0], hole.farEndWallHeight / 2, farEnd[1]],
            yawQuaternion(rad + Math.PI / 2),
            wallOpts,
          ),
        );
      }
    }
  }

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
    const neighborIsSloped = hasTerrain(prevSeg) || hasTerrain(nextSeg);
    if (neighborIsSloped || prevSeg.angleDeg === nextSeg.angleDeg) continue;
    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);

    // FLOOR and WALL corner fill, from the SAME exact per-side geometry
    // -- p1 (this segment's own true corner on this side), p2 (the next
    // segment's own true corner on this side), and miter (the real
    // line-line intersection of the two segments' own edge lines at the
    // lane's own true half-width -- not an approximation). Only the
    // convex/outer side of a bend (miter parameter t1 > 0, i.e. the
    // intersection is genuinely ahead of both segments, not behind them)
    // ever needs a bridge at all -- the concave/inner side's own
    // full-width, un-extended rects/rails already cross and cover it
    // (confirmed early this session, true for any bend angle, since each
    // one's own centerline/edge-line passes exactly through wp).
    //
    // A real, confirmed bug found here, the reason this now computes ONE
    // shared miter instead of two separate ones: an earlier version gave
    // the wall its own, DIFFERENT bridge (a short Clipper-offset
    // "connect the two rail ends" construction, reaching only a small,
    // fixed BRIDGE_STRETCH past each rail) while the floor (fixed just
    // before this) reached the real, exact geometric miter point. For a
    // gentle bend those two happen to stay close together, but for a
    // sharp one with differing widths (Island Green's real 100-degree
    // corner) the TRUE miter point sits well past where the wall's own
    // short connector ever reached -- so the floor, now correctly
    // filling the real wedge, visibly outran the wall. There is no
    // "right" amount of stretch that fixes this for every angle, because
    // the wall's bridge was never computing the same point the floor
    // was. Fixed by making them the same computation: the wall's own
    // bridge is now just [p1, miter, p2] thickened by WALL_THICKNESS,
    // not a separately-stretched approximation -- floor and wall can't
    // disagree about where the corner is if they're built from the
    // exact same corner.
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
    const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
    const hasWallsBothSides = prevSeg.walls !== false && nextSeg.walls !== false;
    for (const side of [1, -1] as const) {
      const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
      const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
      const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
      if (Math.abs(d) < 1e-4) continue; // parallel -- no wedge to fill
      const t1 = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
      if (t1 <= 1e-4) continue; // inner/concave side -- the segments' own full rects/rails already cover it
      const miter: [number, number] = [p1[0] + prevForward[0] * t1, p1[1] + prevForward[1] * t1];
      if (Math.hypot(miter[0] - wp[0], miter[1] - wp[1]) > 2.5) continue; // same runaway-spike cap the old trig used

      flatFairwayPaths.push(toClipperPath([wp, p1, miter, p2]));

      if (hasWallsBothSides) {
        for (const path of offsetOpenPath([p1, miter, p2], WALL_THICKNESS, ClipperLib.JoinType.jtMiter)) {
          flatWallPaths.push(path);
        }
      }
    }
  }

  const finalFloorPaths = flatFairwayPaths.length > 0 ? unionPaths(flatFairwayPaths) : [];
  const finalWallPaths = flatWallPaths.length > 0 ? unionPaths(flatWallPaths) : [];
  addPolygonFloor(finalFloorPaths);
  addPolygonWall(finalWallPaths, WALL_HEIGHT);
  // Opt-in debug export (scripts/geometry-gap-audit.mjs) -- exposes the
  // exact 2D floor/wall polygons this hole just built, in world meters,
  // so an external script can check the two actually stay flush with
  // each other (no rough-ground gap, no floor visible past the wall)
  // using Clipper's own difference operation directly against this
  // file's real output, instead of eyeballing screenshots hole by hole.
  if ((globalThis as unknown as { DEBUG_EXPORT_GEOMETRY?: boolean }).DEBUG_EXPORT_GEOMETRY) {
    const g = globalThis as unknown as { __courseDebugGeometry?: Record<string, unknown> };
    g.__courseDebugGeometry ??= {};
    g.__courseDebugGeometry[hole.name] = {
      floor: finalFloorPaths.map(fromClipperPath),
      wall: finalWallPaths.map(fromClipperPath),
    };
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

    // VISUAL_FAN_MARGIN seals the dark rough-ground strip that appears at
    // the inner/pinch corner seam -- the gap between the green surface
    // and the wall edge is real at certain camera angles without it.
    // 0.02 is enough to seal the seam without visibly overshooting the
    // wall boundary (the fan is green, so any bleed that IS visible
    // matches the fairway and reads as continuous surface, not a stub).
    const VISUAL_FAN_MARGIN = 0.02;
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
    const neighborIsSloped = hasTerrain(prevSeg) || hasTerrain(nextSeg);

    // Decorative framing posts at THIS segment's own end boundary -- see
    // framePostsAtEnd's own comment (coursePath.ts). Deliberately its own
    // fully separate, additive block (same philosophy as roundOuterCorner
    // just below -- never touching the existing collinear-cap/miter-
    // bridge logic), so it fires identically whether the far side of this
    // join happens to be a plain collinear continuation OR a real bend
    // (Side to Side's own case: its last gradient segment feeds directly
    // into a -10deg turn). Built from prevSeg's OWN end heading/half-
    // width -- the sloped segment's own ribbon wall is what's actually
    // ending here, so framing it with that segment's own orientation is
    // what makes this match the OTHER end's posts (built the same way,
    // just via the collinear branch further down, where prevSeg and
    // nextSeg happen to share the same heading/width already).
    if (prevSeg.framePostsAtEnd && prevSeg.walls !== false && nextSeg.walls !== false) {
      const radEnd = THREE.MathUtils.degToRad(prevSeg.angleDeg);
      const perpEnd: [number, number] = [-Math.sin(radEnd), Math.cos(radEnd)];
      const postHeight = WALL_HEIGHT * 2.2; // taller than framePostsAtStart's old 1.4x -- direct user request, "HIGHER IN HEIGHT"
      const postRadius = 0.028;
      for (const side of [1, -1] as const) {
        const px = wp[0] + perpEnd[0] * prevSeg.laneHalfWidth * side;
        const pz = wp[1] + perpEnd[1] * prevSeg.laneHalfWidth * side;
        const postBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(px, postHeight / 2, pz));
        world.createCollider(
          RAPIER.ColliderDesc.cylinder(postHeight / 2, postRadius).setFriction(WALL_FRICTION).setRestitution(WALL_RESTITUTION),
          postBody,
        );
        const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(postRadius, postRadius, postHeight, 12), WALL_MATERIAL);
        postMesh.position.set(px, postHeight / 2, pz);
        postMesh.castShadow = true;
        postMesh.receiveShadow = true;
        scene.add(postMesh);
        handles.push({ body: postBody, mesh: postMesh });
      }
    }

    // A genuinely ROUND outer wall corner -- direct user request, Dogleg
    // Boomerang, said three times with increasing frustration: "round
    // corners...like a boomerang," then specifically "I MEAN THE ONE I
    // CIRCLED IN THE CORNER BE ROUND NOT HARD" (circling the actual
    // sharp perimeter wall corner itself, not the separate bumper post
    // already sitting nearby -- those are two different things; the
    // bumper is a gameplay object to carom off, this is the wall's own
    // silhouette). Deliberately NOT built by touching the existing
    // miter/bridge system below (that system is this project's single
    // most-patched, most fragile piece of geometry -- every other hole's
    // corner already depends on its exact current behavior). Instead: a
    // plain static cylinder dropped exactly on top of the sharp miter
    // point, using the SAME line-line intersection math the real bridge
    // system already trusts (re-derived locally here, not shared code,
    // specifically so this can never accidentally change what that other
    // system does for every other hole). Purely additive -- the correct
    // wall underneath is completely untouched, so there is zero risk of
    // opening a new gap; a real collider too (same WALL_FRICTION/
    // WALL_RESTITUTION as the wall it's rounding), not just a visual
    // overlay, so a ball that clips it bounces off a genuinely round
    // surface instead of the hard point still sitting underneath.
    if (nextSeg.roundOuterCorner && prevSeg.angleDeg !== nextSeg.angleDeg) {
      const prevRadR = THREE.MathUtils.degToRad(prevSeg.angleDeg);
      const nextRadR = THREE.MathUtils.degToRad(nextSeg.angleDeg);
      const prevForwardR: [number, number] = [Math.cos(prevRadR), Math.sin(prevRadR)];
      const nextForwardR: [number, number] = [Math.cos(nextRadR), Math.sin(nextRadR)];
      const prevPerpR: [number, number] = [-Math.sin(prevRadR), Math.cos(prevRadR)];
      const nextPerpR: [number, number] = [-Math.sin(nextRadR), Math.cos(nextRadR)];
      const dR = prevForwardR[0] * nextForwardR[1] - prevForwardR[1] * nextForwardR[0];
      if (Math.abs(dR) > 1e-4) {
        for (const side of [1, -1] as const) {
          const p1: [number, number] = [wp[0] + prevPerpR[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerpR[1] * prevSeg.laneHalfWidth * side];
          const p2: [number, number] = [wp[0] + nextPerpR[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerpR[1] * nextSeg.laneHalfWidth * side];
          const t1 = ((p2[0] - p1[0]) * nextForwardR[1] - (p2[1] - p1[1]) * nextForwardR[0]) / dR;
          if (t1 <= 1e-4) continue; // inner/pinching side -- no real miter point, nothing to round
          const miter: [number, number] = [p1[0] + prevForwardR[0] * t1, p1[1] + prevForwardR[1] * t1];
          const roundRadius = 0.15;
          const roundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(miter[0], WALL_HEIGHT / 2, miter[1]));
          world.createCollider(
            RAPIER.ColliderDesc.cylinder(WALL_HEIGHT / 2, roundRadius).setFriction(WALL_FRICTION).setRestitution(WALL_RESTITUTION),
            roundBody,
          );
          const roundMesh = new THREE.Mesh(new THREE.CylinderGeometry(roundRadius, roundRadius, WALL_HEIGHT, 24), WALL_MATERIAL);
          roundMesh.position.set(miter[0], WALL_HEIGHT / 2, miter[1]);
          roundMesh.castShadow = true;
          roundMesh.receiveShadow = true;
          scene.add(roundMesh);
          handles.push({ body: roundBody, mesh: roundMesh });
        }
      }
    }

    // A collinear join (Rolling Hills' and The Finale's flat-to-hills
    // transitions, both segments at the exact same angleDeg) needs no
    // patch at all when both sides share the same width -- the two
    // segments' own rectangles already meet flush with no gap, there's
    // no bend here, just a terrain change.
    //
    // A real, confirmed bug fixed here, found from a user screenshot (a
    // visibly disconnected wall notch plus a real gap in the green,
    // right where The Finale's hills segment meets its narrower flat
    // neighbor, laneHalfWidth 0.55 -> 0.52): that "already meet flush"
    // assumption is only true when the width DOESN'T change too. A
    // hills/slope segment's own ribbon wall (terrain.ts's
    // buildHillySegment) sits at its own full half-width all the way to
    // the shared waypoint; the flat neighbor's own rail starts at a
    // DIFFERENT half-width from that same point -- the whole-hole
    // Clipper union above can never close this gap itself, because a
    // hills/slope segment contributes no wall to that union at all (its
    // own ribbon is a completely separate mesh). A short perpendicular
    // end cap, bridging exactly from the narrower width out to the
    // wider one at this cross-section, closes it -- same idea as
    // hazards.ts's spawnBeamWater endNeighborHalfWidths fix for the
    // identical class of bug at a beam/green transition, just applied
    // generically here instead of only for beams.
    if (prevSeg.angleDeg === nextSeg.angleDeg) {
      const hasWallsBothSidesHere = prevSeg.walls !== false && nextSeg.walls !== false;
      // A real, confirmed bug (direct user screenshots circling actual
      // openings in the wall at Bank Shot's and Gauntlet Run's own
      // V-taper width-steps -- both PURE FLAT, no hills/slope involved on
      // either side): this cap used to only ever build when
      // `neighborIsSloped`, on the theory that two ordinary flat
      // segments' own rectangles "already meet flush" at a shared width
      // change. That's wrong -- the whole-hole Clipper union above only
      // ever unions each segment's own side RAIL (a thin strip offset at
      // that segment's own half-width), and two rails at two DIFFERENT
      // lateral offsets don't touch or overlap at all at the cross-
      // section where the width actually steps, union or not. That gap
      // was always real for a flat-flat width change too -- it just never
      // showed up before this session's new V-tapers (Bank Shot, Gauntlet
      // Run) because every earlier flat-flat width change in this roster
      // happened to be small enough, or the hole hadn't been screenshotted
      // at exactly that spot. Dropping the `neighborIsSloped` requirement
      // means this same already-correct cap (same capHalfWidth/capOffset
      // math either way) now also closes the pure-flat case -- Finale's
      // and Rolling Hills' own hills-involved steps are completely
      // unaffected (they already satisfied this condition before).
      if (hasWallsBothSidesHere && prevSeg.laneHalfWidth !== nextSeg.laneHalfWidth) {
        const outerHalf = Math.max(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth);
        const innerHalf = Math.min(prevSeg.laneHalfWidth, nextSeg.laneHalfWidth);
        const capHalfWidth = (outerHalf - innerHalf) / 2;
        const capOffset = (outerHalf + innerHalf) / 2;
        const rad = THREE.MathUtils.degToRad(prevSeg.angleDeg); // same heading on both sides
        const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
        const capThickness = 0.025; // matches WALL_THICKNESS
        for (const side of [1, -1] as const) {
          handles.push(
            addStaticBox(
              world, scene, WALL_MATERIAL,
              [capThickness, WALL_HEIGHT / 2, capHalfWidth],
              [wp[0] + perp[0] * capOffset * side, WALL_HEIGHT / 2, wp[1] + perp[1] * capOffset * side],
              yawQuaternion(rad),
              wallOpts,
            ),
          );
        }
      } else if (nextSeg.framePostsAtStart && hasWallsBothSidesHere && neighborIsSloped && prevSeg.laneHalfWidth === nextSeg.laneHalfWidth) {
        // Decorative framing posts -- direct user request, see
        // framePostsAtStart's own comment. Equal-width collinear
        // transitions normally need no patch at all (the two rails
        // already meet flush); this is purely an opt-in visual addition
        // on top of that, not a fix for any gap.
        const rad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
        const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
        // 1.4x -> 2.2x -- direct user follow-up, Side to Side: "ensure
        // theyre...HIGHER IN HEIGHT." Matches framePostsAtEnd's own post
        // height above exactly, so both ends of this hole's bridge read
        // as the same consistent pillar style, just taller than before.
        const postHeight = WALL_HEIGHT * 2.2;
        const postRadius = 0.028;
        for (const side of [1, -1] as const) {
          const px = wp[0] + perp[0] * prevSeg.laneHalfWidth * side;
          const pz = wp[1] + perp[1] * prevSeg.laneHalfWidth * side;
          const postBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(px, postHeight / 2, pz));
          world.createCollider(
            RAPIER.ColliderDesc.cylinder(postHeight / 2, postRadius).setFriction(WALL_FRICTION).setRestitution(WALL_RESTITUTION),
            postBody,
          );
          const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(postRadius, postRadius, postHeight, 12), WALL_MATERIAL);
          postMesh.position.set(px, postHeight / 2, pz);
          postMesh.castShadow = true;
          postMesh.receiveShadow = true;
          scene.add(postMesh);
          handles.push({ body: postBody, mesh: postMesh });
        }
      }
      continue;
    }

    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
    const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const hasWallsBothSides = prevSeg.walls !== false && nextSeg.walls !== false;

    // The whole-hole union before this loop already handles every
    // ordinary flat-to-flat bend. The hand-rolled miter/bridge/ribbon
    // system below is kept ONLY for a corner next to hills/slope terrain.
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

        // A real, confirmed bug fixed here (found from a user screenshot
        // circling it at Side to Side's own final bend, "weird extra
        // stuff"): this used to build at HILLY_WALL_HEIGHT (0.3) whenever
        // neighborIsSloped, on the theory that a sloped neighbor's own
        // wall is tall right up to the corner and the bridge needs to
        // match it (true for whatever hole originally motivated that --
        // an earlier, since-changed version of The Finale, per this
        // comment's own prior wording, not anything in the CURRENT
        // roster). But a bend's own waypoint sits EXACTLY at the sloped
        // segment's true end (u=+1/-1) -- and by this codebase's own
        // hard "every terrain height function is flush with 0 at both
        // true ends" guarantee (terrain.ts, enforced everywhere else:
        // BALL_SPAWN_Y, tee/cup placement), the real wall height AT that
        // exact point is always WALL_HEIGHT already tapered flat, never
        // the full peak. Forcing the bridge ribbon to the full peak
        // height right where the terrain's own wall has already tapered
        // back down produced a real, visible mismatched flap sticking up
        // past the terrain wall's own much shorter true height there.
        // Confirmed this was never actually exercised by any other hole
        // before Side to Side (every other neighborIsSloped bend in this
        // roster sits behind a flat buffer segment, not immediately next
        // to the sloped one) -- walked every hole's own segment list
        // directly rather than assuming, so this is zero regression risk
        // to anything else in the roster.
        const bridgeHeight = WALL_HEIGHT;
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
      // The water's real clearance has to account for the WIDEST segment
      // across this segment's own entire open run (not just its
      // immediate neighbors) -- see openRunClearanceHalfWidth's own
      // comment for the real "stepped, not rectangular" bug this fixes,
      // and spawnBeamWater's own comment for the original z-fighting bug
      // this whole mechanism exists for (a wider neighboring pad's
      // fairway extending past where the beam-width-only water started).
      const prevNeighbor = hole.segments[i - 1];
      const nextNeighbor = hole.segments[i + 1];
      const clearanceHalfWidth = openRunClearanceHalfWidth(hole.segments, i);
      // Only a WALLED neighbor's own edge is a real, un-bridged fairway
      // boundary needing an end cap (see spawnBeamWater's own comment) --
      // another walls:false segment (Balancing Act now chains two, beam
      // + final green) has no fairway edge there at all, same open
      // boundary as this beam's own side.
      const endNeighborHalfWidths: [number | undefined, number | undefined] = [
        prevNeighbor && prevNeighbor.walls !== false ? prevNeighbor.laneHalfWidth : undefined,
        nextNeighbor && nextNeighbor.walls !== false ? nextNeighbor.laneHalfWidth : undefined,
      ];
      // True only for the hole's own LAST segment -- see spawnBeamWater's
      // own capFarEndWater comment. Direct user follow-up, a screenshot
      // circling plain rough ground directly behind Balancing Act's cup:
      // "i need to see water behind in blue here as well."
      const isHolesTrueFarEnd = i === hole.segments.length - 1;
      handles.push(
        ...spawnBeamWater(
          scene, a, b, seg.laneHalfWidth, clearanceHalfWidth, endNeighborHalfWidths,
          seg.waterHalfSpan, seg.waterEndPadding, isHolesTrueFarEnd,
        ),
      );
    }
  }
  // `&& !hole.elevated` -- an elevated hole (Island Green) already builds
  // its own mound above, keyed off `elevated` specifically; a hole could
  // in principle set both flags (hasWaterHazard purely changes the OOB
  // splash message/sound in input.ts, independent of which mound path
  // built the visuals), and without this guard that would silently
  // double-build the same mound geometry, two overlapping slope meshes
  // z-fighting against each other.
  if (hole.hasWaterHazard && !hole.elevated) {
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
    const { position, angleRad, laneHalfWidth, segmentLocalU, terrain, terrainAmplitude, terrainLean } =
      resolvePathFraction(hole.segments, teeXY, obstacle.at);
    const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
    // Only matters for 'slider' (see spawnSlider's own comment) -- built
    // from the exact same segmentHeightFn the hills/slope segment loop
    // above already uses, via a throwaway HoleSegment carrying just the
    // three terrain fields this fraction's own real segment had, so a
    // slider landing on a hills/slope segment follows the IDENTICAL
    // height function the ball itself is actually rolling on, not a
    // second, hand-rederived approximation.
    const heightFn = segmentHeightFn({ length: 0, angleDeg: 0, laneHalfWidth, terrain, terrainAmplitude, terrainLean });
    const result = spawnObstacle(world, scene, obstacle, position, perp, angleRad, laneHalfWidth, WALL_HEIGHT, heightFn, segmentLocalU);
    handles.push(...result.handles);
    if (result.hazardZone) hazardZones.push(result.hazardZone);
    if (result.windZone) windZones.push(result.windZone);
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
    // scenery.ts's spawnScenery for why the per-segment scatter call
    // needs to check against ALL of these, not just one segment.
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
    // Single call with the full segment chain -- spawnScenery now walks
    // the real path and scatters around each segment's own midpoint/axis
    // instead of a straight tee-to-cup chord.
    const maxLaneHalfWidth = hole.segments.reduce((m, s) => Math.max(m, s.laneHalfWidth), 0);
    handles.push(...spawnScenery(
      world, scene,
      teeXY, holeXY,
      maxLaneHalfWidth, false, allLaneRects,
      hole.segments,
    ));
  }

  return { holeXY, teeXY, radius: hole.radius, handles, hazardZones, windZones };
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

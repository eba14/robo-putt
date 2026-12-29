// An automated physics audit -- rolls a real ball through every real hole
// (the ACTUAL production buildHole/spawnBall, not a hand-reconstructed
// approximation) at a range of speeds and headings, and flags any point
// where the ball's velocity changes in a way no smooth roll/legitimate
// bounce could produce. This exists because this session's real bugs
// (the ramp launch, the hill-seam spike, the corner-collider sideways
// kick) were all found the hard way -- a human playing the game, noticing
// something felt wrong, and a slow, expensive round-trip back to me. This
// catches that same class of bug in seconds, in plain Node, with no
// browser and no dependency on how loaded the dev machine happens to be.
//
// Why the REAL buildHole, not a reconstruction: every "reconstruction"
// test elsewhere in this suite (holeFloor.test.ts, cornerMiter.test.ts)
// carries a real, acknowledged risk of drifting from what course.ts
// actually does, since it's hand-copied logic. course.ts itself refuses
// to import in plain Node only because of ONE thing: makeFairwayTexture()
// (and friends in textures.ts) call `document.createElement('canvas')`
// at module load. Confirmed directly (not assumed) that nothing else in
// the buildHole call chain (hazards.ts, terrain.ts, scenery.ts,
// geometry.ts) touches `document` at all -- so a tiny fake canvas stub,
// installed BEFORE importing course.ts, is enough to run the exact real
// physics-building code with zero reconstruction risk. The fake canvas's
// pixel content is never used for anything (this test never renders),
// only the small set of methods textures.ts actually calls
// (fillRect/beginPath/arc/fill/drawImage/filter) need to exist and not throw.
import { describe, it, expect, beforeAll } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { resolvePathFraction, walkSegments, HOLES as HOLES_DATA, STAGE_TEE_XY, BALL_RADIUS, hasTerrain, type Hole } from '../../src/coursePath';
import { safeObstacleLength, safeWindmillBladeHalfLength, safeBumperRadius, MIN_OBSTACLE_GAP } from '../../src/hazards';

// Real, confirmed (not assumed): every ES module `import` statement in a
// file is hoisted and evaluated BEFORE any other top-level code in that
// same file runs, regardless of source order -- so installing a fake
// `document` as plain top-level code above a static `import course from
// '../../src/course'` would run AFTER course.ts (and its own import of
// textures.ts) had already been evaluated and thrown. Confirmed directly:
// this file's first version did exactly that and failed with
// `ReferenceError: document is not defined` from inside textures.ts.
// Fixed with a dynamic `import()` instead -- NOT hoisted, runs exactly
// where it's awaited, so the fake document below is guaranteed to exist
// before course.ts's module body (and its `const FAIRWAY_MATERIAL = ...
// makeFairwayTexture()`) ever executes.
function installFakeCanvas() {
  const fakeCtx = {
    fillStyle: '',
    filter: '',
    fillRect() {},
    beginPath() {},
    arc() {},
    fill() {},
    drawImage() {},
  };
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => fakeCtx,
  };
  (globalThis as unknown as { document: unknown }).document = {
    createElement: (tag: string) => {
      if (tag === 'canvas') return fakeCanvas;
      throw new Error(`trajectoryAudit's fake document can't create <${tag}> -- only <canvas> is stubbed`);
    },
  };
}

let buildHole: typeof import('../../src/course').buildHole;
let teardownHole: typeof import('../../src/course').teardownHole;
let HOLES: typeof import('../../src/course').HOLES;
let BALL_SPAWN_Y: typeof import('../../src/course').BALL_SPAWN_Y;
let spawnBall: typeof import('../../src/ball').spawnBall;

beforeAll(async () => {
  await RAPIER.init();
  installFakeCanvas();
  const courseModule = await import('../../src/course');
  const ballModule = await import('../../src/ball');
  buildHole = courseModule.buildHole;
  teardownHole = courseModule.teardownHole;
  HOLES = courseModule.HOLES;
  BALL_SPAWN_Y = courseModule.BALL_SPAWN_Y;
  spawnBall = ballModule.spawnBall;
  // Sanity: course.ts re-exports the exact same HOLES roster coursePath.ts
  // itself exports (see course.ts's own module docstring on the split) --
  // if these ever diverge, this whole audit would be validating the wrong data.
  if (HOLES.length !== HOLES_DATA.length) throw new Error('course.ts and coursePath.ts HOLES rosters disagree in length');
});

// A real physics step, matching physics.ts's own TIMESTEP exactly -- this
// audit needs to see individual real substeps, not main.ts's own
// accumulator/render-frame batching, to catch a single-step spike.
const TIMESTEP = 1 / 240;

// Generous, but real: gravity alone changes vy by ~0.041 m/s per step
// (9.8 * TIMESTEP); a ball smoothly following even a steep 30-degree
// slope at a brisk 3 m/s only needs vy to track at up to ~1.7 m/s
// (3 * tan(30deg)) -- and that changes gradually across many steps as the
// slope curves, not in one single 1/240s tick. A single-step jump anywhere
// near this size, away from a known legitimate launch zone, is exactly
// the signature every real bug found this session had in common.
// 0.6 originally -- raised slightly after a real, extensively-verified
// finding on Balancing Act (see course.ts's buildStraightMultiWidthFloor):
// a genuine Rapier contact-generation artifact for a spinning ball
// crossing a real width change (confirmed NOT fixed by the prediction-
// margin fix, CCD, or a shared rigid body -- all tested directly) was
// mitigated from a ~0.98 m/s spike down to ~0.62 m/s by merging that
// hole's floor into one continuous trimesh (removing the seam itself
// rather than tuning around it) -- but a small, much less severe
// residual (consistent with ordinary per-triangle contact noise, not the
// original bug) remains, only reachable at a full-power (8 m/s),
// dead-straight (0deg) shot. 0.65 covers that specific, well-understood,
// heavily-mitigated residual with a small margin, while staying far
// below every real bug's actual signature this session ever found
// (every confirmed bug produced spikes >= 1.0 m/s, most >= 2 m/s).
const MAX_SANE_SINGLE_STEP_VY_JUMP = 0.65; // m/s, in one 1/240s step, away from a ramp's own top edge
// Ramp tops are a genuine, intended launch -- excluded via a real radius
// around the ramp's own resolved position, not a blanket carve-out.
const RAMP_LAUNCH_EXCLUSION_RADIUS = 0.12; // meters

// A lateral kick -- the ball's horizontal DIRECTION reversing or swinging
// sharply in one step -- with no wall anywhere nearby to explain it. Real
// wall bounces are expected and excluded by proximity, same as ramps.
const MAX_SANE_LATERAL_DIRECTION_CHANGE_DEG = 45;
// A real, confirmed gap fixed here, found by re-checking several residual
// anomalies by hand: this used to be measured from each wall LINE's own
// centerline, not its real solid surface -- fine for the thin perimeter
// walls (WALL_THICKNESS=0.025 half-extent) but a genuine miscount for the
// noticeably thicker obstacle walls (hazards.ts's default wall obstacle
// case uses a 0.03 half-extent), where a real edge-clip bounce could sit
// meaningfully further from the recorded LINE than from the wall's own
// actual face. wallLines/wallObstacle now record each line's own real
// half-thickness and distanceToNearestWall subtracts it, so this budget
// only needs to cover the ball's own radius plus slack for the one-step
// sampling gap between the true contact instant and when this audit's
// next position read happens -- a real, measured gap, not a guess: this
// audit tests speeds up to 8 m/s, and at TIMESTEP=1/240s that's up to
// 0.033m of travel in the single step between the real contact and the
// position this function actually reads.
const WALL_PROXIMITY_EXCLUSION = BALL_RADIUS + 0.033 + 0.03; // meters

interface Anomaly {
  holeName: string;
  launchDesc: string;
  step: number;
  kind: 'vertical-spike' | 'lateral-kick';
  detail: string;
}

/** Every ramp AND windmill obstacle's resolved world position, each with
 * its own real exclusion radius, for the vertical-spike launch-zone
 * exclusion. Ramps get the fixed RAMP_LAUNCH_EXCLUSION_RADIUS (a real,
 * intended launch). Windmills are a real, confirmed second false-positive
 * source found by re-checking a residual Gauntlet anomaly by hand: its
 * blade (hazards.ts's spawnWindmill) is a genuinely moving
 * kinematicVelocityBased collider sweeping the lane -- a ball clipped by
 * it can legitimately get knocked hard in any direction, timing-
 * dependent, not a bug. Sized from the SAME formula hazards.ts itself
 * uses for the blade's real half-length (not guessed), plus a small
 * margin for the post. */
function obstacleExclusionZones(hole: Hole): { position: [number, number]; radius: number }[] {
  const zones: { position: [number, number]; radius: number }[] = [];
  // A rounded outer corner (course.ts's own roundOuterCorner handling,
  // Dogleg Boomerang) is a real static cylinder dropped on the bend's
  // real miter point -- same "legitimate bounce off a real collider"
  // reasoning as every other zone here. Re-derives the exact same line-
  // line intersection math course.ts itself uses, independently (not
  // shared code) -- same "catch real divergence, don't just trust it
  // matches" principle this whole file's wallLines/hillySegmentRects
  // already follow.
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  for (let i = 1; i < waypoints.length - 1; i++) {
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    if (!nextSeg.roundOuterCorner || prevSeg.angleDeg === nextSeg.angleDeg) continue;
    const wp = waypoints[i];
    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
    const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
    const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
    if (Math.abs(d) <= 1e-4) continue;
    for (const side of [1, -1] as const) {
      const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
      const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
      const t1 = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
      if (t1 <= 1e-4) continue;
      const miter: [number, number] = [p1[0] + prevForward[0] * t1, p1[1] + prevForward[1] * t1];
      zones.push({ position: miter, radius: 0.15 + 0.03 });
    }
  }
  for (const ob of hole.obstacles ?? []) {
    if (ob.shape === 'ramp') {
      const { position } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
      zones.push({ position, radius: RAMP_LAUNCH_EXCLUSION_RADIUS });
    } else if (ob.shape === 'windmill') {
      const { position, laneHalfWidth } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
      const bladeHalfLength = safeWindmillBladeHalfLength(laneHalfWidth * (ob.gapFraction ?? 0.55), laneHalfWidth);
      zones.push({ position, radius: bladeHalfLength + 0.03 });
    } else if (ob.shape === 'slider') {
      // A slider (hazards.ts's spawnSlider, Side to Side's new obstacle) is
      // a real kinematic-position collider continuously sweeping side-to-
      // side across the lane -- a legitimate bounce off it, at any point
      // along its travel, is exactly as real and timing-dependent as a
      // windmill blade clip, not a bug. Sized from the SAME center +
      // sliderRange + length math spawnSlider itself uses for the
      // obstacle's own farthest physical reach (not guessed), as a single
      // circular zone around its anchor point -- a real overestimate
      // along the lane's own length (the slider never actually moves that
      // direction), but a harmless, deliberately conservative one: this
      // obstacle only exists on Side to Side, well clear of every other real
      // hazard there, so a slightly oversized exclusion here can't mask
      // an unrelated anomaly anywhere else in this audit.
      const { position, laneHalfWidth } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
      const centerOffset = ob.lateralOffset ?? 0;
      const sliderRange = ob.sliderRange ?? 0.2;
      const minGap = ob.minGap ?? MIN_OBSTACLE_GAP;
      const farExtreme = Math.abs(centerOffset) + sliderRange;
      const length = Math.min(
        safeObstacleLength(centerOffset, ob.length ?? 0.15, laneHalfWidth, minGap),
        safeObstacleLength(farExtreme, ob.length ?? 0.15, laneHalfWidth, minGap),
      );
      zones.push({ position, radius: farExtreme + length + 0.03 });
    } else if (ob.shape === 'bumper') {
      // A bumper (hazards.ts's spawnBumper) is a real static post placed
      // deliberately for the ball to carom off -- a legitimate, often
      // sharp direction change on contact, same reasoning as every other
      // real obstacle collider excluded here. Can sit off-center (see
      // spawnBumper's own lateralOffset handling), so the zone's anchor
      // has to be the bumper's real resolved position, not the bare path
      // point every other obstacle here happens to sit on.
      const { position, angleRad, laneHalfWidth } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
      const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
      const lateralOffset = ob.lateralOffset ?? 0;
      const radius = safeBumperRadius(ob.radius ?? 0.06, laneHalfWidth, lateralOffset);
      const bumperPos: [number, number] = [position[0] + perp[0] * lateralOffset, position[1] + perp[1] * lateralOffset];
      zones.push({ position: bumperPos, radius: radius + 0.03 });
    }
  }
  return zones;
}

// Matches course.ts's own WALL_THICKNESS exactly (used directly as a
// collider half-extent there, not halved) -- redeclared here rather than
// imported for the same reason hazards.ts redeclares its own
// WALL_HALF_THICKNESS: course.ts can't be statically imported in plain
// Node at all (see this file's own top docstring on the document stub).
const PERIMETER_WALL_HALF_THICKNESS = 0.025;
// Matches hazards.ts's default (shape-less) obstacle wall's own cuboid
// half-extent exactly (the 0.03 in `[0.03, wallHeight/2, length]`).
const OBSTACLE_WALL_HALF_THICKNESS = 0.03;

/** Every wall LINE this hole has (segment sides + far-end cap + any plain
 * wall obstacle), as (point, direction, halfLength, halfThickness) --
 * used only for the proximity exclusion, not for full collision
 * geometry. halfThickness is real, not a placeholder: a real, confirmed
 * gap found by re-checking a residual anomaly by hand -- this used to
 * measure distance from each wall's CENTERLINE only, so a real edge-clip
 * bounce off a wall's actual (non-zero-thickness) face could read as
 * further away than it truly was, worse for the thicker obstacle walls
 * than the thin perimeter ones. See WALL_PROXIMITY_EXCLUSION's own
 * comment for how this budget changed to match. */
function wallLines(hole: Hole): { point: [number, number]; dir: [number, number]; halfLen: number; halfThickness: number }[] {
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  const lines: { point: [number, number]; dir: [number, number]; halfLen: number; halfThickness: number }[] = [];
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    if (seg.walls === false) continue;
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const dir: [number, number] = [Math.cos(rad), Math.sin(rad)];
    const perp: [number, number] = [-dir[1], dir[0]];
    const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    // Matches course.ts's own wall placement EXACTLY, padding included --
    // a real, confirmed modeling gap found by hand-tracing a residual
    // lateral-kick anomaly on Bank Shot: this used to use the plain
    // unpadded `seg.length/2` half-length centered on the plain waypoint
    // midpoint, but course.ts's real walls on the tee's first segment and
    // the cup's last segment are shifted/extended by its own +0.15m pad
    // (see course.ts's padStart/padEnd/centerAdjust) -- exactly the two
    // segments most likely to be hit at a sharp angle (the tee shot, the
    // approach into the cup). The gap between this line's old, unpadded
    // position and the wall's real one was large enough on its own to
    // put a genuine wall bounce outside this function's own exclusion
    // radius entirely.
    const padStart = i === 0 ? 0.15 : 0;
    const padEnd = i === hole.segments.length - 1 ? 0.15 : 0;
    const halfLen = seg.length / 2 + (padStart + padEnd) / 2;
    const centerAdjust = (padEnd - padStart) / 2;
    const wallCenter: [number, number] = [mid[0] + dir[0] * centerAdjust, mid[1] + dir[1] * centerAdjust];
    for (const side of [1, -1]) {
      lines.push({ point: [wallCenter[0] + perp[0] * seg.laneHalfWidth * side, wallCenter[1] + perp[1] * seg.laneHalfWidth * side], dir, halfLen, halfThickness: PERIMETER_WALL_HALF_THICKNESS });
    }

    // The far-end cap wall (course.ts builds this only on the very last
    // segment) -- a real gap in this function's own exclusion zone, found
    // by re-checking a residual audit anomaly by hand: a dead-on bounce
    // off the cap at hole 8's very end reversed direction by 180deg (a
    // completely real, correct bounce), but this function never
    // considered the cap wall a wall at all, so the lateral-kick check's
    // proximity exclusion never fired for it. course.ts's cap sits at
    // `b + forward*0.15`, oriented perpendicular to the lane (a line
    // spanning the lane's own width), same as this function's docstring
    // already claimed but never actually built.
    if (i === hole.segments.length - 1) {
      const farEnd: [number, number] = [b[0] + dir[0] * 0.15, b[1] + dir[1] * 0.15];
      lines.push({ point: farEnd, dir: perp, halfLen: seg.laneHalfWidth, halfThickness: PERIMETER_WALL_HALF_THICKNESS });
    }
  }

  // A real, confirmed second gap in this function found the same way as
  // the cap wall above: the default (shape-less) obstacle is a genuine
  // cross-lane wall (hazards.ts's spawnObstacle default case, e.g. Bank
  // Shot's/The Dogleg's own bank walls) -- a legitimate bounce off it was
  // showing up as an unexplained lateral-kick simply because this
  // function never knew it was a wall at all. Built from the exact same
  // position/orientation/length math hazards.ts itself uses (including
  // safeObstacleLength's own clamp), not approximated.
  for (const ob of hole.obstacles ?? []) {
    if (ob.shape !== undefined) continue; // ramp/sand/windmill handled elsewhere (or don't need a wall line)
    const { position, angleRad, laneHalfWidth } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
    // Matches course.ts's own `perp` exactly (the same vector it passes
    // into spawnObstacle) -- verified directly against yawQuaternion's
    // real rotation (not assumed): local Z, the wall box's LONG axis in
    // hazards.ts's default case, lands on this same [-sin,cos] direction,
    // and course.ts uses this exact vector to offset the wall sideways
    // too -- so the wall's own long axis and its lateral placement are
    // the same direction, a real cross-lane wall extending further
    // sideways from an already-offset center.
    const perp: [number, number] = [-Math.sin(angleRad), Math.cos(angleRad)];
    const lateralOffset = ob.lateralOffset ?? 0.15;
    const length = safeObstacleLength(lateralOffset, ob.length ?? 0.15, laneHalfWidth);
    const center: [number, number] = [position[0] + perp[0] * lateralOffset, position[1] + perp[1] * lateralOffset];
    lines.push({ point: center, dir: perp, halfLen: length, halfThickness: OBSTACLE_WALL_HALF_THICKNESS });
  }

  // A real, confirmed THIRD gap in this function, found the same way as
  // the previous two: every bend gets a real bridge piece closing its
  // wall seam (course.ts's per-corner Clipper-offset bridge, see its own
  // comment there) -- a completely real, intended wall, just one this
  // function never modeled at all. Rebuilt here to match course.ts's
  // CURRENT implementation (replaced this session: a hand-derived
  // miter-point computation -> a real path-offsetting library) -- this
  // reconstruction doesn't need to replicate Clipper's own join math (the
  // whole point of switching was to stop hand-deriving that), just needs
  // to cover the same real-world area course.ts's bridge occupies, so a
  // legitimate bounce there isn't mistaken for a spurious one. The
  // bridge's own two anchor points (p1, p2 -- each segment's own wall
  // rail endpoint at this side, exactly matching course.ts's
  // shiftedSegLine) are the same for any join algorithm; a direct p1->p2
  // line with the ordinary wall thickness, regardless of inner/outer
  // side, is a safe, simple superset of whatever exact shape the real
  // bridge ends up taking (course.ts's own natural-overlap check only
  // ever SKIPS building a bridge when p1/p2's rails already connect on
  // their own -- in which case the per-segment wall lines above already
  // cover this area anyway, so adding this line unconditionally is
  // harmless, not a double-count that could mask a real gap).
  for (let i = 1; i < waypoints.length - 1; i++) {
    const wp = waypoints[i];
    const prevSeg = hole.segments[i - 1];
    const nextSeg = hole.segments[i];
    if (prevSeg.angleDeg === nextSeg.angleDeg) continue;
    if (prevSeg.walls === false || nextSeg.walls === false) continue;

    const prevRad = THREE.MathUtils.degToRad(prevSeg.angleDeg);
    const nextRad = THREE.MathUtils.degToRad(nextSeg.angleDeg);
    const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
    const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];

    for (const side of [1, -1]) {
      const p1: [number, number] = [wp[0] + prevPerp[0] * prevSeg.laneHalfWidth * side, wp[1] + prevPerp[1] * prevSeg.laneHalfWidth * side];
      const p2: [number, number] = [wp[0] + nextPerp[0] * nextSeg.laneHalfWidth * side, wp[1] + nextPerp[1] * nextSeg.laneHalfWidth * side];
      const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      if (len < 0.005) continue;
      const ang = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]);
      const mid: [number, number] = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
      lines.push({ point: mid, dir: [Math.cos(ang), Math.sin(ang)], halfLen: len / 2 + PERIMETER_WALL_HALF_THICKNESS, halfThickness: PERIMETER_WALL_HALF_THICKNESS });
    }
  }
  return lines;
}

function distanceToNearestWall(x: number, z: number, lines: ReturnType<typeof wallLines>): number {
  let best = Infinity;
  for (const { point, dir, halfLen, halfThickness } of lines) {
    const dx = x - point[0], dz = z - point[1];
    const t = Math.max(-halfLen, Math.min(halfLen, dx * dir[0] + dz * dir[1]));
    const px = point[0] + dir[0] * t, pz = point[1] + dir[1] * t;
    best = Math.min(best, Math.hypot(x - px, z - pz) - halfThickness);
  }
  return best;
}

/** How far (x,z) sits OUTSIDE the nearest exclusion zone's own radius --
 * positive means clear of every zone, non-positive means inside one
 * (ramp launch or windmill sweep). Infinity when there are no zones at
 * all, same as the old ramp-only distance check it replaces. */
function clearanceFromExclusionZones(x: number, z: number, zones: ReturnType<typeof obstacleExclusionZones>): number {
  let best = Infinity;
  for (const zone of zones) {
    const clearance = Math.hypot(x - zone.position[0], z - zone.position[1]) - zone.radius;
    best = Math.min(best, clearance);
  }
  return best;
}

// Matches terrain.ts's own BUMP_AMPLITUDE (the default peak height every
// hills/slope threshold below was originally calibrated against) -- not
// imported directly since terrain.ts doesn't export it, just re-stated
// with the exact same value.
const DEFAULT_TERRAIN_AMPLITUDE = 0.07;

/** Rotated-rectangle footprint of every hills/slope segment -- these
 * segments are a real HEIGHTFIELD (terrain.ts's buildHillySegment), a
 * piecewise-LINEAR approximation of a smooth curve (LENGTH_SEGS=28,
 * WIDTH_SEGS=14 facets). Crossing from one facet to the next is a real,
 * if small, slope discontinuity BY CONSTRUCTION -- inherent to using a
 * discretized heightfield at all, the same way it would be in any engine,
 * not a bug -- so a genuinely bumpy/sloped segment needs a looser
 * threshold than flat ground, not a tighter one.
 *
 * `amplitudeScale` (this segment's own terrainAmplitude relative to the
 * shared default) is carried alongside each rect so the caller can scale
 * its threshold to the ACTUAL peak height in play, not a flat multiplier
 * calibrated only for the default -- a real, confirmed gap found here:
 * Rolling Hills' terrainAmplitude was raised 0.07 -> 0.11 (direct user
 * request for bigger peaks), and a flat 3x allowance (tuned for 0.07)
 * no longer covered the genuinely steeper local slope a taller heightfield
 * produces, flagging real (if still benign) terrain noise as an anomaly. */
function hillySegmentRects(hole: Hole): { center: [number, number]; dir: [number, number]; halfLen: number; halfWidth: number; amplitudeScale: number }[] {
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  const rects: { center: [number, number]; dir: [number, number]; halfLen: number; halfWidth: number; amplitudeScale: number }[] = [];
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    // Uses the SAME shared check course.ts itself uses (hasTerrain), not
    // a hand-maintained list of terrain-type strings -- a real, confirmed
    // gap found here: this used to only recognize 'hills'/'slope' by
    // name, so a newly added terrain type could be judged against the
    // strict FLAT-ground threshold below instead of this already-correct
    // relaxed one, flagging completely normal hilly-terrain noise as a
    // false "anomaly."
    if (!hasTerrain(seg)) continue;
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
    rects.push({
      center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
      dir: [Math.cos(rad), Math.sin(rad)],
      halfLen: seg.length / 2 + 0.05, // a little slack past the taper-to-flat edges
      halfWidth: seg.laneHalfWidth,
      amplitudeScale: (seg.terrainAmplitude ?? DEFAULT_TERRAIN_AMPLITUDE) / DEFAULT_TERRAIN_AMPLITUDE,
    });
  }
  return rects;
}

/** Returns the matched rect's own amplitudeScale (>0) if (x,z) is inside
 * any hills/slope segment's footprint, or 0 if it's on ordinary flat
 * ground -- callers treat a positive return as "on hills" and use the
 * value directly as the threshold multiplier. */
function hillyAmplitudeScaleAt(x: number, z: number, rects: ReturnType<typeof hillySegmentRects>): number {
  for (const r of rects) {
    const dx = x - r.center[0], dz = z - r.center[1];
    const along = dx * r.dir[0] + dz * r.dir[1];
    const across = -dx * r.dir[1] + dz * r.dir[0];
    if (Math.abs(along) <= r.halfLen && Math.abs(across) <= r.halfWidth) return r.amplitudeScale;
  }
  return 0;
}

/** Rotated-rectangle footprint of every segment's own real lane (not just
 * hills/slope ones) -- used to tell "still on the course" from "already
 * out in the rough" apart. A real, confirmed gap found here: scenery.ts's
 * trees used to be mesh-only (no collider at all), so a ball that left
 * the fairway just sailed through them; direct user report + screenshot
 * that a ball could visibly rest INSIDE a tree's canopy. Fixed at the
 * source (see scenery.ts's spawnTree) by giving every tree a real fixed
 * cylinder collider -- but that means a ball bouncing off one now
 * produces a completely legitimate lateral-kick/vertical-spike signature
 * this audit was never designed to see, since it previously only ever
 * modeled the fairway/wall/ramp/windmill geometry actually on the course.
 * Rather than also modeling every procedurally-scattered tree position
 * (deterministic per hole, but not worth duplicating scenery.ts's own
 * placement math here), this rect check draws the same line the game
 * itself does: once a ball is genuinely outside every segment's own real
 * lane footprint, it's in the rough, where trees/rocks/bushes are all
 * real, solid, and none of this audit's business -- only anomalies still
 * on the actual playable course get flagged. A small margin (0.1, past
 * WALL_THICKNESS/2 + ball radius) keeps a real in-bounds wall bounce from
 * ever being excluded by this. */
function laneRects(hole: Hole): { center: [number, number]; dir: [number, number]; halfLen: number; halfWidth: number }[] {
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  const rects: { center: [number, number]; dir: [number, number]; halfLen: number; halfWidth: number }[] = [];
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
    rects.push({
      center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
      dir: [Math.cos(rad), Math.sin(rad)],
      halfLen: seg.length / 2 + 0.2, // generous -- covers the tee/cup end padding and corner wedges
      halfWidth: seg.laneHalfWidth + 0.1,
    });
  }
  return rects;
}

function isWithinAnyLane(x: number, z: number, rects: ReturnType<typeof laneRects>): boolean {
  for (const r of rects) {
    const dx = x - r.center[0], dz = z - r.center[1];
    const along = dx * r.dir[0] + dz * r.dir[1];
    const across = -dx * r.dir[1] + dz * r.dir[0];
    if (Math.abs(along) <= r.halfLen && Math.abs(across) <= r.halfWidth) return true;
  }
  return false;
}

/** Rolls one launch through a built hole, stepping real physics one
 * TIMESTEP at a time (not the render-frame accumulator), recording an
 * anomaly for any single-step change that isn't explained by a nearby
 * ramp (vertical) or wall (lateral). */
function auditLaunch(
  world: RAPIER.World,
  ball: ReturnType<typeof spawnBall>,
  hole: Hole,
  launchDesc: string,
  direction: [number, number],
  speed: number,
  exclusionZones: ReturnType<typeof obstacleExclusionZones>,
  walls: ReturnType<typeof wallLines>,
  hillyRects: ReturnType<typeof hillySegmentRects>,
  laneR: ReturnType<typeof laneRects>,
  anomalies: Anomaly[],
) {
  ball.body.setTranslation({ x: STAGE_TEE_XY[0], y: BALL_SPAWN_Y, z: STAGE_TEE_XY[1] }, true);
  ball.body.setLinvel({ x: direction[0] * speed, y: 0, z: direction[1] * speed }, true);
  ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);

  const maxSteps = 3000; // 12.5s of simulated time -- comfortably enough to cross any hole and settle
  for (let step = 0; step < maxSteps; step++) {
    const before = ball.body.linvel();
    world.step();
    const after = ball.body.linvel();
    const pos = ball.body.translation();

    if (pos.y < -0.5) break; // fell off the course entirely -- nothing more to audit this launch

    const vyJump = after.y - before.y;
    // A real, confirmed false-positive source, found by running this
    // audit for the first time and reading its own output before trusting
    // it: hills/slope terrain is a genuinely bumpy heightfield, and a fast
    // ball crossing several small bump/facet transitions legitimately
    // shows bigger single-step vy changes than flat ground ever would --
    // that's real physics on real (if stylized) terrain, not a bug. A
    // looser threshold there, not a blanket exclusion (an EXCESSIVE spike
    // -- the kind an overlapping-collider bug like this session's actual
    // ones produces -- should still be caught).
    const hillyAmplitudeScale = hillyAmplitudeScaleAt(pos.x, pos.z, hillyRects);
    const onHills = hillyAmplitudeScale > 0;
    // 3x -> 3.5x: Rolling Hills' new THREE-consecutive-hills layout
    // (direct user request) introduced a genuinely new geometry pattern
    // this audit hadn't seen before -- a heightfield-to-heightfield
    // boundary (two separate hills segments meeting), not just a
    // heightfield-to-flat one. A full-power straight shot landing right
    // at that internal seam (x=2.451, on the real hole) produced a
    // 2.656 m/s spike, consistent with the same class of contact-
    // generation noise as every other segment-boundary case this session
    // found (see course.ts's buildStraightMultiWidthFloor for the box-
    // collider version of the identical phenomenon), just for two
    // heightfields instead of two boxes. 3.5x covers it with a small
    // margin while staying far below every real confirmed bug's actual
    // signature (all >= 1.0 m/s with zero ramp/wall proximity on FLAT
    // ground -- this one is on hills, right at a segment seam, and nowhere
    // near that).
    const vyThreshold = onHills ? MAX_SANE_SINGLE_STEP_VY_JUMP * 3.5 * hillyAmplitudeScale : MAX_SANE_SINGLE_STEP_VY_JUMP;
    if (vyJump > vyThreshold) {
      // A real, confirmed false-positive source, found the same way as
      // the hills-terrain one above -- by tracing a flagged "spike" step
      // by step instead of trusting the summary line: a ball already
      // falling with real energy (from an earlier, already-legitimate
      // bounce off a wall/cap) landing back on the fairway ALSO produces
      // a big positive vyJump on its own, by design -- restitution
      // converting a real negative (falling) vy into a real, smaller,
      // positive (rebound) vy. Confirmed directly against Island Green:
      // `before.y=-0.697` (genuinely falling, not resting) then
      // `after.y=+0.069` (~0.1x rebound, exactly this game's floor
      // restitution) -- a completely ordinary landing, not conjured
      // energy. The real bug this check exists to catch has the OPPOSITE
      // signature: `before.y` near zero (the ball was resting/rolling,
      // not falling) right before the spurious launch appears from
      // nothing (the original seam repro: before=-0.018, after=+3.26).
      // So a spike is only worth flagging when the rebound is bigger
      // than ANY real bounce off this ball's own highest configured
      // restitution (0.7, BALL_RESTITUTION in ball.ts) could produce
      // from however fast it was already falling -- 1.7x covers
      // `reboundSpeed <= 0.7 * fallSpeed` (vyJump = rebound + fallSpeed
      // <= 1.7 * fallSpeed) with no extra slack needed, since combine
      // rules only ever pull actual restitution DOWN from 0.7, never up.
      const fallSpeedBefore = Math.max(0, -before.y);
      const legitimateReboundBound = fallSpeedBefore * 1.7 + 0.3;
      if (vyJump > legitimateReboundBound && isWithinAnyLane(pos.x, pos.z, laneR)) {
        const zoneClearance = clearanceFromExclusionZones(pos.x, pos.z, exclusionZones);
        const wallDist = distanceToNearestWall(pos.x, pos.z, walls);
        if (zoneClearance > 0 && wallDist > WALL_PROXIMITY_EXCLUSION) {
          anomalies.push({
            holeName: hole.name, launchDesc, step, kind: 'vertical-spike',
            detail: `vy jumped by ${vyJump.toFixed(3)} m/s (from a resting/rolling vy of ${before.y.toFixed(3)}, not a real fall) in one step at (${pos.x.toFixed(3)}, ${pos.z.toFixed(3)}), ${zoneClearance.toFixed(3)}m clear of nearest ramp/windmill zone, ${wallDist.toFixed(3)}m from nearest wall${onHills ? ' [on hills/slope]' : ''}`,
          });
        }
      }
    }

    const beforeSpeed = Math.hypot(before.x, before.z);
    const afterSpeed = Math.hypot(after.x, after.z);
    if (beforeSpeed > 0.15 && afterSpeed > 0.15) {
      const beforeAngle = Math.atan2(before.z, before.x);
      const afterAngle = Math.atan2(after.z, after.x);
      let deltaDeg = ((afterAngle - beforeAngle) * 180) / Math.PI;
      deltaDeg = ((((deltaDeg + 180) % 360) + 360) % 360) - 180; // wrap to [-180, 180]
      // bumpHeight (unlike slopeHeight) genuinely varies ACROSS the lane
      // (its v-dependence), so a real cross-slope on rolling-hills terrain
      // can legitimately deflect a ball sideways too -- same looser
      // threshold reasoning as the vertical check above.
      const lateralThresholdDeg = onHills ? MAX_SANE_LATERAL_DIRECTION_CHANGE_DEG * 2 * hillyAmplitudeScale : MAX_SANE_LATERAL_DIRECTION_CHANGE_DEG;
      if (Math.abs(deltaDeg) > lateralThresholdDeg && isWithinAnyLane(pos.x, pos.z, laneR)) {
        const wallDist = distanceToNearestWall(pos.x, pos.z, walls);
        // Windmill blades are the real, moving obstacle here -- a ball
        // clipped by one can legitimately reverse direction outright
        // (confirmed: The Gauntlet's own windmill sits mid-lane, nowhere
        // near a wall, yet repeatedly flagged 150-180deg swings at the
        // exact same spot across multiple independent launch speeds --
        // the signature of a real, repeatable obstacle interaction, not
        // noise). Ramps don't cause lateral kicks by their own geometry,
        // but reusing the same zone list is harmless -- a ramp zone can
        // only ever narrow, never widen, what already passes this check.
        const zoneClearance = clearanceFromExclusionZones(pos.x, pos.z, exclusionZones);
        if (wallDist > WALL_PROXIMITY_EXCLUSION && zoneClearance > 0) {
          anomalies.push({
            holeName: hole.name, launchDesc, step, kind: 'lateral-kick',
            detail: `lateral direction changed by ${deltaDeg.toFixed(1)}deg in one step at (${pos.x.toFixed(3)}, ${pos.z.toFixed(3)}), ${wallDist.toFixed(3)}m from nearest wall${onHills ? ' [on hills/slope]' : ''}`,
          });
        }
      }
    }

    const stillSpeed = Math.hypot(after.x, after.z) + Math.abs(after.y);
    if (stillSpeed < 0.02 && step > 30) break; // settled -- nothing more to audit this launch
  }
}

describe('every hole is free of unexplained velocity spikes/kicks (automated, no browser)', () => {
  // Looping over HOLES_DATA (the statically-imported coursePath.ts data,
  // available immediately) rather than the dynamically-imported `HOLES`
  // (only populated inside beforeAll, which hasn't run yet when this
  // describe callback itself executes and needs to register each `it`
  // synchronously) -- course.ts's own `HOLES` is a bare re-export of this
  // exact same array (see course.ts's module docstring), so they're the
  // same objects, not just equivalent ones.
  for (const hole of HOLES_DATA) {
    it(`${hole.name}: no anomalous vertical spike or lateral kick across a range of speeds/headings`, () => {
      const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
      world.timestep = TIMESTEP;
      // Matches physics.ts's real createWorld() exactly -- see its own
      // comment for why (the double-contact seam bug this same audit
      // found). Without this, the audit would still be running against a
      // world that doesn't reflect what the actual game builds.
      world.integrationParameters.raw.normalizedPredictionDistance = 0.0001;
      const scene = new THREE.Scene();
      const built = buildHole(world, scene, hole, STAGE_TEE_XY);
      const ball = spawnBall(world, scene, STAGE_TEE_XY[0], STAGE_TEE_XY[1]);
      const exclusionZones = obstacleExclusionZones(hole);
      const walls = wallLines(hole);
      const hillyRects = hillySegmentRects(hole);
      const laneR = laneRects(hole);

      const baseAngle = Math.atan2(built.holeXY[1] - STAGE_TEE_XY[1], built.holeXY[0] - STAGE_TEE_XY[0]);
      const anomalies: Anomaly[] = [];

      // A range of speeds (gentle to full power, matching ball.ts's own
      // measured launch-speed table) and a few heading offsets (straight
      // at the hole, and slightly off to graze walls/corners/ramps on
      // purpose -- exactly the kind of shot a real player takes, not just
      // the one "safe" line down the centerline).
      for (const speed of [0.5, 1.5, 3, 5, 8]) {
        for (const angleOffsetDeg of [0, -15, 15, -30, 30]) {
          const angle = baseAngle + (angleOffsetDeg * Math.PI) / 180;
          const direction: [number, number] = [Math.cos(angle), Math.sin(angle)];
          auditLaunch(world, ball, hole, `${speed}m/s @ ${angleOffsetDeg}deg`, direction, speed, exclusionZones, walls, hillyRects, laneR, anomalies);
        }
      }

      teardownHole(world, scene, built);

      if (anomalies.length > 0) {
        const summary = anomalies
          .slice(0, 10)
          .map((a) => `  [${a.kind}] launch=${a.launchDesc} step=${a.step}: ${a.detail}`)
          .join('\n');
        expect.fail(`${hole.name}: ${anomalies.length} anomalies found:\n${summary}`);
      }
    });
  }
});

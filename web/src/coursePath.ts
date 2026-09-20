/**
 * Pure course data/math -- the hole roster, the segment-path types, and
 * every helper that resolves a hole's geometry into plain numbers,
 * without touching THREE's canvas-based texture generation (textures.ts)
 * or Rapier. Split out of course.ts specifically so this half is
 * importable from a plain Node test (Vitest) with no DOM/canvas shim --
 * course.ts's own module-load-time `makeFairwayTexture()` call needs a
 * real `document`, which makes course.ts itself unimportable outside a
 * browser. Everything here is safe there: plain arithmetic plus
 * `THREE.MathUtils`, no canvas, no scene graph, no physics world.
 *
 * A hole's 2D layout coordinate (x, y) maps onto Three/Rapier's (x, z)
 * ground plane throughout this file -- y is height/up in both engines.
 */
import * as THREE from 'three';
import { FAIRWAY_TOP_Y } from './geometry';

export interface Obstacle {
  shape?: 'island' | 'sand' | 'ramp' | 'windmill';
  at: number; // 0..1 fraction of the WHOLE path's length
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
  terrain?: 'flat' | 'hills' | 'slope'; // default 'flat' -- see terrain.ts; only valid on an interior segment.
  // 'hills' = several small oscillating bumps (terrain.ts's bumpHeight).
  // 'slope' = one real uphill-then-downhill rise and fall (terrain.ts's
  // slopeHeight) -- both taper flush with a flat neighbor at either end,
  // so neither needs a permanent elevation change anywhere else in the
  // codebase (BALL_SPAWN_Y, sink detection, tee/cup placement all stay
  // "the fairway top is flat" as before).
}

export interface Hole {
  name: string;
  segments: HoleSegment[];
  radius: number; // cup radius
  difficulty: 'easy' | 'medium' | 'hard';
  par: number;
  obstacles?: Obstacle[];
  elevated?: boolean; // real-elevation island green -- see hazards.ts's spawnIslandMound
  hasWaterHazard?: boolean; // a segment with walls:false flanked by real water -- see input.ts's OOB handling
}

export const BALL_RADIUS = 0.02; // matches course/layout.py -- ~real golf ball radius
export const STAGE_TEE_XY: [number, number] = [0.4, 0];
export const DEFAULT_LANE_HALF_WIDTH = 0.5;

// Where the ball's resting Y goes anywhere it's set directly (spawnBall,
// and input.ts's per-hole reset) -- NOT a bare BALL_RADIUS. Using
// BALL_RADIUS alone silently starts the ball embedded FAIRWAY_TOP_Y deep
// *inside* the fairway collider. See course.ts's buildHole for the full
// history of why this matters -- every hole's tee sits on a flat,
// non-hilly segment, so this single constant is valid for every hole.
export const BALL_SPAWN_Y = FAIRWAY_TOP_Y + BALL_RADIUS;

/** Walks a hole's segment chain from `teeXY`, returning every waypoint
 * (tee, each interior joint, and the cup) plus the total path length --
 * the one shared source of truth every other path-aware helper below
 * (obstacle placement, camera framing, buildHole itself) is built on. */
export function walkSegments(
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
export function resolvePathFraction(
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
  // horizon, so the backdrop's lake/mountains were never in view by
  // default. This ratio puts the horizon just inside the top of frame.
  const heightDist = Math.max(1.3 * scale, boundingRadius * 0.55 + 0.8);

  return {
    position: [centroid[0] + perp[0] * lateralDist, heightDist, centroid[1] + perp[1] * lateralDist],
    target: [centroid[0], 0.1, centroid[1]],
  };
}

// --- the 9-hole roster --------------------------------------------------
// Par sequence 4,4,4,4,3,4,5,3,5 (fixed, per an explicit prior request).
// Every hole has a genuinely distinct shape from every other -- confirmed
// deliberately, not incidentally, after the first pass left holes 1 and 2
// reading as near-identical (both "one straight lane + one wall"):
//   1 straight, zero hazards (pure distance judgment)
//   2 a real two-segment bend with a wall right after the turn
//   3 a three-segment zigzag (true S-curve, not one bend)
//   4 straight with a hilly interior segment
//   5 short, elevated island green (real visible elevation -- hazards.ts)
//   6 straight, windmill bracketed by two walls (a "gauntlet" pinch)
//   7 a sharp ~90 degree L-bend (the longest bend-hole)
//   8 a narrow open water crossing (no side walls on the middle segment)
//   9 the longest hole: hills + two bends + sand + ramp
// Length/hazard density scales with par tier: the two par-3s (5, 8) are
// the shortest/simplest despite each carrying one real hazard; the two
// par-5s (7, 9) are the longest/most complex; the four par-4s (1, 2, 3, 6)
// step up in hazard complexity from hole 1's none to hole 6's pinch.
export const HOLES: Hole[] = [
  {
    // Longer AND narrower than the original -- direct user feedback that
    // a wide, hazard-free straight hole was trivial for a par 4. Stays
    // the one deliberately hazard-free hole (still structurally distinct
    // from hole 2's bend, per its own regression test below), but a
    // narrower lane over a longer distance makes keeping a clean line
    // genuinely matter, not just raw power judgment.
    name: 'The Long Green', difficulty: 'easy', par: 4, radius: 0.07,
    segments: [{ length: 4.6, angleDeg: 0, laneHalfWidth: 0.38 }],
  },
  {
    name: 'Bank Shot', difficulty: 'medium', par: 4, radius: 0.07,
    segments: [
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 1.7, angleDeg: 30, laneHalfWidth: 0.48 },
    ],
    // A second hazard (sand, on the straight lead-in) alongside the
    // existing bank wall -- direct user feedback wanting more hazard
    // variety across the roster, not just a single obstacle per hole.
    // Placed well clear of the wall's own at:0.62/segment-1 position, on
    // segment 0 instead, so the two don't crowd the same stretch.
    obstacles: [
      { shape: 'sand', at: 0.3, radius: 0.15 },
      { at: 0.62, lateralOffset: 0.22, length: 0.3 },
    ],
  },
  {
    name: 'The Chicane', difficulty: 'medium', par: 4, radius: 0.065,
    segments: [
      { length: 1.2, angleDeg: 20, laneHalfWidth: 0.42 },
      // A real uphill-then-downhill (terrain.ts's slopeHeight) on the
      // zigzag's own middle (interior) segment -- direct user feedback
      // wanting genuine uphills/downhills, not just Rolling Hills'/The
      // Finale's smaller oscillating bumps. The only interior segment
      // this hole has, hence the ramp obstacle below moving off it (a
      // ramp's own placement math assumes a flat FAIRWAY_TOP_Y base --
      // sitting it on top of a sloped heightfield segment is an untested,
      // unwanted combination, not something this fix should introduce).
      { length: 1.2, angleDeg: -25, laneHalfWidth: 0.42, terrain: 'slope' },
      { length: 1.2, angleDeg: 15, laneHalfWidth: 0.42 },
    ],
    obstacles: [{ shape: 'ramp', at: 0.85 }],
  },
  {
    name: 'Rolling Hills', difficulty: 'medium', par: 4, radius: 0.07,
    segments: [
      { length: 1.1, angleDeg: -8, laneHalfWidth: 0.55 },
      { length: 2.0, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills' },
      { length: 1.1, angleDeg: -8, laneHalfWidth: 0.55 },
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
    segments: [{ length: 4.2, angleDeg: 6, laneHalfWidth: 0.4 }],
    // The two walls jut from OPPOSITE sides (+0.16, then -0.16) -- a real
    // slalom, not a hazard a player could just hug one edge to skip
    // entirely. Confirmed the original same-side pair let a ball stay on
    // the untouched side the whole way and never have to engage the
    // windmill at all; alternating them forces the ball to actually cross
    // the lane between the two walls, right through the windmill's
    // sweep, so timing the blade's gap now matters.
    obstacles: [
      { at: 0.22, lateralOffset: 0.16, length: 0.2 },
      { shape: 'windmill', at: 0.5 },
      { at: 0.78, lateralOffset: -0.16, length: 0.2 },
    ],
  },
  {
    name: 'The Dogleg', difficulty: 'hard', par: 5, radius: 0.065,
    segments: [
      { length: 2.7, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 2.7, angleDeg: 88, laneHalfWidth: 0.48 },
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

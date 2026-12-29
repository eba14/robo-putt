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
  shape?: 'island' | 'sand' | 'ramp' | 'windmill' | 'gate' | 'slider' | 'bumper' | 'wind';
  at: number; // 0..1 fraction of the WHOLE path's length
  lateralOffset?: number;
  length?: number;
  radius?: number;
  horizontalRun?: number;
  height?: number;
  gapFraction?: number;
  // 'sand' only -- direct user request for real shape variety (every trap
  // was the same circular pile regardless of hole). Purely visual: the
  // underlying hazardZone the ball actually reacts to (hazards.ts's
  // spawnSand) stays the same proven circular radius check either way, a
  // square patch is just drawn a bit smaller than that circle's own
  // diameter (corners inside the functional radius, flat edges a touch
  // inside it too) so the visible sand never promises more hazard than
  // the physics actually delivers. Defaults to 'circle' -- every existing
  // hole's sand stays exactly as it rendered before this field existed.
  sandShape?: 'circle' | 'square';
  // 'gate' only -- overrides hazards.ts's own default safety margin
  // (MIN_OBSTACLE_GAP) for JUST this obstacle's own safeObstacleLength
  // clamp. Every other obstacle keeps a guaranteed permanent gap on
  // purpose (that's the whole safety net) -- a gate is the one exception
  // that's allowed to want zero gap, because it's never permanently
  // closed: direct user request, Zigzag Lane's own gate should be ONE
  // real barrier spanning the lane's full width while raised, not two
  // alternating halves (that's Dogleg Boomerang's own, deliberately
  // different, "which side" mechanic) -- which only works if nothing
  // clamps it back down to leave a static sliver always open on the side.
  minGap?: number;
  // 'windmill' only -- angular speed in rad/s (default 1.6, hazards.ts's
  // own historical tuned value). Direct user request: Finale's three
  // windmills should each feel distinct, not three copies of the same
  // rotation.
  speed?: number;
  // 'gate' only -- see hazards.ts's spawnGate. A real barrier that rises
  // up out of the floor and drops back down on a fixed cycle, instead of
  // sitting still like every other obstacle: `period` is the full
  // rise-drop cycle length in seconds (default 3), `dutyCycle` is the
  // fraction of that period it spends UP/blocking (default 0.5), and
  // `phase` (0..1, default 0) offsets where in the cycle it starts --
  // two gates on parallel lanes given phase 0 and 0.5 are exact
  // opposites, so exactly one of the two paths is ever open at a time.
  period?: number;
  dutyCycle?: number;
  phase?: number;
  // 'slider' only -- see hazards.ts's spawnSlider. A real barrier that
  // sweeps side-to-side ACROSS the lane on a fixed cycle instead of
  // sitting still (the plain wall) or moving straight up/down (a gate):
  // `lateralOffset` is where it sits at rest (its sweep's own center),
  // `sliderRange` is how far it swings out from that center to either
  // side (meters), and (like the gate) `period`/`phase` set the cycle
  // length/start -- a full sine sweep, not a duty-cycle hold, so there's
  // no separate `dutyCycle` for this shape.
  sliderRange?: number;
  // 'bumper' only -- see hazards.ts's spawnBumper. A round static post
  // placed near a bend for the ball to carom off predictably, reusing
  // `radius` (same field 'island'/'sand' already use) and `lateralOffset`
  // (same field the plain wall/gate/slider use) to tuck it toward the
  // inside of a turn instead of sitting dead-center.
  // 'wind' only -- see hazards.ts's spawnWind/ball.ts's applyWindEffect.
  // A real, continuous sideways push while the ball sits inside a zone
  // (no collider -- same "live per-step position check" shape sand's own
  // hazardZone already uses), direct user request "especially for a hole
  // like Balancing Act." `radius` sizes the zone's across-lane half-width
  // (reusing the same field 'sand'/'island' already use); `windDirSign`
  // (1 or -1, default 1) picks which way across the lane it blows (along
  // the local perp axis -- the same direction a lateral wall/gate/slider
  // offset is measured in); `windStrength` (m/s^2, default hazards.ts's
  // own tuned value) scales how hard.
  windDirSign?: 1 | -1;
  windStrength?: number;
  // 'wind' only -- direct user request: "can the wind not be circular
  // like sand?? it can be a long rectangle for the narrow beam part."
  // Defaults to 'circle' (every existing wind zone keeps its current
  // shape). 'rectangle' is oriented along the lane's own heading --
  // `length` (reusing the same field the plain wall/gate/slider already
  // use) is the zone's own along-lane half-extent, `radius` is still its
  // across-lane half-width either way.
  windShape?: 'circle' | 'rectangle';
}

export interface HoleSegment {
  length: number; // meters, along this segment's own heading
  angleDeg: number; // absolute heading (not relative to the previous segment)
  laneHalfWidth: number;
  walls?: boolean; // default true; false = open sides (hole 8's beam, flanked by water instead)
  terrain?: 'flat' | 'hills' | 'slope' | 'gradient'; // default 'flat' -- see terrain.ts; only valid on an interior segment.
  // 'hills' = several small oscillating bumps (terrain.ts's bumpHeight).
  // 'slope' = one real uphill-then-downhill rise and fall (terrain.ts's
  // slopeHeight) -- both taper flush with a flat neighbor at either end,
  // so neither needs a permanent elevation change anywhere else in the
  // codebase (BALL_SPAWN_Y, sink detection, tee/cup placement all stay
  // "the fairway top is flat" as before).
  // 'gradient' = a smooth overall rise/fall trend with a smaller-scale
  // wavy texture layered on top (terrain.ts's wavyGradientHeight) -- Side
  // to Side's own "a real gradient, but still visibly textured" identity,
  // deliberately distinct from Rolling Hills' slope->bump->slope sequence
  // and The Finale's pure bump weave.
  terrainAmplitude?: number; // meters -- overrides terrain.ts's shared default peak height for THIS segment only
  // 'hills'/'slope' only -- shifts which side of the lane the crest
  // actually favors (terrain.ts's height functions sample a `v` across-
  // lane coordinate in [-1,1]; this just offsets what `v` they're really
  // evaluated at), so a chain of hilly segments can lean left, then
  // right, then left again -- a real visual "weave" down the hole,
  // distinct from a straight-down-the-middle bump pattern. Purely a
  // terrain-height/shape change: never touches angleDeg, so it carries
  // zero bend/corner-trim risk regardless of value.
  terrainLean?: number;
  // Decorative short posts framing THIS segment's own start boundary --
  // direct user request ("fix the pillars to look better, also add those
  // same pillars to the beginning of the bridge too"): opt-in (not
  // automatic for every flat<->terrain transition in the roster) so
  // adding this to one hole's own hills/slope entrance never silently
  // changes the look of Rolling Hills or The Finale, which never asked
  // for it. Only meaningful on a segment whose own start is a collinear
  // join against a differently-terrained neighbor (course.ts's buildHole
  // is a no-op otherwise); purely cosmetic, though it does get a real
  // collider too (same WALL_FRICTION/WALL_RESTITUTION as the ordinary
  // wall it frames) so a ball that clips one isn't a mismatched visual-
  // vs-physics surprise.
  framePostsAtStart?: boolean;
  // Same decorative posts as framePostsAtStart, but framing THIS
  // segment's own END boundary instead of its start -- direct user
  // request, Side to Side: "hole 11 (side to side) has uneven pillars on
  // both ends of the bridge...ensure theyre both the same type of
  // pillars." framePostsAtStart only ever fires inside the COLLINEAR
  // join branch (course.ts's per-waypoint loop) -- Side to Side's far end
  // is a real BEND (its last gradient segment feeds into a -10deg turn,
  // not a straight continuation), which takes a completely different
  // code path (the miter/bridge/ribbon system) that never built any
  // posts at all, hence the visibly inconsistent look. Built as its own
  // fully separate, additive block (course.ts, same philosophy as
  // roundOuterCorner below -- a plain extra object dropped at the
  // boundary point, never touching the fragile existing bend-bridge
  // code), using THIS segment's own end heading/half-width, so it reads
  // as the same post style regardless of whether the far side happens to
  // be a collinear join or a real bend.
  framePostsAtEnd?: boolean;
  // Rounds the OUTER corner of the real bend between this segment and
  // the one before it -- direct user request, Dogleg Boomerang's own
  // sharp wall corner specifically ("I MEAN THE ONE I CIRCLED IN THE
  // CORNER BE ROUND NOT HARD"). See course.ts's own handling for exactly
  // what this builds and why it's kept completely separate from the
  // existing corner-bridge system. Meaningless unless this segment's own
  // angleDeg actually differs from the previous one (a real bend).
  roundOuterCorner?: boolean;
  // 'walls: false' only -- see hazards.ts's spawnBeamWater, whose own
  // waterHalfSpanOverride/endPaddingOverride params these pass through.
  // Default (undefined) keeps this segment's own water at the shared
  // 1.1m sideways / +0.6m lengthwise footprint every other open segment
  // already uses. Direct user request, Balancing Act: "make sure theres
  // more water surrounding under and over the hole."
  waterHalfSpan?: number;
  waterEndPadding?: number;
}

export interface Hole {
  name: string;
  segments: HoleSegment[];
  radius: number; // cup radius
  par: number;
  obstacles?: Obstacle[];
  elevated?: boolean; // real-elevation island green -- see hazards.ts's spawnIslandMound
  hasWaterHazard?: boolean; // a segment with walls:false flanked by real water -- see input.ts's OOB handling
  // Overrides the far-end cap wall's own height (course.ts, the piece
  // that normally stops the ball dead behind the cup) for JUST this
  // hole -- default (undefined) keeps every other hole's own full
  // WALL_HEIGHT cap completely unchanged. Direct user request, Island
  // Cove: "can u decrease the height of the barrier i circled in red so
  // that its possible for a water hazard to open if the ball
  // overshoots." Island Cove is `elevated: true` -- its whole green
  // platform already sits above a real surrounding body of water
  // (hazards.ts's spawnIslandMound, withSurroundingWater), so a
  // shortened cap here means a hard-hit overshoot has a real, physically
  // plausible chance to clear it and find that already-existing water,
  // not just an arbitrary gap. A gentle putt still gets stopped by SOME
  // barrier (this isn't a full removal) -- see course.ts's own build
  // site for exactly how this is kept as a separate, shorter static box
  // instead of folding into the main wall union at the single shared
  // WALL_HEIGHT every other flat wall piece uses.
  farEndWallHeight?: number;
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

/** The robot's default facing at the start of a hole, before the player
 * has touched the aim dial/arrows -- direct user request: it used to
 * always point exactly at the cup, a free giveaway of the correct
 * direction (especially bad on any bent hole, where "aimed at the hole"
 * also silently reveals the turn). The tee segment's own heading is a
 * neutral "facing down the fairway" default instead -- on a straight
 * hole that's unavoidably the same direction anyway (nothing to hide
 * there), but on every bent hole it's a real, different angle from the
 * true cup direction, same as a real player would only know "which way
 * is roughly forward," not the exact line to the pin. */
export function defaultAimAngle(hole: Hole): number {
  return THREE.MathUtils.degToRad(hole.segments[0].angleDeg);
}

/** True for any non-flat terrain type -- a single shared check so adding
 * a new terrain type (as 'gradient' was) only ever means updating this
 * one function, not re-finding every `=== 'hills' || === 'slope'`
 * repeated inline across course.ts by hand (a real risk the first time a
 * third terrain type got added, hence this existing now). */
export function hasTerrain(seg: HoleSegment): boolean {
  return seg.terrain === 'hills' || seg.terrain === 'slope' || seg.terrain === 'gradient';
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
): {
  position: [number, number]; angleRad: number; laneHalfWidth: number;
  // Added so an obstacle landing on a hills/slope segment (currently only
  // 'slider', see hazards.ts's spawnSlider) can evaluate that segment's
  // OWN heightFn at its own real position -- `segmentLocalU` is the exact
  // same u convention terrain.ts's buildHillySegment already uses ([-1,1]
  // across just this one segment's length, not the whole path), and the
  // terrain fields are a plain passthrough of whichever segment this
  // fraction actually landed on. Every existing caller that destructures
  // only {position, angleRad, laneHalfWidth} is unaffected -- these are
  // additive, not a signature change.
  segmentLocalU: number;
  terrain?: 'flat' | 'hills' | 'slope' | 'gradient';
  terrainAmplitude?: number;
  terrainLean?: number;
} {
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
      return {
        position, angleRad: THREE.MathUtils.degToRad(seg.angleDeg), laneHalfWidth: seg.laneHalfWidth,
        segmentLocalU: localT * 2 - 1,
        terrain: seg.terrain, terrainAmplitude: seg.terrainAmplitude, terrainLean: seg.terrainLean,
      };
    }
    covered += seg.length;
  }
  // Unreachable given the loop above always returns on its last iteration.
  const last = segments[segments.length - 1];
  return {
    position: waypoints[waypoints.length - 1], angleRad: THREE.MathUtils.degToRad(last.angleDeg), laneHalfWidth: last.laneHalfWidth,
    segmentLocalU: 1,
    terrain: last.terrain, terrainAmplitude: last.terrainAmplitude, terrainLean: last.terrainLean,
  };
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

// --- the 10-hole roster ---------------------------------------------------
// Rebalanced for a realistic 40-par round (2x par-3, 6x par-4, 2x par-5 --
// direct user request, no par-2 holes at all) after direct user feedback
// that too many holes could be straight-shot in 1-2 strokes regardless of
// their par label -- every hole below either gained a real decision point
// (a precision gap, a second hazard, a genuine risk/reward fork) or was
// reviewed and kept as-is because it already had one.
//   H1  5.0m straight, center bunker:      par 3 -- "The Long Green"
//   H2  4.1m bend, V-taper, 2 bumpers:     par 4 -- "Bank Shot"
//   H3  4.2m S-curve, timed gate:          par 4 -- "Zigzag Lane"
//   H4  4.9m hills (varied shapes)+ramp:   par 4 -- "Rolling Hills"
//   H5  5.1m U-shape, real water opening:  par 4 -- "Island Cove"
//   H6  7.0m windmills+slalom+V-taper:     par 5 -- "Gauntlet Run"
//   H7  5.2m dogleg, timed gates, bumper:  par 4 -- "Dogleg Boomerang"
//   H8  3.1m bumpy beam, open water both ends: par 3 -- "Balancing Act"
//   H9  4.5m 3 sweeping sliders+bend:      par 4 -- "Side to Side"
//   H10 8.5m full course, water+hills:     par 5 -- "The Finale"
// Round total: 3+4+4+4+4+5+4+3+4+5 = 40
//
// Two holes that briefly lived here (a bumper-field "Plinko Drop" and a
// step-pyramid "Temple Climb") were removed entirely on direct user
// follow-up ("i made the executive decision to remove holes plinko and
// temple climb...those 2 are too hard to describe now") -- back to this
// 10-hole/40-par shape. Their own dedicated terrain shapes (terrain.ts's
// declineHeight/templeHeight, the 'decline'/'temple' terrain types, and
// the HoleSegment-only terrainPeakU/podiumWalls fields that existed only
// to support them) were removed along with the holes themselves rather
// than left as dead code with zero remaining callers -- 'hills', 'slope',
// and 'gradient' (Side to Side's own identity) are the only terrain types
// actually used anywhere in this roster now. 2 of Plinko's own round
// bumpers moved to Bank Shot instead (direct user request, this hole's
// own final green now has 2 circular bumpers where there used to be
// none); Balancing Act's beam picked up a "bumpy, not flat" lane texture
// in the same pass, the one piece of Temple Climb's own identity the
// user explicitly asked to keep ("make the thin narrow beam a bit
// bumpy, kind of like how u did hole 10") even as the hole itself goes.
//
// Side to Side is a hole inserted directly before The Finale, specifically
// so The Finale (this roster's own "greatest hits" closer) always stays
// the LAST hole, same direct user request as the par-total bump itself.
// Built around hazards.ts's new `spawnSlider` obstacle --
// direct user request to "try the new obstacle ideas" -- a real barrier
// that sweeps side-to-side ACROSS the lane on a fixed cycle, genuinely
// distinct motion from every other obstacle in this roster (the windmill
// rotates about a fixed point; the gate moves straight up/down; this is
// the only one that translates across the lane's own width). THREE
// sliders now (direct user request for "a bit more complex" -- a third
// was added, and the sand bunker dropped entirely since this hole's own
// identity is clearly the sliders, not a hybrid with yet another hazard
// type), each on its own phase/period so no two ever sync into a
// predictable combined rhythm. The third sits on the final bent segment,
// a tighter/faster read right before the cup. The one mild bend (-10deg,
// same already-proven corner-trim machinery every other bent hole here
// uses) keeps this hole from reading as a plain straight shooting-gallery.
export const HOLES: Hole[] = [
  {
    // H1 -- The Long Green (easy, par 3, was par 2). Total 5.0m (was 4.0m,
    // 3.6m, then 3.0m -- direct user follow-up: "long green can extend to
    // 5.0m"). Lengthened without touching anything else about its
    // identity, still the one hazard-light "first hole," still a single
    // straight run with one centered bunker. safeSandRadius (hazards.ts)
    // caps this well under the 0.36 lane half-width regardless, so the
    // gap on each side is always real no matter how this radius gets
    // tuned later. Now longer than a couple of this roster's own par-4
    // holes (Bank Shot 4.1m, Zigzag Lane 4.2m) -- real par in mini golf
    // doesn't strictly track physical length (a hazard-light par-3 can
    // legitimately run longer than a hazard-dense par-4), so rather than
    // force unrelated holes to also grow just to preserve a stricter
    // ordering nobody asked for, the roster-wide length check was relaxed
    // to compare each tier's own AVERAGE length, not a strict every-hole
    // ordering (see tests/unit/coursePath.test.ts's own updated comment).
    name: 'The Long Green', par: 3, radius: 0.06,
    segments: [{ length: 5.0, angleDeg: 7, laneHalfWidth: 0.36 }],
    obstacles: [{ shape: 'sand', at: 0.55, radius: 0.14 }],
  },
  {
    // H2 -- Bank Shot (par 4, was par 3). Total 3.9m.
    // Picks up the 2nd par-4 slot freed up by Balancing Act moving to
    // par 3 (direct user request to keep the round at a real 36 total).
    // A real, confirmed bug caught here by the automated trajectory
    // audit (tests/physics/trajectoryAudit.test.ts), not shipped blind:
    // the first attempt at this grew the POST-bend segment (1.7 ->
    // 2.3m) to reach the longer distance -- angle/width were untouched,
    // but the audit still caught a genuine new velocity spike right at
    // the bend corner for one real launch (8 m/s @ -15deg), confirmed by
    // reverting to 1.7m alone and watching the audit pass clean again --
    // a longer post-bend run gives a ball more room to bounce back
    // THROUGH the corner a second time on some trajectories, re-exposing
    // it to whatever residual imperfection is still there. Fixed by
    // growing the PRE-bend straight segment instead (1.6 -> 2.2m) and
    // leaving the bend's own already-verified 1.7m post-bend run
    // completely untouched -- same total added length, zero new
    // trajectory exposure to the corner itself. Both obstacles keep
    // their exact same real-world position (0.99m / 2.58m into the
    // path) by fraction, just recomputed against the new 3.9m total.
    // Direct user feedback: "is bank shot hole 2 really a Bank Shot
    // hole?? ... make sure there are triangular corners which allows for
    // the ball to bounce well... make sure it feels like a BANK SHOT
    // hole." A round bumper was tried here (tucked just inside the 45deg
    // bend) and then removed again on direct user follow-up ("bank shot
    // ... can remove the orange CIRCULAR obstacle") -- that one, right
    // next to the diagonal wall, competed with it rather than adding
    // anything. Two NEW bumpers were added later near the cup instead
    // (see the obstacles list below, Plinko Drop's own former bumpers
    // relocated here after that hole was removed) -- different spot,
    // different purpose (a final precision test right before the hole,
    // not a second bank-off object next to the first). The post-bend run
    // still narrows in a step partway through
    // (0.48 -> 0.4) -- a real V-funnel toward the cup, not a flat-width
    // runout -- built
    // as a second COLLINEAR segment at the exact same 45deg heading (a
    // pure width-step, the same already-proven-safe pattern Gauntlet/
    // Finale/Balancing Act's own straight width changes already use, zero
    // new bend risk since there's no new angle anywhere). Total length
    // unchanged (1.0+0.7=1.7, same as the old single segment), so every
    // existing obstacle's own "at" fraction still lands on the exact same
    // real-world point it always did.
    // Total grew 3.9m -> 4.1m (final stretch 0.7 -> 0.9) purely so this
    // hole's own length stays safely longer than The Long Green's (now
    // 4.0m, direct user request) -- the "hole lengths increase with par
    // tier" invariant this roster maintains. Every obstacle's own "at"
    // fraction was recomputed against the new 4.1m total specifically to
    // keep its REAL-WORLD position byte-for-byte identical to before
    // (0.254->0.2416, 0.662->0.6297, 0.58->0.5517) -- nothing about this
    // hole's actual already-verified geometry moved, only the total got a
    // longer, untouched tail.
    name: 'Bank Shot', par: 4, radius: 0.06,
    segments: [
      { length: 2.2, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 1.0, angleDeg: 45, laneHalfWidth: 0.48 },
      { length: 0.9, angleDeg: 45, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      { shape: 'sand', at: 0.2416, radius: 0.19, sandShape: 'square' },
      // Direct user follow-up: "bank shot...can remove the orange
      // CIRCULAR obstacle" -- the gameplay bumper is gone; the diagonal
      // wall itself is this hole's one bank-off object now. Its own
      // length extended a very small tad (0.26 -> 0.28, direct user
      // request "JUST A VERY SMALL TAD BIT") -- still well under
      // safeObstacleLength's own 0.30 ceiling at this lateralOffset/
      // laneHalfWidth, so nothing gets silently clamped back down.
      { at: 0.6297, lateralOffset: 0.18, length: 0.28 },
      // Two round bumpers, direct user follow-up with an annotated
      // screenshot circling two spots flanking the green right in front
      // of the cup: "the bank shot hole can add 2 circular obstacle
      // objects from the plinko hole onto bank shot hole." Plinko Drop
      // itself is gone (removed the same pass), but the bumper shape/
      // style it used lives on here -- same radius (0.05) as Plinko's own
      // bumpers. Both sit on the final narrow stretch (seg2, laneHalfWidth
      // 0.4, spanning 3.2m-4.1m), symmetric either side of the direct line
      // to the cup, well clear of both the perimeter wall and each other
      // at this lateralOffset/radius.
      { shape: 'bumper', at: 0.9, lateralOffset: -0.18, radius: 0.05 },
      { shape: 'bumper', at: 0.9, lateralOffset: 0.18, radius: 0.05 },
    ],
  },
  {
    // H3 -- Zigzag Lane (renamed from "The Chicane" -- direct user
    // feedback it "doesn't make sense," with a request for a name that
    // doesn't start with "The" or an "S"). Same identity, new label: a
    // plain, literal description of the hole's own S-curve shape. Medium,
    // par 4. Total 4.0m.
    // Same -15/+20/-10 S-curve identity and angles (this exact three-bend
    // shape was already verified clean), just slightly longer (1.2m each
    // -> 1.3/1.4/1.3) to reach 4.0m -- a pure length change never touches
    // the corner-trim math (only angle + width feed that), so this is
    // zero new bend risk.
    // Direct user request, twice now: this gate must be ONE real barrier
    // spanning the lane's FULL width while raised -- not Dogleg
    // Boomerang's own "two alternating halves, pick a side" mechanic (that one stays
    // exactly as it is; this is a deliberately different read: there's
    // only ever one way through, you just have to wait for it). A single
    // centered gate with length == laneHalfWidth reaches exactly to both
    // walls, and minGap: 0 (see this Obstacle field's own comment in its
    // interface) stops safeObstacleLength from clamping that back down to
    // leave a permanent sliver open on one side the way every OTHER
    // obstacle's safety margin deliberately would -- a gate is allowed
    // that exception because it's never permanently closed, only on a
    // real timed cycle.
    // Total grew 4.0m -> 4.2m (final stretch 1.3 -> 1.5) purely to stay
    // strictly longer than The Long Green's own new 4.0m (direct user
    // request) -- the two were an exact tie otherwise, breaking the
    // roster's "par3 < par4 < par5" length invariant. Every obstacle's
    // own "at" fraction recomputed against the new 4.2m total to keep its
    // REAL-WORLD position identical to before (0.15->0.1429, 0.5->0.4762,
    // 0.85->0.8095) -- nothing about this hole's actual geometry moved.
    name: 'Zigzag Lane', par: 4, radius: 0.055,
    segments: [
      { length: 1.3, angleDeg: -15, laneHalfWidth: 0.42 },
      { length: 1.4, angleDeg: 20, laneHalfWidth: 0.42 },
      { length: 1.5, angleDeg: -10, laneHalfWidth: 0.42 },
    ],
    // A small rotating turntable used to sit early on the first bend here
    // -- removed entirely on direct user follow-up ("remove the spinning
    // lilypad in hole 3 zigzag please...i dont want it no mo"). It was
    // the only hole in the roster still using it (Temple Climb's own
    // turntable went with that hole's removal earlier this pass), so the
    // whole mechanism (hazards.ts's spawnTurntable, the 'turntable'
    // Obstacle shape, palette.ts's TURNTABLE_WEDGE_A/B) is gone too
    // rather than left as dead code with zero remaining callers.
    obstacles: [
      { shape: 'gate', at: 0.4762, lateralOffset: 0, length: 0.42, minGap: 0, period: 3.5, dutyCycle: 0.5, phase: 0 },
      { shape: 'sand', at: 0.8095, radius: 0.10, sandShape: 'square' },
    ],
  },
  {
    // H4 -- Rolling Hills (medium, par 4). Total 4.9m.
    // Direct user feedback: the three interior segments used to be the
    // SAME bump shape at slightly different amplitudes -- a tiled repeat,
    // not real variety. Replaced with slope -> hills -> slope instead:
    // one clean uphill-then-down (slopeHeight), a short flurry of small
    // rolling bumps (bumpHeight, compressed into a shorter 1.0m run so the
    // bumps feel more frequent/different in character), then a second,
    // bigger single rise-and-fall. Zero new terrain code -- both height
    // functions already exist and are already proven safe (the OOB launch
    // sweep, the wall-height taper fix earlier this session); this is a
    // content-only change. All segments stay at the same -8° heading, so
    // every join here is still purely collinear (no bend, no corner-trim
    // involvement at all) -- only the now-fixed wall-height taper and
    // plain obstacle placement are actually new risk surface here, both
    // already verified. A second hazard now also tests the final
    // approach -- a small ramp on the flat run-out after the hills, not
    // another plain wall (direct user feedback against repeating that
    // same obstacle on every hole this pass touched). On the flat tail
    // segment only, same constraint this roster already enforces
    // elsewhere (a ramp's own placement math assumes a flat base, never
    // a hills/slope segment).
    name: 'Rolling Hills', par: 4, radius: 0.06,
    segments: [
      { length: 0.7, angleDeg: -8, laneHalfWidth: 0.55 },
      { length: 1.2, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'slope', terrainAmplitude: 0.1 },
      { length: 1.0, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills', terrainAmplitude: 0.08 },
      { length: 1.3, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'slope', terrainAmplitude: 0.11 },
      { length: 0.7, angleDeg: -8, laneHalfWidth: 0.55 },
    ],
    obstacles: [
      { shape: 'sand', at: 0.09, radius: 0.22 },
      { shape: 'ramp', at: 0.92, horizontalRun: 0.16, height: 0.06 },
    ],
  },
  {
    // H5 -- Island Cove (renamed from "Island Green" -- direct user
    // request for a different second word, so it's not "Green" again next
    // to every other green on this roster). Medium, par 4. Total 5.1m.
    // Clean 0°→90°→180° U-shape around open water. The safe route walks
    // all the way around; a bold player can putt off the ramp toward the
    // far arm. Sand on the far arm.
    // Direct user feedback: this hole's water used to be pure decoration
    // -- every segment stayed fully walled, so "Island" was only ever a
    // visual theme, never an actual risk. Tried making that real (a
    // walls:false segment, same mechanism Balancing Act's beam already
    // uses) and backed it out again, twice -- both attempts caught by
    // tests/physics/waterOverlap.test.ts, not shipped blind. First: the
    // middle (90deg turn) segment opened directly overlapped the bend
    // neighbor's own fairway box (spawnBeamWater's water rectangle is
    // built along the open segment's OWN axis, which only stays clear of
    // a NEIGHBOR's fairway when that neighbor shares the same axis --
    // true for Balancing Act's beam, not true at a real bend). Second,
    // after moving the opening onto a collinear run safely away from the
    // bend: spawnBeamWater's water rectangle still extends a fixed 1.1m
    // half-span sideways PLUS 0.3m past each end -- real headroom
    // Balancing Act always had simply because nothing else sits that
    // close to its beam, but this hole's whole U-shape loops back around
    // within a roughly 2m x 1.8m box, so the water patch's own minimum
    // footprint reached straight into the FAR arm's fairway on the way
    // back around, confirmed directly, not assumed. Making that genuinely
    // clear would mean growing this hole's entire scale well past what
    // "Island Cove" is currently sized for -- a bigger redesign than
    // fits this pass, so every segment here is back to fully walled,
    // same as before. The rename and the roster-wide pass stay; the real
    // water hazard itself would need its own dedicated follow-up (either
    // a much larger hole, or new water-shape code that isn't a straight
    // beam rectangle).
    // Direct user follow-up ("can u decrease the height of the barrier i
    // circled in red so that its possible for a water hazard to open if
    // the ball overshoots"): farEndWallHeight shrinks just the far-end
    // cap behind the cup from the ordinary WALL_HEIGHT (0.1) down to
    // 0.035 -- about a third as tall, low enough for a real hard-hit
    // overshoot to clear it (same low-wall-as-curb physics this engine's
    // own WALL_RESTITUTION bounce already allows) while a gentle putt
    // still gets stopped. This hole's already-real surrounding water
    // (elevated: true, above) is what that overshoot actually finds --
    // no separate hazard needed, the water was always there, it just
    // couldn't be reached from directly behind the pin before.
    name: 'Island Cove', par: 4, radius: 0.065,
    elevated: true,
    farEndWallHeight: 0.035,
    segments: [
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.42 },
      { length: 1.8, angleDeg: 90, laneHalfWidth: 0.4 },
      { length: 1.7, angleDeg: 180, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      { shape: 'ramp', at: 0.22, horizontalRun: 0.22, height: 0.075 },
      { shape: 'sand', at: 0.82, radius: 0.15 },
    ],
  },
  {
    // H6 -- Gauntlet Run (renamed from "The Gauntlet" -- direct user
    // request to drop "The," keeping it two words). Par 5. Total 7.0m.
    // Already the most hazard-dense hole in the roster (three windmills,
    // a slalom pair, sand, a real bend), and "a longer, escalating
    // gauntlet" is exactly what the hole's own name promises.
    // Direct user feedback: the opening wall-windmill-wall slalom used to
    // sit at 0.306m/0.714m/1.122m into a 7.0m hole -- all three crammed
    // into barely the first 1.1m, practically on top of the tee. Pushed
    // out to 0.98m/1.33m/1.68m instead (still the identical slalom
    // shape/spacing relative to EACH OTHER, just not glued to the start),
    // giving the ball real room to be hit before the first hazard. Still
    // lands on the same two collinear (10deg) segments as before, just
    // later within them -- no segment data changed to make room for this,
    // only the obstacle fractions.
    // The final segment also gets the same V-taper treatment as Bank
    // Shot now (direct user request): split into two COLLINEAR (-20deg)
    // pieces, narrowing 0.4 -> 0.3 for the very last stretch into the
    // cup -- same proven width-step pattern, zero new bend risk, total
    // length unchanged (1.2+0.7=1.9, same as the old single segment) so
    // every other obstacle's own fraction still lands exactly where it
    // always did. A round bumper sat just past the bend for a while and
    // was removed again on direct user follow-up ("please remove the
    // orange circular object in the gauntlet run hole").
    name: 'Gauntlet Run', par: 5, radius: 0.055,
    segments: [
      { length: 1.1, angleDeg: 10, laneHalfWidth: 0.42 },
      { length: 1.4, angleDeg: 10, laneHalfWidth: 0.42 },
      { length: 1.2, angleDeg: -20, laneHalfWidth: 0.4 },
      { length: 1.4, angleDeg: -20, laneHalfWidth: 0.4 },
      { length: 1.2, angleDeg: -20, laneHalfWidth: 0.4 },
      { length: 0.7, angleDeg: -20, laneHalfWidth: 0.3 },
    ],
    // Direct user follow-up: "please remove the orange circular object in
    // the gauntlet run hole" -- the bumper near the bend is gone.
    obstacles: [
      { at: 0.14, lateralOffset: 0.16, length: 0.12 },
      { shape: 'windmill', at: 0.19, speed: 1.6 },
      { at: 0.24, lateralOffset: -0.16, length: 0.12 },
      { shape: 'sand', at: 0.4371, radius: 0.19 },
      { shape: 'windmill', at: 0.5974, gapFraction: 0.5, speed: 2.4 },
      { shape: 'sand', at: 0.78, radius: 0.11 },
      { shape: 'windmill', at: 0.87, gapFraction: 0.55, speed: 1.0 },
    ],
  },
  {
    // H7 -- Dogleg Boomerang (renamed from "The Dogleg" -- direct user
    // request/suggestion, pairing the name with the round corner below).
    // Hard, par 4. Total 5.2m. Asymmetric 90° L-turn: 2.0m short approach
    // -> 3.2m long finishing run. Sand on the approach, sand mid-run to
    // break up the long stretch, then the two alternating gates deep on
    // the finishing run. This is also the hole whose real 90-degree bend
    // independently exposed (and confirmed-fixed, an earlier session) the
    // same inner-corner wall-trim bug Bank Shot had -- the bend's own
    // angle/width are UNCHANGED here on purpose, since it's already
    // verified clean and already a genuine timed-choice hole (commit to a
    // side before it's known which gate is still open).
    // Direct user request, emphasized more than Bank Shot/Gauntlet's own
    // ("ESPECIALLY ROUND CORNERS...LIKE A BOOMERANG"): the wall's own
    // outer corner is genuinely rounded (roundOuterCorner, below -- the
    // ACTUAL wall silhouette, not a separate object sitting near it). A
    // gameplay bumper was tried here too and removed again on direct user
    // follow-up ("dogleg boomerange can remove the orange CIRCULAR
    // obstacle") -- the round corner itself is this hole's own answer to
    // "round, not hard," it doesn't also need a second round object next
    // to it.
    name: 'Dogleg Boomerang', par: 4, radius: 0.055,
    segments: [
      { length: 2.0, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 3.2, angleDeg: 90, laneHalfWidth: 0.48, roundOuterCorner: true },
    ],
    // Direct user follow-up: "dogleg boomerange can remove the orange
    // CIRCULAR obstacle" -- the gameplay bumper is gone. roundOuterCorner
    // (above) stays -- that's the wall's own silhouette, a completely
    // separate thing from the bumper obstacle this removes, see that
    // field's own comment.
    obstacles: [
      { shape: 'sand', at: 0.19, radius: 0.21, sandShape: 'square' },
      { shape: 'sand', at: 0.58, radius: 0.12 },
      { shape: 'gate', at: 0.73, lateralOffset: 0.2, length: 0.26, period: 5, dutyCycle: 0.5, phase: 0 },
      { shape: 'gate', at: 0.73, lateralOffset: -0.2, length: 0.26, period: 5, dutyCycle: 0.5, phase: 0.5 },
    ],
  },
  {
    // H8 -- Balancing Act (par 3, was par 4). Total 3.1m.
    // Direct user feedback ("i feel like this is better suited for a par
    // 3 hole...and maybe a bit more narrower path"): simplified from two
    // beam crossings down to ONE, shorter overall, and every half-width
    // narrower than before (start green 0.55->0.45, beam 0.16->0.13,
    // final green 0.22->0.26 -- still narrow, just not quite as razor-
    // thin as the old 2-beam version's funnel, since there's no second
    // crossing left to ease into). A single clean crossing fits a par-3
    // identity -- the real test is one precise, committed shot across
    // real water, not length. A sand bunker on the start green (not the
    // narrow far green, where a bunker radius would be nearly
    // degenerate against safeSandRadius's own clearance floor) is back
    // -- it was dropped by accident when this hole got reverted earlier
    // this session, not something the user asked to remove. Still
    // fundamentally straight (all 0°) -- spawnBeamWater (hazards.ts)
    // needs every beam on one shared axis.
    // Direct user follow-up: "hole 8 is way too easy to get a hole in 1
    // in...maybe remove the back barrier so that the ball can
    // potentially fall in the water if it gets overshot." The final
    // green (seg2) used to be an ordinary walled segment, which meant
    // the far-end cap wall (course.ts's own "only on the very last
    // segment" rule) stopped anything past the cup dead -- a free,
    // completely risk-free runout behind the pin. Marked walls:false
    // here too (this roster's FIRST hole with two consecutive open
    // segments, confirmed safe directly via the water-overlap test, not
    // assumed): the exact same "any walls:false segment gets real
    // flanking water instead of a wall" mechanism the beam itself
    // already uses now also applies to this final green, which both
    // removes the literal back barrier AND extends real water flanking
    // its sides and past its true far end (the same fixed overrun
    // spawnBeamWater already gives every open segment) -- an overshot
    // or even a careless lateral miss on the approach can now genuinely
    // find water, not just the one specific "overshoot past the cup"
    // case asked for. The wind zone that used to sit over the beam is
    // gone (direct user follow-up, "remove the wind stuff in hole 8");
    // the sand bunker on the start green stays, this hole's one dry
    // hazard before the real water risk takes over.
    // A real chain of follow-ups after Plinko Drop and Temple Climb were
    // both removed from the roster, each one catching something the last
    // fix didn't: "make sure theres more water surrounding under and over
    // the hole" (both open segments override spawnBeamWater's own shared
    // defaults, waterHalfSpan/waterEndPadding in hazards.ts, bigger than
    // the 1.1/0.6 every other open segment in the roster keeps) -- tried
    // noticeably bigger (1.6/1.0), walked back once on "excess," then a
    // top-down screenshot showed the REAL problem wasn't the size at all:
    // the water's own outline was visibly stepped/notched, not a clean
    // rectangle, because this hole's two open segments (the beam, then
    // the final green) each used to compute their own water's lateral
    // reach from only their OWN immediate neighbor's width -- the beam's
    // widest immediate neighbor is the 0.45 start green, the final
    // green's is the beam itself (0.13), so the two segments' own water
    // sat at two different lateral offsets, a real seam right where they
    // meet. Fixed at the actual source (course.ts's new
    // openRunClearanceHalfWidth, see its own comment) -- both segments
    // now resolve to the SAME clearance (the widest segment across their
    // whole shared open run), so their independently-built water pieces
    // line up into one seamless shape instead of two offset ones. A
    // second, separate bug from the same screenshot: the far-end water
    // cap (behind the cup) was sized off the wrong reference entirely
    // (clearanceHalfWidth+0.08, close to the side water's own INNER edge)
    // instead of matching how far out the side water's own OUTER edge
    // actually reaches -- a visibly narrow "tail" sticking out past the
    // green instead of a flush rectangle. Fixed in hazards.ts to reuse
    // the side planes' own true outer-edge formula directly. With both
    // real bugs fixed, 0.6/0.4 is the settled size -- real growth over
    // the shared default's own absolute reach once clearanceHalfWidth is
    // unified (0.45 for this whole run, wider than either segment used to
    // compute alone), without the disproportionate "whole lake" look the
    // bigger override numbers produced on top of the shape bug.
    // Another direct follow-up, same message: "make the thin narrow beam
    // a bit bumpy, kind of like how u did hole 10 which will be scrapped
    // soon" -- the one piece of the now-removed Temple Climb's own
    // identity worth keeping. The beam (seg1) gets real 'hills' terrain
    // now, same mechanism (and proven-safe combination with walls:false)
    // Temple Climb's own climb used, just at a much smaller amplitude
    // (0.03, not 0.11) -- this beam is already a precision test at 0.13
    // laneHalfWidth, a subtle texture reads as "uneven footing," not a
    // second obstacle fighting the crossing itself.
    // A real, confirmed bug found from an earlier screenshot, not the
    // water itself: the wide gap between this narrow beam (0.13) and its
    // much wider neighboring greens means spawnBeamWater's own bridging
    // barrier (hazards.ts, the piece that closes the visual gap between a
    // narrow lane and the water starting further out) ends up genuinely
    // wide here, not a thin curb -- and at that size the dark chocolate-
    // brown it used to be read as a flat muddy slab, not a shoreline
    // ("why is there brown...unrealistic much??"). Fixed at the source
    // (palette.ts's own WATER_BARRIER_TAN, was WATER_BARRIER_BROWN)
    // rather than special-cased for this one hole -- a sandy tan reads as
    // a real beach at any width this piece ends up, which also improves
    // Island Cove's and The Finale's own (smaller, less noticeable)
    // barriers for free.
    name: 'Balancing Act', par: 3, radius: 0.065,
    hasWaterHazard: true,
    segments: [
      { length: 0.9, angleDeg: 0, laneHalfWidth: 0.45 },
      {
        length: 1.4, angleDeg: 0, laneHalfWidth: 0.13, walls: false,
        terrain: 'hills', terrainAmplitude: 0.03,
        waterHalfSpan: 0.6, waterEndPadding: 0.4,
      },
      { length: 0.8, angleDeg: 0, laneHalfWidth: 0.26, walls: false, waterHalfSpan: 0.6, waterEndPadding: 0.4 },
    ],
    obstacles: [
      { shape: 'sand', at: 0.2, radius: 0.09 },
    ],
  },
  {
    // H9 -- Side to Side (new, par 4). Total 4.5m. See this file's own
    // roster-header comment above for the full rationale -- built around
    // hazards.ts's new spawnSlider obstacle (a wall that sweeps side-to-
    // side across the lane on a fixed cycle). Three sliders now, not two
    // (direct user request for more complexity) -- dead-center on a 0.45
    // laneHalfWidth, each its own period/phase so none of the three ever
    // fall into a predictable combined rhythm. sliderRange 0.28 against a
    // laneHalfWidth of 0.45 leaves a real passable gap on each extreme
    // (own-side ceiling 0.45-0.28=0.17 at full swing) without ever
    // reaching the lane's own perimeter wall; length 0.12 (half-extent,
    // so 0.24m wide) stays safely under that ceiling at both the resting
    // center AND the farthest swing-out point -- both checked directly in
    // tests/unit/coursePath.test.ts's safe-size-clamp regression, not just
    // assumed clear. The third, tighter (sliderRange 0.22, length 0.1,
    // faster period) slider sits on the final -10deg bend, a last, quicker
    // read right before the cup. Direct user feedback: the sand trap is
    // gone entirely -- this hole's identity is clearly the sliders, adding
    // a different hazard type on top wasn't needed.
    // Width held at a constant 0.45 straight through the bend (no step at
    // that waypoint) -- a real anomaly turned up here by the automated
    // trajectory audit (tests/physics/trajectoryAudit.test.ts) on an
    // earlier version that narrowed to 0.42 right at the -10deg turn: a
    // vertical-spike launch clipped something near that exact corner,
    // 0.115m from the nearest modeled wall line, just outside this
    // audit's own wall-proximity exclusion budget. Every bend elsewhere
    // in this roster that pairs a width change with the SAME waypoint
    // (Bank Shot, Dogleg Boomerang) was verified clean through this same
    // audit already; rather than chase whether this was a genuine geometry
    // bug or just a gap in the audit's own wall-line reconstruction for
    // this specific new combination, removing the width step entirely
    // (this hole's identity is the sliders, not this corner) sidesteps
    // the question -- confirmed clean by re-running the audit after.
    // Direct follow-up user request: "can the sliders not extend to the
    // curved [leaning hills] sides too" -- the old middle segment (flat,
    // 1.7m) is now TWO collinear hills sub-segments, leaning opposite
    // ways (left, then right -- "left side slanted, then right hand
    // slanted" is literally the user's own description), same 1.7m total
    // so nothing else needed recomputing. Still flat at both the tee and
    // the final bend into the cup ("starting and ending positions are
    // still flat on the ground," also the user's own words, and also
    // this engine's own hard rule -- hills/slope terrain is never valid
    // on the tee or cup segment). The two sliders that used to sweep over
    // flat ground now ride this leaning terrain directly: a real new
    // capability, not just coincidental placement -- see hazards.ts's
    // spawnSlider and course.ts's segmentHeightFn/obstacle-loop for how a
    // slider now samples the SAME real height function the ball itself
    // rolls on (its own lateral offset feeds the terrain's `v` coordinate
    // live, every frame), instead of assuming flat ground the way every
    // obstacle here used to. Modest amplitude (0.08, below Finale's own
    // 0.09-0.11) -- this hole's identity is still the sliders, the lean
    // is a real but secondary layer on top, not a second Finale.
    // Direct follow-up user request: the leaning terrain read as too
    // similar to Rolling Hills' own bumpy 'hills' character -- "make the
    // hilly portion more of a gradient...so its not the same type of hill
    // like the rolling hills hole." First tried plain 'slope' (one
    // perfectly smooth rise-and-fall) -- a SECOND follow-up request then
    // asked for the actual missing piece: "wheres the gradient like calc
    // 3 term texture that should be WAVY bump...not the same as hole 4
    // and 12." A perfectly smooth slope wasn't actually distinct enough
    // either -- terrain.ts's new 'gradient' (wavyGradientHeight) is a
    // real third character: slopeHeight's own smooth envelope (an actual
    // gradient, a real net rise/fall trend) with a smaller-scale, tapered
    // multi-term wave texture layered on top of it (reusing bumpHeight's
    // own 3-term sine construction, just at reduced amplitude) -- visibly
    // textured/wavy, not a single featureless curve, but still a real
    // gradient trend underneath, unlike Rolling Hills' own slope->bump->
    // slope SEQUENCE or The Finale's pure bump-only weave. Same
    // terrainLean/amplitude values as before, same taper-flush-at-both-
    // ends guarantee every height function here already provides.
    name: 'Side to Side', par: 4, radius: 0.06,
    segments: [
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.45 },
      { length: 0.85, angleDeg: 0, laneHalfWidth: 0.45, terrain: 'gradient', terrainAmplitude: 0.08, terrainLean: -0.4, framePostsAtStart: true },
      // framePostsAtEnd -- direct user follow-up: "hole 11 (side to side)
      // has uneven pillars on both ends of the bridge...ensure theyre
      // both the same type of pillars." This segment's own far end feeds
      // directly into the final -10deg bend, not a collinear join, which
      // used to mean no posts at all there (framePostsAtStart only ever
      // fires on a collinear join) -- framePostsAtEnd (course.ts) is a
      // separate, additive block that fires regardless, so this end gets
      // the exact same post style/height as the other.
      { length: 0.85, angleDeg: 0, laneHalfWidth: 0.45, terrain: 'gradient', terrainAmplitude: 0.08, terrainLean: 0.4, framePostsAtEnd: true },
      { length: 1.2, angleDeg: -10, laneHalfWidth: 0.45 },
    ],
    obstacles: [
      { shape: 'slider', at: 0.45, lateralOffset: 0, sliderRange: 0.28, length: 0.12, period: 2.4, phase: 0 },
      { shape: 'slider', at: 0.60, lateralOffset: 0, sliderRange: 0.28, length: 0.12, period: 2.4, phase: 0.5 },
      { shape: 'slider', at: 0.85, lateralOffset: 0, sliderRange: 0.22, length: 0.1, period: 2.0, phase: 0.25 },
    ],
  },
  {
    // H10 -- The Finale (hard, par 5). Total 8.5m, unchanged.
    // The single hills segment (seg1, 1.7m) is now split into TWO shorter
    // collinear segments with DIFFERENT height functions -- a climb
    // (slopeHeight) into a short flurry of smaller bumps (bumpHeight) --
    // deliberately a different shape pattern from Rolling Hills' own
    // slope->bump->slope, so the two hilly holes don't feel like repeats
    // of each other. Still all 0° through segment 3 (flat->slope->hills->
    // flat all collinear, zero bend/corner-trim involvement, same as
    // before) -- the three real bends from the old seg3 onward are
    // UNCHANGED (same angles/widths, just shifted one index later by the
    // split), re-verified clean below rather than assumed.
    // A real, confirmed bug caught here (a user screenshot, not a
    // guess): an earlier version of this pass added a second obstacle
    // right next to the windmill, meant as a fixed tight-cut alternative
    // to its timed rotating gap -- but its placement put it inside the
    // windmill's own blade-sweep radius, so the spinning blade visibly
    // clipped through it every rotation. Removed rather than re-tuned
    // again: the roster already has two real risk/reward forks (Island
    // Cove's ramp shortcut, Dogleg Boomerang's timed gates), and cramming
    // a third right next to a moving part it has to avoid isn't worth the
    // risk of a second overlap nobody catches before it ships.
    // Direct user request, this pass: the first ramp (old 0.37) and the
    // second windmill (old 0.75) are both gone -- "remove the first ramp
    // and the second spinner" -- leaving one windmill (0.44, kept) and
    // one ramp (0.82, kept) rather than two of each. A slider
    // (hazards.ts's new spawnSlider) fills the gap the removed windmill
    // left, on the same stretch (the 15deg bend run), so the hole still
    // has a hazard there, just a different kind -- The Finale's own
    // "greatest hits" identity means pulling in this roster's other new
    // mechanic too, not just removing content.
    // The hills stretch is now also a real water hazard, not just scenery
    // -- direct user request ("water lake UNDERNEATH the rolling hills").
    // All three hills segments are walls:false (same open-sided mechanism
    // Balancing Act/Island Cove already use -- course.ts's unconditional
    // "any walls:false segment gets flanking water" loop doesn't care
    // whether the segment is flat or a heightfield) and narrowed from
    // 0.55 to 0.4 ("make the rolling hills a bit more narrow"), reading
    // as a real raised strip of land between two bodies of water instead
    // of a wide fairway that merely LOOKS hilly. hasWaterHazard: true for
    // the correct splash message/sound; `elevated` is NOT set here (that
    // flag means something different -- Island Cove's whole-hole
    // surrounding-water picture -- and this hole doesn't want a second,
    // bigger background lake layered under its own existing backdrop).
    // Needed one real new capability to make this possible at all:
    // terrain.ts's buildHillySegment used to build its own side walls
    // completely unconditionally, with no way to ever suppress them for
    // a hills segment -- course.ts's existing hasWallsHere check only
    // ever gated the SEPARATE flat-segment wall path, skipping this
    // function's call entirely rather than ever telling it not to build
    // its own. Fixed by threading a wallsEnabled flag through (appended
    // as the function's last parameter specifically so no existing
    // positional call site needed to change), defaulting true so Rolling
    // Hills and this hole's own non-water segments are unaffected.
    // One windmill (1.6) and one ramp remain from before, plus the new
    // slider replacing the removed second windmill -- still three moving-
    // part hazards on this hole, just a more varied set of them, matching
    // its own "greatest hits finale" identity.
    // The hills stretch is still THREE shorter segments with alternating
    // terrainLean (direct user request from an earlier pass for "a
    // slight left to right to left hill") -- a real lateral weave down
    // the fairway, deliberately a DIFFERENT shape character from Rolling
    // Hills' own slope->bump->slope. All collinear (0°) like before -- a
    // lean/lateral/width/walls change never touches angleDeg, so this
    // carries zero bend/corner-trim risk regardless.
    // Every obstacle fraction still lands on the same real flat segment
    // it always did (no segment LENGTHS changed here, only width/walls
    // on the hills stretch and the obstacle list itself), so nothing
    // needed recomputing against a new total.
    name: 'The Finale', par: 5, radius: 0.05,
    hasWaterHazard: true,
    segments: [
      { length: 1.1, angleDeg: 0, laneHalfWidth: 0.55 },
      { length: 0.6, angleDeg: 0, laneHalfWidth: 0.4, walls: false, terrain: 'hills', terrainAmplitude: 0.09, terrainLean: -0.45 },
      { length: 0.5, angleDeg: 0, laneHalfWidth: 0.4, walls: false, terrain: 'hills', terrainAmplitude: 0.11, terrainLean: 0.45 },
      { length: 0.6, angleDeg: 0, laneHalfWidth: 0.4, walls: false, terrain: 'hills', terrainAmplitude: 0.09, terrainLean: -0.45 },
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.52 },
      { length: 1.5, angleDeg: -28, laneHalfWidth: 0.46 },
      { length: 1.6, angleDeg: 15, laneHalfWidth: 0.42 },
      { length: 1.0, angleDeg: -8, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      // Square, not the roster's usual circle -- direct user request so
      // this trap reads as visibly different from the large circular one
      // later on this same hole (at 0.60), not two copies of the same
      // shape back-to-back on its own "greatest hits" finale.
      { shape: 'sand', at: 0.09, radius: 0.20, sandShape: 'square' },
      { shape: 'windmill', at: 0.44, gapFraction: 0.6, speed: 1.6 },
      { shape: 'sand', at: 0.60, radius: 0.20 },
      { shape: 'slider', at: 0.75, lateralOffset: 0, sliderRange: 0.2, length: 0.1, period: 2.2, phase: 0 },
      { shape: 'ramp', at: 0.82, horizontalRun: 0.16, height: 0.05 },
    ],
  },
];

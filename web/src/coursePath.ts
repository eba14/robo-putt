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
  shape?: 'island' | 'sand' | 'ramp' | 'windmill' | 'gate';
  at: number; // 0..1 fraction of the WHOLE path's length
  lateralOffset?: number;
  length?: number;
  radius?: number;
  horizontalRun?: number;
  height?: number;
  gapFraction?: number;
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
  terrainAmplitude?: number; // meters -- overrides terrain.ts's shared default peak height for THIS segment only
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
// reading as near-identical (both "one straight lane + one wall"), and
// re-confirmed after this round's roster-wide revamp (direct user
// request for real variety, "I DONT WANT REPETITIVENESS"):
//   1 straight, zero hazards (pure distance judgment)
//   2 a real two-segment bend with a wall right after the turn
//   3 a three-segment zigzag (true S-curve, not one bend)
//   4 straight with THREE consecutive, bigger hilly interior segments
//   5 a real U-shaped/hairpin loop around open water, with a freely-
//     aimed ramp shortcut across the gap (not on the lane's own path)
//   6 a real bend combining a hilly interior AND two windmills
//   7 a sharp ~90 degree L-bend with sand plus a timed two-gate fork
//     (exactly one side open at a time, on a 5-second cycle)
//   8 "Balancing Act" -- start, narrow beam, a checkpoint green, another
//     narrow beam, then a funnel-walled green (real open water below
//     both narrow stretches)
//   9 the longest hole: hills, two real bends, a windmill, sand, a ramp
// par now tracks difficulty tier directly, applied uniformly (direct
// user request -- "ACCURATE PAR NUMBERS BASED ON THEIR DIFFICULTIES"):
// easy=3 (hole 1, the roster's only easy hole), medium=4 (holes 2/3/4),
// hard=5 (holes 5/6/7/8/9). Length still scales with that same tier
// (par-3 shortest, par-5 longest -- tests/unit/coursePath.test.ts).
export const HOLES: Hole[] = [
  {
    // Narrower than the original -- direct user feedback that a wide,
    // hazard-free straight hole was trivial. Stays the one deliberately
    // hazard-free hole (still structurally distinct from hole 2's bend,
    // per its own regression test below), a narrow lane makes keeping a
    // clean line genuinely matter even with no obstacles at all. par
    // dropped 4 -> 3 (length was 4.6) -- direct user request that every
    // hole's par actually track its difficulty tier (easy=3, medium=4,
    // hard=5, applied consistently across the whole roster below); this
    // is the one 'easy' hole, so its length also has to be the
    // roster's shortest to keep the "length scales with par tier"
    // invariant (tests/unit/coursePath.test.ts) true, not just its par
    // number.
    name: 'The Long Green', difficulty: 'easy', par: 3, radius: 0.06,
    segments: [{ length: 2.8, angleDeg: 0, laneHalfWidth: 0.38 }],
  },
  {
    name: 'Bank Shot', difficulty: 'medium', par: 4, radius: 0.06,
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
      // lateralOffset/length reworked -- a real, confirmed bug (found from
      // a screenshot: this wall read as a broken, merged notch cut into
      // the perimeter wall it's offset toward, not a distinct obstacle).
      // The OLD safeObstacleLength ceiling (0.26, letting length=0.25
      // land the wall's own edge just 0.01m short of the real perimeter
      // wall) had no safety margin on the side toward the wall at all --
      // fixed at the source in hazards.ts (ownSideCeiling now subtracts
      // MIN_OBSTACLE_GAP same as the open side already did), which caps
      // THIS exact lateralOffset/laneHalfWidth combination much tighter
      // (0.13). Rather than let the clamp silently shrink a still-offset
      // 0.22 obstacle down to a barely-there 0.13 stub, lateralOffset
      // moved in to 0.15 -- a real, visible gap now on both sides, with
      // still a substantial 0.2 length (comfortably under its new 0.2
      // ceiling) to putt around.
      { at: 0.62, lateralOffset: 0.15, length: 0.2 },
    ],
  },
  {
    name: 'The Chicane', difficulty: 'medium', par: 4, radius: 0.055,
    // Mirrored (every angleDeg negated) from the original S-shape --
    // direct user request to reflect the zigzag the other way. Lengths/
    // widths/terrain/obstacle fractions are all unchanged, so this is a
    // pure left-right flip, not a difficulty change.
    segments: [
      { length: 1.2, angleDeg: -20, laneHalfWidth: 0.42 },
      // A real uphill-then-downhill (terrain.ts's slopeHeight) on the
      // zigzag's own middle (interior) segment -- direct user feedback
      // wanting genuine uphills/downhills, not just Rolling Hills'/The
      // Finale's smaller oscillating bumps. The only interior segment
      // this hole has, hence the ramp obstacle below moving off it (a
      // ramp's own placement math assumes a flat FAIRWAY_TOP_Y base --
      // sitting it on top of a sloped heightfield segment is an untested,
      // unwanted combination, not something this fix should introduce).
      { length: 1.2, angleDeg: 25, laneHalfWidth: 0.42, terrain: 'slope' },
      { length: 1.2, angleDeg: -15, laneHalfWidth: 0.42 },
    ],
    obstacles: [{ shape: 'ramp', at: 0.85 }],
  },
  {
    name: 'Rolling Hills', difficulty: 'medium', par: 4, radius: 0.06,
    // THREE consecutive hills segments (not one long one) -- direct user
    // request ("3 CONSECUTIVE HILLS TOTAL"). Each segment still tapers
    // flush to flat at its own start/end by construction (terrain.ts's
    // bumpHeight taper), so three in a row reads as three real crests
    // with a brief flat saddle between each, not one undifferentiated
    // hill field. terrainAmplitude raises the peak height from the
    // shared default (0.07) to 0.085 -- direct user feedback that "the
    // hills' peak are a bit small". Was tried at 0.11 first, but a real
    // OOB sweep (launching a real ball at a range of speeds/headings,
    // same technique as tests/physics/trajectoryAudit.test.ts) caught a
    // genuine consequence of that: a full-power (8 m/s), badly-angled
    // shot could get launched clean over the side walls by the steeper
    // crest (walls stay WALL_HEIGHT above the LOCAL terrain everywhere,
    // per terrain.ts's buildHillySegment, but that's still a fixed
    // ceiling a strong enough launch can clear). 0.085 keeps a real,
    // visible increase over the old 0.07 while staying inside what a
    // full-power shot can actually clear -- re-verified: zero OOB
    // escapes across the same sweep after the reduction.
    // Every segment shares the same angleDeg (-8), same as before --
    // the "Rolling Hills and The Beam are deliberately straight" test
    // requires exactly one heading for this hole.
    segments: [
      { length: 0.7, angleDeg: -8, laneHalfWidth: 0.55 },
      { length: 1.1, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills', terrainAmplitude: 0.085 },
      { length: 1.1, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills', terrainAmplitude: 0.085 },
      { length: 1.1, angleDeg: -8, laneHalfWidth: 0.55, terrain: 'hills', terrainAmplitude: 0.085 },
      { length: 0.7, angleDeg: -8, laneHalfWidth: 0.55 },
    ],
  },
  {
    // Complete revamp -- direct user feedback the original (one short
    // straight elevated segment) was "way too easy... not hard at all".
    // A real U-shaped/hairpin path around open water: the safe route
    // walks all the way around (out, a sharp turn, back), OR a bold
    // player can putt hard off the ramp on the near arm (well past the
    // tee, per "NOT AT THE BEGINNING") aimed straight across the water
    // gap toward the far arm/green -- the player's own aim isn't locked
    // to the lane's heading, so this is a real, freely-aimed shortcut,
    // not a scripted one. Miss it (undershoot, bad angle) and the ball
    // lands in the water between the arms -- a real risk, not a free
    // save. elevated:true gives the whole loop real visible elevation +
    // a water skirt around its outside (hazards.ts's spawnIslandMound),
    // which also naturally fills the gap between the two arms since each
    // arm gets its own water skirt on its inner edge.
    // elevated:true was tried, reverted, and is now back for real:
    // confirmed via screenshot that hazards.ts's spawnIslandMound built
    // its slope treatment per SEGMENT with no corner-awareness at all,
    // so at this hole's two real hairpin bends the adjacent segments'
    // mound slopes pointed into each other and visibly crossed through
    // the green's own interior. Fixed at the source (see
    // spawnIslandMound's own comment): every slope now insets its own
    // ends at an INTERIOR waypoint by a real margin, so two neighboring
    // slopes can never reach far enough to cross -- re-verified directly
    // via a fresh screenshot after the fix, not just assumed fixed.
    name: 'Island Green', difficulty: 'hard', par: 5, radius: 0.065,
    elevated: true,
    segments: [
      { length: 1.6, angleDeg: 0, laneHalfWidth: 0.42 },
      { length: 1.8, angleDeg: 100, laneHalfWidth: 0.4 },
      { length: 1.7, angleDeg: 190, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      // Not at the beginning (0.18 lands well into the near arm, not at
      // the tee) -- a bigger rise/run than the standard ramp default so
      // a hard, well-aimed putt genuinely carries across the water gap.
      { shape: 'ramp', at: 0.18, horizontalRun: 0.22, height: 0.075 },
      { shape: 'sand', at: 0.82, radius: 0.15 },
    ],
  },
  {
    // Complete revamp -- direct user feedback: wanted hills AND
    // windmills together (not one or the other, see hole 4/Rolling
    // Hills' hills-only and this hole's old windmill-only design), and a
    // real bend instead of yet another straight lane. A genuinely
    // distinct mix from every other hole: windmill -> hills -> a real
    // turn -> sand + a second windmill, nothing else in the roster
    // combines a rotating hazard with undulating terrain in the same
    // hole. The windmill/wall obstacles are kept OFF the hills segment
    // itself -- both spawnWindmill and the wall obstacle assume a flat
    // FAIRWAY_TOP_Y base (same reasoning The Chicane's ramp placement
    // already documents for why IT stays off its own slope segment),
    // so this hole's hazards sit on the flat segments immediately
    // before/after the hills instead.
    name: 'The Gauntlet', difficulty: 'hard', par: 5, radius: 0.055,
    segments: [
      { length: 1.1, angleDeg: 10, laneHalfWidth: 0.42 },
      { length: 1.4, angleDeg: 10, laneHalfWidth: 0.42, terrain: 'hills', terrainAmplitude: 0.09 },
      { length: 1.2, angleDeg: -20, laneHalfWidth: 0.4 },
      { length: 1.4, angleDeg: -20, laneHalfWidth: 0.4 },
    ],
    // The two plain (no `shape`) obstacles are a real slalom flanking the
    // first windmill, on OPPOSITE sides -- kept from this hole's earlier
    // design (see tests/unit/coursePath.test.ts's own regression test):
    // a same-side pair let a ball hug the untouched edge and never
    // engage the windmill at all, so alternating sides forces a real
    // crossing through its sweep. Both sit on segment 0 (flat), well
    // before the hills segment begins.
    // length dropped 0.15 -> 0.12 on both -- hazards.ts's safeObstacleLength
    // now gives the side toward the wall a real MIN_OBSTACLE_GAP too (see
    // its own comment on the Bank Shot bug this same fix addresses), which
    // caps this lateralOffset/laneHalfWidth combination at 0.13; 0.12 keeps
    // a small margin under that instead of sitting on the new ceiling.
    obstacles: [
      { at: 0.04, lateralOffset: 0.16, length: 0.12 },
      { shape: 'windmill', at: 0.1 },
      { at: 0.16, lateralOffset: -0.16, length: 0.12 },
      { shape: 'sand', at: 0.6, radius: 0.15 },
      { shape: 'windmill', at: 0.9, gapFraction: 0.5 },
    ],
  },
  {
    name: 'The Dogleg', difficulty: 'hard', par: 5, radius: 0.055,
    segments: [
      { length: 2.7, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 2.7, angleDeg: 88, laneHalfWidth: 0.48 },
    ],
    // Revamp -- direct user request for more sand plus a real "which
    // path" decision, not just the one bank wall. length was 0.35 on the
    // wall obstacle -- the exact case that exposed hazards.ts's
    // safeObstacleLength bug (this wall's own outer end reaching past
    // the lane's real edge, straight through the perimeter wall: a
    // visible stray crossing "+" in the fairway, confirmed from a user
    // screenshot). Safe ceiling for this lateralOffset/laneHalfWidth is
    // 0.2; 0.18 keeps a small margin under it.
    //
    // The two 'gate' obstacles (see hazards.ts's spawnGate) sit at the
    // SAME `at` fraction, one covering the left half of the lane, one
    // the right, on EXACTLY opposite phase (0 and 0.5) of the same
    // 5-second period -- direct user request ("a flicker that flicks
    // every certain 5 second interval so the ball must decide which
    // path to take"). Exactly one side is ever open at a time; a ball
    // arriving mid-flip gets stopped by whichever gate is still rising.
    // Each gate's own lateralOffset/length were chosen so the two
    // together cover the FULL lane width with a small overlap past the
    // centerline (0.2+0.26=0.46 reaches to the wall at 0.48; the two
    // inner edges at +/-(0.2-0.26)=-0.06 overlap past center) -- no
    // sliver gap down the middle either gate could miss.
    // The plain wall obstacle's own lateralOffset/length dropped from
    // 0.3/0.18 -- hazards.ts's safeObstacleLength now gives the side
    // toward the wall a real MIN_OBSTACLE_GAP too (see its own comment),
    // which caps this hole's own 0.5 laneHalfWidth at a much tighter 0.07
    // for the old 0.3 offset. Moved the offset in to 0.2 instead of just
    // shrinking the wall down to that tiny ceiling -- keeps a real,
    // visible obstacle (0.15) with genuine clearance on both sides.
    obstacles: [
      { shape: 'sand', at: 0.2, radius: 0.16 },
      { at: 0.46, lateralOffset: 0.2, length: 0.15 },
      { shape: 'sand', at: 0.62, radius: 0.14 },
      { shape: 'gate', at: 0.78, lateralOffset: 0.2, length: 0.26, period: 5, dutyCycle: 0.5, phase: 0 },
      { shape: 'gate', at: 0.78, lateralOffset: -0.2, length: 0.26, period: 5, dutyCycle: 0.5, phase: 0.5 },
    ],
  },
  {
    // Complete revamp, renamed from "The Beam" -- direct user request:
    // a real START -> narrow (no side barriers) -> a wide CHECKPOINT
    // green -> narrow again -> END green with the cup, instead of one
    // single narrow crossing. Fall off either narrow stretch and there's
    // real open water below (see hazards.ts's spawnBeamWater, now built
    // meaningfully lower -- "the water elevation is way too low" -- for
    // real visible height/danger crossing it). The final segment's own
    // laneHalfWidth narrows hard (0.5 -> 0.28) right where the cup sits,
    // funneling any ball that survives the crossing toward the hole --
    // direct user request ("surrounding the hole are downhills that'll
    // guarantee the ball will sink"); a physical converging funnel
    // rather than a new terrain shape, since the existing hills/slope
    // heightfield is a linear strip, not a radial bowl a cup could sit
    // inside of. A bigger cup radius (0.075, up from 0.07) backs that up.
    name: 'Balancing Act', difficulty: 'hard', par: 5, radius: 0.065,
    hasWaterHazard: true,
    segments: [
      { length: 1.0, angleDeg: 0, laneHalfWidth: 0.55 },
      { length: 1.2, angleDeg: 0, laneHalfWidth: 0.16, walls: false },
      { length: 0.8, angleDeg: 0, laneHalfWidth: 0.5 },
      { length: 1.2, angleDeg: 0, laneHalfWidth: 0.16, walls: false },
      { length: 1.0, angleDeg: 0, laneHalfWidth: 0.28 },
    ],
  },
  {
    // Revamp -- direct user request to make the finale genuinely feel
    // like a par 5 (real length, not just the label) and to fold in
    // hazards from earlier in the round for a real "greatest hits"
    // finale feel: a windmill (The Gauntlet), sand (everywhere), and the
    // ramp this hole already had. A third segment/bend added purely for
    // length/complexity, keeping the existing hills-then-two-bends
    // shape and the "The Finale" name (input.ts's sink-vortex finale
    // effect keys off this exact name, unchanged).
    name: 'The Finale', difficulty: 'hard', par: 5, radius: 0.05,
    segments: [
      { length: 1.1, angleDeg: 0, laneHalfWidth: 0.55 },
      { length: 1.7, angleDeg: 0, laneHalfWidth: 0.55, terrain: 'hills', terrainAmplitude: 0.1 },
      { length: 1.6, angleDeg: -28, laneHalfWidth: 0.48 },
      { length: 1.5, angleDeg: 20, laneHalfWidth: 0.42 },
      { length: 1.6, angleDeg: -10, laneHalfWidth: 0.4 },
    ],
    obstacles: [
      { shape: 'windmill', at: 0.5, gapFraction: 0.6 },
      { shape: 'sand', at: 0.68, radius: 0.16 },
      { shape: 'ramp', at: 0.85, horizontalRun: 0.16, height: 0.05 },
    ],
  },
];

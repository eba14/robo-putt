import { describe, it, expect } from 'vitest';
import { HOLES, STAGE_TEE_XY, walkSegments, holeWorldPosition, resolvePathFraction, cameraFraming } from '../../src/coursePath';
import { safeObstacleLength, safeSandRadius, safeIslandRadius, safeWindmillBladeHalfLength, safeBumperRadius, safeWindRadius, MIN_OBSTACLE_GAP } from '../../src/hazards';

describe('HOLES roster', () => {
  it('has exactly 10 holes', () => {
    expect(HOLES.length).toBe(10);
  });

  // Rebalanced to a realistic 40-par round -- direct user request: no
  // par-2 holes, exactly 2x par-3 / 6x par-4 / 2x par-5. Two holes (a
  // bumper-field "Plinko Drop" and a step-pyramid "Temple Climb") lived
  // here briefly at 12 holes/48 par, then were removed entirely on
  // direct user follow-up ("i made the executive decision to remove
  // holes plinko and temple climb...those 2 are too hard to describe
  // now") -- back to this 10-hole/40-par shape. Round total:
  // 3+4+4+4+4+5+4+3+4+5 = 40 strokes.
  it('every hole has a realistic par value (3–5)', () => {
    const EXPECTED_PARS: Record<string, number> = {
      'The Long Green': 3,
      'Bank Shot': 4,
      'Zigzag Lane': 4,
      'Rolling Hills': 4,
      'Island Cove': 4,
      'Gauntlet Run': 5,
      'Dogleg Boomerang': 4,
      'Balancing Act': 3,
      'Side to Side': 4,
      'The Finale': 5,
    };
    for (const hole of HOLES) {
      expect(hole.par, `${hole.name} par`).toBe(EXPECTED_PARS[hole.name]);
    }
  });

  it('The Finale is always the last hole', () => {
    expect(HOLES[HOLES.length - 1].name).toBe('The Finale');
  });

  it('round total par is 40, with exactly 2 par-3s, 6 par-4s, and 2 par-5s', () => {
    const total = HOLES.reduce((sum, h) => sum + h.par, 0);
    expect(total).toBe(40);
    const countByPar = (par: number) => HOLES.filter((h) => h.par === par).length;
    expect(countByPar(3)).toBe(2);
    expect(countByPar(4)).toBe(6);
    expect(countByPar(5)).toBe(2);
  });

  it('every hole has a unique name', () => {
    const names = HOLES.map((h) => h.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // Direct regression for a real conflict this pass fixed (The Chicane's
  // ramp used to sit on the same segment as its new slope terrain): a
  // ramp's own placement math (hazards.ts's spawnRamp) assumes a flat
  // FAIRWAY_TOP_Y base -- sitting it on top of a sloped/hilly heightfield
  // segment is an untested, unwanted combination, not something a future
  // hole edit should silently reintroduce.
  it('no ramp obstacle sits on a hills/slope terrain segment', () => {
    for (const hole of HOLES) {
      for (const ob of hole.obstacles ?? []) {
        if (ob.shape !== 'ramp') continue;
        // Walk the same cumulative-length logic resolvePathFraction
        // itself uses to find which real segment this fraction lands on.
        let covered = 0;
        const totalLength = hole.segments.reduce((s, seg) => s + seg.length, 0);
        const targetDist = ob.at * totalLength;
        for (const seg of hole.segments) {
          const segEnd = covered + seg.length;
          if (targetDist <= segEnd || seg === hole.segments[hole.segments.length - 1]) {
            expect(seg.terrain, `${hole.name}'s ramp at ${ob.at}`).not.toBe('hills');
            expect(seg.terrain, `${hole.name}'s ramp at ${ob.at}`).not.toBe('slope');
            break;
          }
          covered = segEnd;
        }
      }
    }
  });

  it('never puts hills/slope terrain on the tee or cup segment (buildHole enforces this at runtime -- verify the data itself never triggers it)', () => {
    for (const hole of HOLES) {
      expect(['hills', 'slope']).not.toContain(hole.segments[0].terrain);
      expect(['hills', 'slope']).not.toContain(hole.segments[hole.segments.length - 1].terrain);
    }
  });

  it('a hole with two cross-lane walls flanking a windmill puts them on OPPOSITE sides (a real slalom, not a hazard a player can skip by hugging one edge)', () => {
    // Direct regression for a confirmed design bug: Gauntlet Run's two
    // walls originally both had the same positive lateralOffset, so a
    // ball could just stay on the untouched side the entire way and
    // never have to engage the windmill at all.
    const hole = HOLES.find((h) => h.name === 'Gauntlet Run')!;
    const walls = (hole.obstacles ?? []).filter((o) => !o.shape); // the default case is a cross-lane wall
    expect(walls.length).toBeGreaterThanOrEqual(2);
    const signs = walls.map((w) => Math.sign(w.lateralOffset ?? 0));
    expect(new Set(signs).size).toBeGreaterThan(1);
  });

  it('every obstacle fraction is within [0, 1]', () => {
    for (const hole of HOLES) {
      for (const ob of hole.obstacles ?? []) {
        expect(ob.at).toBeGreaterThanOrEqual(0);
        expect(ob.at).toBeLessThanOrEqual(1);
      }
    }
  });

  it('every segment has a positive length and a sane lane half-width', () => {
    for (const hole of HOLES) {
      for (const seg of hole.segments) {
        expect(seg.length).toBeGreaterThan(0);
        expect(seg.laneHalfWidth).toBeGreaterThan(0.1);
        expect(seg.laneHalfWidth).toBeLessThan(1);
      }
    }
  });

  // Relaxed from a strict "every par3 < every par4 < every par5" ordering
  // -- direct user request (The Long Green to 5.0m) made that invariant
  // impossible to satisfy without also forcing unrelated holes to grow
  // just to preserve it, which nobody asked for. Real par in mini golf
  // doesn't strictly track physical length anyway (a hazard-light par-3
  // can legitimately run longer than a hazard-dense par-4) -- comparing
  // each tier's own AVERAGE length is a more honest invariant: par should
  // still trend longer on the whole, individual holes just aren't forced
  // into a strict per-hole ordering.
  it('hole lengths trend longer with par tier on average: par3 < par4 < par5', () => {
    const totalLength = (h: (typeof HOLES)[number]) => h.segments.reduce((sum, s) => sum + s.length, 0);
    const avgByPar = (par: number) => {
      const lengths = HOLES.filter((h) => h.par === par).map(totalLength);
      return lengths.reduce((sum, l) => sum + l, 0) / lengths.length;
    };
    expect(avgByPar(3)).toBeLessThan(avgByPar(4));
    expect(avgByPar(4)).toBeLessThan(avgByPar(5));
  });

  it('holes 1 and 2 are structurally distinct (not the same near-duplicate shape flagged before)', () => {
    const [hole1, hole2] = HOLES;
    // hole 1: straight, one centered bunker as its only hazard (direct
    // user request -- it used to have zero obstacles and could be aced by
    // just aiming at the flag; a center bunker gives it one real decision
    // without turning it into a second "one bend + sand" hole like #2).
    // hole 2: a real bend (2+ segments) plus its own, differently-shaped
    // hazard (an off-center bank wall, not a centered bunker).
    expect(hole1.segments.length).toBe(1);
    expect(hole2.segments.length).toBeGreaterThan(1);
    expect(hole1.obstacles ?? []).toHaveLength(1);
    expect(hole1.obstacles![0].shape).toBe('sand');
    expect(hole1.obstacles![0].lateralOffset ?? 0).toBe(0); // centered, not off to a side
  });

  it('the holes designed around a bend (Bank Shot, Zigzag Lane, Island Cove, Gauntlet Run, Dogleg Boomerang, Finale) actually bend', () => {
    // Rolling Hills (4) and Balancing Act (8, formerly "The Beam") are
    // deliberately straight, multi-segment holes -- the extra segments
    // exist for the hilly interior / the narrow-crossing structure, not
    // a turn. Only assert "must bend" for the holes whose whole identity
    // IS the bend (Island Cove's real U-shape/hairpin and Gauntlet Run's
    // own revamp both added real turns).
    for (const name of ['Bank Shot', 'Zigzag Lane', 'Island Cove', 'Gauntlet Run', 'Dogleg Boomerang', 'The Finale']) {
      const hole = HOLES.find((h) => h.name === name)!;
      const distinctAngles = new Set(hole.segments.map((s) => s.angleDeg));
      expect(distinctAngles.size, `${name} should have more than one heading`).toBeGreaterThan(1);
    }
  });

  it('Balancing Act is deliberately straight despite having multiple segments (beam-crossing layout requires a shared axis)', () => {
    // Simplified to a single beam crossing, narrower overall, as a par 3
    // -- direct user feedback that the multi-beam versions tried earlier
    // this session (2 beams at par 4, then 3 at par 5) didn't fit a
    // leaner hole as well as one clean, precise crossing does. Every
    // open segment (walls:false) must still share the same heading,
    // that's what makes it a continuous crossing regardless of count.
    // Grew from 1 open segment to 2 (the beam itself, plus the final
    // green behind the cup) on a later direct user follow-up ("hole 8 is
    // way too easy to get a hole in 1 in...remove the back barrier so
    // that the ball can potentially fall in the water if it gets over
    // shot") -- real water now flanks the cup's own green too, not just
    // the beam, so this hole's own two open segments are a deliberate
    // choice, not a count this test should still pin at exactly 1.
    const hole = HOLES.find((h) => h.name === 'Balancing Act')!;
    const beamSegs = hole.segments.filter((s) => s.walls === false);
    expect(beamSegs.length).toBe(2);
    const distinctBeamAngles = new Set(beamSegs.map((s) => s.angleDeg));
    expect(distinctBeamAngles.size).toBe(1);
  });
});

// A real gap in coverage this locks in: hazards.ts's safe* clamps are
// only ever unit-tested with arbitrary inputs (hazards.test.ts), never
// against the roster's own actual authored obstacle data -- nothing
// previously proved that what's written in HOLES below is really what
// gets built, rather than something silently shrunk by a clamp without
// anyone noticing. Every current obstacle passes today (hand-verified
// before writing this test), so this is a pure safety net against a
// future hole edit shipping a hazard smaller than its author intended.
describe('every hole\'s real obstacles survive their safe-size clamp unchanged', () => {
  it('no authored obstacle is silently shrunk by its corresponding hazards.ts clamp', () => {
    for (const hole of HOLES) {
      for (const ob of hole.obstacles ?? []) {
        const { laneHalfWidth } = resolvePathFraction(hole.segments, STAGE_TEE_XY, ob.at);
        switch (ob.shape) {
          case 'sand': {
            const requested = ob.radius ?? 0.2;
            expect(safeSandRadius(requested, laneHalfWidth), `${hole.name} sand radius`).toBeCloseTo(requested, 9);
            break;
          }
          case 'island': {
            const requested = ob.radius ?? 0.15;
            expect(safeIslandRadius(requested, laneHalfWidth), `${hole.name} island radius`).toBeCloseTo(requested, 9);
            break;
          }
          case 'bumper': {
            const requested = ob.radius ?? 0.06;
            const lateralOffset = ob.lateralOffset ?? 0;
            expect(safeBumperRadius(requested, laneHalfWidth, lateralOffset), `${hole.name} bumper radius`).toBeCloseTo(requested, 9);
            break;
          }
          case 'wind': {
            // Deliberately safeWindRadius, not safeSandRadius -- see that
            // function's own comment: a wind zone has no collider, so it
            // doesn't reserve MIN_OBSTACLE_GAP the way a real obstacle
            // does. Balancing Act's own beam (0.13 laneHalfWidth, exactly
            // MIN_OBSTACLE_GAP) is the regression case this guards --
            // using safeSandRadius here would make this assertion fail
            // for exactly the hole this obstacle was requested for.
            const requested = ob.radius ?? 0.2;
            expect(safeWindRadius(requested, laneHalfWidth), `${hole.name} wind radius`).toBeCloseTo(requested, 9);
            break;
          }
          case 'windmill': {
            const requested = laneHalfWidth * (ob.gapFraction ?? 0.55);
            expect(safeWindmillBladeHalfLength(requested, laneHalfWidth), `${hole.name} windmill blade`).toBeCloseTo(requested, 9);
            break;
          }
          case 'ramp':
            break; // spawnRamp uses laneHalfWidth directly, no clamp involved
          case 'gate': {
            // Matches spawnObstacle's own real call exactly -- an
            // authored minGap override (Zigzag Lane's own single, full-
            // width gate uses 0; Dogleg Boomerang's alternating pair still
            // use the ordinary default) has to be read from the obstacle
            // itself, not assumed to always be the default -- otherwise
            // this check isn't actually verifying what hazards.ts will
            // really do with THIS obstacle's own data.
            const lateralOffset = ob.lateralOffset ?? 0.15;
            const requested = ob.length ?? 0.15;
            const minGap = ob.minGap ?? MIN_OBSTACLE_GAP;
            expect(safeObstacleLength(lateralOffset, requested, laneHalfWidth, minGap), `${hole.name} gate length`).toBeCloseTo(requested, 9);
            break;
          }
          case 'slider': {
            // Matches spawnSlider's own real call exactly -- it clamps
            // length against BOTH of the sweep's extremes (the resting
            // center AND the farthest swing-out point), taking the
            // smaller of the two, not just one check the way a static
            // wall/gate only ever needs (see spawnSlider's own comment
            // for why both ends are the only two points that can ever be
            // the tightest constraint). Both have to come back unclamped
            // for this obstacle's authored size to actually be what
            // Side to Side's own data says it should be.
            const centerOffset = ob.lateralOffset ?? 0;
            const sliderRange = ob.sliderRange ?? 0.2;
            const requested = ob.length ?? 0.15;
            const minGap = ob.minGap ?? MIN_OBSTACLE_GAP;
            const farExtreme = Math.abs(centerOffset) + sliderRange;
            expect(safeObstacleLength(centerOffset, requested, laneHalfWidth, minGap), `${hole.name} slider length @ center`).toBeCloseTo(requested, 9);
            expect(safeObstacleLength(farExtreme, requested, laneHalfWidth, minGap), `${hole.name} slider length @ extreme`).toBeCloseTo(requested, 9);
            break;
          }
          default: {
            // The un-named default case in spawnObstacle -- a cross-lane wall.
            const lateralOffset = ob.lateralOffset ?? 0.15;
            const requested = ob.length ?? 0.15;
            expect(safeObstacleLength(lateralOffset, requested, laneHalfWidth), `${hole.name} wall length`).toBeCloseTo(requested, 9);
          }
        }
      }
    }
  });
});

describe('walkSegments', () => {
  it('starts at the given tee position', () => {
    const { waypoints } = walkSegments(HOLES[0].segments, STAGE_TEE_XY);
    expect(waypoints[0]).toEqual(STAGE_TEE_XY);
  });

  it('produces one more waypoint than there are segments', () => {
    const hole = HOLES[6]; // Dogleg Boomerang, 2 segments
    const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
    expect(waypoints.length).toBe(hole.segments.length + 1);
  });

  it('total length equals the sum of segment lengths', () => {
    for (const hole of HOLES) {
      const { totalLength } = walkSegments(hole.segments, STAGE_TEE_XY);
      const expected = hole.segments.reduce((sum, s) => sum + s.length, 0);
      expect(totalLength).toBeCloseTo(expected, 6);
    }
  });

  it('a single straight segment at angle 0 moves purely along +x', () => {
    const { waypoints } = walkSegments([{ length: 2, angleDeg: 0, laneHalfWidth: 0.5 }], [0, 0]);
    expect(waypoints[1][0]).toBeCloseTo(2, 6);
    expect(waypoints[1][1]).toBeCloseTo(0, 6);
  });
});

describe('holeWorldPosition', () => {
  it('matches the last waypoint from walkSegments', () => {
    for (const hole of HOLES) {
      const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
      const pos = holeWorldPosition(hole, STAGE_TEE_XY);
      expect(pos).toEqual(waypoints[waypoints.length - 1]);
    }
  });
});

describe('resolvePathFraction', () => {
  it('resolves t=0 to the tee and t=1 to the cup', () => {
    const hole = HOLES[6]; // Dogleg Boomerang
    const atStart = resolvePathFraction(hole.segments, STAGE_TEE_XY, 0);
    const atEnd = resolvePathFraction(hole.segments, STAGE_TEE_XY, 1);
    expect(atStart.position[0]).toBeCloseTo(STAGE_TEE_XY[0], 6);
    expect(atStart.position[1]).toBeCloseTo(STAGE_TEE_XY[1], 6);
    const holeXY = holeWorldPosition(hole, STAGE_TEE_XY);
    expect(atEnd.position[0]).toBeCloseTo(holeXY[0], 6);
    expect(atEnd.position[1]).toBeCloseTo(holeXY[1], 6);
  });

  it('a mid-fraction on a bent hole lands on one of its actual segments, not the straight-line chord', () => {
    const hole = HOLES[6]; // Dogleg Boomerang -- a sharp bend, chord != path
    const { angleRad } = resolvePathFraction(hole.segments, STAGE_TEE_XY, 0.25);
    // 0.25 of the total path (5.2m) is 1.3m in -- still within segment 0
    // (2.0m long), so the resolved angle must match segment 0's own
    // heading (0 degrees), not some blended chord angle.
    expect(angleRad).toBeCloseTo(0, 6);
  });
});

describe('cameraFraming', () => {
  it('produces a finite, above-ground camera position for every hole', () => {
    for (const hole of HOLES) {
      const frame = cameraFraming(hole, STAGE_TEE_XY);
      for (const v of [...frame.position, ...frame.target]) {
        expect(Number.isFinite(v)).toBe(true);
      }
      expect(frame.position[1]).toBeGreaterThan(0);
    }
  });
});

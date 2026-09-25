import { describe, it, expect } from 'vitest';
import { HOLES, STAGE_TEE_XY, walkSegments, holeWorldPosition, resolvePathFraction, cameraFraming } from '../../src/coursePath';
import { safeObstacleLength, safeSandRadius, safeIslandRadius, safeWindmillBladeHalfLength, MIN_OBSTACLE_GAP } from '../../src/hazards';

describe('HOLES roster', () => {
  it('has exactly 9 holes', () => {
    expect(HOLES.length).toBe(9);
  });

  // Direct user request: every hole's par tracks its difficulty tier
  // exactly, uniformly (easy=3, medium=4, hard=5) -- see coursePath.ts's
  // own HOLES roster comment for the full reasoning. Was
  // [4,4,4,4,3,4,5,3,5] before this pass, which mismatched difficulty
  // for holes 1 (easy, par 4) and 5 (medium, par 3).
  it('every hole\'s par exactly matches its own difficulty tier (easy=3, medium=4, hard=5)', () => {
    const expectedPar = { easy: 3, medium: 4, hard: 5 } as const;
    for (const hole of HOLES) {
      expect(hole.par, `${hole.name} (${hole.difficulty})`).toBe(expectedPar[hole.difficulty]);
    }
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
    // Direct regression for a confirmed design bug: The Gauntlet's two
    // walls originally both had the same positive lateralOffset, so a
    // ball could just stay on the untouched side the entire way and
    // never have to engage the windmill at all.
    const hole = HOLES.find((h) => h.name === 'The Gauntlet')!;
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

  it('par-5 holes are the two longest, par-3 holes are the two shortest (length scales with par tier)', () => {
    const totalLength = (h: (typeof HOLES)[number]) => h.segments.reduce((sum, s) => sum + s.length, 0);
    const byPar = (par: number) => HOLES.filter((h) => h.par === par).map(totalLength);
    const par5Lengths = byPar(5);
    const par3Lengths = byPar(3);
    const par4Lengths = byPar(4);
    expect(Math.min(...par5Lengths)).toBeGreaterThan(Math.max(...par4Lengths));
    expect(Math.max(...par3Lengths)).toBeLessThan(Math.min(...par4Lengths));
  });

  it('holes 1 and 2 are structurally distinct (not the same near-duplicate shape flagged before)', () => {
    const [hole1, hole2] = HOLES;
    // hole 1: straight, no obstacles. hole 2: a real bend (2+ segments).
    expect(hole1.segments.length).toBe(1);
    expect(hole2.segments.length).toBeGreaterThan(1);
    expect(hole1.obstacles ?? []).toHaveLength(0);
  });

  it('the holes designed around a bend (Bank Shot, Chicane, Island Green, The Gauntlet, Dogleg, Finale) actually bend', () => {
    // Rolling Hills (4) and Balancing Act (8, formerly "The Beam") are
    // deliberately straight, multi-segment holes -- the extra segments
    // exist for the hilly interior / the narrow-crossing structure, not
    // a turn. Only assert "must bend" for the holes whose whole identity
    // IS the bend (Island Green's real U-shape/hairpin and The
    // Gauntlet's own revamp both added real turns).
    for (const name of ['Bank Shot', 'The Chicane', 'Island Green', 'The Gauntlet', 'The Dogleg', 'The Finale']) {
      const hole = HOLES.find((h) => h.name === name)!;
      const distinctAngles = new Set(hole.segments.map((s) => s.angleDeg));
      expect(distinctAngles.size, `${name} should have more than one heading`).toBeGreaterThan(1);
    }
  });

  it('Rolling Hills and Balancing Act are deliberately straight despite having multiple segments', () => {
    for (const name of ['Rolling Hills', 'Balancing Act']) {
      const hole = HOLES.find((h) => h.name === name)!;
      const distinctAngles = new Set(hole.segments.map((s) => s.angleDeg));
      expect(distinctAngles.size).toBe(1);
    }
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
          case 'windmill': {
            const requested = laneHalfWidth * (ob.gapFraction ?? 0.55);
            expect(safeWindmillBladeHalfLength(requested, laneHalfWidth), `${hole.name} windmill blade`).toBeCloseTo(requested, 9);
            break;
          }
          case 'ramp':
            break; // spawnRamp uses laneHalfWidth directly, no clamp involved
          case 'gate': {
            // Matches spawnGate's own real call exactly -- ownSideGap=0,
            // NOT the default (see safeObstacleLength's own comment on
            // why): a gate is designed to reach the real wall on its own
            // side (sealing that half of the lane shut), only its open
            // side needs the ordinary MIN_OBSTACLE_GAP. Checking this
            // against the same (shared, non-gate-aware) default branch's
            // margin would report a real, working gate as "shrunk."
            const lateralOffset = ob.lateralOffset ?? 0.15;
            const requested = ob.length ?? 0.15;
            expect(safeObstacleLength(lateralOffset, requested, laneHalfWidth, MIN_OBSTACLE_GAP, 0), `${hole.name} gate length`).toBeCloseTo(requested, 9);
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
    const hole = HOLES[6]; // The Dogleg, 2 segments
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
    const hole = HOLES[6]; // The Dogleg
    const atStart = resolvePathFraction(hole.segments, STAGE_TEE_XY, 0);
    const atEnd = resolvePathFraction(hole.segments, STAGE_TEE_XY, 1);
    expect(atStart.position[0]).toBeCloseTo(STAGE_TEE_XY[0], 6);
    expect(atStart.position[1]).toBeCloseTo(STAGE_TEE_XY[1], 6);
    const holeXY = holeWorldPosition(hole, STAGE_TEE_XY);
    expect(atEnd.position[0]).toBeCloseTo(holeXY[0], 6);
    expect(atEnd.position[1]).toBeCloseTo(holeXY[1], 6);
  });

  it('a mid-fraction on a bent hole lands on one of its actual segments, not the straight-line chord', () => {
    const hole = HOLES[6]; // The Dogleg -- a sharp bend, chord != path
    const { angleRad } = resolvePathFraction(hole.segments, STAGE_TEE_XY, 0.25);
    // 0.25 of the total path (5.4m) is 1.35m in -- still within segment 0
    // (2.7m long), so the resolved angle must match segment 0's own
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

// A generic, permanent audit against the exact class of bug found via
// direct coordinate math on holes 5 and 8: water positioned/sized such
// that its XY footprint overlaps a fairway's XY footprint, relying on a
// too-thin (~3mm) vertical gap for the depth buffer to sort correctly --
// which it can't, reliably, at real camera distances, producing a
// visible blotchy "water on top of grass" artifact. This test rebuilds
// each relevant footprint using the SAME formulas the real spawn
// functions use (course.ts, hazards.ts) and checks every hole in the
// roster, not just the ones a screenshot happened to catch.
import { describe, it, expect } from 'vitest';
import { HOLES, STAGE_TEE_XY, walkSegments, type HoleSegment } from '../../src/coursePath';

interface AABB {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function overlaps(a: AABB, b: AABB): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ;
}

function contains(outer: AABB, inner: AABB): boolean {
  return outer.minX <= inner.minX && outer.maxX >= inner.maxX && outer.minZ <= inner.minZ && outer.maxZ >= inner.maxZ;
}

/** The exact rotated-rectangle-to-AABB reconstruction course.ts's
 * buildHole uses for a segment's own fairway box (same padding rule:
 * +0.15 only at the hole's true open ends). */
function segmentFairwayAABB(
  segments: HoleSegment[],
  waypoints: [number, number][],
  i: number,
): AABB {
  const seg = segments[i];
  const a = waypoints[i];
  const b = waypoints[i + 1];
  const rad = (seg.angleDeg * Math.PI) / 180;
  const segMid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const padStart = i === 0 ? 0.15 : 0;
  const padEnd = i === segments.length - 1 ? 0.15 : 0;
  const segHalfLength = seg.length / 2 + (padStart + padEnd) / 2;
  const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
  const centerAdjust = (padEnd - padStart) / 2;
  const center: [number, number] = [segMid[0] + forward[0] * centerAdjust, segMid[1] + forward[1] * centerAdjust];
  const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];

  const corners: [number, number][] = [
    [center[0] + forward[0] * segHalfLength + perp[0] * seg.laneHalfWidth, center[1] + forward[1] * segHalfLength + perp[1] * seg.laneHalfWidth],
    [center[0] + forward[0] * segHalfLength - perp[0] * seg.laneHalfWidth, center[1] + forward[1] * segHalfLength - perp[1] * seg.laneHalfWidth],
    [center[0] - forward[0] * segHalfLength + perp[0] * seg.laneHalfWidth, center[1] - forward[1] * segHalfLength + perp[1] * seg.laneHalfWidth],
    [center[0] - forward[0] * segHalfLength - perp[0] * seg.laneHalfWidth, center[1] - forward[1] * segHalfLength - perp[1] * seg.laneHalfWidth],
  ];
  const xs = corners.map((c) => c[0]);
  const zs = corners.map((c) => c[1]);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

/** Mirrors spawnBeamWater's + course.ts's clearanceHalfWidth math exactly. */
// Returns ONE AABB per side (+1, -1) -- these are two disjoint
// rectangles in the real geometry (separate meshes flanking the beam on
// each side), so they must be checked independently. Merging them into a
// single bounding box would span the entire beam's width -- including
// the beam and its pads themselves -- producing a false-positive
// "overlap" that has nothing to do with the real geometry (caught this
// exact mistake via a failing test before trusting the result).
function beamWaterAABBs(
  segments: HoleSegment[],
  waypoints: [number, number][],
  i: number,
): AABB[] {
  const seg = segments[i];
  const a = waypoints[i];
  const b = waypoints[i + 1];
  const rad = (seg.angleDeg * Math.PI) / 180;
  const segLength = seg.length;
  const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
  const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];

  const clearanceHalfWidth = Math.max(
    seg.laneHalfWidth,
    segments[i - 1]?.laneHalfWidth ?? 0,
    segments[i + 1]?.laneHalfWidth ?? 0,
  );
  const WATER_HALF_SPAN = 1.1;
  const size = segLength + 0.6;
  const centerOffset = clearanceHalfWidth + 0.03 + WATER_HALF_SPAN;

  const result: AABB[] = [];
  for (const side of [1, -1]) {
    const center: [number, number] = [mid[0] + perp[0] * centerOffset * side, mid[1] + perp[1] * centerOffset * side];
    const halfLen = size / 2;
    const halfSpan = WATER_HALF_SPAN;
    const corners: [number, number][] = [
      [center[0] + forward[0] * halfLen + perp[0] * halfSpan, center[1] + forward[1] * halfLen + perp[1] * halfSpan],
      [center[0] + forward[0] * halfLen - perp[0] * halfSpan, center[1] + forward[1] * halfLen - perp[1] * halfSpan],
      [center[0] - forward[0] * halfLen + perp[0] * halfSpan, center[1] - forward[1] * halfLen + perp[1] * halfSpan],
      [center[0] - forward[0] * halfLen - perp[0] * halfSpan, center[1] - forward[1] * halfLen - perp[1] * halfSpan],
    ];
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const c of corners) {
      minX = Math.min(minX, c[0]); maxX = Math.max(maxX, c[0]);
      minZ = Math.min(minZ, c[1]); maxZ = Math.max(maxZ, c[1]);
    }
    result.push({ minX, maxX, minZ, maxZ });
  }
  return result;
}

/** Mirrors spawnIslandMound's withSurroundingWater exclusion-rectangle
 * math exactly (the region the water frame leaves empty). */
function elevatedExclusionAABB(segments: HoleSegment[], waypoints: [number, number][]): AABB {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const wp of waypoints) {
    minX = Math.min(minX, wp[0]); maxX = Math.max(maxX, wp[0]);
    minZ = Math.min(minZ, wp[1]); maxZ = Math.max(maxZ, wp[1]);
  }
  const MOUND_INNER_MARGIN = 0.03;
  const MOUND_WIDTH = 0.22;
  const maxLaneHalfWidth = segments.reduce((m, s) => Math.max(m, s.laneHalfWidth), 0);
  const reach = maxLaneHalfWidth + MOUND_INNER_MARGIN + MOUND_WIDTH + 0.05;
  return { minX: minX - reach, maxX: maxX + reach, minZ: minZ - reach, maxZ: maxZ + reach };
}

describe('water never overlaps a fairway footprint, for every hole in the roster', () => {
  for (const hole of HOLES) {
    const hasBeam = hole.segments.some((s) => s.walls === false);
    if (!hasBeam && !hole.elevated) continue;

    it(`${hole.name}`, () => {
      const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
      const fairwayAABBs = hole.segments.map((_, i) => segmentFairwayAABB(hole.segments, waypoints, i));

      if (hasBeam) {
        for (let i = 0; i < hole.segments.length; i++) {
          if (hole.segments[i].walls !== false) continue;
          const waterSides = beamWaterAABBs(hole.segments, waypoints, i);
          for (let s = 0; s < waterSides.length; s++) {
            for (let j = 0; j < fairwayAABBs.length; j++) {
              expect(
                overlaps(waterSides[s], fairwayAABBs[j]),
                `beam water (segment ${i}, side ${s}) overlaps fairway of segment ${j}`,
              ).toBe(false);
            }
          }
        }
      }

      if (hole.elevated) {
        const exclusion = elevatedExclusionAABB(hole.segments, waypoints);
        for (let j = 0; j < fairwayAABBs.length; j++) {
          expect(
            contains(exclusion, fairwayAABBs[j]),
            `elevated water's exclusion rectangle does not fully contain fairway of segment ${j}`,
          ).toBe(true);
        }
      }
    });
  }
});

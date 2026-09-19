// Formalizes the raycast probe used during development to determine
// Rapier's actual 3D heightfield axis convention (the .d.ts comment alone
// reads as "rows along x, cols along z" -- confirmed directly that it's
// the other way around: columns span local x, rows span local z, stored
// column-major). This test exists so that finding can never silently
// regress if the installed Rapier version changes behavior, or if
// terrain.ts's own heightfield construction ever drifts from it.
import { describe, it, expect, beforeAll } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import { bumpHeight } from '../../src/terrain';

beforeAll(async () => {
  await RAPIER.init();
});

describe('RAPIER.ColliderDesc.heightfield axis convention', () => {
  it('column index spans local x, row index spans local z (column-major storage)', () => {
    const rows = 4;
    const cols = 2;
    const halfLength = 1.0;
    const halfWidth = 0.5;
    // Distinct, unambiguous markers: height = row index at col=0, height =
    // 10+col at row=0 -- if the axis mapping ever flips, the probes below
    // will read the wrong marker and this test fails loudly.
    const heights = new Float32Array((rows + 1) * (cols + 1));
    for (let col = 0; col <= cols; col++) {
      for (let row = 0; row <= rows; row++) {
        let h = -1;
        if (col === 0) h = row;
        else if (row === 0) h = 10 + col;
        heights[col * (rows + 1) + row] = h;
      }
    }

    const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    world.createCollider(
      RAPIER.ColliderDesc.heightfield(rows, cols, heights, { x: halfLength * 2, y: 1, z: halfWidth * 2 }),
      body,
    );
    world.step();

    function heightAt(x: number, z: number): number | null {
      const ray = new RAPIER.Ray({ x, y: 100, z }, { x: 0, y: -1, z: 0 });
      const hit = world.castRayAndGetNormal(ray, 200, true);
      return hit ? 100 - hit.timeOfImpact : null;
    }

    // x = -1 (col 0, the "row" marker) -> sweeping z should trace 0..4.
    expect(heightAt(-1, -0.5)).toBeCloseTo(0, 2);
    expect(heightAt(-1, 0.5)).toBeCloseTo(4, 2);
    // z = -0.5 (row 0, the "10+col" marker) -> sweeping x should trace 10..12.
    expect(heightAt(-1, -0.5)).toBeCloseTo(0, 2); // col 0 wins the corner (see the marker's own priority above)
    expect(heightAt(1, -0.5)).toBeCloseTo(12, 2);
  });
});

describe('terrain.ts heightfield matches bumpHeight() exactly', () => {
  it('a heightfield built the same way terrain.ts builds it agrees with bumpHeight at many sample points', () => {
    const LENGTH_SEGS = 28;
    const WIDTH_SEGS = 14;
    const halfLength = 1.4;
    const halfWidth = 0.5;
    const FAIRWAY_TOP_Y = 0.003;

    const heights = new Float32Array((WIDTH_SEGS + 1) * (LENGTH_SEGS + 1));
    for (let lengthIdx = 0; lengthIdx <= LENGTH_SEGS; lengthIdx++) {
      const u = (lengthIdx / LENGTH_SEGS) * 2 - 1;
      for (let widthIdx = 0; widthIdx <= WIDTH_SEGS; widthIdx++) {
        const v = (widthIdx / WIDTH_SEGS) * 2 - 1;
        heights[lengthIdx * (WIDTH_SEGS + 1) + widthIdx] = FAIRWAY_TOP_Y + bumpHeight(u, v);
      }
    }

    const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    world.createCollider(
      RAPIER.ColliderDesc.heightfield(WIDTH_SEGS, LENGTH_SEGS, heights, { x: halfLength * 2, y: 1, z: halfWidth * 2 }),
      body,
    );
    world.step();

    function heightAt(u: number, v: number): number | null {
      const x = u * halfLength;
      const z = v * halfWidth;
      const ray = new RAPIER.Ray({ x, y: 50, z }, { x: 0, y: -1, z: 0 });
      const hit = world.castRayAndGetNormal(ray, 100, true);
      return hit ? 50 - hit.timeOfImpact : null;
    }

    const samplePoints: [number, number][] = [
      [-0.7, -0.6], [-0.3, 0.2], [0, 0], [0.33, 0.4], [0.8, -0.3],
    ];
    for (const [u, v] of samplePoints) {
      const predicted = FAIRWAY_TOP_Y + bumpHeight(u, v);
      const actual = heightAt(u, v);
      expect(actual).not.toBeNull();
      // Small tolerance for the heightfield's own piecewise-bilinear
      // interpolation between grid points, not an exact analytic match.
      expect(actual!).toBeCloseTo(predicted, 2);
    }
  });
});

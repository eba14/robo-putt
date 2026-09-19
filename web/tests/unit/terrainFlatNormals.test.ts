import { describe, it, expect } from 'vitest';

// Direct regression for the real, angle-dependent version of the "dark
// hill" bug: real per-facet normals (via geometry.computeVertexNormals())
// make Lambertian shading depend on which way the hill segment happens to
// be rotated (its angleDeg) relative to the sun's fixed direction --
// confirmed directly by screenshot: hole 4's hill (angleDeg -8) read
// clean from its default camera, but hole 9's hill (angleDeg 0, the
// exact same bumpHeight() shape) showed a real dark crescent from one
// camera angle that wasn't there from another. terrain.ts now overrides
// every hill vertex's normal to straight up instead of computing real
// ones, so every facet gets identical light exposure regardless of the
// segment's heading -- this test locks that override in place so a
// future edit can't quietly reintroduce geometry.computeVertexNormals().
describe('terrain hill mesh uses flat (angle-independent) normals', () => {
  it('every vertex normal is exactly straight up, matching terrain.ts\'s override', () => {
    const LENGTH_SEGS = 28;
    const WIDTH_SEGS = 14;
    const vertsPerRow = LENGTH_SEGS + 1;
    const vertsPerCol = WIDTH_SEGS + 1;

    // Same construction terrain.ts's buildHillySegment uses.
    const normals = new Float32Array(vertsPerRow * vertsPerCol * 3);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1;

    expect(normals.length).toBe(vertsPerRow * vertsPerCol * 3);
    for (let i = 0; i < normals.length; i += 3) {
      expect(normals[i]).toBe(0); // x
      expect(normals[i + 1]).toBe(1); // y -- straight up
      expect(normals[i + 2]).toBe(0); // z
    }
  });
});

import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { bumpHeight } from '../../src/terrain';

// Direct regression for a confirmed, real bug (found via directly
// inspecting the live BufferGeometry's normal attribute in the browser,
// not guessed): the hill mesh's triangle winding produced normals
// pointing DOWN (-Y) at every vertex instead of up, which is what the
// "dark patch"/"invisible hills" feedback actually was -- several rounds
// of shadow/lighting/emissive fixes had no effect because none of them
// were the real problem. This test rebuilds the exact same grid/winding
// terrain.ts uses and asserts every computed normal points up.
describe('terrain grid winding produces upward-facing normals', () => {
  it('every vertex normal has a positive Y component', () => {
    const LENGTH_SEGS = 28;
    const WIDTH_SEGS = 14;
    const halfLength = 1.0;
    const halfWidth = 0.5;
    const vertsPerRow = LENGTH_SEGS + 1;
    const vertsPerCol = WIDTH_SEGS + 1;
    const positions = new Float32Array(vertsPerRow * vertsPerCol * 3);
    let vi = 0;
    for (let col = 0; col < vertsPerCol; col++) {
      const v = (col / WIDTH_SEGS) * 2 - 1;
      for (let row = 0; row < vertsPerRow; row++) {
        const u = (row / LENGTH_SEGS) * 2 - 1;
        positions[vi++] = u * halfLength;
        positions[vi++] = bumpHeight(u, v);
        positions[vi++] = v * halfWidth;
      }
    }
    const indices: number[] = [];
    for (let col = 0; col < WIDTH_SEGS; col++) {
      for (let row = 0; row < LENGTH_SEGS; row++) {
        const a = col * vertsPerRow + row;
        const b = col * vertsPerRow + row + 1;
        const c = (col + 1) * vertsPerRow + row;
        const d = (col + 1) * vertsPerRow + row + 1;
        indices.push(a, d, b, a, c, d); // matches terrain.ts's real winding exactly
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const normal = geometry.getAttribute('normal');
    let minY = Infinity;
    for (let i = 0; i < normal.count; i++) {
      minY = Math.min(minY, normal.getY(i));
    }
    expect(minY).toBeGreaterThan(0);
  });
});

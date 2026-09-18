/**
 * Purely decorative course scenery -- trees and bushes scattered in the
 * rough around each hole's lane. Direct response to the user's ask for
 * "more of a golf course game field" (a Roblox Super Golf comparison, not
 * a photorealistic one): a bare, empty rough plane with a floating lane
 * on it reads as a rendering demo, not a course, no matter how good the
 * lane's own materials/lighting are. Every mesh here is mesh-only (no
 * Rapier body) -- purely visual, added to buildHole's own `handles` list
 * so teardownHole cleans it up the same way as everything else.
 *
 * Deterministic per hole (seeded by a running counter, not Math.random())
 * so a rebuild of the same hole looks the same -- not load-bearing for
 * correctness the way the hole layout itself is, just avoids the mild
 * jank of scenery re-shuffling every time a hole is revisited.
 */
import * as THREE from 'three';
import type { CleanupHandle } from './geometry';

function mulberry32(seed: number) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRUNK_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.9 });
// A few distinct foliage shades so a cluster of trees doesn't read as
// stamped copies of the same one -- picked once per tree below.
const FOLIAGE_MATERIALS = [0x2f7a34, 0x379142, 0x266b2e, 0x3f8a3a].map(
  (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.85 }),
);
const BUSH_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x357a3a, roughness: 0.9 });
const ROCK_MATERIAL = new THREE.MeshStandardMaterial({ color: 0x8a8478, roughness: 0.95 });

function pick<T>(rand: () => number, items: T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function spawnTree(scene: THREE.Scene, x: number, z: number, rand: () => number, handles: CleanupHandle[]) {
  const scale = 0.8 + rand() * 0.5;
  const trunkHeight = 0.16 * scale;
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.014 * scale, 0.02 * scale, trunkHeight, 7), TRUNK_MATERIAL);
  trunk.position.set(x, trunkHeight / 2, z);
  trunk.castShadow = true;
  scene.add(trunk);
  handles.push({ mesh: trunk });

  const foliageMaterial = pick(rand, FOLIAGE_MATERIALS);
  const clusters = 2 + Math.floor(rand() * 2);
  for (let i = 0; i < clusters; i++) {
    const r = (0.075 + rand() * 0.035) * scale;
    const foliage = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), foliageMaterial);
    const angle = rand() * Math.PI * 2;
    const spread = i === 0 ? 0 : r * 0.6;
    foliage.position.set(
      x + Math.cos(angle) * spread,
      trunkHeight + r * 0.7 + i * r * 0.5,
      z + Math.sin(angle) * spread,
    );
    foliage.rotation.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI);
    foliage.castShadow = true;
    scene.add(foliage);
    handles.push({ mesh: foliage });
  }
}

function spawnBush(scene: THREE.Scene, x: number, z: number, rand: () => number, handles: CleanupHandle[]) {
  const r = 0.05 + rand() * 0.035;
  const bush = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), BUSH_MATERIAL);
  bush.position.set(x, r * 0.75, z);
  bush.rotation.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI);
  bush.castShadow = true;
  bush.receiveShadow = true;
  scene.add(bush);
  handles.push({ mesh: bush });
}

function spawnRock(scene: THREE.Scene, x: number, z: number, rand: () => number, handles: CleanupHandle[]) {
  const r = 0.03 + rand() * 0.025;
  const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), ROCK_MATERIAL);
  rock.position.set(x, r * 0.5, z);
  rock.rotation.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI);
  rock.scale.set(1, 0.7 + rand() * 0.3, 1);
  rock.castShadow = true;
  scene.add(rock);
  handles.push({ mesh: rock });
}

let seedCounter = 1;

/**
 * Scatters trees/bushes/rocks in the rough around a hole's lane, clear of
 * the lane itself (laneHalfWidth + a real margin) so nothing ever
 * encroaches on play -- purely decorative and, being mesh-only, could
 * never block a shot physically even if it did overlap.
 */
export function spawnScenery(
  scene: THREE.Scene,
  teeXY: [number, number],
  holeXY: [number, number],
  laneHalfWidth: number,
  elevated: boolean,
): CleanupHandle[] {
  // Water holes already read as "not empty rough" from the water/shore
  // rocks alone -- trees standing in open water would look wrong, so
  // skip scenery there entirely rather than trying to keep it on a
  // shrinking sliver of dry land.
  if (elevated) return [];

  const handles: CleanupHandle[] = [];
  const rand = mulberry32(seedCounter++);

  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const laneLength = Math.hypot(dx, dy);
  const laneAngle = Math.atan2(dy, dx);
  const forward: [number, number] = [Math.cos(laneAngle), Math.sin(laneAngle)];
  const perp: [number, number] = [-forward[1], forward[0]];
  const midX = (teeXY[0] + holeXY[0]) / 2;
  const midY = (teeXY[1] + holeXY[1]) / 2;

  const clearMargin = laneHalfWidth + 0.18;
  const spread = laneLength / 2 + 0.6;

  // Trees get their own, larger margin -- clearMargin alone only keeps
  // the *trunk* off the lane, but a tree's canopy (foliage radius up to
  // ~0.14, plus up to ~0.08 of cluster offset) extends well past that;
  // confirmed directly that clearMargin alone let a canopy visibly hang
  // over the wall into the lane.
  const treeMargin = clearMargin + 0.22;
  const treeCount = 10 + Math.floor(rand() * 6);
  for (let i = 0; i < treeCount; i++) {
    const along = (rand() * 2 - 1) * spread;
    const side = (rand() < 0.5 ? -1 : 1) * (treeMargin + rand() * 0.7);
    const x = midX + forward[0] * along + perp[0] * side;
    const z = midY + forward[1] * along + perp[1] * side;
    spawnTree(scene, x, z, rand, handles);
  }

  const bushCount = 6 + Math.floor(rand() * 5);
  for (let i = 0; i < bushCount; i++) {
    const along = (rand() * 2 - 1) * spread;
    const side = (rand() < 0.5 ? -1 : 1) * (clearMargin + rand() * 0.4);
    const x = midX + forward[0] * along + perp[0] * side;
    const z = midY + forward[1] * along + perp[1] * side;
    spawnBush(scene, x, z, rand, handles);
  }

  const rockCount = 3 + Math.floor(rand() * 4);
  for (let i = 0; i < rockCount; i++) {
    const along = (rand() * 2 - 1) * spread;
    const side = (rand() < 0.5 ? -1 : 1) * (clearMargin + rand() * 0.3);
    const x = midX + forward[0] * along + perp[0] * side;
    const z = midY + forward[1] * along + perp[1] * side;
    spawnRock(scene, x, z, rand, handles);
  }

  return handles;
}

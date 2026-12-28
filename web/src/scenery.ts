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
import RAPIER from '@dimforge/rapier3d-compat';
import type { CleanupHandle } from './geometry';
import type { HoleSegment } from './coursePath';
import { walkSegments } from './coursePath';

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
// A few distinct shades each, same "don't read as stamped copies" reason
// FOLIAGE_MATERIALS already exists for trees -- bushes/rocks previously
// had just one fixed color apiece.
const BUSH_MATERIALS = [0x357a3a, 0x2d6b32, 0x3f8a42].map(
  (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.9 }),
);
const ROCK_MATERIALS = [0x8a8478, 0x7d796e, 0x968f80].map(
  (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.95 }),
);

function pick<T>(rand: () => number, items: T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function spawnTree(world: RAPIER.World, scene: THREE.Scene, x: number, z: number, rand: () => number, handles: CleanupHandle[]) {
  const scale = 0.8 + rand() * 0.5;
  const trunkHeight = 0.16 * scale;
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.014 * scale, 0.02 * scale, trunkHeight, 7), TRUNK_MATERIAL);
  trunk.position.set(x, trunkHeight / 2, z);
  trunk.castShadow = true;
  scene.add(trunk);
  handles.push({ mesh: trunk });

  // A real, confirmed bug fixed here (direct user report + screenshot):
  // every tree used to be mesh-only, no Rapier body at all -- a ball that
  // left the fairway (over a wall, off a bad ramp shot) could sail
  // straight through a tree's canopy and settle resting INSIDE it,
  // visually "stuck," since nothing ever stopped it there. Trees sit
  // fully outside the playable lane (see spawnScenery's own treeMargin),
  // so this collider only ever matters for a ball that's already left
  // the hole's own hazard footprint -- a real, solid obstacle in the
  // rough instead of a decorative object the ball could phase through.
  // A single vertical cylinder approximating the combined trunk+canopy
  // silhouette (a fixed body, not attached to the trunk mesh -- same
  // "collider doesn't need to hug the mesh exactly" pragmatism this
  // codebase's other decorative-but-now-solid props use), radius roughly
  // half the canopy's own spread (solid enough to feel like hitting a
  // real tree, not so wide it reads as an invisible force field around
  // bare ground past the visible foliage).
  const treeRadius = 0.09 * scale;
  const treeColliderHeight = trunkHeight + 0.22 * scale;
  const treeBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(x, treeColliderHeight / 2, z));
  const treeCollider = RAPIER.ColliderDesc.cylinder(treeColliderHeight / 2, treeRadius)
    .setFriction(0.4)
    .setRestitution(0.4);
  world.createCollider(treeCollider, treeBody);
  handles.push({ body: treeBody, mesh: new THREE.Object3D() }); // no visual mesh -- the trunk/foliage meshes above already show it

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
  const bush = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), pick(rand, BUSH_MATERIALS));
  bush.position.set(x, r * 0.75, z);
  bush.rotation.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI);
  bush.castShadow = true;
  bush.receiveShadow = true;
  scene.add(bush);
  handles.push({ mesh: bush });
}

function spawnRock(scene: THREE.Scene, x: number, z: number, rand: () => number, handles: CleanupHandle[]) {
  const r = 0.03 + rand() * 0.025;
  const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 0), pick(rand, ROCK_MATERIALS));
  rock.position.set(x, r * 0.5, z);
  rock.rotation.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI);
  rock.scale.set(1, 0.7 + rand() * 0.3, 1);
  rock.castShadow = true;
  scene.add(rock);
  handles.push({ mesh: rock });
}

let seedCounter = 1;

/** A segment's own rotated-rectangle lane footprint, real margin included
 * -- see spawnScenery's own comment on why every OTHER segment's rect
 * (not just the one currently being scattered around) needs checking. */
export interface LaneRect {
  center: [number, number];
  dir: [number, number];
  halfLen: number;
  halfWidth: number;
}

function isInsideAnyLane(x: number, z: number, rects: LaneRect[]): boolean {
  for (const r of rects) {
    const dx = x - r.center[0], dz = z - r.center[1];
    const along = dx * r.dir[0] + dz * r.dir[1];
    const across = -dx * r.dir[1] + dz * r.dir[0];
    if (Math.abs(along) <= r.halfLen && Math.abs(across) <= r.halfWidth) return true;
  }
  return false;
}

/**
 * Scatters trees/bushes/rocks in the rough around the hole's actual path.
 *
 * Previously this computed a single straight-line vector from teeXY to
 * holeXY and scattered candidates around that midpoint along that axis.
 * For any bent hole that diagonal axis doesn't align with any real segment
 * -- on a sharp dogleg (90°) the scatter axis is at ~45° to both arms, so
 * trees end up along a direction that cuts diagonally across the whole
 * course rather than flanking the actual fairway. Fixed by walking the
 * real segment chain (walkSegments) and scattering from each segment's
 * own midpoint along its own forward/perp axes, so scenery always hugs
 * the shape of the hole rather than its straight-line chord.
 *
 * The allLaneRects rejection check (every segment's real footprint for the
 * whole hole) is kept -- a spot placed "safely outside" segment 1's own
 * lane can still land inside segment 0's fairway at a sharp enough bend.
 */
export function spawnScenery(
  world: RAPIER.World,
  scene: THREE.Scene,
  teeXY: [number, number],
  holeXY: [number, number],
  laneHalfWidth: number,
  elevated: boolean,
  allLaneRects: LaneRect[] = [],
  segments?: HoleSegment[],
): CleanupHandle[] {
  // Water holes already read as "not empty rough" from the water/shore
  // rocks alone -- trees standing in open water would look wrong, so
  // skip scenery there entirely rather than trying to keep it on a
  // shrinking sliver of dry land.
  if (elevated) return [];

  const handles: CleanupHandle[] = [];
  const rand = mulberry32(seedCounter++);

  // Build a list of per-segment scatter zones from the real walked path.
  // Each zone has: its own midpoint, its own forward and perp axes (from
  // the segment's angleDeg), its own half-length, and its own clearance
  // margin. This replaces the single straight tee-to-cup midpoint/axis.
  interface ScatterZone {
    midX: number;
    midY: number;
    forward: [number, number];
    perp: [number, number];
    halfLen: number;
    clearMargin: number;
  }

  const zones: ScatterZone[] = [];

  if (segments && segments.length > 0) {
    const { waypoints } = walkSegments(segments, teeXY);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const rad = THREE.MathUtils.degToRad(seg.angleDeg);
      const fwd: [number, number] = [Math.cos(rad), Math.sin(rad)];
      const perp: [number, number] = [-fwd[1], fwd[0]];
      zones.push({
        midX: (a[0] + b[0]) / 2,
        midY: (a[1] + b[1]) / 2,
        forward: fwd,
        perp,
        halfLen: seg.length / 2 + 0.4,
        clearMargin: seg.laneHalfWidth + 0.18,
      });
    }
  } else {
    // Fallback: single zone from tee to hole (straight-line, old behavior).
    // Used when segments aren't passed -- keeps the signature backward-
    // compatible for any caller that doesn't have segments handy.
    const dx = holeXY[0] - teeXY[0];
    const dy = holeXY[1] - teeXY[1];
    const laneLength = Math.hypot(dx, dy);
    const laneAngle = Math.atan2(dy, dx);
    const fwd: [number, number] = [Math.cos(laneAngle), Math.sin(laneAngle)];
    const perp: [number, number] = [-fwd[1], fwd[0]];
    zones.push({
      midX: (teeXY[0] + holeXY[0]) / 2,
      midY: (teeXY[1] + holeXY[1]) / 2,
      forward: fwd,
      perp,
      halfLen: laneLength / 2 + 0.6,
      clearMargin: laneHalfWidth + 0.18,
    });
  }

  // Retries a candidate pick up to MAX_PLACEMENT_ATTEMPTS times across
  // any randomly-chosen zone, rejecting any that land inside ANY segment's
  // real lane. Returns null if every attempt fails (only near a sharp bend).
  const MAX_PLACEMENT_ATTEMPTS = 8;
  function pickClearSpot(marginFn: (clearMargin: number) => number): [number, number] | null {
    for (let attempt = 0; attempt < MAX_PLACEMENT_ATTEMPTS; attempt++) {
      // Pick a random zone weighted by half-length (longer segments get
      // proportionally more scenery).
      const totalLen = zones.reduce((s, z) => s + z.halfLen, 0);
      let r = rand() * totalLen;
      let zone = zones[zones.length - 1];
      for (const z of zones) {
        r -= z.halfLen;
        if (r <= 0) { zone = z; break; }
      }
      const along = (rand() * 2 - 1) * zone.halfLen;
      const side = (rand() < 0.5 ? -1 : 1) * marginFn(zone.clearMargin);
      const x = zone.midX + zone.forward[0] * along + zone.perp[0] * side;
      const z = zone.midY + zone.forward[1] * along + zone.perp[1] * side;
      if (!isInsideAnyLane(x, z, allLaneRects)) return [x, z];
    }
    return null;
  }

  // Trees get their own, larger margin -- clearMargin alone only keeps
  // the *trunk* off the lane, but a tree's canopy (foliage radius up to
  // ~0.14, plus up to ~0.08 of cluster offset) extends well past that;
  // confirmed directly that clearMargin alone let a canopy visibly hang
  // over the wall into the lane.
  const treeCount = 10 + Math.floor(rand() * 6);
  for (let i = 0; i < treeCount; i++) {
    const spot = pickClearSpot((cm) => cm + 0.22 + rand() * 0.7);
    if (spot) spawnTree(world, scene, spot[0], spot[1], rand, handles);
  }

  const bushCount = 6 + Math.floor(rand() * 5);
  for (let i = 0; i < bushCount; i++) {
    const spot = pickClearSpot((cm) => cm + rand() * 0.4);
    if (spot) spawnBush(scene, spot[0], spot[1], rand, handles);
  }

  const rockCount = 3 + Math.floor(rand() * 4);
  for (let i = 0; i < rockCount; i++) {
    const spot = pickClearSpot((cm) => cm + rand() * 0.3);
    if (spot) spawnRock(scene, spot[0], spot[1], rand, handles);
  }

  return handles;
}

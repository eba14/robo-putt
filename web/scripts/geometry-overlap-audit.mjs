// A NEW verification tool, distinct from everything used so far this
// session (Playwright screenshots + manual eyeballing, live raycasting at
// guessed pixels, the dynamic ball-physics trajectory audit): a STATIC
// geometry overlap auditor. It builds every real hole headlessly (same
// fake-canvas/document trick as tests/physics/trajectoryAudit.test.ts --
// no browser needed), walks the actual THREE.Scene course.ts produces,
// and computationally checks every pair of wall-colored meshes for a
// REAL overlap (oriented-rectangle SAT in the XZ plane, not a screenshot
// a human has to squint at) -- catching the exact bug class ("overlapping
// brown segments", "a wall sitting on top of the green") across all 9
// holes in one pass, in milliseconds, instead of one manually-zoomed
// corner at a time.
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';

const fakeCtx = { fillStyle: '', filter: '', fillRect(){}, beginPath(){}, arc(){}, fill(){}, drawImage(){} };
const fakeCanvas = { width: 0, height: 0, getContext: () => fakeCtx };
globalThis.document = { createElement: (tag) => { if (tag === 'canvas') return fakeCanvas; throw new Error('no'); } };

await RAPIER.init();
const course = await import('../src/course.ts');
const { HOLES, STAGE_TEE_XY, buildHole, teardownHole } = course;

const WALL_BROWN = 0x806645; // palette.WOOD_RAIL -- perimeter/obstacle/bridge/gate walls
const BARRIER_BROWN = 0x3d2817; // palette.WATER_BARRIER_BROWN -- water curbs

// Any two DISTINCT wall pieces are expected to touch/weld by a small,
// known amount (course.ts's bridgeSegment pads each end by WALL_THICKNESS
// = 0.025; terrain.ts's per-sample wall pieces intentionally overlap
// their immediate neighbor by a similar fraction of a sample's own
// half-length). A real bug (two walls genuinely crossing, or a stray
// duplicate) overlaps by much more than that -- this threshold is set
// comfortably above the biggest known-intentional weld (0.025) with
// real margin, so only a genuine, visually-significant overlap trips it.
const REAL_OVERLAP_THRESHOLD = 0.06; // meters -- past 2x WALL_THICKNESS (0.05), the known intentional weld padding

/** Extracts every wall-colored mesh's oriented 2D footprint (center,
 * half-extents along its own local X/Z, yaw) plus its real Y range, by
 * reading the mesh's own BoxGeometry parameters and world transform
 * directly -- not a generic Box3 (which would report an AXIS-ALIGNED
 * box, throwing away the real orientation every rotated wall piece has,
 * exactly the information this check needs). */
function extractWallFootprints(scene, colorHex) {
  const out = [];
  scene.traverse((obj) => {
    if (obj.type !== 'Mesh') return;
    const mat = obj.material;
    const hex = mat?.color?.getHex?.();
    if (hex !== colorHex) return;
    const geom = obj.geometry;
    if (!geom || geom.type !== 'BoxGeometry') return; // skip the hand-built ribbon/fan BufferGeometry meshes -- no clean OBB params
    const p = geom.parameters;
    const halfX = (p.width ?? 0) / 2;
    const halfZ = (p.depth ?? 0) / 2;
    const halfY = (p.height ?? 0) / 2;
    if (halfX < 1e-6 || halfZ < 1e-6) return;
    const worldPos = new THREE.Vector3();
    obj.getWorldPosition(worldPos);
    const worldQuat = new THREE.Quaternion();
    obj.getWorldQuaternion(worldQuat);
    const euler = new THREE.Euler().setFromQuaternion(worldQuat, 'YXZ');
    out.push({
      cx: worldPos.x, cz: worldPos.z,
      yMin: worldPos.y - halfY, yMax: worldPos.y + halfY,
      halfX, halfZ,
      yaw: euler.y,
      name: obj.name || 'wall',
    });
  });
  return out;
}

/** 2D oriented-rectangle overlap via the Separating Axis Theorem: tests
 * both rectangles' own local axes as candidate separators, and returns
 * the MINIMUM overlap depth across whichever axis is closest to
 * separating them (the standard SAT "minimum translation distance") --
 * 0 or negative means no real overlap (a true gap on at least one axis). */
function obbOverlapDepth(a, b) {
  const axes = [
    [Math.cos(a.yaw), Math.sin(a.yaw)],
    [-Math.sin(a.yaw), Math.cos(a.yaw)],
    [Math.cos(b.yaw), Math.sin(b.yaw)],
    [-Math.sin(b.yaw), Math.cos(b.yaw)],
  ];
  const corners = (r) => {
    const cosY = Math.cos(r.yaw), sinY = Math.sin(r.yaw);
    const pts = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const lx = sx * r.halfX, lz = sz * r.halfZ;
        pts.push([r.cx + lx * cosY - lz * sinY, r.cz + lx * sinY + lz * cosY]);
      }
    }
    return pts;
  };
  const cornersA = corners(a);
  const cornersB = corners(b);
  let minDepth = Infinity;
  for (const [ax, az] of axes) {
    const projA = cornersA.map(([x, z]) => x * ax + z * az);
    const projB = cornersB.map(([x, z]) => x * ax + z * az);
    const aMin = Math.min(...projA), aMax = Math.max(...projA);
    const bMin = Math.min(...projB), bMax = Math.max(...projB);
    const overlap = Math.min(aMax, bMax) - Math.max(aMin, bMin);
    if (overlap <= 0) return overlap; // a true separating axis -- no overlap at all, short-circuit
    minDepth = Math.min(minDepth, overlap);
  }
  return minDepth;
}

function yRangesOverlap(a, b) {
  return Math.min(a.yMax, b.yMax) - Math.max(a.yMin, b.yMin) > 0.005;
}

let totalFindings = 0;
for (const hole of HOLES) {
  const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
  world.timestep = 1 / 240;
  const scene = new THREE.Scene();
  const built = buildHole(world, scene, hole, STAGE_TEE_XY);

  const walls = extractWallFootprints(scene, WALL_BROWN);
  const barriers = extractWallFootprints(scene, BARRIER_BROWN);
  const all = [...walls.map((w) => ({ ...w, group: 'wall' })), ...barriers.map((w) => ({ ...w, group: 'barrier' }))];

  const findings = [];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i], b = all[j];
      // Skip pairs whose centers are implausibly far apart before doing
      // real SAT work -- a cheap broad-phase reject (a wall's own real
      // extent is at most a few meters), not a correctness shortcut.
      if (Math.hypot(a.cx - b.cx, a.cz - b.cz) > (a.halfX + a.halfZ + b.halfX + b.halfZ)) continue;
      if (!yRangesOverlap(a, b)) continue;
      const depth = obbOverlapDepth(a, b);
      if (depth > REAL_OVERLAP_THRESHOLD) {
        findings.push({ a, b, depth });
      }
    }
  }

  teardownHole(world, scene, built);

  if (findings.length > 0) {
    totalFindings += findings.length;
    console.log(`\n${hole.name}: ${findings.length} real overlap(s) found`);
    for (const f of findings.slice(0, 10)) {
      console.log(
        `  [${f.a.group}<->${f.b.group}] depth=${f.depth.toFixed(3)}m  ` +
        `A=(${f.a.cx.toFixed(3)},${f.a.cz.toFixed(3)} yaw=${(f.a.yaw*180/Math.PI).toFixed(1)} half=${f.a.halfX.toFixed(3)}x${f.a.halfZ.toFixed(3)})  ` +
        `B=(${f.b.cx.toFixed(3)},${f.b.cz.toFixed(3)} yaw=${(f.b.yaw*180/Math.PI).toFixed(1)} half=${f.b.halfX.toFixed(3)}x${f.b.halfZ.toFixed(3)})`
      );
    }
  } else {
    console.log(`${hole.name}: clean (${walls.length} wall + ${barriers.length} barrier boxes checked)`);
  }
}

console.log(`\n=== TOTAL: ${totalFindings} real overlaps across the roster ===`);

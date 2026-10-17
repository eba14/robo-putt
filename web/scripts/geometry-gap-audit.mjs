// Checks, for every real hole, whether the fairway floor and the
// perimeter wall actually stay flush with each other everywhere --
// the two specific failure modes the user flagged directly: a visible
// gap of rough ground between green and brown, and green fairway
// poking out past the brown barrier. Uses the REAL buildHole output
// (via course.ts's own opt-in debug export), and Clipper's own
// difference() (reliable -- this is the library course.ts itself now
// uses, not the earlier polygon-clipping library whose difference()
// was found unreliable) to compare the two polygons directly instead
// of eyeballing screenshots hole by hole.
import RAPIER from '@dimforge/rapier3d-compat';
import ClipperLibNS from 'clipper-lib';
const ClipperLib = ClipperLibNS.default ?? ClipperLibNS;

function installFakeCanvas() {
  const fakeCtx = { fillStyle: '', filter: '', fillRect() {}, beginPath() {}, arc() {}, fill() {}, drawImage() {} };
  const fakeCanvas = { width: 0, height: 0, getContext: () => fakeCtx };
  globalThis.document = {
    createElement: (tag) => { if (tag === 'canvas') return fakeCanvas; throw new Error('only canvas stubbed'); },
  };
}

await RAPIER.init();
installFakeCanvas();
globalThis.DEBUG_EXPORT_GEOMETRY = true;
const THREE = await import('three');
const courseModule = await import('../src/course.ts');
const { buildHole, HOLES } = courseModule;
const { walkSegments, STAGE_TEE_XY } = await import('../src/coursePath.ts');

const SCALE = 1e6;
const WALL_THICKNESS = 0.025; // course.ts's own constant
const toClip = (ring) => ring.map(([x, z]) => ({ X: Math.round(x * SCALE), Y: Math.round(z * SCALE) }));

function difference(subjectPaths, clipPaths) {
  const clipper = new ClipperLib.Clipper();
  clipper.AddPaths(subjectPaths, ClipperLib.PolyType.ptSubject, true);
  clipper.AddPaths(clipPaths, ClipperLib.PolyType.ptClip, true);
  const solution = [];
  clipper.Execute(ClipperLib.ClipType.ctDifference, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return solution;
}
function offset(paths, delta) {
  const co = new ClipperLib.ClipperOffset(2, 0.001 * SCALE);
  co.AddPaths(paths, ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon);
  const solution = [];
  co.Execute(solution, delta * SCALE);
  return solution;
}
function areaOf(path) { return Math.abs(ClipperLib.Clipper.Area(path)) / (SCALE * SCALE); }
function perimeterOf(path) {
  let p = 0;
  for (let i = 0; i < path.length; i++) {
    const a = path[i], b = path[(i + 1) % path.length];
    p += Math.hypot(a.X - b.X, a.Y - b.Y) / SCALE;
  }
  return p;
}
function bbox(path) {
  const xs = path.map((p) => p.X / SCALE), ys = path.map((p) => p.Y / SCALE);
  return { x: [Math.min(...xs).toFixed(2), Math.max(...xs).toFixed(2)], z: [Math.min(...ys).toFixed(2), Math.max(...ys).toFixed(2)] };
}

let totalFindings = 0;
for (const hole of HOLES) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const scene = new THREE.Scene();
  buildHole(world, scene, hole);
  const geo = globalThis.__courseDebugGeometry?.[hole.name];
  if (!geo) { console.log(`${hole.name}: no debug geometry (no flat segments?)`); continue; }

  const floorPaths = geo.floor.map(toClip);
  const wallPaths = geo.wall.map(toClip);
  if (floorPaths.length === 0 || wallPaths.length === 0) { console.log(`${hole.name}: skipped (no floor/wall paths -- likely all-hilly or wall-less)`); continue; }

  // The tee's own open start is DELIBERATELY wall-less (see course.ts's
  // own "the tee's open start, the cup's capped end" comment) -- a real
  // open boundary, not a bug, so it must not trip either check. Builds
  // a generous rectangle there (using the hole's own real first segment
  // geometry) and subtracts it from both checks' candidate regions.
  const { waypoints } = walkSegments(hole.segments, STAGE_TEE_XY);
  const seg0 = hole.segments[0];
  const rad0 = THREE.MathUtils.degToRad(seg0.angleDeg);
  const fx = Math.cos(rad0), fz = Math.sin(rad0);
  const px = -fz, pz = fx;
  const teeOpenDepth = 0.3, teeHalfWidth = seg0.laneHalfWidth + 0.05;
  const teeC = waypoints[0];
  const exclusions = [[
    [teeC[0] - fx * teeOpenDepth - px * teeHalfWidth, teeC[1] - fz * teeOpenDepth - pz * teeHalfWidth],
    [teeC[0] + fx * teeOpenDepth - px * teeHalfWidth, teeC[1] + fz * teeOpenDepth - pz * teeHalfWidth],
    [teeC[0] + fx * teeOpenDepth + px * teeHalfWidth, teeC[1] + fz * teeOpenDepth + pz * teeHalfWidth],
    [teeC[0] - fx * teeOpenDepth + px * teeHalfWidth, teeC[1] - fz * teeOpenDepth + pz * teeHalfWidth],
  ]].map(toClip);

  // Any segment with walls:false is DELIBERATELY wall-less along its
  // whole length (Balancing Act's narrow beams -- the ball balances on
  // open-edged plank and falls into the water if it misses, the actual
  // point of the obstacle), so its floor's own edge is an intentional
  // open boundary too, not a defect -- excluded the same way as the tee.
  for (let i = 0; i < hole.segments.length; i++) {
    const seg = hole.segments[i];
    if (seg.walls !== false) continue;
    const rad = THREE.MathUtils.degToRad(seg.angleDeg);
    const sfx = Math.cos(rad), sfz = Math.sin(rad);
    const spx = -sfz, spz = sfx;
    const hw = seg.laneHalfWidth + 0.1;
    const pad = 0.05; // swallow the hairline seam exactly at the walled/walls:false boundary
    const a = [waypoints[i][0] - sfx * pad, waypoints[i][1] - sfz * pad];
    const b = [waypoints[i + 1][0] + sfx * pad, waypoints[i + 1][1] + sfz * pad];
    exclusions.push(toClip([
      [a[0] - spx * hw, a[1] - spz * hw], [b[0] - spx * hw, b[1] - spz * hw],
      [b[0] + spx * hw, b[1] + spz * hw], [a[0] + spx * hw, a[1] + spz * hw],
    ]));
  }

  // Excess green: floor sticking out past the wall's own outer edge,
  // beyond a tiny floating-point allowance. A real, confirmed mistake in
  // a first version of this check: comparing floor's WHOLE area against
  // the wall flagged nearly the entire fairway as "excess" -- the wall
  // is only a thin border, not a filled shape covering the hole, so of
  // course almost all of a hole's own interior floor is far from any
  // wall; that's completely normal, not a defect. The only area that
  // actually matters is floor's own EDGE -- so this isolates just a
  // thin strip along floor's own boundary (floor minus floor shrunk
  // inward by a small margin) and checks THAT against the wall instead
  // of the whole fill.
  // A real, confirmed second mistake fixed here: the edge band must stay
  // THINNER than how far the wall's own inner face actually reaches in
  // from floor's true edge (WALL_THICKNESS, 0.025m) -- an 0.05m band was
  // wider than that reach, so it was still capturing ordinary interior
  // floor a few cm in from the true edge (genuinely far from the wall,
  // and correctly so -- not a defect) as if it were boundary. 0.01m
  // keeps this to floor's own true edge line.
  const floorEdgeBand = difference(floorPaths, offset(floorPaths, -0.01));
  const wallDilated = offset(wallPaths, 0.015);
  const excess = difference(difference(floorEdgeBand, wallDilated), exclusions);
  const excessFindings = excess.filter((p) => areaOf(p) > 0.0008); // ~a 3cm x 3cm patch or bigger

  // Gap: a stretch of wall whose FULL thickness (not just its normal
  // outer half) isn't backed by floor -- distinguished from the
  // expected "outer half of every wall is never under the floor" by
  // estimated strip width (area / (perimeter/2)): a uniform sliver the
  // normal outer-half width is fine; anything much wider indicates a
  // real, un-bridged gap.
  const floorDilated = offset(floorPaths, 0.015);
  const uncovered = difference(difference(wallPaths, floorDilated), exclusions);
  const EXPECTED_OUTER_STRIP = 0.045; // generous allowance around WALL_THICKNESS*1.5-ish
  const gapFindings = uncovered.filter((p) => {
    const area = areaOf(p), perim = perimeterOf(p);
    if (area < 0.0003) return false; // noise floor
    const estWidth = perim > 0 ? (2 * area) / perim : Infinity;
    return estWidth > EXPECTED_OUTER_STRIP;
  });

  const findings = excessFindings.length + gapFindings.length;
  totalFindings += findings;
  if (findings === 0) {
    console.log(`${hole.name}: clean (floor/wall paths: ${floorPaths.length}/${wallPaths.length})`);
  } else {
    console.log(`${hole.name}: ${findings} finding(s)`);
    for (const p of excessFindings) console.log(`  EXCESS GREEN area=${areaOf(p).toFixed(4)}m2 bbox=${JSON.stringify(bbox(p))}`);
    for (const p of gapFindings) {
      const area = areaOf(p), perim = perimeterOf(p);
      console.log(`  GAP area=${area.toFixed(4)}m2 estWidth=${((2 * area) / perim).toFixed(3)}m bbox=${JSON.stringify(bbox(p))}`);
    }
  }
}

console.log(`\n=== TOTAL: ${totalFindings} findings across the roster ===`);

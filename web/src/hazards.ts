/**
 * Obstacle-shape spawning -- ported shape-for-shape from
 * robo_putt/course/hazards.py. Every shape shares course.ts's `Obstacle`
 * dict convention; spawnObstacle returns { handles, hazardZone? } --
 * hazardZone is only set for shapes needing a live per-step position
 * check against the ball (currently just "sand", same as Python -- it has
 * no collider, so nothing else can tell input.ts it's there).
 *
 * Axis-remapping note (matters for every shape below, not just the
 * ramp): Python is Z-up, this project's established convention maps
 * Python (x, y, z-as-height) -> Three (x, height-as-y, z) throughout
 * (see course.ts's module docstring). A halfExtents tuple ported from
 * Python therefore needs its Y and Z *swapped*, not copied verbatim --
 * confirmed necessary by re-deriving hazards.py's own wall/ramp
 * halfExtents against course.ts's already-working wall convention before
 * writing any of this, not assumed.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

import * as palette from './palette';
import { type CleanupHandle, yawQuaternion, addStaticBox, FAIRWAY_TOP_Y } from './geometry';
import { trackBody, registerKinematicUpdater } from './physics';
import type { Obstacle, HoleSegment } from './coursePath';

export const MIN_OBSTACLE_GAP = 0.13; // meters -- guaranteed clear width on the open side of every obstacle

/** Clamps `requested` into [floor, ceiling] -- EXCEPT `ceiling` always
 * wins when the two conflict, instead of the naive
 * `Math.max(floor, Math.min(requested, ceiling))` every caller below used
 * to compute directly. A real, previously undetected bug: on a lane
 * narrow enough that `ceiling < floor` (nothing in the current 9-hole
 * roster, but nothing stopped a future hole from authoring one -- see
 * hazards.test.ts's own regression test), that naive composition lets
 * `floor` silently override a TIGHTER `ceiling`, returning an obstacle
 * bigger than the lane can safely fit -- defeating the entire point of a
 * function whose only job is guaranteeing MIN_OBSTACLE_GAP regardless of
 * input. `ceiling` is floored at a tiny positive value first so the
 * result is never degenerate (zero/negative), then `floor` itself is
 * capped to never exceed it -- the gap guarantee always wins over the
 * "looks like a real obstacle" minimum size, not the other way around.
 */
function clampSafeSize(requested: number, floor: number, ceiling: number): number {
  const safeCeiling = Math.max(0.01, ceiling);
  const effectiveFloor = Math.min(floor, safeCeiling);
  return Math.max(effectiveFloor, Math.min(requested, safeCeiling));
}

export function safeObstacleLength(lateralOffset: number, requestedLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  // Two SEPARATE ceilings, not one -- a real, confirmed bug (found from a
  // user screenshot: a wall obstacle punching straight through the lane's
  // own perimeter wall, reading as a stray crossing "+" in the middle of
  // the fairway). The wall is centered at `lateralOffset` and extends
  // +/-length around that center, so it has TWO ends to keep in bounds,
  // not one:
  //  - the OPEN side (away from lateralOffset) must keep a real
  //    MIN_OBSTACLE_GAP clear -- the only bound this used to compute.
  //  - the NEAR side (toward lateralOffset, i.e. the same side the
  //    obstacle is already offset toward) must never reach past the
  //    lane's own real edge at `laneHalfWidth` -- unbounded before, so a
  //    lateralOffset+length big enough (0.3+0.35=0.65 against a 0.5
  //    laneHalfWidth on hole 7's real "The Dogleg" obstacle) sailed
  //    straight through the segment's own side wall.
  const openSideCeiling = Math.abs(lateralOffset) + laneHalfWidth - minGap;
  const ownSideCeiling = laneHalfWidth - Math.abs(lateralOffset);
  const maxLength = Math.min(openSideCeiling, ownSideCeiling);
  return clampSafeSize(requestedLength, 0.03, maxLength);
}

export function safeIslandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return clampSafeSize(requestedRadius, 0.05, maxRadius);
}

export function safeSandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return clampSafeSize(requestedRadius, 0.05, maxRadius);
}

/** 'wind' only -- deliberately NOT safeSandRadius. Sand/islands/bumpers
 * all reserve MIN_OBSTACLE_GAP because they're real physical obstacles a
 * player needs a guaranteed way AROUND; a wind zone has no collider at
 * all, so there's nothing to go around -- reserving that same gap would
 * make it degenerate on a narrow lane (confirmed directly: Balancing
 * Act's own beam, the hole this was requested for BY NAME, has a 0.13
 * laneHalfWidth exactly equal to MIN_OBSTACLE_GAP, which would clamp any
 * requested wind radius down to the 0.05 floor regardless of what's
 * authored). Only a small fixed visual margin (not a gameplay gap) so
 * the disc doesn't render past the lane's own perimeter wall. */
export function safeWindRadius(requestedRadius: number, laneHalfWidth: number): number {
  return clampSafeSize(requestedRadius, 0.05, laneHalfWidth - 0.01);
}

export function safeWindmillBladeHalfLength(requestedHalfLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxHalfLength = laneHalfWidth - minGap;
  return clampSafeSize(requestedHalfLength, 0.05, maxHalfLength);
}

/** 'bumper' only -- unlike safeIslandRadius/safeSandRadius (both always
 * centered on the lane, so only `laneHalfWidth` itself matters), a bumper
 * can sit off-center (deliberately tucked toward the inside of a bend),
 * so its own ceiling has to subtract `lateralOffset` too -- otherwise an
 * off-center bumper's far edge could reach straight through the lane's
 * own perimeter wall on that side, the exact bug class safeObstacleLength
 * was first written to prevent for the plain wall obstacle. */
export function safeBumperRadius(requestedRadius: number, laneHalfWidth: number, lateralOffset: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - Math.abs(lateralOffset) - minGap;
  return clampSafeSize(requestedRadius, 0.03, maxRadius);
}

export interface SandZone {
  center: [number, number];
  radius: number;
}

/** 'wind' only -- same "no collider, a live per-step zone check instead"
 * shape sand's own hazardZone already established, direct user request
 * ("especially for a hole like Balancing Act" -- a real sideways push
 * while crossing a precarious beam). `direction` is a real unit vector
 * (world XY/layout plane) the ball gets nudged toward every physics step
 * it spends inside the zone; `strength` is that nudge's own acceleration
 * (m/s^2) -- see ball.ts's applyWindEffect for how it's actually applied. */
export interface WindZone {
  center: [number, number];
  direction: [number, number];
  strength: number;
  // Direct user request: "can the wind not be circular like sand?? it can
  // be a long rectangle for the narrow beam part." A circle reads fine
  // for a round patch of open fairway, but it's a poor fit for a long,
  // narrow beam -- either too small to cover a useful stretch of it, or
  // (if sized to the beam's own length) wide enough to bulge out past the
  // beam's own real edges. 'rectangle' is oriented along the lane's own
  // heading (`angle`) -- `halfLength` runs along it, `halfWidth` across.
  shape: 'circle' | 'rectangle';
  radius: number; // 'circle' only
  halfLength: number; // 'rectangle' only
  halfWidth: number; // 'rectangle' only
  angle: number; // 'rectangle' only -- the lane heading this zone is oriented to
}

export interface ObstacleResult {
  handles: CleanupHandle[];
  hazardZone?: SandZone;
  windZone?: WindZone;
}

const ISLAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.ISLAND_ROCK, roughness: 0.9 });
const SAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SAND_TAN, roughness: 1.0 });
// DoubleSide -- the ramp's hand-built wedge geometry has no primitive
// helper to get winding guaranteed-right the way BoxGeometry does.
const RAMP_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.RAMP_STONE, roughness: 0.75, side: THREE.DoubleSide });
const WINDMILL_POST_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_POST_GRAY, roughness: 0.5, metalness: 0.4 });
const WINDMILL_BLADE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_BLADE_RED, roughness: 0.6 });
const SHORE_ROCK_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SHORE_ROCK, roughness: 0.9 });
// BANK_WALL_TERRACOTTA, not WOOD_RAIL -- see that constant's own comment
// for why: this free-standing, mid-fairway "bank off me" obstacle used to
// share the perimeter barrier's exact color, which is what actually read
// as a disconnected/broken wall segment across many rounds of otherwise-
// correct perimeter geometry fixes.
const WALL_OBSTACLE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.BANK_WALL_TERRACOTTA, roughness: 0.8 });
// A dedicated material for the slider -- see palette.ts's own SLIDER_BLUE
// comment: direct user feedback that sharing the plain wall's own
// terracotta made a continuously-sweeping hazard read as the same object
// as one that never moves at all.
const SLIDER_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SLIDER_BLUE, roughness: 0.5, metalness: 0.2 });
const WATER_BARRIER_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WATER_BARRIER_TAN, roughness: 0.85 });

/**
 * Real animated water, not a flat static plane -- a hand-rolled
 * ShaderMaterial (no external normal-map texture, same "procedural, not
 * downloaded" stance as textures.ts) that displaces vertices with a few
 * overlapping sine waves, derives an approximate normal from those waves
 * via finite differences so the ripples actually catch light, and adds a
 * fresnel rim (brighter at grazing angles, the classic "shiny water"
 * look) plus a wave-height-linked color shift standing in for shallow/
 * foam tinting. A perfectly flat, unlit blue box reads as a solid color
 * swatch -- "a blue platform" -- regardless of how good the material's
 * roughness/metalness numbers are; this is what actually reads as liquid.
 */
export function makeWaterMaterial(amplitudeScale = 1): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    uniforms: {
      uTime: { value: 0 },
      uDeepColor: { value: new THREE.Color(palette.WATER_BLUE) },
      uSunDirection: { value: new THREE.Vector3(3, 5, 2).normalize() },
      uSunColor: { value: new THREE.Color(0xfff4e0) },
      // Only the small default (1) is height-budget-constrained (see the
      // wave() comment below) -- a background lake with no fairway
      // sitting a few millimeters above it can use a much larger, more
      // visibly choppy amplitude instead, same shader either way.
      uAmplitudeScale: { value: amplitudeScale },
    },
    vertexShader: `
      uniform float uTime;
      uniform float uAmplitudeScale;
      varying vec3 vNormal;
      varying vec3 vWorldPos;

      // Small absolute amplitude -- this water sits in a tight vertical
      // gap between the always-present rough ground plane (y=0) and the
      // fairway's own top surface (y=0.003, see geometry.ts's
      // FAIRWAY_TOP_Y): confirmed directly (not assumed) that a larger,
      // more dramatic wave amplitude pushed vertices below y=0 in patches,
      // letting the opaque ground plane show through in an irregular,
      // jittery blob pattern -- looked like ponds carved out of the grass
      // at a glance, but was really a z-fighting artifact, not a wave.
      // The shimmer here comes from the *normal* varying with the wave's
      // slope (see the tangent/cross-product below), not from dramatic
      // height -- keeps the surface safely inside its height budget while
      // still catching light differently across the surface as it moves.
      //
      // Three sine waves traveling along three non-axis-aligned, non-
      // multiple directions (not just local X and Y) -- confirmed directly
      // that axis-aligned waves produce a visible grid/checkerboard moire
      // pattern at this scale, which read as tiled artifice rather than
      // choppy water; angled, non-resonant directions break that up into
      // something organic-looking instead.
      float wave(vec2 p, float t) {
        float w = 0.0;
        w += sin(dot(p, vec2(0.81, 0.59)) * 3.1 + t * 1.3) * 0.0005;
        w += sin(dot(p, vec2(-0.42, 0.91)) * 4.6 - t * 0.9) * 0.0003;
        w += sin(dot(p, vec2(0.35, -0.94)) * 5.7 + t * 1.7) * 0.0002;
        return w * uAmplitudeScale;
      }

      void main() {
        vec3 pos = position;
        float h = wave(pos.xy, uTime);
        pos.z += h;

        float eps = 0.15;
        float hX = wave(pos.xy + vec2(eps, 0.0), uTime);
        float hY = wave(pos.xy + vec2(0.0, eps), uTime);
        vec3 tangentX = vec3(eps, 0.0, hX - h);
        vec3 tangentY = vec3(0.0, eps, hY - h);
        vNormal = normalize(cross(tangentX, tangentY));

        vec4 worldPos = modelMatrix * vec4(pos, 1.0);
        vWorldPos = worldPos.xyz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uDeepColor;
      uniform vec3 uSunDirection;
      uniform vec3 uSunColor;
      uniform float uTime;
      varying vec3 vNormal;
      varying vec3 vWorldPos;

      // A genuine moving "current" texture -- three layered sine-noise
      // bands, each traveling a different direction/speed, so no single
      // repeat period lines up with another (same non-resonance principle
      // as the vertex wave() above). This is pure fragment-shader color
      // work, entirely independent of the vertex displacement's tight
      // height budget -- confirmed directly there's zero z-fighting risk
      // from this layer, since it never moves a single vertex. Without
      // this the surface was a smooth, static-looking gradient -- real,
      // but nothing about it visibly *flowed*.
      float flow(vec2 p, float t) {
        float n = 0.0;
        n += sin(dot(p, vec2(1.3, 0.7)) * 7.0 + t * 0.55) * 0.5;
        n += sin(dot(p, vec2(-0.6, 1.1)) * 11.0 - t * 0.85) * 0.32;
        n += sin(dot(p, vec2(0.9, -1.4)) * 15.0 + t * 1.2) * 0.18;
        return n; // roughly -1..1
      }

      void main() {
        vec3 normal = normalize(vNormal);
        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float fresnel = pow(1.0 - max(dot(normal, viewDir), 0.0), 3.0);
        float diffuse = max(dot(normal, uSunDirection), 0.0);

        // A gentle diffuse swing (not a hard color-category switch keyed
        // off wave height, which -- confirmed directly -- produced the
        // same tiled/checkerboard look as the axis-aligned waves did,
        // since both were driven by the same underlying periodic
        // function) -- smooth and continuous is what actually reads as
        // liquid rather than patterned tile.
        vec3 lit = uDeepColor * (0.95 + 0.35 * diffuse) + uSunColor * diffuse * 0.1;

        // The flowing-current texture -- a visible, moving brightness
        // ripple layered on top of the smooth base tint, distinct from
        // the specular sparkle below (that's a single sun-glint highlight;
        // this is the water's own moving surface texture, visible across
        // the whole area, not just near the glint).
        float f = flow(vWorldPos.xz, uTime);
        lit *= 0.9 + 0.14 * f;
        lit += uDeepColor * 0.06 * max(f, 0.0);

        vec3 finalColor = mix(lit, vec3(1.0), fresnel * 0.35);

        // A tight, high-exponent specular sparkle -- confirmed the small
        // wave amplitude needed to stay within this water's height budget
        // (see the vertex shader's own comment) barely moves the diffuse
        // term, but a sharp specular highlight is far more sensitive to
        // small normal changes, so this is what actually reads as glinting
        // sunlit ripples rather than a static tint.
        vec3 halfDir = normalize(uSunDirection + viewDir);
        float specular = pow(max(dot(normal, halfDir), 0.0), 140.0);
        finalColor += uSunColor * specular * 0.9;

        gl_FragColor = vec4(finalColor, 0.88);
      }
    `,
  });
}

/** A round static bumper post, placed near a bend -- direct user request
 * for "round/triangular corners which allow the ball to bounce well"
 * (Bank Shot, The Gauntlet) and, more emphatically, "round corners...like
 * a boomerang" (The Dogleg). A cylinder, not a flat wall: a ball coming
 * in at almost any angle deflects off a curved surface in a smooth,
 * predictable arc, rather than the harsh, angle-sensitive ricochet a flat
 * wall or sharp perimeter corner gives. Reuses spawnIsland's exact
 * cylinder-collider/cylinder-mesh pattern (already proven safe) with the
 * same safeIslandRadius clamp -- this is a plain static post, there's no
 * new geometry class here, just a different place to put one and the
 * bank-wall's own WALL_OBSTACLE_MATERIAL (already established in
 * palette.ts as "a deliberate thing to bank off of") instead of the
 * island's rock texture. */
function spawnBumper(
  world: RAPIER.World,
  scene: THREE.Scene,
  obPos: [number, number],
  perp: [number, number],
  laneHalfWidth: number,
  lateralOffset: number,
  requestedRadius: number,
  // A bumper landing on sloped terrain has to sit at that terrain's own
  // real local height, not float/embed at a fixed flat Y. Unlike
  // spawnSlider (which needs to re-evaluate this live every frame, since
  // its own lateral offset keeps changing), a bumper never moves -- its
  // local height only needs computing ONCE, at spawn time. Same
  // segmentHeightFn/segmentLocalU course.ts already builds for the
  // slider case. Every current bumper in the roster sits on flat ground
  // (heightFn simply unset), but this stays generic rather than assuming
  // that forever.
  heightFn?: (u: number, v: number) => number,
  segmentLocalU = 0,
): ObstacleResult {
  const radius = safeBumperRadius(requestedRadius, laneHalfWidth, lateralOffset);
  const position: [number, number] = [obPos[0] + perp[0] * lateralOffset, obPos[1] + perp[1] * lateralOffset];
  const height = 0.09; // a touch under the perimeter wall's own 0.1 -- a stout post, not a wall segment
  const v = laneHalfWidth > 0 ? Math.max(-1, Math.min(1, lateralOffset / laneHalfWidth)) : 0;
  const localHeight = heightFn ? heightFn(segmentLocalU, v) : 0;
  const centerY = height / 2 + localHeight;
  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], centerY, position[1]);
  const body = world.createRigidBody(bodyDesc);
  world.createCollider(RAPIER.ColliderDesc.cylinder(height / 2, radius).setFriction(0.3).setRestitution(0.5), body);

  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, height, 20), WALL_OBSTACLE_MATERIAL);
  mesh.position.set(position[0], centerY, position[1]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ body, mesh }] };
}

function spawnIsland(world: RAPIER.World, scene: THREE.Scene, position: [number, number], laneHalfWidth: number, requestedRadius: number): ObstacleResult {
  const radius = safeIslandRadius(requestedRadius, laneHalfWidth);
  const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], 0.06, position[1]);
  const body = world.createRigidBody(bodyDesc);
  world.createCollider(RAPIER.ColliderDesc.cylinder(0.06, radius).setFriction(0.4).setRestitution(0.3), body);

  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.12, 24), ISLAND_MATERIAL);
  mesh.position.set(position[0], 0.06, position[1]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ body, mesh }] };
}

function spawnSand(
  scene: THREE.Scene,
  position: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  requestedRadius: number,
  shape: 'circle' | 'square',
): ObstacleResult {
  const radius = safeSandRadius(requestedRadius, laneHalfWidth);
  // Square patch sized a touch INSIDE the functional circle (see this
  // field's own Obstacle comment in coursePath.ts) -- 0.8x the circle's
  // own diameter, so its corners still sit inside the real hazardZone
  // radius the ball actually reacts to, never promising sand the physics
  // doesn't deliver. Rotated to the lane's own heading (unlike the
  // circle, which doesn't care) so it reads as sitting IN the lane, not
  // as a world-axis-aligned square dropped on top of an angled fairway.
  const mesh = shape === 'square'
    ? new THREE.Mesh(new THREE.BoxGeometry(radius * 1.6, 0.002, radius * 1.6), SAND_MATERIAL)
    : new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.002, 32), SAND_MATERIAL);
  if (shape === 'square') {
    const rot = yawQuaternion(laneAngle);
    mesh.quaternion.set(rot.x, rot.y, rot.z, rot.w);
  }
  mesh.position.set(position[0], 0.005, position[1]); // above the fairway's 0.003 top, see course.ts's comment
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ mesh }], hazardZone: { center: position, radius } };
}

// m/s^2 -- tuned conservatively against Balancing Act's own narrow 0.13
// half-width beam: strong enough to meaningfully curve a shot crossing at
// a typical putt speed, not so strong that no aim adjustment can
// compensate for it regardless of skill.
export const DEFAULT_WIND_STRENGTH = 0.4;

const WIND_MATERIAL = new THREE.MeshStandardMaterial({
  color: palette.WIND_ZONE_CYAN, roughness: 0.6, transparent: true, opacity: 0.4,
});
const WIND_CHEVRON_MATERIAL = new THREE.MeshStandardMaterial({
  color: palette.WIND_ZONE_CYAN, roughness: 0.3, transparent: true, opacity: 0.9,
});
const WIND_CHEVRON_COUNT = 3;

/** A real, continuous sideways push -- direct user request, "especially
 * for a hole like Balancing Act." No collider at all, same "live per-step
 * position check" shape spawnSand's own hazardZone already uses (ball.ts's
 * applyWindEffect is the actual force-application side of this, called
 * every settling frame same as applySandEffect). The visual is two
 * layers: a pale, translucent disc marking the zone's own real extent
 * (safeSandRadius-clamped, same centered-zone footprint sand already
 * uses), and a short row of flat chevron arrows pointing `direction` --
 * the disc alone gives no cue at all about which way it actually pushes,
 * so the arrows are the only part of this hazard that reads as
 * directional rather than just "a tinted patch of grass." */
function spawnWind(
  scene: THREE.Scene,
  position: [number, number],
  direction: [number, number],
  laneAngle: number,
  requestedRadius: number,
  requestedHalfLength: number,
  laneHalfWidth: number,
  strength: number,
  shape: 'circle' | 'rectangle',
): ObstacleResult {
  const handles: CleanupHandle[] = [];
  // Reused for BOTH shapes as the zone's own across-lane half-extent --
  // safeWindRadius (not safeSandRadius) specifically because a wind zone
  // has no collider, so it doesn't need to reserve MIN_OBSTACLE_GAP the
  // way a real obstacle does (see that function's own comment).
  const halfWidth = safeWindRadius(requestedRadius, laneHalfWidth);

  let discMesh: THREE.Mesh;
  let windZone: WindZone;
  if (shape === 'rectangle') {
    const halfLength = requestedHalfLength;
    discMesh = new THREE.Mesh(new THREE.BoxGeometry(halfLength * 2, 0.002, halfWidth * 2), WIND_MATERIAL);
    const rot = yawQuaternion(laneAngle);
    discMesh.quaternion.set(rot.x, rot.y, rot.z, rot.w);
    windZone = { center: position, direction, strength, shape: 'rectangle', radius: 0, halfLength, halfWidth, angle: laneAngle };
  } else {
    discMesh = new THREE.Mesh(new THREE.CylinderGeometry(halfWidth, halfWidth, 0.002, 32), WIND_MATERIAL);
    windZone = { center: position, direction, strength, shape: 'circle', radius: halfWidth, halfLength: 0, halfWidth: 0, angle: 0 };
  }
  discMesh.position.set(position[0], 0.006, position[1]); // a touch above sand's own 0.005 -- never z-fights a sand patch sharing the same spot
  discMesh.receiveShadow = true;
  scene.add(discMesh);
  handles.push({ mesh: discMesh });

  const yaw = Math.atan2(direction[1], direction[0]);
  const chevronQuat = yawQuaternion(yaw);
  const chevronLen = Math.min(halfWidth * 0.5, 0.05);
  const chevronHalfWidth = chevronLen * 0.6;
  const chevronGeometry = new THREE.BufferGeometry();
  chevronGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    chevronLen, 0, 0,
    -chevronLen * 0.4, 0, chevronHalfWidth,
    -chevronLen * 0.4, 0, -chevronHalfWidth,
  ]), 3));
  chevronGeometry.setIndex([0, 1, 2]);
  chevronGeometry.computeVertexNormals();

  const perpToDir: [number, number] = [-direction[1], direction[0]];
  // Spread the chevron row across the zone's own along-lane extent for a
  // rectangle (so a long beam zone gets several arrows down its length,
  // not three crowded into a circle-sized patch) -- halfWidth for a circle,
  // same as before.
  const spreadExtent = shape === 'rectangle' ? requestedHalfLength : halfWidth;
  for (let i = 0; i < WIND_CHEVRON_COUNT; i++) {
    const spread = (i - (WIND_CHEVRON_COUNT - 1) / 2) * (spreadExtent * 0.9);
    const mesh = new THREE.Mesh(chevronGeometry, WIND_CHEVRON_MATERIAL);
    mesh.position.set(position[0] + perpToDir[0] * spread, 0.008, position[1] + perpToDir[1] * spread);
    mesh.quaternion.set(chevronQuat.x, chevronQuat.y, chevronQuat.z, chevronQuat.w);
    scene.add(mesh);
    handles.push({ mesh });
  }

  return { handles, windZone };
}

/**
 * A real wedge (6-vertex convex hull), not a tilted box. A tilted BOX's
 * low end is still a flat rectangular end-cap -- even rotated ~12 degrees,
 * that face's own normal barely tips off horizontal, so it's still
 * effectively a small vertical wall sitting right at the ramp's entrance.
 * Confirmed directly (not assumed) by tracing a real putt frame-by-frame,
 * at multiple speeds including full power: the ball never climbed the
 * slope at all, it hit that hidden wall and bounced straight back down --
 * there was no force threshold to tune around, because the geometry never
 * let a ball reach the sloped top face in the first place. A wedge has no
 * such face: it tapers to zero thickness at the low end, so a ball
 * rolling in off the flat fairway transitions onto the slope with nothing
 * to catch on, and only the tuned friction/incline (not a phantom wall)
 * decides whether a given putt carries it across.
 */
function spawnRamp(
  world: RAPIER.World,
  scene: THREE.Scene,
  position: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  horizontalRun: number,
  height: number,
): ObstacleResult {
  const halfLen = horizontalRun / 2;
  // Local space (before yaw): X runs along the lane (low end at -halfLen,
  // matching Python hazards.py's confirmed low-at-entry geometry; high end
  // at +halfLen), Y is height, Z is lane width.
  const vertices = new Float32Array([
    -halfLen, 0, -laneHalfWidth, // 0: low-left
    -halfLen, 0, laneHalfWidth, // 1: low-right
    halfLen, 0, -laneHalfWidth, // 2: high-bottom-left
    halfLen, 0, laneHalfWidth, // 3: high-bottom-right
    halfLen, height, -laneHalfWidth, // 4: high-top-left
    halfLen, height, laneHalfWidth, // 5: high-top-right
  ]);

  // Yaw only -- no separate tilt quaternion needed, the slope is already
  // baked into the vertices. Negated for the same reason every other
  // rotated piece of course geometry negates it (see geometry.ts's
  // yawQuaternion): a "textbook" +laneAngle rotation around +Y sends
  // local +X to world (cos, -sin), not the (cos, +sin) this file's own
  // `perp`/`forward` vectors assume.
  const yawQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -laneAngle);
  const rotation = { x: yawQuat.x, y: yawQuat.y, z: yawQuat.z, w: yawQuat.w };

  // Placed with the wedge's flat bottom (all at local y=0) exactly on the
  // fairway's own top surface -- flush, not buried, not floating -- so
  // there's a smooth, continuous rolling surface with no seam.
  const bodyDesc = RAPIER.RigidBodyDesc.fixed()
    .setTranslation(position[0], FAIRWAY_TOP_Y, position[1])
    .setRotation(rotation);
  const body = world.createRigidBody(bodyDesc);
  const colliderDesc = RAPIER.ColliderDesc.convexHull(vertices);
  if (!colliderDesc) throw new Error('ramp convex hull construction failed');
  // Friction below the fairway's own 0.3 (not above it, as the old tilted
  // box had it) -- a ramp you're meant to be able to cross under power
  // shouldn't ALSO out-grip flat ground; the incline alone is the
  // intended resistance, tunable by how hard the player putts.
  //
  // A real, confirmed bug fixed here (traced to Rapier's own combine-rule
  // semantics, not guessed): this restitution (0.15, deliberately low --
  // a ramp isn't a bouncy hazard) never actually applied on its own.
  // Rapier's DEFAULT restitution combine rule is Average, so a ball
  // (BALL_RESTITUTION=0.7, see ball.ts) hitting this ramp resolved at
  // (0.7+0.15)/2 = 0.425 -- nearly 3x bouncier than intended. At the
  // wedge's low-end edge (a genuine knife-edge where the flat entry face
  // meets the sloped face), Rapier's contact-normal resolution can be
  // edge-biased rather than cleanly face-normal for a fast ball, and that
  // inflated 0.425 restitution turned any such imprecision into a visible
  // vertical "launch" at the entry instead of a smooth climb -- direct
  // user feedback ("it all of the sudden just JUMPS in the air"). Setting
  // the combine rule to Min forces THIS collider's own low restitution to
  // win outright over the ball's default Average (Rapier resolves a
  // per-contact rule conflict using the higher-priority rule of the two
  // colliders involved, and Min outranks Average) -- a collider-local
  // override, so the ball's restitution against walls/fairway (already
  // tuned elsewhere, e.g. the walls' own intentionally bouncy combine)
  // is completely unaffected. Once entry is smooth, the ball still goes
  // airborne at the ramp's TOP under ordinary projectile physics, scaled
  // by whatever speed it still has there -- exactly the "rolls over,
  // airborne after the top, proportional to how hard it was hit" feel
  // asked for, with no separate launch logic needed once this artifact
  // is gone.
  colliderDesc.setFriction(0.2).setRestitution(0.15).setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
  world.createCollider(colliderDesc, body);

  // Three has no wedge primitive -- hand-built BufferGeometry sharing the
  // same 6 vertices as the collider. DoubleSide so any triangle-winding
  // slip renders anyway instead of going invisible from one side (a
  // mostly-flat-colored obstacle prop has nothing to lose from it).
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setIndex([
    0, 1, 3, 0, 3, 2, // bottom
    0, 1, 5, 0, 5, 4, // sloped top
    2, 3, 5, 2, 5, 4, // high-end back face
    0, 2, 4, // low-left side
    1, 3, 5, // low-right side
  ]);
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, RAMP_MATERIAL);
  mesh.position.set(position[0], FAIRWAY_TOP_Y, position[1]);
  mesh.quaternion.copy(yawQuat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ body, mesh }] };
}

// Exported so tests/unit/windmillHeight.test.ts can assert real overlap
// with the ball's contact band directly from these values, instead of
// duplicating magic numbers that could silently drift out of sync with
// the real source -- see spawnWindmill's own comment for the bug this
// pair fixes.
export const WINDMILL_BLADE_Y = 0.03;
export const WINDMILL_BLADE_HALF_HEIGHT = 0.028;

function spawnWindmill(world: RAPIER.World, scene: THREE.Scene, position: [number, number], laneHalfWidth: number, gapFraction: number, speed = 1.6): ObstacleResult {
  // A real, confirmed VISUAL bug fixed here (found from a screenshot, not
  // a guess): postHeight (0.14) used to be almost 2.5x the blade's own
  // height band (WINDMILL_BLADE_Y +/- WINDMILL_BLADE_HALF_HEIGHT, which
  // the earlier physics fix above deliberately pinned near the ground so
  // the blade actually intersects the ball) -- a tall bare pole standing
  // up out of an unrelated flat plank lying near its base, not a "hub the
  // blade spins around." From any low, near-eye-level camera angle (the
  // default gameplay view, not the top-down establishing shot) this reads
  // as two disconnected props, not a windmill at all -- confirmed
  // directly, not assumed, by screenshotting hole 6 from a side angle.
  // Shortened to bracket the blade's own real height band instead, so
  // the post visually reads as a short hub the blade actually spins
  // around. Purely cosmetic -- doesn't touch WINDMILL_BLADE_Y/
  // WINDMILL_BLADE_HALF_HEIGHT or the spin itself, so the tuned ball-vs-
  // blade physics (and its own regression test) are untouched.
  const postHeight = 0.065;
  const postRadius = 0.012;
  const bladeHalfLength = safeWindmillBladeHalfLength(laneHalfWidth * gapFraction, laneHalfWidth);
  const bladeHalfThickness = 0.006;
  const bladeHalfHeight = WINDMILL_BLADE_HALF_HEIGHT;

  const postBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], postHeight / 2, position[1]));
  world.createCollider(RAPIER.ColliderDesc.cylinder(postHeight / 2, postRadius).setFriction(0.4), postBody);
  const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(postRadius, postRadius, postHeight, 12), WINDMILL_POST_MATERIAL);
  postMesh.position.set(position[0], postHeight / 2, position[1]);
  postMesh.castShadow = true;
  scene.add(postMesh);

  // A small visible hub cap at the blade's own rotation height -- without
  // it, a paper-thin blade (0.012m thick) reads as unattached debris
  // floating near the post rather than a rotor mounted on it, especially
  // from any angle that doesn't line up edge-on with the post. Mesh only
  // (no collider): purely a visual anchor, the post's own cylinder
  // collider already covers the ball-relevant collision in this footprint.
  const hubMesh = new THREE.Mesh(new THREE.SphereGeometry(postRadius * 1.8, 10, 8), WINDMILL_POST_MATERIAL);
  hubMesh.position.set(position[0], WINDMILL_BLADE_Y, position[1]);
  hubMesh.castShadow = true;
  scene.add(hubMesh);

  // A free-standing kinematic-velocity body -- no joint needed at all
  // (simpler than Python's revolute-joint approach, which needed one
  // specifically because Bullet had no simpler "just spin forever"
  // primitive for an unattached body). Rapier integrates a kinematic-
  // velocity body's motion every step automatically once set.
  //
  // A real, confirmed bug (not a perception issue) in the original
  // version: bladeY sat at postHeight - bladeHalfHeight = 0.115, so the
  // blade spanned y=0.09-0.14 -- the ball's own contact band (its
  // resting center is BALL_SPAWN_Y=0.023, radius 0.02, so it spans
  // 0.003-0.043) never overlapped that AT ALL. The blade was spinning
  // the whole time, just entirely above where any ball could ever be --
  // a purely decorative prop, not a real obstacle. Lowered here so the
  // blade actually sweeps through the ball's real height band.
  const bladeY = WINDMILL_BLADE_Y;
  const bladeBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicVelocityBased().setTranslation(position[0], bladeY, position[1]),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(bladeHalfLength, bladeHalfHeight, bladeHalfThickness).setFriction(0.4),
    bladeBody,
  );
  bladeBody.setAngvel({ x: 0, y: speed, z: 0 }, true); // 1.6 rad/s matches hazards.py's targetVelocity by default

  const bladeMesh = new THREE.Mesh(
    new THREE.BoxGeometry(bladeHalfLength * 2, bladeHalfHeight * 2, bladeHalfThickness * 2),
    WINDMILL_BLADE_MATERIAL,
  );
  bladeMesh.position.set(position[0], bladeY, position[1]);
  bladeMesh.castShadow = true;
  scene.add(bladeMesh);
  // The blade's Rapier body was spinning correctly the whole time (a
  // physics-only bug would've meant the ball never actually saw a moving
  // gap) -- but nothing was copying that rotation onto bladeMesh every
  // frame. CleanupHandle's `body` field is only ever read by teardownHole
  // (to remove it later); syncing a moving body's *visual* transform each
  // frame is trackBody/syncMeshes' job specifically, and this call was
  // simply missing. Confirmed directly (not assumed): without it the mesh
  // sat frozen at its spawn pose forever while the invisible collider
  // underneath it actually rotated.
  trackBody(bladeBody, bladeMesh);

  return { handles: [{ body: postBody, mesh: postMesh }, { mesh: hubMesh }, { body: bladeBody, mesh: bladeMesh }] };
}

const GATE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.GATE_CAUTION_YELLOW, roughness: 0.55, metalness: 0.15 });

function smoothstep01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

// Fraction of `period` spent EASING at each rise/drop edge (not an
// instant teleport, which read as a glitch rather than a mechanical
// gate when first tried) -- kept a fixed, fairly snappy fraction rather
// than a fixed second count, so a short/fast cycle doesn't spend most of
// itself mid-transition.
const GATE_TRANSITION_FRACTION = 0.08;

/** How "up" (1 = fully raised/blocking, 0 = fully down/hidden) this gate
 * should be at a given point in its own cycle. The "up" region is
 * `[0, dutyCycle)` of the cycle, "down" is the rest -- eased in/out over
 * GATE_TRANSITION_FRACTION at both edges of the up region, including the
 * wraparound edge (cyclePos re-approaching 0 from the down region is
 * exactly the next rise, handled for free since this is evaluated fresh
 * every frame from cyclePos alone, not from any remembered state). */
function gateRaiseFraction(cyclePos: number, dutyCycle: number): number {
  if (cyclePos >= dutyCycle) return 0;
  const rising = smoothstep01(cyclePos / GATE_TRANSITION_FRACTION);
  const falling = smoothstep01((dutyCycle - cyclePos) / GATE_TRANSITION_FRACTION);
  return Math.min(rising, falling);
}

/** A real timed barrier -- rises up out of the floor and drops back down
 * on a fixed cycle (see coursePath.ts's Obstacle.period/dutyCycle/phase),
 * instead of sitting still like every other obstacle. Direct user
 * request: "an interval [obstacle] that puts up a barrier for a couple
 * seconds before going back down so the ball must be hit at a certain
 * time"; also used in pairs (two gates, `phase` 0 and 0.5) for hole 7's
 * "alternative path" fork, where exactly one of two parallel lanes is
 * ever open.
 *
 * Built as a kinematic-POSITION body (unlike the windmill's kinematic-
 * VELOCITY one) because its motion isn't a constant rate Rapier can just
 * integrate forever -- it needs to reverse direction on a schedule, which
 * means something has to keep telling Rapier where it should be right
 * now. That's what physics.ts's registerKinematicUpdater is for: this
 * gate's own closure runs once before every real physics step and calls
 * `setNextKinematicTranslation` with the currently-correct height, so
 * the collider and the (trackBody-synced) visual mesh can never disagree
 * about where the gate actually is this instant. */
function spawnGate(
  world: RAPIER.World,
  scene: THREE.Scene,
  obPos: [number, number],
  perp: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  wallHeight: number,
  lateralOffset: number,
  requestedLength: number,
  period: number,
  dutyCycle: number,
  phase: number,
  minGap: number,
): ObstacleResult {
  const length = safeObstacleLength(lateralOffset, requestedLength, laneHalfWidth, minGap);
  const gateX = obPos[0] + perp[0] * lateralOffset;
  const gateZ = obPos[1] + perp[1] * lateralOffset;
  const halfHeight = wallHeight / 2;
  const upY = halfHeight;
  const downY = FAIRWAY_TOP_Y - halfHeight * 2 - 0.02; // tucked fully below the floor, out of the way

  const rotation = yawQuaternion(laneAngle);
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(gateX, downY, gateZ).setRotation(rotation),
  );
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.03, halfHeight, length).setFriction(0.4).setRestitution(0.4), body);

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.06, halfHeight * 2, length * 2), GATE_MATERIAL);
  mesh.position.set(gateX, downY, gateZ);
  mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  trackBody(body, mesh);

  const update = (elapsedSeconds: number) => {
    const cyclePos = (((elapsedSeconds / period) + phase) % 1 + 1) % 1; // stays in [0,1) even for a negative phase
    const raise = gateRaiseFraction(cyclePos, dutyCycle);
    body.setNextKinematicTranslation({ x: gateX, y: downY + (upY - downY) * raise, z: gateZ });
  };
  registerKinematicUpdater(update);

  return { handles: [{ body, mesh, kinematicUpdater: update }] };
}

/** A real barrier that sweeps side-to-side ACROSS the lane on a fixed
 * cycle, instead of sitting still (the plain wall) or moving straight up/
 * down (spawnGate) -- genuinely new motion among this roster's obstacles,
 * since the windmill's own motion is a rotation about a fixed point, not a
 * translation. The ball has to either cross while the wall is swept away
 * from its own path, or (if it's short enough relative to the gap it
 * leaves) squeeze past the far end of it as it travels.
 *
 * Same kinematic-POSITION-based approach as spawnGate for the same reason
 * (its motion reverses on a schedule, so something has to tell Rapier
 * where it should be every step -- see spawnGate's own comment on why that
 * needs registerKinematicUpdater rather than a constant velocity the way
 * the windmill's spin can just be set once and left alone). A smooth
 * sine sweep (not the gate's eased rise/plateau/drop) -- this obstacle's
 * whole identity is continuous back-and-forth travel, not a hold-then-
 * release, so there's no flat "resting" position worth easing toward.
 *
 * `length` is clamped against BOTH of the sweep's own extremes (the
 * centered position and the farthest-out position it ever reaches), not
 * just its resting offset the way a static wall only ever needs one
 * check -- see the two `safeObstacleLength` calls below for why checking
 * only one extreme isn't enough: the obstacle's own two safety ceilings
 * (the "own side" ceiling, which shrinks as it swings OUT toward a side
 * wall; the "open side" ceiling, which shrinks as it swings back IN
 * toward center) move in opposite directions across the sweep, so the
 * tightest real constraint is always at one of the two extremes, never
 * in between -- confirmed algebraically (both ceilings are linear in the
 * offset), not just assumed safe. */
function spawnSlider(
  world: RAPIER.World,
  scene: THREE.Scene,
  obPos: [number, number],
  perp: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  wallHeight: number,
  centerOffset: number,
  sliderRange: number,
  requestedLength: number,
  period: number,
  phase: number,
  minGap: number,
  // Direct user request: "can the sliders not extend to the curved
  // [leaning hills] sides too" -- a slider sweeping across a hills/slope
  // segment needs to follow that segment's OWN real height function as
  // its lateral offset changes each frame, not sit at one fixed flat Y
  // the whole time. `heightFn`/`segmentLocalU` are course.ts's own
  // segmentHeightFn output and resolvePathFraction's segmentLocalU --
  // undefined/0 (the defaults) reproduces the exact previous flat-Y
  // behavior byte-for-byte, so every existing slider on ordinary flat
  // ground is completely unaffected.
  heightFn?: (u: number, v: number) => number,
  segmentLocalU = 0,
): ObstacleResult {
  const farExtreme = Math.abs(centerOffset) + sliderRange;
  const lengthAtCenter = safeObstacleLength(centerOffset, requestedLength, laneHalfWidth, minGap);
  const lengthAtFarExtreme = safeObstacleLength(farExtreme, requestedLength, laneHalfWidth, minGap);
  const length = Math.min(lengthAtCenter, lengthAtFarExtreme);
  const halfHeight = wallHeight / 2;
  const rotation = yawQuaternion(laneAngle);

  const offsetAt = (elapsedSeconds: number) => {
    const cyclePos = (elapsedSeconds / period + phase) % 1;
    return centerOffset + Math.sin(cyclePos * Math.PI * 2) * sliderRange;
  };
  const posAt = (offset: number): [number, number] => [obPos[0] + perp[0] * offset, obPos[1] + perp[1] * offset];
  // `v` -- the same across-lane coordinate terrain.ts's own heightFn
  // sampling already uses ([-1,1] over the full laneHalfWidth) -- a
  // slider's offset can exceed laneHalfWidth is never true BY the safe-
  // size clamp above, but clamped anyway as real defensive margin against
  // a future authored sliderRange this clamp doesn't itself bound.
  const yAt = (offset: number): number => {
    if (!heightFn) return halfHeight;
    const v = Math.max(-1, Math.min(1, offset / laneHalfWidth));
    return halfHeight + heightFn(segmentLocalU, v);
  };

  const startOffset = offsetAt(0);
  const [startX, startZ] = posAt(startOffset);
  const startY = yAt(startOffset);
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(startX, startY, startZ).setRotation(rotation),
  );
  world.createCollider(RAPIER.ColliderDesc.cuboid(0.03, halfHeight, length).setFriction(0.4).setRestitution(0.4), body);

  const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.06, halfHeight * 2, length * 2), SLIDER_MATERIAL);
  mesh.position.set(startX, startY, startZ);
  mesh.quaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  trackBody(body, mesh);

  const update = (elapsedSeconds: number) => {
    const offset = offsetAt(elapsedSeconds);
    const [x, z] = posAt(offset);
    body.setNextKinematicTranslation({ x, y: yAt(offset), z });
  };
  registerKinematicUpdater(update);

  return { handles: [{ body, mesh, kinematicUpdater: update }] };
}

/** Direct port of hazards.py's spawn_obstacle dispatch. `obPos` is the
 * obstacle's (x, y) placement, already resolved from its "at" fraction by
 * course.ts's caller. */
export function spawnObstacle(
  world: RAPIER.World,
  scene: THREE.Scene,
  obstacle: Obstacle,
  obPos: [number, number],
  perp: [number, number],
  laneAngle: number,
  laneHalfWidth: number,
  wallHeight: number,
  // Only 'slider' actually consumes these (see spawnSlider's own
  // comment) -- every other shape ignores them, same as every shape
  // already ignores `wallHeight` when it doesn't need it.
  heightFn?: (u: number, v: number) => number,
  segmentLocalU = 0,
): ObstacleResult {
  switch (obstacle.shape) {
    case 'island':
      return spawnIsland(world, scene, obPos, laneHalfWidth, obstacle.radius ?? 0.15);
    case 'bumper':
      return spawnBumper(world, scene, obPos, perp, laneHalfWidth, obstacle.lateralOffset ?? 0, obstacle.radius ?? 0.06, heightFn, segmentLocalU);
    case 'wind': {
      const direction: [number, number] = [perp[0] * (obstacle.windDirSign ?? 1), perp[1] * (obstacle.windDirSign ?? 1)];
      return spawnWind(
        scene, obPos, direction, laneAngle, obstacle.radius ?? 0.2, obstacle.length ?? 0.6, laneHalfWidth,
        obstacle.windStrength ?? DEFAULT_WIND_STRENGTH, obstacle.windShape ?? 'circle',
      );
    }
    case 'sand':
      return spawnSand(scene, obPos, laneAngle, laneHalfWidth, obstacle.radius ?? 0.2, obstacle.sandShape ?? 'circle');
    case 'ramp':
      // height default raised 0.03 -> 0.045 (verified via an isolated
      // Rapier climb test first, not guessed -- a moderate 1.8 m/s putt
      // still clears it with real margin, a gentle putt still doesn't,
      // same threshold character as before, just a more visible rise).
      return spawnRamp(world, scene, obPos, laneAngle, laneHalfWidth, obstacle.horizontalRun ?? 0.14, obstacle.height ?? 0.045);
    case 'windmill':
      return spawnWindmill(world, scene, obPos, laneHalfWidth, obstacle.gapFraction ?? 0.55, obstacle.speed ?? 1.6);
    case 'gate':
      return spawnGate(
        world, scene, obPos, perp, laneAngle, laneHalfWidth, wallHeight,
        obstacle.lateralOffset ?? 0, obstacle.length ?? laneHalfWidth * 0.8,
        obstacle.period ?? 3, obstacle.dutyCycle ?? 0.5, obstacle.phase ?? 0,
        obstacle.minGap ?? MIN_OBSTACLE_GAP,
      );
    case 'slider':
      return spawnSlider(
        world, scene, obPos, perp, laneAngle, laneHalfWidth, wallHeight,
        obstacle.lateralOffset ?? 0, obstacle.sliderRange ?? 0.2,
        obstacle.length ?? 0.15, obstacle.period ?? 2.5, obstacle.phase ?? 0,
        obstacle.minGap ?? MIN_OBSTACLE_GAP,
        heightFn, segmentLocalU,
      );
    default: {
      // A cross-lane bank-shot wall.
      const lateralOffset = obstacle.lateralOffset ?? 0.15;
      const length = safeObstacleLength(lateralOffset, obstacle.length ?? 0.15, laneHalfWidth);
      const wallX = obPos[0] + perp[0] * lateralOffset;
      const wallY = obPos[1] + perp[1] * lateralOffset;
      const handle = addStaticBox(
        world, scene, WALL_OBSTACLE_MATERIAL,
        [0.03, wallHeight / 2, length],
        [wallX, wallHeight / 2, wallY],
        yawQuaternion(laneAngle),
        { friction: 0.4, restitution: 0.4 },
      );
      return { handles: [handle] };
    }
  }
}

// DoubleSide -- hand-built slope grids, not worth hand-verifying winding
// against (same pragmatic call the ramp wedge/terrain grid already make).
export const CLIFF_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.CLIFF_EARTH, roughness: 0.95, side: THREE.DoubleSide });
const MOUND_WIDTH = 0.22; // meters -- how far outward the slope runs before meeting the water
const MOUND_BASE_Y = 0.0015; // matches the water's own established visible height (see makeWaterMaterial's own comment)
// A real, confirmed bug fixed here: this used to be 0.03 (barely wider
// than the wall's own thickness), so the water-barrier curb that fills
// this exact gap (below) came out only ~0.0175m wide -- technically
// present but nowhere near wide/dark enough to read as a real barrier at
// normal viewing distance, confirmed directly from user feedback ("WHY
// IS THE WATER NOT SURROUNDED BY A DARK BROWN BARRIER... I DONT WANT
// GREEN SPOTS ON BLUE WATER"). Widened to a real, unmistakable curb --
// every other user of this constant (the mound slope's own start, the
// water-exclusion rectangle, the shore-rock offset) only gets PUSHED
// further out by a wider margin, never broken by it.
const MOUND_INNER_MARGIN = 0.09;
// Matches course.ts's WALL_THICKNESS/2 (0.025/2) exactly -- re-stated here
// since hazards.ts can't import it directly (course.ts already imports
// FROM hazards.ts, so the reverse would cycle). Used to start the water
// barrier curb (below) at the wall's own OUTER face, not its centerline.
const WALL_HALF_THICKNESS = 0.0125;
const MOUND_RADIAL_STEPS = 4;

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

/**
 * A curved (not flat) slope panel between an inner (top) edge and an
 * outer (bottom) edge, subdivided into a real grid on both axes -- a
 * single flat quad here (the first version) read as a big stiff "wing"
 * jutting out of the green, confirmed directly from a screenshot, not
 * assumed: too large and too planar to look like terrain. Easing the
 * height with smoothstep across the radial (top-to-bottom) steps instead
 * of a straight linear ramp gives it a convex-then-concave hill profile,
 * and subdividing along its own length means many small facets catch
 * light differently instead of one flat panel reading as a single sheet.
 * Exported -- backdrop.ts reuses this exact same technique, at a much
 * larger scale, for the shoreline around the whole course's background
 * lake (see spawnShoreline there for why that needed the identical fix
 * this water-hole mound already solved: a flat edge with zero height
 * transition reads as "water painted on top of grass" at any scale, not
 * just a single hole's).
 */
export function buildSlopeGrid(
  scene: THREE.Scene,
  handles: CleanupHandle[],
  topA: [number, number], topB: [number, number], topY: number,
  botA: [number, number], botB: [number, number], botY: number,
  lengthSteps: number,
  material: THREE.Material = CLIFF_MATERIAL,
  radialSteps: number = MOUND_RADIAL_STEPS,
) {
  const rowLen = radialSteps + 1;
  const positions: number[] = [];
  for (let li = 0; li <= lengthSteps; li++) {
    const lt = li / lengthSteps;
    const edgeTop: [number, number] = [topA[0] + (topB[0] - topA[0]) * lt, topA[1] + (topB[1] - topA[1]) * lt];
    const edgeBot: [number, number] = [botA[0] + (botB[0] - botA[0]) * lt, botA[1] + (botB[1] - botA[1]) * lt];
    for (let ri = 0; ri <= radialSteps; ri++) {
      const rt = ri / radialSteps;
      const eased = smoothstep(rt);
      positions.push(
        edgeTop[0] + (edgeBot[0] - edgeTop[0]) * rt,
        topY + (botY - topY) * eased,
        edgeTop[1] + (edgeBot[1] - edgeTop[1]) * rt,
      );
    }
  }
  const indices: number[] = [];
  for (let li = 0; li < lengthSteps; li++) {
    for (let ri = 0; ri < radialSteps; ri++) {
      const a = li * rowLen + ri;
      const b = li * rowLen + ri + 1;
      const c = (li + 1) * rowLen + ri;
      const d = (li + 1) * rowLen + ri + 1;
      indices.push(a, b, d, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  scene.add(mesh);
  handles.push({ mesh });
}

/**
 * Given two adjacent segment headings (radians) sharing a bend waypoint,
 * and a rail offset from each segment's own centerline, returns how far
 * EACH segment's own rail should be trimmed back from that waypoint (or
 * extended past it, if the result is negative) so the two rails' outer
 * edges meet exactly at the bend instead of overlapping or gapping --
 * the real intersection of the two offset lines (2D line-line
 * intersection), the same approach course.ts's own wall miter already
 * uses for the perimeter walls (course.ts's prevForward/nextForward/d/t1
 * pattern), generalized here to an arbitrary offset distance instead of
 * a fixed lane half-width, and to BOTH segments meeting the bend (not
 * just the "prev" one) since this caller needs to inset each segment's
 * own end independently. Verified numerically (not just derived) against
 * a range of bend angles and unequal offsets before use here -- see the
 * PR/commit history for the throwaway verification script.
 *
 * Returns `{ trimPrev, trimNext }`: `trimPrev` is how far the PREV
 * segment's rail should be moved back from its own end point (positive
 * = trim inward, matching how spawnIslandMound already used its old flat
 * INTERIOR_INSET); `trimNext` is the same for the NEXT segment's start
 * point. Clamped to >= 0 (never extends a rail past the waypoint) since
 * the bug this fixes is overlap, not gaps -- a small gap on a bend's
 * outer edge is far less visually jarring than genuinely crossing
 * geometry, and extending untested rails past a waypoint risks a new,
 * unverified visual artifact this function was never asked to fix.
 */
function railBendTrim(
  prevRad: number,
  nextRad: number,
  prevOffset: number,
  nextOffset: number,
  side: 1 | -1,
): { trimPrev: number; trimNext: number } {
  const prevForward: [number, number] = [Math.cos(prevRad), Math.sin(prevRad)];
  const nextForward: [number, number] = [Math.cos(nextRad), Math.sin(nextRad)];
  const prevPerp: [number, number] = [-Math.sin(prevRad), Math.cos(prevRad)];
  const nextPerp: [number, number] = [-Math.sin(nextRad), Math.cos(nextRad)];
  const p1: [number, number] = [prevPerp[0] * prevOffset * side, prevPerp[1] * prevOffset * side];
  const p2: [number, number] = [nextPerp[0] * nextOffset * side, nextPerp[1] * nextOffset * side];
  const d = prevForward[0] * nextForward[1] - prevForward[1] * nextForward[0];
  if (Math.abs(d) < 1e-4) return { trimPrev: 0, trimNext: 0 }; // parallel/straight -- nothing to miter
  const t1 = ((p2[0] - p1[0]) * nextForward[1] - (p2[1] - p1[1]) * nextForward[0]) / d;
  const s = ((p2[0] - p1[0]) * prevForward[1] - (p2[1] - p1[1]) * prevForward[0]) / d;
  return { trimPrev: Math.max(0, -t1), trimNext: Math.max(0, s) };
}

/**
 * Real, visible elevation for a water hole -- NOT a change to the actual
 * fairway/ball height (that stays exactly at FAIRWAY_TOP_Y, so the baked
 * swing keyframes/STRIKE_HEIGHT never need to change, avoiding the exact
 * arm-reachability risk this project deliberately avoided the first time
 * a water hole was built). Instead: a sloped, curved "cliff" mound built
 * entirely outside the lane's own wall, from the wall's own top height
 * (no visible seam) down to the water's existing height -- confirmed
 * directly that a flat water plane barely above the ground plane (the
 * original approach) reads as "water painted on top of grass," not an
 * island, because there was never an actual visible height drop anywhere.
 *
 * Side strips only, along the lane's two long edges -- no end caps at the
 * tee/cup ends. An early version added those too, but a flat (or even a
 * curved-but-still-basically-planar) panel facing the camera nearly
 * head-on read as an oversized "wing" jutting out of the green, confirmed
 * directly from a screenshot after building it, not assumed. The
 * default camera framing (course.ts's cameraFraming) looks at a hole from
 * the side, along its own perpendicular, so the side strips are what's
 * actually in view -- dropping the end caps removes the worst offender
 * while keeping the real, visible elevation where it's actually seen.
 *
 * `enabledMask[i]` controls which of `segments` get a mound; a join next
 * to a *disabled* neighbor (hole 8's open beam) never gets one on that
 * side, since a mound there would visually guard exactly the gap the
 * hazard depends on staying open.
 */
export function spawnIslandMound(
  scene: THREE.Scene,
  waypoints: [number, number][],
  segments: HoleSegment[],
  enabledMask: boolean[],
  wallHeight: number,
  withSurroundingWater: boolean,
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  // A little under the wall's own top, not exactly matching it -- close
  // enough that there's no visible gap, but confirmed directly (a real
  // screenshot, not a guess) that the full wall height combined with a
  // close, low camera on a short hole made the near-side mound read as
  // an oversized wall rather than a gentle bank.
  const topY = wallHeight * 0.65;
  const botY = MOUND_BASE_Y;

  for (let i = 0; i < segments.length; i++) {
    if (!enabledMask[i]) continue;
    const seg = segments[i];
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
    const innerOffset = seg.laneHalfWidth + MOUND_INNER_MARGIN;
    const outerOffset = innerOffset + MOUND_WIDTH;

    // A real, confirmed bug fixed here (found from a screenshot): every
    // mound slope used to run the segment's own FULL length, all the way
    // to each waypoint -- fine for the two true open ends of the whole
    // hole (the tee's own start, the cup's own end), but at an INTERIOR
    // waypoint where the NEXT segment's own slope starts from that exact
    // same point too, angled along ITS OWN (different) heading, two
    // full-length slopes meeting at a bend point don't just touch there --
    // they visibly cross through the green's own interior, confirmed
    // directly from a screenshot (a diagonal "X" of tan slope panels
    // cutting across the fairway at Island Green's two hairpin turns).
    //
    // Originally "fixed" with a flat inset margin (MOUND_WIDTH + 0.2)
    // applied at every interior waypoint regardless of the actual bend
    // angle or whether the neighboring segment even has a mound there at
    // all -- two real, separate bugs confirmed later on Balancing Act
    // (whose segments are all perfectly straight, angleDeg identical
    // throughout, with alternating enabled/disabled mounds around its
    // open "beam" gaps): a flat inset applied to a STRAIGHT continuation
    // needlessly shortens the mound by ~0.4m for no geometric reason (a
    // straight join needs zero inset), and applied next to a DISABLED
    // neighbor (no competing mound there to avoid crossing) it shortens
    // the mound against nothing, leaving a real, visible gap between the
    // platform's actual edge and where the trimmed mound slope starts --
    // exactly the "floating brown segment, not touching the platform"
    // look reported directly. Fixed with the same real per-corner miter
    // (railBendTrim, above) the barrier curb below already uses, gated on
    // the neighbor actually being enabled -- see aInsetFor/bInsetFor,
    // computed per SIDE inside the loop below since the correct trim
    // differs between the bend's inner (pinching) and outer (gapping)
    // edge, not a single shared value for both.
    const forward: [number, number] = [Math.cos(rad), Math.sin(rad)];
    const barrierOffsetOf = (idx: number) => segments[idx].laneHalfWidth + (WALL_HALF_THICKNESS + MOUND_INNER_MARGIN) / 2;
    const barrierOffset = barrierOffsetOf(i);
    const outerOffsetOf = (idx: number) => segments[idx].laneHalfWidth + MOUND_INNER_MARGIN + MOUND_WIDTH;
    const radOf = (idx: number) => Math.atan2(waypoints[idx + 1][1] - waypoints[idx][1], waypoints[idx + 1][0] - waypoints[idx][0]);
    const prevMoundEnabled = i > 0 && enabledMask[i - 1];
    const nextMoundEnabled = i < segments.length - 1 && enabledMask[i + 1];

    const lengthSteps = Math.max(2, Math.round(seg.length * 3));
    for (const side of [1, -1] as const) {
      // Mound trim: computed against the OUTER edge's own offset (the
      // wider of the two rails this slope has), conservative for the
      // inner edge too -- a slightly larger trim than the inner edge
      // strictly needs is an invisible few extra centimeters of setback,
      // while under-trimming it would let it cross, the actual bug class
      // this whole function exists to prevent.
      let moundTrimStart = 0;
      let moundTrimEnd = 0;
      if (prevMoundEnabled) {
        moundTrimStart = railBendTrim(radOf(i - 1), rad, outerOffsetOf(i - 1), outerOffsetOf(i), side).trimNext;
      }
      if (nextMoundEnabled) {
        moundTrimEnd = railBendTrim(rad, radOf(i + 1), outerOffsetOf(i), outerOffsetOf(i + 1), side).trimPrev;
      }
      const aInset: [number, number] = [a[0] + forward[0] * moundTrimStart, a[1] + forward[1] * moundTrimStart];
      const bInset: [number, number] = [b[0] - forward[0] * moundTrimEnd, b[1] - forward[1] * moundTrimEnd];
      const topA: [number, number] = [aInset[0] + perp[0] * innerOffset * side, aInset[1] + perp[1] * innerOffset * side];
      const topB: [number, number] = [bInset[0] + perp[0] * innerOffset * side, bInset[1] + perp[1] * innerOffset * side];
      const botA: [number, number] = [aInset[0] + perp[0] * outerOffset * side, aInset[1] + perp[1] * outerOffset * side];
      const botB: [number, number] = [bInset[0] + perp[0] * outerOffset * side, bInset[1] + perp[1] * outerOffset * side];
      buildSlopeGrid(scene, handles, topA, topB, topY, botA, botB, botY, lengthSteps);

      // A real, solid, opaque curb closing the gap between the lane's own
      // wall and the mound's near edge (innerOffset, MOUND_INNER_MARGIN
      // further out) -- direct user request that grass never sit
      // directly adjacent to water: this MOUND_INNER_MARGIN-wide strip
      // previously showed the always-present rough ground plane between
      // the wall and the mound. Mesh-only (no collider), same "purely
      // decorative, outside the fairway's own collider footprint"
      // pattern as the mound slope it butts up against -- the ball can't
      // reach past the real wall anyway. Its top matches the mound's own
      // near-edge height (topY) so the two read as one continuous
      // surface, not a floating disconnected slab.
      //
      // A real, confirmed bug fixed here: this used to start exactly AT
      // laneHalfWidth, the wall's own CENTERLINE -- but the wall itself
      // is a real box with its own half-thickness (WALL_THICKNESS/2,
      // course.ts) straddling that centerline, so the barrier's near
      // edge overlapped the wall's far face by that same half-thickness.
      // Confirmed directly (user feedback: "overlapping brown edge
      // issue"). Started instead at the wall's own OUTER face (laneHalf
      // Width + WALL_HALF_THICKNESS), matching course.ts's own
      // WALL_THICKNESS (0.025) -- hazards.ts can't import that constant
      // directly (course.ts already imports FROM hazards.ts, so the
      // reverse would cycle), so it's re-stated here as its own named
      // constant instead of a bare magic number.
      // A real, confirmed overlap fixed here (found by a new static
      // geometry auditor, scripts/geometry-overlap-audit.mjs -- not a
      // screenshot this time, an exact computed number: two barrier
      // curbs meeting at Island Green's real hairpin bends overlapped by
      // 0.077m, well past any intentional weld). An earlier fix reused
      // the mound slope's own flat INTERIOR_INSET (aInset/bInset) here,
      // which cleared the audit at the time but was never actually
      // correct -- a fixed centerline setback only clears a neighboring
      // offset rail up to a certain bend sharpness (the true clearance
      // scales with offset/tan(turnAngle/2)), and Island Green's sharper
      // bend (100 degrees vs the other join's 90) exceeded it, so the
      // "verified" claim silently stopped holding. Fixed properly this
      // time with a real per-corner miter (railBendTrim, above -- the
      // same 2D line-line intersection course.ts's own wall miter uses,
      // generalized to the barrier's own offset), which scales with the
      // ACTUAL bend angle at each join instead of a flat guess -- so it
      // can't quietly break again the next time a hole has a sharper
      // corner than whatever screenshot this was last tuned against.
      let barrierTrimStart = 0;
      let barrierTrimEnd = 0;
      if (prevMoundEnabled) {
        barrierTrimStart = railBendTrim(radOf(i - 1), rad, barrierOffsetOf(i - 1), barrierOffset, side).trimNext;
      }
      if (nextMoundEnabled) {
        barrierTrimEnd = railBendTrim(rad, radOf(i + 1), barrierOffset, barrierOffsetOf(i + 1), side).trimPrev;
      }
      const barrierAInset: [number, number] = [a[0] + forward[0] * barrierTrimStart, a[1] + forward[1] * barrierTrimStart];
      const barrierBInset: [number, number] = [b[0] - forward[0] * barrierTrimEnd, b[1] - forward[1] * barrierTrimEnd];
      const midInset: [number, number] = [(barrierAInset[0] + barrierBInset[0]) / 2, (barrierAInset[1] + barrierBInset[1]) / 2];
      const insetSegLength = Math.hypot(barrierBInset[0] - barrierAInset[0], barrierBInset[1] - barrierAInset[1]);
      const barrierInner = seg.laneHalfWidth + WALL_HALF_THICKNESS;
      const barrierHalfWidth = (innerOffset - barrierInner) / 2;
      const barrierMesh = new THREE.Mesh(
        new THREE.BoxGeometry(insetSegLength, topY, barrierHalfWidth * 2),
        WATER_BARRIER_MATERIAL,
      );
      barrierMesh.position.set(
        midInset[0] + perp[0] * barrierOffset * side,
        topY / 2,
        midInset[1] + perp[1] * barrierOffset * side,
      );
      const barrierQuat = yawQuaternion(rad);
      barrierMesh.quaternion.set(barrierQuat.x, barrierQuat.y, barrierQuat.z, barrierQuat.w);
      barrierMesh.receiveShadow = true;
      barrierMesh.castShadow = true;
      scene.add(barrierMesh);
      handles.push({ mesh: barrierMesh });
    }
  }

  if (withSurroundingWater) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const wp of waypoints) {
      minX = Math.min(minX, wp[0]); maxX = Math.max(maxX, wp[0]);
      minZ = Math.min(minZ, wp[1]); maxZ = Math.max(maxZ, wp[1]);
    }
    const midX = (minX + maxX) / 2;
    const midZ = (minZ + maxZ) / 2;
    const coverage = Math.max(maxX - minX, maxZ - minZ) / 2 + MOUND_WIDTH + 1.8;

    // A real, confirmed bug fixed here: the original was a single solid
    // disc covering the ENTIRE bounding-box area, which necessarily
    // extended underneath the green/lane/mound itself, not just around
    // it -- confirmed from a user screenshot showing water visibly
    // bleeding through the green next to the sand trap. Unlike hole 8's
    // flanking-strip bug, no amount of widening a clearance offset fixes
    // a full disc; the water is *supposed* to be visible past the
    // mound's own outer edge, so it has to actually exclude the area the
    // lane/mound already occupies, not just sit numerically below it in
    // an unavoidably thin (~3mm) vertical budget that z-fights at real
    // camera distances regardless of exactly where within it the water
    // sits. Built as a rectangular "picture frame" instead -- four flat
    // panels around an axis-aligned exclusion rectangle sized to fully
    // contain the mound's own outer footprint -- reusing the same
    // "panels around a rectangle" shape backdrop.ts's spawnShoreline
    // already established for the whole-course shoreline. Visually
    // near-identical to the old disc from any angle that could already
    // see the mound (the excluded inner area was always occluded by
    // opaque geometry above it anyway).
    const maxLaneHalfWidth = segments.reduce((m, s) => Math.max(m, s.laneHalfWidth), 0);
    const reach = maxLaneHalfWidth + MOUND_INNER_MARGIN + MOUND_WIDTH + 0.05; // +0.05 margin past the mound's own outer edge
    const exMinX = minX - reach, exMaxX = maxX + reach;
    const exMinZ = minZ - reach, exMaxZ = maxZ + reach;
    const outerMinX = midX - coverage, outerMaxX = midX + coverage;
    const outerMinZ = midZ - coverage, outerMaxZ = midZ + coverage;

    // A real, confirmed bug fixed here: at MOUND_BASE_Y (0.0015) with
    // amplitudeScale=2, the wave shader's own troughs (up to ~0.002 below
    // the surface -- see spawnBeamWater's WATER_Y comment, which already
    // worked out this exact margin for the identical shader) swing the
    // water's real vertex height momentarily NEGATIVE, back below the
    // opaque ground plane at y=0 -- letting it show through as scattered
    // green patches out across the open water, wherever the wave troughs
    // happen to land, not just at the mound's own edge (confirmed
    // directly: "green spots on blue water," reported again after the
    // curb-width fix above, which only closed a DIFFERENT, edge-localized
    // gap and never touched this). Fixed the same way spawnBeamWater
    // already fixed it there: sit the water at FAIRWAY_TOP_Y (0.003, not
    // MOUND_BASE_Y) with amplitude cut to 1, leaving a comfortable
    // 0.003-0.001=0.002 margin above the ground instead of a razor-thin
    // (and here, actually negative) one. Left MOUND_BASE_Y itself
    // untouched -- it's still the mound slope's own real bottom edge
    // (see its own comment), unrelated to this water plane's Y once split
    // out.
    const ISLAND_WATER_Y = FAIRWAY_TOP_Y;
    function waterPanel(x0: number, x1: number, z0: number, z1: number) {
      const w = x1 - x0;
      const d = z1 - z0;
      if (w <= 0 || d <= 0) return;
      const segsX = Math.max(2, Math.round(w * 6));
      const segsZ = Math.max(2, Math.round(d * 6));
      const geometry = new THREE.PlaneGeometry(w, d, segsX, segsZ);
      const mesh = new THREE.Mesh(geometry, makeWaterMaterial(1));
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set((x0 + x1) / 2, ISLAND_WATER_Y, (z0 + z1) / 2);
      scene.add(mesh);
      handles.push({ mesh });
    }

    // Picture-frame decomposition: top/bottom panels span the FULL outer
    // width (they cover the frame's corners too); left/right panels only
    // need to span the height between the exclusion rectangle's own Z
    // bounds.
    waterPanel(outerMinX, outerMaxX, exMaxZ, outerMaxZ); // north
    waterPanel(outerMinX, outerMaxX, outerMinZ, exMinZ); // south
    waterPanel(outerMinX, exMinX, exMinZ, exMaxZ); // west
    waterPanel(exMaxX, outerMaxX, exMinZ, exMaxZ); // east

    for (let i = 0; i < segments.length; i++) {
      if (!enabledMask[i]) continue;
      const seg = segments[i];
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const rad = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const perp: [number, number] = [-Math.sin(rad), Math.cos(rad)];
      const rockOffset = seg.laneHalfWidth + MOUND_INNER_MARGIN + MOUND_WIDTH + 0.1;
      for (const side of [1, -1] as const) {
        const radius = 0.03 + ((i * 3 + (side > 0 ? 1 : 0)) % 3) * 0.012;
        const rx = mid[0] + perp[0] * rockOffset * side;
        const ry = mid[1] + perp[1] * rockOffset * side;
        const rockMesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), SHORE_ROCK_MATERIAL);
        rockMesh.position.set(rx, MOUND_BASE_Y + radius * 0.5, ry);
        rockMesh.castShadow = true;
        scene.add(rockMesh);
        handles.push({ mesh: rockMesh });
      }
    }
  }

  return handles;
}

/**
 * Real open water flanking a `walls: false` beam segment (hole 8's "The
 * Beam") -- unlike spawnWaterSurround's tight in-hole water (which sits
 * directly under/around a lane it can't be allowed to visually poke
 * through), this water has no adjacent fairway surface immediately above
 * it on its outer side, so it can afford a meaningfully bigger,
 * choppier amplitude without reintroducing the z-fighting the small
 * default amplitude exists to avoid -- informed by (though not as
 * extreme as) the background lake's own amplitudeScale=24, since this
 * water still sits close enough to the beam's own fairway edge to want
 * some restraint.
 *
 * `clearanceHalfWidth` -- NOT the beam's own `laneHalfWidth` -- is what
 * the water's inner edge actually clears. A real, confirmed bug (exact
 * coordinate math, not a guess) in the original version: it used the
 * beam's own half-width (0.22m for hole 8) as its clearance, but the
 * beam's *neighboring* pad segments are far wider (0.55m) -- so the
 * water's near edge (at 0.22m from centerline) sat well inside the wider
 * pads' own fairway (extending to 0.55m), a real ~0.3x0.33m rectangle
 * where transparent water at y=0.0012 sat directly under the opaque
 * fairway at y=0.003, just 0.0018 units apart -- too thin a gap for the
 * depth buffer to reliably resolve at real camera distances, so it
 * z-fought in a visible blotchy patch of water showing through the
 * green. The caller passes the max half-width across the beam and both
 * its neighbors, guaranteeing the water clears every adjacent fairway,
 * not just the beam's own.
 */
export function spawnBeamWater(
  scene: THREE.Scene,
  segStart: [number, number],
  segEnd: [number, number],
  laneHalfWidth: number,
  clearanceHalfWidth: number,
  // The real half-width of whatever WALLED segment sits immediately
  // before/after this beam (undefined if that end has no such neighbor,
  // e.g. an open tee). See the end-cap block below (built alongside the
  // longitudinal barrier) for why this is needed: a real, confirmed bug
  // found from a screenshot (a bright green wedge visibly cutting into
  // the water right where a wide pad narrows down into the beam) --
  // the longitudinal barrier above is deliberately trimmed to the beam's
  // OWN length (see its own comment on why reusing the water's longer
  // `size` here would cut across the wider neighbor's real fairway), but
  // that means neither the barrier NOR the water (which only starts
  // clearanceHalfWidth out) ever covered the short PERPENDICULAR strip
  // of the neighbor's own fairway edge, from this beam's narrow
  // laneHalfWidth out to the neighbor's own real (wider) half-width,
  // sitting exactly at the waypoint where the two segments meet -- a
  // real, un-bordered floor edge open to the water below/beside it.
  endNeighborHalfWidths: [number | undefined, number | undefined] = [undefined, undefined],
  // Overrides this water patch's own reach -- default (undefined) keeps
  // every existing caller's exact current footprint (WATER_HALF_SPAN
  // 1.1 sideways, +0.6 lengthwise). Direct user request, Balancing Act:
  // "make sure theres more water surrounding under and over the hole."
  // Threaded through as plain optional params (not a new mechanism) so
  // one hole can ask for a bigger surrounding lake without touching the
  // shared default every other walls:false segment (The Finale's own
  // hills-over-water stretch) still relies on.
  waterHalfSpanOverride?: number,
  endPaddingOverride?: number,
  // True when `segEnd` is the hole's own true dead end (the last
  // segment, nothing beyond it) -- direct user follow-up, Balancing Act,
  // with a screenshot circling a visible strip of plain rough ground
  // directly behind the cup: "i need to see water behind in blue here as
  // well." The two side water planes built below only ever cover the
  // strip BESIDE the lane (offset outward by clearanceHalfWidth) -- even
  // with their own forward overrun past the segment's true end, neither
  // one ever reaches the strip directly AHEAD of the lane's own
  // centerline, which is exactly where an overshot ball rolls. Only ever
  // built past `segEnd` (never `segStart`) and only when the caller
  // actually confirms there's nothing further along the hole -- course.ts
  // only ever passes true for a hole's own LAST segment, never an
  // interior join (which has more hole beyond it, not open water).
  capFarEndWater = false,
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  const dx = segEnd[0] - segStart[0];
  const dy = segEnd[1] - segStart[1];
  const segLength = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  const mid: [number, number] = [(segStart[0] + segEnd[0]) / 2, (segStart[1] + segEnd[1]) / 2];
  const perp: [number, number] = [-Math.sin(angle), Math.cos(angle)];

  // Tilt-then-yaw via explicit quaternion composition (yawQuat.multiply
  // (tiltQuat)) -- NOT naive Euler axis stacking (`rotation.x = ...;
  // rotation.z = ...`), same rule swing.ts's positionStance documents:
  // Euler stacking isn't equivalent to composing the two rotations for a
  // nonzero angle. Reuses geometry.ts's own yawQuaternion for the yaw half
  // so its sign matches every other rotated piece of course geometry.
  const tiltQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  const yaw = yawQuaternion(angle);
  const meshQuat = new THREE.Quaternion(yaw.x, yaw.y, yaw.z, yaw.w).multiply(tiltQuat);

  const WATER_HALF_SPAN = waterHalfSpanOverride ?? 1.1; // how far the water extends out from the beam on each side
  const forward: [number, number] = [dx / segLength, dy / segLength];
  // A real, confirmed bug fixed here, found from a user screenshot
  // circling a visibly lighter rectangular patch in the water, not a
  // clean uniform surface: the side planes below always overran BOTH
  // ends by the same symmetric pad, even on the segment capFarEndWater
  // is building its own separate far-end water plane for -- the two
  // pieces' own semi-transparent water stacked double in that whole
  // overlap region, reading as a visibly different (lighter) rectangle
  // instead of blending into one surface. nearPad (toward segStart,
  // where there's still more hole beyond it to meet seamlessly) keeps
  // the original symmetric overrun; farPad (toward segEnd) shrinks to a
  // bare hairline once the far-end cap exists, since that cap alone now
  // owns everything past the true end.
  const nearPad = endPaddingOverride ?? 0.6;
  // 0.15 matches the far-end cap's own GREEN_FLOOR_PAD below (course.ts's
  // real +0.15m floor padding on the hole's last segment) -- the side
  // plane's own far reach has to meet the cap's own near edge exactly
  // there, or a real strip of nothing (neither plane) opens up between
  // the two along the outer edges.
  const farPad = capFarEndWater ? 0.15 : nearPad;
  const size = segLength + nearPad + farPad;
  const alongShift = (farPad - nearPad) / 2; // re-centers the now-asymmetric plane around its own true midpoint
  // A real, confirmed bug fixed here (found from a screenshot: "I see mud
  // instead of water"): pushing this to a dramatically lower Y (-0.08,
  // "meaningfully below the fairway," a direct response to earlier
  // feedback that the water read as "a flat sheet at the same height as
  // everything else") put the water BELOW main.ts's own always-present
  // rough ground plane -- a single, opaque, whole-course-spanning mesh
  // sitting at exactly y=0 (confirmed directly, not assumed: no
  // .position.set call on it at all, so it's at THREE's own default
  // origin). That ground plane deliberately occludes anything below it
  // within its own footprint -- backdrop.ts's spawnBackgroundLake uses
  // this exact same mechanism on purpose, at the whole-course scale, so
  // the lake only shows past the ground's own edge. This water sits well
  // inside that footprint (nowhere near GROUND_HALF_EXTENT's edge), so
  // the SAME mechanism was silently hiding it entirely -- what actually
  // rendered at every pixel over the water's true position was the
  // ground's own opaque "rough" texture, which reads as exactly the dark
  // brown "mud" reported, not a bug in the water shader itself (confirmed
  // separately: the mesh exists, is visible, correctly positioned/sized
  // horizontally -- this is purely a Y-ordering occlusion, not a missing
  // or misconfigured mesh).
  //
  // The real fix has to satisfy two constraints that don't leave much
  // room to negotiate: clear of the ground (y=0, from below) AND clear of
  // the fairway (FAIRWAY_TOP_Y=0.003, from above) enough to read as
  // "below the fairway," not exactly z-fighting either one. 0.0012 (the
  // ORIGINAL value, before the -0.08 change) sat inside that same tiny
  // window and reportedly z-fought -- but that z-fighting was against the
  // FAIRWAY specifically, from back when this water's own horizontal
  // clearance was still wrong (see this function's own docstring on the
  // clearanceHalfWidth bug) and it sat partly UNDER a neighboring pad's
  // real fairway geometry. That horizontal bug is long since fixed -- the
  // water's inner edge now starts well past every neighboring segment's
  // own fairway, so there is no nearby coplanar fairway geometry left to
  // z-fight against at this Y at all, regardless of amplitude. WATER_Y
  // itself only needs to clear the flat, single-Y ground plane below it,
  // with real margin for the wave shader's own vertical displacement.
  //
  // A real, confirmed follow-up bug fixed here, found from a second
  // screenshot after the fix above: 0.0015 was still too tight against
  // the ground -- small, irregular green patches (the ground's own
  // texture) showed through the water at the wave's own lowest troughs,
  // which dip amplitudeScale * ~0.001 below WATER_Y (the sum of the
  // shader's three wave terms); at amplitudeScale=2 that's up to ~0.002,
  // enough to swing WATER_Y-0.0015 momentarily negative -- back below
  // the ground. Raised to FAIRWAY_TOP_Y itself (0.003) with the
  // amplitude cut again (2 -> 1): worst-case trough is now
  // 0.003-0.001=0.002, comfortably positive.
  const WATER_Y = FAIRWAY_TOP_Y;
  // A real, visible danger drop still comes from the BARRIER's own
  // height (below), which spans down to a fixed depth independent of the
  // water surface's own Y -- decoupled on purpose, so the barrier can
  // still read as a genuine cliff/retaining wall without needing the
  // water surface itself to sit anywhere near that same depth (which is
  // exactly what broke visibility above).
  const BARRIER_BOTTOM_Y = -0.05;
  for (const side of [1, -1]) {
    const geometry = new THREE.PlaneGeometry(size, WATER_HALF_SPAN * 2, 48, 24);
    // amplitudeScale dropped 9 -> 1 (see WATER_Y's own comment for the
    // exact margin math): the wider scale was tuned for the old, much-
    // lower WATER_Y, where the water had no nearby opaque surface to dip
    // into -- sitting deliberately close above the ground plane now to
    // stay visible means any real wave trough needs to stay clear of it.
    const mesh = new THREE.Mesh(geometry, makeWaterMaterial(1));
    mesh.quaternion.copy(meshQuat);
    const centerOffset = clearanceHalfWidth + 0.03 + WATER_HALF_SPAN; // +0.03 margin, not flush against the clearance
    const alongCenter: [number, number] = [mid[0] + forward[0] * alongShift, mid[1] + forward[1] * alongShift];
    mesh.position.set(alongCenter[0] + perp[0] * centerOffset * side, WATER_Y, alongCenter[1] + perp[1] * centerOffset * side);
    scene.add(mesh);
    handles.push({ mesh });

    // A real barrier curb between the fairway's own edge and the water,
    // matching spawnIslandMound's WATER_BARRIER_MATERIAL treatment --
    // direct, repeated user feedback that grass must never sit directly
    // adjacent to water on EITHER water hole, not just Island Green.
    // Sits right at the water's own inner edge (clearanceHalfWidth+0.03,
    // the same gap spawnBeamWater already kept clear to avoid z-fighting)
    // spanning down to the real fairway edge, so there's no bare-ground
    // sliver left uncovered between the barrier and the beam itself.
    //
    // A real, confirmed bug fixed here (found from a screenshot): the
    // barrier used to reuse `size` (segLength + 0.6) for its own length,
    // same as the water plane -- but its perpendicular position is
    // anchored to THIS segment's own (narrow) laneHalfWidth, which is
    // only correct along the beam's own real length. In that extra 0.6m
    // of padding -- which sits ON TOP of the much WIDER neighboring
    // segments (the start/checkpoint/end, up to 0.5 wide vs the beam's
    // own 0.16) -- a barrier anchored to the narrow width cut straight
    // across those wider segments' own real green fairway. The water
    // plane itself doesn't have this problem (its own offset already
    // clears every neighbor via clearanceHalfWidth), so only the
    // barrier's length needed trimming back to the beam's own real
    // extent, not the water's.
    const barrierInner = laneHalfWidth;
    const barrierOuter = clearanceHalfWidth + 0.03;
    const barrierHalfWidth = (barrierOuter - barrierInner) / 2;
    if (barrierHalfWidth > 0) {
      const barrierOffset = (barrierInner + barrierOuter) / 2;
      // A real retaining-wall face, not a thin lip -- bridges from the
      // fairway's own top height down to BARRIER_BOTTOM_Y, a fixed real
      // depth independent of the water surface's own (now deliberately
      // shallow, for visibility) Y -- see this function's own WATER_Y
      // comment for why those two are no longer the same number. The
      // barrier's own height is what actually reads as "a real drop,"
      // regardless of exactly how deep the water surface itself sits.
      const barrierTop = FAIRWAY_TOP_Y;
      const barrierBottom = BARRIER_BOTTOM_Y;
      const barrierHalfHeight = (barrierTop - barrierBottom) / 2;
      // Direct user follow-up, a screenshot circling two small dark-green
      // patches right at the far end: this barrier used to stop at the
      // segment's own real (unpadded) length, but course.ts's floor pads
      // the hole's LAST segment another 0.15m past that same point (the
      // GREEN_FLOOR_PAD this file's own capFarEndWater block already
      // accounts for) -- that 0.15m strip was real green floor with
      // neither barrier nor water over it. Extending the barrier the
      // same 0.15m, only on the far end, only for the hole's true last
      // segment, covers it with the same brown it already uses
      // everywhere else along this lane.
      const barrierFarExt = capFarEndWater ? 0.15 : 0;
      const barrierLength = segLength + barrierFarExt;
      const barrierAlongShift = barrierFarExt / 2;
      const barrierMesh = new THREE.Mesh(new THREE.BoxGeometry(barrierLength, barrierHalfHeight * 2, barrierHalfWidth * 2), WATER_BARRIER_MATERIAL);
      barrierMesh.position.set(
        mid[0] + forward[0] * barrierAlongShift + perp[0] * barrierOffset * side,
        (barrierTop + barrierBottom) / 2,
        mid[1] + forward[1] * barrierAlongShift + perp[1] * barrierOffset * side,
      );
      barrierMesh.quaternion.set(yaw.x, yaw.y, yaw.z, yaw.w);
      barrierMesh.castShadow = true;
      barrierMesh.receiveShadow = true;
      scene.add(barrierMesh);
      handles.push({ mesh: barrierMesh });
    }

    // End caps -- see this function's own parameter comment on
    // endNeighborHalfWidths for the exact bug this closes. At each end
    // where a real (walled) neighbor is WIDER than this beam, a short
    // perpendicular barrier piece covers exactly the strip from this
    // beam's own edge (laneHalfWidth) out to that neighbor's real edge,
    // sitting right at the shared waypoint -- the one piece of the
    // neighbor's own fairway edge neither the longitudinal barrier above
    // (trimmed to the beam's own length on purpose) nor the water (which
    // only starts past clearanceHalfWidth) ever covered.
    const ENDCAP_THICKNESS = 0.05;
    const endPoints: [[number, number], number | undefined][] = [[segStart, endNeighborHalfWidths[0]], [segEnd, endNeighborHalfWidths[1]]];
    for (const [point, neighborHalfWidth] of endPoints) {
      if (neighborHalfWidth === undefined) continue;
      const outerHalf = Math.min(neighborHalfWidth, clearanceHalfWidth);
      const capHalfWidth = (outerHalf - laneHalfWidth) / 2;
      if (capHalfWidth <= 0) continue;
      const capOffset = (laneHalfWidth + outerHalf) / 2;
      const capBarrierTop = FAIRWAY_TOP_Y;
      const capBarrierBottom = BARRIER_BOTTOM_Y;
      const capHalfHeight = (capBarrierTop - capBarrierBottom) / 2;
      const capMesh = new THREE.Mesh(new THREE.BoxGeometry(ENDCAP_THICKNESS, capHalfHeight * 2, capHalfWidth * 2), WATER_BARRIER_MATERIAL);
      capMesh.position.set(
        point[0] + perp[0] * capOffset * side, (capBarrierTop + capBarrierBottom) / 2, point[1] + perp[1] * capOffset * side,
      );
      capMesh.quaternion.set(yaw.x, yaw.y, yaw.z, yaw.w);
      capMesh.castShadow = true;
      capMesh.receiveShadow = true;
      scene.add(capMesh);
      handles.push({ mesh: capMesh });
    }

    // A couple of shore-rock accents right at the beam's own edge on this
    // side, same visual language as spawnWaterSurround's rocks.
    for (const t of [0.2, 0.5, 0.8]) {
      const rx = segStart[0] + dx * t + perp[0] * (laneHalfWidth + 0.05) * side;
      const ry = segStart[1] + dy * t + perp[1] * (laneHalfWidth + 0.05) * side;
      const radius = 0.025 + ((t * 7) % 1) * 0.02;
      const rockMesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 10, 8), SHORE_ROCK_MATERIAL);
      rockMesh.position.set(rx, radius * 0.5, ry);
      rockMesh.castShadow = true;
      scene.add(rockMesh);
      handles.push({ mesh: rockMesh });
    }
  }

  // See capFarEndWater's own parameter comment -- the two side planes
  // above never cover the strip directly ahead of the lane's own
  // centerline, only beside it. A third plane, centered on the lane
  // (not offset by `perp` at all) and oriented the same way, closes
  // exactly that gap: its own "along" extent (first PlaneGeometry
  // param) reaches outward past the true end, its "across" extent
  // spans wide enough to meet both side planes' own OUTER edges (not
  // just their inner ones) with a small guaranteed overlap -- a real,
  // confirmed bug fixed here, found from a user screenshot circling a
  // visible narrow "tail" sticking out past the green, not matching the
  // side water's own much wider reach: this used to size itself off
  // clearanceHalfWidth+0.08 (close to the side planes' own INNER edge,
  // clearanceHalfWidth+0.03), completely ignoring how far past that the
  // side planes themselves actually extend (clearanceHalfWidth+0.03+2x
  // WATER_HALF_SPAN, their own true outer edge). Reusing that exact
  // value here is what actually makes this piece as wide as the water
  // it's supposed to cap, not an arbitrary independent guess.
  if (capFarEndWater) {
    // The real fix, found from a user screenshot showing actual green
    // floor overlapping the water, not just a close visual call: `segEnd`
    // is the waypoint, but course.ts's own buildHole pads the LAST
    // segment's floor rectangle another 0.15m past that exact point (the
    // same "every hole's open tee/cup end gets a +0.15m margin" rule
    // every hole uses) -- so the real green floor already extends to
    // segEnd+0.15 regardless of what this function does. Starting the
    // cap at bare `segEnd` put a full 0.15m of opaque green ON TOP of
    // this water plane. Starting it at the green's own true far edge
    // instead removes the overlap entirely while still butting the two
    // flush (not the earlier, since-reverted separate "gap" idea, which
    // was a real empty strip, not this).
    const GREEN_FLOOR_PAD = 0.15; // matches course.ts's own padEnd for the hole's last segment
    const capDepth = WATER_HALF_SPAN;
    const sideOuterEdge = clearanceHalfWidth + 0.03 + 2 * WATER_HALF_SPAN;
    const capWidth = (sideOuterEdge + 0.05) * 2;
    const capGeometry = new THREE.PlaneGeometry(capDepth, capWidth, 24, 24);
    const capMesh = new THREE.Mesh(capGeometry, makeWaterMaterial(1));
    capMesh.quaternion.copy(meshQuat);
    const capStart = GREEN_FLOOR_PAD + capDepth / 2;
    const capCenter: [number, number] = [segEnd[0] + forward[0] * capStart, segEnd[1] + forward[1] * capStart];
    capMesh.position.set(capCenter[0], WATER_Y, capCenter[1]);
    scene.add(capMesh);
    handles.push({ mesh: capMesh });
  }

  return handles;
}

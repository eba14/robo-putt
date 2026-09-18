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
import { trackBody } from './physics';
import type { Obstacle } from './course';

export const MIN_OBSTACLE_GAP = 0.13; // meters -- guaranteed clear width on the open side of every obstacle

export function safeObstacleLength(lateralOffset: number, requestedLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxLength = Math.abs(lateralOffset) + laneHalfWidth - minGap;
  return Math.max(0.03, Math.min(requestedLength, maxLength));
}

export function safeIslandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedRadius, maxRadius));
}

export function safeSandRadius(requestedRadius: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxRadius = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedRadius, maxRadius));
}

export function safeWindmillBladeHalfLength(requestedHalfLength: number, laneHalfWidth: number, minGap = MIN_OBSTACLE_GAP): number {
  const maxHalfLength = laneHalfWidth - minGap;
  return Math.max(0.05, Math.min(requestedHalfLength, maxHalfLength));
}

export interface SandZone {
  center: [number, number];
  radius: number;
}

export interface ObstacleResult {
  handles: CleanupHandle[];
  hazardZone?: SandZone;
}

const ISLAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.ISLAND_ROCK, roughness: 0.9 });
const SAND_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SAND_TAN, roughness: 1.0 });
// DoubleSide -- the ramp's hand-built wedge geometry has no primitive
// helper to get winding guaranteed-right the way BoxGeometry does.
const RAMP_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.RAMP_STONE, roughness: 0.75, side: THREE.DoubleSide });
const WINDMILL_POST_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_POST_GRAY, roughness: 0.5, metalness: 0.4 });
const WINDMILL_BLADE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WINDMILL_BLADE_RED, roughness: 0.6 });
const SHORE_ROCK_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.SHORE_ROCK, roughness: 0.9 });
const WALL_OBSTACLE_MATERIAL = new THREE.MeshStandardMaterial({ color: palette.WOOD_RAIL, roughness: 0.8 });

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
      varying vec3 vNormal;
      varying vec3 vWorldPos;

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

function spawnSand(scene: THREE.Scene, position: [number, number], laneHalfWidth: number, requestedRadius: number): ObstacleResult {
  const radius = safeSandRadius(requestedRadius, laneHalfWidth);
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 0.002, 32), SAND_MATERIAL);
  mesh.position.set(position[0], 0.005, position[1]); // above the fairway's 0.003 top, see course.ts's comment
  mesh.receiveShadow = true;
  scene.add(mesh);

  return { handles: [{ mesh }], hazardZone: { center: position, radius } };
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
  colliderDesc.setFriction(0.2).setRestitution(0.15);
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

function spawnWindmill(world: RAPIER.World, scene: THREE.Scene, position: [number, number], laneHalfWidth: number, gapFraction: number): ObstacleResult {
  const postHeight = 0.14;
  const postRadius = 0.012;
  const bladeHalfLength = safeWindmillBladeHalfLength(laneHalfWidth * gapFraction, laneHalfWidth);
  const bladeHalfThickness = 0.006;
  const bladeHalfHeight = 0.025;

  const postBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(position[0], postHeight / 2, position[1]));
  world.createCollider(RAPIER.ColliderDesc.cylinder(postHeight / 2, postRadius).setFriction(0.4), postBody);
  const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(postRadius, postRadius, postHeight, 12), WINDMILL_POST_MATERIAL);
  postMesh.position.set(position[0], postHeight / 2, position[1]);
  postMesh.castShadow = true;
  scene.add(postMesh);

  // A free-standing kinematic-velocity body -- no joint needed at all
  // (simpler than Python's revolute-joint approach, which needed one
  // specifically because Bullet had no simpler "just spin forever"
  // primitive for an unattached body). Rapier integrates a kinematic-
  // velocity body's motion every step automatically once set.
  const bladeY = postHeight - bladeHalfHeight;
  const bladeBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicVelocityBased().setTranslation(position[0], bladeY, position[1]),
  );
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(bladeHalfLength, bladeHalfHeight, bladeHalfThickness).setFriction(0.4),
    bladeBody,
  );
  bladeBody.setAngvel({ x: 0, y: 1.6, z: 0 }, true); // matches hazards.py's targetVelocity=1.6 rad/s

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

  return { handles: [{ body: postBody, mesh: postMesh }, { body: bladeBody, mesh: bladeMesh }] };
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
): ObstacleResult {
  switch (obstacle.shape) {
    case 'island':
      return spawnIsland(world, scene, obPos, laneHalfWidth, obstacle.radius ?? 0.15);
    case 'sand':
      return spawnSand(scene, obPos, laneHalfWidth, obstacle.radius ?? 0.2);
    case 'ramp':
      return spawnRamp(world, scene, obPos, laneAngle, laneHalfWidth, obstacle.horizontalRun ?? 0.14, obstacle.height ?? 0.03);
    case 'windmill':
      return spawnWindmill(world, scene, obPos, laneHalfWidth, obstacle.gapFraction ?? 0.55);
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

/** Direct port of builder.py's _spawn_water_surround -- see course.ts's
 * call site for why this is purely visual (no collision/physics change
 * at all): a genuinely raised platform would need the ball spawn height,
 * STRIKE_HEIGHT, and every swing keyframe to change too, reintroducing
 * exactly the arm-reachability risk this whole project spent a long time
 * eliminating. The illusion works because the lane's own existing walls
 * (already 0.10m tall) read as "holding the green up" with nothing extra
 * needed. */
export function spawnWaterSurround(
  scene: THREE.Scene,
  midX: number,
  midY: number,
  teeXY: [number, number],
  holeXY: [number, number],
  laneLength: number,
  laneHalfWidth: number,
): CleanupHandle[] {
  const handles: CleanupHandle[] = [];
  const coverage = laneLength / 2 + 1.8;
  // A real grid of vertices (not a 1x1 box face) so the shader above has
  // something to actually displace into waves -- 64 segments across is
  // plenty for gentle ripples at this scale without a meaningful vertex-
  // count cost (this mesh's own onBeforeRender-free vertex shader runs on
  // the GPU regardless).
  const waterGeometry = new THREE.PlaneGeometry(coverage * 2, coverage * 2, 64, 64);
  // amplitudeScale=2, not the shader's own default of 1 -- confirmed
  // directly (a quick position-probe, not a guess) that this still stays
  // safely inside the vertical gap between the ground plane (y=0) and the
  // fairway's own top (y=0.003, see geometry.ts's FAIRWAY_TOP_Y) almost
  // everywhere this water is actually visible (the border ring around the
  // lane where nothing else occludes it) -- the original amplitudeScale=1
  // default was a conservative first guess made before anyone had
  // measured that gap precisely, not a hard ceiling.
  const waterMesh = new THREE.Mesh(waterGeometry, makeWaterMaterial(2));
  waterMesh.rotation.x = -Math.PI / 2;
  waterMesh.position.set(midX, 0.0015, midY);
  scene.add(waterMesh);
  handles.push({ mesh: waterMesh });

  const dx = holeXY[0] - teeXY[0];
  const dy = holeXY[1] - teeXY[1];
  const perp: [number, number] = [-dy / laneLength, dx / laneLength];
  const rockSpecs: [number, number, number][] = [
    [0.25, 1, 0.04], [0.25, -1, 0.032], [0.55, 1, 0.028],
    [0.55, -1, 0.045], [0.8, 1, 0.035], [0.8, -1, 0.03],
  ];
  for (const [t, side, radius] of rockSpecs) {
    const rx = teeXY[0] + dx * t + perp[0] * (laneHalfWidth + 0.12) * side;
    const ry = teeXY[1] + dy * t + perp[1] * (laneHalfWidth + 0.12) * side;
    const rockMesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), SHORE_ROCK_MATERIAL);
    rockMesh.position.set(rx, radius * 0.6, ry);
    rockMesh.castShadow = true;
    scene.add(rockMesh);
    handles.push({ mesh: rockMesh });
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
 */
export function spawnBeamWater(
  scene: THREE.Scene,
  segStart: [number, number],
  segEnd: [number, number],
  laneHalfWidth: number,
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

  const WATER_HALF_SPAN = 1.1; // how far the water extends out from the beam on each side
  const size = segLength + 0.6;
  for (const side of [1, -1]) {
    const geometry = new THREE.PlaneGeometry(size, WATER_HALF_SPAN * 2, 48, 24);
    const mesh = new THREE.Mesh(geometry, makeWaterMaterial(9));
    mesh.quaternion.copy(meshQuat);
    const centerOffset = laneHalfWidth + WATER_HALF_SPAN;
    mesh.position.set(mid[0] + perp[0] * centerOffset * side, 0.0012, mid[1] + perp[1] * centerOffset * side);
    scene.add(mesh);
    handles.push({ mesh });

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

  return handles;
}

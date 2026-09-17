/**
 * Robo-Putt (Three.js) -- M1: prove the visual jump. M2: real Rapier
 * physics for one hole. M3: the arm actually swings and strikes the ball,
 * using keyframe joint angles baked offline by scripts/bake_swing.py
 * (Python's motion.py IK solver, run once -- see swing.ts for why no IK
 * solver runs in the browser at all). M4: real aim/power input (input.ts),
 * a real DOM HUD (hud.ts) instead of a placeholder div, and the robot's
 * base now repositions per shot to face wherever the player aimed
 * (swing.ts's positionStance) -- the same baked keyframes work for any
 * direction since they're relative joint angles, not world-absolute.
 *
 * The Python/PyBullet version (../arm, ../robo_putt) stays as-is and still
 * runs -- this is a from-scratch rewrite in a real game-engine rendering
 * pipeline, not a port. PyBullet's GUI has no PBR materials, dynamic
 * lighting, or post-processing to reach for (confirmed by introspecting
 * its debug-visualizer API), which is the actual reason the old version
 * read as flat/dated no matter how the scene was composed. Everything
 * below -- shadow-mapped lighting, real roughness/metalness materials,
 * ACES tone mapping -- is the category of thing that was simply
 * unavailable before.
 *
 * The robot itself is the REAL KUKA iiwa asset, not a placeholder: the
 * exact meshes PyBullet was already rendering (pybullet_data/kuka_iiwa/
 * meshes/*.obj, referenced by model.urdf) are copied into public/models/
 * kuka_iiwa/ and loaded here via urdf-loader, which parses the URDF's
 * joint hierarchy directly -- so the arm's actual proportions/joints are
 * unchanged, only how it's lit and shaded.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import URDFLoader from 'urdf-loader';
import type { URDFRobot } from 'urdf-loader';

import { initPhysics, createWorld, syncMeshes, stepWorld } from './physics';
import { HOLES, STAGE_TEE_XY, buildHole } from './course';
import { spawnBall } from './ball';
import { SwingController, positionStance } from './swing';
import { attachPutter } from './putter';
import { HudPanel } from './hud';
import { AimVisuals } from './aimline';
import { RoundController } from './input';

import './style.css';

const app = document.getElementById('app')!;

// --- renderer --------------------------------------------------------
// The settings below are the baseline that makes a Three.js scene read as
// a real renderer instead of a flat debug view -- physically-based
// shadow mapping, filmic tone mapping (so bright areas roll off instead
// of clipping), and the correct output color space (so MeshStandardMaterial
// colors render as authored instead of washed out).
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);

// --- scene / sky -------------------------------------------------------
const scene = new THREE.Scene();
// A simple vertical sky gradient (top/bottom color) rather than a flat
// single background color -- PyBullet's background was a solid fill with
// no depth cue at all; even this small gradient reads as "an environment"
// rather than "a color swatch behind the model."
scene.background = makeSkyGradient('#bfe3ff', '#eaf6ff');
scene.fog = new THREE.Fog(0xdcefff, 12, 40);

function makeSkyGradient(top: string, bottom: string): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const gradient = ctx.createLinearGradient(0, 0, 0, size);
  gradient.addColorStop(0, top);
  gradient.addColorStop(1, bottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 1, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// --- camera / controls ---------------------------------------------
const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / window.innerHeight,
  0.05,
  100,
);
// Framed on hole 1's span (tee at x=0.4 to the cup at x~2.6, see course.ts)
// rather than tight on the arm like M1 -- M2's checkpoint is the whole
// hole's physics, not just the robot.
camera.position.set(1.5, 1.8, 2.6);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(1.5, 0.1, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minDistance = 0.4;
controls.maxDistance = 10;
controls.maxPolarAngle = Math.PI * 0.49; // stop just short of going under the ground plane
controls.update();

// --- lighting ------------------------------------------------------
// Two real, dynamic light sources -- a shadow-casting "sun" plus a sky/
// ground ambient fill -- in place of PyBullet's single flat headlamp.
const sun = new THREE.DirectionalLight(0xfff4e0, 3.0);
sun.position.set(3, 5, 2);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 15;
sun.shadow.camera.left = -4;
sun.shadow.camera.right = 4;
sun.shadow.camera.top = 4;
sun.shadow.camera.bottom = -4;
sun.shadow.bias = -0.0006;
scene.add(sun);

const sky = new THREE.HemisphereLight(0xcfe8ff, 0x3a4a2e, 0.9);
scene.add(sky);

// --- ground ---------------------------------------------------------
const groundMaterial = new THREE.MeshStandardMaterial({
  color: 0x3f7d3a,
  roughness: 0.95,
  metalness: 0.0,
});
const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), groundMaterial);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const grid = new THREE.GridHelper(4, 16, 0x2f5a2c, 0x2f5a2c);
(grid.material as THREE.Material).opacity = 0.25;
(grid.material as THREE.Material).transparent = true;
grid.position.y = 0.001;
scene.add(grid);

// The mesh's own .mtl is a flat, textureless mid-gray (confirmed by
// reading meshes/link_1.mtl directly) -- not a color scheme worth keeping.
// This mirrors ../robo_putt/motion.py's paint_arm() exactly (same navy/
// white/orange scheme, same link roles) so the two versions read as the
// same robot, just rendered differently -- link_0 is the base, link_3 and
// link_6 are the two joints PyBullet's paint_arm accents (its indices 2
// and 5, offset by one here since link_0 has no separate joint index),
// link_7 is the wrist trim, everything else is the white shell.
const NAVY = new THREE.MeshStandardMaterial({ color: 0x242a35, roughness: 0.55, metalness: 0.15 });
const WHITE = new THREE.MeshStandardMaterial({ color: 0xeeeff2, roughness: 0.45, metalness: 0.05 });
const ORANGE = new THREE.MeshStandardMaterial({ color: 0xff7315, roughness: 0.4, metalness: 0.1 });

const LINK_MATERIALS: Record<string, THREE.Material> = {
  link_0: NAVY,
  link_3: ORANGE,
  link_6: ORANGE,
  link_7: NAVY,
};

function colorForMeshPath(path: string): THREE.Material {
  const match = path.match(/link_(\d+)\.obj$/i);
  const key = match ? `link_${match[1]}` : '';
  return LINK_MATERIALS[key] ?? WHITE;
}

function finishMesh(obj: THREE.Object3D, path: string) {
  const material = colorForMeshPath(path);
  obj.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      (child as THREE.Mesh).material = material;
      child.castShadow = true;
      child.receiveShadow = true;
    }
  });
}

// --- KUKA iiwa arm ----------------------------------------------------
// urdf-loader's default mesh loader only understands .stl/.dae -- this
// URDF's <visual> tags point at .obj (with a matching .mtl for color),
// its <collision> tags at .stl (which we don't even load: parseCollision
// stays at its default `false`, since M1 has no physics yet). A custom
// loadMeshCb below is what makes the .obj path work.
//
// Painting (finishMesh) happens HERE, inside the per-mesh load callback,
// not in a separate pass after urdf-loader's top-level onComplete fires --
// confirmed directly (an earlier version tried exactly that and silently
// painted nothing): URDFLoader.parse() builds the link/joint hierarchy and
// returns it, invoking onComplete, *synchronously* -- it does NOT wait for
// this loadMeshCb's own async OBJLoader/MTLLoader calls to finish, so by
// the time a later top-level pass could run, the meshes aren't attached to
// their link groups yet. (Shadow flags have the identical race -- that's
// why finishMesh sets castShadow/receiveShadow right here too.)
const urdfLoader = new URDFLoader();
urdfLoader.loadMeshCb = (path, manager, material, done) => {
  if (!/\.obj$/i.test(path)) {
    done(null as unknown as THREE.Object3D, new Error(`Unsupported mesh type for: ${path}`));
    return;
  }
  const mtlPath = path.replace(/\.obj$/i, '.mtl');
  const mtlLoader = new MTLLoader(manager);
  mtlLoader.load(
    mtlPath,
    (materials) => {
      materials.preload();
      const objLoader = new OBJLoader(manager);
      objLoader.setMaterials(materials);
      objLoader.load(
        path,
        (obj) => {
          finishMesh(obj, path);
          done(obj);
        },
        undefined,
        (err) => done(null as unknown as THREE.Object3D, err as Error),
      );
    },
    undefined,
    () => {
      // No .mtl for this link -- finishMesh still overrides with our own
      // scheme, so the `material` URDFLoader would have fallen back to
      // here is moot; kept as the param signature requires it.
      void material;
      const objLoader = new OBJLoader(manager);
      objLoader.load(
        path,
        (obj) => {
          finishMesh(obj, path);
          done(obj);
        },
        undefined,
        (err) => done(null as unknown as THREE.Object3D, err as Error),
      );
    },
  );
};

const statusEl = document.createElement('div');
statusEl.id = 'status';
statusEl.textContent = 'Loading KUKA iiwa...';
app.appendChild(statusEl);

// --- physics + one hole's course + the ball ---------------------------
// M2/M3/M4 scope: only HOLES[0] gets built (see course.ts's module docstring).
await initPhysics();
const world = createWorld();
const built = buildHole(world, scene, HOLES[0], STAGE_TEE_XY);
const ball = spawnBall(world, scene, STAGE_TEE_XY[0], STAGE_TEE_XY[1]);

// Robot loaded via awaited loadAsync (not the M1-M3 fire-and-forget
// .load(cb)) so everything below -- HUD, aim visuals, the round
// controller -- can assume it's fully ready, no null-checking needed at
// every call site the way `swingController: SwingController | null` used
// to require.
let robot: URDFRobot;
try {
  robot = await urdfLoader.loadAsync('/models/kuka_iiwa/model.urdf');
} catch (err) {
  statusEl.textContent = `Failed to load the KUKA arm: ${String(err)}`;
  console.error(err);
  throw err;
}
robot.rotation.x = -Math.PI / 2; // URDF's Z-up -> Three's Y-up
attachPutter(robot);
scene.add(robot);
statusEl.remove();

const swing = new SwingController(robot); // also sets the real baked rest pose
// Face the hole by default before the player has touched anything --
// input.ts's RoundController re-does this live every aim-phase frame;
// this is just so the very first rendered frame already matches that
// default instead of momentarily showing the raw bake orientation.
const toHole = Math.atan2(built.holeXY[1] - STAGE_TEE_XY[1], built.holeXY[0] - STAGE_TEE_XY[0]);
positionStance(robot, STAGE_TEE_XY[0], STAGE_TEE_XY[1], [Math.cos(toHole), Math.sin(toHole)]);

const hud = new HudPanel(app);
const aimVisuals = new AimVisuals(scene);
const round = new RoundController(robot, ball, built, HOLES[0], STAGE_TEE_XY, swing, hud, aimVisuals);

// --- resize + render loop --------------------------------------------
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

let lastTime = performance.now();

function animate() {
  requestAnimationFrame(animate);
  const now = performance.now();
  const delta = Math.min((now - lastTime) / 1000, 0.25); // cap so a tab coming back from
                                                            // background doesn't dump a huge
                                                            // accumulated delta into stepWorld
  lastTime = now;
  stepWorld(world, delta);
  syncMeshes();
  round.update(delta);

  controls.update();
  renderer.render(scene, camera);
}
animate();

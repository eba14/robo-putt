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
 * This started as a from-scratch rewrite of an earlier PyBullet version of
 * the same game, in a real game-engine rendering pipeline rather than a
 * physics debug visualizer -- PyBullet's GUI had no PBR materials, dynamic
 * lighting, or post-processing to reach for, which was the actual reason
 * that version read as flat/dated no matter how the scene was composed.
 * The Python implementation has since been removed from this repo
 * (this Three.js version is the real, actively developed game now); the
 * comments throughout this codebase that compare against "the Python
 * version" are describing the design lineage, not a still-present sibling.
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
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import URDFLoader from 'urdf-loader';
import type { URDFRobot } from 'urdf-loader';

import { initPhysics, createWorld, syncMeshes, stepWorld, drainCollisionStarts } from './physics';
import { HOLES, STAGE_TEE_XY, cameraFraming, defaultAimAngle } from './course';
import { spawnBall } from './ball';
import { SwingController, positionStance } from './swing';
import { attachPutter } from './putter';
import { HudPanel } from './hud';
import { AimVisuals } from './aimline';
import { AimDial } from './aimDial';
import { RoundController } from './input';
import { makeRoughTexture } from './textures';
import { spawnBackgroundLake, spawnMountains, spawnShoreline, GROUND_HALF_EXTENT } from './backdrop';
import { AudioManager } from './audio';

import './style.css';

// A real, confirmed gap: this file's startup is one long chain of
// top-level awaits (RAPIER's wasm init, audio file loads, the URDF robot
// model fetch, further down) with no try/catch anywhere and no global
// error listener -- so ANY failure partway through (a blocked/failed
// network request, a WebAssembly init failure, a WebGL context creation
// failure, anything) left a user looking at a plain black page with
// zero on-screen indication anything had gone wrong, recoverable only by
// opening DevTools -- not an option in every environment (some are
// locked down, e.g. F12 disabled by policy). Registered here, before any
// of THIS file's own later code (the only code in the startup chain that
// actually does risky work -- RAPIER init, loads, the render loop) gets
// a chance to run, so any failure instead paints a real, readable error
// box directly into the page.
function showFatalError(label: string, detail: string) {
  if (document.getElementById('fatal-error-box')) return; // only show the first one
  const box = document.createElement('div');
  box.id = 'fatal-error-box';
  box.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:99999', 'background:#1a0000', 'color:#ffdede',
    'font-family:monospace', 'font-size:14px', 'line-height:1.5', 'padding:32px',
    'overflow:auto', 'white-space:pre-wrap', 'box-sizing:border-box',
  ].join(';');
  box.innerHTML = `<h1 style="color:#ff6b6b;font-size:20px;margin:0 0 16px">Robo-Putt failed to start</h1>`
    + `<div style="margin-bottom:12px"><b>${label}</b></div>`
    + `<div>${detail.replace(/</g, '&lt;')}</div>`;
  document.body.appendChild(box);
}
window.addEventListener('error', (e) => {
  showFatalError('Uncaught error', e.error?.stack || e.message || String(e));
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason as { stack?: string; message?: string } | undefined;
  showFatalError('Unhandled promise rejection', reason?.stack || reason?.message || String(reason));
});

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
// NeutralToneMapping, not ACESFilmic -- ACES's whole point is a filmic,
// slightly desaturated highlight rolloff for photorealism, which was
// fighting against the bright, saturated, cheerful look this game is
// actually going for (closer to Roblox-style minigolf than a realistic
// render). Neutral keeps HDR highlights from clipping without crushing
// color the same way.
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.2;
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);

// A subtle vignette -- a pure CSS overlay, not a render-pipeline change
// (direct lesson from this same session's earlier bloom pass: a WebGL
// post-processing effect that looked fine in isolation still read as
// "too much" once actually played with, and the fix cost real back-and-
// forth to walk back). This is deliberately restrained -- barely
// darkening the very corners -- so it adds a touch of depth/cinematic
// framing (closer to the game's own promotional art) without fighting
// the bright, cheerful look main.ts's tone-mapping comment (just below)
// already commits to.
const vignette = document.createElement('div');
vignette.id = 'vignette';
vignette.style.cssText = [
  'position:absolute', 'inset:0', 'pointer-events:none', 'z-index:1',
  'background:radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(0,0,0,0.22) 100%)',
].join(';');
app.appendChild(vignette);

// --- scene / sky -------------------------------------------------------
const scene = new THREE.Scene();
// A simple vertical sky gradient (top/bottom color) rather than a flat
// single background color -- PyBullet's background was a solid fill with
// no depth cue at all; even this small gradient reads as "an environment"
// rather than "a color swatch behind the model."
scene.background = makeSkyGradient('#bfe3ff', '#eaf6ff');
// Far distance pushed out from 40 to 85 -- backdrop.ts's mountain ring
// (radius 34-56 from the origin) needs real room to still be visible
// instead of fully fogged into a flat color; near distance (15, up from
// 12) keeps the close-in falloff feeling about the same.
scene.fog = new THREE.Fog(0xdcefff, 15, 85);

// A real (if generic) environment map -- every MeshStandardMaterial in
// this scene has some metalness/roughness, but with nothing to actually
// reflect they just read as flat-lit plastic, no matter how good the
// direct lighting is. A cheap prebaked "room" HDRI-equivalent (baked once
// via PMREM, not sampled live) gives every surface a real sense of
// surroundings -- the putter, the robot's white/orange shell, the water,
// all pick up soft reflected highlights instead of looking like a solid
// flat color under a spotlight.
const pmremGenerator = new THREE.PMREMGenerator(renderer);
scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
pmremGenerator.dispose();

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
controls.enableZoom = true; // scroll / pinch
controls.enablePan = true; // right-drag / two-finger drag
controls.minDistance = 0.2;
controls.maxDistance = 26; // the longest hole (The Finale, a multi-segment ~6.3m par 5) needs real room to zoom out
controls.maxPolarAngle = Math.PI * 0.49; // stop just short of going under the ground plane
controls.update();

// A small, always-present reminder that the camera is fully steerable --
// the default view re-frames each hole (see the RoundController callback
// below), but the player can still freely look around from there.
const cameraHint = document.createElement('div');
cameraHint.id = 'camera-hint';
cameraHint.textContent = 'Drag to orbit · Scroll to zoom · Right-drag to pan';
app.appendChild(cameraHint);

// --- post-processing -------------------------------------------------
// Anti-aliasing only -- no bloom. A direct user request after seeing it
// in practice: bloom's own glow on bright surfaces (the robot's white
// shell especially) read as unwanted extra brightness/glare, not
// "polish" -- removed rather than re-tuned again, since guessing at a
// stylistic look nobody confirmed is exactly what caused this in the
// first place. The renderer's own antialias:true only covers its DIRECT
// render target -- routing through an EffectComposer still needs its own
// AA pass (SMAAPass) once anything is routed through it, so this stays
// even with bloom gone. OutputPass is required last in the chain -- it's
// what actually applies the renderer's own toneMapping/outputColorSpace
// to the composer's result; without it the scene looks washed out/flat,
// silently undoing main.ts's own tone-mapping setup above.
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new SMAAPass());
composer.addPass(new OutputPass());

// --- lighting ------------------------------------------------------
// Two real, dynamic light sources -- a shadow-casting "sun" plus a sky/
// ground ambient fill -- in place of PyBullet's single flat headlamp.
const sun = new THREE.DirectionalLight(0xfff4e0, 3.6);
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

const sky = new THREE.HemisphereLight(0xcfe8ff, 0x4a6a3e, 1.15);
scene.add(sky);

// --- day/night toggle ------------------------------------------------
// Direct user request: a toggle in the top-right corner, available from
// the very start of the game, switching real lighting (not just a color
// filter) -- the same `sun`/`sky` lights and `scene.background`/`fog`
// every hole already renders under, just swapped to a dim, cool-toned
// moonlit profile instead of touching every material in the scene
// individually (which would mean re-deriving a night variant for every
// hole's grass/wall/water/sand material, a much bigger and more
// fragile surface). One real light source change reads as "night"
// everywhere at once, the same way it would outdoors.
const DAY_PROFILE = {
  sunColor: 0xfff4e0, sunIntensity: 3.6,
  skyColor: 0xcfe8ff, groundColor: 0x4a6a3e, skyIntensity: 1.15,
  bgTop: '#bfe3ff', bgBottom: '#eaf6ff',
  fogColor: 0xdcefff, fogNear: 15, fogFar: 85,
  exposure: 1.2,
  envIntensity: 1.0,
};
// A real, confirmed gap fixed here (direct user report: night mode
// "doesn't actually feel like night time"): the ORIGINAL profile only
// ever dimmed the sun/hemisphere lights -- a real change, but every PBR
// material in the scene also picks up constant, fixed-brightness ambient
// light from `scene.environment` (main.ts's own RoomEnvironment PMREM,
// set up once and never touched by day/night at all), so grass/water/
// wood kept reading as fully, evenly lit regardless of how dark the
// "sun" got, confirmed directly from a side-by-side screenshot (the sky
// went convincingly dark, the whole foreground stayed essentially
// daytime-bright). Two real additions beyond the original light-only
// approach: `environmentIntensity` (a genuine Scene-level scalar THREE
// added specifically for this -- scaling the environment map's
// contribution without hand-editing every material's own envMapIntensity,
// the exact "fragile, re-derive it everywhere" trap this file's own
// comment above already avoided for direct lighting) dims that fixed
// ambient way down; and a much shorter fog `far` distance, so the course
// fades into real darkness a real, visible distance out instead of
// staying clearly visible all the way to the far mountains -- night
// should mean "can't see far," not just "slightly dimmer, same visibility."
// Direct user follow-up: the first real-night-feel pass (exposure 0.4,
// envIntensity 0.12) swung too far the other way -- "don't make dark mode
// too dark." Brightened across the board (exposure/envIntensity/
// sunIntensity/skyIntensity all up, fog pushed further out so the course
// isn't swallowed a few meters out) while keeping every one of these
// still clearly, meaningfully darker than DAY_PROFILE's own values --
// still unmistakably night, just not near-unplayable-dark.
const NIGHT_PROFILE = {
  sunColor: 0xaac4ff, sunIntensity: 0.55,
  skyColor: 0x202d58, groundColor: 0x16281c, skyIntensity: 0.22,
  bgTop: '#0a1430', bgBottom: '#1c2a4a',
  fogColor: 0x101c34, fogNear: 7, fogFar: 42,
  exposure: 0.65,
  envIntensity: 0.25,
};

function applyDayNight(isNight: boolean) {
  const p = isNight ? NIGHT_PROFILE : DAY_PROFILE;
  sun.color.setHex(p.sunColor);
  sun.intensity = p.sunIntensity;
  sky.color.setHex(p.skyColor);
  sky.groundColor.setHex(p.groundColor);
  sky.intensity = p.skyIntensity;
  scene.background = makeSkyGradient(p.bgTop, p.bgBottom);
  const fog = scene.fog as THREE.Fog;
  fog.color.setHex(p.fogColor);
  fog.near = p.fogNear;
  fog.far = p.fogFar;
  renderer.toneMappingExposure = p.exposure;
  scene.environmentIntensity = p.envIntensity;
}

const SUN_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#ffb84d" stroke-width="2" stroke-linecap="round">
  <circle cx="12" cy="12" r="4.5" fill="#ffcf6b" stroke="none" />
  <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
</svg>`;
const MOON_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="#cfd8f5" stroke="none">
  <path d="M20.2 14.6A8.6 8.6 0 1 1 9.4 3.8a7 7 0 0 0 10.8 10.8Z" />
</svg>`;

const NIGHT_MODE_KEY = 'robo-putt-night-mode';
let isNight = false;
try {
  isNight = localStorage.getItem(NIGHT_MODE_KEY) === '1';
} catch {
  // localStorage can throw in some embedded/privacy contexts -- day mode
  // is a perfectly fine default to just fall back to silently.
}

const nightToggle = document.createElement('button');
nightToggle.id = 'night-toggle';
nightToggle.type = 'button';
function refreshNightToggle() {
  nightToggle.innerHTML = isNight ? MOON_ICON_SVG : SUN_ICON_SVG;
  nightToggle.setAttribute('aria-label', isNight ? 'Switch to day' : 'Switch to night');
  nightToggle.title = isNight ? 'Switch to day' : 'Switch to night';
}
nightToggle.addEventListener('click', () => {
  isNight = !isNight;
  applyDayNight(isNight);
  refreshNightToggle();
  try {
    localStorage.setItem(NIGHT_MODE_KEY, isNight ? '1' : '0');
  } catch {
    // Same as the read above -- losing the preference across reloads
    // isn't worth surfacing an error over.
  }
});
refreshNightToggle();
app.appendChild(nightToggle);
applyDayNight(isNight);

// --- instructions sidebar ----------------------------------------------
// Direct user request: an in-game "how do I play this" reference a
// player can open themselves, instead of everything living only in a
// README they'd never see. A plain slide-out panel (same "just DOM/CSS
// over the canvas" approach every other HUD piece in this project
// already uses, see hud.ts's own module comment) rather than a new
// overlay/modal system -- one more toggleable button next to the
// existing night toggle, nothing structurally new.
const HELP_ICON_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="#f0f0eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="9.5" />
  <path d="M9.3 9.2a2.7 2.7 0 1 1 3.9 2.4c-.9.5-1.2 1-1.2 1.9" />
  <circle cx="12" cy="17" r="0.1" fill="#f0f0eb" />
</svg>`;

const helpToggle = document.createElement('button');
helpToggle.id = 'help-toggle';
helpToggle.type = 'button';
helpToggle.innerHTML = HELP_ICON_SVG;
helpToggle.setAttribute('aria-label', 'How to play');
helpToggle.title = 'How to play';
app.appendChild(helpToggle);

const helpPanel = document.createElement('div');
helpPanel.id = 'help-panel';
helpPanel.innerHTML = `
  <h2>How to Play</h2>
  <h3>Aiming</h3>
  <p>Left/Right arrows (or drag the dial) to aim, Enter/Space to confirm.</p>
  <h3>Power</h3>
  <p>Up/Down arrows to set power, Enter/Space to putt. Backspace goes back to re-aim if you change your mind.</p>
  <h3>Steady the putter</h3>
  <p>A needle sweeps a bar right before the shot fires -- lock it (Enter/Space) inside the green zone for a clean hit. Miss the zone and the shot drifts a little; the sweep also times out on its own if you wait too long. Backspace here goes back to power, as long as the needle hasn't locked in yet.</p>
  <h3>Camera</h3>
  <p>Drag to orbit, scroll to zoom, right-drag to pan -- free to look around any time.</p>
  <h3>Hazards</h3>
  <p><strong>Sand</strong> drags your ball hard, especially right as you enter or try to escape it -- a bigger trap bites harder. <strong>Windmills</strong> and <strong>gates</strong> rotate/rise on their own timer -- watch for the gap. <strong>Ramps</strong> launch the ball if you're carrying enough speed.</p>
  <h3>Other</h3>
  <p>M mutes/unmutes. The sun/moon button toggles day and night. Up to 10 strokes per hole before the round moves on.</p>
`;
app.appendChild(helpPanel);

function setHelpOpen(open: boolean) {
  helpPanel.classList.toggle('open', open);
  helpToggle.setAttribute('aria-expanded', String(open));
}
helpToggle.addEventListener('click', () => setHelpOpen(!helpPanel.classList.contains('open')));
setHelpOpen(false);

// --- ground -- a darker, clumpier "rough" (see textures.ts), replacing
// the earlier flat fill, mirroring generate_textures.py's rough_grass.png
// as the always-present backdrop distinct from each hole's own fairway.
const groundMaterial = new THREE.MeshStandardMaterial({
  map: makeRoughTexture(),
  roughness: 0.95,
  metalness: 0.0,
});
const ground = new THREE.Mesh(new THREE.PlaneGeometry(GROUND_HALF_EXTENT * 2, GROUND_HALF_EXTENT * 2), groundMaterial);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// The wider environment -- a lake surrounding the whole course (masked by
// `ground` above within its own footprint, visible past its edge), a real
// shoreline cliff bridging that edge down to the lake (fixing "water on
// top of grass" at the whole-course scale -- see backdrop.ts's own
// comment), and a ring of distant mountains beyond that. Built once here,
// not per-hole -- unlike course.ts's own per-hole water hazard, this sits
// far outside the playable area and never needs rebuilding.
const backgroundLake = spawnBackgroundLake(scene);
const backgroundLakeMaterial = backgroundLake.material as THREE.ShaderMaterial;
spawnShoreline(scene);
spawnMountains(scene);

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

// --- physics + the ball -------------------------------------------
// Course building for all 6 holes (and tearing down between them) is
// owned by input.ts's RoundController now (M6) -- it builds hole 1 itself
// in its constructor below, so main.ts only needs physics + the ball.
await initPhysics();
const world = createWorld();
const ball = spawnBall(world, scene, STAGE_TEE_XY[0], STAGE_TEE_XY[1]);

// Sound effects -- see audio.ts's own comment on why these are the
// actual recovered .wav bytes, not resynthesized. AudioContext itself is
// legal to construct without a user gesture; it just starts 'suspended'
// until one (input.ts's title-screen confirm calls audio.resume()).
const audio = new AudioManager();
await audio.loadAll();

// Robot loaded via awaited loadAsync (not the M1-M3 fire-and-forget
// .load(cb)) so everything below -- HUD, aim visuals, the round
// controller -- can assume it's fully ready, no null-checking needed at
// every call site the way `swingController: SwingController | null` used
// to require.
let robot: URDFRobot;
try {
  // import.meta.env.BASE_URL, not a hardcoded '/' -- see audio.ts's own
  // comment on why a root-absolute path 404s under GitHub Pages' real
  // project-site subpath even though it resolves fine locally. URDFLoader
  // resolves every mesh path INSIDE model.urdf relative to this same
  // fetched URL, so fixing just this one call site is enough -- nothing
  // inside the URDF itself needs touching.
  robot = await urdfLoader.loadAsync(`${import.meta.env.BASE_URL}models/kuka_iiwa/model.urdf`);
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
// Face hole 1's own tee heading by default before the player has touched
// anything -- input.ts's RoundController re-does this live every
// aim-phase frame; this is just so the very first rendered frame already
// matches that default instead of momentarily showing the raw bake
// orientation. NOT aimed at the cup (see coursePath.ts's defaultAimAngle
// for why) -- direct user request that the robot's starting facing never
// gives away the hole's true direction on its own.
const defaultAngle = defaultAimAngle(HOLES[0]);
positionStance(robot, STAGE_TEE_XY[0], STAGE_TEE_XY[1], [Math.cos(defaultAngle), Math.sin(defaultAngle)]);

const hud = new HudPanel(app);
const aimVisuals = new AimVisuals(scene);
const aimDial = new AimDial(app);
// Re-frame the camera + orbit target to fit whichever hole is now active
// -- called once at construction and again after every hole transition.
// Without this the camera stayed frozen on hole 1's framing all round,
// which made every later hole hard to even look at properly (on top of a
// separate, now-fixed geometry bug -- see geometry.ts's yawQuaternion --
// that had actually misoriented every angled hole's fairway/walls).
const round = new RoundController(world, scene, robot, ball, swing, hud, aimVisuals, aimDial, audio, (hole, built) => {
  const frame = cameraFraming(hole, built.teeXY);
  camera.position.set(...frame.position);
  controls.target.set(...frame.target);
  controls.update();
});

(window as unknown as { __debugScene: THREE.Scene; __debugCamera: THREE.Camera; __debugTHREE: typeof THREE }).__debugScene = scene;
(window as unknown as { __debugScene: THREE.Scene; __debugCamera: THREE.Camera; __debugTHREE: typeof THREE }).__debugCamera = camera;
(window as unknown as { __debugScene: THREE.Scene; __debugCamera: THREE.Camera; __debugTHREE: typeof THREE }).__debugTHREE = THREE;

// --- resize + render loop --------------------------------------------
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
});

let lastTime = performance.now();
let lastWallBankTime = 0;
const WALL_BANK_COOLDOWN = 0.15; // seconds -- a ball grazing along a wall can generate several
                                   // collision-start events in quick succession; one sound per graze, not a machine gun

function animate() {
  requestAnimationFrame(animate);
  const now = performance.now();
  const delta = Math.min((now - lastTime) / 1000, 0.25); // cap so a tab coming back from
                                                            // background doesn't dump a huge
                                                            // accumulated delta into stepWorld
  lastTime = now;
  stepWorld(world, delta);
  syncMeshes();

  // A real bank sound on actual wall/obstacle contact, not on the ball's
  // routine (silent) contact with the fairway it's already rolling on --
  // gated on the ball still having real speed, since a *reset* ball
  // (hole transition, out-of-bounds) also generates a fresh collision-
  // start against the fairway the instant it's placed, at zero velocity;
  // a ball actually cannoning off something mid-roll always has real speed.
  const ballSpeedNow = ball.body.linvel();
  const ballSpeedMag = Math.hypot(ballSpeedNow.x, ballSpeedNow.z);
  if (ballSpeedMag > 0.15 && now - lastWallBankTime > WALL_BANK_COOLDOWN * 1000) {
    drainCollisionStarts((h1, h2) => {
      if (h1 === ball.collider.handle || h2 === ball.collider.handle) {
        audio.play('wallBank');
        lastWallBankTime = now;
      }
    });
  } else {
    drainCollisionStarts(() => {}); // still drain -- an un-drained queue just grows every step
  }

  round.update(delta);
  backgroundLakeMaterial.uniforms.uTime.value += delta;

  controls.update();
  composer.render();
}
animate();

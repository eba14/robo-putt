/**
 * The fixed, once-only environmental backdrop -- a big lake surrounding
 * the whole course and a ring of distant low-poly mountains beyond it.
 * Direct response to a specific ask: not "more of a hazard on one hole,"
 * but the whole *setting* reading as a real place (a golf course by a
 * lake, mountains on the horizon) the way Roblox's Super Golf does,
 * rather than a lane floating in an empty green plane. Built once in
 * main.ts at scene setup, not per-hole -- unlike course.ts's own
 * water-hole hazard (a small, tightly height-budgeted patch right next to
 * the fairway, see hazards.ts), this sits far outside the whole playable
 * area and never needs to be torn down/rebuilt.
 */
import * as THREE from 'three';
import { makeWaterMaterial } from './hazards';

function mulberry32(seed: number) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Muted, progressively hazier blue-purples further out -- cheap
// atmospheric-perspective stand-in (no real fog-on-material shader
// needed): distant real mountains read lighter/bluer than near ones
// simply because of the air between you and them.
const MOUNTAIN_COLORS = [0x5b6a86, 0x6f7d99, 0x8493ad];
const SNOW_CAP_COLOR = 0xf0f4f8;

/** A big water plane sitting just below the always-present rough ground
 * plane (main.ts's `ground`, 40x40 centered on the origin) -- the ground
 * masks it everywhere within its own footprint, so the lake only becomes
 * visible past the ground's edge, reading as "the course sits on a rise,
 * surrounded by water" without needing any ring/annulus geometry. */
export function spawnBackgroundLake(scene: THREE.Scene): THREE.Mesh {
  const size = 220;
  // Real segments (not a 1x1 plane) so makeWaterMaterial's vertex
  // displacement has something to actually move -- same reasoning as
  // hazards.ts's own water, just coarser here since this is seen from
  // much further away (fewer segments needed for the waves to still read).
  const geometry = new THREE.PlaneGeometry(size, size, 96, 96);
  // A visibly bigger, more dramatic chop than the in-hole hazard water --
  // safe here specifically because there's no nearby fairway surface a
  // few millimeters above it to z-fight against (see makeWaterMaterial's
  // own comment on why the in-hole version has to stay so subtle).
  const material = makeWaterMaterial(24);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -0.05;
  scene.add(mesh);
  return mesh;
}

/** A ring of large, low-poly cone "mountains" well beyond the play area
 * and the lake's own near shore -- always in view at the horizon
 * regardless of which hole/camera angle is active, since it fully
 * encircles the origin rather than sitting in one fixed direction. */
export function spawnMountains(scene: THREE.Scene) {
  const rand = mulberry32(1234);
  const materials = MOUNTAIN_COLORS.map((color) => new THREE.MeshStandardMaterial({ color, roughness: 1, fog: true }));
  const snowMaterial = new THREE.MeshStandardMaterial({ color: SNOW_CAP_COLOR, roughness: 0.9 });

  const count = 28;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + (rand() - 0.5) * 0.2;
    const radius = 34 + rand() * 22;
    const height = 10 + rand() * 16;
    const baseRadius = height * (0.55 + rand() * 0.25);
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;

    const material = materials[Math.floor((radius - 34) / 22 * materials.length) % materials.length];
    const peak = new THREE.Mesh(new THREE.ConeGeometry(baseRadius, height, 5), material);
    peak.position.set(x, height / 2 - 0.5, z);
    peak.rotation.y = rand() * Math.PI;
    scene.add(peak);

    // A small white cap on the taller peaks only -- cheap "snow line"
    // read without any real per-peak height-based shader.
    if (height > 18) {
      const cap = new THREE.Mesh(new THREE.ConeGeometry(baseRadius * 0.35, height * 0.3, 5), snowMaterial);
      cap.position.set(x, height * 0.86 - 0.5, z);
      cap.rotation.y = peak.rotation.y;
      scene.add(cap);
    }
  }
}

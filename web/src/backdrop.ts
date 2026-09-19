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
import { makeWaterMaterial, buildSlopeGrid, CLIFF_MATERIAL } from './hazards';
import type { CleanupHandle } from './geometry';

// Half-extent of main.ts's rough ground plane (a 40x40 THREE.PlaneGeometry
// centered on the origin) -- shared here, not re-derived, so the
// shoreline's inner edge always lines up exactly with the ground's real
// boundary regardless of which file changes first.
export const GROUND_HALF_EXTENT = 20;
// How far below the ground plane the background lake actually sits --
// confirmed directly (a real screenshot, not assumed) that the original
// -0.05 was such a small drop it was visually indistinguishable from the
// ground plane just ending -- "water painted on top of grass" at the
// whole-course scale, the identical complaint the per-hole water mounds
// already fixed at a smaller scale. This is purely decorative geometry
// far outside every hole's own playable footprint, so there's no
// gameplay reason to keep it small the way the per-hole water budget had
// to stay tight against FAIRWAY_TOP_Y.
export const LAKE_Y = -0.6;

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

/** A big water plane sitting well below the always-present rough ground
 * plane (main.ts's `ground`, 40x40 centered on the origin) -- the ground
 * masks it everywhere within its own footprint, so the lake only becomes
 * visible past the ground's edge. spawnShoreline (below) is what actually
 * bridges that edge now -- without it, this alone still reads as "the
 * grass just ends and water begins," the same flat-edge problem the
 * per-hole water mounds exist to fix, just uncorrected at this larger
 * scale until now. */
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
  mesh.position.y = LAKE_Y;
  scene.add(mesh);
  return mesh;
}

/**
 * A real shoreline cliff around the ground plane's own perimeter,
 * sloping from ground level down to the lake -- direct fix for "water on
 * top of grass," confirmed the same way the per-hole water mound's fix
 * was: a flat edge with zero height transition reads as a seam, not a
 * coast, at any scale. Reuses hazards.ts's exact same curved slope-grid
 * technique (buildSlopeGrid) that already solved this for individual
 * water holes, just walked around a square instead of a lane's sides --
 * four edge strips plus four corner wedges (a degenerate top edge
 * fanning out to each edge strip's own outer corner) so the ring closes
 * with no gap. Built once in main.ts alongside the lake/mountains, never
 * torn down.
 */
export function spawnShoreline(scene: THREE.Scene): void {
  const handles: CleanupHandle[] = []; // discarded -- this geometry lives for the whole session, nothing ever tears it down
  const g = GROUND_HALF_EXTENT;
  const topY = 0;
  const botY = LAKE_Y;
  const EDGE_STEPS = 24;

  // A genuinely VERTICAL cliff wall, not a gentle outward slope -- a real
  // measured finding, not a guess: the first version sloped outward by a
  // few meters (the same technique the per-hole water mound uses, which
  // works fine there), but confirmed directly via a screenshot that at
  // the whole-course scale it was invisible from every normal hole-
  // framing camera angle. The reason is geometric, not a rendering bug --
  // a near-horizontal slope's height in *screen space* shrinks with the
  // SINE of the camera's (typically shallow) elevation angle, so at a
  // grazing view it foreshortens to a few pixels regardless of its real
  // width. A vertical wall's screen-space height instead shrinks with the
  // COSINE of that same angle -- far more forgiving at any oblique
  // viewing angle short of looking straight down, and it never vanishes
  // the way a shallow ramp does. Simpler too: adjacent walls share an
  // exact vertical edge at each corner, so no separate corner-wedge
  // geometry is needed at all.
  const NE: [number, number] = [g, g];
  const SE: [number, number] = [g, -g];
  const SW: [number, number] = [-g, -g];
  const NW: [number, number] = [-g, g];

  buildSlopeGrid(scene, handles, NE, SE, topY, NE, SE, botY, EDGE_STEPS, CLIFF_MATERIAL); // +x wall
  buildSlopeGrid(scene, handles, SE, SW, topY, SE, SW, botY, EDGE_STEPS, CLIFF_MATERIAL); // -z wall
  buildSlopeGrid(scene, handles, SW, NW, topY, SW, NW, botY, EDGE_STEPS, CLIFF_MATERIAL); // -x wall
  buildSlopeGrid(scene, handles, NW, NE, topY, NW, NE, botY, EDGE_STEPS, CLIFF_MATERIAL); // +z wall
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

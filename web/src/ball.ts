/**
 * The golf ball -- spawning, sink detection, speed helper. Ports
 * robo_putt/ball.py's spawn_ball/is_sunk/ball_speed/distance_xy.
 *
 * Physics constants below are Rapier-specific, re-measured empirically
 * against Rapier's own solver (scripts/calibrate-ball.mjs) rather than
 * copied from ball.py's Bullet-tuned values -- confirmed directly (not
 * assumed) that Bullet and Rapier resolve contacts differently enough
 * that the same numbers don't transfer: Bullet has a distinct
 * rollingFriction parameter doing a lot of the deceleration work at a
 * gentle 0.12 linearDamping; Rapier has no equivalent, so a real rolling
 * sphere barely decelerates from friction alone once it's rolling
 * without slipping (physically correct, just not a *playable putt*).
 * linearDamping=1.5 is what actually reproduces a "gentle putt, stops in
 * a few meters" feel here -- found via calibrate-ball.mjs's sweep
 * (0.4 -> travels 10+m and never stops within 12s; 1.5 -> a sane
 * 0.3-3.3m range across realistic launch speeds), same empirical
 * methodology ball.py's own docstring describes for its numbers, just
 * pointed at this engine instead. Verified: distance scales with launch
 * speed, a wall gives a real rebound that scales with impact force
 * (not "dead" against it), and a hole placed at a measured stop point
 * actually registers as sunk -- see calibrate-ball.mjs's own output.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { trackBody } from './physics';
import { BALL_RADIUS, BALL_SPAWN_Y } from './coursePath';
import type { WindZone } from './hazards';

export const BALL_FRICTION = 0.3;
export const BALL_RESTITUTION = 0.7;
export const BALL_LINEAR_DAMPING = 1.5;

const BALL_MATERIAL = new THREE.MeshStandardMaterial({ color: 0xf4f4f0, roughness: 0.35, metalness: 0.05 });

export interface Ball {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: THREE.Mesh;
}

export function spawnBall(world: RAPIER.World, scene: THREE.Scene, x: number, z: number): Ball {
  const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(x, BALL_SPAWN_Y, z)
    .setLinearDamping(BALL_LINEAR_DAMPING)
    .setCcdEnabled(true); // a fast launch shouldn't tunnel through a thin wall between physics steps
  const body = world.createRigidBody(bodyDesc);

  const colliderDesc = RAPIER.ColliderDesc.ball(BALL_RADIUS)
    .setFriction(BALL_FRICTION)
    .setRestitution(BALL_RESTITUTION)
    .setDensity(1.2) // ~a real golf ball's density relative to its size; mass itself isn't tuned against anything
    .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS); // feeds main.ts's wall-bank sound trigger

  const collider = world.createCollider(colliderDesc, body);

  const mesh = new THREE.Mesh(new THREE.SphereGeometry(BALL_RADIUS, 24, 16), BALL_MATERIAL);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);
  trackBody(body, mesh);

  return { body, collider, mesh };
}

export function ballSpeed(body: RAPIER.RigidBody): number {
  const v = body.linvel();
  return Math.hypot(v.x, v.z);
}

export function distanceXY(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

/** Shortest distance from (px, pz) to the line SEGMENT (ax,az)-(bx,bz) --
 * not the distance to the infinite line, and not just the two endpoints:
 * the closest point can be anywhere along the segment, found by clamping
 * the projection parameter t to [0, 1]. */
function distanceToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-12) return distanceXY(px, pz, ax, az); // a-b degenerate to a point
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  return distanceXY(px, pz, ax + dx * t, az + dz * t);
}

/** Direct port of ball.py's is_sunk -- same generous speedLimit=1.5
 * reasoning (a moderate-speed crossing sinks immediately, a ball still
 * screaming through at full launch speed skips over it). ballXZ is the
 * ball's (x, z) position; holeXY is the hole's stored (x, y) layout
 * coordinate, which maps onto the same (x, z) ground plane -- see
 * course.ts's module docstring.
 *
 * A real, confirmed bug fixed here: this used to check only the ball's
 * position at the moment of the call -- but input.ts calls it once per
 * RENDERED frame, while physics can advance up to 8 substeps
 * (physics.ts's MAX_STEPS_PER_FRAME) within that single frame. A ball
 * could geometrically cross straight through the cup's radius mid-frame
 * and already be past it by the time this ran, and would never register
 * as sunk regardless of speed -- more likely under real frame drops
 * (confirmed happening this session under background load), exactly when
 * an obviously-should-have-sunk slow putt is most likely to be missed.
 * `prevBallX`/`prevBallZ` (the ball's position at the END of the
 * previous frame, tracked by input.ts) let this check the whole segment
 * the ball actually traveled this frame against the cup, not just its
 * final resting point -- optional and defaulting to the old
 * endpoint-only behavior so every existing call site/test still works
 * unchanged. */
export function isSunk(
  ballX: number,
  ballZ: number,
  holeXY: [number, number],
  holeRadius: number,
  speed: number,
  speedLimit = 1.5,
  prevBallX?: number,
  prevBallZ?: number,
): boolean {
  if (speed >= speedLimit) return false;
  const distance =
    prevBallX !== undefined && prevBallZ !== undefined
      ? distanceToSegment(holeXY[0], holeXY[1], prevBallX, prevBallZ, ballX, ballZ)
      : distanceXY(ballX, ballZ, holeXY[0], holeXY[1]);
  return distance < holeRadius;
}

// --- sand (M6) --------------------------------------------------------
// Direct user feedback: the original ongoing friction/damping bump alone
// (ported from ball.py's apply_sand_effect, just rescaled for this
// engine's higher baseline damping) reads as "the ball rolls a bit
// slower," not "the ball just plowed into sand" -- a real bunker's own
// loose surface absorbs a real CHUNK of the ball's momentum the instant
// it arrives, on top of dragging out whatever's left afterward. Two
// separate effects now, not one:
//  1. An immediate one-time velocity CUT exactly on entry (edge-
//     triggered, same pattern as before) -- the "thud" moment, scaled by
//     how fast the ball was actually going (a slow trickle into the trap
//     only loses a little more roll-out, a hard-hit shot loses a real,
//     visible chunk of its speed right at the edge, not a smooth fade).
//  2. A stronger ongoing friction/damping than before for whatever
//     speed remains, so a ball that still has some momentum left after
//     the entry cut keeps bleeding speed fast rather than gliding across
//     the trap on residual damping alone.
const SAND_FRICTION = 0.8;
const SAND_LINEAR_DAMPING = 12;
// Entry speed cut: higher incoming speed loses a bigger fraction (a slow
// trickle barely notices the cut; a hard-hit shot loses close to half its
// speed outright), capped so it's never a near-total stop regardless of
// how fast the ball was going -- the ongoing drag above still has real
// work left to do afterward, this is just the initial "hit" of arriving.
const SAND_ENTRY_SPEED_FOR_MAX_CUT = 3.0; // m/s -- speed at which the cut saturates
const SAND_ENTRY_MIN_CUT = 0.15; // fraction lost even at a near-stationary entry
const SAND_ENTRY_MAX_CUT = 0.5; // fraction lost at/above SAND_ENTRY_SPEED_FOR_MAX_CUT
// Direct user request: traps now vary in real radius per hole (a small
// precision pit vs. a big sweeping bunker), and the physics should feel
// that difference, not just look it -- a bigger trap is deeper/looser
// sand in real mini golf, not just a wider patch of the same stuff.
// REFERENCE_RADIUS is the roster's own rough "typical" trap size (most
// sit near here); sizeFactor scales every severity knob around 1.0 at
// that reference, clamped so a tiny trap never becomes a non-event and a
// big one never becomes an outright wall.
const SAND_REFERENCE_RADIUS = 0.15;
const SAND_SIZE_FACTOR_MIN = 0.7;
const SAND_SIZE_FACTOR_MAX = 1.5;
// Direct user request: "it should always make the ball still the moment
// that it leaves the sand...unless if the user didnt put too much
// pressure on it" -- i.e. the DEFAULT read on exiting a trap should be
// "the sand basically arrested it right at the edge," not "it pops back
// out at full speed under ordinary friction again." A real exit cut,
// shaped the OPPOSITE way from the entry one above: LOW exit speed (the
// trap had already bled off most of a soft/moderate putt) gets cut hard,
// close to a full stop; HIGH exit speed (a real, powerful hit that
// punched all the way through) keeps most of what it had left, since
// that's the explicit exception the user described. Applied once,
// edge-triggered on the same wasInSand/isInSand transition the friction/
// damping reset already uses, right before that reset -- so the ongoing
// sand drag has already done its work by this point, this is just the
// final "did it actually have enough left to escape clean" check.
const SAND_EXIT_SPEED_FOR_MIN_CUT = 2.0; // m/s -- a hit at/above this speed is "too much pressure" to arrest
const SAND_EXIT_MAX_CUT = 0.92; // fraction lost at a near-stationary exit -- reads as "stopped"
const SAND_EXIT_MIN_CUT = 0.05; // fraction lost at/above SAND_EXIT_SPEED_FOR_MIN_CUT -- barely touched

export function applySandEffect(
  ball: Ball,
  ballX: number,
  ballZ: number,
  hazardZones: { center: [number, number]; radius: number }[],
  wasInSand: boolean,
): boolean {
  const zone = hazardZones.find((z) => distanceXY(ballX, ballZ, z.center[0], z.center[1]) < z.radius);
  const isInSand = zone !== undefined;
  if (isInSand && !wasInSand) {
    const sizeFactor = Math.max(SAND_SIZE_FACTOR_MIN, Math.min(SAND_SIZE_FACTOR_MAX, zone.radius / SAND_REFERENCE_RADIUS));
    ball.collider.setFriction(Math.min(0.95, SAND_FRICTION * sizeFactor));
    ball.body.setLinearDamping(SAND_LINEAR_DAMPING * sizeFactor);
    const v = ball.body.linvel();
    const speed = Math.hypot(v.x, v.z);
    const t = Math.max(0, Math.min(1, speed / SAND_ENTRY_SPEED_FOR_MAX_CUT));
    const baseCutFraction = SAND_ENTRY_MIN_CUT + (SAND_ENTRY_MAX_CUT - SAND_ENTRY_MIN_CUT) * t;
    const cutFraction = Math.min(0.75, baseCutFraction * sizeFactor);
    ball.body.setLinvel({ x: v.x * (1 - cutFraction), y: v.y, z: v.z * (1 - cutFraction) }, true);
  } else if (wasInSand && !isInSand) {
    const v = ball.body.linvel();
    const speed = Math.hypot(v.x, v.z);
    const t = Math.max(0, Math.min(1, speed / SAND_EXIT_SPEED_FOR_MIN_CUT));
    const exitCutFraction = SAND_EXIT_MAX_CUT - (SAND_EXIT_MAX_CUT - SAND_EXIT_MIN_CUT) * t;
    ball.body.setLinvel({ x: v.x * (1 - exitCutFraction), y: v.y, z: v.z * (1 - exitCutFraction) }, true);
    ball.collider.setFriction(BALL_FRICTION);
    ball.body.setLinearDamping(BALL_LINEAR_DAMPING);
  }
  return isInSand;
}

/** A real, continuous sideways push while the ball sits inside a wind
 * zone -- direct user request, "especially for a hole like Balancing
 * Act." Called every settling frame (input.ts's updateSettling), same
 * spot/same "live per-step position check against a collider-less zone"
 * pattern applySandEffect already established -- unlike sand, there's no
 * entry/exit transition here, just a steady nudge for as long as the
 * ball is inside. Applied as a velocity increment scaled by `dt`, not an
 * instant impulse, so it reads as a current of air gradually curving the
 * shot rather than a single jolt -- confirmed safe against
 * tests/physics/trajectoryAudit.test.ts's own single-step spike
 * detector: at TIMESTEP=1/240 even DEFAULT_WIND_STRENGTH's full
 * magnitude is a few thousandths of a m/s per step, nowhere near that
 * audit's own sane-change threshold. */
/** 'rectangle' only -- a real rotated-rectangle containment check,
 * projecting the ball's offset from center onto the zone's own forward/
 * perp axes (same `angle` convention every other oriented piece in this
 * codebase already uses) rather than a generic rotation-matrix transform,
 * so this stays obviously consistent with how course.ts/hazards.ts
 * already orient everything else. */
function isInsideRectWindZone(ballX: number, ballZ: number, zone: WindZone): boolean {
  const dx = ballX - zone.center[0];
  const dz = ballZ - zone.center[1];
  const forward: [number, number] = [Math.cos(zone.angle), Math.sin(zone.angle)];
  const perp: [number, number] = [-Math.sin(zone.angle), Math.cos(zone.angle)];
  const along = dx * forward[0] + dz * forward[1];
  const across = dx * perp[0] + dz * perp[1];
  return Math.abs(along) <= zone.halfLength && Math.abs(across) <= zone.halfWidth;
}

export function applyWindEffect(ball: Ball, ballX: number, ballZ: number, windZones: WindZone[], dt: number): void {
  const zone = windZones.find((z) => (
    z.shape === 'rectangle'
      ? isInsideRectWindZone(ballX, ballZ, z)
      : distanceXY(ballX, ballZ, z.center[0], z.center[1]) < z.radius
  ));
  if (!zone) return;
  const v = ball.body.linvel();
  ball.body.setLinvel(
    { x: v.x + zone.direction[0] * zone.strength * dt, y: v.y, z: v.z + zone.direction[1] * zone.strength * dt },
    true,
  );
}

// --- power -> launch speed (M4) ----------------------------------------
// Same design as ball.py: distance (not speed) is linear in power, since
// distance is what the player actually perceives/controls for and speed-
// to-distance isn't linear once damping is involved -- speed is derived
// from the target distance via piecewise-linear interpolation over a
// measured table. This table is freshly measured against Rapier's own
// solver (scripts/calibrate-ball.mjs's sweep), NOT copied from ball.py's
// Bullet-calibrated numbers -- confirmed elsewhere in this project that
// the two engines' damping models don't transfer.
// Extended beyond the original 0.15-5.0 m/s sweep (which capped max power
// at 2.36m -- an artificial ceiling that was strictly below even that
// same sweep's own top measured entry, 3.30m at 5.0 m/s, and well short
// of several holes' real straight-line distances) -- direct user feedback
// that max power couldn't reach a full-strength putt's worth of distance.
// Re-measured (not guessed) via scripts/calibrate-ball.mjs's own sweep
// pattern, extended out to 8.0 m/s.
const _SPEED_TO_DISTANCE: [number, number][] = [
  [0.15, 0.0649], [0.25, 0.1283], [0.4, 0.2249], [0.6, 0.3554], [0.8, 0.4869],
  [1.0, 0.6191], [1.3, 0.8186], [1.6, 1.0186], [2.0, 1.286], [2.4, 1.5539],
  [2.8, 1.8222], [3.2, 2.0907], [3.6, 2.3592], [4.0, 2.6275], [4.5, 2.9632], [5.0, 3.2988],
  [5.5, 3.6343], [6.0, 3.97], [6.5, 4.3056], [7.0, 4.6412], [7.5, 4.9766], [8.0, 5.3121],
];

// The floor/ceiling of the table above -- 0.15 m/s rolls ~0.065m (a
// genuinely gentle tap), 8.0 m/s rolls ~5.31m (comfortably one-putts the
// shorter/par-3 holes; the longer par-4/par-5 holes stay legitimately
// multi-stroke by design, matching their own par values). Derived from
// the table's own top measured entry, not a separate guessed constant --
// the earlier version's _MAX_DISTANCE was a hardcoded 2.3592 that didn't
// even match the table it was supposedly summarizing.
const _MIN_DISTANCE = _SPEED_TO_DISTANCE[0][1];
const _MAX_DISTANCE = _SPEED_TO_DISTANCE[_SPEED_TO_DISTANCE.length - 1][1];

function distanceToSpeed(targetDistance: number): number {
  const table = _SPEED_TO_DISTANCE;
  if (targetDistance <= table[0][1]) return table[0][0];
  if (targetDistance >= table[table.length - 1][1]) return table[table.length - 1][0];
  for (let i = 0; i < table.length - 1; i++) {
    const [v0, d0] = table[i];
    const [v1, d1] = table[i + 1];
    if (targetDistance >= d0 && targetDistance <= d1) {
      const t = (targetDistance - d0) / (d1 - d0);
      return v0 + t * (v1 - v0);
    }
  }
  return table[table.length - 1][0]; // unreachable given the bounds checks above
}

export function powerToDistance(power: number): number {
  power = Math.max(0, Math.min(1, power));
  return _MIN_DISTANCE + power * (_MAX_DISTANCE - _MIN_DISTANCE);
}

export function powerToSpeed(power: number): number {
  return distanceToSpeed(powerToDistance(power));
}

/** Direct port of ball.py's power_color -- green (soft) -> yellow (medium)
 * -> red (max power), so the indicator communicates "how hard" at a
 * glance. Returns a THREE.Color, usable directly as a line/material color. */
export function powerColor(power: number): THREE.Color {
  let r: number, g: number, b: number;
  if (power < 0.5) {
    const t = power / 0.5;
    r = 0.2 + 0.8 * t;
    g = 0.75;
    b = 0.2;
  } else {
    const t = (power - 0.5) / 0.5;
    r = 1.0;
    g = 0.75 - 0.6 * t;
    b = 0.2 - 0.05 * t;
  }
  return new THREE.Color(r, g, b);
}

// --- sink animation (M4) -------------------------------------------
// Direct port of ball.py's animate_ball_sink: eases to the cup center
// over the first half, then accelerates downward (t^2) the second half,
// instead of freezing in place the instant isSunk triggers. Overrides the
// ball's position directly each frame (same as Python's
// resetBasePositionAndOrientation on a still-dynamic body) rather than
// changing its body type -- zeroing velocity first so physics doesn't
// fight the override.
const SINK_DURATION = 0.55; // seconds, real-time-equivalent of animate_ball_sink's steps=40 at dt=1/240 (~0.17s)
                              // felt too quick once actually watched playing -- lengthened for a clearer beat
const SINK_DROP_DEPTH = -0.12;

export function sinkBall(ball: Ball, holeXY: [number, number], onDone: () => void) {
  const start = ball.body.translation();
  const startPos: [number, number, number] = [start.x, start.y, start.z];
  ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);

  let elapsed = 0;
  let lastTime = performance.now();

  function step() {
    const now = performance.now();
    elapsed += (now - lastTime) / 1000;
    lastTime = now;
    const t = Math.min(elapsed / SINK_DURATION, 1);
    const centerT = Math.min(t * 2.0, 1.0);
    const fallT = Math.max(0.0, t * 2.0 - 1.0) ** 2;
    const x = startPos[0] + (holeXY[0] - startPos[0]) * centerT;
    const z = startPos[2] + (holeXY[1] - startPos[2]) * centerT;
    const y = startPos[1] + (SINK_DROP_DEPTH - startPos[1]) * fallT;
    ball.body.setTranslation({ x, y, z }, true);

    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      onDone();
    }
  }
  requestAnimationFrame(step);
}

// --- hole 9's finale sink effect ---------------------------------------
// A small spinning vortex/funnel, layered ON TOP of the same sinkBall
// animation above (not a replacement or a rewrite of it) -- direct user
// feedback wanting a genuine "it gets pulled down" moment for the last
// hole specifically ("the final hole can have a tornado downhill when
// reached it'll sink into the hole"). Self-contained: its own scene
// objects, its own rAF loop (same established pattern sinkBall already
// uses in this exact file), disposed when done -- calling this alongside
// sinkBall doesn't change sinkBall's own ball-position animation at all.
const VORTEX_RING_COUNT = 4;
const VORTEX_TOP_RADIUS = 0.09;
const VORTEX_MATERIAL_COLOR = 0x1c2b3a; // a dark, water-ish blue-slate, distinct from the fairway/cup

export function spawnSinkVortex(scene: THREE.Scene, holeXY: [number, number], duration = SINK_DURATION): void {
  const group = new THREE.Group();
  group.position.set(holeXY[0], 0.01, holeXY[1]);
  const rings: THREE.Mesh[] = [];
  for (let i = 0; i < VORTEX_RING_COUNT; i++) {
    const t = i / (VORTEX_RING_COUNT - 1); // 0 (top, wide) -> 1 (bottom, narrow)
    const radius = VORTEX_TOP_RADIUS * (1 - t * 0.75);
    const material = new THREE.MeshBasicMaterial({
      color: VORTEX_MATERIAL_COLOR,
      transparent: true,
      opacity: 0.55 * (1 - t * 0.4),
      side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(radius, radius * 0.08, 8, 20), material);
    ring.rotation.x = Math.PI / 2; // lie flat, funnel stacks along Y
    ring.position.y = -t * 0.1; // funnel narrows downward, into the cup
    // Alternating spin direction per ring -- reads as a genuine twisting
    // vortex rather than a single rigid shape rotating as one piece.
    ring.userData.spinSpeed = (i % 2 === 0 ? 14 : -14) * (1 + t * 0.5);
    group.add(ring);
    rings.push(ring);
  }
  scene.add(group);

  let elapsed = 0;
  let lastTime = performance.now();
  function step() {
    const now = performance.now();
    const dt = (now - lastTime) / 1000;
    elapsed += dt;
    lastTime = now;
    const t = Math.min(elapsed / duration, 1);
    for (const ring of rings) {
      ring.rotation.z += (ring.userData.spinSpeed as number) * dt;
    }
    // Sinks and shrinks over the same window sinkBall's own ball
    // animation runs, so the two read as one coordinated moment, not two
    // unrelated effects that happen to overlap.
    group.position.y = 0.01 - t * 0.13;
    const scale = 1 - t * 0.6;
    group.scale.set(scale, scale, scale);
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      scene.remove(group);
      for (const ring of rings) {
        ring.geometry.dispose();
        (ring.material as THREE.Material).dispose();
      }
    }
  }
  requestAnimationFrame(step);
}

/**
 * Rapier world setup + the render-sync glue between physics bodies and
 * their Three.js meshes. Both Rapier and Three.js are Y-up/right-handed
 * (unlike the URDF's Z-up, which main.ts has to rotate for) -- so a
 * rigid body's translation/rotation maps onto an Object3D's
 * position/quaternion with no conversion at all, just a direct copy.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

export { RAPIER };

let initialized = false;

/** Call once, before creating any world/bodies -- loads Rapier's WASM. */
export async function initPhysics(): Promise<void> {
  if (!initialized) {
    await RAPIER.init();
    initialized = true;
  }
}

export const TIMESTEP = 1 / 240; // matches arm/simulation.py's setTimeStep AND scripts/calibrate-ball.mjs

// Created alongside the world (needs RAPIER.init() to have already
// resolved, same as the World constructor itself) -- collision-start
// events feed ball.ts's wall-bank sound (see main.ts's animate loop),
// not used for anything physics-affecting.
let eventQueue: RAPIER.EventQueue | null = null;

export function createWorld(): RAPIER.World {
  // Same magnitude as arm/simulation.py's setGravity(0, 0, -9.8) -- just
  // pointed down Y instead of Z, matching this engine's up axis.
  const world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
  // Explicit, not left at Rapier's own default -- confirmed directly (a
  // real bug, not a guess) that leaving this unset made the ball travel
  // noticeably *less* far than calibrate-ball.mjs measured for the same
  // launch speed/constants: a coarser default timestep loses more energy
  // to numerical damping per step than the 1/240 the calibration script
  // explicitly used, so the two were quietly simulating different physics
  // even with identical friction/restitution/linearDamping values.
  world.timestep = TIMESTEP;
  // A real, confirmed bug found by an automated physics audit (see
  // tests/physics/trajectoryAudit.test.ts) and confirmed in isolation with
  // a minimal repro (two touching, coplanar, equal-height static floor
  // boxes -- no width change, no bend, nothing hand-wavy about it): at
  // Rapier's own default speculative-contact prediction margin (~0.02,
  // roughly the ball's own radius), a ball crossing the exact seam between
  // two SEPARATE static colliders can briefly generate real contact
  // manifolds against BOTH of them at once (each one's own margin reaching
  // across the shared boundary into the other's footprint), and the
  // solver double-resolves the same vertical separation -- a genuine
  // "double contact" over-constraint, not a scripting bug, confirmed by a
  // standalone script sweeping this exact value: a fast rolling ball
  // spuriously launched itself ~2.8 m/s straight up crossing a seam that
  // has zero gap, zero height difference, and matching restitution on
  // both sides. This course's fairway is built from many separate boxes
  // end-to-end (one per hole segment, plus the corner-infill patches), so
  // this wasn't a one-off -- it explains nearly every remaining vertical-
  // spike/lateral-kick anomaly the audit found, not just hole 8's "Beam"
  // width transition. A single continuous box (no seam at all) never
  // showed this in the same repro, confirming the mechanism.
  //
  // The fairway boxes are genuinely thin (FAIRWAY_HALF_HEIGHT=0.01, see
  // course.ts), which matters: two earlier attempts at this exact value
  // (0.005, then 0.001) each turned out too high once checked against the
  // REAL hole geometry instead of an isolated 2-box repro -- confirmed
  // directly against the real buildHole output (not assumed): hole 8's
  // "Beam" still spiked at its second segment boundary at 0.001 (a ball
  // arriving there with real accumulated spin from having already rolled
  // 2.2m, unlike a fresh isolated repro ball, is apparently more sensitive
  // to this margin) and only stopped at 0.0001. Re-verified at THIS value
  // directly against the real production hole geometry (not just a
  // simplified repro) before settling here. Resting-ball stability stays
  // perfectly jitter-free at 0.0001 (only exactly 0 introduces a tiny bit
  // of its own, separately confirmed). Verified NOT to reintroduce wall-
  // tunneling at any tested speed up to 30 m/s at this value, since CCD
  // (see ball.ts's setCcdEnabled) is the real tunneling defense here, not
  // this margin.
  world.integrationParameters.raw.normalizedPredictionDistance = 0.0001;
  eventQueue = new RAPIER.EventQueue(true);
  return world;
}

// TIMESTEP (1/240s) is finer than a ~60fps requestAnimationFrame interval
// (~1/60s), so a single world.step() per rendered frame would only ever
// advance 1/240s of simulated time per ~1/60s of real time -- everything
// would visibly run at roughly quarter speed. This accumulator is the
// standard fixed-timestep fix: step() as many whole TIMESTEP chunks as
// the real elapsed time actually covers (capped so a stalled tab/slow
// frame can't spiral into an ever-growing catch-up loop), carrying any
// leftover fraction over to the next frame instead of dropping it.
let accumulator = 0;
const MAX_STEPS_PER_FRAME = 8;

// Simulated time elapsed since the world was created -- a single shared
// clock every kinematic-position obstacle (currently just hazards.ts's
// timed gate) reads to compute its own current pose, rather than each
// one keeping its own separate timer that could drift out of sync with
// another gate it's meant to alternate with (see spawnGate's own comment
// on why two gates sharing this exact clock, just offset by `phase`, is
// what makes "only one path open at a time" actually hold).
let totalElapsed = 0;

type KinematicUpdater = (elapsedSeconds: number) => void;
const kinematicUpdaters: KinematicUpdater[] = [];

/** Registers a callback invoked once per real `world.step()`, right
 * before it, with the simulated time elapsed so far -- for a kinematic-
 * POSITION body (unlike trackBody's kinematic-VELOCITY bodies, e.g. the
 * windmill, which Rapier integrates automatically once a velocity is
 * set), Rapier only picks up a new pose applied via
 * `setNextKinematicTranslation` on the step that reads it, so the target
 * pose has to be (re)computed fresh before every single step, not just
 * once at spawn time. */
export function registerKinematicUpdater(fn: KinematicUpdater) {
  kinematicUpdaters.push(fn);
}

export function unregisterKinematicUpdater(fn: KinematicUpdater) {
  const index = kinematicUpdaters.indexOf(fn);
  if (index !== -1) kinematicUpdaters.splice(index, 1);
}

/** Returns the number of real `world.step()` calls this call actually
 * made -- not used by main.ts's own render loop (which only cares about
 * the side effect), but lets tests observe the accumulator's real
 * behavior (see tests/physics/stepWorld.test.ts) without reaching into
 * this module's otherwise-private state. */
export function stepWorld(world: RAPIER.World, deltaSeconds: number): number {
  accumulator += deltaSeconds;
  let steps = 0;
  while (accumulator >= TIMESTEP && steps < MAX_STEPS_PER_FRAME) {
    totalElapsed += TIMESTEP;
    for (const update of kinematicUpdaters) update(totalElapsed);
    world.step(eventQueue ?? undefined);
    accumulator -= TIMESTEP;
    steps++;
  }
  // A real, confirmed bug: MAX_STEPS_PER_FRAME caps how much simulated
  // time a single call can CONSUME, but nothing capped how much
  // `accumulator` could HOLD. main.ts's own delta is separately capped at
  // 0.25s specifically to stop a backgrounded tab's resume from dumping a
  // huge value in here -- but that only defends against a single spike.
  // Traced by hand: any SUSTAINED stretch of frames slower than ~30fps
  // (8 steps * TIMESTEP) adds more real time per frame than this function
  // can ever consume, so `accumulator` would grow without limit for the
  // whole stretch, and only drains back down at a fixed ~1-step-per-frame
  // rate once normal speed resumes -- a multi-second backlog could take
  // many seconds of apparently-normal play to fully unwind, during which
  // the ball's simulated motion visibly lags behind real time. Clamped
  // here the same way main.ts's own delta cap already discards excess
  // wall-clock time rather than queuing it indefinitely.
  const maxHeld = TIMESTEP * MAX_STEPS_PER_FRAME;
  if (accumulator > maxHeld) accumulator = maxHeld;
  return steps;
}

/** Reports every collider pair that *started* touching since the last
 * drain -- ball.ts's collider needs ActiveEvents.COLLISION_EVENTS set for
 * it to show up here at all (course/hazard colliders don't need it; one
 * side having it enabled is enough for Rapier to report the pair). */
export function drainCollisionStarts(onStart: (handle1: number, handle2: number) => void) {
  eventQueue?.drainCollisionEvents((handle1, handle2, started) => {
    if (started) onStart(handle1, handle2);
  });
}

interface SyncedBody {
  body: RAPIER.RigidBody;
  mesh: THREE.Object3D;
}

const synced: SyncedBody[] = [];

/** Registers a dynamic (or kinematic) body to have its mesh follow it
 * every frame -- static bodies (the course geometry) never move, so
 * there's no reason to pay for tracking those. */
export function trackBody(body: RAPIER.RigidBody, mesh: THREE.Object3D) {
  synced.push({ body, mesh });
}

/** Counterpart to trackBody, for anything tracked that doesn't live for
 * the whole session the way the ball does (the windmill blade, currently
 * the only other trackBody caller, gets torn down with its hole). Without
 * this, teardownHole's world.removeRigidBody leaves a dangling entry here
 * pointing at a now-invalid body -- syncMeshes would keep calling
 * .translation()/.rotation() on it every frame after removal. Safe to
 * call on a body that was never tracked (a no-op) -- teardownHole calls
 * it unconditionally for every handle with a body, not just the ones it
 * knows were tracked. */
export function untrackBody(body: RAPIER.RigidBody) {
  const index = synced.findIndex((s) => s.body === body);
  if (index !== -1) synced.splice(index, 1);
}

export function syncMeshes() {
  for (const { body, mesh } of synced) {
    const t = body.translation();
    const r = body.rotation();
    mesh.position.set(t.x, t.y, t.z);
    mesh.quaternion.set(r.x, r.y, r.z, r.w);
  }
}

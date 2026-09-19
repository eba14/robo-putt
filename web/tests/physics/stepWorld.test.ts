// Direct regression for a real, confirmed bug (found via hand-tracing the
// math, not guessed): stepWorld's fixed-timestep accumulator capped how
// much simulated time a single call could CONSUME (MAX_STEPS_PER_FRAME),
// but never capped how much it could HOLD. A sustained stretch of frames
// slower than the cap allows (real time added per frame > time consumed
// per frame) let the backlog grow without limit for as long as the slow
// stretch lasted, only draining back down at a fixed ~1-step-per-frame
// rate once normal speed resumed -- a real multi-second desync between
// the ball's simulated motion and the HUD's own wall-clock timer.
import { describe, it, expect, beforeAll } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import { createWorld, stepWorld, TIMESTEP } from '../../src/physics';

beforeAll(async () => {
  await RAPIER.init();
});

describe('stepWorld backlog stays bounded under sustained slow frames', () => {
  it('catches up within a small, bounded number of normal-speed frames after a long slow stretch', () => {
    const world = createWorld();

    // A sustained "10fps" stretch (0.1s of real time per frame) for 200
    // frames -- 20 real seconds' worth, far more than a single "tab came
    // back from background" spike. Every call is individually capped at
    // 8 steps (~0.033s), so real time is being added far faster than it
    // can be consumed if nothing else bounds the backlog.
    for (let i = 0; i < 200; i++) {
      stepWorld(world, 0.1);
    }

    // Now simulate normal ~60fps frames and count how many it takes
    // before a frame no longer needs its full step budget -- i.e. until
    // the backlog has actually drained, not just been serviced at the cap
    // every single frame indefinitely.
    let framesUntilCaughtUp = 0;
    const maxStepsPerFrame = 8; // matches physics.ts's own MAX_STEPS_PER_FRAME
    for (let i = 0; i < 1000; i++) {
      const steps = stepWorld(world, 1 / 60);
      framesUntilCaughtUp++;
      if (steps < maxStepsPerFrame) break;
    }

    // With the fix, the held backlog is clamped to MAX_STEPS_PER_FRAME *
    // TIMESTEP right after the slow stretch, so a handful of normal
    // frames (comfortably under 10) fully drains it regardless of how
    // long the slow stretch lasted. Without the fix this would still be
    // clamped by the per-call cap, but the underlying accumulator itself
    // would have grown to ~20s equivalent, needing roughly 20s / (1/60 -
    // 8*TIMESTEP)... i.e. effectively never catching up within 1000
    // frames at a real 60fps pace -- the loop above would run the full
    // 1000 iterations without ever seeing steps drop below the cap.
    expect(framesUntilCaughtUp).toBeLessThan(10);
  });

  it('TIMESTEP is still the expected 1/240s (sanity check the constant this test relies on)', () => {
    expect(TIMESTEP).toBeCloseTo(1 / 240, 9);
  });
});

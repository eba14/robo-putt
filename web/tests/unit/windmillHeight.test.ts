import { describe, it, expect } from 'vitest';
import { BALL_RADIUS, BALL_SPAWN_Y } from '../../src/coursePath';
import { WINDMILL_BLADE_Y, WINDMILL_BLADE_HALF_HEIGHT } from '../../src/hazards';

// Direct regression for a confirmed, real bug: the windmill blade's
// vertical band originally sat at y=0.09-0.14 while the ball's own
// contact band (its resting center is BALL_SPAWN_Y, radius BALL_RADIUS)
// is y=0.003-0.043 -- zero overlap, so the blade spun the whole game and
// never once could have touched a ball. Imports the real exported
// constants from hazards.ts (not duplicated numbers that could silently
// drift out of sync with the real source) and asserts real overlap with
// the ball's band, so this specific bug can never silently come back.
describe('windmill blade height actually overlaps the ball', () => {
  it('the blade band and the ball band overlap by a real margin', () => {
    const bladeBottom = WINDMILL_BLADE_Y - WINDMILL_BLADE_HALF_HEIGHT;
    const bladeTop = WINDMILL_BLADE_Y + WINDMILL_BLADE_HALF_HEIGHT;

    const ballBottom = BALL_SPAWN_Y - BALL_RADIUS;
    const ballTop = BALL_SPAWN_Y + BALL_RADIUS;

    const overlap = Math.min(bladeTop, ballTop) - Math.max(bladeBottom, ballBottom);
    expect(overlap).toBeGreaterThan(0.01); // a real, comfortable overlap, not a knife-edge graze
  });
});

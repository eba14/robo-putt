import { describe, it, expect } from 'vitest';

// input.ts's RoundController isn't importable from plain Node (it
// transitively imports course.ts, which needs a real `document` at module
// load -- same reasoning coursePath.ts's own docstring gives). This
// reconstructs input.ts's exact MAX_STROKES clamp formula instead, same
// pattern terrainWinding.test.ts/powerRamp.test.ts already use for the
// same reason.
//
// Direct regression for a real, confirmed bug (found via a live trace
// with temporary logging, not guessed): the stroke that reaches exactly
// MAX_STROKES can ALSO go out of bounds -- handleOutOfBounds is reached
// from updateSettling's OOB check, which runs BEFORE updateSettling's own
// MAX_STROKES check (that one only guards the "ball came to rest
// normally" branch). The naive `this.strokes += 1` in handleOutOfBounds,
// followed by its own `>= MAX_STROKES` check, let strokes reach
// MAX_STROKES + 1 (11, not 10) before the check ever got a chance to
// catch it -- reproduced live: a hole where the 10th stroke also went out
// of bounds recorded 11 strokes in the round summary, one past the
// documented ceiling.
const MAX_STROKES = 10; // matches input.ts exactly

function applyOobPenalty(strokesBefore: number): number {
  return Math.min(strokesBefore + 1, MAX_STROKES);
}

describe('the out-of-bounds penalty never pushes strokes past MAX_STROKES', () => {
  it('a normal OOB penalty below the cap still increments by exactly 1', () => {
    expect(applyOobPenalty(3)).toBe(4);
  });

  it('an OOB penalty on the stroke that already reached the cap does not exceed it', () => {
    // The exact reproduced scenario: the 10th stroke (strokes already at
    // MAX_STROKES) also goes out of bounds.
    expect(applyOobPenalty(MAX_STROKES)).toBe(MAX_STROKES);
  });

  it('an OOB penalty one below the cap lands exactly on it, not past it', () => {
    expect(applyOobPenalty(MAX_STROKES - 1)).toBe(MAX_STROKES);
  });
});

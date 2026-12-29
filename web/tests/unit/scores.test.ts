import { describe, it, expect, beforeEach } from 'vitest';
import { loadScores, saveScores, updateHoleIfBetter, relativeParLabel, scoringTerm, scoringColor } from '../../src/scores';

// Plain Node has no `localStorage` global (unlike a browser) -- a tiny
// in-memory polyfill here keeps this test self-contained instead of
// pulling in a full jsdom environment just for one module's one API.
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
  clear: () => store.clear(),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
} as Storage;

beforeEach(() => {
  localStorage.clear();
});

describe('loadScores/saveScores', () => {
  it('returns empty defaults when nothing is stored', () => {
    expect(loadScores()).toEqual({ holes: {} });
  });

  it('round-trips a saved score', () => {
    const data = updateHoleIfBetter({ holes: {} }, 'The Long Green', 3, 12.5);
    saveScores(data);
    expect(loadScores()).toEqual({ holes: { 'The Long Green': { bestStrokes: 3, bestTime: 12.5 } } });
  });

  it('never throws on a corrupted stored value -- falls back to defaults', () => {
    localStorage.setItem('robo-putt-scores', 'not json{{{');
    expect(loadScores()).toEqual({ holes: {} });
  });

  it('never throws on a well-formed but foreign JSON value under the same key', () => {
    localStorage.setItem('robo-putt-scores', JSON.stringify({ unrelated: true }));
    expect(loadScores()).toEqual({ holes: {} });
  });
});

describe('updateHoleIfBetter', () => {
  it('records a first score for a hole with no prior best', () => {
    const data = updateHoleIfBetter({ holes: {} }, 'Bank Shot', 4, 20);
    expect(data.holes['Bank Shot']).toEqual({ bestStrokes: 4, bestTime: 20 });
  });

  it('replaces the best only when strictly fewer strokes', () => {
    let data = updateHoleIfBetter({ holes: {} }, 'Bank Shot', 4, 20);
    data = updateHoleIfBetter(data, 'Bank Shot', 5, 5); // worse strokes, even with a better time -- must NOT replace
    expect(data.holes['Bank Shot']).toEqual({ bestStrokes: 4, bestTime: 20 });
    data = updateHoleIfBetter(data, 'Bank Shot', 3, 99); // fewer strokes -- must replace, even with a worse time
    expect(data.holes['Bank Shot']).toEqual({ bestStrokes: 3, bestTime: 99 });
  });
});

describe('relativeParLabel', () => {
  it('formats even, over, and under par', () => {
    expect(relativeParLabel(0)).toBe('0');
    expect(relativeParLabel(3)).toBe('+3');
    expect(relativeParLabel(-2)).toBe('-2');
  });
});

// Real golf scoring language for the sunk-hole banner -- previously every
// made putt just said "SUNK!" regardless of strokes vs par (see input.ts's
// updateSettling). Locks in the exact term boundaries so a future tweak
// can't silently call a bogey a birdie. Direct user request added
// Albatross and a dedicated "Hole in One" (checked against the RAW stroke
// count, not the diff, and overriding every diff-based term -- a 2-stroke
// par-5 and a 1-stroke par-5 are both -3 by diff, but only one is an ace).
describe('scoringTerm', () => {
  it('names each term at its exact relative-to-par boundary', () => {
    expect(scoringTerm(2, 5)).toBe('Albatross'); // -3
    expect(scoringTerm(2, 4)).toBe('Eagle'); // -2
    expect(scoringTerm(3, 4)).toBe('Birdie'); // -1
    expect(scoringTerm(4, 4)).toBe('Par'); // 0
    expect(scoringTerm(5, 4)).toBe('Bogey'); // +1
    expect(scoringTerm(6, 4)).toBe('Double Bogey'); // +2
    expect(scoringTerm(7, 4)).toBe('+3'); // +3 -- falls back to a plain label
  });

  it('calls strokes===1 "Hole in One" regardless of par, overriding the diff-based term', () => {
    expect(scoringTerm(1, 4)).toBe('Hole in One'); // would be -3/Albatross by diff alone
    expect(scoringTerm(1, 3)).toBe('Hole in One'); // would be -2/Eagle by diff alone
  });
});

describe('scoringColor', () => {
  it('matches the full named-term palette -- kept colors first, then the new ones', () => {
    expect(scoringColor(3, 4)).toBe('#4ade80'); // Birdie -- kept
    expect(scoringColor(4, 4)).toBe('#e5e7eb'); // Par -- kept
    expect(scoringColor(5, 4)).toBe('#f87171'); // Bogey -- kept
    expect(scoringColor(2, 5)).toBe('#a855f7'); // Albatross -- purple
    expect(scoringColor(2, 4)).toBe('#fb923c'); // Eagle -- orange
    expect(scoringColor(1, 4)).toBe('#facc15'); // Hole in One -- yellow, overrides Albatross-by-diff
  });

  it('darkens progressively from Double Bogey onward, strictly monotonically, approaching but never reaching black', () => {
    expect(scoringColor(6, 4)).toBe('#dc2626'); // Double Bogey (+2) -- "a bit darker"
    expect(scoringColor(7, 4)).toBe('#991b1b'); // Triple Bogey (+3) -- "more dark"
    expect(scoringColor(8, 4)).toBe('#7f1d1d'); // +4 -- "even worse dark blood red"
    // Beyond +4, every extra stroke darkens further but asymptotically --
    // check the trend (strictly darker, never fully black) rather than
    // hand-computing exact lerp hex values for each one.
    const toLuma = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      return ((n >> 16) & 0xff) + ((n >> 8) & 0xff) + (n & 0xff);
    };
    // Widely spaced diffs on purpose -- adjacent diffs this far out
    // differ by a fraction of one 8-bit color step after rounding, which
    // would make a strict less-than comparison flaky; these are spaced
    // far enough apart that each is unambiguously darker than the last.
    const lumas = [5, 8, 15].map((diff) => toLuma(scoringColor(4 + diff, 4)));
    for (let i = 1; i < lumas.length; i++) {
      expect(lumas[i]).toBeLessThan(lumas[i - 1]);
    }
    expect(scoringColor(100, 4)).not.toBe('#000000'); // approaches, never reaches, pure black
  });
});

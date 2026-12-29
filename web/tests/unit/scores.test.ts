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
// can't silently call a bogey a birdie.
describe('scoringTerm', () => {
  it('names each term at its exact relative-to-par boundary', () => {
    expect(scoringTerm(1, 4)).toBe('Eagle'); // -3, still Eagle-or-better bucket
    expect(scoringTerm(2, 4)).toBe('Eagle'); // -2
    expect(scoringTerm(3, 4)).toBe('Birdie'); // -1
    expect(scoringTerm(4, 4)).toBe('Par'); // 0
    expect(scoringTerm(5, 4)).toBe('Bogey'); // +1
    expect(scoringTerm(6, 4)).toBe('Double Bogey'); // +2
    expect(scoringTerm(7, 4)).toBe('+3'); // +3 -- falls back to a plain label
  });
});

describe('scoringColor', () => {
  it('is green for birdie-or-better, neutral at par, red for bogey-or-worse', () => {
    expect(scoringColor(3, 4)).toBe('#4ade80');
    expect(scoringColor(4, 4)).toBe('#e5e7eb');
    expect(scoringColor(5, 4)).toBe('#f87171');
  });
});

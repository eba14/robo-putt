/**
 * Best-score persistence -- ports robo_putt/scores.py's
 * load_scores/save_scores/update_if_better, `localStorage` in place of
 * `scores.json` (a browser page has no filesystem to write to, and
 * `localStorage` is the direct equivalent -- persists across reloads,
 * scoped to this page's own origin).
 *
 * Per-hole bests only -- a whole-round best (all 6 holes' combined
 * strokes/time) isn't tracked anywhere else in this codebase (the
 * "Round complete!" banner doesn't compute or show one), so a
 * bestTotalStrokes/bestTotalTimeSeconds field here would just be unread
 * scaffolding. Add it back if/when a round summary actually uses it.
 */
const STORAGE_KEY = 'robo-putt-scores';

export interface HoleBest {
  bestStrokes: number;
  bestTime: number;
}

export interface ScoreData {
  holes: Record<string, HoleBest>;
}

function defaults(): ScoreData {
  return { holes: {} };
}

export function loadScores(): ScoreData {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults();
    const parsed = JSON.parse(raw);
    // Defensive against a corrupted/foreign value under this key -- never
    // let a bad localStorage entry crash the game, same "never worth
    // failing over a nice-to-have" spirit as this whole project's other
    // best-effort integrations.
    if (typeof parsed !== 'object' || parsed === null || !('holes' in parsed)) return defaults();
    return parsed as ScoreData;
  } catch {
    return defaults();
  }
}

export function saveScores(data: ScoreData): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage full/disabled (private browsing, quota) -- scores just
    // don't persist this session, not worth failing the game over.
  }
}

/** Direct port of update_if_better's per-hole half -- updates data in
 * place AND returns it, mirroring Python's mutate-and-return style. The
 * total-round half (bestTotalStrokes/bestTotalTimeSeconds) is left alone
 * here; nothing calls it until a real multi-hole round exists (M6). */
export function updateHoleIfBetter(data: ScoreData, holeName: string, strokes: number, elapsed: number): ScoreData {
  const existing = data.holes[holeName];
  if (!existing || strokes < existing.bestStrokes) {
    data.holes[holeName] = { bestStrokes: strokes, bestTime: elapsed };
  }
  return data;
}

/** "0" / "+N" / "-N" -- the compact relative-to-par label used throughout
 * the HUD (per-hole summary rows, the live running score). Pulled out as
 * its own function so there's exactly one place that formatting lives,
 * instead of the same three-way ternary copy-pasted at every call site.
 * Direct user request: an exact par should read as "0", matching the
 * -1/+1 style of every other value here, not golf's usual "E" shorthand. */
export function relativeParLabel(diff: number): string {
  return diff === 0 ? '0' : diff > 0 ? `+${diff}` : `${diff}`;
}

/** Real golf scoring language for the sunk-hole banner -- previously every
 * made putt just said "SUNK!" regardless of whether it was 2 under or 3
 * over. Direct user request for a fuller real-golf vocabulary: Albatross
 * (-3 or better) and a dedicated "Hole in One" now join Eagle/Birdie/Par/
 * Bogey/Double Bogey -- Triple Bogey and beyond still fall back to a
 * plain "+N" rather than inventing less common names nobody asked for,
 * same as before. "Hole in One" checks the RAW stroke count, not the
 * par-relative diff -- sinking it in one stroke is its own distinct
 * achievement regardless of what that happens to score against par (an
 * ace on a par 3 is also technically an Eagle by diff; the literal
 * "first and only stroke" story is the one worth naming), so it's
 * checked first and overrides every diff-based term. */
export function scoringTerm(strokes: number, par: number): string {
  if (strokes === 1) return 'Hole in One';
  const diff = strokes - par;
  if (diff <= -3) return 'Albatross';
  if (diff === -2) return 'Eagle';
  if (diff === -1) return 'Birdie';
  if (diff === 0) return 'Par';
  if (diff === 1) return 'Bogey';
  if (diff === 2) return 'Double Bogey';
  return relativeParLabel(diff);
}

// The darkening-red scale below (Bogey through "so on and so forth") --
// direct user spec: Bogey stays the existing light red, Double/Triple
// Bogey step progressively darker, and every stroke beyond that keeps
// darkening further rather than capping out at one fixed "bad" red.
// Named stops for the first few real golf terms (diff 1-4); beyond that,
// darkeningRed() keeps approaching -- but deliberately never reaches --
// a near-black "blood red" floor, asymptotically halving the remaining
// distance per additional stroke over par. Never literal black: that's
// reserved for input.ts's own give-up/max-stroke banner specifically (a
// distinct outcome, not just a worse score on this same scale).
const BOGEY_RED = '#f87171'; // diff 1 -- unchanged, direct user request to keep this exact shade
const DOUBLE_BOGEY_RED = '#dc2626'; // diff 2 -- "a bit darker"
const TRIPLE_BOGEY_RED = '#991b1b'; // diff 3 -- "more dark"
const PLUS_FOUR_RED = { r: 0x7f, g: 0x1d, b: 0x1d }; // diff 4 -- "even worse dark blood red"
const DARKEST_RED_FLOOR = { r: 0x45, g: 0x0a, b: 0x0a }; // asymptotic floor for diff >= 5, never fully reached

function toHex(rgb: { r: number; g: number; b: number }): string {
  const ch = (v: number) => Math.round(v).toString(16).padStart(2, '0');
  return `#${ch(rgb.r)}${ch(rgb.g)}${ch(rgb.b)}`;
}

/** diff is already known to be >= 4 here (see scoringColor's own dispatch
 * below) -- diff===4 returns PLUS_FOUR_RED exactly, every stroke beyond
 * that darkens further, halving the remaining distance to
 * DARKEST_RED_FLOOR each time ("so on and so forth," direct user request)
 * so there's always a real, visible difference between e.g. +6 and +7,
 * no matter how many strokes a truly disastrous hole racks up. */
function darkeningRed(diff: number): string {
  const steps = diff - 4;
  const t = 1 - 2 ** -steps; // 0 at diff=4, approaching (never reaching) 1
  const lerp = (a: number, b: number) => a + (b - a) * t;
  return toHex({
    r: lerp(PLUS_FOUR_RED.r, DARKEST_RED_FLOOR.r),
    g: lerp(PLUS_FOUR_RED.g, DARKEST_RED_FLOOR.g),
    b: lerp(PLUS_FOUR_RED.b, DARKEST_RED_FLOOR.b),
  });
}

/** Direct user spec, the full scale: Hole in One -> yellow, Albatross ->
 * purple, Eagle -> orange, Birdie -> green (kept), Par -> white (kept),
 * Bogey -> light red (kept), then progressively darker reds through
 * Double/Triple Bogey and beyond (see darkeningRed's own comment). Same
 * "Hole in One overrides every diff-based term" precedence as
 * scoringTerm, checked first for the same reason. */
export function scoringColor(strokes: number, par: number): string {
  if (strokes === 1) return '#facc15';
  const diff = strokes - par;
  if (diff <= -3) return '#a855f7';
  if (diff === -2) return '#fb923c';
  if (diff === -1) return '#4ade80';
  if (diff === 0) return '#e5e7eb';
  if (diff === 1) return BOGEY_RED;
  if (diff === 2) return DOUBLE_BOGEY_RED;
  if (diff === 3) return TRIPLE_BOGEY_RED;
  return darkeningRed(diff);
}

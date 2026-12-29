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
 * over. Terms beyond Double Bogey fall back to a plain "+N" rather than
 * inventing less common names (Triple Bogey etc.) nobody asked for. */
export function scoringTerm(strokes: number, par: number): string {
  const diff = strokes - par;
  if (diff <= -2) return 'Eagle';
  if (diff === -1) return 'Birdie';
  if (diff === 0) return 'Par';
  if (diff === 1) return 'Bogey';
  if (diff === 2) return 'Double Bogey';
  return relativeParLabel(diff);
}

/** Green for birdie-or-better, red for bogey-or-worse, a neutral off-white
 * for an exact par -- the same two success/failure colors input.ts's other
 * banners (SUNK/gave-up) already use, not a new palette. */
export function scoringColor(strokes: number, par: number): string {
  const diff = strokes - par;
  if (diff <= -1) return '#4ade80';
  if (diff === 0) return '#e5e7eb';
  return '#f87171';
}

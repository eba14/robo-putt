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

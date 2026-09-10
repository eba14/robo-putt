"""On-screen strokes/timer/hole/best-score readout, drawn with PyBullet's
debug text and updated in place via replaceItemUniqueId."""
import pybullet as p


def new_hud_ids():
    # -1 is PyBullet's "create a new item" sentinel for replaceItemUniqueId;
    # every subsequent call reuses the returned id to update it in place.
    return {"score": -1, "timer": -1, "hole": -1, "best": -1, "aim_line": -1, "status": -1}


def update_hud(hudIds, anchorXY, strokes, elapsed, holeName, difficulty, bestStrokes, bestTime, par=None):
    # Anchored near the current hole's own tee, not a fixed world point --
    # the camera reframes per hole, so a fixed HUD position would drift
    # out of view for every hole but the first.
    ax, ay = anchorXY
    strokeStr = f"Strokes: {strokes} (Par {par})" if par is not None else f"Strokes: {strokes}"
    hudIds["score"] = p.addUserDebugText(strokeStr, [ax, ay - 0.12, 0.34], [1, 1, 1],
                                          replaceItemUniqueId=hudIds["score"])
    hudIds["timer"] = p.addUserDebugText(f"Time: {elapsed:.1f}s", [ax, ay - 0.12, 0.30], [1, 1, 1],
                                          replaceItemUniqueId=hudIds["timer"])
    hudIds["hole"] = p.addUserDebugText(f"{holeName} ({difficulty})", [ax, ay - 0.12, 0.26], [1, 1, 0],
                                         replaceItemUniqueId=hudIds["hole"])
    bestStr = f"Best: {bestStrokes} strokes / {bestTime:.1f}s" if bestStrokes is not None else "Best: --"
    hudIds["best"] = p.addUserDebugText(bestStr, [ax, ay - 0.12, 0.22], [0.6, 0.6, 0.6],
                                         replaceItemUniqueId=hudIds["best"])

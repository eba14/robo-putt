import json
import os

SCORES_PATH = os.path.join(os.path.dirname(__file__), "scores.json")


def load_scores(path=SCORES_PATH):
    if not os.path.exists(path):
        return {"best_total_strokes": None, "best_total_time_seconds": None, "holes": {}}
    with open(path) as f:
        return json.load(f)


def save_scores(data, path=SCORES_PATH):
    with open(path, "w") as f:
        json.dump(data, f, indent=2)


def update_if_better(data, totalStrokes, totalTime, perHole):
    """perHole: {holeName: (strokes, timeSeconds)}. Mutates and returns data."""
    if data["best_total_strokes"] is None or totalStrokes < data["best_total_strokes"]:
        data["best_total_strokes"] = totalStrokes
        data["best_total_time_seconds"] = totalTime

    for name, (strokes, elapsed) in perHole.items():
        holeBest = data["holes"].setdefault(name, {"best_strokes": None, "best_time": None})
        if holeBest["best_strokes"] is None or strokes < holeBest["best_strokes"]:
            holeBest["best_strokes"] = strokes
            holeBest["best_time"] = elapsed

    return data

"""Entry point for Robo-Putt: `python play.py`.

A thin launcher, not where any actual logic lives -- see robo_putt/game.py
for the real orchestration. Kept at the repo root so the game has one
obvious, memorable command to run, rather than requiring
`python -m robo_putt.game` or a `cd` into a package directory.
"""
from robo_putt.game import run_golf_round

if __name__ == "__main__":
    run_golf_round()

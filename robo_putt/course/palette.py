"""Shared color palette for Robo-Putt's course geometry (builder.py,
hazards.py). Every wall/prop/hazard color draws from here instead of
scattered one-off literals, so a hole reads as one coherent, desaturated,
naturalistic scene rather than a pile of individually-picked "toy" colors
-- part of what made the course look thrown-together/blocky before this.

Not used for the arm/putter/ball/HUD -- those already have their own
established, separately-tuned colors (attach_putter's clubface, ball.py's
power_color, hud_window.py's palette) that are a different design language
(feedback/UI) from these physical course materials, and weren't part of
what read as "blocky."
"""

WOOD_RAIL = [0.50, 0.40, 0.27, 1]          # perimeter/obstacle walls, corner posts
TEE_GREEN = [0.16, 0.34, 0.16, 1]          # tee box -- a distinct, darker green from the fairway/cup
CUP_SURROUND_GREEN = [0.22, 0.42, 0.20, 1]
CUP_BLACK = [0.05, 0.05, 0.05, 1]
FLAGPOLE_WHITE = [0.85, 0.84, 0.80, 1]
FLAG_RED = [0.75, 0.18, 0.16, 1]

TRUNK_BROWN = [0.36, 0.26, 0.16, 1]
FOLIAGE_GREENS = ([0.20, 0.40, 0.18, 1], [0.24, 0.46, 0.22, 1], [0.16, 0.34, 0.15, 1])
BUSH_GREEN = [0.23, 0.44, 0.21, 1]

ISLAND_ROCK = [0.48, 0.42, 0.32, 1]
SAND_TAN = [0.78, 0.70, 0.48, 1]
RAMP_STONE = [0.56, 0.55, 0.48, 1]
WINDMILL_POST_GRAY = [0.5, 0.5, 0.5, 1]
WINDMILL_BLADE_RED = [0.8, 0.28, 0.24, 1]

WATER_BLUE = [0.20, 0.42, 0.56, 1]
SHORE_ROCK = [0.44, 0.40, 0.34, 1]

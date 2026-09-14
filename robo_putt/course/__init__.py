"""Robo-Putt's course subsystem: hole layout data (layout.py), spawning one
hole's course at a time (builder.py), obstacle-shape variety -- walls,
islands, sand, ramps, windmills (hazards.py), the shared color palette
(palette.py), and the procedural grass-texture generator
(generate_textures.py).

Re-exports layout.py's public names directly, so
`from robo_putt.course import HOLES` keeps working for callers that only
need the hole data, without needing to know it lives in layout.py
specifically.
"""
from robo_putt.course.layout import HOLES, STAGE_TEE_XY, DEFAULT_LANE_HALF_WIDTH, BALL_RADIUS, MIN_HOLE_DISTANCE

__all__ = ["HOLES", "STAGE_TEE_XY", "DEFAULT_LANE_HALF_WIDTH", "BALL_RADIUS", "MIN_HOLE_DISTANCE"]

# Layout for the "Robo-Putt" mini-golf mode (see game.py).
#
# Each hole is its own separate course, played one at a time: only one
# hole's ground/walls/flag exist in the world at once (the previous hole's
# props are torn down first), and the ball is always (re)teed at the same
# stage spot. Before every putt the robot's base relocates to a fixed,
# reliable stance right behind the ball (see robot_motion.STANCE_DISTANCE),
# so a hole's distance/width/angle here are free to be real mini-golf
# scale -- meters, not centimeters -- without creating any reach problems.
# That arm-relative stance geometry is tuned and verified separately and
# never changes with course scale; only the course itself got bigger.

BALL_RADIUS = 0.02        # ~real golf ball radius (regulation is ~0.0214m)
STAGE_TEE_XY = (0.40, 0.0)

DEFAULT_LANE_HALF_WIDTH = 0.5   # meters -- most holes use this; a few override it

# distance/angleDeg are in the tee's local frame: angleDeg=0 points along
# +X, positive angles rotate counterclockwise.
#
# obstacles (optional): a list of hazards, each either
#   {"at": 0-1 fraction of the way to the hole, "lateralOffset": meters off
#    the lane centerline, "length": half-length} -- a cross-lane bank-shot
#    wall, clamped by hazards.safe_obstacle_length() to always leave a
#    passable gap on its open side, or
#   {"shape": "island", "at": fraction, "radius": meters} -- a circular
#    pillar centered on the lane that must be routed around on either side,
#    clamped by hazards.safe_island_radius(), or
#   {"shape": "sand", "at": fraction, "radius": meters} -- a wide, flat,
#    visual-only patch (no collision shape -- never blocks the ball) that
#    raises rolling friction while the ball's center is inside it, clamped
#    by hazards.safe_sand_radius(), or
#   {"shape": "ramp", "at": fraction, "horizontalRun": meters, "height":
#    meters} -- a single gently-tilted box spanning the full lane width,
#    the ball rolls up and gently back down off the far edge, or
#   {"shape": "windmill", "at": fraction, "gapFraction": 0-1} -- a fixed
#    post with one continuously rotating blade; time the putt for when the
#    blade isn't in the way. Blade half-length is clamped by
#    hazards.safe_windmill_blade_half_length() so a real gap always exists
#    at the blade's single worst-case (fully cross-lane) moment.
# Two wall obstacles placed at the same "at" (a deliberate facing pair --
# see Hole 5's funnel gate) are hand-tuned to leave a wide gap *between*
# them -- the per-obstacle clamp alone can't guarantee that, since it only
# checks each wall against the lane boundary, not against each other. See
# test_golf.py's TestObstacleGaps.test_funnel_gate_leaves_a_wide_gap.
# elevated (optional, bool): purely cosmetic -- builder.py spawns a
# water-colored ground patch around the hole instead of grass (see
# builder._spawn_water_surround). Doesn't change the lane, its
# collision, or any physics -- the hole's existing walls are what read as
# "holding the green up over the water."
#
# par: the number of strokes a solid, on-line round should take -- roughly
# 2 for a short/open hole, 3 for one obstacle to route around, 4 for a
# hole that demands a real bank shot or a tight gate. Used only for the
# HUD/summary's strokes-vs-par readout, not for scoring or pass/fail.
HOLES = [
    {"name": "The Long Green", "distance": 2.2, "angleDeg": 0, "radius": 0.09, "difficulty": "easy",
     "laneHalfWidth": 0.6, "par": 2},
    {"name": "Bank Shot", "distance": 2.6, "angleDeg": 25, "radius": 0.08, "difficulty": "easy",
     "laneHalfWidth": 0.5, "par": 2,
     "obstacles": [{"at": 0.5, "lateralOffset": 0.2, "length": 0.28}]},
    {"name": "The Chicane", "distance": 3.2, "angleDeg": -20, "radius": 0.07, "difficulty": "medium",
     "laneHalfWidth": 0.4, "par": 3,
     "obstacles": [{"at": 0.35, "lateralOffset": 0.18, "length": 0.22},
                   {"shape": "ramp", "at": 0.5},
                   {"at": 0.65, "lateralOffset": -0.18, "length": 0.22}]},
    {"name": "Island Green", "distance": 3.6, "angleDeg": 18, "radius": 0.075, "difficulty": "medium",
     "laneHalfWidth": 0.65, "par": 3, "elevated": True,
     "obstacles": [{"shape": "island", "at": 0.55, "radius": 0.18},
                   {"shape": "sand", "at": 0.8, "radius": 0.2}]},
    {"name": "The Funnel", "distance": 4.3, "angleDeg": -14, "radius": 0.065, "difficulty": "hard",
     "laneHalfWidth": 0.5, "par": 4,
     "obstacles": [{"at": 0.82, "lateralOffset": 0.30, "length": 0.15},
                   {"at": 0.82, "lateralOffset": -0.30, "length": 0.15}]},
    {"name": "The Gauntlet", "distance": 5.2, "angleDeg": 10, "radius": 0.06, "difficulty": "hard",
     "laneHalfWidth": 0.38, "par": 4, "elevated": True,
     "obstacles": [{"at": 0.25, "lateralOffset": 0.16, "length": 0.2},
                   {"shape": "windmill", "at": 0.5},
                   {"at": 0.75, "lateralOffset": 0.16, "length": 0.2}]},
]

# Minimum tee-to-hole distance any hole is allowed to use -- keeps holes
# feeling like real mini-golf lanes rather than the cramped, all-on-one-
# board layout this replaced. Enforced in tests, not just by convention.
MIN_HOLE_DISTANCE = 2.0

"""The golf ball: spawning, physics helpers, sink detection/animation, and
the deterministic power-to-launch-speed mapping.

The swing animation plays for show, but the ball's actual launch velocity
is set directly at the moment of "impact" (see golf_game.run_putt_animation)
rather than relying on incidental rigid-body contact -- that decoupling is
what makes the outcome fully reliable and testable regardless of whether
the arm's visual swing happens to graze the ball just right. Calibrated
empirically against the friction settings in spawn_ball() -- see
test_golf.py's TestPuttPhysics.
"""
import math
import time

import pybullet as p

from robo_putt.course import BALL_RADIUS

# End-effector contact height when striking -- roughly the ball's equator,
# so the swing catches it side-on instead of pressing straight down on top.
STRIKE_HEIGHT = BALL_RADIUS + 0.015

MIN_PUTT_SPEED = 0.20   # rolls ~0.03m -- a genuinely delicate nudge, well inside even
                         # the smallest hole radius (0.03m), so it can't reflexively
                         # overshoot a close tap-in the way the old 0.10m floor could
MAX_PUTT_SPEED = 7.38   # rolls ~5.3m -- enough to cover the longest hole in one shot

# Distance-vs-launch-speed, measured empirically (headless: roll the ball
# at a range of speeds, measure where it stops) against the exact physics
# in spawn_ball() below. Rolling deceleration doesn't reduce to a clean
# closed-form curve once linearDamping is involved (see the rollingFriction
# investigation in spawn_ball's comment), so distance->speed is inverted
# by piecewise-linear interpolation over this table instead of an analytic
# fit -- exact at every measured point rather than approximate everywhere.
# Re-measure this table (there's a scratch calibration script pattern in
# the project history) if spawn_ball's dynamics ever change.
_SPEED_TO_DISTANCE = [
    (0.20, 0.0281), (0.30, 0.0589), (0.40, 0.1006), (0.80, 0.3421), (1.20, 0.6413),
    (1.60, 0.9525), (2.00, 1.2584),
    (2.50, 1.6359), (3.00, 2.0115), (3.50, 2.3883), (4.00, 2.7683), (4.50, 3.1507),
    (5.00, 3.5338), (5.50, 3.9154), (6.00, 4.2922), (6.50, 4.6636), (7.00, 5.0284),
    (7.38, 5.3000), (7.50, 5.3842), (8.00, 5.7313),
]

_MIN_DISTANCE = _SPEED_TO_DISTANCE[0][1]
_MAX_DISTANCE = 5.3  # matches the 7.38 m/s entry above -- MAX_PUTT_SPEED's calibrated distance


def _distance_to_speed(targetDistance):
    """Invert the calibration table: given a target roll distance, find the
    launch speed that produces it via linear interpolation between the two
    nearest measured points."""
    table = _SPEED_TO_DISTANCE
    if targetDistance <= table[0][1]:
        return table[0][0]
    if targetDistance >= table[-1][1]:
        return table[-1][0]
    for (v0, d0), (v1, d1) in zip(table, table[1:]):
        if d0 <= targetDistance <= d1:
            t = (targetDistance - d0) / (d1 - d0)
            return v0 + t * (v1 - v0)
    return table[-1][0]  # unreachable given the bounds checks above


def power_to_distance(power):
    """The straight-line roll distance a given power should produce --
    linear in power by design (see power_to_speed). Exposed on its own
    (not just as power_to_speed's internal step) so the power-phase HUD
    can show the player an honest predicted distance marker instead of an
    arbitrary bar length -- see golf_game.power_phase."""
    power = max(0.0, min(1.0, power))
    return _MIN_DISTANCE + power * (_MAX_DISTANCE - _MIN_DISTANCE)


def power_color(power):
    """Green (soft) -> yellow (medium) -> red (max power) as floats in
    0..1, so the power indicator communicates "how hard" at a glance
    instead of relying on the player to read the percentage text. Lives
    here (not in game.py, where it originated) so both the 3D power
    line in the PyBullet view and the 2D power meter in hud_window.py's
    separate panel share one definition instead of drifting apart."""
    if power < 0.5:
        t = power / 0.5
        return [0.2 + 0.8 * t, 0.75, 0.2]
    t = (power - 0.5) / 0.5
    return [1.0, 0.75 - 0.6 * t, 0.2 - 0.05 * t]


def power_to_speed(power):
    """Maps power to launch speed such that DISTANCE (not speed) scales
    linearly with power. Distance doesn't scale linearly with speed
    (rolling deceleration), so a naive linear power->speed mapping made
    equal power increments swing the ball much farther at high power than
    at low power -- hard shots felt twitchy, soft shots felt mushy.
    Distance is what the player actually perceives and controls for, so
    that's what's linear in power here; speed is derived from it via the
    calibration table above (see test_golf.py's TestPowerToSpeed)."""
    return _distance_to_speed(power_to_distance(power))


def spawn_ball(position):
    collision = p.createCollisionShape(p.GEOM_SPHERE, radius=BALL_RADIUS)
    visual = p.createVisualShape(p.GEOM_SPHERE, radius=BALL_RADIUS, rgbaColor=[1, 1, 1, 1])
    ballId = p.createMultiBody(
        baseMass=0.045,
        baseCollisionShapeIndex=collision,
        baseVisualShapeIndex=visual,
        basePosition=[position[0], position[1], BALL_RADIUS],
    )
    # rollingFriction was the actual cause of the ball feeling "sticky"
    # against walls: measured empirically (headless, firing the ball into
    # a wall at an angle) that ANY non-negligible rollingFriction kills
    # almost all of the ball's tangential (along-the-wall) velocity on
    # contact -- rollingFriction=0.03 vs 0.0 was the difference between
    # the ball basically stopping dead against a wall and sliding another
    # 1.5m along it. But rollingFriction=0 also means the ball never
    # really stops on open ground (measured 8+ seconds to settle even at
    # a generous threshold) -- not viable for gameplay pacing. This is the
    # empirical compromise: rollingFriction barely above zero, just enough
    # to guarantee a real, finite-time stop, with linearDamping (which
    # isn't contact-direction-dependent, so it doesn't have this problem)
    # doing most of the actual deceleration work instead.
    #
    # restitution=0.7 (not the visually-tempting-but-wrong "low restitution
    # = a calm ball" assumption): measured empirically that a head-on wall
    # hit barely rebounded at all regardless of impact speed with the ball
    # at 0.03, independent of the *wall's* restitution -- Bullet's contact
    # resolution combines both bodies' restitution, and a near-zero value
    # on either body suppresses the bounce almost entirely no matter what
    # the other one is set to. 0.7 here (combined with the wall's 0.4)
    # gives a bounce that actually scales with impact force, confirmed
    # against real measurements, not assumed. Verified this doesn't
    # introduce any unwanted ground-bounce/jitter during normal rolling --
    # restitution only ever engages on an actual separation event (a wall
    # hit), never during continuous ground contact.
    p.changeDynamics(ballId, -1, lateralFriction=0.3, rollingFriction=_NORMAL_ROLLING_FRICTION, restitution=0.7,
                      linearDamping=_NORMAL_LINEAR_DAMPING, activationState=p.ACTIVATION_STATE_DISABLE_SLEEPING)
    return ballId


def ball_speed(ballId):
    linearVelocity, _ = p.getBaseVelocity(ballId)
    return math.hypot(linearVelocity[0], linearVelocity[1])


def distance_xy(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def is_out_of_bounds(ballXY, teeXY, holeXY, laneHalfWidth, rearMargin=0.4, endMargin=0.4, sideMargin=0.25):
    """True once the ball's center leaves the lane's rectangle (measured
    in the tee-hole line's own rotated frame) by more than a small margin
    on any side. The perimeter walls (course.builder.build_hole_course)
    already physically prevent every side except one: the tee end is
    deliberately left open (that's where the robot approaches from), and
    aim_phase allows a full 360 degrees of aim (see its own comment on
    why) -- so a shot aimed badly enough (e.g. straight back through the
    tee) has nothing to stop it and would otherwise roll off into open
    terrain forever. This is that backstop, not a routine boundary a
    normal shot should ever come close to."""
    dx, dy = holeXY[0] - teeXY[0], holeXY[1] - teeXY[1]
    laneLength = math.hypot(dx, dy)
    forward = (dx / laneLength, dy / laneLength)
    perp = (-forward[1], forward[0])
    relX, relY = ballXY[0] - teeXY[0], ballXY[1] - teeXY[1]
    along = relX * forward[0] + relY * forward[1]
    across = relX * perp[0] + relY * perp[1]
    return along < -rearMargin or along > laneLength + endMargin or abs(across) > laneHalfWidth + sideMargin


def is_sunk(ballPos, holeXY, holeRadius, speed, speedLimit=1.5):
    """A ball whose center is over the cup, below speedLimit, sinks the very
    instant that's true -- attempt_hole's settle loop checks this every
    simulation step, so there's no separate "wait for it to stop first"
    gate. speedLimit=1.5 (raised from an original 0.4) is deliberately
    generous: a soft-to-moderate putt that rolls over the hole should drop
    in the moment it crosses, matching how a slower/well-judged shot reads
    to a player, while a ball still screaming through at or near full
    launch speed (MAX_PUTT_SPEED, ~7.4) skips over it rather than counting
    as a lucky make -- that's what keeps power/touch meaningful rather than
    making every dead-straight full-power shot an automatic sink."""
    return distance_xy(ballPos, holeXY) < holeRadius and speed < speedLimit


# The normal values spawn_ball sets -- apply_sand_effect restores exactly
# these on exit, so a sand patch never leaves the ball permanently altered.
_NORMAL_ROLLING_FRICTION = 0.001
_NORMAL_LINEAR_DAMPING = 0.12
_SAND_ROLLING_FRICTION = 0.15
_SAND_LINEAR_DAMPING = 0.6


def apply_sand_effect(ballId, ballXY, hazardZones, wasInSand):
    """Edge-triggered, same pattern as game.py's wall-bank sound trigger:
    raises rolling friction/damping the step the ball's center enters any
    sand zone, restores spawn_ball's normal values the step it leaves.
    Only calls changeDynamics on the actual transition, not every step
    it's inside/outside one. Returns the new inSand bool for the caller to
    pass back in next step."""
    isInSand = any(distance_xy(ballXY, zone["center"]) < zone["radius"]
                    for zone in hazardZones if zone["kind"] == "sand")
    if isInSand and not wasInSand:
        p.changeDynamics(ballId, -1, rollingFriction=_SAND_ROLLING_FRICTION, linearDamping=_SAND_LINEAR_DAMPING)
    elif wasInSand and not isInSand:
        p.changeDynamics(ballId, -1, rollingFriction=_NORMAL_ROLLING_FRICTION, linearDamping=_NORMAL_LINEAR_DAMPING)
    return isInSand


def animate_ball_sink(ballId, holeXY, dt, steps=40):
    """Ease the ball to the cup center and drop it in, instead of an
    instant teleport-and-vanish."""
    startPos, _ = p.getBasePositionAndOrientation(ballId)
    dropDepth = -0.12
    for i in range(1, steps + 1):
        t = i / steps
        centerT = min(t * 2.0, 1.0)          # settle to the cup center over the first half
        fallT = max(0.0, t * 2.0 - 1.0) ** 2  # then accelerate downward, easing in like a fall
        pos = [
            startPos[0] + (holeXY[0] - startPos[0]) * centerT,
            startPos[1] + (holeXY[1] - startPos[1]) * centerT,
            startPos[2] + (dropDepth - startPos[2]) * fallT,
        ]
        p.resetBasePositionAndOrientation(ballId, pos, [0, 0, 0, 1])
        p.stepSimulation()
        time.sleep(dt)

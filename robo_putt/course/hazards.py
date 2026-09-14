"""Obstacle-shape spawning for one hole's course -- split out of
builder.py (see its module docstring) once this grew to three new shapes
beyond the original wall/island pair. Every shape shares the same
`{"shape": ..., "at": fraction, ...}` dict convention from layout.py; each
spawn function here returns (bodyIds, hazardZone) where hazardZone is None
unless the shape needs a live per-step position check against the ball
(currently only "sand" -- it has no collision shape, so nothing else can
tell game.py it's there) rather than being a plain rigid body.
"""
import math

import pybullet as p

from robo_putt.course import palette

MIN_OBSTACLE_GAP = 0.13   # meters -- guaranteed clear width on the open side of every obstacle


def spawn_wall(position, halfExtents, yawDeg=0, restitution=0.4):
    collision = p.createCollisionShape(p.GEOM_BOX, halfExtents=halfExtents)
    visual = p.createVisualShape(p.GEOM_BOX, halfExtents=halfExtents, rgbaColor=palette.WOOD_RAIL)
    orientation = p.getQuaternionFromEuler([0, 0, math.radians(yawDeg)])
    wallId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision,
                                baseVisualShapeIndex=visual, basePosition=position,
                                baseOrientation=orientation)
    p.changeDynamics(wallId, -1, restitution=restitution, lateralFriction=0.4)
    return wallId


def safe_obstacle_length(lateralOffset, requestedLength, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Clamp a cross-lane wall's half-length so the gap on the open side of
    the lane (opposite whichever way lateralOffset leans) is never less
    than minGap, regardless of what's requested -- see spawn_obstacle."""
    maxLength = abs(lateralOffset) + laneHalfWidth - minGap
    return max(0.03, min(requestedLength, maxLength))


def safe_island_radius(requestedRadius, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Clamp a centered circular "island" pillar's radius so a passable gap
    of at least minGap remains on *both* sides of the lane."""
    maxRadius = laneHalfWidth - minGap
    return max(0.05, min(requestedRadius, maxRadius))


def safe_sand_radius(requestedRadius, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Mirrors safe_island_radius -- sand has no collision shape and never
    blocks the ball outright, but keeping its footprint capped the same
    way guarantees a clearly-passable strip of normal fairway alongside
    it, so it never reads as spanning the whole lane."""
    maxRadius = laneHalfWidth - minGap
    return max(0.05, min(requestedRadius, maxRadius))


def safe_windmill_blade_half_length(requestedHalfLength, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Mirrors safe_island_radius: the blade sweeps a full 360 degrees, so
    its single worst-case blocking moment is when it's oriented straight
    across the lane -- capping its half-length the same way guarantees a
    real minGap-wide gap on *both* sides even then. Every other rotation
    angle is strictly more open than that, so this one clamp covers the
    whole rotation, not just a snapshot of it."""
    maxHalfLength = laneHalfWidth - minGap
    return max(0.05, min(requestedHalfLength, maxHalfLength))


def _spawn_island(position, laneHalfWidth, requestedRadius):
    radius = safe_island_radius(requestedRadius, laneHalfWidth)
    collision = p.createCollisionShape(p.GEOM_CYLINDER, radius=radius, height=0.12)
    visual = p.createVisualShape(p.GEOM_CYLINDER, radius=radius, length=0.12, rgbaColor=palette.ISLAND_ROCK)
    islandId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision,
                                  baseVisualShapeIndex=visual, basePosition=[position[0], position[1], 0.06])
    p.changeDynamics(islandId, -1, restitution=0.3, lateralFriction=0.4)
    return [islandId], None


def _spawn_sand(position, laneHalfWidth, requestedRadius):
    radius = safe_sand_radius(requestedRadius, laneHalfWidth)
    visual = p.createVisualShape(p.GEOM_CYLINDER, radius=radius, length=0.002, rgbaColor=palette.SAND_TAN)
    padId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=visual,
                               basePosition=[position[0], position[1], 0.0012])
    hazardZone = {"kind": "sand", "center": (position[0], position[1]), "radius": radius}
    return [padId], hazardZone


def _spawn_ramp(position, laneAngleDeg, laneHalfWidth, horizontalRun=0.14, height=0.03):
    """A single gently-tilted box (~12 degrees at the numbers above) the
    ball rolls up and launches off the far edge -- verticality without
    needing a matched ridge between two separate boxes. Checked via a
    headless rollover script across the game's actual gentle/medium/full
    putt speeds before picking these numbers: a soft putt barely notices
    it (a few cm of hop, often not even enough speed to crest it at all),
    while a firm putt gets a real, visible jump (confirmed smooth and
    lane-straight -- no lateral drift, no jitter -- not a launch-wildly-
    sideways failure mode, just a bigger arc at a bigger speed, exactly
    as real ramp-jump physics should behave). That range read as a
    feature in line with the "make it feel like a real, fun mini-golf
    game" ask, not a bug, so it was kept rather than flattened -- a
    firm putt SHOULD visibly jump a ramp."""
    # Negative sign confirmed empirically, not assumed: with +tiltAngle the
    # ball just bounced straight back off the ramp every time (a raised
    # lip facing the incoming ball, never climbing at all -- maxZ never
    # rose above the ball's own resting radius in a headless rollover
    # test). Negating it puts the low edge (z=0) on the near/entry side
    # (-X, the tee-facing side when laneAngleDeg=0) and the high edge
    # (z=height) on the far/exit side (+X, toward the hole) -- the ball
    # rolls up the low edge and gently off the high one instead.
    tiltAngle = -math.atan2(height, horizontalRun)
    slantLength = math.hypot(horizontalRun, height)
    laneAngleRad = math.radians(laneAngleDeg)

    # Tilt about the box's own local lateral (Y) axis FIRST, in its own
    # unrotated frame, then yaw to match the lane's direction. Composing it
    # the other way around (yaw, then a world-Y pitch) would tilt about
    # world Y instead of the box's actual lateral axis for any hole whose
    # laneAngleDeg != 0 -- multiplyTransforms with zero positions is just
    # quaternion composition, applying qTilt first and qYaw on top of it.
    qTilt = p.getQuaternionFromEuler([0, tiltAngle, 0])
    qYaw = p.getQuaternionFromEuler([0, 0, laneAngleRad])
    _, orientation = p.multiplyTransforms([0, 0, 0], qYaw, [0, 0, 0], qTilt)

    halfExtents = [slantLength / 2, laneHalfWidth, 0.01]
    collision = p.createCollisionShape(p.GEOM_BOX, halfExtents=halfExtents)
    visual = p.createVisualShape(p.GEOM_BOX, halfExtents=halfExtents, rgbaColor=palette.RAMP_STONE)
    rampId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision, baseVisualShapeIndex=visual,
                                basePosition=[position[0], position[1], height / 2],
                                baseOrientation=orientation)
    p.changeDynamics(rampId, -1, lateralFriction=0.4, restitution=0.2)
    return [rampId], None


def _spawn_windmill(position, laneHalfWidth, gapFraction=0.55):
    """A fixed post plus one continuously-rotating blade -- a revolute
    joint driven once via VELOCITY_CONTROL, which PyBullet keeps applying
    every subsequent physics step with no per-frame Python upkeep, same
    "set once" category as the ball's own resetBaseVelocity. Because it
    spins through a full rotation repeatedly, the classic mini-golf
    challenge is real here (time your putt for when the blade isn't in
    the way), not a static, permanently-blocking wall -- see
    safe_windmill_blade_half_length for the guarantee that a real gap
    exists at the blade's single worst-case (fully cross-lane) moment."""
    postHeight = 0.14
    postRadius = 0.012
    bladeHalfLength = safe_windmill_blade_half_length(laneHalfWidth * gapFraction, laneHalfWidth)
    bladeHalfThickness = 0.006
    bladeHalfHeight = 0.025

    postCollision = p.createCollisionShape(p.GEOM_CYLINDER, radius=postRadius, height=postHeight)
    postVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=postRadius, length=postHeight,
                                      rgbaColor=palette.WINDMILL_POST_GRAY)
    bladeCollision = p.createCollisionShape(p.GEOM_BOX,
                                             halfExtents=[bladeHalfLength, bladeHalfThickness, bladeHalfHeight])
    bladeVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[bladeHalfLength, bladeHalfThickness, bladeHalfHeight],
                                       rgbaColor=palette.WINDMILL_BLADE_RED)

    windmillId = p.createMultiBody(
        baseMass=0, baseCollisionShapeIndex=postCollision, baseVisualShapeIndex=postVisual,
        basePosition=[position[0], position[1], postHeight / 2],
        linkMasses=[0.05],
        linkCollisionShapeIndices=[bladeCollision],
        linkVisualShapeIndices=[bladeVisual],
        linkPositions=[[0, 0, postHeight / 2 - bladeHalfHeight]],
        linkOrientations=[[0, 0, 0, 1]],
        linkInertialFramePositions=[[0, 0, 0]],
        linkInertialFrameOrientations=[[0, 0, 0, 1]],
        linkParentIndices=[0],
        linkJointTypes=[p.JOINT_REVOLUTE],
        linkJointAxis=[[0, 0, 1]],
    )
    p.setJointMotorControl2(windmillId, 0, controlMode=p.VELOCITY_CONTROL, targetVelocity=1.6, force=5.0)
    return [windmillId], None


def spawn_obstacle(obstacle, obPos, perp, laneAngleDeg, laneHalfWidth, wallHeight):
    """Spawns one hole's obstacle and returns (bodyIds, hazardZone) -- see
    module docstring. `obPos` is the obstacle's (x, y) placement, already
    resolved from its "at" fraction by the caller."""
    shape = obstacle.get("shape")
    if shape == "island":
        return _spawn_island(obPos, laneHalfWidth, obstacle.get("radius", 0.15))
    if shape == "sand":
        return _spawn_sand(obPos, laneHalfWidth, obstacle.get("radius", 0.2))
    if shape == "ramp":
        return _spawn_ramp(obPos, laneAngleDeg, laneHalfWidth,
                            horizontalRun=obstacle.get("horizontalRun", 0.14),
                            height=obstacle.get("height", 0.03))
    if shape == "windmill":
        return _spawn_windmill(obPos, laneHalfWidth, gapFraction=obstacle.get("gapFraction", 0.55))

    # Default: a cross-lane bank-shot wall.
    lateralOffset = obstacle.get("lateralOffset", 0.15)
    length = safe_obstacle_length(lateralOffset, obstacle.get("length", 0.15), laneHalfWidth)
    wallX = obPos[0] + perp[0] * lateralOffset
    wallY = obPos[1] + perp[1] * lateralOffset
    wallId = spawn_wall([wallX, wallY, wallHeight / 2], [0.03, length, wallHeight / 2], yawDeg=laneAngleDeg)
    return [wallId], None

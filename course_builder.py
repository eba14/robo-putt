"""Builds and tears down exactly one hole's course at a time.

Each hole is its own separate course: only one hole's lane/walls/flag ever
exist in the world at once (build_hole_course spawns one, teardown_course
removes it before the next). Positions are computed from a shared tee spot
plus each hole's own distance/angle -- see course.py.
"""
import math

import pybullet as p

from course import STAGE_TEE_XY, DEFAULT_LANE_HALF_WIDTH

MIN_OBSTACLE_GAP = 0.13   # meters -- guaranteed clear width on the open side of every obstacle


def spawn_ground_backdrop(center=STAGE_TEE_XY, halfExtent=8.0):
    """One large, solid-color, visual-only ground plate under the whole
    stage, so the harsh default checkerboard texture never shows during
    normal play -- it's still there underneath (plane.urdf owns the real
    ground collision), just hidden. Visual-only (no collision shape) so it
    can't affect ball physics; a tiny positive z-offset avoids z-fighting
    with the real ground plane."""
    collision = -1
    visual = p.createVisualShape(p.GEOM_BOX, halfExtents=[halfExtent, halfExtent, 0.001],
                                  rgbaColor=[0.30, 0.45, 0.22, 1])
    return p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision, baseVisualShapeIndex=visual,
                              basePosition=[center[0], center[1], 0.0005])


def _spawn_tree(position):
    trunk = p.createVisualShape(p.GEOM_CYLINDER, radius=0.02, length=0.18, rgbaColor=[0.4, 0.28, 0.15, 1])
    p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=trunk,
                       basePosition=[position[0], position[1], 0.09])
    foliage = p.createVisualShape(p.GEOM_SPHERE, radius=0.09, rgbaColor=[0.18, 0.42, 0.16, 1])
    p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=foliage,
                       basePosition=[position[0], position[1], 0.24])


def _spawn_bush(position):
    bush = p.createVisualShape(p.GEOM_SPHERE, radius=0.045, rgbaColor=[0.22, 0.46, 0.20, 1])
    p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=bush,
                       basePosition=[position[0], position[1], 0.04])


def spawn_scenery(center=STAGE_TEE_XY):
    """A handful of static trees/bushes scattered in a ring around the
    stage, purely atmospheric (visual-only) -- spawned once for the whole
    round rather than per-hole, since it's just backdrop, not part of any
    individual hole's course."""
    ringRadius = 6.5   # well beyond the longest hole (5.2m) so scenery never sits inside a lane
    layout = [
        (35, "tree"), (95, "tree"), (150, "bush"), (200, "tree"),
        (250, "bush"), (300, "tree"), (330, "bush"),
    ]
    for angleDeg, kind in layout:
        angle = math.radians(angleDeg)
        pos = (center[0] + ringRadius * math.cos(angle), center[1] + ringRadius * math.sin(angle))
        if kind == "tree":
            _spawn_tree(pos)
        else:
            _spawn_bush(pos)


def hole_world_position(hole, teeXY=STAGE_TEE_XY):
    angle = math.radians(hole["angleDeg"])
    hx = teeXY[0] + hole["distance"] * math.cos(angle)
    hy = teeXY[1] + hole["distance"] * math.sin(angle)
    return (hx, hy)


def safe_obstacle_length(lateralOffset, requestedLength, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Clamp an obstacle's half-length so the gap on the open side of the
    lane (opposite whichever way lateralOffset leans) is never less than
    minGap, regardless of what's requested -- see build_hole_course."""
    maxLength = abs(lateralOffset) + laneHalfWidth - minGap
    return max(0.03, min(requestedLength, maxLength))


def safe_island_radius(requestedRadius, laneHalfWidth, minGap=MIN_OBSTACLE_GAP):
    """Clamp a centered circular "island" obstacle's radius so a passable
    gap of at least minGap remains on *both* sides of the lane."""
    maxRadius = laneHalfWidth - minGap
    return max(0.05, min(requestedRadius, maxRadius))


def spawn_wall(position, halfExtents, yawDeg=0, restitution=0.4):
    collision = p.createCollisionShape(p.GEOM_BOX, halfExtents=halfExtents)
    visual = p.createVisualShape(p.GEOM_BOX, halfExtents=halfExtents, rgbaColor=[0.55, 0.45, 0.28, 1])
    orientation = p.getQuaternionFromEuler([0, 0, math.radians(yawDeg)])
    wallId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision,
                                baseVisualShapeIndex=visual, basePosition=position,
                                baseOrientation=orientation)
    p.changeDynamics(wallId, -1, restitution=restitution, lateralFriction=0.4)
    return wallId


def build_hole_course(hole, holeIndex, teeXY, holeXY):
    """Spawns everything for exactly one hole's course. Returns the list of
    body ids so run_golf_round can tear them down before the next hole --
    each hole is its own separate course, not a shared board, so only one
    of these is ever in the world at a time."""
    ids = []

    dx, dy = holeXY[0] - teeXY[0], holeXY[1] - teeXY[1]
    laneLength = math.hypot(dx, dy)
    laneAngleDeg = math.degrees(math.atan2(dy, dx))
    midX, midY = (teeXY[0] + holeXY[0]) / 2, (teeXY[1] + holeXY[1]) / 2

    # A little visual variety between holes -- distinct fairway tint per hole.
    hue = [(0.16, 0.55, 0.20), (0.20, 0.58, 0.24), (0.14, 0.50, 0.30),
           (0.22, 0.52, 0.18), (0.12, 0.48, 0.26), (0.24, 0.56, 0.22)][holeIndex % 6]

    laneHalfWidth = hole.get("laneHalfWidth", DEFAULT_LANE_HALF_WIDTH)
    laneCollision = p.createCollisionShape(p.GEOM_BOX, halfExtents=[laneLength / 2 + 0.15, laneHalfWidth, 0.001])
    laneVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[laneLength / 2 + 0.15, laneHalfWidth, 0.001],
                                      rgbaColor=[*hue, 1])
    ids.append(p.createMultiBody(
        baseMass=0, baseCollisionShapeIndex=laneCollision, baseVisualShapeIndex=laneVisual,
        basePosition=[midX, midY, 0.001],
        baseOrientation=p.getQuaternionFromEuler([0, 0, math.radians(laneAngleDeg)]),
    ))

    # A lighter "mowed stripe" down the middle for a mown-grass look.
    # Deliberately visual-only (no collision shape) -- this sits directly
    # on the ball's rolling surface, layered just above the lane's real
    # collision box, so it must never introduce a physics step the ball
    # could catch on.
    stripeHalfWidth = laneHalfWidth * 0.5
    stripeVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[laneLength / 2, stripeHalfWidth, 0.0005],
                                        rgbaColor=[min(hue[0] + 0.08, 1.0), min(hue[1] + 0.08, 1.0),
                                                    min(hue[2] + 0.08, 1.0), 1])
    ids.append(p.createMultiBody(
        baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=stripeVisual,
        basePosition=[midX, midY, 0.0025],
        baseOrientation=p.getQuaternionFromEuler([0, 0, math.radians(laneAngleDeg)]),
    ))

    wallHeight = 0.10
    wallThickness = 0.025
    z = wallHeight / 2
    laneAngleRad = math.radians(laneAngleDeg)
    perp = (-math.sin(laneAngleRad), math.cos(laneAngleRad))
    forward = (math.cos(laneAngleRad), math.sin(laneAngleRad))
    farEnd = [holeXY[0] + forward[0] * 0.15, holeXY[1] + forward[1] * 0.15, z]
    ids.append(spawn_wall([midX + perp[0] * laneHalfWidth, midY + perp[1] * laneHalfWidth, z],
                           [laneLength / 2 + 0.15, wallThickness, z], yawDeg=laneAngleDeg))
    ids.append(spawn_wall([midX - perp[0] * laneHalfWidth, midY - perp[1] * laneHalfWidth, z],
                           [laneLength / 2 + 0.15, wallThickness, z], yawDeg=laneAngleDeg))
    ids.append(spawn_wall(farEnd, [wallThickness, laneHalfWidth, z], yawDeg=laneAngleDeg))

    # Every obstacle is either a cross-lane bank-shot wall (blocks the
    # straight line, offset to one side -- safe_obstacle_length() clamps it
    # so a clear, passable gap is *guaranteed* on the open side, regardless
    # of what's authored in course.py) or a centered circular "island"
    # pillar that must be routed around on either side (safe_island_radius()
    # gives the same guarantee on both sides at once). A hole-unpassable
    # obstacle can't happen again by construction, not just by careful
    # tuning -- see test_golf.py's TestObstacleGaps.
    for obstacle in hole.get("obstacles", []):
        at = obstacle["at"]
        obX = teeXY[0] + dx * at
        obY = teeXY[1] + dy * at

        if obstacle.get("shape") == "island":
            radius = safe_island_radius(obstacle.get("radius", 0.15), laneHalfWidth)
            collision = p.createCollisionShape(p.GEOM_CYLINDER, radius=radius, height=0.12)
            visual = p.createVisualShape(p.GEOM_CYLINDER, radius=radius, length=0.12,
                                          rgbaColor=[0.5, 0.42, 0.3, 1])
            islandId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=collision,
                                          baseVisualShapeIndex=visual, basePosition=[obX, obY, 0.06])
            p.changeDynamics(islandId, -1, restitution=0.3, lateralFriction=0.4)
            ids.append(islandId)
            continue

        lateralOffset = obstacle.get("lateralOffset", 0.15)
        length = safe_obstacle_length(lateralOffset, obstacle.get("length", 0.15), laneHalfWidth)
        wallX = obX + perp[0] * lateralOffset
        wallY = obY + perp[1] * lateralOffset
        ids.append(spawn_wall([wallX, wallY, wallHeight / 2], [0.03, length, wallHeight / 2], yawDeg=laneAngleDeg))

    padRadius = hole["radius"] + 0.07
    cupCollision = p.createCollisionShape(p.GEOM_CYLINDER, radius=padRadius, height=0.002)
    cupPadVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=padRadius, length=0.002, rgbaColor=[*hue, 1])
    ids.append(p.createMultiBody(baseMass=0, baseCollisionShapeIndex=cupCollision,
                                  baseVisualShapeIndex=cupPadVisual, basePosition=[holeXY[0], holeXY[1], 0.0015]))

    cupVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=hole["radius"], length=0.015, rgbaColor=[0.03, 0.03, 0.03, 1])
    ids.append(p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=cupVisual,
                                  basePosition=[holeXY[0], holeXY[1], 0.008]))
    poleVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=0.006, length=0.35, rgbaColor=[0.9, 0.9, 0.9, 1])
    ids.append(p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=poleVisual,
                                  basePosition=[holeXY[0], holeXY[1], 0.175]))
    flagVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[0.05, 0.002, 0.03], rgbaColor=[0.85, 0.1, 0.1, 1])
    ids.append(p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=flagVisual,
                                  basePosition=[holeXY[0] + 0.05, holeXY[1], 0.32]))

    teePadRadius = 0.14
    teeCollision = p.createCollisionShape(p.GEOM_CYLINDER, radius=teePadRadius, height=0.002)
    teeVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=teePadRadius, length=0.002, rgbaColor=[0.75, 0.7, 0.55, 1])
    ids.append(p.createMultiBody(baseMass=0, baseCollisionShapeIndex=teeCollision,
                                  baseVisualShapeIndex=teeVisual, basePosition=[teeXY[0], teeXY[1], 0.0015]))

    return ids


def teardown_course(bodyIds, textIds):
    for bodyId in bodyIds:
        try:
            p.removeBody(bodyId)
        except p.error:
            pass
    for textId in textIds:
        try:
            p.removeUserDebugItem(textId)
        except p.error:
            pass

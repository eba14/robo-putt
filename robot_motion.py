"""Arm-motion primitives for Robo-Putt: IK solving, joint-space motion, and
the robot's base-repositioning "stance" mechanic.

The central idea this module exists to support: before every single putt,
the robot's base relocates to a fixed distance behind the ball, facing the
shot direction (see move_base_to_stance). That guarantees every shot uses
geometrically identical, already-proven-reliable arm kinematics regardless
of where the hole actually is in world space -- it's what fixed a long
series of IK-reachability bugs earlier in this project, by construction
rather than by patching around edge cases after the fact.
"""
import math

import pybullet as p

from arm_controller import apply_control_step

END_EFFECTOR_INDEX = 6

TRANSIT_HEIGHT = 0.22   # safe travel height, well above the ball, for repositioning
REST_STEPS = 260        # steps to settle into the rest pose (needs to fully converge
                         # regardless of how far the previous swing left the arm -- a
                         # partial reset reseeds later IK solves inconsistently). A prior
                         # pass cut this to 180 for pacing and shipped it without actually
                         # watching it run (only headless/final-state tests, which can't
                         # see per-frame overshoot) -- restored to the verified-good value.
                         # Don't re-cut this without an actual visual playtest confirming
                         # it's still smooth, not just a green test suite.
APPROACH_STEPS = 300    # move into position (per leg of a lift/travel/descend move).
                         # Same reasoning as REST_STEPS above -- restored from an
                         # unverified 200.

# The robot's base relocates to this fixed distance behind the ball, facing
# it, before every single shot -- see the module docstring.
STANCE_DISTANCE = 0.32
BASE_HEIGHT = 0.05
BASE_MOVE_STEPS = 70  # floor: even a negligible reposition takes at least this many
                       # steps, so it never looks like an instant snap either


def compute_rest_pose(armId, numJoints, target):
    """One clean IK solve for a neutral elevated point, relative to the
    arm's starting base pose -- cached and reused as a fixed joint-angle
    target for the rest of the game. Because it's expressed as joint
    angles (not a world position), returning to it later reproduces the
    same *local* configuration regardless of where the base has since
    moved to. Also returns the joint limit arrays so every later IK call
    can use the same null-space bias, keeping every solve consistent."""
    lowerLimits, upperLimits, jointRanges = [], [], []
    for j in range(numJoints):
        info = p.getJointInfo(armId, j)
        lowerLimits.append(info[8])
        upperLimits.append(info[9])
        jointRanges.append(info[9] - info[8])
    restGuess = [0.0] * numJoints
    pose = p.calculateInverseKinematics(
        armId, END_EFFECTOR_INDEX, target,
        lowerLimits=lowerLimits, upperLimits=upperLimits,
        jointRanges=jointRanges, restPoses=restGuess,
        maxNumIterations=200, residualThreshold=1e-5,
    )
    return list(pose), lowerLimits, upperLimits, jointRanges


def return_to_rest(armId, numJoints, controllers, dt, restPose, camera, steps=REST_STEPS):
    for _ in range(steps):
        apply_control_step(armId, numJoints, restPose, controllers, dt)
        camera.poll_and_apply(dt)


def solve_ik(armId, targetPos, ikBias, targetOrientation=None, seedPose=None):
    """Solve IK for a position, optionally also pinning the end effector's
    orientation.

    Without an orientation target, calculateInverseKinematics only
    constrains where the end effector *is*, not which way it's facing --
    for a redundant 7-DOF arm, three independently-solved position-only
    keyframes (backswing/impact/follow-through) can each land on a
    different wrist twist, since nothing penalizes rotation. The
    Cartesian path stays smooth (that's what interpolate_joints
    guarantees) but the hand can still appear to twist/flop between
    poses -- which is exactly what a "glitchy" putt looks like, especially
    from the side where that rotation is most visible. Passing the same
    targetOrientation to every keyframe in a swing keeps the hand facing
    one consistent way throughout, so it reads as a controlled stroke.

    seedPose controls the IK null-space bias (restPoses) -- the "elbow"
    self-motion a 7-DOF arm is still free to pick even once position (and
    optionally orientation) are fully pinned down. Defaulting it to
    ikBias's static restPose (the original behavior) meant every single
    solve along a multi-leg move got re-biased toward the same one distant
    neutral configuration, regardless of where the arm actually currently
    is -- for a solve far from that neutral pose, the elbow could jump to
    a very different configuration than the one the arm is presently in.
    interpolate_joints's straight joint-space line between two such
    configurations then visibly sweeps the elbow out through the gap
    between them, which is what "the other side of the arm stretching"
    actually is -- not a bug in the interpolation itself, just a
    discontinuous target for it to interpolate toward. Passing the arm's
    own current joint angles as seedPose keeps every fresh solve biased
    toward continuing from wherever the arm already is, not snapping back
    toward a fixed distant reference."""
    restPose, lowerLimits, upperLimits, jointRanges = ikBias
    nullSpaceBias = seedPose if seedPose is not None else restPose
    kwargs = {}
    if targetOrientation is not None:
        kwargs["targetOrientation"] = targetOrientation
    return p.calculateInverseKinematics(
        armId, END_EFFECTOR_INDEX, targetPos,
        lowerLimits=lowerLimits, upperLimits=upperLimits, jointRanges=jointRanges, restPoses=nullSpaceBias,
        maxNumIterations=200, residualThreshold=1e-5, **kwargs,
    )


def move_to(armId, numJoints, controllers, dt, targetPos, steps, ikBias, camera):
    # Seed from the arm's actual current configuration, not ikBias's static
    # rest pose -- see solve_ik's docstring. This is what keeps a multi-leg
    # move (e.g. safe_move_to's transit-then-descend) from re-biasing the
    # elbow back toward a distant neutral pose partway through.
    currentAngles = [p.getJointState(armId, j)[0] for j in range(numJoints)]
    jointAngles = solve_ik(armId, targetPos, ikBias, seedPose=currentAngles)
    for _ in range(steps):
        apply_control_step(armId, numJoints, jointAngles, controllers, dt)
        camera.poll_and_apply(dt)


def interpolate_joints(armId, numJoints, controllers, dt, startAngles, endAngles, steps, camera):
    """Smoothly command a joint-space straight line between two already-
    solved poses, one step at a time.

    This -- not repeatedly re-solving IK for a handful of Cartesian
    waypoints -- is what actually makes the swing look smooth. Each fresh
    IK solve can land on a very slightly different joint configuration
    even for a nearby target (redundant 7-DOF arm), so chasing a sequence
    of separately-solved waypoints for only a few steps each shows up as
    visible per-segment snapping. Interpolating the joint angles
    themselves, solved once at each end, is continuous by construction."""
    for i in range(1, steps + 1):
        t = i / steps
        angles = [startAngles[j] + (endAngles[j] - startAngles[j]) * t for j in range(numJoints)]
        apply_control_step(armId, numJoints, angles, controllers, dt)
        camera.poll_and_apply(dt)


def safe_move_to(armId, numJoints, controllers, dt, targetXY, targetZ, ikBias, camera):
    """Reposition without sweeping through the ball: travel to the
    destination XY at a safe height, then descend straight down."""
    move_to(armId, numJoints, controllers, dt, [targetXY[0], targetXY[1], TRANSIT_HEIGHT], APPROACH_STEPS,
            ikBias, camera)
    move_to(armId, numJoints, controllers, dt, [targetXY[0], targetXY[1], targetZ], APPROACH_STEPS, ikBias, camera)


WALK_SPEED = 1.2         # m/s -- how fast the base translates during a reposition
TURN_SPEED = 100.0        # degrees/s -- how fast it turns to face the new direction


def move_base_to_stance(armId, numJoints, controllers, restPose, ballXY, direction, dt, camera,
                         animate=True, steps=None):
    """Relocate the robot's fixed base to STANCE_DISTANCE behind the ball,
    facing along `direction` (a (cos, sin) unit vector) -- the "robot
    structure moves to reach the ball" mechanic. Animated as a simple
    slide + turn so it reads as the robot repositioning itself, not a
    teleport.

    Duration scales with how far the base actually has to travel/turn
    (via WALK_SPEED/TURN_SPEED) instead of a fixed step count. A fixed
    step count made every reposition take the same amount of *time*
    regardless of distance -- fine for a short adjustment, but a longer
    walk (e.g. returning from wherever the previous hole's last stroke
    left the base to the next hole's tee, which can be several meters on
    this course) got compressed into that same short window and had to
    cover the extra ground by moving unnaturally fast, reading as a snap
    rather than a walk.

    Holds the arm's joints at restPose (actively, via apply_control_step)
    for the whole animation. Without that, the joint motors keep executing
    whatever stale torque command was last computed for the *old* base
    transform while the base is kinematically reset out from under them
    every frame -- real joint dynamics fighting a teleporting anchor is
    exactly what visible glitching/jittering looks like. Holding a fixed
    *local* pose while the base moves makes the whole arm read as rigidly
    carried along with it instead."""
    targetYaw = math.atan2(direction[1], direction[0])
    targetPos = [ballXY[0] - STANCE_DISTANCE * direction[0],
                 ballXY[1] - STANCE_DISTANCE * direction[1],
                 BASE_HEIGHT]

    currentPos, currentOrn = p.getBasePositionAndOrientation(armId)
    currentYaw = p.getEulerFromQuaternion(currentOrn)[2]
    yawDelta = ((targetYaw - currentYaw + math.pi) % (2 * math.pi)) - math.pi

    if not animate:
        p.resetBasePositionAndOrientation(armId, targetPos, p.getQuaternionFromEuler([0, 0, targetYaw]))
        return

    if steps is None:
        travelDistance = math.hypot(targetPos[0] - currentPos[0], targetPos[1] - currentPos[1])
        stepsForDistance = (travelDistance / WALK_SPEED) / dt
        stepsForTurn = (math.degrees(abs(yawDelta)) / TURN_SPEED) / dt
        steps = max(BASE_MOVE_STEPS, int(stepsForDistance), int(stepsForTurn))

    for i in range(1, steps + 1):
        t = i / steps
        pos = [currentPos[k] + (targetPos[k] - currentPos[k]) * t for k in range(3)]
        yaw = currentYaw + yawDelta * t
        p.resetBasePositionAndOrientation(armId, pos, p.getQuaternionFromEuler([0, 0, yaw]))
        apply_control_step(armId, numJoints, restPose, controllers, dt)
        camera.poll_and_apply(dt)


def attach_putter(armId):
    """A purely cosmetic putter head fixed to the end effector -- no
    collision shape, so it can't itself interfere with the ball; the
    ball's motion is driven deterministically (see ball.power_to_speed),
    not by this prop's contact physics.

    The attachment offset is small and close to the end effector's own
    frame origin (rather than offset further along the wrist) so the
    putter face reads as touching the ball at the moment the IK "impact"
    keyframe -- solved for the end effector reaching the ball's exact
    position -- is reached. A larger offset here would visibly separate
    "where the putter looks like it is" from "where impact actually
    happens", which is a more likely source of the swing looking wrong
    than any timing issue."""
    headVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[0.014, 0.05, 0.02], rgbaColor=[0.72, 0.74, 0.78, 1])
    headId = p.createMultiBody(baseMass=0, baseCollisionShapeIndex=-1, baseVisualShapeIndex=headVisual,
                                basePosition=[0, 0, 0])
    p.createConstraint(
        parentBodyUniqueId=armId, parentLinkIndex=END_EFFECTOR_INDEX,
        childBodyUniqueId=headId, childLinkIndex=-1,
        jointType=p.JOINT_FIXED, jointAxis=[0, 0, 0],
        parentFramePosition=[0, 0, -0.005], childFramePosition=[0, 0, 0],
    )
    return headId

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

from arm.controller import apply_control_step

END_EFFECTOR_INDEX = 6

# Reaching both high AND close to the arm's own base is a bad kinematic zone
# for this specific 7-DOF arm -- confirmed empirically (swept a grid of
# forward-reach/height targets and checked, via forward kinematics, whether
# calculateInverseKinematics's solution actually stayed within joint 4's
# real +-2.094 rad limit): close+high targets consistently needed joint 4
# to go to -2.3 to -2.7 rad, physically impossible, while low or far-enough
# targets converged cleanly. That's what "the arm's posture looks weird/
# unnatural" actually was -- not a rendering or a tuning issue, but PyBullet
# silently returning a joint-limit-violating "solution" for those targets
# (see solve_ik's docstring for the general-purpose fix: clamping). This
# constant specifically stays LOW (not "well above the ball" in an
# absolute sense, just meaningfully above it -- the ball is ~0.02-0.035m)
# so the lift/travel/descend waypoint in safe_move_to never lands back in
# that bad zone.
TRANSIT_HEIGHT = 0.10   # safe travel height, above the ball, for repositioning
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
SETTLE_STEPS = 200      # held at the final target, after interpolating into it, before
                         # considering a move "done". Confirmed directly this is necessary,
                         # not just cautious: interpolating a large joint-space move (e.g.
                         # returning to rest from wherever a swing left the arm) still left
                         # a real, measured residual error afterward -- up to ~0.17 rad on
                         # some joints, immediately -- because the PID hasn't fully caught up
                         # to the ramp by the time it ends. That's what "unnatural arm
                         # posture" actually was: code that assumed a commanded pose had been
                         # reached the instant the loop finished, without checking. This
                         # extra hold measurably closes it to near-exact (~0.0003 rad).

# The robot's base relocates to this fixed distance behind the ball, facing
# it, before every single shot -- see the module docstring.
#
# 0.32 (the original value) put the backswing/impact/follow-through points
# only ~0.22-0.42m in front of the base -- right at the ragged edge of a
# kinematically bad zone for this arm (reaching both close-in AND anywhere
# near the ball's low height needs joint 4 to approach its real +-2.094 rad
# limit). Confirmed directly, not assumed: ran repeated randomized trials
# (varied tee position/shot angle) measuring actual end-effector position
# error after solving/holding each swing keyframe. At 0.32, worst-case error
# across trials was ~0.18m -- a badly wrong pose, which is what "unnatural
# arm posture, especially at the moment it strikes the ball" actually was.
# At 0.50, the same trials stayed within ~0.05m worst case -- comfortably
# inside the valid zone instead of teetering on its boundary.
STANCE_DISTANCE = 0.50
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
    can clamp its own solution the same way (see solve_ik).

    Solves WITHOUT passing lowerLimits/upperLimits/jointRanges to
    calculateInverseKinematics, then clamps the raw result to those limits
    itself. That's deliberate, not an oversight: PyBullet's own "null
    space" method (triggered by passing those three together) turned out
    to converge to a badly wrong position for exactly the kind of target
    this function solves for -- confirmed directly (forward-kinematics-
    checked the returned joint angles against the actual target) -- while
    an unconstrained solve followed by a manual clamp lands close to the
    target AND stays within real joint limits. The unconstrained solve's
    own small residual (a few cm) is far preferable to the null-space
    method's much larger, silent one."""
    lowerLimits, upperLimits, jointRanges = [], [], []
    for j in range(numJoints):
        info = p.getJointInfo(armId, j)
        lowerLimits.append(info[8])
        upperLimits.append(info[9])
        jointRanges.append(info[9] - info[8])
    restGuess = [0.0] * numJoints
    pose = p.calculateInverseKinematics(
        armId, END_EFFECTOR_INDEX, target,
        restPoses=restGuess,
        maxNumIterations=200, residualThreshold=1e-5,
    )
    pose = [max(lowerLimits[j], min(upperLimits[j], pose[j])) for j in range(numJoints)]
    return pose, lowerLimits, upperLimits, jointRanges


def return_to_rest(armId, numJoints, controllers, dt, restPose, camera, steps=REST_STEPS):
    # Ramp into restPose (not a single constant-target jump) then hold it
    # for SETTLE_STEPS -- see SETTLE_STEPS's comment for why both halves
    # are necessary, not just the ramp.
    currentAngles = [p.getJointState(armId, j)[0] for j in range(numJoints)]
    interpolate_joints(armId, numJoints, controllers, dt, currentAngles, restPose, steps, camera)
    for _ in range(SETTLE_STEPS):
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
    toward a fixed distant reference.

    Deliberately does NOT pass lowerLimits/upperLimits/jointRanges to
    calculateInverseKinematics, even though ikBias carries them -- that
    combination is PyBullet's "null space" method, and it was directly
    confirmed (forward-kinematics-checked against real swing targets) to
    silently converge to solutions tens of centimeters from the actual
    target while still overshooting joint 4's real +-2.094 rad limit by
    up to half a radian. That's what an "unnatural arm posture, especially
    at the moment it strikes the ball" turned out to actually be: not a
    rendering issue, a wrong IK result the code trusted without checking.
    Solving with just position (+ the restPoses bias) converges properly;
    the clamp afterward is what actually guarantees the physical joint
    limit, cheaply, regardless of which target is asked for."""
    restPose, lowerLimits, upperLimits, jointRanges = ikBias
    nullSpaceBias = seedPose if seedPose is not None else restPose
    kwargs = {}
    if targetOrientation is not None:
        kwargs["targetOrientation"] = targetOrientation
    solution = p.calculateInverseKinematics(
        armId, END_EFFECTOR_INDEX, targetPos,
        restPoses=nullSpaceBias,
        maxNumIterations=200, residualThreshold=1e-5, **kwargs,
    )
    return [max(lowerLimits[j], min(upperLimits[j], solution[j])) for j in range(len(solution))]


def move_to(armId, numJoints, controllers, dt, targetPos, steps, ikBias, camera, seedPose=None):
    # Seed from the arm's actual current configuration by default, not
    # ikBias's static rest pose -- see solve_ik's docstring. This is what
    # keeps a multi-leg move (e.g. safe_move_to's transit-then-descend)
    # from re-biasing the elbow back toward a distant neutral pose
    # partway through.
    #
    # That default is wrong, though, for a move that deliberately crosses
    # into a very different region of the workspace than wherever the arm
    # currently is (e.g. the swing's rest-pose -> backswing-point
    # approach) -- biasing toward a current pose that belongs to a
    # different self-motion branch than the target needs can pull the
    # solver into a badly wrong local solution instead of the good one a
    # neutral seed finds cleanly (confirmed directly: measured actual
    # end-effector error after each solve, not assumed). Callers making
    # that kind of large, cross-region move should pass their own
    # seedPose (e.g. [0.0]*numJoints) to opt out of the continuity bias
    # for just that one call.
    currentAngles = [p.getJointState(armId, j)[0] for j in range(numJoints)]
    if seedPose is None:
        seedPose = currentAngles
    jointAngles = solve_ik(armId, targetPos, ikBias, seedPose=seedPose)
    # Ramp into jointAngles (not a single constant-target jump) then hold
    # it for SETTLE_STEPS -- see SETTLE_STEPS's comment for why both
    # halves are necessary, not just the ramp.
    interpolate_joints(armId, numJoints, controllers, dt, currentAngles, jointAngles, steps, camera)
    for _ in range(SETTLE_STEPS):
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


def paint_arm(armId, numJoints):
    """Recolors the arm from pybullet_data's stock KUKA-iiwa sample
    materials (a light blue/orange split, confirmed by inspecting
    getVisualShapeData directly -- not the gray industrial-arm look it's
    easy to assume from the name) to a white-shell / orange-joint /
    dark-navy-trim scheme instead -- closer to a real consumer/collaborative
    arm's look, and to this project's own reference concept art. Purely
    cosmetic: changeVisualShape never touches collision geometry, so this
    has zero effect on reach/IK/physics."""
    NAVY = [0.14, 0.16, 0.21, 1]
    WHITE = [0.93, 0.94, 0.96, 1]
    ORANGE = [1.0, 0.45, 0.08, 1]
    p.changeVisualShape(armId, -1, rgbaColor=NAVY)
    # The stock model already alternates joint colors at indices 2 and 5
    # (its own orange bands) -- keeping accents at the same joints, just
    # swapping the rest from light blue to white, preserves the model's
    # existing proportions/banding instead of fighting them.
    accentLinks = {2, 5}
    trimLinks = {numJoints - 1}
    for link in range(numJoints):
        if link in accentLinks:
            color = ORANGE
        elif link in trimLinks:
            color = NAVY
        else:
            color = WHITE
        p.changeVisualShape(armId, link, rgbaColor=color)


def attach_putter(armId):
    """A cosmetic putter head fixed to the end effector -- no collision
    shape, so it can't itself interfere with the ball; the ball's motion
    is driven deterministically (see ball.power_to_speed), not by this
    prop's contact physics.

    The attachment offset is small and close to the end effector's own
    frame origin (rather than offset further along the wrist) so the
    putter face reads as touching the ball at the moment the IK "impact"
    keyframe -- solved for the end effector reaching the ball's exact
    position -- is reached. A larger offset here would visibly separate
    "where the putter looks like it is" from "where impact actually
    happens", which is a more likely source of the swing looking wrong
    than any timing issue.

    Two details here turned out to matter far more than either looks like
    it should, confirmed directly (measured actual joint tracking error
    before/after each): baseMass=0 (a "static" body in PyBullet) combined
    with a JOINT_FIXED constraint to a body that's actively being moved
    (the arm) is an ill-posed constraint -- PyBullet has to inject a
    force into a zero-mass body to keep dragging it along, which isn't
    physically well-defined, and it showed up as a large, PERMANENT
    torque disturbance fighting every single arm movement for the rest of
    the game, not just a one-time glitch at creation. A small real mass
    fixes that. Separately, spawning the head at the world origin (while
    the arm's actual end effector was already somewhere else entirely)
    made the constraint solver slam it into place with a large one-time
    correction on top of that. Between the two, this was the single
    biggest reason the arm's motion ever looked "unnatural" -- not a
    rendering issue or a tuning issue, an ill-posed constraint quietly
    fighting the controller on every move since the moment it was
    created."""
    # halfExtents enlarged from an original [0.014, 0.05, 0.02]: measured
    # directly (a headless script comparing this body's actual position to
    # the ball's at the real impact keyframe, across all holes) that the
    # centroid-to-centroid error is already under the ball's own radius --
    # numerically it was already "touching" -- but the original head was
    # thin enough that a few mm of that margin read as a near-miss rather
    # than a clear strike. A visibly bigger, more forgiving clubface (not a
    # smaller position error, which wasn't the actual problem) is the fix.
    eeState = p.getLinkState(armId, END_EFFECTOR_INDEX, computeForwardKinematics=True)
    eePos, eeOrn = eeState[0], eeState[1]
    headVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[0.02, 0.06, 0.025], rgbaColor=[0.72, 0.74, 0.78, 1])
    headId = p.createMultiBody(baseMass=0.02, baseCollisionShapeIndex=-1, baseVisualShapeIndex=headVisual,
                                basePosition=eePos, baseOrientation=eeOrn)
    p.createConstraint(
        parentBodyUniqueId=armId, parentLinkIndex=END_EFFECTOR_INDEX,
        childBodyUniqueId=headId, childLinkIndex=-1,
        jointType=p.JOINT_FIXED, jointAxis=[0, 0, 0],
        parentFramePosition=[0, 0, -0.005], childFramePosition=[0, 0, 0],
    )
    return headId

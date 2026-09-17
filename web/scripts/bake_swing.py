"""Bakes hole 1's rest pose, stance transform, and swing keyframe joint
angles into web/src/data/hole1-swing.json -- run ONCE, offline, with the
`robotsim` conda env (needs pybullet):

    C:\\Users\\elias\\anaconda3\\envs\\robotsim\\python.exe web\\scripts\\bake_swing.py

Same one-time-generation pattern as robo_putt/course/generate_textures.py
and robo_putt/audio/generate.py -- the committed JSON is what the Three.js
side actually loads at runtime; this script never runs in the browser and
the web app has no Python dependency.

Why bake instead of solving IK live in JS: urdf-loader's URDFRobot is a
plain THREE.Object3D hierarchy with no IK solver attached (confirmed by
reading its type declarations) -- motion.py's solve_ik is already
verified-accurate, so reusing it once, offline, to produce plain numbers
is strictly simpler than standing up a second IK stack in JavaScript.

Frame note (matters for correctness, not just style): unlike the real
game -- where compute_rest_pose runs once while the arm's base still sits
at its original spawn position, and the base only relocates to the
stance transform later, in run_golf_round -- this script keeps the arm's
base AT THE STANCE for everything it bakes (rest pose included), since
M3's scope is "base placed at its stance once, statically" (no walking
back to a separate origin pose is modeled yet). compute_rest_pose's
target is therefore expressed in WORLD coordinates by rotating/
translating its usual local offset through the stance transform --
solve_ik's swing-keyframe targets need no such adjustment, since ballXY/
direction were already world coordinates in the original code.
"""
import json
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import pybullet as p
import pybullet_data

from arm.controller import build_controllers
from robo_putt.motion import compute_rest_pose, solve_ik, END_EFFECTOR_INDEX, STANCE_DISTANCE, BASE_HEIGHT
from robo_putt.game import BACKSWING_DISTANCE, FOLLOW_THROUGH_DISTANCE
from robo_putt.ball import STRIKE_HEIGHT
from robo_putt.course.layout import STAGE_TEE_XY, HOLES

MAX_KEYFRAME_ERROR = 0.10  # meters -- same bound test_golf.py's TestSwingKeyframeAccuracy uses;
                            # refuse to write output if any keyframe misses its target by more than this

OUTPUT_PATH = os.path.join(os.path.dirname(__file__), "..", "src", "data", "hole1-swing.json")


def hole_world_position(hole, teeXY):
    angle = math.radians(hole["angleDeg"])
    return (teeXY[0] + hole["distance"] * math.cos(angle), teeXY[1] + hole["distance"] * math.sin(angle))


def main():
    hole = HOLES[0]
    teeXY = STAGE_TEE_XY
    holeXY = hole_world_position(hole, teeXY)
    angle = math.atan2(holeXY[1] - teeXY[1], holeXY[0] - teeXY[0])
    direction = (math.cos(angle), math.sin(angle))

    stancePos = (
        teeXY[0] - STANCE_DISTANCE * direction[0],
        teeXY[1] - STANCE_DISTANCE * direction[1],
        BASE_HEIGHT,
    )
    stanceYaw = angle

    p.connect(p.DIRECT)
    p.setAdditionalSearchPath(pybullet_data.getDataPath())
    p.setGravity(0, 0, -9.8)
    p.setTimeStep(1.0 / 240.0)
    p.loadURDF("plane.urdf")
    armId = p.loadURDF(
        "kuka_iiwa/model.urdf",
        basePosition=list(stancePos),
        baseOrientation=p.getQuaternionFromEuler([0, 0, stanceYaw]),
        useFixedBase=True,
    )
    numJoints = p.getNumJoints(armId)
    for j in range(numJoints):
        p.setJointMotorControl2(armId, j, p.VELOCITY_CONTROL, force=0)
    build_controllers()  # unused directly (no PID stepping needed for a pure IK bake), kept
                          # so this script exercises the same import surface game.py does

    # restPose's usual target [0.38, 0, 0.22] (see game.py's call to
    # compute_rest_pose): in the real game this is solved while the base
    # sits at the world origin (x=y=0, z=BASE_HEIGHT), so its X/Y are
    # base-relative and get rotated/translated through the stance
    # transform here -- but its Z (0.22) is the empirically-verified
    # *absolute world* height that turned out to avoid the "reaching high
    # AND close" bad kinematic zone (BASE_HEIGHT is already baked into
    # what "0.22" means; it is NOT a local offset to add BASE_HEIGHT to a
    # second time -- confirmed by tracing through arm/simulation.py's own
    # basePosition=[0, 0, pedestalHeight] call). Getting this wrong sent
    # restPose's target 0.05m higher than intended and landed joint 4
    # exactly on its hard limit (0.02m end-effector error masked the
    # difference from a passing check, but the elbow reading
    # uncomfortably close to its wall was the real tell -- caught before
    # shipping, not after).
    cosYaw, sinYaw = math.cos(stanceYaw), math.sin(stanceYaw)
    localXY = (0.38, 0.0)
    restTarget = [
        stancePos[0] + localXY[0] * cosYaw - localXY[1] * sinYaw,
        stancePos[1] + localXY[0] * sinYaw + localXY[1] * cosYaw,
        0.22,
    ]
    restPose, lowerLimits, upperLimits, jointRanges = compute_rest_pose(armId, numJoints, target=restTarget)
    ikBias = (restPose, lowerLimits, upperLimits, jointRanges)

    # Actually sit the arm at restPose before solving the swing -- solve_ik's
    # convergence depends on the body's real current joint state internally,
    # not just the restPoses bias (confirmed elsewhere in this project), so
    # this must reflect what return_to_rest would have already done live.
    for j in range(numJoints):
        p.resetJointState(armId, j, restPose[j])

    backPoint = [teeXY[0] - direction[0] * BACKSWING_DISTANCE, teeXY[1] - direction[1] * BACKSWING_DISTANCE,
                 STRIKE_HEIGHT]
    impactPoint = [teeXY[0], teeXY[1], STRIKE_HEIGHT]
    followPoint = [teeXY[0] + direction[0] * FOLLOW_THROUGH_DISTANCE,
                   teeXY[1] + direction[1] * FOLLOW_THROUGH_DISTANCE, STRIKE_HEIGHT]

    # Same chaining as run_putt_animation: backswing seeded neutral (crosses
    # kinematic regions), impact/follow-through orientation-locked to
    # whatever the backswing pose actually landed on and seeded from the
    # previous keyframe (keeps the elbow configuration continuous).
    backswing = solve_ik(armId, backPoint, ikBias, seedPose=[0.0] * numJoints)
    for j in range(numJoints):
        p.resetJointState(armId, j, backswing[j])
    handOrientation = p.getLinkState(armId, END_EFFECTOR_INDEX, computeForwardKinematics=True)[1]

    impact = solve_ik(armId, impactPoint, ikBias, targetOrientation=handOrientation, seedPose=backswing)
    followThrough = solve_ik(armId, followPoint, ikBias, targetOrientation=handOrientation, seedPose=impact)

    # Verify each keyframe's real forward-kinematics position before
    # trusting any of this -- same bound TestSwingKeyframeAccuracy checks.
    errors = {}
    for name, pose, target in (("backswing", backswing, backPoint), ("impact", impact, impactPoint),
                                ("followThrough", followThrough, followPoint)):
        for j in range(numJoints):
            p.resetJointState(armId, j, pose[j])
        eePos = p.getLinkState(armId, END_EFFECTOR_INDEX, computeForwardKinematics=True)[0]
        err = math.dist(eePos, target)
        errors[name] = err
        print(f"{name}: end-effector error = {err:.4f}m (target={target}, actual={[round(c, 4) for c in eePos]})")

    if any(err > MAX_KEYFRAME_ERROR for err in errors.values()):
        print(f"\nREFUSING to write output -- a keyframe exceeded the {MAX_KEYFRAME_ERROR}m bound.")
        sys.exit(1)

    data = {
        "restPose": restPose,
        "stance": {"position": list(stancePos), "yawRad": stanceYaw},
        "backswing": backswing,
        "impact": impact,
        "followThrough": followThrough,
    }
    os.makedirs(os.path.dirname(OUTPUT_PATH), exist_ok=True)
    with open(OUTPUT_PATH, "w") as f:
        json.dump(data, f, indent=2)
    print(f"\nwrote {OUTPUT_PATH}")


if __name__ == "__main__":
    main()

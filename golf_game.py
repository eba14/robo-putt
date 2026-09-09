"""Robo-Putt: a 6-hole mini-golf mode for the KUKA iiwa arm sim.

This module is the orchestrator -- input phases, the swing sequence, and
the top-level game loop. The supporting pieces live in their own modules:
robot_motion.py (IK/joint motion + the base-repositioning stance
mechanic), course_builder.py (spawning/tearing down one hole's course at a
time), ball.py (ball physics + the deterministic power-to-speed mapping),
hud.py (the on-screen readout), camera.py (free-look camera), scores.py
(persistence), course.py (hole layout data).
"""
import math
import time

import pybullet as p

from arm_setup import setup_simulation
from arm_controller import build_controllers, apply_control_step
from course import HOLES, STAGE_TEE_XY
from scores import load_scores, save_scores, update_if_better
from robot_motion import (
    compute_rest_pose, return_to_rest, move_to, solve_ik, interpolate_joints,
    safe_move_to, move_base_to_stance, attach_putter, TRANSIT_HEIGHT, APPROACH_STEPS,
    STANCE_DISTANCE, END_EFFECTOR_INDEX,
)
from course_builder import hole_world_position, build_hole_course, teardown_course, spawn_ground_backdrop, spawn_scenery
from hud import new_hud_ids, update_hud
from ball import spawn_ball, ball_speed, distance_xy, is_sunk, animate_ball_sink, power_to_speed, STRIKE_HEIGHT
from camera import CameraController

BACKSWING_DISTANCE = 0.10       # meters behind the ball the arm draws back to
FOLLOW_THROUGH_DISTANCE = 0.10  # meters past the ball the arm continues through to
BACKSWING_PAUSE_STEPS = 20      # brief hold at the top of the backswing -- a "wind-up" beat
SWING_APPROACH_STEPS = 55       # backswing pose -> impact, joint-space interpolated
SWING_FOLLOW_STEPS = 45         # impact -> follow-through pose, joint-space interpolated

SETTLE_STEPS = 900   # max steps (3.75s) to wait for the ball to reach the hole or stop --
                      # needs headroom for a full-power shot on the longest hole (~1.8s to
                      # stop in open ground, more if it banks off a wall or two first)
STOP_SPEED = 0.01    # m/s -- below this the ball is considered stopped
MAX_STROKES = 5      # putts allowed per hole before conceding and moving on


# --- Aiming (two explicit confirm-with-Enter phases) --------------------

def aim_phase(ballXY, holeXY, dt, hudIds, camera):
    """Phase 1: adjust direction with Left/Right, Enter/Space to confirm.
    The robot doesn't move during this phase; the camera can (see
    camera.poll_and_apply, the sole per-step keyboard poll)."""
    baseAngle = math.atan2(holeXY[1] - ballXY[1], holeXY[0] - ballXY[0])
    angleOffset = 0.0
    aimLineId = hudIds["aim_line"]
    statusId = hudIds["status"]

    while True:
        keys = camera.poll_and_apply(dt)

        if keys.get(p.B3G_LEFT_ARROW, 0) & p.KEY_IS_DOWN:
            angleOffset += 0.02
        if keys.get(p.B3G_RIGHT_ARROW, 0) & p.KEY_IS_DOWN:
            angleOffset -= 0.02
        # Wrapped, not clamped -- full 360 degrees of aim. The old +/-60
        # degree clamp was a leftover from the fixed-base design, where
        # some directions genuinely couldn't be reached; the mobile base
        # (move_base_to_stance) reaches any direction equally well now, so
        # there's no reason left to restrict aim at all.
        angleOffset = ((angleOffset + math.pi) % (2 * math.pi)) - math.pi

        angle = baseAngle + angleOffset
        aimEnd = [ballXY[0] + 0.3 * math.cos(angle), ballXY[1] + 0.3 * math.sin(angle), STRIKE_HEIGHT]
        aimLineId = p.addUserDebugLine([ballXY[0], ballXY[1], STRIKE_HEIGHT], aimEnd, [1, 1, 0], lineWidth=3,
                                        replaceItemUniqueId=aimLineId)
        statusId = p.addUserDebugText("AIM: Left/Right, Enter  |  Camera: Home/End orbit, Ins/Del tilt, "
                                       "PgUp/PgDn zoom, Backspace reset",
                                       [ballXY[0], ballXY[1], STRIKE_HEIGHT + 0.08],
                                       [1, 1, 1], replaceItemUniqueId=statusId)
        hudIds["aim_line"], hudIds["status"] = aimLineId, statusId

        triggered = (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED
        if triggered:
            return angle


def power_phase(ballXY, angle, dt, hudIds, camera):
    """Phase 2: adjust a power bar with Up/Down, Enter/Space commits and
    triggers the swing. Robot doesn't move here either -- the animation
    starts only once this returns."""
    power = 0.6
    statusId = hudIds["status"]

    while True:
        keys = camera.poll_and_apply(dt)

        # Coarse adjust with Up/Down; hold Left/Right at the same time for
        # fine adjustment -- more range at both ends (down to a near-dead
        # tap, or comfortably pinned at full send) and finer control in
        # between than a single fixed step size gives.
        fineHeld = (keys.get(p.B3G_LEFT_ARROW, 0) | keys.get(p.B3G_RIGHT_ARROW, 0)) & p.KEY_IS_DOWN
        step = 0.002 if fineHeld else 0.012
        if keys.get(p.B3G_UP_ARROW, 0) & p.KEY_IS_DOWN:
            power = min(1.0, power + step)
        if keys.get(p.B3G_DOWN_ARROW, 0) & p.KEY_IS_DOWN:
            power = max(0.03, power - step)

        barLength = 0.05 + 0.25 * power
        barEnd = [ballXY[0] + barLength * math.cos(angle), ballXY[1] + barLength * math.sin(angle), STRIKE_HEIGHT]
        hudIds["aim_line"] = p.addUserDebugLine([ballXY[0], ballXY[1], STRIKE_HEIGHT], barEnd, [1, 0.5, 0],
                                                 lineWidth=5, replaceItemUniqueId=hudIds["aim_line"])
        statusId = p.addUserDebugText(f"POWER: {int(power * 100)}% -- Up/Down, then Enter to putt",
                                       [ballXY[0], ballXY[1], STRIKE_HEIGHT + 0.08], [1, 1, 1],
                                       replaceItemUniqueId=statusId)
        hudIds["status"] = statusId

        triggered = (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED
        if triggered:
            return power


# --- Gameplay -------------------------------------------------------

def run_putt_animation(armId, numJoints, controllers, dt, ballId, ballXY, angle, power, ikBias, camera):
    """The scripted putter swing: stance -> backswing -> brief pause ->
    strike through the ball (launch velocity set right here, at the visual
    moment of impact) -> follow-through -> retract. Looks like a putt;
    the outcome is decided by `power`, not by whether the animated arm
    happens to graze the ball correctly.

    Every keyframe pose (backswing, impact, follow-through) is solved with
    IK exactly once; the arm travels between them via joint-space
    interpolation (interpolate_joints), not by re-solving IK for a chain
    of Cartesian waypoints -- that's what makes the motion read as one
    continuous putting stroke instead of a series of small snaps."""
    direction = (math.cos(angle), math.sin(angle))
    restPose = ikBias[0]
    move_base_to_stance(armId, numJoints, controllers, restPose, ballXY, direction, dt, camera)

    backPoint = [ballXY[0] - direction[0] * BACKSWING_DISTANCE,
                 ballXY[1] - direction[1] * BACKSWING_DISTANCE, STRIKE_HEIGHT]
    impactPoint = [ballXY[0], ballXY[1], STRIKE_HEIGHT]
    followPoint = [ballXY[0] + direction[0] * FOLLOW_THROUGH_DISTANCE,
                   ballXY[1] + direction[1] * FOLLOW_THROUGH_DISTANCE, STRIKE_HEIGHT]

    safe_move_to(armId, numJoints, controllers, dt, backPoint[:2], STRIKE_HEIGHT, ikBias, camera)
    backAngles = [p.getJointState(armId, i)[0] for i in range(numJoints)]  # where safe_move_to actually landed

    # Pin every keyframe to the SAME orientation the arm naturally landed on
    # for the backswing pose. calculateInverseKinematics only constrains
    # position by default -- three independently solved position-only
    # keyframes can each land on a different wrist twist (the redundant
    # 7-DOF arm has to resolve that extra freedom *somehow*), which reads
    # as the hand flopping/rotating between poses even though the Cartesian
    # path itself is smooth. Locking orientation here is what actually
    # makes the putter face stay consistently oriented through the whole
    # stroke, like a real putt, instead of "smooth position, glitchy hand".
    handOrientation = p.getLinkState(armId, END_EFFECTOR_INDEX, computeForwardKinematics=True)[1]
    impactAngles = solve_ik(armId, impactPoint, ikBias, targetOrientation=handOrientation)
    followAngles = solve_ik(armId, followPoint, ikBias, targetOrientation=handOrientation)

    for _ in range(BACKSWING_PAUSE_STEPS):
        apply_control_step(armId, numJoints, backAngles, controllers, dt)
        camera.poll_and_apply(dt)

    interpolate_joints(armId, numJoints, controllers, dt, backAngles, impactAngles, SWING_APPROACH_STEPS, camera)

    speed = power_to_speed(power)
    p.resetBaseVelocity(ballId, linearVelocity=[speed * direction[0], speed * direction[1], 0])

    interpolate_joints(armId, numJoints, controllers, dt, impactAngles, followAngles, SWING_FOLLOW_STEPS, camera)
    move_to(armId, numJoints, controllers, dt, [followPoint[0], followPoint[1], TRANSIT_HEIGHT], APPROACH_STEPS,
            ikBias, camera)


def attempt_hole(armId, numJoints, controllers, dt, hole, teeXY, holeXY, restPose, ikBias, hudIds,
                  bestForHole, startTime, camera):
    ballId = spawn_ball(teeXY)
    # The arm's swing animation deliberately sweeps right through the
    # ball's position (it's a waypoint in the swing path) for visual
    # timing -- but the ball's actual motion is driven entirely by the
    # deterministic velocity set in run_putt_animation, not by contact.
    # Without this, the arm's real (collidable) links would additionally
    # shove the ball via incidental contact on top of that, both before
    # and after the "official" impact moment -- exactly the kind of
    # interference the robot shouldn't cause outside of the shot the
    # player actually made.
    for linkIndex in range(-1, numJoints):
        p.setCollisionFilterPair(armId, ballId, linkIndex, -1, enableCollision=0)
    strokes = 0
    sunk = False

    while strokes < MAX_STROKES and not sunk:
        return_to_rest(armId, numJoints, controllers, dt, restPose, camera)

        ballPos, _ = p.getBasePositionAndOrientation(ballId)
        ballXY = list(ballPos[:2])

        # Walk up to the ball *before* aiming starts, not only right before
        # swinging -- otherwise the robot is still standing wherever the
        # previous hole left it for the entire aim/power input, which reads
        # as broken/disconnected rather than "the robot moved to reach the
        # ball". Faces the default (toward-hole) direction for now; the
        # swing's own move_base_to_stance call re-faces it precisely once
        # the player's actual aim is known, which by then is only a small
        # adjustment from here.
        defaultAngle = math.atan2(holeXY[1] - ballXY[1], holeXY[0] - ballXY[0])
        defaultDirection = (math.cos(defaultAngle), math.sin(defaultAngle))
        move_base_to_stance(armId, numJoints, controllers, restPose, ballXY, defaultDirection, dt, camera)

        angle = aim_phase(ballXY, holeXY, dt, hudIds, camera)
        power = power_phase(ballXY, angle, dt, hudIds, camera)
        strokes += 1

        bestStrokes = bestForHole["best_strokes"] if bestForHole else None
        bestTime = bestForHole["best_time"] if bestForHole else 0.0
        elapsed = time.time() - startTime
        update_hud(hudIds, teeXY, strokes, elapsed, hole["name"], hole["difficulty"], bestStrokes, bestTime)

        run_putt_animation(armId, numJoints, controllers, dt, ballId, ballXY, angle, power, ikBias, camera)

        startedMoving = False
        for step in range(SETTLE_STEPS):
            keys = p.getKeyboardEvents()
            camera.handle_keys(keys, dt)
            pos, _ = p.getBasePositionAndOrientation(ballId)
            camera.follow(pos)
            camera.apply()
            p.stepSimulation()
            time.sleep(dt)

            speed = ball_speed(ballId)
            if speed > STOP_SPEED:
                startedMoving = True
            if is_sunk(pos, holeXY, hole["radius"], speed):
                sunk = True
                animate_ball_sink(ballId, holeXY, dt)
                break
            if startedMoving and speed < STOP_SPEED and step > 20:
                break

    if sunk:
        p.addUserDebugText("SUNK!", [holeXY[0], holeXY[1], 0.2], textColorRGB=[0, 0.8, 0],
                            textSize=1.6, lifeTime=2.5)
    else:
        p.addUserDebugText("Gave up", [holeXY[0], holeXY[1], 0.2], textColorRGB=[0.8, 0, 0],
                            textSize=1.4, lifeTime=2.5)
    p.removeBody(ballId)

    return sunk, strokes


def run_golf_round():
    armId = setup_simulation(
        includeTable=False,
        backgroundColor=(0.43, 0.63, 0.81),   # sunny but not blown-out
        groundColor=(0.32, 0.38, 0.23),       # only visible past the ground backdrop's edge -- blends with it
        extraConnectOptions=" --opengl2",     # more stable GUI backend on some Intel-integrated-graphics setups
    )
    numJoints = p.getNumJoints(armId)
    controllers = build_controllers()
    dt = 1.0 / 240.0

    p.configureDebugVisualizer(p.COV_ENABLE_SHADOWS, 1)
    spawn_ground_backdrop()
    spawn_scenery()

    camera = CameraController()

    restPose, lowerLimits, upperLimits, jointRanges = compute_rest_pose(
        armId, numJoints, target=[STANCE_DISTANCE * 0.6, 0, 0.30])
    ikBias = (restPose, lowerLimits, upperLimits, jointRanges)
    return_to_rest(armId, numJoints, controllers, dt, restPose, camera)
    attach_putter(armId)

    scoreData = load_scores()
    hudIds = new_hud_ids()

    print(f"Robo-Putt: {len(HOLES)} separate holes.")
    print("  Putt:   Aim with Left/Right, Enter to confirm; Power with Up/Down, Enter to putt.")
    print("  Camera: Home/End orbit, Insert/Delete tilt, Page Up/Down zoom, "
          "Backspace resets to this hole's default view.")
    startTime = time.time()
    results = []

    try:
        for holeIndex, hole in enumerate(HOLES):
            teeXY = STAGE_TEE_XY
            holeXY = hole_world_position(hole, teeXY)
            bodyIds = build_hole_course(hole, holeIndex, teeXY, holeXY)
            textId = p.addUserDebugText(f"{hole['name']} ({hole['difficulty']})", [holeXY[0], holeXY[1], 0.25],
                                         textColorRGB=[1, 1, 1], textSize=1.2)

            midX, midY = (teeXY[0] + holeXY[0]) / 2, (teeXY[1] + holeXY[1]) / 2
            camera.recenter((midX, midY), distance_xy(teeXY, holeXY))

            # Explicitly clear the aim-line/status text rather than trusting
            # replaceItemUniqueId to visually update cleanly across a big
            # jump to a completely different hole's location -- seen in
            # practice to sometimes leave the old one lingering instead of
            # moving. Forces a fresh item for this hole.
            for key in ("aim_line", "status"):
                if hudIds[key] != -1:
                    try:
                        p.removeUserDebugItem(hudIds[key])
                    except p.error:
                        pass
                    hudIds[key] = -1

            bestForHole = scoreData["holes"].get(hole["name"])
            print(f"\n{hole['name']} ({hole['difficulty']}) -- go!")
            sunk, strokes = attempt_hole(armId, numJoints, controllers, dt, hole, teeXY, holeXY, restPose, ikBias,
                                          hudIds, bestForHole, startTime, camera)
            elapsed = time.time() - startTime
            results.append((hole["name"], sunk, strokes, elapsed))
            print(f"  {'SUNK' if sunk else 'gave up'} in {strokes} stroke(s) -- {elapsed:.1f}s elapsed")

            teardown_course(bodyIds, [textId])
    except p.error as exc:
        # The GUI's shared-memory connection can drop out from under the
        # script (seen in practice on some Intel-integrated-graphics setups)
        # -- report it plainly instead of a raw traceback, and don't save a
        # partial/aborted round as if it were a completed one.
        print(f"\nLost connection to the PyBullet window ({exc}). "
              "If this keeps happening, try closing other GPU-heavy apps, or "
              "re-run after a moment -- this is a GUI/driver hiccup, not a game-logic error.")
        return

    totalTime = time.time() - startTime
    sunkCount = sum(1 for _, sunk, _, _ in results if sunk)
    totalStrokes = sum(strokes for _, _, strokes, _ in results)

    print("\n=== Round complete ===")
    for name, sunk, strokes, elapsed in results:
        print(f"  {name}: {'sunk' if sunk else 'gave up'} in {strokes} stroke(s) (t={elapsed:.1f}s)")
    print(f"Score: {sunkCount}/{len(HOLES)} sunk, {totalStrokes} total strokes, {totalTime:.1f}s")

    perHole = {name: (strokes, elapsed) for name, _, strokes, elapsed in results}
    previousBest = scoreData.get("best_total_strokes")
    scoreData = update_if_better(scoreData, totalStrokes, totalTime, perHole)
    save_scores(scoreData)
    newBest = previousBest is None or totalStrokes < previousBest

    summary = f"Score: {sunkCount}/{len(HOLES)}   Strokes: {totalStrokes}   Time: {totalTime:.1f}s"
    if newBest:
        summary += "   New best!"
    try:
        p.addUserDebugText(summary, [STAGE_TEE_XY[0] - 0.1, STAGE_TEE_XY[1], 0.4],
                            textColorRGB=[1, 1, 1], textSize=1.6, lifeTime=0)
    except p.error:
        pass
    print(summary)

    print("Round finished. Close the PyBullet window when you're done looking.")
    try:
        while p.isConnected():
            time.sleep(1.0 / 60.0)
    except p.error:
        pass


if __name__ == "__main__":
    run_golf_round()

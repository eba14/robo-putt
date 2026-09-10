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
# Slower than earlier passes (was 20/55/45, ~0.5s total) on purpose: this is
# joint-space interpolation between IK-solved-once keyframes either way (see
# interpolate_joints), so slowing it down is a pure pacing change with no
# controller-tracking risk the way *cutting* steps would have -- it only
# makes the PID's job easier, not harder. ~0.875s total reads as a deliberate,
# careful putting stroke instead of a rushed flick.
BACKSWING_PAUSE_STEPS = 35      # brief hold at the top of the backswing -- a "wind-up" beat
SWING_APPROACH_STEPS = 100      # backswing pose -> impact, joint-space interpolated
SWING_FOLLOW_STEPS = 75         # impact -> follow-through pose, joint-space interpolated

SETTLE_STEPS = 900   # max steps (3.75s) to wait for the ball to reach the hole or stop --
                      # needs headroom for a full-power shot on the longest hole (~1.8s to
                      # stop in open ground, more if it banks off a wall or two first)
STOP_SPEED = 0.03    # m/s -- below this the ball is considered stopped. Raised from an
                      # original 0.01: linearDamping decays speed exponentially, so the
                      # last stretch down to a strict 0.01 was a long, barely-visible
                      # creep that mostly just made a clear miss feel like a slow wait --
                      # 0.03 is still imperceptible motion but reaches it noticeably sooner.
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
        statusId = p.addUserDebugText("AIM: Left/Right, Enter  |  Camera: ,/. orbit, ;/' tilt, "
                                       "-/= zoom, / reset",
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


# --- Intro / start screens -------------------------------------------

HOLE_INTRO_SECONDS = 1.8   # how long a hole's title card lingers before play auto-starts


def wait_for_start(dt, camera):
    """The round's "start button": a title screen that blocks on Enter/
    Space before anything (including the round timer) begins, so the
    player has a moment to get oriented -- try the camera, read the
    controls -- without that time counting against them.

    Explicitly frames the camera here rather than trusting whatever the
    CameraController constructor's distance happened to default to: text
    placed in world space is only actually on-screen if it's inside
    whatever frustum the camera's current distance/target produce, and a
    tight default zoom (built for framing the arm alone) cut this text
    off-frame entirely -- confirmed by an actual screenshot of the
    running game, not assumed. Widening the distance and keeping the text
    close to the target (not offset out at the tee's own position, which
    can sit outside a tighter frame) is what actually guarantees it's
    visible regardless of that default."""
    # Offset well clear of the arm itself (which sits right at the origin)
    # rather than centered on it -- the title card used to overlap the
    # arm's own links. Each line is its own addUserDebugText call with a
    # tight, deliberate z-step between them: a single call with an
    # embedded "\n" spaces multi-line debug text much farther apart than
    # it looks like it should at this textSize, pushing later lines
    # uncomfortably close to (or past) the edge of frame.
    textX, textY = 0.85, 0.0
    camera.target = [textX, textY, 0.2]
    camera.distance = 2.8
    camera.apply()
    ids = [
        p.addUserDebugText("ROBO-PUTT", [textX, textY, 0.46], textColorRGB=[1, 1, 1], textSize=1.8),
        p.addUserDebugText("Press ENTER to start", [textX, textY, 0.33], textColorRGB=[1, 1, 0.4], textSize=1.3),
        p.addUserDebugText("Aim: Left/Right, Enter   Power: Up/Down, Enter",
                            [textX, textY, 0.20], textColorRGB=[0.85, 0.85, 0.85], textSize=1.0),
        p.addUserDebugText("Camera: drag/scroll, or ,/. ;/' -/= /",
                            [textX, textY, 0.09], textColorRGB=[0.85, 0.85, 0.85], textSize=1.0),
    ]
    while True:
        keys = camera.poll_and_apply(dt)
        if (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED:
            break
    for itemId in ids:
        p.removeUserDebugItem(itemId)


def show_hole_intro(hole, holeIndex, totalHoles, holeXY, dt, camera):
    """A brief title card naming the upcoming hole (number, name, par)
    before play begins on it -- auto-advances after HOLE_INTRO_SECONDS,
    or immediately on Enter/Space for a player who doesn't need it."""
    title = f"HOLE {holeIndex + 1} of {totalHoles}: {hole['name']}"
    subtitle = f"Par {hole.get('par', '?')}  --  {hole['difficulty']}"
    titleId = p.addUserDebugText(title, [holeXY[0], holeXY[1], 0.45], textColorRGB=[1, 1, 0.35], textSize=1.6)
    subtitleId = p.addUserDebugText(subtitle, [holeXY[0], holeXY[1], 0.38], textColorRGB=[1, 1, 1], textSize=1.2)
    for _ in range(int(HOLE_INTRO_SECONDS / dt)):
        keys = camera.poll_and_apply(dt)
        if (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED:
            break
    p.removeUserDebugItem(titleId)
    p.removeUserDebugItem(subtitleId)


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
    # Chain each solve's null-space seed from the previous keyframe (not
    # ikBias's static rest pose) -- keeps the elbow configuration
    # continuous through the whole swing instead of letting each
    # independently-biased solve jump to a different self-motion branch,
    # which is what made the arm's far side look like it was "stretching"
    # between keyframes. See robot_motion.solve_ik's docstring.
    impactAngles = solve_ik(armId, impactPoint, ikBias, targetOrientation=handOrientation, seedPose=backAngles)
    followAngles = solve_ik(armId, followPoint, ikBias, targetOrientation=handOrientation, seedPose=impactAngles)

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
        update_hud(hudIds, teeXY, strokes, elapsed, hole["name"], hole["difficulty"], bestStrokes, bestTime,
                   par=hole.get("par"))

        run_putt_animation(armId, numJoints, controllers, dt, ballId, ballXY, angle, power, ikBias, camera)

        startedMoving = False
        for step in range(SETTLE_STEPS):
            pos, _ = p.getBasePositionAndOrientation(ballId)
            camera.poll_and_apply(dt, followPosition=pos)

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
        # NOT --opengl2: confirmed directly (a side-by-side screenshot test,
        # not assumed) that PyBullet's "limited OpenGL2 fallback" renderer
        # silently drops every single addUserDebugText call -- it was
        # added for GUI stability on some Intel-integrated-graphics setups,
        # but the cost was every HUD/status/instruction/hole-name text in
        # the entire game rendering invisibly the whole time, which is a
        # far worse problem than the rare disconnect it was guarding
        # against. The try/except around the round loop below still
        # catches that disconnect if it happens on the real renderer.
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
    print("  Camera: drag to orbit, scroll/pinch to zoom (trackpad works too) -- or")
    print("          ,/. orbit, ;/' tilt, -/= zoom, / resets to this hole's default view.")

    wait_for_start(dt, camera)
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

            show_hole_intro(hole, holeIndex, len(HOLES), holeXY, dt, camera)

            bestForHole = scoreData["holes"].get(hole["name"])
            print(f"\nHole {holeIndex + 1}/{len(HOLES)}: {hole['name']} ({hole['difficulty']}, "
                  f"par {hole.get('par', '?')}) -- go!")
            sunk, strokes = attempt_hole(armId, numJoints, controllers, dt, hole, teeXY, holeXY, restPose, ikBias,
                                          hudIds, bestForHole, startTime, camera)
            elapsed = time.time() - startTime
            results.append((hole["name"], sunk, strokes, elapsed, hole.get("par")))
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
    sunkCount = sum(1 for _, sunk, _, _, _ in results if sunk)
    totalStrokes = sum(strokes for _, _, strokes, _, _ in results)
    totalPar = sum(par for _, _, _, _, par in results if par is not None)

    print("\n=== Round complete ===")
    for name, sunk, strokes, elapsed, par in results:
        parStr = f", par {par} ({strokes - par:+d})" if par is not None else ""
        print(f"  {name}: {'sunk' if sunk else 'gave up'} in {strokes} stroke(s){parStr} (t={elapsed:.1f}s)")
    vsPar = f" ({totalStrokes - totalPar:+d} vs par {totalPar})" if totalPar else ""
    print(f"Score: {sunkCount}/{len(HOLES)} sunk, {totalStrokes} total strokes{vsPar}, {totalTime:.1f}s")

    perHole = {name: (strokes, elapsed) for name, _, strokes, elapsed, _ in results}
    previousBest = scoreData.get("best_total_strokes")
    scoreData = update_if_better(scoreData, totalStrokes, totalTime, perHole)
    save_scores(scoreData)
    newBest = previousBest is None or totalStrokes < previousBest

    summary = f"Score: {sunkCount}/{len(HOLES)}   Strokes: {totalStrokes}{vsPar}   Time: {totalTime:.1f}s"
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

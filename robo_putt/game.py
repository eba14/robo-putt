"""Robo-Putt: a 6-hole mini-golf mode for the KUKA iiwa arm sim.

This module is the orchestrator -- input phases, the swing sequence, and
the top-level game loop. The supporting pieces live in their own modules,
all within this package: motion.py (IK/joint motion + the
base-repositioning stance mechanic), course/ (hole layout data, spawning/
tearing down one hole's course, obstacle variety, the shared palette --
see course/__init__.py), ball.py (ball physics + the deterministic
power-to-speed mapping), audio/ (procedurally-synthesized SFX/ambient),
fx.py (impact/sink visual "juice"), hud_window.py (the separate 2D HUD
window), camera.py (free-look camera), scores.py (persistence). The
reusable KUKA arm control layer (IK-independent simulation setup +
PID/gravity-comp control) lives one level up, in arm/.
"""
import math
import time

import pybullet as p

from arm.simulation import setup_simulation
from arm.controller import build_controllers, apply_control_step
from robo_putt.course import HOLES, STAGE_TEE_XY, DEFAULT_LANE_HALF_WIDTH
from robo_putt.scores import load_scores, save_scores, update_if_better
from robo_putt.motion import (
    compute_rest_pose, return_to_rest, move_to, solve_ik, interpolate_joints,
    move_base_to_stance, attach_putter, paint_arm, TRANSIT_HEIGHT, APPROACH_STEPS,
    END_EFFECTOR_INDEX,
)
from robo_putt.course.builder import (
    hole_world_position, build_hole_course, teardown_course, spawn_ground_backdrop, spawn_scenery,
)
from robo_putt.ball import (
    spawn_ball, ball_speed, distance_xy, is_sunk, is_out_of_bounds, animate_ball_sink, power_to_speed,
    power_to_distance, power_color, STRIKE_HEIGHT, apply_sand_effect,
)
from robo_putt.camera import CameraController
from robo_putt.hud_window import HudWindow
from robo_putt.audio import AudioManager
from robo_putt import fx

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

def aim_phase(ballXY, holeXY, dt, hudIds, camera, hudWindow, audio):
    """Phase 1: adjust direction with Left/Right, Enter/Space to confirm.
    The robot doesn't move during this phase; the camera can (see
    camera.poll_and_apply, the sole per-step keyboard poll). The aim line
    itself stays a 3D debug line -- it's a directional indicator tied to
    the ball/hole geometry, genuinely at home in the 3D view -- but the
    instructional text moves to hudWindow's separate 2D panel (see its
    module docstring for why: a 3D-anchored status line kept drifting
    into/behind the robot depending on camera angle no matter where it
    was placed)."""
    baseAngle = math.atan2(holeXY[1] - ballXY[1], holeXY[0] - ballXY[0])
    angleOffset = 0.0
    aimLineId = hudIds["aim_line"]
    hudWindow.set_prompt("AIM -- Left/Right to adjust, Enter/Space to confirm")
    hudWindow.refresh()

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
        hudIds["aim_line"] = aimLineId

        triggered = (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED
        if triggered:
            audio.play("ui_confirm")
            return angle


def power_phase(ballXY, angle, dt, hudIds, camera, hudWindow, audio):
    """Phase 2: adjust power with Up/Down, Enter/Space commits and
    triggers the swing. Robot doesn't move here either -- the animation
    starts only once this returns.

    The power line's length and landing marker are the ball's actual
    predicted roll distance (power_to_distance), not an arbitrary bar
    scale -- so what the player sees lines up with where the ball will
    really end up (in the open, ignoring obstacles/walls it might bank
    off along the way); both stay 3D debug lines for the same reason the
    aim line does. The power percentage and a real filled meter bar,
    though, live in hudWindow's 2D panel now (see its module docstring).
    Starts at a near-dead-stop tap (1%) rather than a default mid-power
    guess -- Up is the only way to add power, so nothing ever launches
    harder than the player deliberately dialed in."""
    power = 0.01
    markerId = hudIds.get("landing_marker", -1)
    heldSteps = 0

    while True:
        keys = camera.poll_and_apply(dt)

        # A single key each for up/down, no modifier -- the step itself
        # ramps up the longer the key stays held, so a quick tap nudges
        # precisely and holding it down sweeps the range quickly, both
        # from the same key instead of needing a second key held at once.
        upHeld = keys.get(p.B3G_UP_ARROW, 0) & p.KEY_IS_DOWN
        downHeld = keys.get(p.B3G_DOWN_ARROW, 0) & p.KEY_IS_DOWN
        heldSteps = heldSteps + 1 if (upHeld or downHeld) else 0
        step = min(0.012, 0.0015 + heldSteps * 0.00004)
        if upHeld:
            power = min(1.0, power + step)
        if downHeld:
            power = max(0.01, power - step)

        predictedDistance = power_to_distance(power)
        color = power_color(power)
        barEnd = [ballXY[0] + predictedDistance * math.cos(angle),
                  ballXY[1] + predictedDistance * math.sin(angle), STRIKE_HEIGHT]
        hudIds["aim_line"] = p.addUserDebugLine([ballXY[0], ballXY[1], STRIKE_HEIGHT], barEnd, color,
                                                 lineWidth=5, replaceItemUniqueId=hudIds["aim_line"])
        # A small cross at the predicted landing point -- a plain line has
        # no clear "end", so this is what actually reads as "the ball
        # stops about here" rather than just a longer or shorter line.
        crossSize = 0.02
        perp = (-math.sin(angle), math.cos(angle))
        markerId = p.addUserDebugLine(
            [barEnd[0] - perp[0] * crossSize, barEnd[1] - perp[1] * crossSize, STRIKE_HEIGHT],
            [barEnd[0] + perp[0] * crossSize, barEnd[1] + perp[1] * crossSize, STRIKE_HEIGHT],
            color, lineWidth=4, replaceItemUniqueId=markerId,
        )
        hudIds["landing_marker"] = markerId
        hudWindow.set_prompt("POWER -- Up/Down to adjust, Enter/Space to putt")
        hudWindow.set_power(power, predictedDistance)
        hudWindow.refresh()

        triggered = (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED
        if triggered:
            p.removeUserDebugItem(markerId)
            hudIds["landing_marker"] = -1
            hudWindow.clear_power()
            audio.play("ui_confirm")
            return power


# --- Intro / start screens -------------------------------------------

HOLE_INTRO_SECONDS = 1.8   # how long a hole's title card lingers before play auto-starts


def wait_for_start(dt, camera, hudWindow):
    """The round's "start button": a title screen that blocks on Enter/
    Space before anything (including the round timer) begins, so the
    player has a moment to get oriented -- try the camera, read the
    controls -- without that time counting against them.

    Drawn entirely in hudWindow's 2D panel now, not as 3D debug text --
    no more hunting for a camera framing/world-position combination that
    happens to keep the title on-screen and clear of the arm; a fixed
    screen position has no such problem to begin with."""
    hudWindow.show_title([
        ("ROBO-PUTT", "title", (255, 255, 255)),
        ("Press ENTER to start", "header", (255, 255, 100)),
        ("Aim: Left/Right, Enter   Power: Up/Down, Enter", "body", (215, 215, 215)),
        ("Camera: Alt+drag to orbit, scroll to zoom (or -/= keys)", "body", (215, 215, 215)),
        ("Sound: M to mute/unmute   --   Help: H any time", "body", (215, 215, 215)),
    ])
    hudWindow.refresh()
    while True:
        keys = camera.poll_and_apply(dt)
        if (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED:
            break
    hudWindow.show_title(None)


def show_hole_intro(hole, holeIndex, totalHoles, dt, camera, hudWindow):
    """A brief title card naming the upcoming hole (number, name, par)
    before play begins on it -- auto-advances after HOLE_INTRO_SECONDS,
    or immediately on Enter/Space for a player who doesn't need it."""
    hudWindow.show_title([
        (f"HOLE {holeIndex + 1} of {totalHoles}", "header", (255, 255, 100)),
        (hole["name"], "title", (255, 255, 255)),
        (f"Par {hole.get('par', '?')}  --  {hole['difficulty']}", "body", (215, 215, 215)),
    ])
    hudWindow.refresh()
    for _ in range(int(HOLE_INTRO_SECONDS / dt)):
        keys = camera.poll_and_apply(dt)
        if (keys.get(p.B3G_SPACE, 0) | keys.get(p.B3G_RETURN, 0)) & p.KEY_WAS_TRIGGERED:
            break
    hudWindow.show_title(None)


# --- Gameplay -------------------------------------------------------

def run_putt_animation(armId, numJoints, controllers, dt, ballId, ballXY, angle, power, ikBias, camera, audio):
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

    # Straight to the backswing point, not via safe_move_to's usual lift/
    # travel/descend -- two reasons. First, there's no collision risk to
    # guard against here: attempt_hole disables all arm-ball collision for
    # the whole hole, so nothing is actually protected by detouring above
    # the ball first. Second, and more importantly, that detour requires
    # reaching TRANSIT_HEIGHT at a position close to the base, which
    # measurably is NOT reachable within joint 4's real limit at this
    # stance -- forcing it produced the "unnatural posture, especially at
    # the moment it strikes the ball" the swing used to have.
    #
    # seedPose=zeros (not the default current-angles continuity bias) is
    # also deliberate: the rest pose the arm is holding right now and the
    # backswing point sit in different regions of the arm's workspace, and
    # biasing toward "stay near the current pose" pulled the solver into a
    # badly wrong solution for this specific jump (confirmed by measuring
    # actual end-effector error, not assumed) -- a neutral seed converges
    # cleanly. This is the ONE solve in the whole swing that should skip
    # continuity, precisely because it's the one crossing between regions;
    # every solve after this (impact, follow-through) is a small move
    # within the same region and correctly keeps chaining from the
    # previous keyframe, below.
    move_to(armId, numJoints, controllers, dt, backPoint, APPROACH_STEPS, ikBias, camera,
            seedPose=[0.0] * numJoints)
    backAngles = [p.getJointState(armId, i)[0] for i in range(numJoints)]  # where move_to actually landed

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

    audio.play("swing_whoosh")
    for _ in range(BACKSWING_PAUSE_STEPS):
        apply_control_step(armId, numJoints, backAngles, controllers, dt)
        camera.poll_and_apply(dt)

    interpolate_joints(armId, numJoints, controllers, dt, backAngles, impactAngles, SWING_APPROACH_STEPS, camera)

    speed = power_to_speed(power)
    p.resetBaseVelocity(ballId, linearVelocity=[speed * direction[0], speed * direction[1], 0])
    audio.play("putt_impact")
    fx.spawn_burst(impactPoint, color=[1, 1, 1], count=6, radius=0.04)
    camera.shake()

    interpolate_joints(armId, numJoints, controllers, dt, impactAngles, followAngles, SWING_FOLLOW_STEPS, camera)
    move_to(armId, numJoints, controllers, dt, [followPoint[0], followPoint[1], TRANSIT_HEIGHT], APPROACH_STEPS,
            ikBias, camera)


def attempt_hole(armId, numJoints, controllers, dt, hole, teeXY, holeXY, restPose, ikBias, hudIds,
                  bestForHole, startTime, camera, hudWindow, audio, hazardZones):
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
    laneHalfWidth = hole.get("laneHalfWidth", DEFAULT_LANE_HALF_WIDTH)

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

        angle = aim_phase(ballXY, holeXY, dt, hudIds, camera, hudWindow, audio)
        power = power_phase(ballXY, angle, dt, hudIds, camera, hudWindow, audio)
        strokes += 1

        bestStrokes = bestForHole["best_strokes"] if bestForHole else None
        bestTime = bestForHole["best_time"] if bestForHole else 0.0
        elapsed = time.time() - startTime
        hudWindow.set_header(hole["name"], hole["difficulty"], hole.get("par"), strokes, elapsed,
                              bestStrokes, bestTime)
        hudWindow.clear_prompt()
        hudWindow.refresh()

        run_putt_animation(armId, numJoints, controllers, dt, ballId, ballXY, angle, power, ikBias, camera, audio)

        startedMoving = False
        wasWallContact = False
        wasInSand = False
        trailSample = {"pos": None, "elapsed": 0.0}
        for step in range(SETTLE_STEPS):
            camera.poll_and_apply(dt)
            pos, _ = p.getBasePositionAndOrientation(ballId)
            trailSample = fx.maybe_emit_trail(ballId, trailSample, dt)

            isInSand = apply_sand_effect(ballId, pos[:2], hazardZones, wasInSand)
            if isInSand and not wasInSand:
                audio.play("sand_shuffle")
            wasInSand = isInSand

            # A "wall bank" is any ball contact whose normal is mostly
            # horizontal (a vertical wall face) rather than mostly vertical
            # (the ground the ball is rolling on, which it's in contact
            # with almost every step) -- edge-triggered on the transition
            # into contact so a sustained scrape against a wall plays the
            # thud once, not every single physics step it persists.
            contacts = p.getContactPoints(bodyA=ballId)
            wallContacts = [c for c in contacts if abs(c[7][2]) < 0.5]
            if wallContacts and not wasWallContact:
                audio.play("wall_bank")
                fx.spawn_burst(wallContacts[0][5], color=[0.65, 0.5, 0.3], count=5, radius=0.03)
            wasWallContact = bool(wallContacts)

            # A backstop, not a routine boundary: the perimeter walls
            # already physically contain every side of the lane except the
            # open tee end (see is_out_of_bounds's own docstring for why
            # that end is open) -- a shot aimed badly enough with a full
            # 360-degree aim could otherwise roll off into open terrain
            # forever with nothing to stop or reset it.
            if is_out_of_bounds(pos[:2], teeXY, holeXY, laneHalfWidth):
                audio.play("wall_bank")
                fx.spawn_burst(pos, color=[0.9, 0.55, 0.15], count=10, radius=0.06)
                p.resetBasePositionAndOrientation(ballId, [ballXY[0], ballXY[1], STRIKE_HEIGHT], [0, 0, 0, 1])
                p.resetBaseVelocity(ballId, linearVelocity=[0, 0, 0])
                break

            speed = ball_speed(ballId)
            if speed > STOP_SPEED:
                startedMoving = True
            if is_sunk(pos, holeXY, hole["radius"], speed):
                sunk = True
                audio.play("sink")
                fx.spawn_burst([holeXY[0], holeXY[1], STRIKE_HEIGHT], color=[1.0, 0.85, 0.2],
                                count=16, radius=0.12, lifeTime=0.4)
                animate_ball_sink(ballId, holeXY, dt)
                break
            if startedMoving and speed < STOP_SPEED and step > 20:
                break

    if sunk:
        hudWindow.show_banner("SUNK!", (60, 220, 80))
    else:
        audio.play("give_up")
        hudWindow.show_banner("Gave up", (220, 70, 70))
    hudWindow.refresh()
    for _ in range(int(1.2 / dt)):
        camera.poll_and_apply(dt)
    hudWindow.clear_banner()
    p.removeBody(ballId)

    return sunk, strokes


def run_golf_round():
    armId = setup_simulation(
        includeTable=False,
        backgroundColor=(0.43, 0.63, 0.81),   # sunny but not blown-out
        groundColor=(0.32, 0.38, 0.23),       # only visible past the ground backdrop's edge -- blends with it
        spawnPedestal=False,   # the arm's base relocates every shot -- a fixed floor pedestal
                                # would get visually stranded at the origin the moment it walks off
        showGrid=False,        # the reference grid is a debug aid for the raw arm demos -- Robo-Putt
                                # has its own real ground/lane geometry, and the grid otherwise showed
                                # through as an unexplained white grid right at the start of every hole
                                # (it's centered on the world origin, near the shared tee spot)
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
    # Recolored before anything else touches the arm -- setup_simulation's
    # loadURDF spawns it in pybullet_data's stock blue/orange sample colors
    # by default, and painting it only after the first return_to_rest (as
    # an earlier version of this did) meant the player saw it animate into
    # position in the wrong colors for a moment before snapping to white/
    # orange. Painting it here, before it ever moves, means the stock
    # colors are never visible at all.
    paint_arm(armId, numJoints)

    p.configureDebugVisualizer(p.COV_ENABLE_SHADOWS, 1)
    # Plain click-drag always orbits the camera, even starting on top of
    # the arm or ball -- without this, PyBullet's default "mouse picking"
    # intercepts a drag that starts on a body and moves *it* instead of
    # the camera, which is a very easy way to end up clicking on the arm
    # (it's large and central in frame) and having the camera seem stuck.
    p.configureDebugVisualizer(p.COV_ENABLE_MOUSE_PICKING, 0)
    spawn_ground_backdrop()
    spawn_scenery()

    camera = CameraController()
    hudWindow = HudWindow()
    audio = AudioManager()
    camera.hud = hudWindow   # pumped every simulation step -- see camera.poll_and_apply
    camera.audio = audio     # 'M' to mute, polled the same way -- see camera.poll_and_apply

    # This is the pose the arm holds whenever it isn't actively over the
    # ball -- between shots, and the whole time it's walking to the next
    # stance (move_base_to_stance holds restPose throughout that
    # animation) -- so its posture matters a lot for how "natural" the
    # robot reads overall, not just at address.
    #
    # [0.38, 0, 0.22] isn't a stylistic choice -- it's the result of
    # actually mapping out this arm's kinematics rather than guessing.
    # Swept a grid of forward-reach/height targets and, for each,
    # forward-kinematics-checked whether calculateInverseKinematics's own
    # solution stayed within joint 4's real +-2.094 rad limit: reaching
    # both HIGH and CLOSE to the base at the same time is a bad zone for
    # this specific 7-DOF arm (needs joint 4 to bend to -2.3 to -2.7 rad,
    # physically impossible), regardless of restPoses/seeding -- confirmed
    # this wasn't a tuning artifact by testing many different seeds against
    # the same target and getting the same violation every time. Two
    # earlier rest-pose targets both sat in that bad zone (their forward
    # reach was too small for their height) -- which is what "the arm's
    # posture is weird/pointing outward" actually was: PyBullet silently
    # returning a joint-limit-violating "solution" that solve_ik now also
    # clamps, but clamping a solution that's already 0.5 rad over on one
    # joint still looks visibly wrong. This target is a verified-valid
    # point instead (no clamping actually engages here), moderately
    # elevated without demanding an unreachable near-vertical reach.
    restPose, lowerLimits, upperLimits, jointRanges = compute_rest_pose(
        armId, numJoints, target=[0.38, 0, 0.22])
    ikBias = (restPose, lowerLimits, upperLimits, jointRanges)
    return_to_rest(armId, numJoints, controllers, dt, restPose, camera)
    attach_putter(armId)

    scoreData = load_scores()
    hudIds = {"aim_line": -1, "landing_marker": -1}   # 3D debug-line ids -- see aim_phase/power_phase.
                                                        # Everything textual moved to hudWindow (2D panel).

    print(f"Robo-Putt: {len(HOLES)} separate holes.")
    print("  Putt:   Aim with Left/Right, Enter to confirm; Power with Up/Down, Enter to putt.")
    # Confirmed against PyBullet's own documented default (not assumed):
    # plain click-drag does nothing in its GUI -- orbit/pan/zoom all
    # require holding Alt or Ctrl while dragging. A plain drag looking
    # like "nothing happened" is that, not a bug in this game.
    print("  Camera: hold Alt (or Ctrl) + drag to orbit, scroll/pinch to zoom, or -/= keys to zoom.")
    print("  Sound:  M to mute/unmute.")
    print("  Help:   H any time to show/hide the controls overlay.")
    print("  A second small window shows strokes/timer/power -- keep keyboard focus on the")
    print("  main 3D window, though; that's the one that reads your input.")

    wait_for_start(dt, camera, hudWindow)
    audio.start_ambient()
    startTime = time.time()
    results = []

    try:
        for holeIndex, hole in enumerate(HOLES):
            teeXY = STAGE_TEE_XY
            holeXY = hole_world_position(hole, teeXY)
            bodyIds, hazardZones = build_hole_course(hole, holeIndex, teeXY, holeXY)

            midX, midY = (teeXY[0] + holeXY[0]) / 2, (teeXY[1] + holeXY[1]) / 2
            camera.recenter((midX, midY), distance_xy(teeXY, holeXY))

            # Explicitly clear the aim/power 3D debug lines rather than
            # trusting replaceItemUniqueId to visually update cleanly
            # across a big jump to a completely different hole's location
            # -- seen in practice to sometimes leave the old one lingering
            # instead of moving. Forces a fresh item for this hole.
            for key in ("aim_line", "landing_marker"):
                if hudIds[key] != -1:
                    try:
                        p.removeUserDebugItem(hudIds[key])
                    except p.error:
                        pass
                    hudIds[key] = -1

            show_hole_intro(hole, holeIndex, len(HOLES), dt, camera, hudWindow)

            bestForHole = scoreData["holes"].get(hole["name"])
            print(f"\nHole {holeIndex + 1}/{len(HOLES)}: {hole['name']} ({hole['difficulty']}, "
                  f"par {hole.get('par', '?')}) -- go!")
            sunk, strokes = attempt_hole(armId, numJoints, controllers, dt, hole, teeXY, holeXY, restPose, ikBias,
                                          hudIds, bestForHole, startTime, camera, hudWindow, audio, hazardZones)
            elapsed = time.time() - startTime
            results.append((hole["name"], sunk, strokes, elapsed, hole.get("par")))
            print(f"  {'SUNK' if sunk else 'gave up'} in {strokes} stroke(s) -- {elapsed:.1f}s elapsed")

            teardown_course(bodyIds, [])
    except p.error as exc:
        # The GUI's shared-memory connection can drop out from under the
        # script (seen in practice on some Intel-integrated-graphics setups)
        # -- report it plainly instead of a raw traceback, and don't save a
        # partial/aborted round as if it were a completed one.
        print(f"\nLost connection to the PyBullet window ({exc}). "
              "If this keeps happening, try closing other GPU-heavy apps, or "
              "re-run after a moment -- this is a GUI/driver hiccup, not a game-logic error.")
        audio.close()
        hudWindow.close()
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
    hudWindow.show_title([
        ("Round complete", "header", (255, 255, 100)),
        (f"{sunkCount}/{len(HOLES)} sunk", "title", (255, 255, 255)),
        (summary, "body", (215, 215, 215)),
    ])
    hudWindow.refresh()
    audio.play("round_complete")
    print(summary)

    print("Round finished. Close either window when you're done looking.")
    try:
        while p.isConnected():
            camera.poll_and_apply(1.0 / 60.0)
    except p.error:
        pass
    audio.close()
    hudWindow.close()


if __name__ == "__main__":
    run_golf_round()

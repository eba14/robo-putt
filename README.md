# RobotSim

PyBullet simulation of a KUKA iiwa arm with PID + gravity-compensation
joint control, driven by inverse kinematics targets.

## Setup

```
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
```

## Modes

- `python main.py` -- moves to a single fixed target, plots the end-effector trajectory afterward.
- `python pick_and_place.py` -- grips a cube and moves it between two points.
- `python teleop.py` -- WASDQE keyboard control of the end effector (click the PyBullet window first).
- `python interactive.py` -- arm goes limp under gravity; drag links with the mouse.
- `python golf_game.py` -- **Robo-Putt**: 6 separate mini-golf holes, played one at a
  time. You choose the direction and power; the robot repositions itself and animates
  the putt.
- `python single_joint_test.py` / `python multi_target_test.py` -- headless (no GUI) accuracy checks used while tuning gains.

Each GUI mode keeps the PyBullet window open after it finishes -- close the window to exit.

Run `python -m unittest test_golf -v` to verify the game logic (hole layout, scoring,
power-to-distance calibration, and a full headless playthrough of all 6 holes). See
[test_golf.py](test_golf.py) -- the physics-dependent tests need the `robotsim` conda
env (see below); the score/course tests run in any plain Python.

## Robo-Putt

Click the PyBullet window first so it has keyboard/mouse focus. A title screen greets
you first ("Press ENTER to start") -- the round timer doesn't start until you do, so
take a moment to get oriented with the camera. Each hole then opens with a brief title
card (hole number, name, par) before play begins.

Per putt, two explicit steps:

1. **Aim**: `Left`/`Right` arrows adjust direction (offset from the auto-suggested line
   to the hole), `Enter`/`Space` confirms.
2. **Power**: `Up`/`Down` arrows adjust a power bar (hold `Left`/`Right` at the same time
   for finer adjustment), `Enter`/`Space` confirms and putts.

**Camera** (works at any point during your turn): drag to orbit and scroll/pinch to
zoom, same as any 3D viewer -- trackpad gestures work here too. On top of that, keyboard
shortcuts do the same things: `,`/`.` orbit, `;`/`'` tilt, `-`/`=` zoom, `/` resets to
the current hole's default framing. Deliberately not plain letter keys for the
keyboard shortcuts -- PyBullet's GUI has its own hardcoded, undocumented debug shortcuts
on letters like `w` (wireframe overlay), `a` (collision boxes), and `j`/`k`/`l`
(joint/link frames) that fire at the renderer level no matter what this game does with
`p.getKeyboardEvents()`, so any letter choice risks silently colliding with one. The
view re-centers on each new hole automatically but keeps whatever angle you last set
(mouse-driven or keyboard-driven), so it stops fighting you hole to hole.

The robot doesn't move during either input step -- once you confirm power, it relocates
its own base to a stance behind the ball (facing your chosen direction) and plays a
scripted putter-swing animation: backswing, a brief pause, then the strike and
follow-through. The ball's launch speed is set directly from your chosen power at the
moment of impact in that animation, rather than depending on the animated arm happening
to graze the ball just right -- so the outcome is decided by your aim and power,
reliably, every time. A ball sinks the instant it crosses the cup at a reasonable speed
(not just once it comes to a full stop) -- see `ball.is_sunk`.

Each hole is its own separate course -- only one exists in the world at a time; the
previous hole's green, walls, and flag are torn down before the next one is built. Up to
5 putts per hole (it gives up and moves on if you don't sink it), 6 holes of increasing
distance, difficulty, and par (each with its own bank-shot obstacle), and a live
strokes/par/timer HUD.

Best total strokes/time and best-per-hole are saved to `scores.json` (gitignored --
it's local play data, not part of the project) after each completed round, and shown
in the HUD once you've got a personal best to beat.

Hole layout lives in [course.py](course.py) -- each entry is a `distance` and `angleDeg`
from the shared tee spot (`STAGE_TEE_XY`), plus `radius` and `difficulty`. `obstacles`
(optional) is a list of bank-shot walls, each with `at` (0-1 fraction of the way to the
hole), `lateralOffset` (how far off the lane centerline it's centered), and `length`;
`course_builder.safe_obstacle_length()` clamps the length so a passable gap on the open
side is always guaranteed, regardless of what's authored here. Because the robot's base
relocates for every single shot, hole distance/angle can be anything -- there's no shared
"reachable region" to worry about.

### Code layout

The game is split by responsibility rather than one large file:

- [golf_game.py](golf_game.py) -- orchestration: input phases, the swing sequence, the
  top-level game loop. Start here.
- [robot_motion.py](robot_motion.py) -- IK solving, joint-space motion, and the
  base-repositioning stance mechanic.
- [course_builder.py](course_builder.py) -- spawns/tears down one hole's course at a
  time, plus the static ground backdrop and scenery.
- [ball.py](ball.py) -- ball physics, sink detection/animation, and the deterministic
  power-to-launch-speed mapping (`MIN_PUTT_SPEED`/`MAX_PUTT_SPEED`, calibrated against
  the ball's friction settings -- see `test_golf.py`'s `TestPuttPhysics`).
- [camera.py](camera.py) -- the free-look `CameraController`.
- [hud.py](hud.py) -- the on-screen strokes/timer/hole/best readout.
- [scores.py](scores.py) / [course.py](course.py) -- persistence and hole-layout data (unchanged by the above).

This is simulation-only right now -- there's no real hardware in the loop. If you want
to eventually run this on an actual arm, the natural seam is `arm_controller.py`'s
`apply_control_step()`: it currently calls PyBullet's `setJointMotorControl2`, and would
need to be swapped for calls into whatever real motor/driver API your hardware exposes.
The IK/PID logic wouldn't need to change, though a real putter obviously can't set the
ball's velocity directly the way the deterministic-launch simulation does -- that part
of the design is simulation-only.

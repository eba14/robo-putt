# RobotSim

PyBullet simulation of a KUKA iiwa arm with PID + gravity-compensation
joint control, driven by inverse kinematics targets -- plus **Robo-Putt**,
a 6-hole mini-golf game built on top of it.

## Project layout

```
RobotSim/
├── arm/                reusable KUKA iiwa control layer (sim setup, PID + gravity comp, gains)
├── robo_putt/           the Robo-Putt game: orchestration, swing/IK, ball physics, camera, HUD
│   ├── course/           hole layout, course building, obstacle variety, the shared palette
│   │   └── assets/        procedurally-generated grass textures + the favicon
│   └── audio/            SFX/ambient (AudioManager) -- procedurally synthesized, not downloaded
│       └── assets/        the generated .wav files
├── demos/               standalone example scripts built on arm/ (pick-and-place, teleop, ...)
├── tests/                the test suite
├── play.py               entry point: `python play.py` launches Robo-Putt
└── pyproject.toml        makes `arm` and `robo_putt` (+ its course/audio subpackages) real
                           installable packages (see Setup)
```

`arm/` has no knowledge of Robo-Putt; `robo_putt/` and `demos/` both depend on `arm/`,
never on each other. That's deliberate: `arm/` is the reusable control layer, and
everything else is a consumer of it.

## Setup

```
python -m venv venv
venv\Scripts\activate
pip install -e .
```

`pip install -e .` (not `pip install -r requirements.txt`) is what makes `arm` and
`robo_putt` importable as real packages regardless of which directory a script is run
from -- `pyproject.toml` declares all the dependencies (pybullet, matplotlib, pygame,
numpy, pillow), so this one command is the entire setup. Re-run it if you ever add a
new top-level package.

## Modes

- `python play.py` -- **Robo-Putt**: 6 separate mini-golf holes, played one at a time.
  You choose the direction and power; the robot repositions itself and animates the
  putt. See the [Robo-Putt](#robo-putt) section below.
- `python demos/main.py` -- moves to a single fixed target, plots the end-effector
  trajectory afterward.
- `python demos/pick_and_place.py` -- grips a cube and moves it between two points.
- `python demos/teleop.py` -- WASDQE keyboard control of the end effector (click the
  PyBullet window first).
- `python demos/interactive.py` -- arm goes limp under gravity; drag links with the
  mouse.
- `python demos/single_joint_test.py` / `python demos/multi_target_test.py` --
  headless (no GUI) accuracy checks used while tuning gains.

Each GUI mode keeps its window(s) open after it finishes -- close them to exit.

Run `python -m unittest tests.test_golf -v` (from the repo root) to verify the game
logic (hole layout, scoring, power-to-distance calibration, arm-tracking accuracy, and a
full headless playthrough of all 6 holes). See [tests/test_golf.py](tests/test_golf.py)
-- the physics-dependent tests need the `robotsim` conda env (see below); the
score/course tests run in any plain Python.

## Robo-Putt

Two windows open: PyBullet's own 3D view (the course, the robot, the ball -- click
**this** window so it has keyboard/mouse focus, since that's the one that reads your
input) and a small second window that's the real 2D HUD (strokes/timer/hole/par/best,
the power meter, prompts) -- see "Two windows, on purpose" below for why. They
auto-position side by side on launch (Windows only -- a best-effort placement, not load
bearing if it doesn't find the other window). A title screen greets you first ("Press
ENTER to start") -- the round timer doesn't start until you do, so take a moment to get
oriented with the camera. Each hole then opens with a brief title card (hole number,
name, par) before play begins.

Per putt, two explicit steps:

1. **Aim**: `Left`/`Right` arrows adjust direction (offset from the auto-suggested line
   to the hole), `Enter`/`Space` confirms.
2. **Power**: `Up`/`Down` arrows adjust power -- one key each, no modifier; the step
   size itself ramps up the longer you hold it, so a tap nudges precisely and a hold
   sweeps quickly, both from the same key. Starts at 1% (a near-dead-stop tap), so
   nothing launches harder than what you actually dial in. `Enter`/`Space` confirms and
   putts.

**Camera** (works at any point during your turn, in the 3D window): hold **Alt** (or
Ctrl) and drag to orbit, scroll/pinch to zoom -- that's PyBullet's own built-in camera
control, confirmed against its documented default rather than assumed. A *plain* drag
with no modifier key held does nothing at all in PyBullet's GUI, by design -- not a bug
in this game, and not something fixable from the Python side. `-`/`=` zoom the same way
as a low-risk keyboard backup. Deliberately not plain letter keys for that backup --
PyBullet's GUI has its own hardcoded, undocumented debug shortcuts on letters like `w`
(wireframe overlay), `a` (collision boxes), and `j`/`k`/`l` (joint/link frames) that fire
at the renderer level no matter what this game does with `p.getKeyboardEvents()`, so any
letter choice risks silently colliding with one. The view re-centers on each new hole
automatically but keeps whatever angle you last set, so it stops fighting you hole to
hole.

**Sound and help**: `M` mutes/unmutes (every sound is procedurally synthesized, not
downloaded -- see `robo_putt/audio/generate.py`); `H` shows/hides a controls-reference
screen in the HUD window, available at any point in the round, not just the opening
title screen (a small "Press H for help" reminder stays on screen the rest of the time).

### Two windows, on purpose

Every earlier version of the HUD drew its text as 3D debug text inside the PyBullet
view itself (`p.addUserDebugText`). That has a hard ceiling no amount of position-tuning
can fix: it places text at a 3D *world* position, not a fixed screen position, so it
drifts around (and behind the robot) with every camera move, and PyBullet's debug-text
renderer has no font choice at all -- position, size, and color are the only options.

The tempting single-window fix -- grab PyBullet's rendered frame every step
(`getCameraImage`) and composite a real 2D overlay on top of it -- was measured directly
on this machine before committing to anything: PyBullet's headless frame capture only
manages ~5-7 fps even at modest resolution (no GPU acceleration available off-screen
here, on either the software or "hardware" renderer path), which would make the game
itself choppy just to get better-looking text. That's a bad trade. `hud_window.py` is
the alternative that gets the actual win (a real font, a fixed on-screen position, no
overlap bugs) without that cost: PyBullet keeps its own fast, hardware-accelerated GUI
window exactly as before, and a second, independent, cheap-to-redraw `pygame` window
(confirmed cheap directly too: 240 full redraws in ~50ms) handles the screen-anchored
information. The aim line, the power line, and the landing marker stay 3D debug lines in
the PyBullet window -- those are genuinely contextual/directional, at home in the 3D
scene, unlike the strokes/timer/prompt text that needs to just always be readable.

Also worth being explicit about, since it comes up: this can't be handed off to React or
any other web/JS UI library. Those run in a browser or a Node/Electron process talking
to a server -- there's no "import a design library into a Python desktop script" without
standing up an actual second application (a web server + browser frontend + a socket
streaming simulation state). `pygame` is the equivalent tool that actually fits this
codebase: a real 2D drawing/font layer callable directly from the same Python process.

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

Best total strokes/time and best-per-hole are saved to `robo_putt/scores.json`
(gitignored -- it's local play data, not part of the project) after each completed
round, and shown in the HUD once you've got a personal best to beat.

Hole layout lives in [robo_putt/course/layout.py](robo_putt/course/layout.py) -- each
entry is a `distance` and `angleDeg` from the shared tee spot (`STAGE_TEE_XY`), plus
`radius` and `difficulty`. `obstacles` (optional) is a list of hazards -- bank-shot
walls, circular islands, sand (raises rolling friction, never blocks), gently-tilted
ramps, and a continuously-rotating windmill -- see the shape reference in
[robo_putt/course/layout.py](robo_putt/course/layout.py)'s own comments. Every shape is
clamped by a matching `safe_*` function in
[robo_putt/course/hazards.py](robo_putt/course/hazards.py) so a passable gap is always
guaranteed, regardless of what's authored here. Two holes (Island Green, The Gauntlet)
are marked `"elevated"`, which spawns a water-colored patch around them instead of grass
-- purely cosmetic, the lane/collision geometry is identical to every other hole.
Because the robot's base relocates for every single shot, hole distance/angle can be
anything -- there's no shared "reachable region" to worry about (that stance geometry is
itself tuned and verified -- see `robo_putt/motion.py`'s `STANCE_DISTANCE` comment for
how, and why the arm's actual swing accuracy is a genuinely load-bearing invariant,
not just a visual nicety -- see `tests/test_golf.py`'s `TestSwingKeyframeAccuracy` and
`TestPutterAttachment`).

### Code layout

The game is split by responsibility rather than one large file (all within
`robo_putt/`, built on the reusable arm control layer in `arm/`):

- [robo_putt/game.py](robo_putt/game.py) -- orchestration: input phases, the swing
  sequence, the top-level game loop. Start here.
- [robo_putt/motion.py](robo_putt/motion.py) -- IK solving, joint-space motion, the
  base-repositioning stance mechanic, and `paint_arm` (recolors the stock KUKA sample
  materials to a white/orange/navy scheme, before the arm ever moves).
- `robo_putt/course/` -- everything about the course itself:
  [layout.py](robo_putt/course/layout.py) (hole data),
  [builder.py](robo_putt/course/builder.py) (spawns/tears down one hole's course, plus
  the static ground backdrop/scenery/water-surround),
  [hazards.py](robo_putt/course/hazards.py) (obstacle-shape spawning + their `safe_*`
  passability clamps), [palette.py](robo_putt/course/palette.py) (the shared color
  palette every wall/prop/hazard draws from), and
  [generate_textures.py](robo_putt/course/generate_textures.py) (procedural grass
  textures -- run `python -m robo_putt.course.generate_textures` to regenerate
  `course/assets/*.png`; no downloaded images, and textures rather than flat colors
  because a flat-colored plane still let PyBullet's default checkerboard ground show
  through, since `changeVisualShape`'s color only tints a plane's existing texture
  rather than replacing it).
- `robo_putt/audio/` -- [manager.py](robo_putt/audio/manager.py) (`AudioManager`, wraps
  `pygame.mixer`) and [generate.py](robo_putt/audio/generate.py) (procedurally
  synthesizes every SFX/ambient clip -- run `python -m robo_putt.audio.generate` to
  regenerate `audio/assets/*.wav`; no downloaded/licensed audio).
- [robo_putt/ball.py](robo_putt/ball.py) -- ball physics, sink/out-of-bounds detection,
  sink animation, and the deterministic power-to-launch-speed mapping
  (`MIN_PUTT_SPEED`/`MAX_PUTT_SPEED`, calibrated against the ball's friction settings --
  see `tests/test_golf.py`'s `TestPuttPhysics`).
- [robo_putt/fx.py](robo_putt/fx.py) -- impact/bank/sink visual "juice" (spark bursts,
  the ball's motion trail) built on PyBullet's own auto-expiring debug lines.
- [robo_putt/camera.py](robo_putt/camera.py) -- the `CameraController`: native mouse
  orbit/zoom in the PyBullet window, the `-`/`=` zoom and `M`/`H` mute/help keyboard
  backups, and the brief camera shake on impact.
- [robo_putt/hud_window.py](robo_putt/hud_window.py) -- the separate 2D HUD window
  (strokes/timer/hole/par/best, the power meter, prompts, title screens, the help
  overlay) -- see "Two windows, on purpose" above.
- [robo_putt/scores.py](robo_putt/scores.py) -- persistence (unchanged by the above).
- [arm/simulation.py](arm/simulation.py) / [arm/controller.py](arm/controller.py) /
  [arm/pid.py](arm/pid.py) / [arm/gains.py](arm/gains.py) -- the reusable KUKA arm
  layer: PyBullet connection/scene setup, and PID + gravity-compensation joint control.
  Nothing in here is golf-specific.

This is simulation-only right now -- there's no real hardware in the loop. If you want
to eventually run this on an actual arm, the natural seam is `arm/controller.py`'s
`apply_control_step()`: it currently calls PyBullet's `setJointMotorControl2`, and would
need to be swapped for calls into whatever real motor/driver API your hardware exposes.
The IK/PID logic wouldn't need to change, though a real putter obviously can't set the
ball's velocity directly the way the deterministic-launch simulation does -- that part
of the design is simulation-only.

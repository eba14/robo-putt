# RobotSim -- Robo-Putt

A 9-hole mini-golf game where a real KUKA iiwa robot arm putts the ball. Built with
Three.js + Rapier physics, running entirely in the browser.

This started as a PyBullet simulation of the same idea; that Python implementation has
been removed from the repo (superseded by this version, which is the actively developed
game now) -- comments throughout `web/src/` that reference "the Python version" or
specific `.py` files are describing design lineage, not a still-present sibling.

## Setup

```
cd web
npm install
npm run dev
```

Open the printed local URL (normally `http://localhost:5173`) in a browser.

## Controls

- **Aim**: `Left`/`Right` arrows adjust direction, `Enter`/`Space` confirms.
- **Power**: `Up`/`Down` arrows adjust power (tap to nudge, hold to ramp up faster),
  `Enter`/`Space` confirms and putts.
- **Camera**: drag to orbit, scroll/pinch to zoom, right-drag (or two-finger drag) to
  pan. The camera re-frames automatically for each new hole, but is fully steerable from
  there.

Once you confirm power, the robot repositions itself to a stance behind the ball facing
your chosen direction and plays a scripted swing: backswing, a brief pause, then the
strike and follow-through. Up to 10 putts per hole before it gives up and moves on to the
next; 9 holes of increasing distance, difficulty, and hazard variety (bank-shot walls,
sand, ramps, a rotating windmill, rolling hills and real uphill/downhill slopes, and two
water holes), with a live strokes/par/timer HUD and per-hole best scores saved locally
(`localStorage`).

## Project layout

```
web/
├── src/
│   ├── main.ts         entry point: renderer/scene/lighting/camera, robot loading, render loop
│   ├── physics.ts       Rapier world setup, fixed-timestep stepping, body<->mesh sync
│   ├── coursePath.ts     hole roster data (segments/obstacles/par) + path-walking geometry helpers
│   ├── course.ts         the one-hole builder (lane/walls/corners) that turns coursePath.ts's
│   │                     data into real Rapier colliders + Three.js meshes, camera framing
│   ├── terrain.ts        the hilly/sloped heightfield terrain segment type (collider + mesh)
│   ├── hazards.ts        obstacle-shape spawning (island/sand/ramp/windmill/walls) + water holes
│   ├── geometry.ts       shared low-level static-body spawning (course.ts + hazards.ts both use it)
│   ├── ball.ts           ball spawning, sink detection, power-to-speed mapping, sink animation
│   ├── swing.ts          baked-keyframe swing playback, stance positioning
│   ├── putter.ts         the putter head attached to the arm's end effector
│   ├── input.ts          the aim -> power -> swing -> settle -> next-hole state machine
│   ├── hud.ts             the DOM/CSS HUD panel
│   ├── aimline.ts         3D aim/power line visuals
│   ├── audio.ts           Web Audio sound effects + ambient loop
│   ├── backdrop.ts        the background lake/mountains/shoreline surrounding the course
│   ├── scenery.ts         decorative trees/bushes/rocks scattered in the rough
│   ├── textures.ts        procedural canvas-based grass textures (rough + fairway)
│   ├── palette.ts         shared course color palette
│   └── scores.ts          best-score persistence (localStorage)
├── tests/
│   ├── unit/          fast, DOM-free logic tests (course roster invariants, scoring, terrain math, ...)
│   ├── physics/       Rapier-only tests, including an automated audit that rolls a real ball
│   │                  through every hole and flags any unexplained velocity spike/kick
│   └── e2e/           a real browser run via Playwright (tests/e2e/round.spec.ts)
├── scripts/
│   ├── bake_swing.py         offline IK solver (Python) that bakes the swing's joint-angle
│   │                         keyframes into src/data/hole1-swing.json -- run once, not at
│   │                         runtime; the browser only ever plays back the baked numbers
│   ├── calibrate-ball.mjs    headless Rapier physics calibration (friction/damping/power
│   │                         tuning) -- a dev tool, not part of the shipped game
│   └── generate-new-sfx.mjs  procedurally generates new sound effect .wav files
├── public/models/kuka_iiwa/  the real KUKA iiwa meshes + URDF, loaded via urdf-loader
└── screenshot.mjs         a Playwright dev tool for visual verification during development
```

## Tech

- **Three.js** for rendering (shadow-mapped lighting, PBR materials, a baked environment
  map, ACES tone mapping) and **urdf-loader** to parse the KUKA arm's URDF directly, so
  its real joint hierarchy and proportions are unchanged from the physical robot.
- **Rapier** (`@dimforge/rapier3d-compat`, WASM) for physics -- ball rolling/bouncing,
  hazard collision, the windmill's rotation, hilly/sloped terrain heightfields.
- The swing itself is **not** solved live in the browser: `scripts/bake_swing.py` uses a
  real Python IK solver offline, once, to produce `src/data/hole1-swing.json`'s keyframe
  joint angles. Those are relative angles (not world-absolute), so the same baked swing
  is reused unchanged for every hole and every aim direction -- `swing.ts`'s
  `positionStance`/`computeStanceTransform` handle repositioning the robot's base per
  shot; only that transform changes, never the keyframes.
- No physics engine differences are papered over silently: constants tuned for one
  engine (friction, damping, restitution) were re-measured against Rapier's own solver
  rather than assumed to carry over, using `scripts/calibrate-ball.mjs`.
- **Vitest** for unit + physics tests and **Playwright** for a real-browser end-to-end
  test (`npm test` / `npm run test:e2e`). The physics suite includes an automated
  trajectory audit that runs the actual production hole-building code headlessly in
  Node (a stubbed `document.createElement('canvas')` is enough -- no browser needed) and
  rolls a real ball through every hole at a range of speeds/headings, flagging any
  velocity change a legitimate bounce/slope/ramp couldn't explain.

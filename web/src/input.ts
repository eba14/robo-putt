/**
 * Key state tracking + the aim -> power -> swing -> settle -> (next hole)
 * round flow -- direct adaptation of game.py's aim_phase/power_phase/
 * attempt_hole/run_golf_round, but event-driven (a per-frame `update(dt)`
 * state machine) instead of Python's blocking while-loops, since JS can't
 * block the main thread the way a synchronous simulation loop can.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { URDFRobot } from 'urdf-loader';

import { type Hole, type BuiltHole, HOLES, STAGE_TEE_XY, BALL_SPAWN_Y, buildHole, teardownHole } from './course';
import {
  type Ball, ballSpeed, isSunk, powerToDistance, powerToSpeed, powerColor, sinkBall, applySandEffect,
} from './ball';
import { SwingController, positionStance, computeStanceTransform } from './swing';
import { HudPanel } from './hud';
import { AimVisuals } from './aimline';
import { type ScoreData, loadScores, saveScores, updateHoleIfBetter } from './scores';

// --- key state -------------------------------------------------------
// A held-keys set (for continuous adjustment) plus an edge-triggered
// queue (for confirm presses) -- mirrors PyBullet's KEY_IS_DOWN vs
// KEY_WAS_TRIGGERED distinction game.py's aim_phase/power_phase rely on.
const held = new Set<string>();
const triggered = new Set<string>();

window.addEventListener('keydown', (e) => {
  if (!held.has(e.code)) triggered.add(e.code);
  held.add(e.code);
});
window.addEventListener('keyup', (e) => held.delete(e.code));

function isHeld(code: string): boolean {
  return held.has(code);
}

function wasTriggered(code: string): boolean {
  return triggered.has(code);
}

/** Call once per frame, after every phase has had a chance to read
 * `triggered` -- clears the edge-triggered set so a held key doesn't
 * keep re-triggering every frame. */
function clearTriggered() {
  triggered.clear();
}

function wrapAngle(a: number): number {
  return ((((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
}

// Real-time-equivalent rates, derived from game.py's per-simulation-step
// (240Hz) constants -- angleOffset += 0.02 rad/step -> 4.8 rad/s; power's
// held-ramp step = min(0.012, 0.0015 + heldSteps*0.00004)/step -> the same
// curve scaled to a per-second rate below.
const AIM_RATE = 4.8; // rad/s
const POWER_MIN_RATE = 0.36; // /s
const POWER_MAX_RATE = 2.88; // /s
const POWER_RAMP = 2.304; // /s^2

const MAX_STROKES = 5; // matches game.py's MAX_STROKES -- gives up and moves on past this

// How long the robot takes to glide from where it just putted from to its
// next stance once the ball has settled -- an instant teleport there (the
// deliberate M3 scope boundary at the time) read as the game freezing/
// glitching rather than as a deliberate cut, per direct user feedback.
// This isn't a real walk cycle (the KUKA arm is a fixed-base mount, not a
// legged/wheeled robot -- there's nothing to animate legs-wise), just a
// smooth eased glide of the whole base -- enough to read as "the robot is
// moving to the ball," not "the game hung and then snapped."
const MOVE_DURATION = 0.7; // seconds

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

type Phase = 'aim' | 'power' | 'swinging' | 'settling' | 'moving' | 'sunk' | 'complete';

export class RoundController {
  private phase: Phase = 'aim';
  private world: RAPIER.World;
  private scene: THREE.Scene;
  private robot: URDFRobot;
  private ball: Ball;
  private swing: SwingController;
  private hud: HudPanel;
  private aimVisuals: AimVisuals;

  private holeIndex = 0;
  private hole: Hole;
  private built: BuiltHole;

  private ballXY: [number, number];
  private aimOffset = 0;
  private power = 0.01;
  private powerHeldTime = 0;
  private confirmedAngle = 0;
  private confirmedPower = 0;
  private strokes = 0;
  private startTime = performance.now();
  private hasMoved = false;
  private wasInSand = false;
  private scoreData: ScoreData;

  private moveElapsed = 0;
  private moveFromPos = new THREE.Vector3();
  private moveFromQuat = new THREE.Quaternion();
  private moveToPos = new THREE.Vector3();
  private moveToQuat = new THREE.Quaternion();

  private onHoleReady?: (hole: Hole, built: BuiltHole) => void;

  constructor(
    world: RAPIER.World,
    scene: THREE.Scene,
    robot: URDFRobot,
    ball: Ball,
    swing: SwingController,
    hud: HudPanel,
    aimVisuals: AimVisuals,
    onHoleReady?: (hole: Hole, built: BuiltHole) => void,
  ) {
    this.world = world;
    this.scene = scene;
    this.robot = robot;
    this.ball = ball;
    this.swing = swing;
    this.hud = hud;
    this.aimVisuals = aimVisuals;
    this.onHoleReady = onHoleReady;
    this.scoreData = loadScores();

    this.hole = HOLES[0];
    this.built = buildHole(world, scene, this.hole, STAGE_TEE_XY);
    this.ballXY = [...STAGE_TEE_XY];
    this.onHoleReady?.(this.hole, this.built);
    this.enterAim();
  }

  update(dt: number) {
    if (this.phase === 'complete') return;

    const elapsed = (performance.now() - this.startTime) / 1000;
    const best = this.scoreData.holes[this.hole.name] ?? null;
    this.hud.setHeader(
      `Hole ${this.holeIndex + 1}/${HOLES.length}: ${this.hole.name}`,
      this.hole.difficulty,
      this.hole.par,
      this.strokes,
      elapsed,
      best,
    );

    switch (this.phase) {
      case 'aim':
        this.updateAim(dt);
        break;
      case 'power':
        this.updatePower(dt);
        break;
      case 'swinging':
        this.swing.update(dt);
        if (this.swing.isIdle) this.phase = 'settling';
        break;
      case 'settling':
        this.updateSettling();
        break;
      case 'moving':
        this.updateMoving(dt);
        break;
      case 'sunk':
        break; // waiting on sinkBall's animation + banner timeout (see updateSettling) -- input ignored
    }
    clearTriggered();
  }

  private enterAim() {
    this.phase = 'aim';
    this.aimOffset = 0;
    this.hud.setPrompt('AIM -- Left/Right to adjust, Enter/Space to confirm');
    this.hud.clearPower();
  }

  private updateAim(dt: number) {
    if (isHeld('ArrowLeft')) this.aimOffset += AIM_RATE * dt;
    if (isHeld('ArrowRight')) this.aimOffset -= AIM_RATE * dt;
    this.aimOffset = wrapAngle(this.aimOffset); // wrapped, not clamped -- full 360 degrees, same as game.py

    const baseAngle = Math.atan2(
      this.built.holeXY[1] - this.ballXY[1],
      this.built.holeXY[0] - this.ballXY[0],
    );
    const angle = baseAngle + this.aimOffset;
    this.aimVisuals.showAim(this.ballXY[0], this.ballXY[1], angle);
    // Robot visibly turns to face wherever the player is currently
    // aiming -- an instant snap each frame (no walk animation, same
    // deliberate scope boundary M3 drew), but real, live feedback.
    positionStance(this.robot, this.ballXY[0], this.ballXY[1], [Math.cos(angle), Math.sin(angle)]);

    if (wasTriggered('Space') || wasTriggered('Enter')) {
      this.confirmedAngle = angle;
      this.enterPower();
    }
  }

  private enterPower() {
    this.phase = 'power';
    this.power = 0.01;
    this.powerHeldTime = 0;
    this.hud.setPrompt('POWER -- Up/Down to adjust, Enter/Space to putt');
  }

  private updatePower(dt: number) {
    const upHeld = isHeld('ArrowUp');
    const downHeld = isHeld('ArrowDown');
    this.powerHeldTime = upHeld || downHeld ? this.powerHeldTime + dt : 0;
    const rate = Math.min(POWER_MAX_RATE, POWER_MIN_RATE + this.powerHeldTime * POWER_RAMP);
    if (upHeld) this.power = Math.min(1.0, this.power + rate * dt);
    if (downHeld) this.power = Math.max(0.01, this.power - rate * dt);

    const distance = powerToDistance(this.power);
    const color = powerColor(this.power);
    this.aimVisuals.showPower(this.ballXY[0], this.ballXY[1], this.confirmedAngle, distance, color);
    this.hud.setPower(this.power, distance, color);

    if (wasTriggered('Space') || wasTriggered('Enter')) {
      this.confirmedPower = this.power;
      this.enterSwinging();
    }
  }

  private enterSwinging() {
    this.phase = 'swinging';
    this.aimVisuals.hideAll();
    this.hud.clearPrompt();
    this.hud.clearPower();
    this.strokes += 1;
    this.hasMoved = false;

    const direction: [number, number] = [Math.cos(this.confirmedAngle), Math.sin(this.confirmedAngle)];
    positionStance(this.robot, this.ballXY[0], this.ballXY[1], direction);

    const speed = powerToSpeed(this.confirmedPower);
    this.swing.play(() => {
      this.ball.body.setLinvel({ x: speed * direction[0], y: 0, z: speed * direction[1] }, true);
    });
  }

  private updateSettling() {
    const pos = this.ball.body.translation();
    const speed = ballSpeed(this.ball.body);
    if (speed > 0.05) this.hasMoved = true;

    this.wasInSand = applySandEffect(this.ball, pos.x, pos.z, this.built.hazardZones, this.wasInSand);

    if (isSunk(pos.x, pos.z, this.built.holeXY, this.built.radius, speed)) {
      this.phase = 'sunk'; // input ignored until advanceToNextHole below re-enters 'aim' --
                            // otherwise arrow keys would start moving the robot mid-celebration

      const elapsed = (performance.now() - this.startTime) / 1000;
      const wasNewBest =
        !this.scoreData.holes[this.hole.name] || this.strokes < this.scoreData.holes[this.hole.name].bestStrokes;
      this.scoreData = updateHoleIfBetter(this.scoreData, this.hole.name, this.strokes, elapsed);
      saveScores(this.scoreData);

      sinkBall(this.ball, this.built.holeXY, () => {
        this.hud.showBanner(wasNewBest ? 'SUNK! New best!' : 'SUNK!', '#4ade80');
        setTimeout(() => {
          this.hud.clearBanner();
          this.advanceToNextHole();
        }, 1200);
      });
      return;
    }

    if (this.hasMoved && speed < 0.05) {
      if (this.strokes >= MAX_STROKES) {
        this.phase = 'sunk'; // reusing the same "input ignored, waiting on a timed banner" state
        this.hud.showBanner('Gave up', '#f87171');
        setTimeout(() => {
          this.hud.clearBanner();
          this.advanceToNextHole();
        }, 1200);
        return;
      }
      // Ball rests wherever it stopped -- same hole, next stroke from
      // there, but glide the robot over to it first (see MOVE_DURATION).
      this.enterMoving(pos.x, pos.z);
    }
  }

  private enterMoving(newBallX: number, newBallZ: number) {
    this.phase = 'moving';
    this.moveElapsed = 0;
    this.moveFromPos.copy(this.robot.position);
    this.moveFromQuat.copy(this.robot.quaternion);

    this.ballXY = [newBallX, newBallZ];
    // Glide toward the default stance (facing straight at the hole from
    // the new ball position) -- the same starting orientation enterAim
    // already assumes at aimOffset=0, so the glide's landing spot and
    // aim's first frame agree with no visible pop.
    const baseAngle = Math.atan2(
      this.built.holeXY[1] - newBallZ,
      this.built.holeXY[0] - newBallX,
    );
    const target = computeStanceTransform(newBallX, newBallZ, [Math.cos(baseAngle), Math.sin(baseAngle)]);
    this.moveToPos.copy(target.position);
    this.moveToQuat.copy(target.quaternion);
  }

  private updateMoving(dt: number) {
    this.moveElapsed += dt;
    const t = smoothstep(Math.min(this.moveElapsed / MOVE_DURATION, 1));
    this.robot.position.lerpVectors(this.moveFromPos, this.moveToPos, t);
    this.robot.quaternion.slerpQuaternions(this.moveFromQuat, this.moveToQuat, t);
    if (this.moveElapsed >= MOVE_DURATION) this.enterAim();
  }

  private advanceToNextHole() {
    teardownHole(this.world, this.scene, this.built);
    this.holeIndex += 1;

    if (this.holeIndex >= HOLES.length) {
      this.phase = 'complete';
      this.aimVisuals.hideAll();
      this.hud.clearPrompt();
      this.hud.clearPower();
      this.hud.showBanner('Round complete!', '#ffdc5a');
      return;
    }

    this.hole = HOLES[this.holeIndex];
    this.built = buildHole(this.world, this.scene, this.hole, STAGE_TEE_XY);
    this.ballXY = [...STAGE_TEE_XY];
    this.ball.body.setTranslation({ x: STAGE_TEE_XY[0], y: BALL_SPAWN_Y, z: STAGE_TEE_XY[1] }, true);
    this.ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.strokes = 0;
    this.startTime = performance.now();
    this.wasInSand = false;
    this.onHoleReady?.(this.hole, this.built);
    this.enterAim();
  }
}

/**
 * Key state tracking + the aim -> power -> swing -> settle round flow --
 * direct adaptation of game.py's aim_phase/power_phase/attempt_hole, but
 * event-driven (a per-frame `update(dt)` state machine) instead of
 * Python's blocking while-loops, since JS can't block the main thread the
 * way a synchronous simulation loop can.
 */
import type { URDFRobot } from 'urdf-loader';

import type { Hole, BuiltHole } from './course';
import { BALL_RADIUS } from './course';
import { type Ball, ballSpeed, isSunk, powerToDistance, powerToSpeed, powerColor, sinkBall } from './ball';
import { SwingController, positionStance } from './swing';
import { HudPanel } from './hud';
import { AimVisuals } from './aimline';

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

type Phase = 'aim' | 'power' | 'swinging' | 'settling' | 'sunk';

export class RoundController {
  private phase: Phase = 'aim';
  private robot: URDFRobot;
  private ball: Ball;
  private built: BuiltHole;
  private hole: Hole;
  private teeXY: [number, number];
  private swing: SwingController;
  private hud: HudPanel;
  private aimVisuals: AimVisuals;

  private ballXY: [number, number];
  private aimOffset = 0;
  private power = 0.01;
  private powerHeldTime = 0;
  private confirmedAngle = 0;
  private confirmedPower = 0;
  private strokes = 0;
  private startTime = performance.now();
  private hasMoved = false;

  constructor(
    robot: URDFRobot,
    ball: Ball,
    built: BuiltHole,
    hole: Hole,
    teeXY: [number, number],
    swing: SwingController,
    hud: HudPanel,
    aimVisuals: AimVisuals,
  ) {
    this.robot = robot;
    this.ball = ball;
    this.built = built;
    this.hole = hole;
    this.teeXY = teeXY;
    this.swing = swing;
    this.hud = hud;
    this.aimVisuals = aimVisuals;
    this.ballXY = [...teeXY];
    this.enterAim();
  }

  update(dt: number) {
    const elapsed = (performance.now() - this.startTime) / 1000;
    this.hud.setHeader(this.hole.name, this.hole.difficulty, this.hole.par, this.strokes, elapsed);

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

    if (isSunk(pos.x, pos.z, this.built.holeXY, this.built.radius, speed)) {
      this.phase = 'sunk'; // input ignored until resetForNextAttempt below re-enters 'aim' --
                            // otherwise arrow keys would start moving the robot mid-celebration
      sinkBall(this.ball, this.built.holeXY, () => {
        this.hud.showBanner('SUNK!', '#4ade80');
        setTimeout(() => {
          this.hud.clearBanner();
          this.resetForNextAttempt(true);
        }, 1200);
      });
      return;
    }
    if (this.hasMoved && speed < 0.05) {
      this.resetForNextAttempt(false); // ball rests wherever it stopped -- same hole, next stroke from there
    }
  }

  private resetForNextAttempt(fromTee: boolean) {
    if (fromTee) {
      this.ballXY = [...this.teeXY];
      this.ball.body.setTranslation({ x: this.teeXY[0], y: BALL_RADIUS, z: this.teeXY[1] }, true);
      this.ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      this.ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      this.strokes = 0;
      this.startTime = performance.now();
    } else {
      const pos = this.ball.body.translation();
      this.ballXY = [pos.x, pos.z];
    }
    this.enterAim();
  }
}

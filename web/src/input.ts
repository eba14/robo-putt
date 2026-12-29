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

import { type Hole, type BuiltHole, HOLES, STAGE_TEE_XY, BALL_SPAWN_Y, buildHole, teardownHole, defaultAimAngle } from './course';
import {
  type Ball, ballSpeed, isSunk, powerToDistance, powerToSpeed, powerColor, sinkBall, spawnSinkVortex, applySandEffect,
  applyWindEffect, BALL_FRICTION, BALL_LINEAR_DAMPING,
} from './ball';
import { SwingController, positionStance, computeStanceTransform } from './swing';
import { HudPanel } from './hud';
import { AimVisuals } from './aimline';
import { AimDial } from './aimDial';
import {
  type ScoreData, loadScores, saveScores, updateHoleIfBetter, relativeParLabel, scoringTerm, scoringColor,
} from './scores';
import { AudioManager } from './audio';

// --- key state -------------------------------------------------------
// A held-keys set (for continuous adjustment) plus an edge-triggered
// queue (for confirm presses) -- mirrors PyBullet's KEY_IS_DOWN vs
// KEY_WAS_TRIGGERED distinction game.py's aim_phase/power_phase rely on.
const held = new Set<string>();
const triggered = new Set<string>();

window.addEventListener('keydown', (e) => {
  // Backspace now drives a real in-game action (backToAim) -- without
  // this, some browsers treat it as "navigate back" when focus isn't in
  // a text field, which would blow away the whole round's state. No
  // other key here needs this (nothing else risks leaving the page).
  if (e.code === 'Backspace') e.preventDefault();
  if (!held.has(e.code)) triggered.add(e.code);
  held.add(e.code);
});
window.addEventListener('keyup', (e) => held.delete(e.code));

function isHeld(code: string): boolean {
  return held.has(code);
}

// Dev-only: `?hole=N` (1-based, matching the HUD's own "Hole N/9" display)
// jumps straight to that hole on load instead of always starting at hole 1
// -- purely additive (absent/invalid param falls back to the existing
// default), used for verifying a specific hole's layout without playing
// through every previous one first.
function debugStartHoleIndex(): number {
  const raw = new URLSearchParams(window.location.search).get('hole');
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10) - 1;
  if (!Number.isFinite(n) || n < 0 || n >= HOLES.length) return 0;
  return n;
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
// (240Hz) constants -- angleOffset += 0.02 rad/step -> 4.8 rad/s.
const AIM_RATE = 4.8; // rad/s
// Retuned from the original 0.36/2.304 -- confirmed directly by solving
// power(t) = 0.01 + POWER_MIN_RATE*t + 0.5*POWER_RAMP*t^2 = 1 that the old
// constants filled the bar 0->100% in ~0.78s, well under a second, making
// the bar effectively binary (empty or full) for anything but a very
// precisely-timed release -- POWER_MAX_RATE (2.88/s) was never even
// reached before hitting the 1.0 ceiling on a single hold. These values
// solve the same equation to ~1.9s, a real window to release at an
// intended power instead of racing a near-instant fill.
const POWER_MIN_RATE = 0.15; // /s
const POWER_MAX_RATE = 2.88; // /s
const POWER_RAMP = 0.4; // /s^2

// How fast the robot's base can physically turn to face a new aim
// direction, in radians/second -- direct response to user feedback that
// an instant, zero-cost snap to face wherever the aim line currently
// points made lining up any shot trivial, dogleg or not. A small in-hole
// correction (a few degrees) still feels close to instant at this rate,
// but swinging all the way around for a sharp-angle dogleg (hole 7's
// ~90 degree bend) now costs a real, visible beat -- the player has to
// hold the aim key and wait for the base to actually get there, not just
// tap toward the target angle and putt immediately.
const TURN_RATE = 2.6; // rad/s

function shortestAngleDelta(from: number, to: number): number {
  return wrapAngle(to - from);
}

const MAX_STROKES = 10; // raised from the original 5, per direct user request -- gives up and moves on past this

// How "stopped" the ball has to be, and for how long, before the robot
// starts gliding to it -- direct user feedback: the old check (a single
// instantaneous dip below this same threshold) let the robot start moving
// while the ball was still visibly rolling/settling, since a slowing-but-
// not-yet-stopped ball can dip under a loose threshold for one frame
// (mid-bounce/wobble) while still decelerating overall. REST_HOLD_TIME is
// the actual fix -- speed has to stay under the threshold continuously,
// not just once.
//
// The threshold ITSELF is deliberately left close to its original value,
// not tightened -- confirmed directly (not assumed) that a much stricter
// number (0.015, tried first) runs straight into this damping model's own
// long exponential tail: BALL_LINEAR_DAMPING is a pure velocity-
// proportional drag (see ball.ts's own comment -- there's no separate
// rolling-friction term doing real work once the ball's actually
// rolling), so speed approaches zero asymptotically and a small enough
// threshold is *never effectively reached* in any reasonable time --
// traced a genuinely gentle putt (well under half power) still moving at
// 26+ seconds. 0.05 is what "looks stopped" to a player without chasing
// an asymptote that never resolves.
const REST_SPEED_THRESHOLD = 0.05; // m/s
const REST_HOLD_TIME = 0.35; // seconds

// A hard ceiling on how long "settling" waits at all, regardless of the
// threshold above -- the exponential-decay tail this threshold's own
// comment describes means even 0.05 isn't always reached quickly (traced
// a real, modest putt still above it at 26+ seconds). SETTLE_TIMEOUT_SPEED
// here is a sanity bound, not a second "looks stopped" threshold to chase
// the same asymptote against -- deliberately well above REST_SPEED_
// THRESHOLD, just high enough that a putt is reliably already under it by
// SETTLE_TIMEOUT seconds in (confirmed against a real traced decay curve:
// ~0.36 m/s at the 6s mark for a well-under-half-power putt), so the
// *timeout* is what actually decides, not this speed check re-gating it
// -- only a ball that's somehow still legitimately fast this far in
// (still ricocheting between obstacles, say) keeps waiting past it.
const SETTLE_TIMEOUT = 6; // seconds
const SETTLE_TIMEOUT_SPEED = 0.5; // m/s

// A ball whose Y has fallen this far below the playing surface has left
// every valid collider on the course (the always-present rough backdrop
// has no collider at all -- see main.ts's ground -- so anything outside
// the current hole's own fairway/wall footprint is in freefall, not
// resting on anything). Real, previously unhandled: an overshot backward
// hit past the tee's open end (no wall there, unlike the other three
// sides), or a wild bounce off an obstacle, would just fall forever with
// nothing catching it -- the ball frozen mid-fall, no stroke ever
// registering as "done." Confirmed this is genuinely reachable, not a
// theoretical worry: the fairway box only extends laneHalfLength + 0.15m
// past the tee (see course.ts's buildHole), a real, hittable margin.
const OOB_Y = -0.3;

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

// M7: how long each hole's intro card shows before play goes live --
// direct counterpart to game.py's show_hole_intro's brief pause. A key
// press skips it early (see updateIntro) so it's a beat, not a tax.
const INTRO_DURATION = 1.8; // seconds

type Phase = 'title' | 'intro' | 'aim' | 'power' | 'precision' | 'swinging' | 'settling' | 'moving' | 'sunk' | 'complete';

// --- precision/steadiness meter -----------------------------------------
// Direct user request: aim+power alone always deliver exactly the
// direction/speed dialed in, which a player can solve once and repeat --
// "the default direction and speed ranges are kind of obvious and easy."
// One more real, timing-based read before the putt fires: a needle sweeps
// a bar; locking it inside the green zone fires the putt true, locking it
// outside deviates the actual shot by an amount that scales with how far
// off the lock was -- same genre as a classic golf-game swing meter, built
// from scratch here (nothing like it existed in this file before). Direct
// follow-up user feedback that the original single-clean-zone version
// felt "a bit too easy" once learned: the bar now shows four real,
// concentric bands (green/yellow/red/black, see hud.ts's
// showPrecisionMeter), and which way the shot actually drifts is no
// longer a coin flip -- it follows which SIDE of center the lock landed
// on (see resolvePrecision), a real, learnable relationship instead of
// "the same miss distance could still go either direction."
const PRECISION_SWEEP_PERIOD = 1.1; // seconds for one full 0->1->0 sweep
// Four concentric bands, not a single clean-or-not zone -- direct user
// feedback that the original binary version felt "a bit too easy" once
// learned. Green (a tad smaller than the old single clean zone, direct
// user request), then yellow, then red, then black for the worst misses,
// symmetric around the bar's own center (0.5) on both sides. Each
// boundary is a half-width FROM center, same convention the old
// PRECISION_CLEAN_HALF_WIDTH already used -- hud.ts's showPrecisionMeter
// renders the matching gradient directly from these three numbers, so
// there's exactly one place this geometry is defined.
const PRECISION_GREEN_HALF_WIDTH = 0.08; // was 0.1 -- "a TAD bit smaller"
const PRECISION_YELLOW_HALF_WIDTH = 0.18;
const PRECISION_RED_HALF_WIDTH = 0.32; // beyond this, out to the bar's own edge (0.5), is the black band
// A hard ceiling so a player who never locks at all still eventually
// putts -- same "don't let this phase stall the game forever" rule
// SETTLE_TIMEOUT/MAX_STROKES already apply elsewhere in this file.
// Raised 2.6->20 per direct user request (real breathing room to react,
// not a split-second reflex check) -- the e2e round test was updated
// alongside this to actually press Enter/Space during this phase now
// (same "don't let the test assume the old number" rule the settle-
// timing history already established) rather than ride this much longer
// timeout on every single stroke, which would have made a already-long
// test impractically slow. Resolves against wherever the sweep happens
// to be at that instant, same as a player's own late lock would.
const PRECISION_TIMEOUT = 20; // seconds
// Worst-case angular deviation (a lock at the very edge of the bar) --
// scaled by both how far outside the clean zone the lock landed AND a
// random factor, so the same "miss distance" doesn't always cost the
// exact same, predictable amount -- the whole point is unpredictability
// for anything less than a clean lock, not a new, differently-shaped
// predictable formula.
const PRECISION_MAX_DEVIATION_RAD = 0.3; // ~17 degrees at the worst miss
const PRECISION_MAX_POWER_LOSS = 0.18; // fraction of confirmed power lost at the worst miss
// How long the result text ("Clean hit!" / "Off-center...") stays up
// before the swing actually fires -- a silent instant cut from "you just
// locked the meter" straight to the putt animation would read as the lock
// not having done anything at all.
const PRECISION_RESULT_HOLD = 0.6; // seconds

export class RoundController {
  private phase: Phase = 'title';
  private world: RAPIER.World;
  private scene: THREE.Scene;
  private robot: URDFRobot;
  private ball: Ball;
  private swing: SwingController;
  private hud: HudPanel;
  private aimVisuals: AimVisuals;
  private aimDial: AimDial;
  private audio: AudioManager;

  private holeIndex = 0;
  private hole: Hole;
  private built: BuiltHole;

  private ballXY: [number, number];
  private aimOffset = 0;
  // The robot base's actual current facing -- separate from `aimOffset`'s
  // target angle now that turning is rate-limited (see TURN_RATE):
  // updateAim eases this toward the aim line's target instead of snapping
  // to it, and a confirm commits to wherever the base actually IS right
  // now, not wherever the aim line is currently pointing. Kept in sync
  // (set directly, not eased) at every point the robot's orientation is
  // set some other way -- the constructor's default facing, the end of
  // enterMoving's glide, and enterSwinging's final snap.
  private facingAngle = 0;
  private power = 0.01;
  private powerHeldTime = 0;
  private confirmedAngle = 0;
  private confirmedPower = 0;
  private precisionElapsed = 0;
  private precisionResultElapsed = 0;
  private precisionLockedNeedle = 0;
  private precisionResolved = false;
  private strokes = 0;
  private restElapsed = 0;
  private settlingElapsed = 0;
  private startTime = performance.now();
  private hasMoved = false;
  // The ball's (x, z) at the end of the PREVIOUS settling frame -- lets
  // isSunk check the whole segment the ball traveled this frame against
  // the cup, not just where it ended up (see ball.ts's isSunk for the
  // real frame-quantization bug this fixes). Reset to null at the start
  // of every new stroke (enterSwinging) so a stale pre-swing position
  // never gets checked as part of this stroke's very first frame.
  private prevBallXZ: [number, number] | null = null;
  private wasInSand = false;
  private roundStrokes: number[] = []; // this round's final per-hole stroke counts, for the end-of-round summary
  private scoreData: ScoreData;

  private moveElapsed = 0;
  private moveFromPos = new THREE.Vector3();
  private moveFromQuat = new THREE.Quaternion();
  private moveToPos = new THREE.Vector3();
  private moveToQuat = new THREE.Quaternion();
  private moveTargetAngle = 0;

  private introElapsed = 0;

  private onHoleReady?: (hole: Hole, built: BuiltHole) => void;

  constructor(
    world: RAPIER.World,
    scene: THREE.Scene,
    robot: URDFRobot,
    ball: Ball,
    swing: SwingController,
    hud: HudPanel,
    aimVisuals: AimVisuals,
    aimDial: AimDial,
    audio: AudioManager,
    onHoleReady?: (hole: Hole, built: BuiltHole) => void,
  ) {
    this.world = world;
    this.scene = scene;
    this.robot = robot;
    this.ball = ball;
    this.swing = swing;
    this.hud = hud;
    this.aimVisuals = aimVisuals;
    this.aimDial = aimDial;
    this.aimDial.onChange = (value) => { this.aimOffset = value; };
    this.audio = audio;
    this.onHoleReady = onHoleReady;
    this.scoreData = loadScores();

    this.holeIndex = debugStartHoleIndex();
    this.hole = HOLES[this.holeIndex];
    this.built = buildHole(world, scene, this.hole, STAGE_TEE_XY);
    this.ballXY = [...STAGE_TEE_XY];
    // Matches main.ts's own default-facing calculation (the tee segment's
    // own heading, NOT the cup direction -- see defaultAimAngle's own
    // comment) so this doesn't disagree with wherever the robot is
    // actually visually posed on the very first frame.
    this.facingAngle = defaultAimAngle(this.hole);
    this.onHoleReady?.(this.hole, this.built);

    // M7: the round's timer/input don't start until the player confirms
    // the title screen (game.py's wait_for_start) -- hole 1's geometry is
    // already built above so the scene behind the title card isn't empty,
    // but nothing about it is live yet.
    this.phase = 'title';
    this.hud.showStartScreen();
  }

  update(dt: number) {
    this.updateWaterAnimation(dt);

    // Matches game.py's `M` mute/unmute -- checked every frame regardless
    // of phase, same as the original (works on the title screen too).
    if (wasTriggered('KeyM')) {
      const muted = this.audio.toggleMute();
      this.hud.setMuted(muted);
    }

    if (this.phase !== 'title' && this.phase !== 'complete') {
      const elapsed = (performance.now() - this.startTime) / 1000;
      const best = this.scoreData.holes[this.hole.name] ?? null;
      this.hud.setHeader(
        `Hole ${this.holeIndex + 1}/${HOLES.length}: ${this.hole.name}`,
        this.hole.par,
        this.strokes,
        elapsed,
        best,
        this.roundScoreLabel(),
      );
    }

    switch (this.phase) {
      case 'title':
        this.updateTitle();
        break;
      case 'intro':
        this.updateIntro(dt);
        break;
      case 'aim':
        this.updateAim(dt);
        break;
      case 'power':
        this.updatePower(dt);
        break;
      case 'precision':
        this.updatePrecision(dt);
        break;
      case 'swinging':
        this.swing.update(dt);
        if (this.swing.isIdle) {
          this.phase = 'settling';
          this.settlingElapsed = 0;
        }
        break;
      case 'settling':
        this.updateSettling(dt);
        break;
      case 'moving':
        this.updateMoving(dt);
        break;
      case 'sunk':
        break; // waiting on sinkBall's animation + banner timeout (see updateSettling) -- input ignored
      case 'complete':
        this.updateComplete();
        break;
    }
    clearTriggered();
  }

  /** "E thru 3" / "+2 thru 5" -- how the round is going across the holes
   * actually finished so far, not counting the one in progress (standard
   * golf convention: a live score only moves once you hole out). Previously
   * this number only existed at the very end (hud.ts's round summary) --
   * the in-hole HUD never showed it during play at all. Empty on hole 1
   * before anything's been completed, which setHeader treats as "omit the
   * line entirely" rather than showing a meaningless "E thru 0". */
  private roundScoreLabel(): string {
    if (this.roundStrokes.length === 0) return '';
    const strokesSoFar = this.roundStrokes.reduce((sum, s) => sum + s, 0);
    const parSoFar = HOLES.slice(0, this.roundStrokes.length).reduce((sum, h) => sum + h.par, 0);
    return `Round: ${relativeParLabel(strokesSoFar - parSoFar)} thru ${this.roundStrokes.length}`;
  }

  /** Advances the water shader's time uniform (see hazards.ts's
   * makeWaterMaterial) for whichever water-hole meshes are currently
   * built -- ties the animation's lifetime directly to `this.built`
   * instead of a separate registry, so it just stops updating once
   * teardownHole drops the reference, no cleanup bookkeeping needed. */
  private updateWaterAnimation(dt: number) {
    for (const handle of this.built.handles) {
      const material = (handle.mesh as THREE.Mesh).material as THREE.ShaderMaterial | undefined;
      if (material?.uniforms?.uTime) material.uniforms.uTime.value += dt;
    }
  }

  /** M7's title screen -- waits for the player to confirm before anything
   * (the round timer included) actually starts. See the constructor for
   * why hole 1's geometry is already built and sitting behind it. */
  private updateTitle() {
    if (wasTriggered('Space') || wasTriggered('Enter')) {
      this.audio.resume(); // must happen inside a real user-gesture handler -- this keydown is one
      this.audio.play('uiConfirm');
      this.audio.playAmbientLoop();
      this.hud.hideStartScreen();
      this.enterHoleIntro();
    }
  }

  private enterHoleIntro() {
    this.phase = 'intro';
    this.introElapsed = 0;
    this.hud.showHoleIntro(this.holeIndex + 1, HOLES.length, this.hole.name, this.hole.par);
  }

  /** M7's per-hole intro card -- a brief pause (or a keypress to skip it)
   * before `enterAim` actually goes live. The hole's own elapsed-time
   * timer starts here, not before -- a hole's "Time:" shouldn't include
   * however long the player spent reading its intro card. */
  private updateIntro(dt: number) {
    this.introElapsed += dt;
    if (this.introElapsed >= INTRO_DURATION || wasTriggered('Space') || wasTriggered('Enter')) {
      this.hud.hideHoleIntro();
      this.startTime = performance.now();
      this.enterAim();
    }
  }

  private enterAim() {
    this.phase = 'aim';
    // aimOffset is measured relative to baseAngle (the straight line to
    // the cup) -- defaulting it to 0 used to mean "start pointed exactly
    // at the hole," a free giveaway of the correct direction on every
    // bent hole. Direct user request: default to the tee's own neutral
    // heading instead (see defaultAimAngle), so aimOffset starts at
    // whatever that angle actually is relative to the true cup line, not
    // zero -- the player has to actually aim, same as this.facingAngle's
    // own constructor-time default already does for the very first hole.
    const baseAngle = Math.atan2(
      this.built.holeXY[1] - this.ballXY[1],
      this.built.holeXY[0] - this.ballXY[0],
    );
    this.aimOffset = wrapAngle(defaultAimAngle(this.hole) - baseAngle);
    this.hud.setPrompt('AIM -- Left/Right or drag the dial, Enter/Space to confirm');
    this.hud.clearPower();
    this.aimDial.setValue(this.aimOffset);
    this.aimDial.show();
  }

  private updateAim(dt: number) {
    if (this.checkBallDisturbedDuringStance()) return;
    if (isHeld('ArrowLeft')) this.aimOffset += AIM_RATE * dt;
    if (isHeld('ArrowRight')) this.aimOffset -= AIM_RATE * dt;
    this.aimOffset = wrapAngle(this.aimOffset); // wrapped, not clamped -- full 360 degrees, same as game.py
    this.aimDial.setValue(this.aimOffset); // keeps the dial's own handle in sync with arrow-key adjustment

    const baseAngle = Math.atan2(
      this.built.holeXY[1] - this.ballXY[1],
      this.built.holeXY[0] - this.ballXY[0],
    );
    const targetAngle = baseAngle + this.aimOffset;
    this.aimVisuals.showAim(this.ballXY[0], this.ballXY[1], targetAngle);

    // The base eases toward targetAngle at a capped rate (TURN_RATE)
    // instead of snapping to it -- a sharp-angle dogleg now visibly takes
    // real time to swing around to, not an instant, zero-cost re-aim.
    const delta = shortestAngleDelta(this.facingAngle, targetAngle);
    const maxStep = TURN_RATE * dt;
    this.facingAngle = wrapAngle(
      Math.abs(delta) <= maxStep ? targetAngle : this.facingAngle + Math.sign(delta) * maxStep,
    );
    positionStance(this.robot, this.ballXY[0], this.ballXY[1], [Math.cos(this.facingAngle), Math.sin(this.facingAngle)]);

    if (wasTriggered('Space') || wasTriggered('Enter')) {
      // Commits to wherever the base is ACTUALLY facing right now, not
      // wherever the aim line is currently pointing -- snapping the aim
      // stick to a big angle and confirming before the base has caught up
      // putts along the stale, not-yet-reached direction. That gap is the
      // whole point: it's what makes TURN_RATE a real constraint instead
      // of a cosmetic delay with no gameplay consequence.
      this.confirmedAngle = this.facingAngle;
      this.audio.play('uiConfirm');
      this.enterPower();
    }
  }

  private enterPower() {
    this.phase = 'power';
    this.power = 0.01;
    this.powerHeldTime = 0;
    this.hud.setPrompt('POWER -- Up/Down to adjust, Backspace to re-aim, Enter/Space to putt');
    this.aimDial.hide();
  }

  /** Direct user request: "what if a user decides they wanna change the
   * direction...they can use backspace maybe?" -- a real way back from
   * the power phase into aim, not just forward-only commits. Deliberately
   * NOT a call to enterAim() -- that resets aimOffset back to the hole's
   * own default neutral heading (right for the真 start of a hole, wrong
   * here: the player's own last aim choice, and however far the base has
   * actually eased toward it, both need to survive the round trip
   * untouched -- "going back to fix my aim" shouldn't throw it away and
   * make them re-aim from scratch). Scoped to aim <-> power only, on
   * purpose -- the precision phase is a timed-reaction mechanic (a
   * sweeping needle, not a held value), and backing out of it mid-sweep
   * to reconsider power would undercut the actual challenge it's testing.
   */
  private backToAim() {
    this.phase = 'aim';
    this.hud.setPrompt('AIM -- Left/Right or drag the dial, Enter/Space to confirm');
    this.hud.clearPower();
    this.aimDial.setValue(this.aimOffset); // already holds the player's own last choice, not reset
    this.aimDial.show();
    this.audio.play('uiConfirm');
  }

  /** Same round-trip idea as backToAim, one phase further along -- direct
   * user follow-up: "there should be a backspace option from direction
   * tilt meter back to power percentage." this.power already holds
   * whatever the player last set it to (enterPrecision/resolvePrecision
   * never touch it, only read it into confirmedPower), so re-showing the
   * power meter from here is a real resume, not a reset back to 0.01. */
  private backToPower() {
    this.phase = 'power';
    this.hud.clearPrecisionMeter();
    this.hud.setPrompt('POWER -- Up/Down to adjust, Backspace to re-aim, Enter/Space to putt');
    this.hud.setPower(this.power, powerToDistance(this.power), powerColor(this.power));
    this.audio.play('uiConfirm');
  }

  private updatePower(dt: number) {
    if (this.checkBallDisturbedDuringStance()) return;
    if (wasTriggered('Backspace')) {
      this.backToAim();
      return;
    }
    const upHeld = isHeld('ArrowUp');
    const downHeld = isHeld('ArrowDown');
    this.powerHeldTime = upHeld || downHeld ? this.powerHeldTime + dt : 0;
    const rate = Math.min(POWER_MAX_RATE, POWER_MIN_RATE + this.powerHeldTime * POWER_RAMP);
    if (upHeld) this.power = Math.min(1.0, this.power + rate * dt);
    if (downHeld) this.power = Math.max(0.01, this.power - rate * dt);

    const distance = powerToDistance(this.power);
    const color = powerColor(this.power);
    // No in-world power line/landing marker any more -- see aimline.ts's
    // own comment. The HUD's power bar/text (hud.ts) is the only feedback.
    this.hud.setPower(this.power, distance, color);

    if (wasTriggered('Space') || wasTriggered('Enter')) {
      this.confirmedPower = this.power;
      this.enterPrecision();
    }
  }

  private enterPrecision() {
    this.phase = 'precision';
    this.precisionElapsed = 0;
    this.precisionResultElapsed = 0;
    this.precisionResolved = false;
    this.hud.clearPrompt();
    this.hud.clearPower();
    this.hud.showPrecisionMeter(PRECISION_GREEN_HALF_WIDTH, PRECISION_YELLOW_HALF_WIDTH, PRECISION_RED_HALF_WIDTH);
  }

  /** The sweep itself -- a plain triangle wave 0..1..0, not a sine, so the
   * needle's own speed is constant (a sine wave eases near the ends,
   * which would make the edges of the bar effectively easier to land on
   * than the middle, undermining the clean zone sitting dead-center). */
  private precisionSweepValue(elapsed: number): number {
    const t = (elapsed % PRECISION_SWEEP_PERIOD) / PRECISION_SWEEP_PERIOD; // 0..1 across one full period
    const phase = t < 0.5 ? t * 2 : 2 - t * 2; // 0->1 over the first half, 1->0 over the second
    return phase;
  }

  private updatePrecision(dt: number) {
    if (this.checkBallDisturbedDuringStance()) return;

    if (!this.precisionResolved) {
      // Direct user follow-up: "there should be a backspace option from
      // direction tilt meter back to power percentage." Only while the
      // needle is still actively sweeping (not once it's actually locked
      // in and the result is already showing -- backToPower's own job is
      // "let me reconsider before this commits," not "undo a result
      // that's already been computed and is just waiting to animate").
      if (wasTriggered('Backspace')) {
        this.backToPower();
        return;
      }
      this.precisionElapsed += dt;
      const needle = this.precisionSweepValue(this.precisionElapsed);
      this.hud.setPrecisionNeedle(needle);
      const lockedByPlayer = wasTriggered('Space') || wasTriggered('Enter');
      if (lockedByPlayer || this.precisionElapsed >= PRECISION_TIMEOUT) {
        this.precisionLockedNeedle = needle;
        this.resolvePrecision(lockedByPlayer);
      }
      return;
    }

    this.precisionResultElapsed += dt;
    if (this.precisionResultElapsed >= PRECISION_RESULT_HOLD) {
      this.hud.clearPrecisionMeter();
      this.enterSwinging();
    }
  }

  /** Computes and applies the actual deviation from how far `
   * this.precisionLockedNeedle` landed outside the clean zone, then shows
   * the result for a beat (updatePrecision's own PRECISION_RESULT_HOLD)
   * before the swing actually fires. A clean lock applies no deviation at
   * all -- confirmedAngle/confirmedPower stay exactly what the player
   * dialed in, same as before this mechanic existed. */
  private resolvePrecision(lockedByPlayer: boolean) {
    this.precisionResolved = true;
    this.precisionResultElapsed = 0;
    this.audio.play('uiConfirm');

    const signedOffset = this.precisionLockedNeedle - 0.5; // negative = locked on the bar's left half, positive = right half
    const absOffset = Math.abs(signedOffset);
    const missDistance = Math.max(0, absOffset - PRECISION_GREEN_HALF_WIDTH);
    const maxMissDistance = 0.5 - PRECISION_GREEN_HALF_WIDTH;
    const missFraction = maxMissDistance > 0 ? Math.min(1, missDistance / maxMissDistance) : 0;

    if (missFraction <= 0) {
      this.hud.showPrecisionResult('Clean hit!', '#4ade80');
      return;
    }

    // Direct user request: which way the shot actually misses is no
    // longer a coin flip -- it now follows which SIDE of the bar's center
    // the lock landed on (left half drags the shot one way, right half
    // the other), a real, learnable relationship instead of "even a
    // perfectly-read miss distance could still go either direction."
    // Magnitude keeps its own randomness on top of the deterministic
    // miss-based scale -- the user only asked for the DIRECTION to stop
    // being random, not the size of the miss.
    const sign = Math.sign(signedOffset) || 1;
    const randomScale = 0.7 + Math.random() * 0.6;
    const angleDeviation = missFraction * PRECISION_MAX_DEVIATION_RAD * randomScale * sign;
    const powerLoss = missFraction * PRECISION_MAX_POWER_LOSS * (0.7 + Math.random() * 0.6);

    this.confirmedAngle = wrapAngle(this.confirmedAngle + angleDeviation);
    this.confirmedPower = Math.max(0.01, this.confirmedPower * (1 - powerLoss));

    // Labeled against the SAME three band boundaries the meter itself
    // renders (hud.ts's showPrecisionMeter) -- yellow/red/black, not just
    // a single "off-center" bucket, so the result text always matches
    // whichever colored band the lock actually landed in.
    const side = sign > 0 ? 'right' : 'left';
    let label: string;
    let color: string;
    if (absOffset <= PRECISION_YELLOW_HALF_WIDTH) {
      label = `A little tilt -- drifting ${side}`;
      color = '#facc15';
    } else if (absOffset <= PRECISION_RED_HALF_WIDTH) {
      label = `Off-center -- pulling ${side}`;
      color = '#f87171';
    } else {
      label = `Way off -- hard pull ${side}!`;
      color = '#991b1b';
    }
    if (!lockedByPlayer) label = 'Too slow -- the putter tilted!';
    this.hud.showPrecisionResult(label, color);
  }

  private enterSwinging() {
    this.phase = 'swinging';
    this.aimVisuals.hideAll();
    this.hud.clearPrompt();
    this.hud.clearPower();
    this.strokes += 1;
    this.hasMoved = false;
    this.prevBallXZ = null; // this stroke's flight hasn't started yet -- see the field's own comment
    // A real, confirmed bug fixed here (direct user report: "after a
    // sandtrap hit...the robot goes still and freezes the game"): a
    // stroke that comes to rest INSIDE a sand trap leaves the ball's own
    // collider friction/body linear damping set to the elevated sand
    // values (applySandEffect, ball.ts) -- correctly so, while it's
    // actually resting there. But this never got reset before the NEXT
    // stroke's own launch velocity was applied, so a new shot taken from
    // inside sand started already handicapped by sand-level drag from
    // frame one, not the ordinary baseline updateSettling's own
    // applySandEffect call would otherwise (re-)establish fresh. Against
    // a small trap radius, that extra drag can be enough that a shot
    // calibrated (via the power bar's own distance table, which assumes
    // baseline friction) to easily clear the trap instead barely crawls
    // and settles again -- STILL inside the same sand, now handicapped
    // the exact same way for the stroke after that too, and so on: not
    // an engine hang, but a real, repeatable "stuck in the trap no matter
    // how hard I putt" trap a player would reasonably describe as a
    // freeze. Resetting to baseline here means every new stroke starts
    // from the same clean physics state regardless of where the last one
    // ended, and updateSettling's own applySandEffect call re-applies the
    // correct (possibly sand) values fresh on its very first frame if the
    // ball is still actually sitting in sand -- this doesn't weaken sand
    // at all, it just stops a stale leftover handicap from silently
    // stacking onto a shot that hasn't even left the tee position yet.
    this.ball.collider.setFriction(BALL_FRICTION);
    this.ball.body.setLinearDamping(BALL_LINEAR_DAMPING);
    this.wasInSand = false;
    this.audio.play('swingWhoosh');

    const direction: [number, number] = [Math.cos(this.confirmedAngle), Math.sin(this.confirmedAngle)];
    positionStance(this.robot, this.ballXY[0], this.ballXY[1], direction);

    const speed = powerToSpeed(this.confirmedPower);
    this.swing.play(() => {
      this.ball.body.setLinvel({ x: speed * direction[0], y: 0, z: speed * direction[1] }, true);
      this.audio.play('puttImpact');
    });
  }

  private updateSettling(dt: number) {
    this.settlingElapsed += dt;
    const pos = this.ball.body.translation();
    const speed = ballSpeed(this.ball.body);
    if (speed > 0.05) this.hasMoved = true;

    if (pos.y < OOB_Y) {
      this.handleOutOfBounds();
      return;
    }

    const isInSandNow = applySandEffect(this.ball, pos.x, pos.z, this.built.hazardZones, this.wasInSand);
    if (isInSandNow && !this.wasInSand) this.audio.play('sandShuffle');
    this.wasInSand = isInSandNow;
    applyWindEffect(this.ball, pos.x, pos.z, this.built.windZones, dt);

    // Checks the whole segment from last frame's position to this one
    // against the cup (once prevBallXZ is populated), not just this
    // frame's single endpoint -- see ball.ts's isSunk for the real
    // frame-quantization bug this fixes. Updated for every frame
    // regardless of outcome, right after being read, so the NEXT frame
    // always has last frame's real position to check against.
    const sunk = isSunk(
      pos.x, pos.z, this.built.holeXY, this.built.radius, speed, 1.5,
      this.prevBallXZ?.[0], this.prevBallXZ?.[1],
    );
    this.prevBallXZ = [pos.x, pos.z];

    if (sunk) {
      this.phase = 'sunk'; // input ignored until advanceToNextHole below re-enters 'aim' --
                            // otherwise arrow keys would start moving the robot mid-celebration
      this.audio.play('sink');

      const elapsed = (performance.now() - this.startTime) / 1000;
      const wasNewBest =
        !this.scoreData.holes[this.hole.name] || this.strokes < this.scoreData.holes[this.hole.name].bestStrokes;
      this.scoreData = updateHoleIfBetter(this.scoreData, this.hole.name, this.strokes, elapsed);
      saveScores(this.scoreData);

      // Real golf scoring language instead of a flat "SUNK!" regardless of
      // how many strokes it took -- see scores.ts's scoringTerm/scoringColor.
      const term = scoringTerm(this.strokes, this.hole.par).toUpperCase();
      // Direct user request: "bogey and above should NOT have an
      // exclamation mark next to it...its not cool." Par-or-better (and
      // Hole in One, which always overrides regardless of par) keeps the
      // celebratory "!"; Bogey, Double Bogey, and every plain "+N" beyond
      // that don't earn one. "New best!" itself is untouched either way --
      // that's celebrating a real personal best, not the score's own
      // quality, so it stays exclaimed even on an otherwise bogey result.
      const termExclaim = this.strokes === 1 || this.strokes - this.hole.par <= 0 ? '!' : '';
      const bannerText = wasNewBest ? `${term}${termExclaim} New best!` : `${term}${termExclaim}`;
      const bannerColor = scoringColor(this.strokes, this.hole.par);

      // The Finale's own "it gets pulled down" moment -- see ball.ts's
      // spawnSinkVortex for why this is a separate, layered effect
      // rather than a change to sinkBall's own (every-hole) animation.
      if (this.hole.name === 'The Finale') {
        spawnSinkVortex(this.scene, this.built.holeXY);
      }

      sinkBall(this.ball, this.built.holeXY, () => {
        this.hud.showBanner(bannerText, bannerColor);
        setTimeout(() => {
          this.hud.clearBanner();
          this.advanceToNextHole();
        }, 1200);
      });
      return;
    }

    if (!this.hasMoved) return; // never left the tee yet this stroke -- nothing to settle

    if (speed < REST_SPEED_THRESHOLD) {
      this.restElapsed += dt;
    } else {
      this.restElapsed = 0; // still visibly rolling -- reset the hold timer, not just check once
    }
    const genuinelyAtRest = this.restElapsed >= REST_HOLD_TIME;
    // See SETTLE_TIMEOUT's own comment -- the damping model's exponential
    // tail means genuinelyAtRest can take a very long time to ever
    // trigger. A flat cap once SETTLE_TIMEOUT has elapsed, gated only by
    // a sanity bound (not still legitimately flying) rather than a second
    // speed threshold -- gating on SETTLE_TIMEOUT_SPEED too just moved
    // the same asymptote problem one step over, since crossing a lower
    // threshold is still subject to the same slow tail.
    const waitedLongEnough = this.settlingElapsed >= SETTLE_TIMEOUT && speed < SETTLE_TIMEOUT_SPEED;
    if (!genuinelyAtRest && !waitedLongEnough) return;
    this.restElapsed = 0;

    if (this.strokes >= MAX_STROKES) {
      this.phase = 'sunk'; // reusing the same "input ignored, waiting on a timed banner" state
      this.audio.play('giveUp');
      // Black, not a red -- direct user request: hitting the max-stroke
      // cap is its own distinct outcome, not just "a very bad score," so
      // it gets its own distinct indicator color rather than reusing
      // whichever shade of red the scoring scale happens to end on.
      this.hud.showBanner('Gave up', '#000000');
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

  /** A stroke that sends the ball past every wall this course has (real,
   * reachable -- see OOB_Y's own comment) costs a stroke and resets to
   * where it was hit from, same spirit as real golf's out-of-bounds rule
   * -- not a silent freeze while the ball falls forever off-camera. */
  private handleOutOfBounds() {
    this.restElapsed = 0;
    this.hasMoved = false;
    // A real, confirmed bug (found via a live trace, not guessed): the
    // stroke that reaches exactly MAX_STROKES can ALSO go out of bounds
    // (this function is reached from updateSettling's OOB check, which
    // runs before its own MAX_STROKES check further down -- that check
    // only guards the "ball came to rest normally" branch). The +1 OOB
    // penalty below then pushes strokes to MAX_STROKES+1 before this
    // function's own cap check ever gets a chance to catch it, so the
    // recorded/displayed total can exceed the documented ceiling by one.
    // Clamped so strokes can never actually stroke past MAX_STROKES,
    // regardless of which check reaches it first.
    this.strokes = Math.min(this.strokes + 1, MAX_STROKES);

    if (this.strokes >= MAX_STROKES) {
      this.phase = 'sunk';
      this.audio.play('giveUp');
      // Black, same reasoning as the ordinary give-up banner above --
      // the max-stroke cap is its own distinct outcome, not just a worse
      // shade of red on the normal scoring scale.
      this.hud.showBanner('Out of bounds -- Gave up', '#000000');
      setTimeout(() => {
        this.hud.clearBanner();
        this.advanceToNextHole();
      }, 1200);
      return;
    }

    // hole.hasWaterHazard (hole 8's open-sided beam) reuses this exact
    // same code path -- a ball that drifts off the beam's narrow, wall-
    // less width has nothing under it either, so it free-falls and trips
    // this same OOB_Y check. No new detection logic needed, just a
    // different sound/message so it reads as "you fell in the water," not
    // a generic wall bank.
    if (this.hole.hasWaterHazard) {
      this.audio.play('splash');
      this.hud.showBanner('SPLASH! +1 stroke', '#38bdf8');
    } else {
      this.audio.play('wallBank'); // stands in for "you hit something out there," same as a normal bank
      this.hud.showBanner('Out of bounds! +1 stroke', '#f87171');
    }
    setTimeout(() => this.hud.clearBanner(), 1000);

    this.ball.body.setTranslation({ x: this.ballXY[0], y: BALL_SPAWN_Y, z: this.ballXY[1] }, true);
    this.ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.enterMoving(this.ballXY[0], this.ballXY[1]);
  }

  private enterMoving(newBallX: number, newBallZ: number) {
    this.phase = 'moving';
    this.moveElapsed = 0;
    this.audio.play('robotGlide'); // was silent -- every other phase transition already had its own sound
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
    this.moveTargetAngle = baseAngle;
    const target = computeStanceTransform(newBallX, newBallZ, [Math.cos(baseAngle), Math.sin(baseAngle)]);
    this.moveToPos.copy(target.position);
    this.moveToQuat.copy(target.quaternion);
  }

  // A real, confirmed bug fixed here, found via direct user report: once
  // the ball is confirmed at rest, this.ballXY is a fixed SNAPSHOT --
  // every later phase ('moving' glides the robot there, 'aim'/'power'
  // position the stance and compute the aim angle from it) trusts that
  // snapshot as permanent truth. Nothing ever re-checked whether the
  // ball was STILL there. A world hazard that keeps moving after the
  // ball settles (a windmill blade sweeping back through, most
  // concretely) can knock the ball somewhere else entirely while the
  // robot is still gliding toward, or already standing at, the stale
  // spot -- the next putt would then swing from empty space, or apply
  // its impulse to a ball that's no longer anywhere near where the
  // robot/aim line/HUD all still think it is. Called from every phase
  // between a confirmed settle and the next actual swing ('moving',
  // 'aim', 'power') -- if the ball has either started moving again or
  // physically drifted from the snapshot, bails back to 'settling' so
  // the real wait-for-rest logic (updateSettling) runs again against
  // wherever the ball actually is now, and `enterMoving` gets called a
  // second time with the real, current position once it re-settles.
  // Deliberately NOT checked during 'swinging' -- that animation is
  // already committed and brief; see this method's own history for why.
  //
  // A real, confirmed bug fixed here, found by the e2e round test (not
  // guessed): the first version of this check compared against
  // REST_SPEED_THRESHOLD (0.05), the STRICT "looks stopped" threshold --
  // but updateSettling's own SETTLE_TIMEOUT escape hatch (see its own
  // comment) deliberately calls enterMoving once a shot has merely
  // dropped under SETTLE_TIMEOUT_SPEED (0.5), BECAUSE the damping
  // model's exponential tail means 0.05 isn't always reached in any
  // reasonable time. The instant that escape-hatch ball (genuinely
  // between 0.05 and 0.5, nothing wrong with it) reached 'moving', this
  // check saw speed > 0.05 and treated normal residual decay as a fresh
  // disturbance -- bouncing straight back to 'settling', which hits the
  // SAME timeout and sends it right back, forever. Confirmed directly:
  // the full-round e2e test hung for 18+ minutes and never finished a
  // single hole once this shipped. Fixed by matching updateSettling's
  // OWN sanity bound (SETTLE_TIMEOUT_SPEED) instead of inventing a
  // stricter one that conflicts with it -- only a speed genuinely above
  // what updateSettling itself already accepts as "settled enough" counts
  // as a real disturbance.
  //
  // A second real bug avoided here (caught on re-review before shipping,
  // not just the first fix): a position-drift check was tried alongside
  // the speed check, on the theory that a ball could get relocated
  // without ever showing a high instantaneous speed. But this engine
  // never moves anything WITHOUT imparting velocity -- and the same
  // escape-hatch ball above can legitimately coast at just under
  // SETTLE_TIMEOUT_SPEED for an unbounded time while the player takes
  // their time aiming, drifting arbitrarily far given enough of it. No
  // FIXED distance threshold is safe against that -- it's the exact
  // same "strict threshold the exponential tail eventually violates"
  // trap the speed-only fix above was written to avoid, just relocated
  // to a different variable. Speed alone is the correct, sufficient
  // signal: anything that actually re-disturbs the ball imparts real
  // velocity, which this already catches.
  private checkBallDisturbedDuringStance(): boolean {
    const speed = ballSpeed(this.ball.body);
    if (speed <= SETTLE_TIMEOUT_SPEED) {
      // Direct user request: "if the sweeper moves the ball...the robot
      // should also adjust to the movement too." A slider's own push can
      // nudge the ball without ever crossing the real "disturbed, reset
      // to settling" threshold just below (that's reserved for a shove
      // severe enough to restart the whole stroke) -- but a sub-threshold
      // nudge still visibly moves the ball, so the robot's own stance
      // (and the aim line, which reads this same ballXY) should keep
      // following it live instead of standing frozen over empty space
      // while the ball quietly drifts out from under it.
      const pos = this.ball.body.translation();
      this.ballXY = [pos.x, pos.z];
      return false;
    }

    this.phase = 'settling';
    this.settlingElapsed = 0;
    this.restElapsed = 0;
    this.hasMoved = true; // already in motion again -- updateSettling's own !hasMoved guard must not bail early
    this.prevBallXZ = null;
    this.aimVisuals.hideAll();
    this.aimDial.hide();
    this.hud.clearPrompt();
    this.hud.clearPower();
    this.hud.clearPrecisionMeter();
    return true;
  }

  private updateMoving(dt: number) {
    if (this.checkBallDisturbedDuringStance()) return;
    this.moveElapsed += dt;
    const t = smoothstep(Math.min(this.moveElapsed / MOVE_DURATION, 1));
    this.robot.position.lerpVectors(this.moveFromPos, this.moveToPos, t);
    this.robot.quaternion.slerpQuaternions(this.moveFromQuat, this.moveToQuat, t);
    if (this.moveElapsed >= MOVE_DURATION) {
      // Sync the rate-limited aim-turn tracker to wherever the glide
      // actually landed -- without this, the next aim phase would ease
      // FROM the stale pre-swing facing instead of the glide's real
      // landing orientation, a visible pop-then-correct on the first
      // aim frame of every new stroke.
      this.facingAngle = this.moveTargetAngle;
      this.enterAim();
    }
  }

  private advanceToNextHole() {
    this.roundStrokes.push(this.strokes); // this hole's final tally, for the round-end summary
    teardownHole(this.world, this.scene, this.built);
    this.holeIndex += 1;

    if (this.holeIndex >= HOLES.length) {
      this.phase = 'complete';
      this.audio.play('roundComplete');
      this.aimVisuals.hideAll();
      this.hud.clearPrompt();
      this.hud.clearPower();
      this.hud.showRoundSummary(HOLES, this.roundStrokes);
      // A real, confirmed bug: teardownHole above just removed the
      // fairway body the ball was resting on, and unlike every OTHER exit
      // path in this file (the non-final branch below, handleOutOfBounds,
      // restartRound), this one never resets the ball -- main.ts's render
      // loop calls stepWorld/syncMeshes every frame regardless of phase,
      // with no floor left under it and gravity still integrating, so the
      // ball free-falls indefinitely for as long as the player lingers on
      // the (translucent, not opaque -- see style.css's #round-summary)
      // summary screen. setEnabled(false) stops Rapier from simulating it
      // at all until restartRound re-enables it, rather than just
      // resetting its position once and letting it immediately resume
      // falling from nowhere to land on.
      this.ball.body.setEnabled(false);
      return;
    }

    this.hole = HOLES[this.holeIndex];
    this.built = buildHole(this.world, this.scene, this.hole, STAGE_TEE_XY);
    this.ballXY = [...STAGE_TEE_XY];
    this.ball.body.setTranslation({ x: STAGE_TEE_XY[0], y: BALL_SPAWN_Y, z: STAGE_TEE_XY[1] }, true);
    this.ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.strokes = 0;
    this.wasInSand = false;
    this.onHoleReady?.(this.hole, this.built);
    // The next hole's own timer starts once its intro card closes (see
    // enterHoleIntro/updateIntro), not here -- matches the same "don't
    // start the clock until the player's actually looking at the hole"
    // rule the title screen applies to hole 1.
    this.enterHoleIntro();
  }

  /** The only "exit" a browser game really has -- there's no OS window to
   * close, so the meaningful equivalent is a real end-of-round summary
   * (not just a fleeting banner) plus a way to play again without
   * reloading the page. */
  private updateComplete() {
    if (wasTriggered('Space') || wasTriggered('Enter')) {
      this.audio.play('uiConfirm');
      this.hud.hideRoundSummary();
      this.restartRound();
    }
  }

  private restartRound() {
    this.holeIndex = 0;
    this.roundStrokes = [];
    this.hole = HOLES[0];
    this.built = buildHole(this.world, this.scene, this.hole, STAGE_TEE_XY);
    this.ballXY = [...STAGE_TEE_XY];
    this.ball.body.setEnabled(true); // undoes advanceToNextHole's round-complete freeze
    this.ball.body.setTranslation({ x: STAGE_TEE_XY[0], y: BALL_SPAWN_Y, z: STAGE_TEE_XY[1] }, true);
    this.ball.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.ball.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.strokes = 0;
    this.wasInSand = false;
    this.onHoleReady?.(this.hole, this.built);
    this.enterHoleIntro();
  }
}

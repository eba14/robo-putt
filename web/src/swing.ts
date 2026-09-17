/**
 * Swing playback -- a small phase state machine driven by real elapsed
 * time, NOT Rapier's fixed physics timestep (joint playback here is
 * purely kinematic: `robot.setJointValue` just sets a rotation directly,
 * no controller/PID/settle-steps machinery needed the way motion.py's
 * interpolate_joints+SETTLE_STEPS needed to wait out real PID lag).
 *
 * Phase durations are the real-time equivalent of motion.py/game.py's
 * step counts at dt=1/240 (SWING_APPROACH_STEPS=100 -> ~0.42s,
 * BACKSWING_PAUSE_STEPS=35 -> ~0.15s, SWING_FOLLOW_STEPS=75 -> ~0.31s).
 *
 * Ball launch is set deterministically at the exact instant the approach
 * phase finishes (the `onImpact` callback) -- same decoupled-from-contact
 * design as ball.py/game.py's run_putt_animation, not dependent on the
 * putter mesh's collision (it has none; same as attach_putter's).
 */
import * as THREE from 'three';
import type { URDFRobot } from 'urdf-loader';
import swingDataJson from './data/hole1-swing.json';

export interface SwingData {
  restPose: number[];
  stance: { position: [number, number, number]; yawRad: number };
  backswing: number[];
  impact: number[];
  followThrough: number[];
}

export const SWING_DATA = swingDataJson as SwingData;

// Order matches motion.py/PyBullet's joint index order (URDF declaration
// order) -- see bake_swing.py's output.
const JOINT_NAMES = [
  'lbr_iiwa_joint_1', 'lbr_iiwa_joint_2', 'lbr_iiwa_joint_3', 'lbr_iiwa_joint_4',
  'lbr_iiwa_joint_5', 'lbr_iiwa_joint_6', 'lbr_iiwa_joint_7',
];

function setJoints(robot: URDFRobot, pose: number[]) {
  for (let i = 0; i < JOINT_NAMES.length; i++) {
    robot.setJointValue(JOINT_NAMES[i], pose[i]);
  }
}

function lerpPose(a: number[], b: number[], t: number): number[] {
  return a.map((v, i) => v + (b[i] - v) * t);
}

// Matches motion.py's STANCE_DISTANCE/BASE_HEIGHT exactly.
export const STANCE_DISTANCE = 0.5;
export const BASE_HEIGHT = SWING_DATA.stance.position[2];

const _tiltQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

/**
 * Repositions the robot's root to STANCE_DISTANCE behind (ballX, ballY),
 * facing `direction` -- same geometry motion.py's move_base_to_stance
 * uses, recomputed for whatever direction the player just aimed rather
 * than the single fixed direction bake_swing.py baked. Because the baked
 * keyframes are joint angles (relative to wherever the base sits/faces,
 * not world-absolute), they're reused completely unchanged for any
 * direction -- only this transform needs to change per shot.
 *
 * Composes the rotation as tilt-then-yaw (tiltQuat applied first/local,
 * yawQuat second/world: `yawQuat.multiply(tiltQuat)`), NOT naive Euler
 * stacking (`rotation.x = ...; rotation.y = ...`) -- the latter is not
 * equivalent for a nonzero yaw. Same technique as the Python version's
 * hazards.py _spawn_ramp tilt+yaw composition (there via
 * p.multiplyTransforms, here via THREE.Quaternion.multiply -- same
 * "apply local rotation first, world rotation second" idea either way).
 */
/** Pure version of positionStance -- computes the transform without
 * touching the robot, for input.ts's between-strokes glide (RoundController
 * needs a *target* to tween toward before the robot is actually there). */
export function computeStanceTransform(
  ballX: number,
  ballY: number,
  direction: [number, number],
): { position: THREE.Vector3; quaternion: THREE.Quaternion } {
  const yaw = Math.atan2(direction[1], direction[0]);
  const stanceX = ballX - STANCE_DISTANCE * direction[0];
  const stanceZ = ballY - STANCE_DISTANCE * direction[1]; // Python's y -> Three's z
  const position = new THREE.Vector3(stanceX, BASE_HEIGHT, stanceZ);

  // Negated for the same reason geometry.ts's yawQuaternion negates it: a
  // "textbook" +yaw rotation around +Y does not send the robot's forward
  // axis to world (cos(yaw), sin(yaw)) -- confirmed directly (not assumed)
  // by tracing the putter's actual swing path through a real putt: without
  // this negation the arm swung toward (cos, -sin) -- the mirror image of
  // `direction`, i.e. visibly the opposite/reverse side from wherever the
  // ball was actually about to launch (set independently in input.ts, so
  // the ball itself always flew the right way -- only the arm's own
  // swing motion was backwards).
  const yawQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -yaw);
  const quaternion = yawQuat.multiply(_tiltQuat);
  return { position, quaternion };
}

export function positionStance(
  robot: URDFRobot,
  ballX: number,
  ballY: number,
  direction: [number, number],
) {
  const { position, quaternion } = computeStanceTransform(ballX, ballY, direction);
  robot.position.copy(position);
  robot.quaternion.copy(quaternion);
}

type Phase = 'idle' | 'backswing' | 'pause' | 'approach' | 'follow' | 'returning';

const BACKSWING_DURATION = 0.42;
const PAUSE_DURATION = 0.15;
const APPROACH_DURATION = 0.42;
const FOLLOW_DURATION = 0.31;
const RETURN_DURATION = 0.5;

export class SwingController {
  private robot: URDFRobot;
  private onImpact: () => void = () => {};
  private phase: Phase = 'idle';
  private elapsed = 0;

  constructor(robot: URDFRobot) {
    this.robot = robot;
    setJoints(robot, SWING_DATA.restPose);
  }

  get isIdle(): boolean {
    return this.phase === 'idle';
  }

  /** onImpact is supplied per-shot, not fixed at construction -- each
   * putt's launch direction/speed depends on THAT shot's confirmed aim/
   * power (see input.ts), not something fixed when the arm was built. */
  play(onImpact: () => void) {
    if (this.phase !== 'idle') return;
    this.onImpact = onImpact;
    this.phase = 'backswing';
    this.elapsed = 0;
  }

  update(dt: number) {
    if (this.phase === 'idle') return;
    this.elapsed += dt;

    switch (this.phase) {
      case 'backswing': {
        const t = Math.min(this.elapsed / BACKSWING_DURATION, 1);
        setJoints(this.robot, lerpPose(SWING_DATA.restPose, SWING_DATA.backswing, t));
        if (t >= 1) this.advance('pause');
        break;
      }
      case 'pause': {
        if (this.elapsed >= PAUSE_DURATION) this.advance('approach');
        break;
      }
      case 'approach': {
        const t = Math.min(this.elapsed / APPROACH_DURATION, 1);
        setJoints(this.robot, lerpPose(SWING_DATA.backswing, SWING_DATA.impact, t));
        if (t >= 1) {
          this.onImpact();
          this.advance('follow');
        }
        break;
      }
      case 'follow': {
        const t = Math.min(this.elapsed / FOLLOW_DURATION, 1);
        setJoints(this.robot, lerpPose(SWING_DATA.impact, SWING_DATA.followThrough, t));
        if (t >= 1) this.advance('returning');
        break;
      }
      case 'returning': {
        const t = Math.min(this.elapsed / RETURN_DURATION, 1);
        setJoints(this.robot, lerpPose(SWING_DATA.followThrough, SWING_DATA.restPose, t));
        if (t >= 1) this.advance('idle');
        break;
      }
    }
  }

  private advance(phase: Phase) {
    this.phase = phase;
    this.elapsed = 0;
  }
}

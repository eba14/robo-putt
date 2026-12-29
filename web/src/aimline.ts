/**
 * 3D aim indicator -- direct counterpart to game.py's addUserDebugLine
 * call for the aim line, a real Three.js object in the same scene instead
 * of a PyBullet debug line.
 *
 * A flat arrow mesh, not a THREE.Line: `LineBasicMaterial`'s `linewidth`
 * property is a no-op on essentially every real WebGL driver (a long-
 * standing, well-known Three.js/WebGL limitation, not something this
 * codebase can configure around), so the original `linewidth: 3` line
 * always rendered as a 1px hairline no matter what value was set there.
 * A real mesh has an actual, controllable width.
 *
 * The power phase deliberately has NO in-world visual any more (no power
 * line, no landing-position marker) -- direct response to user feedback
 * that a line whose literal length IS the exact predicted landing
 * distance, plus a cross drawn exactly at the predicted stop point, told
 * the player precisely where the ball would land twice over (once as a
 * 3D crosshair on the course itself, once again as the HUD's numeric
 * text) -- "too predictable." The HUD's screen-space power bar/text
 * (hud.ts) is the only power feedback now: judging exact distance from a
 * % readout is real skill, judging it from a crosshair sitting on the
 * green isn't. This file only changes how the AIM-phase indicator is
 * drawn, not what information it conveys -- still a short, fixed-length
 * direction pointer, not a distance preview.
 */
import * as THREE from 'three';
import { BALL_SPAWN_Y } from './coursePath';

// A real, confirmed source of the "the yellow arrow is sometimes a little
// off to the side" report: this used to sit noticeably ABOVE the ball's
// own resting center (0.035 vs the ball's real BALL_SPAWN_Y, ~0.023) --
// same world X/Z as the ball always, so it was never actually
// MISALIGNED, but a point sitting higher than the ball reads as
// shifted sideways from plenty of real camera angles (basic parallax:
// the higher a point sits above what it's meant to track, the more a
// non-top-down view visually separates the two, and which direction it
// drifts toward changes as the player orbits the camera -- matching
// "sometimes," not "always," off). Pinned to the ball's own real height
// instead of a separate hand-picked constant removes the gap at the
// source rather than re-tuning a magic number that would only
// coincidentally line up from one particular camera angle.
const STRIKE_HEIGHT = BALL_SPAWN_Y;

const AIM_LENGTH = 0.4; // slightly longer than the old line's 0.3 for legibility
const HEAD_LENGTH = 0.09;
const HEAD_RADIUS = 0.025;
const SHAFT_LENGTH = AIM_LENGTH - HEAD_LENGTH;
const SHAFT_WIDTH = 0.018;

function makeAimIndicator(): THREE.Group {
  const group = new THREE.Group();
  const material = new THREE.MeshBasicMaterial({ color: 0xffe135 });

  // Built along local +X, then the whole group is positioned/rotated in
  // showAim -- a flat box shaft plus a cone arrowhead so the direction is
  // unambiguous at a glance, not just a plain bar.
  const shaft = new THREE.Mesh(new THREE.BoxGeometry(SHAFT_LENGTH, 0.006, SHAFT_WIDTH), material);
  shaft.position.x = SHAFT_LENGTH / 2;
  group.add(shaft);

  const head = new THREE.Mesh(new THREE.ConeGeometry(HEAD_RADIUS, HEAD_LENGTH, 12), material);
  head.rotation.z = -Math.PI / 2; // cone's own axis is +Y by default -- lay it flat along +X
  head.position.x = SHAFT_LENGTH + HEAD_LENGTH / 2;
  group.add(head);

  group.frustumCulled = false;
  group.visible = false;
  return group;
}

export class AimVisuals {
  private aimLine = makeAimIndicator();
  private readonly localForward = new THREE.Vector3(1, 0, 0);

  constructor(scene: THREE.Scene) {
    scene.add(this.aimLine);
  }

  showAim(ballX: number, ballZ: number, angle: number) {
    this.aimLine.visible = true;
    this.aimLine.position.set(ballX, STRIKE_HEIGHT, ballZ);
    const direction = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    this.aimLine.quaternion.setFromUnitVectors(this.localForward, direction);
  }

  hideAll() {
    this.aimLine.visible = false;
  }
}

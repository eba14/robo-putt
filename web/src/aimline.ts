/**
 * 3D line visual for the aim phase -- direct counterpart to game.py's
 * addUserDebugLine call for the aim line, a real THREE.Line object in the
 * same scene instead of a PyBullet debug line.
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
 * green isn't.
 */
import * as THREE from 'three';

const STRIKE_HEIGHT = 0.035; // matches ball.py's STRIKE_HEIGHT (BALL_RADIUS + 0.015)

function makeLine(): THREE.Line {
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const material = new THREE.LineBasicMaterial({ color: 0xffff00, linewidth: 3 });
  const line = new THREE.Line(geometry, material);
  line.frustumCulled = false;
  line.visible = false;
  return line;
}

export class AimVisuals {
  private aimLine = makeLine();

  constructor(scene: THREE.Scene) {
    scene.add(this.aimLine);
  }

  showAim(ballX: number, ballZ: number, angle: number) {
    this.aimLine.visible = true;
    const end = new THREE.Vector3(ballX + 0.3 * Math.cos(angle), STRIKE_HEIGHT, ballZ + 0.3 * Math.sin(angle));
    this.aimLine.geometry.setFromPoints([new THREE.Vector3(ballX, STRIKE_HEIGHT, ballZ), end]);
  }

  hideAll() {
    this.aimLine.visible = false;
  }
}

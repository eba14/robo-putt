/**
 * 3D line visuals for the aim/power phases -- direct counterpart to
 * game.py's addUserDebugLine calls (the aim line, the power line, the
 * landing-marker cross), just real THREE.Line objects in the same scene
 * instead of PyBullet debug lines. These stay genuinely 3D/contextual
 * (tied to the ball/hole geometry), same reasoning game.py's own comments
 * give for keeping them out of the 2D HUD.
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
  private powerLine = makeLine();
  private landingMarker = makeLine();

  constructor(scene: THREE.Scene) {
    scene.add(this.aimLine, this.powerLine, this.landingMarker);
  }

  showAim(ballX: number, ballZ: number, angle: number) {
    this.powerLine.visible = false;
    this.landingMarker.visible = false;
    this.aimLine.visible = true;
    const end = new THREE.Vector3(ballX + 0.3 * Math.cos(angle), STRIKE_HEIGHT, ballZ + 0.3 * Math.sin(angle));
    this.aimLine.geometry.setFromPoints([new THREE.Vector3(ballX, STRIKE_HEIGHT, ballZ), end]);
  }

  showPower(ballX: number, ballZ: number, angle: number, distance: number, color: THREE.Color) {
    this.aimLine.visible = false;
    this.powerLine.visible = true;
    this.landingMarker.visible = true;

    const start = new THREE.Vector3(ballX, STRIKE_HEIGHT, ballZ);
    const end = new THREE.Vector3(ballX + distance * Math.cos(angle), STRIKE_HEIGHT, ballZ + distance * Math.sin(angle));
    (this.powerLine.material as THREE.LineBasicMaterial).color.copy(color);
    this.powerLine.geometry.setFromPoints([start, end]);

    // A small perpendicular cross at the predicted landing point -- a
    // plain line has no clear "end", this is what actually reads as
    // "the ball stops about here."
    const crossSize = 0.03;
    const perpX = -Math.sin(angle) * crossSize;
    const perpZ = Math.cos(angle) * crossSize;
    (this.landingMarker.material as THREE.LineBasicMaterial).color.copy(color);
    this.landingMarker.geometry.setFromPoints([
      new THREE.Vector3(end.x - perpX, STRIKE_HEIGHT, end.z - perpZ),
      new THREE.Vector3(end.x + perpX, STRIKE_HEIGHT, end.z + perpZ),
    ]);
  }

  hideAll() {
    this.aimLine.visible = false;
    this.powerLine.visible = false;
    this.landingMarker.visible = false;
  }
}

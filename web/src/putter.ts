/**
 * A cosmetic putter head fixed to the end effector -- mirrors motion.py's
 * attach_putter exactly (same geometry/offset), but far simpler here:
 * added as a plain child of the end-effector's URDFLink (itself a
 * THREE.Object3D), Three.js's scene graph propagates the parent's
 * transform automatically every frame, so there's no per-frame
 * constraint-maintenance code at all -- unlike Bullet, where a real
 * physics constraint was needed precisely because rigid bodies don't
 * nest transforms this way (and where getting that constraint wrong was
 * the single biggest source of "unnatural arm motion" earlier in this
 * project's Python history).
 *
 * Both urdf-loader and PyBullet parse the same model.urdf, so link_7's
 * local coordinate frame convention matches between the two -- the
 * offset below is reused directly from motion.py rather than re-derived.
 */
import * as THREE from 'three';
import type { URDFRobot } from 'urdf-loader';

const HALF_EXTENTS: [number, number, number] = [0.02, 0.06, 0.025]; // matches motion.py's enlarged head
const LOCAL_OFFSET: [number, number, number] = [0, 0, -0.005]; // matches motion.py's parentFramePosition

const PUTTER_MATERIAL = new THREE.MeshStandardMaterial({ color: 0xb8bcc2, roughness: 0.3, metalness: 0.6 });

export function attachPutter(robot: URDFRobot, endEffectorLinkName = 'lbr_iiwa_link_7'): THREE.Mesh {
  const link = robot.links[endEffectorLinkName];
  const geometry = new THREE.BoxGeometry(HALF_EXTENTS[0] * 2, HALF_EXTENTS[1] * 2, HALF_EXTENTS[2] * 2);
  const mesh = new THREE.Mesh(geometry, PUTTER_MATERIAL);
  mesh.position.set(...LOCAL_OFFSET);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  link.add(mesh);
  return mesh;
}

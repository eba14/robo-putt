import pybullet as p
import time
from arm.simulation import setup_simulation
from arm.controller import build_controllers, apply_control_step

def run_teleop():
    armId = setup_simulation()
    endEffectorIndex = 6
    numJoints = p.getNumJoints(armId)
    controllers = build_controllers()
    dt = 1.0 / 240.0

    target = list(p.getLinkState(armId, endEffectorIndex)[0])
    stepSize = 0.004  # meters per physics step while a key is held

    print("Keyboard teleop controls (click the PyBullet window first for focus):")
    print("  W / S : move +X / -X")
    print("  A / D : move -Y / +Y")
    print("  Q / E : move +Z / -Z")
    print("Close the window to exit.")

    try:
        while p.isConnected():
            keys = p.getKeyboardEvents()
            for k, v in keys.items():
                if v & p.KEY_IS_DOWN:
                    if k == ord('w'):
                        target[0] += stepSize
                    elif k == ord('s'):
                        target[0] -= stepSize
                    elif k == ord('a'):
                        target[1] -= stepSize
                    elif k == ord('d'):
                        target[1] += stepSize
                    elif k == ord('q'):
                        target[2] += stepSize
                    elif k == ord('e'):
                        target[2] -= stepSize

            jointAngles = p.calculateInverseKinematics(
                armId, endEffectorIndex, target,
                maxNumIterations=100, residualThreshold=1e-4,
            )
            apply_control_step(armId, numJoints, jointAngles, controllers, dt)
            p.stepSimulation()
            time.sleep(dt)
    except p.error:
        pass

if __name__ == "__main__":
    run_teleop()
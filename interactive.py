import pybullet as p
import time
from arm_setup import setup_simulation

def run_interactive():
    armId = setup_simulation()
    numJoints = p.getNumJoints(armId)

    # Joints are already left in VELOCITY_CONTROL with force=0 by
    # setup_simulation(), so the arm is limp under gravity -- no PID,
    # no gravity compensation, nothing fighting your mouse.
    # Real-time simulation mode lets PyBullet's built-in mouse picking
    # (left-click + drag on any link) apply forces interactively.
    p.setRealTimeSimulation(1)

    print("Arm is limp and draggable. Left-click and drag any link to pose it.")
    print("Left-drag on empty space rotates the camera; scroll to zoom.")
    print("Close the window when you're done.")

    while p.isConnected():
        time.sleep(1.0 / 60.0)

    p.disconnect()

if __name__ == "__main__":
    run_interactive()
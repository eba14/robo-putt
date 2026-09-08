import pybullet as p
import pybullet_data
from arm_controller import build_controllers, apply_control_step

TEST_TARGETS = [
    [0.45, 0.0, 0.45],
    [0.3, 0.3, 0.4],
    [0.4, -0.2, 0.3],
]

def setup_test_sim():
    p.connect(p.DIRECT)
    p.setAdditionalSearchPath(pybullet_data.getDataPath())
    p.setGravity(0, 0, -9.8)
    p.setTimeStep(1.0 / 240.0)
    p.loadURDF("plane.urdf")
    armId = p.loadURDF("kuka_iiwa/model.urdf", useFixedBase=True)
    numJoints = p.getNumJoints(armId)
    for i in range(numJoints):
        p.setJointMotorControl2(armId, i, p.VELOCITY_CONTROL, force=0)
    return armId

def run_target_test(targetPosition, steps=1000):
    armId = setup_test_sim()
    endEffectorIndex = 6
    numJoints = p.getNumJoints(armId)

    jointAngles = p.calculateInverseKinematics(
        armId, endEffectorIndex, targetPosition,
        maxNumIterations=200, residualThreshold=1e-5,
    )
    controllers = build_controllers()
    dt = 1.0 / 240.0

    for step in range(steps):
        apply_control_step(armId, numJoints, jointAngles, controllers, dt)
        p.stepSimulation()

    finalPos = p.getLinkState(armId, endEffectorIndex)[0]
    error = sum((finalPos[k] - targetPosition[k]) ** 2 for k in range(3)) ** 0.5
    p.disconnect()
    return finalPos, error

if __name__ == "__main__":
    print(f"{'Target':<25}{'Final Position':<40}{'Error (m)':<12}")
    for target in TEST_TARGETS:
        finalPos, error = run_target_test(target)
        finalPosStr = f"({finalPos[0]:.3f}, {finalPos[1]:.3f}, {finalPos[2]:.3f})"
        targetStr = f"({target[0]}, {target[1]}, {target[2]})"
        flag = "  <-- large error" if error > 0.03 else ""
        print(f"{targetStr:<25}{finalPosStr:<40}{error:<12.4f}{flag}")
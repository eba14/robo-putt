import pybullet as p
import pybullet_data
from pid_controller import PIDController
from joint_gains import JOINT_GAINS

def setup_test_sim():
    # Lightweight headless setup for automated testing -- no GUI, no visual
    # props, just the arm and plane. Keeps this fast and avoids opening
    # a GUI window per joint.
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

def get_torque_limits(armId, numJoints):
    limits = []
    for i in range(numJoints):
        info = p.getJointInfo(armId, i)
        maxForce = info[10]
        limits.append(maxForce if maxForce > 0 else 200.0)
    return limits

def run_isolation_test(testJoint, targetAngle, steps=1000):
    armId = setup_test_sim()
    numJoints = p.getNumJoints(armId)
    torqueLimits = get_torque_limits(armId, numJoints)
    initialPositions = [p.getJointState(armId, i)[0] for i in range(numJoints)]

    gains = JOINT_GAINS[testJoint]
    controller = PIDController(
        kp=gains["kp"], ki=gains["ki"], kd=gains["kd"],
        integral_limit=50.0,
        output_limit=torqueLimits[testJoint],
        derivative_filter_tau=gains.get("derivative_filter_tau"),
    )

    dt = 1.0 / 240.0
    zeroVec = [0.0] * numJoints
    maxOvershoot = 0.0

    for step in range(steps):
        currentPositions = [p.getJointState(armId, i)[0] for i in range(numJoints)]
        currentVelocities = [p.getJointState(armId, i)[1] for i in range(numJoints)]
        gravityComp = p.calculateInverseDynamics(armId, currentPositions, currentVelocities, zeroVec)

        for i in range(numJoints):
            if i == testJoint:
                pidCorrection = controller.compute(targetAngle, currentPositions[i], dt)
                totalForce = gravityComp[i] + pidCorrection
                totalForce = max(-torqueLimits[i], min(torqueLimits[i], totalForce))
                p.setJointMotorControl2(armId, i, p.TORQUE_CONTROL, force=totalForce)
            else:
                p.setJointMotorControl2(
                    armId, i, p.POSITION_CONTROL,
                    targetPosition=initialPositions[i],
                    force=torqueLimits[i],
                )

        p.stepSimulation()
        overshoot = abs(currentPositions[testJoint] - targetAngle) if currentPositions[testJoint] * targetAngle < 0 or abs(currentPositions[testJoint]) > abs(targetAngle) else 0.0
        maxOvershoot = max(maxOvershoot, overshoot)

    finalAngle = p.getJointState(armId, testJoint)[0]
    error = abs(finalAngle - targetAngle)
    p.disconnect()
    return finalAngle, error, maxOvershoot

if __name__ == "__main__":
    print(f"{'Joint':<6}{'Final':<10}{'Target':<10}{'Error':<12}{'Max overshoot':<14}")
    for joint in range(6):  # joints 0-5, joint 6 already re-verified separately
        finalAngle, error, overshoot = run_isolation_test(testJoint=joint, targetAngle=0.5)
        flag = "  <-- CHECK" if error > 0.01 else ""
        print(f"{joint:<6}{finalAngle:<10.4f}{0.5:<10.4f}{error:<12.4f}{overshoot:<14.4f}{flag}")
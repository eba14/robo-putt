import pybullet as p
from pid_controller import PIDController
from joint_gains import JOINT_GAINS

TORQUE_CONTROLLED_JOINTS = [0, 1, 2, 3, 4, 5]
POSITION_CONTROLLED_JOINTS = [6]  # unstable under TORQUE_CONTROL at this inertia (see project notes)

JOINT6_POSITION_KP = 0.3
JOINT6_POSITION_KD = 1.0


def build_controllers():
    """One PIDController per torque-controlled joint, gains from joint_gains.py."""
    controllers = {}
    for i in TORQUE_CONTROLLED_JOINTS:
        gains = JOINT_GAINS[i]
        controllers[i] = PIDController(
            kp=gains["kp"], ki=gains["ki"], kd=gains["kd"],
            integral_limit=50.0,
            output_limit=300.0,
            derivative_filter_tau=gains.get("derivative_filter_tau"),
        )
    return controllers


def apply_control_step(armId, numJoints, jointAngles, controllers, dt):
    """One control step: gravity comp + PID torque on joints 0-5,
    soft position control on joint 6. Call once per p.stepSimulation()."""
    currentPositions = [p.getJointState(armId, i)[0] for i in range(numJoints)]
    currentVelocities = [p.getJointState(armId, i)[1] for i in range(numJoints)]
    zeroVec = [0.0] * numJoints

    gravityComp = p.calculateInverseDynamics(armId, currentPositions, currentVelocities, zeroVec)

    for i in TORQUE_CONTROLLED_JOINTS:
        pidCorrection = controllers[i].compute(jointAngles[i], currentPositions[i], dt)
        totalForce = gravityComp[i] + pidCorrection
        totalForce = max(-300.0, min(300.0, totalForce))
        p.setJointMotorControl2(armId, i, p.TORQUE_CONTROL, force=totalForce)

    for i in POSITION_CONTROLLED_JOINTS:
        p.setJointMotorControl2(
            armId, i, p.POSITION_CONTROL,
            targetPosition=jointAngles[i],
            positionGain=JOINT6_POSITION_KP,
            velocityGain=JOINT6_POSITION_KD,
            force=300,
        )
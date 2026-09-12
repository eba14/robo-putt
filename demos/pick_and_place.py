import pybullet as p
import time
from arm.simulation import setup_simulation
from arm.controller import build_controllers, apply_control_step

def move_to(armId, numJoints, endEffectorIndex, targetPos, controllers, dt, steps=600, label=""):
    jointAngles = p.calculateInverseKinematics(
        armId, endEffectorIndex, targetPos,
        maxNumIterations=200, residualThreshold=1e-5,
    )
    for step in range(steps):
        apply_control_step(armId, numJoints, jointAngles, controllers, dt)
        p.stepSimulation()
        time.sleep(dt)
    finalPos = p.getLinkState(armId, endEffectorIndex)[0]
    print(f"{label}: end effector at ({finalPos[0]:.3f}, {finalPos[1]:.3f}, {finalPos[2]:.3f}), "
          f"target was ({targetPos[0]:.3f}, {targetPos[1]:.3f}, {targetPos[2]:.3f})")

def run_pick_and_place():
    armId = setup_simulation()
    endEffectorIndex = 6
    numJoints = p.getNumJoints(armId)
    controllers = build_controllers()
    dt = 1.0 / 240.0

    pickPos = [0.4, 0.2, 0.02]
    dropPos = [0.4, -0.2, 0.02]

    cubeHalfExtent = 0.02
    cubeCollision = p.createCollisionShape(p.GEOM_BOX, halfExtents=[cubeHalfExtent] * 3)
    cubeVisual = p.createVisualShape(p.GEOM_BOX, halfExtents=[cubeHalfExtent] * 3,
                                      rgbaColor=[0.9, 0.5, 0.1, 1])
    cubeId = p.createMultiBody(
        baseMass=0.05,
        baseCollisionShapeIndex=cubeCollision,
        baseVisualShapeIndex=cubeVisual,
        basePosition=pickPos,
    )

    # Disable collision between every arm link and the cube until it's
    # gripped -- without this, the end effector physically collides with
    # the cube on approach and gets blocked before reaching grasp depth,
    # which is what caused the large miss and the wild jump on the
    # previous run.
    for linkIndex in range(-1, numJoints):
        p.setCollisionFilterPair(armId, cubeId, linkIndex, -1, enableCollision=0)

    for pos, color in [(pickPos, [0, 1, 0]), (dropPos, [1, 0, 1])]:
        p.addUserDebugLine([pos[0] - 0.03, pos[1], 0.001], [pos[0] + 0.03, pos[1], 0.001],
                            lineColorRGB=color, lineWidth=3, lifeTime=0)
        p.addUserDebugLine([pos[0], pos[1] - 0.03, 0.001], [pos[0], pos[1] + 0.03, 0.001],
                            lineColorRGB=color, lineWidth=3, lifeTime=0)

    approachHeight = 0.25
    grasp = [pickPos[0], pickPos[1], pickPos[2] + cubeHalfExtent + 0.01]
    place = [dropPos[0], dropPos[1], dropPos[2] + cubeHalfExtent + 0.01]

    print("Starting pick-and-place sequence...")
    move_to(armId, numJoints, endEffectorIndex, [pickPos[0], pickPos[1], approachHeight],
            controllers, dt, label="1. Approach above pick location")
    move_to(armId, numJoints, endEffectorIndex, grasp,
            controllers, dt, label="2. Descend to grasp")

    eePos = p.getLinkState(armId, endEffectorIndex)[0]
    cubePos = p.getBasePositionAndOrientation(cubeId)[0]
    relOffset = [cubePos[i] - eePos[i] for i in range(3)]
    gripConstraint = p.createConstraint(
        parentBodyUniqueId=armId, parentLinkIndex=endEffectorIndex,
        childBodyUniqueId=cubeId, childLinkIndex=-1,
        jointType=p.JOINT_FIXED, jointAxis=[0, 0, 0],
        parentFramePosition=[0, 0, 0], childFramePosition=[-relOffset[0], -relOffset[1], -relOffset[2]],
    )
    print("   Gripped cube (fixed constraint attached).")

    move_to(armId, numJoints, endEffectorIndex, [pickPos[0], pickPos[1], approachHeight],
            controllers, dt, label="3. Lift")
    move_to(armId, numJoints, endEffectorIndex, [dropPos[0], dropPos[1], approachHeight],
            controllers, dt, label="4. Move to drop location")
    move_to(armId, numJoints, endEffectorIndex, place,
            controllers, dt, label="5. Descend to place")

    p.removeConstraint(gripConstraint)
    print("   Released cube (constraint removed).")
    # Re-enable collision now that it's been placed down, so it behaves
    # like a normal object again (e.g. arm won't pass through it later).
    for linkIndex in range(-1, numJoints):
        p.setCollisionFilterPair(armId, cubeId, linkIndex, -1, enableCollision=1)

    retractAngles = p.calculateInverseKinematics(
        armId, endEffectorIndex, [dropPos[0], dropPos[1], approachHeight],
        maxNumIterations=200, residualThreshold=1e-5,
    )
    for step in range(600):
        apply_control_step(armId, numJoints, retractAngles, controllers, dt)
        p.stepSimulation()
        time.sleep(dt)
    finalPos = p.getLinkState(armId, endEffectorIndex)[0]
    print(f"6. Retract: end effector at ({finalPos[0]:.3f}, {finalPos[1]:.3f}, {finalPos[2]:.3f})")

    print("Pick-and-place complete. Close the window when you're done looking.")
    # Wrapped in try/except: if the GUI window is closed mid-iteration, the
    # p.isConnected() check can pass one frame before a call inside the loop
    # fails -- catch that instead of letting it crash with a traceback.
    try:
        while p.isConnected():
            apply_control_step(armId, numJoints, retractAngles, controllers, dt)
            p.stepSimulation()
            time.sleep(dt)
    except p.error:
        pass

if __name__ == "__main__":
    run_pick_and_place()
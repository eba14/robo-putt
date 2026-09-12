import pybullet as p
import time
import matplotlib.pyplot as plt
from mpl_toolkits.mplot3d import Axes3D  # noqa: F401 (registers 3D projection)
from arm.simulation import setup_simulation
from arm.controller import build_controllers, apply_control_step

armId = setup_simulation()
endEffectorIndex = 6
targetPosition = [0.5, 0.0, 0.5]

# Mark the target visually in the GUI as a small crosshair
p.addUserDebugLine(
    [targetPosition[0] - 0.02, targetPosition[1], targetPosition[2]],
    [targetPosition[0] + 0.02, targetPosition[1], targetPosition[2]],
    lineColorRGB=[1, 0, 0], lineWidth=4, lifeTime=0,
)
p.addUserDebugLine(
    [targetPosition[0], targetPosition[1], targetPosition[2] - 0.02],
    [targetPosition[0], targetPosition[1], targetPosition[2] + 0.02],
    lineColorRGB=[1, 0, 0], lineWidth=4, lifeTime=0,
)

jointAngles = p.calculateInverseKinematics(
    armId, endEffectorIndex, targetPosition,
    maxNumIterations=200,
    residualThreshold=1e-5,
)
print("Target joint angles:", jointAngles)

numJoints = len(jointAngles)
controllers = build_controllers()
dt = 1.0 / 240.0

trajectory = []  # end-effector positions over time, for the post-run plot
prevEEPos = None

for step in range(1000):
    apply_control_step(armId, numJoints, jointAngles, controllers, dt)
    p.stepSimulation()

    eePos = p.getLinkState(armId, endEffectorIndex)[0]
    trajectory.append(eePos)

    if prevEEPos is not None:
        p.addUserDebugLine(prevEEPos, eePos, lineColorRGB=[0, 0.6, 1], lineWidth=2, lifeTime=0)
    prevEEPos = eePos

    if step % 100 == 0:
        print(f"Step {step}: end effector at {eePos}")

    time.sleep(dt)  # roughly real-time playback in the GUI window

actualPosition = p.getLinkState(armId, endEffectorIndex)[0]
print("Target position:", targetPosition)
print("Final end effector position after PID control:", actualPosition)

# Hold the window open after the run finishes -- keeps physics idling
# (arm stays gravity-compensated in place) until you close the GUI
# window yourself, instead of disconnecting immediately.
print("Run finished. Close the PyBullet window when you're done looking.")
while p.isConnected():
    apply_control_step(armId, numJoints, jointAngles, controllers, dt)
    p.stepSimulation()
    time.sleep(dt)

# --- Post-run 3D trajectory plot (shown after you close the PyBullet window) ---
xs = [pt[0] for pt in trajectory]
ys = [pt[1] for pt in trajectory]
zs = [pt[2] for pt in trajectory]

fig = plt.figure(figsize=(8, 6))
ax = fig.add_subplot(111, projection="3d")
ax.plot(xs, ys, zs, color="tab:blue", linewidth=1.5, label="End-effector path")
ax.scatter(*trajectory[0], color="green", s=60, label="Start")
ax.scatter(*targetPosition, color="red", s=60, marker="x", label="Target")
ax.scatter(*trajectory[-1], color="black", s=40, label="Final")
ax.set_xlabel("X (m)")
ax.set_ylabel("Y (m)")
ax.set_zlabel("Z (m)")
ax.set_title("End-Effector Trajectory: PID + Gravity Compensation Convergence")
ax.legend()
plt.tight_layout()
plt.savefig("trajectory_plot.png", dpi=150)
print("Saved trajectory plot to trajectory_plot.png")
plt.show()
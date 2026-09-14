import pybullet as p
import pybullet_data

def setup_simulation(includeTable=True, backgroundColor=(0.85, 0.88, 0.92), groundColor=None,
                      extraConnectOptions="", spawnPedestal=True, showGrid=True):
    br, bg, bb = backgroundColor
    p.connect(
        p.GUI,
        options=(f"--background_color_red={br} --background_color_green={bg} "
                 f"--background_color_blue={bb}{extraConnectOptions}"),
    )
    p.setAdditionalSearchPath(pybullet_data.getDataPath())
    p.setGravity(0, 0, -9.8)
    p.setTimeStep(1.0 / 240.0)

    p.configureDebugVisualizer(p.COV_ENABLE_GUI, 0)
    p.configureDebugVisualizer(p.COV_ENABLE_RGB_BUFFER_PREVIEW, 0)
    p.configureDebugVisualizer(p.COV_ENABLE_DEPTH_BUFFER_PREVIEW, 0)
    p.configureDebugVisualizer(p.COV_ENABLE_SEGMENTATION_MARK_PREVIEW, 0)

    p.resetDebugVisualizerCamera(
        cameraDistance=1.6,
        cameraYaw=50,
        cameraPitch=-30,
        cameraTargetPosition=[0.3, 0.0, 0.4],
    )

    planeId = p.loadURDF("plane.urdf")
    if groundColor is not None:
        gr, gg, gbCol = groundColor
        p.changeVisualShape(planeId, -1, rgbaColor=[gr, gg, gbCol, 1])

    # Floor grid markers -- a simple 1m x 1m reference grid drawn on the
    # ground plane, purely visual, helps gauge scale/distance in
    # screenshots for the raw arm demos. showGrid=False (Robo-Putt's own
    # setup_simulation call) skips this -- it has its own real ground/lane
    # geometry to judge scale against, and this debug grid sitting right at
    # the world origin (near the shared tee spot) just showed through as an
    # unexplained white grid at the start of every hole.
    if showGrid:
        gridExtent = 1.0
        gridStep = 0.25
        steps = int(gridExtent / gridStep)
        for i in range(-steps, steps + 1):
            coord = i * gridStep
            p.addUserDebugLine([coord, -gridExtent, 0.001], [coord, gridExtent, 0.001],
                                lineColorRGB=[0.6, 0.6, 0.6], lineWidth=1, lifeTime=0)
            p.addUserDebugLine([-gridExtent, coord, 0.001], [gridExtent, coord, 0.001],
                                lineColorRGB=[0.6, 0.6, 0.6], lineWidth=1, lifeTime=0)

    # Small static pedestal under the arm's base, purely visual -- a short
    # dark cylinder the arm appears to be "mounted" on, mass=0 so it's fixed
    # in the world. Skippable: Robo-Putt relocates the arm's own base
    # around the course every shot (see robot_motion.move_base_to_stance),
    # so a pedestal fixed at the world origin would get visually stranded
    # the moment the arm walks away from it -- the arm's own base link
    # already reads fine as its "foot" without a separate fixed prop.
    pedestalHeight = 0.05
    if spawnPedestal:
        pedestalCollision = p.createCollisionShape(p.GEOM_CYLINDER, radius=0.12, height=pedestalHeight)
        pedestalVisual = p.createVisualShape(p.GEOM_CYLINDER, radius=0.12, length=pedestalHeight,
                                              rgbaColor=[0.25, 0.25, 0.28, 1])
        p.createMultiBody(
            baseMass=0,
            baseCollisionShapeIndex=pedestalCollision,
            baseVisualShapeIndex=pedestalVisual,
            basePosition=[0, 0, pedestalHeight / 2],
        )

    # A small table off to the side, within view, as a scene prop the arm
    # isn't interacting with yet but reads as "a workspace" rather than an
    # empty plane. Bundled sample asset from pybullet_data.
    if includeTable:
        try:
            p.loadURDF("table/table.urdf", basePosition=[0.6, 0.5, 0.0],
                       baseOrientation=p.getQuaternionFromEuler([0, 0, 1.5708]),
                       globalScaling=0.5)
        except p.error:
            # Some pybullet_data versions don't ship table.urdf under this exact
            # path -- scene still works fine without it, this prop is optional.
            pass

    # Raise the arm's own base onto the pedestal so it visually sits on it.
    armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, pedestalHeight],
                        useFixedBase=True)

    numJoints = p.getNumJoints(armId)
    for i in range(numJoints):
        p.setJointMotorControl2(armId, i, p.VELOCITY_CONTROL, force=0)

    return armId
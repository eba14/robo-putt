"""Free-look camera for Robo-Putt.

Zoom (Page Up/Down), orbit (Home/End), tilt (Insert/Delete), reset
(Backspace) -- this replaces PyBullet's native mouse camera control rather
than augmenting it: apply() resets the camera every simulation step once
wired in, which stomps any mouse drag on the very next step. That trade is
deliberate (reliable keyboard control beats an unreliable mouse
experience), so it's called out here plainly rather than left as a
surprise.

These bindings deliberately avoid every plain letter key: PyBullet's GUI
has its own hardcoded, undocumented single-letter debug shortcuts at the
renderer level that fire independently of this module's key handling and
can't be intercepted or disabled from Python -- confirmed empirically
('w' toggles a wireframe overlay, 'a' toggles collision-box display, 'j'/
'k'/'l' toggle joint/link frame overlays, 'g' toggles GUI panels). An
earlier version of this file used A/D/W/S for orbit/tilt, which is exactly
why pressing "W" was flashing a wireframe overlay instead of tilting the
camera. Special/navigation keys (Page Up, Home, Insert, ...) don't have
any such reserved meaning, so they're the only camera keys that are safe
against colliding with a shortcut this module doesn't control and can't
see.

CameraController is threaded explicitly through every per-step loop as a
parameter (consistent with how numJoints/controllers/dt/ikBias already
work in this codebase) rather than a module-level global -- poll_and_apply
is the single, mandatory way any loop advances the simulation while this
is wired in: it calls p.getKeyboardEvents() exactly once. PyBullet's
KEY_WAS_TRIGGERED/KEY_WAS_RELEASED flags are edge-triggered and only
surface on the call where the edge occurred, so a second
p.getKeyboardEvents() call within the same step can silently miss a
keypress that already fired -- don't add one.
"""
import time

import pybullet as p

DEFAULT_YAW = 50.0
DEFAULT_PITCH = -48.0

YAW_SPEED = 70.0       # degrees/second while Home/End held
PITCH_SPEED = 55.0     # degrees/second while Insert/Delete held
ZOOM_SPEED = 1.4        # meters/second while Page Up/Down held
PITCH_MIN = -85.0       # clamped so it can never flip past looking straight down
PITCH_MAX = -5.0        # or past looking near-level
DISTANCE_MIN = 0.35
DISTANCE_MAX = 9.0   # needs to comfortably fit the longest hole (~5.2m -> ~6.8m auto-fit distance)


class CameraController:
    def __init__(self, yaw=DEFAULT_YAW, pitch=DEFAULT_PITCH, distance=1.0, target=(0.0, 0.0, 0.02)):
        self.yaw = yaw
        self.pitch = pitch
        self.distance = distance
        self.target = list(target)
        self._holeDistance = distance    # what reset restores distance/target to --
        self._holeTarget = list(target)  # "this hole's" default framing, not a global constant

    def handle_keys(self, keys, dt):
        if keys.get(p.B3G_HOME, 0) & p.KEY_IS_DOWN:
            self.yaw -= YAW_SPEED * dt
        if keys.get(p.B3G_END, 0) & p.KEY_IS_DOWN:
            self.yaw += YAW_SPEED * dt
        if keys.get(p.B3G_INSERT, 0) & p.KEY_IS_DOWN:
            self.pitch -= PITCH_SPEED * dt
        if keys.get(p.B3G_DELETE, 0) & p.KEY_IS_DOWN:
            self.pitch += PITCH_SPEED * dt
        self.pitch = max(PITCH_MIN, min(PITCH_MAX, self.pitch))

        if keys.get(p.B3G_PAGE_UP, 0) & p.KEY_IS_DOWN:
            self.distance = max(DISTANCE_MIN, self.distance - ZOOM_SPEED * dt)
        if keys.get(p.B3G_PAGE_DOWN, 0) & p.KEY_IS_DOWN:
            self.distance = min(DISTANCE_MAX, self.distance + ZOOM_SPEED * dt)

        if keys.get(p.B3G_BACKSPACE, 0) & p.KEY_WAS_TRIGGERED:
            self.yaw, self.pitch = DEFAULT_YAW, DEFAULT_PITCH
            self.distance = self._holeDistance
            self.target = list(self._holeTarget)

    def follow(self, position):
        """Track a moving position (the ball) without touching yaw/pitch/
        distance -- doesn't fight whatever orbit/zoom the player has set."""
        self.target[0], self.target[1] = position[0], position[1]

    def recenter(self, target, laneLength):
        """Called once per new hole: re-centers on the new hole and
        auto-fits distance to its length, but deliberately leaves yaw/
        pitch alone -- preserves the player's orbit across holes instead
        of hard-resetting it like this replaced."""
        self.target = [target[0], target[1], 0.02]
        # 1.6x rather than a tighter multiplier -- the robot arm itself is a
        # large object sitting right at the tee end of the frame, and a
        # tight default distance let it dominate/loom over the shot instead
        # of reading as "a robot playing a course" at a comfortable scale.
        self.distance = max(1.4, laneLength * 1.6)
        self._holeDistance = self.distance
        self._holeTarget = list(self.target)

    def apply(self):
        p.resetDebugVisualizerCamera(self.distance, self.yaw, self.pitch, self.target)

    def poll_and_apply(self, dt):
        keys = p.getKeyboardEvents()
        self.handle_keys(keys, dt)
        self.apply()
        p.stepSimulation()
        time.sleep(dt)
        return keys

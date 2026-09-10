"""Free-look camera for Robo-Putt.

Trackpad/mouse drag-to-orbit and scroll-to-zoom work normally (PyBullet's
own built-in camera controls) -- this module layers keyboard shortcuts
(,/. orbit, ;/' tilt, -/= zoom, / reset) on TOP of that instead of
replacing it. An earlier version called resetDebugVisualizerCamera every
single step with only this module's own stored yaw/pitch/distance, which
silently undid any mouse/trackpad drag within a few milliseconds -- it
looked like mouse control was simply broken. The fix is poll_and_apply's
_sync_from_mouse() call: every step, before applying keyboard deltas, it
reads PyBullet's actual current camera state back out (which already
reflects whatever the mouse/trackpad just did) and adopts it as this
object's own state, so the keyboard only ever nudges *from* wherever the
mouse left it, never stomps over it.

These bindings avoid two separate failure modes found the hard way:
1. Plain letter keys -- PyBullet's GUI has its own hardcoded, undocumented
   single-letter debug shortcuts at the renderer level that fire
   independently of this module's key handling and can't be intercepted
   or disabled from Python (confirmed empirically: 'w' toggles a
   wireframe overlay, 'a' toggles collision-box display, 'j'/'k'/'l'
   toggle joint/link frame overlays, 'g' toggles GUI panels).
2. The Home/End/Insert/Delete/Page-Up/Page-Down navigation cluster -- an
   earlier version used these instead, on the reasoning that they're
   special B3G_* keys pybullet has no reserved meaning for. True, but many
   laptop keyboards only expose that whole cluster via an Fn combo, which
   made zoom (and likely orbit/tilt too) simply not register on such a
   keyboard -- not a code bug, but unusable all the same.
Plain ASCII punctuation on the main row sidesteps both: it's guaranteed
present without a modifier on virtually any keyboard, and PyBullet's
reserved shortcuts are documented/observed only on mnemonic letters, never
on punctuation.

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

YAW_SPEED = 70.0       # degrees/second while ,/. held
PITCH_SPEED = 55.0     # degrees/second while ;/' held
ZOOM_SPEED = 1.4        # meters/second while -/= held
PITCH_MIN = -85.0       # clamped so it can never flip past looking straight down
PITCH_MAX = -5.0        # or past looking near-level
DISTANCE_MIN = 0.35
DISTANCE_MAX = 9.0   # needs to comfortably fit the longest hole (~5.2m -> ~6.8m auto-fit distance)

_KEY_ORBIT_LEFT = ord(',')
_KEY_ORBIT_RIGHT = ord('.')
_KEY_TILT_UP = ord(';')
_KEY_TILT_DOWN = ord("'")
_KEY_ZOOM_IN = ord('-')
_KEY_ZOOM_OUT = ord('=')
_KEY_RESET = ord('/')


class CameraController:
    def __init__(self, yaw=DEFAULT_YAW, pitch=DEFAULT_PITCH, distance=1.0, target=(0.0, 0.0, 0.02)):
        self.yaw = yaw
        self.pitch = pitch
        self.distance = distance
        self.target = list(target)
        self._holeDistance = distance    # what reset restores distance/target to --
        self._holeTarget = list(target)  # "this hole's" default framing, not a global constant

    def handle_keys(self, keys, dt):
        if keys.get(_KEY_ORBIT_LEFT, 0) & p.KEY_IS_DOWN:
            self.yaw -= YAW_SPEED * dt
        if keys.get(_KEY_ORBIT_RIGHT, 0) & p.KEY_IS_DOWN:
            self.yaw += YAW_SPEED * dt
        if keys.get(_KEY_TILT_UP, 0) & p.KEY_IS_DOWN:
            self.pitch -= PITCH_SPEED * dt
        if keys.get(_KEY_TILT_DOWN, 0) & p.KEY_IS_DOWN:
            self.pitch += PITCH_SPEED * dt
        self.pitch = max(PITCH_MIN, min(PITCH_MAX, self.pitch))

        if keys.get(_KEY_ZOOM_IN, 0) & p.KEY_IS_DOWN:
            self.distance = self.distance - ZOOM_SPEED * dt
        if keys.get(_KEY_ZOOM_OUT, 0) & p.KEY_IS_DOWN:
            self.distance = self.distance + ZOOM_SPEED * dt
        # Unconditional, not just inside the two branches above -- distance
        # can also arrive here from a mouse/trackpad scroll (see
        # _sync_from_mouse), which needs the same clamp the keyboard gets.
        self.distance = max(DISTANCE_MIN, min(DISTANCE_MAX, self.distance))

        if keys.get(_KEY_RESET, 0) & p.KEY_WAS_TRIGGERED:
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

    def _sync_from_mouse(self):
        """Adopt whatever yaw/pitch/distance PyBullet's own mouse/trackpad
        camera handling last produced, so this step's apply() re-commits
        that instead of clobbering it. See the module docstring -- this is
        what makes mouse/trackpad orbiting and scroll-to-zoom actually work
        alongside the keyboard scheme instead of being fought every frame.

        Only meaningful in GUI mode: getDebugVisualizerCamera() has no real
        viewer to read in DIRECT mode (headless, used by the test suite)
        and measurably returns yaw=pitch=distance=0 there always -- syncing
        from that would zero out the camera every single step regardless
        of keys pressed, silently breaking every headless camera test.
        Confirmed directly (not assumed) via a throwaway DIRECT-mode
        script before relying on this guard."""
        try:
            if p.getConnectionInfo().get("connectionMethod") != p.GUI:
                return
            camInfo = p.getDebugVisualizerCamera()
        except p.error:
            return
        self.yaw, self.pitch, self.distance = camInfo[8], camInfo[9], camInfo[10]

    def poll_and_apply(self, dt, followPosition=None):
        keys = p.getKeyboardEvents()
        self._sync_from_mouse()
        self.handle_keys(keys, dt)
        if followPosition is not None:
            self.follow(followPosition)
        self.apply()
        p.stepSimulation()
        time.sleep(dt)
        return keys

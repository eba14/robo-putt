"""Camera framing for Robo-Putt.

Orbit and zoom are PyBullet's own native mouse/trackpad camera control --
Alt+drag (or Ctrl+drag) to orbit, scroll/pinch to zoom -- completely
untouched. Two earlier versions of this module tried to *layer* a custom
keyboard scheme on top by calling resetDebugVisualizerCamera every single
simulation step (first unconditionally, then "synced" by reading the
camera back out first), and in both cases the player reported the mouse
still didn't work; a third round of testing after removing that per-frame
interference *still* found no response to a plain drag. Confirmed directly
against PyBullet's own documented default (not assumed, after being wrong
about the cause twice already): plain left-drag does nothing in its GUI at
all -- orbit/pan/zoom all require holding Alt or Ctrl while dragging. That
was the actual, whole explanation the entire time; the per-frame-stomping
fix below was a real bug too, just not this one. This module still just
stops touching the camera at all except at the few explicit moments that
need a specific framing (round start, each new hole) -- there is then
nothing left to conflict with the mouse, by construction, not by careful
synchronization -- but the Alt/Ctrl requirement itself is PyBullet's, not
something any amount of Python-side changes here could ever alter.

The only keyboard control left is zoom, on '-' and '=' -- a low-risk
backup for a trackpad/mouse that isn't captured by the game window, kept
deliberately minimal (one dedicated key per action, no modifiers, no
combos) rather than the seven-key orbit/tilt/zoom/reset scheme this
replaced. Plain ASCII punctuation, not letters: PyBullet's GUI has its own
hardcoded, undocumented single-letter debug shortcuts (confirmed
empirically -- 'w' toggles a wireframe overlay, 'a' collision boxes,
'j'/'k'/'l' joint/link frames, 'g' GUI panels) that fire at the renderer
level no matter what this module does with getKeyboardEvents(), so any
letter risks silently colliding with one.

All HUD/status text has moved out of this 3D view entirely, into a
separate real 2D window (see hud_window.py) -- PyBullet's debug text has
no font choice and, being placed at a 3D world position rather than a
fixed screen position, can never actually stay pinned near the top of the
screen the way a real HUD does. poll_and_apply pumps that window's event
queue every step via self.hud (see hud_window.HudWindow.pump) so it stays
responsive through long swing/walk animations between actual content
updates.
"""
import time

import pybullet as p

DEFAULT_YAW = 50.0
DEFAULT_PITCH = -48.0

ZOOM_SPEED = 1.4      # meters/second while -/= held
DISTANCE_MIN = 0.35
DISTANCE_MAX = 9.0    # comfortably fits the longest hole (~5.2m -> ~6.8m auto-fit distance)

_KEY_ZOOM_IN = ord('-')
_KEY_ZOOM_OUT = ord('=')


class CameraController:
    def __init__(self, distance=1.0, target=(0.0, 0.0, 0.02)):
        self.distance = distance
        self.target = list(target)
        # Set by golf_game.py to a hud_window.HudWindow instance, if any --
        # poll_and_apply pumps its event queue every step (see hud below)
        # so that separate window never sits long enough between explicit
        # content updates to get flagged "Not Responding" by Windows. Kept
        # as an attach-after-construction attribute (not a constructor
        # param) so every existing call site building a bare
        # CameraController() -- including the whole test suite -- doesn't
        # need to know this exists.
        self.hud = None

    def frame(self, target, distance, yaw=DEFAULT_YAW, pitch=DEFAULT_PITCH):
        """Point the camera at an explicit target/distance right now -- the
        only thing in this module that actually calls
        resetDebugVisualizerCamera. Used once at round start and once per
        new hole; never on a per-simulation-step basis (see module
        docstring for why)."""
        self.target = list(target)
        self.distance = distance
        p.resetDebugVisualizerCamera(distance, yaw, pitch, self.target)

    def recenter(self, target, laneLength):
        """Called once per new hole: frames the new hole, auto-fitting
        distance to its length. 1.6x rather than a tighter multiplier --
        the robot arm itself is a large object right at the tee end of the
        frame, and a tight default distance let it loom over the shot
        instead of reading as "a robot playing a course" at a comfortable
        scale."""
        self.frame([target[0], target[1], 0.02], max(1.4, laneLength * 1.6))

    def handle_zoom_keys(self, keys, dt):
        """The one remaining keyboard control. Reads PyBullet's own current
        distance first (so it starts from wherever the player's mouse
        scroll left it, not from a stale stored value) and only writes
        back if a zoom key is actually held -- otherwise this never calls
        resetDebugVisualizerCamera at all, leaving the mouse fully alone."""
        zoomIn = keys.get(_KEY_ZOOM_IN, 0) & p.KEY_IS_DOWN
        zoomOut = keys.get(_KEY_ZOOM_OUT, 0) & p.KEY_IS_DOWN
        if not (zoomIn or zoomOut):
            return
        try:
            camInfo = p.getDebugVisualizerCamera()
        except p.error:
            return
        distance, yaw, pitch, target = camInfo[10], camInfo[8], camInfo[9], camInfo[11]
        if zoomIn:
            distance -= ZOOM_SPEED * dt
        if zoomOut:
            distance += ZOOM_SPEED * dt
        distance = max(DISTANCE_MIN, min(DISTANCE_MAX, distance))
        p.resetDebugVisualizerCamera(distance, yaw, pitch, target)

    def poll_and_apply(self, dt):
        """Advance the simulation by one step and return this step's key
        events, for the aim/power input loops to read their own controls
        (Left/Right/Up/Down/Enter) from. Applies zoom-key input if any is
        held; otherwise touches nothing about the camera."""
        keys = p.getKeyboardEvents()
        self.handle_zoom_keys(keys, dt)
        if self.hud is not None:
            self.hud.pump()
        p.stepSimulation()
        time.sleep(dt)
        return keys

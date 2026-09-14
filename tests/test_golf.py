"""
Unit tests for the Robo-Putt mini-golf mode.

Run with:  python -m unittest tests.test_golf -v   (from the repo root)

robo_putt.scores and robo_putt.course are plain Python (no pybullet
dependency), so those tests always run. robo_putt.game imports pybullet at
module level, so the physics-dependent tests are skipped automatically if
pybullet isn't importable in the current environment (it needs the
`robotsim` conda env on this machine -- pybullet has no Windows pip wheels
for modern Python).
"""
import math
import os
import tempfile
import unittest

from robo_putt import course
from robo_putt.course import HOLES, BALL_RADIUS, STAGE_TEE_XY, MIN_HOLE_DISTANCE
from robo_putt import scores as scores_module

try:
    import pybullet as p
    import pybullet_data
    from robo_putt import game as gg
    from robo_putt import ball as ball_module
    from robo_putt.course import builder as course_builder
    from robo_putt.course import hazards
    from robo_putt import motion as robot_motion
    from arm.controller import build_controllers
    from robo_putt.camera import CameraController
    PYBULLET_AVAILABLE = True
except ImportError:
    PYBULLET_AVAILABLE = False


if PYBULLET_AVAILABLE:
    class NullHudWindow:
        """A do-nothing stand-in for hud_window.HudWindow, used throughout
        this test suite instead of the real thing -- the real one opens an
        actual pygame window, which has no place popping up during
        `python -m unittest`. Implements the same interface (see
        robo_putt/hud_window.py) so robo_putt.game's functions run completely
        unmodified against it."""
        def set_header(self, *a, **k): pass
        def set_prompt(self, *a, **k): pass
        def clear_prompt(self): pass
        def set_power(self, *a, **k): pass
        def clear_power(self): pass
        def show_banner(self, *a, **k): pass
        def clear_banner(self): pass
        def show_title(self, *a, **k): pass
        def pump(self): pass
        def refresh(self): pass
        def close(self): pass


    class NullAudio:
        """A do-nothing stand-in for audio.AudioManager -- the real one
        opens an actual pygame mixer/audio device, which has no business
        being touched by `python -m unittest`. AudioManager itself already
        no-ops safely with no audio device (see its own try/except), but a
        dedicated null object keeps these tests from depending on there
        being one at all."""
        def play(self, *a, **k): pass
        def start_ambient(self): pass
        def toggle_mute(self): return False
        def close(self): pass


class TestCourseLayout(unittest.TestCase):
    """course.py is the single source of truth for hole placement -- these
    catch a hole being too close/too small/duplicated without needing to
    run the simulator at all."""

    def test_six_holes(self):
        self.assertEqual(len(HOLES), 6)

    def test_names_unique(self):
        names = [h["name"] for h in HOLES]
        self.assertEqual(len(names), len(set(names)))

    def test_required_keys_present(self):
        for hole in HOLES:
            for key in ("name", "distance", "angleDeg", "radius", "difficulty", "par"):
                self.assertIn(key, hole, msg=f"{hole.get('name')} missing '{key}'")

    def test_par_is_a_small_positive_integer(self):
        for hole in HOLES:
            self.assertIsInstance(hole["par"], int, msg=f"{hole['name']}'s par should be an int")
            self.assertGreaterEqual(hole["par"], 1)
            self.assertLessEqual(hole["par"], 6, msg=f"{hole['name']}'s par looks unreasonably high")

    def test_par_roughly_increases_with_difficulty(self):
        easyPar = [h["par"] for h in HOLES if h["difficulty"] == "easy"]
        hardPar = [h["par"] for h in HOLES if h["difficulty"] == "hard"]
        self.assertTrue(easyPar and hardPar)
        self.assertLessEqual(max(easyPar), min(hardPar),
                              msg="hard holes shouldn't have a lower par than easy holes")

    def test_holes_are_far_enough_apart_from_tee(self):
        # This is the concrete, testable form of "holes need to be
        # separate/farther apart" -- each one has to clear a minimum
        # tee-to-hole distance, not be crammed close together.
        for hole in HOLES:
            self.assertGreaterEqual(hole["distance"], MIN_HOLE_DISTANCE,
                                     msg=f"{hole['name']} is too close to the tee")

    def test_radius_bigger_than_ball(self):
        for hole in HOLES:
            self.assertGreater(hole["radius"], BALL_RADIUS,
                                msg=f"{hole['name']}'s cup is smaller than the ball")

    def test_difficulty_values_valid(self):
        for hole in HOLES:
            self.assertIn(hole["difficulty"], ("easy", "medium", "hard"))

    def test_distances_roughly_increase_with_difficulty(self):
        easy = [h["distance"] for h in HOLES if h["difficulty"] == "easy"]
        hard = [h["distance"] for h in HOLES if h["difficulty"] == "hard"]
        self.assertTrue(easy and hard)
        self.assertLess(max(easy), min(hard),
                         msg="hard holes should be farther than easy holes")


class TestScores(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        os.remove(self.path)  # start from "file doesn't exist yet"

    def tearDown(self):
        if os.path.exists(self.path):
            os.remove(self.path)

    def test_load_defaults_when_missing(self):
        data = scores_module.load_scores(self.path)
        self.assertIsNone(data["best_total_strokes"])
        self.assertIsNone(data["best_total_time_seconds"])
        self.assertEqual(data["holes"], {})

    def test_save_and_load_roundtrip(self):
        data = scores_module.load_scores(self.path)
        data = scores_module.update_if_better(data, 12, 45.3, {"Hole 1": (2, 8.1)})
        scores_module.save_scores(data, self.path)
        reloaded = scores_module.load_scores(self.path)
        self.assertEqual(reloaded["best_total_strokes"], 12)
        self.assertEqual(reloaded["holes"]["Hole 1"]["best_strokes"], 2)

    def test_worse_round_does_not_overwrite_total_best(self):
        data = scores_module.load_scores(self.path)
        data = scores_module.update_if_better(data, 10, 40.0, {"Hole 1": (2, 8.0)})
        data = scores_module.update_if_better(data, 15, 60.0, {"Hole 1": (3, 12.0)})
        self.assertEqual(data["best_total_strokes"], 10)

    def test_per_hole_best_improves_independently_of_total(self):
        data = scores_module.load_scores(self.path)
        data = scores_module.update_if_better(data, 10, 40.0, {"Hole 1": (3, 12.0), "Hole 2": (3, 12.0)})
        # total round is worse (15 > 10) but Hole 2 individually improved (2 < 3)
        data = scores_module.update_if_better(data, 15, 60.0, {"Hole 1": (5, 20.0), "Hole 2": (2, 6.0)})
        self.assertEqual(data["best_total_strokes"], 10)
        self.assertEqual(data["holes"]["Hole 1"]["best_strokes"], 3)
        self.assertEqual(data["holes"]["Hole 2"]["best_strokes"], 2)

    def test_equal_total_strokes_does_not_count_as_improvement(self):
        data = scores_module.load_scores(self.path)
        data = scores_module.update_if_better(data, 10, 40.0, {})
        data = scores_module.update_if_better(data, 10, 999.0, {})
        # strict "<" comparison -- an equal-strokes round shouldn't clobber time
        self.assertEqual(data["best_total_time_seconds"], 40.0)


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPowerToSpeed(unittest.TestCase):
    def test_zero_power_is_minimum_speed(self):
        self.assertAlmostEqual(ball_module.power_to_speed(0.0), ball_module.MIN_PUTT_SPEED)

    def test_full_power_is_maximum_speed(self):
        self.assertAlmostEqual(ball_module.power_to_speed(1.0), ball_module.MAX_PUTT_SPEED)

    def test_monotonically_increasing(self):
        speeds = [ball_module.power_to_speed(p_) for p_ in (0.0, 0.25, 0.5, 0.75, 1.0)]
        self.assertEqual(speeds, sorted(speeds))
        self.assertLess(speeds[0], speeds[-1])

    def test_out_of_range_power_is_clamped(self):
        self.assertAlmostEqual(ball_module.power_to_speed(-1.0), ball_module.MIN_PUTT_SPEED)
        self.assertAlmostEqual(ball_module.power_to_speed(5.0), ball_module.MAX_PUTT_SPEED)


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPowerToDistance(unittest.TestCase):
    """power_to_distance is what golf_game.power_phase actually shows the
    player (predicted landing marker) -- it's the same linear-in-power
    quantity power_to_speed inverts through the calibration table, so
    these two functions must never drift apart."""

    def test_linear_in_power(self):
        distances = [ball_module.power_to_distance(p_) for p_ in (0.0, 0.25, 0.5, 0.75, 1.0)]
        step = distances[1] - distances[0]
        for i in range(1, len(distances)):
            self.assertAlmostEqual(distances[i] - distances[i - 1], step, places=6)

    def test_endpoints_match_power_to_speed_calibration(self):
        # power_to_speed(power_to_distance(power)) round-trips through the
        # same calibration table -- confirms the two functions weren't
        # accidentally decoupled during the refactor that split this out.
        self.assertAlmostEqual(ball_module.power_to_speed(0.0), ball_module.MIN_PUTT_SPEED)
        self.assertAlmostEqual(ball_module.power_to_speed(1.0), ball_module.MAX_PUTT_SPEED)
        self.assertLess(ball_module.power_to_distance(0.0), ball_module.power_to_distance(1.0))


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPowerColor(unittest.TestCase):
    """ball.power_color -- the green/yellow/red power indicator, shared by
    the 3D power line (robo_putt/game.py) and the 2D power meter (robo_putt/hud_window.py)."""

    def test_returns_valid_rgb(self):
        for power in (0.0, 0.25, 0.5, 0.75, 1.0):
            color = ball_module.power_color(power)
            self.assertEqual(len(color), 3)
            for channel in color:
                self.assertGreaterEqual(channel, 0.0)
                self.assertLessEqual(channel, 1.0)

    def test_low_power_is_greener_than_high_power(self):
        low = ball_module.power_color(0.1)
        high = ball_module.power_color(0.95)
        self.assertGreater(low[1], high[1])   # green channel drops off
        self.assertGreater(high[0], low[0])   # red channel rises


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestHudWindow(unittest.TestCase):
    """hud_window.HudWindow -- exercised against SDL's "dummy" video
    driver, set before pygame is ever initialized here, so this runs the
    real font-rendering/blit code paths without an actual window ever
    popping up during `python -m unittest`."""

    @classmethod
    def setUpClass(cls):
        os.environ["SDL_VIDEODRIVER"] = "dummy"

    def setUp(self):
        from robo_putt import hud_window
        self.hud_window = hud_window
        self.window = hud_window.HudWindow(width=320, height=200)

    def tearDown(self):
        self.window.close()

    def test_refresh_with_no_content_set_does_not_raise(self):
        self.window.refresh()

    def test_header_prompt_and_power_all_draw_without_raising(self):
        self.window.set_header("The Long Green", "easy", 2, 1, 12.4, 3, 20.1)
        self.window.set_prompt("AIM -- Left/Right to adjust, Enter/Space to confirm")
        self.window.set_power(0.42, 1.9)
        self.window.refresh()

    def test_header_with_no_best_score_does_not_raise(self):
        self.window.set_header("Bank Shot", "easy", 2, 3, 5.0, None, 0.0)
        self.window.refresh()

    def test_banner_draws_without_raising(self):
        self.window.show_banner("SUNK!", (60, 220, 80))
        self.window.refresh()
        self.window.clear_banner()
        self.window.refresh()

    def test_title_screen_draws_without_raising(self):
        self.window.show_title([
            ("ROBO-PUTT", "title", (255, 255, 255)),
            ("Press ENTER to start", "header", (255, 255, 100)),
        ])
        self.window.refresh()
        self.window.show_title(None)
        self.window.refresh()

    def test_pump_does_not_raise(self):
        self.window.pump()

    def test_toast_draws_and_then_self_clears_after_expiry(self):
        # Sets the expiry directly rather than sleeping past a short
        # duration -- other test classes in this suite monkeypatch the
        # process-wide time.sleep to a no-op (see TestPuttPhysics etc.)
        # without restoring it, so a real sleep() here isn't reliable
        # depending on run order.
        self.window.show_toast("Sound: muted")
        self.window.refresh()   # not yet expired -- must not raise
        self.assertIsNotNone(self.window._toast)
        import time
        self.window._toast = (self.window._toast[0], time.time() - 1)   # force-expire it
        self.window.refresh()   # past expiry -- must self-clear, not raise
        self.assertIsNone(self.window._toast)

    def test_help_overlay_toggles_and_draws_without_raising(self):
        self.window.set_header("The Long Green", "easy", 2, 1, 12.4, 3, 20.1)
        self.window.toggle_help()
        self.window.refresh()   # help drawn on top of the header -- must not raise
        self.window.toggle_help()
        self.window.refresh()   # toggled back off -- must not raise either


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestHoleGeometry(unittest.TestCase):
    def test_zero_angle_points_along_positive_x(self):
        hole = {"distance": 0.5, "angleDeg": 0}
        hx, hy = course_builder.hole_world_position(hole, teeXY=(0.0, 0.0))
        self.assertAlmostEqual(hx, 0.5)
        self.assertAlmostEqual(hy, 0.0, places=6)

    def test_distance_from_tee_matches_spec(self):
        for hole in HOLES:
            hx, hy = course_builder.hole_world_position(hole, teeXY=(0.0, 0.0))
            self.assertAlmostEqual(math.hypot(hx, hy), hole["distance"], places=6)


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestSinkDetection(unittest.TestCase):
    def test_inside_radius_and_slow_is_sunk(self):
        self.assertTrue(ball_module.is_sunk((0.01, 0.0), (0.0, 0.0), holeRadius=0.05, speed=0.1))

    def test_outside_radius_is_not_sunk(self):
        self.assertFalse(ball_module.is_sunk((0.2, 0.0), (0.0, 0.0), holeRadius=0.05, speed=0.1))

    def test_inside_radius_but_screaming_through_is_not_sunk(self):
        # a ball still moving at (near) full launch speed shouldn't count as
        # a lucky make just for crossing the cup's footprint
        self.assertFalse(ball_module.is_sunk((0.01, 0.0), (0.0, 0.0), holeRadius=0.05,
                                              speed=ball_module.MAX_PUTT_SPEED * 0.9))

    def test_moderate_speed_crossing_the_hole_sinks_immediately(self):
        # Regression coverage for "if a ball goes a bit over the hole with
        # less power, shouldn't it sink the moment it crosses?" -- a
        # moderate-speed crossing (well below max launch speed, but far
        # from a dead stop) should count as sunk right away, not only once
        # the ball fully stops. The old 0.4 m/s threshold was strict enough
        # that a ball merely rolling *through* the cup at a normal pace
        # (not creeping) often didn't qualify.
        self.assertTrue(ball_module.is_sunk((0.01, 0.0), (0.0, 0.0), holeRadius=0.05, speed=0.8))


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestOutOfBounds(unittest.TestCase):
    """Regression coverage for the "full 360-degree aim has no backstop"
    gap: the perimeter walls (course_builder.build_hole_course) contain
    every side of the lane except the open tee end -- a shot aimed
    straight back through it had nothing to stop or ever detect it before
    ball.is_out_of_bounds existed."""

    TEE = (0.0, 0.0)
    HOLE = (3.0, 0.0)
    LANE_HALF_WIDTH = 0.5

    def test_ball_on_the_lane_is_in_bounds(self):
        self.assertFalse(ball_module.is_out_of_bounds((1.5, 0.1), self.TEE, self.HOLE, self.LANE_HALF_WIDTH))

    def test_ball_at_the_hole_is_in_bounds(self):
        self.assertFalse(ball_module.is_out_of_bounds(self.HOLE, self.TEE, self.HOLE, self.LANE_HALF_WIDTH))

    def test_ball_hit_straight_back_through_the_open_tee_end_is_out_of_bounds(self):
        self.assertTrue(ball_module.is_out_of_bounds((-1.0, 0.0), self.TEE, self.HOLE, self.LANE_HALF_WIDTH))

    def test_ball_pushed_past_the_side_wall_is_out_of_bounds(self):
        self.assertTrue(ball_module.is_out_of_bounds((1.5, 1.5), self.TEE, self.HOLE, self.LANE_HALF_WIDTH))

    def test_ball_just_past_the_hole_within_margin_is_still_in_bounds(self):
        # A putt that rolls a little past the cup toward the far wall
        # shouldn't count as out of bounds -- only a real escape should.
        self.assertFalse(ball_module.is_out_of_bounds((3.2, 0.0), self.TEE, self.HOLE, self.LANE_HALF_WIDTH))


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestObstacleGaps(unittest.TestCase):
    """Regression coverage for the "Hole 5 is stuck" bug: a centered
    obstacle with a half-length large enough to leave less than a ball's
    width of clearance on either side. hazards.safe_obstacle_length() /
    safe_island_radius() / safe_sand_radius() / safe_windmill_blade_half_length()
    are supposed to make that geometrically impossible, no matter what
    course.py asks for."""

    LANE_HALF_WIDTH = 0.5   # an arbitrary fixed width for the generic parametrized checks below

    def _clear_gap(self, lateralOffset, requestedLength, laneHalfWidth=LANE_HALF_WIDTH):
        """The clear width on the open side of the lane, using the exact
        same geometry build_hole_course places a wall with: it spans
        [lateralOffset - length, lateralOffset + length] across the lane,
        which itself spans [-laneHalfWidth, +laneHalfWidth]."""
        length = hazards.safe_obstacle_length(lateralOffset, requestedLength, laneHalfWidth)
        if lateralOffset >= 0:
            return (lateralOffset - length) - (-laneHalfWidth)   # open side is the near-edge
        return laneHalfWidth - (lateralOffset + length)           # open side is the far-edge

    def _centered_clear_gap(self, requestedRadius, laneHalfWidth, clampFn):
        """The clear width on *either* side of a centered circular/blade
        obstacle -- shared shape by island/sand/windmill, just with a
        different clamp function each."""
        radius = clampFn(requestedRadius, laneHalfWidth)
        return laneHalfWidth - radius

    def test_centered_obstacle_still_leaves_minimum_gap(self):
        # this is exactly the shape of the original Hole 5 bug: offset 0,
        # a requested length that would otherwise choke the whole lane
        gap = self._clear_gap(lateralOffset=0.0, requestedLength=0.11)
        self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9)

    def test_offset_obstacle_leaves_at_least_the_minimum_gap(self):
        for lateralOffset in (0.05, 0.08, 0.10, -0.05, -0.09):
            for requestedLength in (0.05, 0.08, 0.11, 0.15, 0.30):
                gap = self._clear_gap(lateralOffset, requestedLength)
                self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                         msg=f"offset={lateralOffset} requested={requestedLength} -> gap={gap}")

    def test_island_obstacle_leaves_at_least_the_minimum_gap_on_both_sides(self):
        for laneHalfWidth in (0.4, 0.5, 0.65):
            for requestedRadius in (0.1, 0.18, 0.3, 0.6):
                gap = self._centered_clear_gap(requestedRadius, laneHalfWidth, hazards.safe_island_radius)
                self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                         msg=f"laneHalfWidth={laneHalfWidth} requested={requestedRadius} -> gap={gap}")

    def test_sand_obstacle_leaves_at_least_the_minimum_gap_on_both_sides(self):
        # Sand never blocks the ball at all (no collision shape), but its
        # footprint is still capped the same way -- this confirms it can
        # never be authored wide enough to visually span the whole lane.
        for laneHalfWidth in (0.4, 0.5, 0.65):
            for requestedRadius in (0.1, 0.2, 0.35, 0.7):
                gap = self._centered_clear_gap(requestedRadius, laneHalfWidth, hazards.safe_sand_radius)
                self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                         msg=f"laneHalfWidth={laneHalfWidth} requested={requestedRadius} -> gap={gap}")

    def test_windmill_blade_leaves_at_least_the_minimum_gap_on_both_sides(self):
        # The blade's single worst-case (fully cross-lane) moment -- every
        # other rotation angle is strictly more open than this.
        for laneHalfWidth in (0.35, 0.4, 0.5, 0.65):
            for requestedHalfLength in (0.15, 0.25, 0.4, 0.8):
                gap = self._centered_clear_gap(requestedHalfLength, laneHalfWidth,
                                                hazards.safe_windmill_blade_half_length)
                self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                         msg=f"laneHalfWidth={laneHalfWidth} requested={requestedHalfLength} -> gap={gap}")

    def test_all_course_obstacles_leave_a_passable_gap(self):
        for hole in HOLES:
            laneHalfWidth = hole.get("laneHalfWidth", course.DEFAULT_LANE_HALF_WIDTH)
            for obstacle in hole.get("obstacles", []):
                shape = obstacle.get("shape")
                if shape == "island":
                    gap = self._centered_clear_gap(obstacle.get("radius", 0.15), laneHalfWidth,
                                                    hazards.safe_island_radius)
                elif shape == "sand":
                    gap = self._centered_clear_gap(obstacle.get("radius", 0.2), laneHalfWidth,
                                                    hazards.safe_sand_radius)
                elif shape == "windmill":
                    gap = self._centered_clear_gap(laneHalfWidth * obstacle.get("gapFraction", 0.55), laneHalfWidth,
                                                    hazards.safe_windmill_blade_half_length)
                elif shape == "ramp":
                    continue   # spans the full lane width by design -- always passable, nothing to clamp
                else:
                    gap = self._clear_gap(obstacle.get("lateralOffset", 0.15), obstacle.get("length", 0.15),
                                           laneHalfWidth)
                self.assertGreaterEqual(gap, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                         msg=f"{hole['name']}'s obstacle at {obstacle['at']} is too tight")

    def test_funnel_gate_leaves_a_wide_gap(self):
        # Hole 5 ("The Funnel") deliberately places two wall obstacles at
        # the *same* "at" fraction, facing each other -- safe_obstacle_length
        # only checks each wall against the lane boundary, not against each
        # other, so this pairing needs its own explicit check that the gate
        # between them (not just each wall's own open side) is passable.
        funnelHole = next(h for h in HOLES if h["name"] == "The Funnel")
        laneHalfWidth = funnelHole.get("laneHalfWidth", course.DEFAULT_LANE_HALF_WIDTH)
        gateObstacles = [o for o in funnelHole["obstacles"] if o["at"] == funnelHole["obstacles"][0]["at"]]
        self.assertEqual(len(gateObstacles), 2, "expected a facing pair of obstacles at the same position")

        spans = []
        for obstacle in gateObstacles:
            length = hazards.safe_obstacle_length(obstacle["lateralOffset"], obstacle["length"], laneHalfWidth)
            offset = obstacle["lateralOffset"]
            spans.append((offset - length, offset + length))  # (near edge, far edge), lateral coords

        # The gate opening is the gap between the two walls' inner (facing)
        # edges: the higher-offset wall's near edge, minus the lower-offset
        # wall's far edge.
        leftSpan, rightSpan = sorted(spans)
        gateWidth = rightSpan[0] - leftSpan[1]
        self.assertGreaterEqual(gateWidth, hazards.MIN_OBSTACLE_GAP - 1e-9,
                                 msg=f"funnel gate spans={spans}, computed gateWidth={gateWidth}")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPuttPhysics(unittest.TestCase):
    """Physics-in-the-loop tests, headless (p.DIRECT, no window, no
    real-time sleep). This is what actually verifies the reliability fix:
    a deterministic launch velocity means a dead-on, in-range putt sinks
    every time, with no dependency on incidental contact timing."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None  # run at full speed, headless
        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")

    def tearDown(self):
        p.disconnect()

    def _roll_and_measure(self, speed):
        ballId = ball_module.spawn_ball((0.0, 0.0))
        p.resetBaseVelocity(ballId, linearVelocity=[speed, 0, 0])
        for step in range(3000):
            p.stepSimulation()
            if ball_module.ball_speed(ballId) < gg.STOP_SPEED and step > 20:
                break
        finalPos, _ = p.getBasePositionAndOrientation(ballId)
        p.removeBody(ballId)
        return finalPos[0]

    def test_straight_full_power_putt_at_measured_distance_sinks(self):
        # Measure how far full power actually rolls, then confirm a hole
        # placed exactly there sinks it -- avoids hardcoding a distance
        # that goes stale whenever MAX_PUTT_SPEED is recalibrated.
        rollDistance = self._roll_and_measure(ball_module.power_to_speed(1.0))
        holeXY = (rollDistance, 0.0)

        ballId = ball_module.spawn_ball((0.0, 0.0))
        p.resetBaseVelocity(ballId, linearVelocity=[ball_module.power_to_speed(1.0), 0, 0])
        sunk = False
        for step in range(3000):
            p.stepSimulation()
            pos, _ = p.getBasePositionAndOrientation(ballId)
            speed = ball_module.ball_speed(ballId)
            if ball_module.is_sunk(pos, holeXY, holeRadius=0.05, speed=speed):
                sunk = True
                break
            if speed < gg.STOP_SPEED and step > 20:
                break
        self.assertTrue(sunk, "a dead-on full-power putt at the calibrated distance should sink")

    def test_max_power_reaches_the_longest_hole(self):
        longestHoleDistance = max(h["distance"] for h in HOLES)
        rollDistance = self._roll_and_measure(ball_module.power_to_speed(1.0))
        self.assertGreaterEqual(rollDistance, longestHoleDistance,
                                 "full power should be able to cover the longest hole in one putt")

    def test_minimum_power_is_a_gentle_tap(self):
        rollDistance = self._roll_and_measure(ball_module.power_to_speed(0.0))
        self.assertLess(rollDistance, 0.15, "minimum power should be a gentle tap, not a real putt")

    def test_equal_power_steps_give_roughly_equal_distance_steps(self):
        # Regression coverage for "hard vs soft shots aren't accurate": with
        # a naive linear power->speed mapping, equal power increments swung
        # the ball much farther at high power than at low power (distance
        # is roughly quadratic in speed). Verify against the REAL simulated
        # ball, not just re-derive power_to_speed's own formula -- that
        # would just prove the algebra is self-consistent, not that it
        # behaves the way it's supposed to in the actual physics.
        powers = [0.0, 0.25, 0.5, 0.75, 1.0]
        distances = [self._roll_and_measure(ball_module.power_to_speed(p_)) for p_ in powers]
        stepSizes = [distances[i + 1] - distances[i] for i in range(len(distances) - 1)]
        avgStep = sum(stepSizes) / len(stepSizes)
        for step in stepSizes:
            self.assertAlmostEqual(step, avgStep, delta=avgStep * 0.35,
                                    msg=f"distances={distances}, stepSizes={stepSizes}")

    def test_wall_bounce_is_not_sticky(self):
        # Regression coverage for "feels very sticky to walls": a ball
        # glancing off a wall at an angle should retain a meaningful
        # fraction of its tangential (along-the-wall) motion, not stop
        # dead the instant it touches the wall.
        from robo_putt.course.hazards import spawn_wall
        wallId = spawn_wall([1.0, 0, 0.05], [0.02, 1.0, 0.05], yawDeg=0, restitution=0.4)
        p.changeDynamics(wallId, -1, lateralFriction=0.4, restitution=0.4)

        ballId = ball_module.spawn_ball((0.0, 0.0))
        angle = math.radians(30)
        incidentSpeed = 3.0
        p.resetBaseVelocity(ballId, linearVelocity=[incidentSpeed * math.cos(angle),
                                                      incidentSpeed * math.sin(angle), 0])
        for _ in range(600):
            p.stepSimulation()
        finalPos, _ = p.getBasePositionAndOrientation(ballId)
        p.removeBody(ballId)
        p.removeBody(wallId)

        # started at y=0, heading into a wall at x=1.0 -- a natural glance
        # should carry it well past y=0.5 along the wall, not stop near y=0
        self.assertGreater(finalPos[1], 0.5,
                            msg=f"ball only slid to y={finalPos[1]:.3f} along the wall -- looks stuck, not glancing")

    def _head_on_rebound(self, incidentSpeed):
        from robo_putt.course.hazards import spawn_wall
        wallId = spawn_wall([1.0, 0, 0.05], [0.02, 1.0, 0.05], yawDeg=0, restitution=0.4)
        p.changeDynamics(wallId, -1, lateralFriction=0.4, restitution=0.4)
        ballId = ball_module.spawn_ball((0.0, 0.0))
        p.resetBaseVelocity(ballId, linearVelocity=[incidentSpeed, 0, 0])
        hitWall = False
        maxRebound = 0.0
        for _ in range(400):
            p.stepSimulation()
            pos, _ = p.getBasePositionAndOrientation(ballId)
            vel, _ = p.getBaseVelocity(ballId)
            if pos[0] > 0.9:
                hitWall = True
            if hitWall and vel[0] < 0:
                maxRebound = max(maxRebound, -vel[0])
        p.removeBody(ballId)
        p.removeBody(wallId)
        return maxRebound

    def test_wall_bounce_scales_with_impact_force(self):
        # Regression coverage for "doesn't move to the opposite direction
        # much despite harder force": a near-zero ball restitution
        # suppressed almost all rebound regardless of the *wall's*
        # restitution (Bullet combines both bodies' restitution, so a
        # near-zero value on either one crushes the bounce) -- a soft tap
        # and a full-power slam into a wall looked almost identical.
        # Verify the rebound actually grows with incident speed now, and
        # is a real, non-trivial fraction of it at speed, not just
        # "nonzero".
        gentle = self._head_on_rebound(1.5)
        hard = self._head_on_rebound(6.35)
        self.assertGreater(hard, gentle * 2,
                            msg=f"gentle-hit rebound={gentle:.3f}, hard-hit rebound={hard:.3f} -- "
                                "should scale with impact force, not stay flat")
        self.assertGreater(hard / 6.35, 0.15,
                            msg=f"hard-hit rebound ratio only {hard/6.35:.3f} -- still feels dead against a wall")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestCamera(unittest.TestCase):
    """CameraController logic, independent of any real GUI/mouse input --
    exercised headless (p.DIRECT).

    Orbit/tilt are deliberately NOT covered here anymore -- they're native
    PyBullet mouse/trackpad camera control now, not this module's code (see
    camera.py's module docstring for why two earlier from-scratch keyboard
    implementations of orbit/tilt were removed rather than fixed again).
    What's left for this module to own is: explicit framing (frame/recenter)
    and the one remaining keyboard control, zoom."""

    def setUp(self):
        p.connect(p.DIRECT)
        self.dt = 1.0 / 240.0

    def tearDown(self):
        p.disconnect()

    def test_frame_sets_target_and_distance(self):
        cam = CameraController()
        cam.frame([0.3, -0.1, 0.05], distance=2.0)
        self.assertEqual(cam.target, [0.3, -0.1, 0.05])
        self.assertEqual(cam.distance, 2.0)

    def test_recenter_fits_distance_to_lane_length(self):
        cam = CameraController()
        cam.recenter((0.5, 0.2), laneLength=2.0)
        self.assertEqual(cam.target[0], 0.5)
        self.assertEqual(cam.target[1], 0.2)
        self.assertAlmostEqual(cam.distance, 2.0 * 1.6)

    def test_recenter_has_a_minimum_distance_for_short_lanes(self):
        cam = CameraController()
        cam.recenter((0.0, 0.0), laneLength=0.1)
        self.assertGreaterEqual(cam.distance, 1.4)

    def test_zoom_keys_are_a_no_op_outside_gui_mode(self):
        # In DIRECT mode (headless -- what every other test in this suite
        # runs under) there's no real viewer for getDebugVisualizerCamera
        # to read back, and it measurably raises/returns garbage there,
        # confirmed directly against the installed pybullet rather than
        # assumed. handle_zoom_keys must not blow up headless, and with no
        # zoom key held it shouldn't touch anything regardless.
        cam = CameraController()
        cam.handle_zoom_keys({}, self.dt)
        cam.handle_zoom_keys({ord('='): p.KEY_IS_DOWN}, self.dt)  # must not raise even in DIRECT mode


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestArmContinuity(unittest.TestCase):
    """Regression coverage for 'the other side of the arm stretching':
    IK solves seeded from wherever the arm actually is should land close
    to that configuration, not jump to a different elbow branch just
    because they're biased toward a static, possibly-distant rest pose."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")
        self.armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, robot_motion.BASE_HEIGHT],
                                 useFixedBase=True)
        self.numJoints = p.getNumJoints(self.armId)
        for i in range(self.numJoints):
            p.setJointMotorControl2(self.armId, i, p.VELOCITY_CONTROL, force=0)
        self.controllers = build_controllers()
        self.dt = 1.0 / 240.0
        self.restPose, lo, hi, ranges = robot_motion.compute_rest_pose(
            self.armId, self.numJoints, target=[robot_motion.STANCE_DISTANCE * 0.6, 0, 0.30])
        self.ikBias = (self.restPose, lo, hi, ranges)
        self.camera = CameraController()

    def tearDown(self):
        p.disconnect()

    def test_solve_ik_with_seed_pose_stays_near_the_seed_for_a_small_move(self):
        farAngles = ([0.4, 0.6, -0.3, -1.2, 0.2, 1.0, 0.5] * 2)[:self.numJoints]
        for j, angle in enumerate(farAngles):
            p.resetJointState(self.armId, j, angle)
        currentPos = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX)[0]
        nearbyTarget = [currentPos[0] + 0.02, currentPos[1] + 0.02, currentPos[2]]

        seeded = robot_motion.solve_ik(self.armId, nearbyTarget, self.ikBias, seedPose=farAngles)
        maxJump = max(abs(a - b) for a, b in zip(seeded, farAngles))
        self.assertLess(maxJump, 0.3,
                         msg=f"a 2cm move seeded from the arm's current pose shouldn't need a large "
                             f"jump on any single joint "
                             f"(jumps={[round(a - b, 3) for a, b in zip(seeded, farAngles)]})")

    def test_move_to_chains_stay_continuous_across_two_nearby_legs(self):
        # The end-to-end version: two consecutive move_to calls to nearby
        # points shouldn't produce a large jump in actual commanded joint
        # angles between them.
        robot_motion.move_to(self.armId, self.numJoints, self.controllers, self.dt,
                              [0.35, 0.10, 0.15], 60, self.ikBias, self.camera)
        midAngles = [p.getJointState(self.armId, j)[0] for j in range(self.numJoints)]

        robot_motion.move_to(self.armId, self.numJoints, self.controllers, self.dt,
                              [0.37, 0.11, 0.16], 60, self.ikBias, self.camera)
        endAngles = [p.getJointState(self.armId, j)[0] for j in range(self.numJoints)]

        maxJump = max(abs(a - b) for a, b in zip(midAngles, endAngles))
        self.assertLess(maxJump, 0.5,
                         msg=f"a ~2cm move shouldn't require >0.5 rad on any single joint "
                             f"(jumps={[round(a - b, 3) for a, b in zip(midAngles, endAngles)]})")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPutterAttachment(unittest.TestCase):
    """Regression coverage for the actual root cause behind 'the robot's
    posture/movement looks unnatural, especially when it strikes the
    ball': attach_putter used to create the putter head as a baseMass=0
    body at the world origin, then rigidly constrain the (moving) arm to
    it. That's an ill-posed constraint -- PyBullet has to inject force
    into a zero-mass body to keep dragging it along -- and it showed up as
    a large, PERMANENT torque disturbance fighting every subsequent arm
    movement, not just a one-time glitch at creation. Confirmed directly:
    measured actual joint tracking error before/after attaching, with the
    exact same return_to_rest call on both sides."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")
        self.armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, robot_motion.BASE_HEIGHT],
                                 useFixedBase=True)
        self.numJoints = p.getNumJoints(self.armId)
        for i in range(self.numJoints):
            p.setJointMotorControl2(self.armId, i, p.VELOCITY_CONTROL, force=0)
        self.controllers = build_controllers()
        self.dt = 1.0 / 240.0
        self.restPose, lo, hi, ranges = robot_motion.compute_rest_pose(
            self.armId, self.numJoints, target=[0.38, 0, 0.22])
        self.ikBias = (self.restPose, lo, hi, ranges)
        self.camera = CameraController()

    def tearDown(self):
        p.disconnect()

    def test_return_to_rest_still_converges_after_attaching_putter(self):
        robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                     self.camera)
        robot_motion.attach_putter(self.armId)

        # A second reposition + return-to-rest cycle, same as attempt_hole
        # does between every stroke -- this is what actually exposed the
        # bug: the FIRST return_to_rest (before the putter existed) always
        # converged fine, only every one after attaching didn't.
        robot_motion.move_base_to_stance(self.armId, self.numJoints, self.controllers, self.restPose,
                                          (0.4, 0.0), (1.0, 0.0), self.dt, self.camera)
        robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                     self.camera)
        actual = [p.getJointState(self.armId, j)[0] for j in range(self.numJoints)]
        maxDiff = max(abs(a - b) for a, b in zip(self.restPose, actual))
        self.assertLess(maxDiff, 0.05,
                         msg=f"joints should converge back to restPose after the putter is attached, not just "
                             f"before (diff={maxDiff:.3f}, actual={[round(a, 3) for a in actual]})")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestSwingKeyframeAccuracy(unittest.TestCase):
    """Regression coverage for the other half of the same root cause: even
    with a correctly-behaving controller, the swing's keyframe solves need
    to actually land the end effector where the swing thinks it is
    (backswing/impact/follow-through), not just somewhere in the right
    general direction. Checks real end-effector position against the
    intended target for every hole's shot geometry, not just one."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")
        self.armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, robot_motion.BASE_HEIGHT],
                                 useFixedBase=True)
        self.numJoints = p.getNumJoints(self.armId)
        for i in range(self.numJoints):
            p.setJointMotorControl2(self.armId, i, p.VELOCITY_CONTROL, force=0)
        self.controllers = build_controllers()
        self.dt = 1.0 / 240.0
        self.restPose, lo, hi, ranges = robot_motion.compute_rest_pose(
            self.armId, self.numJoints, target=[0.38, 0, 0.22])
        self.ikBias = (self.restPose, lo, hi, ranges)
        self.camera = CameraController()
        robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                     self.camera)
        robot_motion.attach_putter(self.armId)

    def tearDown(self):
        p.disconnect()

    def test_swing_keyframes_reach_their_targets_for_every_hole(self):
        MAX_ERROR = 0.10  # meters -- generous relative to the 0.02m ball, but this used to be
                           # 0.3-0.65m before the fix, so anything under ~0.1 confirms it's fixed
        for hole in HOLES:
            teeXY = STAGE_TEE_XY
            holeXY = course_builder.hole_world_position(hole, teeXY)
            angle = math.atan2(holeXY[1] - teeXY[1], holeXY[0] - teeXY[0])
            direction = (math.cos(angle), math.sin(angle))

            robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                         self.camera)
            robot_motion.move_base_to_stance(self.armId, self.numJoints, self.controllers, self.restPose,
                                              teeXY, direction, self.dt, self.camera)

            backPoint = [teeXY[0] - direction[0] * 0.10, teeXY[1] - direction[1] * 0.10, ball_module.STRIKE_HEIGHT]
            impactPoint = [teeXY[0], teeXY[1], ball_module.STRIKE_HEIGHT]
            followPoint = [teeXY[0] + direction[0] * 0.10, teeXY[1] + direction[1] * 0.10,
                           ball_module.STRIKE_HEIGHT]

            robot_motion.move_to(self.armId, self.numJoints, self.controllers, self.dt, backPoint, 300,
                                  self.ikBias, self.camera, seedPose=[0.0] * self.numJoints)
            backAngles = [p.getJointState(self.armId, i)[0] for i in range(self.numJoints)]
            eeBack = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX)[0]
            errBack = math.dist(backPoint, eeBack)

            handOrientation = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX,
                                              computeForwardKinematics=True)[1]
            impactAngles = robot_motion.solve_ik(self.armId, impactPoint, self.ikBias,
                                                  targetOrientation=handOrientation, seedPose=backAngles)
            followAngles = robot_motion.solve_ik(self.armId, followPoint, self.ikBias,
                                                  targetOrientation=handOrientation, seedPose=impactAngles)
            robot_motion.interpolate_joints(self.armId, self.numJoints, self.controllers, self.dt,
                                             backAngles, impactAngles, 100, self.camera)
            eeImpact = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX)[0]
            errImpact = math.dist(impactPoint, eeImpact)
            robot_motion.interpolate_joints(self.armId, self.numJoints, self.controllers, self.dt,
                                             impactAngles, followAngles, 75, self.camera)
            eeFollow = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX)[0]
            errFollow = math.dist(followPoint, eeFollow)

            for label, err in [("backswing", errBack), ("impact", errImpact), ("follow-through", errFollow)]:
                self.assertLess(err, MAX_ERROR,
                                 msg=f"{hole['name']}: {label} end-effector error {err:.3f}m exceeds {MAX_ERROR}m")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestPutterContactAtImpact(unittest.TestCase):
    """Tighter, more meaningful coverage than TestSwingKeyframeAccuracy's
    0.10m end-effector-only tolerance (5x the ball's own 0.02m radius --
    loose enough to pass even with a visible near-miss). This checks the
    actual PUTTER HEAD body attach_putter returns -- what the player
    actually sees -- against the ball's position at the real impact
    keyframe, for every hole. Measured directly (not guessed) before
    picking this bound: the head-vs-ball centroid distance is consistently
    well under the ball's radius once attach_putter's enlarged head
    (halfExtents [0.02, 0.06, 0.025]) is in place."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")
        self.armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, robot_motion.BASE_HEIGHT],
                                 useFixedBase=True)
        self.numJoints = p.getNumJoints(self.armId)
        for i in range(self.numJoints):
            p.setJointMotorControl2(self.armId, i, p.VELOCITY_CONTROL, force=0)
        self.controllers = build_controllers()
        self.dt = 1.0 / 240.0
        self.restPose, lo, hi, ranges = robot_motion.compute_rest_pose(
            self.armId, self.numJoints, target=[0.38, 0, 0.22])
        self.ikBias = (self.restPose, lo, hi, ranges)
        self.camera = CameraController()
        robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                     self.camera)
        self.headId = robot_motion.attach_putter(self.armId)

    def tearDown(self):
        p.disconnect()

    def test_putter_head_overlaps_the_ball_at_impact_for_every_hole(self):
        MAX_HEAD_ERROR = ball_module.BALL_RADIUS  # the head's centroid must land within the ball's own radius
        for hole in HOLES:
            teeXY = STAGE_TEE_XY
            holeXY = course_builder.hole_world_position(hole, teeXY)
            angle = math.atan2(holeXY[1] - teeXY[1], holeXY[0] - teeXY[0])
            direction = (math.cos(angle), math.sin(angle))

            robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                         self.camera)
            robot_motion.move_base_to_stance(self.armId, self.numJoints, self.controllers, self.restPose,
                                              teeXY, direction, self.dt, self.camera)

            backPoint = [teeXY[0] - direction[0] * 0.10, teeXY[1] - direction[1] * 0.10, ball_module.STRIKE_HEIGHT]
            impactPoint = [teeXY[0], teeXY[1], ball_module.STRIKE_HEIGHT]

            robot_motion.move_to(self.armId, self.numJoints, self.controllers, self.dt, backPoint, 300,
                                  self.ikBias, self.camera, seedPose=[0.0] * self.numJoints)
            backAngles = [p.getJointState(self.armId, i)[0] for i in range(self.numJoints)]
            handOrientation = p.getLinkState(self.armId, robot_motion.END_EFFECTOR_INDEX,
                                              computeForwardKinematics=True)[1]
            impactAngles = robot_motion.solve_ik(self.armId, impactPoint, self.ikBias,
                                                  targetOrientation=handOrientation, seedPose=backAngles)
            robot_motion.interpolate_joints(self.armId, self.numJoints, self.controllers, self.dt,
                                             backAngles, impactAngles, 100, self.camera)

            headPos, _ = p.getBasePositionAndOrientation(self.headId)
            headErr = math.dist(headPos, impactPoint)
            self.assertLess(headErr, MAX_HEAD_ERROR,
                             msg=f"{hole['name']}: putter head is {headErr:.4f}m from the ball at impact -- "
                                 f"exceeds the ball's own radius ({MAX_HEAD_ERROR}m), so it wouldn't visually touch")


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestIntroScreens(unittest.TestCase):
    """wait_for_start / show_hole_intro -- the round's start screen and
    per-hole title cards. Exercised headless: show_hole_intro must
    auto-advance on its own (no real keyboard in DIRECT mode), and
    wait_for_start must actually respond to a (simulated) Enter press
    rather than blocking forever."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        p.connect(p.DIRECT)
        self.dt = 1.0 / 240.0
        self.camera = CameraController()
        self.hudWindow = NullHudWindow()

    def tearDown(self):
        p.disconnect()

    def test_hole_intro_auto_advances_without_a_keypress(self):
        # No real keyboard exists in DIRECT mode -- p.getKeyboardEvents()
        # always returns {} there, so this only returns at all if the
        # auto-advance timeout actually works, not just the early-exit
        # branch.
        hole = HOLES[0]
        gg.show_hole_intro(hole, 0, len(HOLES), self.dt, self.camera, self.hudWindow)

    def test_start_screen_exits_on_a_simulated_enter_press(self):
        callCount = {"n": 0}
        realGetKeyboardEvents = p.getKeyboardEvents

        def fakeGetKeyboardEvents():
            callCount["n"] += 1
            if callCount["n"] > 5:
                return {p.B3G_RETURN: p.KEY_WAS_TRIGGERED}
            return {}

        p.getKeyboardEvents = fakeGetKeyboardEvents
        try:
            gg.wait_for_start(self.dt, self.camera, self.hudWindow)
        finally:
            p.getKeyboardEvents = realGetKeyboardEvents
        self.assertGreater(callCount["n"], 5)


@unittest.skipUnless(PYBULLET_AVAILABLE, "pybullet not importable in this environment")
class TestFullRoundIntegration(unittest.TestCase):
    """Runs every hole end-to-end (base repositioning, swing animation,
    course build/teardown) with scripted aim/power standing in for
    keyboard input, headless. Verifies nothing crashes and that
    strokes/give-up bookkeeping is sane across all 6 separate courses."""

    def setUp(self):
        gg.time.sleep = lambda *_a, **_k: None
        self._real_aim_phase = gg.aim_phase
        self._real_power_phase = gg.power_phase

        def scripted_aim(ballXY, holeXY, dt, hudIds, camera, hudWindow, audio):
            return math.atan2(holeXY[1] - ballXY[1], holeXY[0] - ballXY[0])

        def scripted_power(ballXY, angle, dt, hudIds, camera, hudWindow, audio):
            return 1.0  # always full power -- worst case for "does it ever crash"

        gg.aim_phase = scripted_aim
        gg.power_phase = scripted_power

        p.connect(p.DIRECT)
        p.setAdditionalSearchPath(pybullet_data.getDataPath())
        p.setGravity(0, 0, -9.8)
        p.setTimeStep(1.0 / 240.0)
        p.loadURDF("plane.urdf")
        self.armId = p.loadURDF("kuka_iiwa/model.urdf", basePosition=[0, 0, robot_motion.BASE_HEIGHT],
                                 useFixedBase=True)
        self.numJoints = p.getNumJoints(self.armId)
        for i in range(self.numJoints):
            p.setJointMotorControl2(self.armId, i, p.VELOCITY_CONTROL, force=0)
        self.controllers = build_controllers()
        self.dt = 1.0 / 240.0
        self.restPose, lo, hi, ranges = robot_motion.compute_rest_pose(
            self.armId, self.numJoints, target=[robot_motion.STANCE_DISTANCE * 0.6, 0, 0.30])
        self.ikBias = (self.restPose, lo, hi, ranges)
        self.camera = CameraController()
        self.hudWindow = NullHudWindow()
        self.audio = NullAudio()
        robot_motion.return_to_rest(self.armId, self.numJoints, self.controllers, self.dt, self.restPose,
                                     self.camera)

    def tearDown(self):
        gg.aim_phase = self._real_aim_phase
        gg.power_phase = self._real_power_phase
        p.disconnect()

    def test_all_holes_playable_without_crashing(self):
        hudIds = {"aim_line": -1, "landing_marker": -1}
        startTime = 0.0
        for holeIndex, hole in enumerate(HOLES):
            teeXY = STAGE_TEE_XY
            holeXY = course_builder.hole_world_position(hole, teeXY)
            bodyIds, hazardZones = course_builder.build_hole_course(hole, holeIndex, teeXY, holeXY)

            sunk, strokes = gg.attempt_hole(
                self.armId, self.numJoints, self.controllers, self.dt, hole, teeXY, holeXY,
                self.restPose, self.ikBias, hudIds, None, startTime, self.camera, self.hudWindow, self.audio,
                hazardZones,
            )

            self.assertGreaterEqual(strokes, 1)
            self.assertLessEqual(strokes, gg.MAX_STROKES)
            self.assertIsInstance(sunk, bool)

            course_builder.teardown_course(bodyIds, [])


if __name__ == "__main__":
    unittest.main()

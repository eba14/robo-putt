"""A separate, real 2D UI window for Robo-Putt's HUD: strokes/timer/hole/
par/best, the power meter, and aim/power prompts, alongside PyBullet's own
3D view rather than drawn inside it.

Why a second window instead of drawing this INSIDE the 3D scene (which is
what every earlier version of this HUD did, via addUserDebugText): that
approach has a hard ceiling no amount of position-tuning can fix --
addUserDebugText places text at a 3D WORLD position, not a fixed screen
position, so it drifts around (and behind the robot) with every camera
move, and PyBullet's debug-text renderer has no font choice at all.

The tempting alternative -- grab PyBullet's rendered frame every step
(getCameraImage) and composite a real 2D overlay on top of it in one
window -- was measured directly on this machine before committing to
anything: PyBullet's headless frame capture only manages ~5-7 fps even at
modest resolution (both ER_TINY_RENDERER and ER_BULLET_HARDWARE_OPENGL --
no real GPU acceleration is available off-screen here), which would make
the game itself choppy just to get better-looking text. That's a bad
trade, so this module is the alternative that gets the actual win (a real
font, a fixed on-screen position, no more overlap bugs) without that
cost: PyBullet keeps its own fast, hardware-accelerated GUI window exactly
as before (3D scene, native mouse orbit/zoom, the aim-line/power-line/
landing-marker debug lines -- those are genuinely 3D/contextual and belong
in that view). This is a second, independent, cheap-to-redraw pygame
panel purely for the screen-anchored information a HUD actually needs to
be (confirmed cheap directly too: 240 full redraws in ~50ms).

Also worth being explicit about since it comes up: this can't be handed
off to React or any other web/JS UI library. Those run in a browser or a
Node/Electron process talking to a server -- there's no such thing as
"import a design library into a Python desktop script." Getting real HTML/
CSS-quality UI would mean standing up a web server, serving a browser
frontend, and streaming simulation state to it over a socket -- a genuine
second application, not an add-on to this one. `pygame` is the equivalent
tool that actually fits this codebase: a real 2D drawing/font layer
callable directly from the same Python process, no client/server split
required. This module leans on it for everything achievable that way: a
gradient panel, a drawn logo, card framing, and a styled meter -- not just
plain text on a flat fill.

This window does NOT read keyboard input -- gameplay keys are still
polled from the PyBullet window (see camera.CameraController.poll_and_apply),
which is where the player's focus naturally is while aiming/orbiting.
refresh() calls pygame.event.pump() regardless, purely so Windows doesn't
mark this second window "Not Responding" while it sits idle.
"""
import math
import os
import sys
import time

import pygame

BG_TOP = (18, 26, 20)
BG_BOTTOM = (34, 48, 30)
PANEL = (28, 36, 26)
PANEL_BORDER = (70, 90, 60)
FG = (240, 240, 235)
DIM = (160, 168, 155)
ACCENT = (255, 220, 90)
BAR_EMPTY = (46, 52, 42)

WIDTH, HEIGHT = 560, 320

# 'H' (see camera.CameraController.handle_help_key) toggles this list as an
# overlay -- kept as data here so adding/renaming a control is a one-line
# change, not a redraw-logic change (see _draw_help_overlay).
_HELP_LINES = [
    ("CONTROLS", "header"),
    ("Aim: Left/Right, Enter/Space to confirm", "small"),
    ("Power: Up/Down, Enter/Space to putt", "small"),
    ("Camera: Alt/Ctrl + drag to orbit, scroll to zoom (or -/=)", "small"),
    ("Sound: M to mute/unmute", "small"),
    ("Help: H to toggle this panel", "small"),
]

_POP_DURATION = 0.25   # seconds a banner/title/header pop-in takes before settling


def _ease_out_back(t):
    """Standard "ease out back" curve: 0 at t=0, overshoots past 1 around
    t~0.7-0.9, settles to exactly 1 at t=1 -- what gives a pop-in its
    slight bounce instead of a flat linear grow."""
    c1 = 1.70158
    c3 = c1 + 1
    t -= 1
    return 1 + c3 * t ** 3 + c1 * t ** 2


def _pop_scale(animStart, duration=_POP_DURATION, startScale=0.7):
    """1.0 (a full no-op) once `duration` has elapsed since animStart, or
    if animStart is None -- callers skip the smoothscale transform
    entirely in that case, so steady-state rendering cost is unchanged
    from before any of this animation existed."""
    if animStart is None:
        return 1.0
    elapsed = time.time() - animStart
    if elapsed >= duration:
        return 1.0
    t = elapsed / duration
    return startScale + (1.0 - startScale) * _ease_out_back(t)


def _position_beside_pybullet_window(width, height):
    """Best-effort only: two separate OS windows (this one and PyBullet's)
    otherwise both open wherever the window manager defaults to, which is
    frequently stacked right on top of each other -- the player then has
    to notice and drag one aside themselves every single launch. Windows-
    only (via ctypes/user32, no new dependency): finds the PyBullet GUI
    window by title and sets SDL_VIDEO_WINDOW_POS, read by pygame's
    display.set_mode, to open immediately beside it instead. Silently does
    nothing on any other OS, or if anything about this lookup fails or
    finds no match (a screen too narrow to fit both side by side, a
    pybullet window that hasn't finished creating yet, whatever) -- this
    is a nice-to-have positioning hint, never worth failing the game over
    if it doesn't pan out; worst case, the player drags a window once,
    same as without this at all."""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        EnumWindows = user32.EnumWindows
        EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        found = {}

        def callback(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length == 0:
                return True
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            if "Bullet Physics" in buf.value:
                rect = wintypes.RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))
                found["rect"] = (rect.left, rect.top, rect.right, rect.bottom)
                return False
            return True

        EnumWindows(EnumWindowsProc(callback), 0)
        if "rect" not in found:
            return
        left, top, right, bottom = found["rect"]
        screenWidth = user32.GetSystemMetrics(0)
        x = right + 10
        if x + width > screenWidth:
            x = max(0, left - width - 10)   # not enough room to the right -- try the left side instead
        y = top
        os.environ["SDL_VIDEO_WINDOW_POS"] = f"{x},{y}"
    except Exception:
        pass


class HudWindow:
    def __init__(self, width=WIDTH, height=HEIGHT):
        pygame.init()
        pygame.font.init()
        _position_beside_pybullet_window(width, height)
        self.screen = pygame.display.set_mode((width, height))
        pygame.display.set_caption("Robo-Putt -- HUD")
        self.width, self.height = width, height
        self._fontTitle = pygame.font.SysFont("segoeui", 32, bold=True)
        self._fontHeader = pygame.font.SysFont("segoeui", 22, bold=True)
        self._fontBody = pygame.font.SysFont("segoeui", 20)
        self._fontSmall = pygame.font.SysFont("segoeui", 16)
        self._bgGradient = self._make_vertical_gradient(width, height, BG_TOP, BG_BOTTOM)

        self._header = None      # (holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime)
        self._prompt = None      # plain string
        self._power = None       # (power 0..1, predictedDistance) or None
        self._banner = None      # (text, color)
        self._titleLines = None  # list[(text, fontKind, color)] for start/hole-intro screens

        # Animation state: each *AnimStart is a time.time() timestamp set
        # the moment its content actually changed, read back by _pop_scale
        # every refresh() to ease that element in rather than snapping it
        # straight to full size. None means "not currently animating" (no
        # content, or the animation already finished) -- _pop_scale treats
        # that as a flat 1.0x no-op.
        self._bannerAnimStart = None
        self._titleAnimStart = None
        self._headerAnimStart = None
        self._displayedPower = 0.0   # eased toward self._power[0] each frame -- see _draw_power_meter
        self._helpVisible = False    # toggled by 'H' -- see toggle_help() and _draw_help_overlay()
        self._toast = None           # (text, expiry time.time()) or None -- see show_toast()

    @staticmethod
    def _make_vertical_gradient(width, height, top, bottom):
        """Pre-rendered once at construction (not every frame) -- a
        gradient background reads far less like a flat debug panel than a
        single fill color, for the cost of one extra Surface."""
        gradient = pygame.Surface((width, height))
        for y in range(height):
            t = y / max(height - 1, 1)
            color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
            pygame.draw.line(gradient, color, (0, y), (width, y))
        return gradient

    # --- content setters: game.py calls these whenever what should
    # be shown changes; refresh() below just paints whatever is currently set.

    def set_header(self, holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime):
        if self._header is None or strokes != self._header[3]:
            self._headerAnimStart = time.time()   # a new stroke -- pop the counter
        self._header = (holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime)

    def set_prompt(self, text):
        self._prompt = text

    def clear_prompt(self):
        self._prompt = None

    def set_power(self, power, predictedDistance):
        self._power = (power, predictedDistance)

    def clear_power(self):
        self._power = None
        self._displayedPower = 0.0

    def show_banner(self, text, color=FG):
        self._banner = (text, color)
        self._bannerAnimStart = time.time()

    def clear_banner(self):
        self._banner = None
        self._bannerAnimStart = None

    def show_title(self, lines):
        """lines: list of (text, fontKind, color) tuples, fontKind one of
        'title'/'header'/'body'/'small'. Pass None to clear it (returns to
        showing the header/prompt/power state instead)."""
        self._titleLines = lines
        if lines is not None:
            self._titleAnimStart = time.time()

    def toggle_help(self):
        """'H' (see camera.CameraController.handle_help_key) -- a controls
        reference available at any point in the round, not just the
        opening title screen. Replaces whatever refresh() would otherwise
        draw while it's up (see refresh()) -- it doesn't pause or interfere
        with the aim/power loops still reading their own keys underneath;
        it only changes what this separate HUD window shows for as long as
        it's toggled on."""
        self._helpVisible = not self._helpVisible

    def show_toast(self, text, duration=1.6):
        """A brief, small confirmation message (currently just mute/unmute)
        -- distinct from show_banner's big centered SUNK!/Gave up text,
        and from show_title's full-screen cards. Drawn in a corner, in
        every state including title/help screens (see refresh()), so a
        key press always gets *some* visible acknowledgment regardless of
        what else is on screen -- auto-clears on its own after `duration`
        seconds, no clear_toast() needed."""
        self._toast = (text, time.time() + duration)

    # --- drawing ---

    def pump(self):
        """Drain this window's event queue without a full redraw. refresh()
        below always calls this first; kept as its own method for the rare
        caller (mostly tests) that wants the event-queue flush without
        paying for a redraw at all."""
        pygame.event.pump()

    def refresh(self):
        """Full redraw. camera.py's poll_and_apply calls this every single
        simulation step now (not just when content changes) -- confirmed
        cheap enough for that (see this module's docstring: "240 full
        redraws in ~50ms"), and it's what lets the pop-in/breathe/easing
        animation above actually play out smoothly without needing any
        extra calls threaded through game.py's individual loops."""
        self.pump()
        self.screen.blit(self._bgGradient, (0, 0))
        if self._helpVisible:
            # Replaces whatever would otherwise be shown, full stop -- an
            # earlier version drew this as a translucent layer ON TOP of
            # the header/prompt/power text, which just piled two sets of
            # text on top of each other instead of reading as a clean
            # reference screen. This is simpler and unambiguous: while
            # help is up, it's the only thing on screen.
            self._draw_help_overlay()
        elif self._titleLines:
            # A slow, small idle "breathe" on the title-screen logo only
            # (not the small in-game header one -- see _draw_header) --
            # purely decorative, near-zero cost either way since it's a
            # handful of primitive draws regardless of scale.
            breathe = 1.0 + 0.04 * math.sin(time.time() * (2 * math.pi / 2.2))
            self._draw_logo(self.width // 2, 34, scale=1.3 * breathe)
            self._draw_title_lines()
        else:
            y = 18
            if self._header:
                y = self._draw_header(y)
            if self._prompt:
                y = self._draw_text(self._prompt, y, self._fontBody, FG)
            if self._power:
                self._draw_power_meter(y + 6)
            if self._banner:
                self._draw_banner()
            self._draw_help_hint()
        self._draw_toast()
        pygame.display.flip()

    def _draw_help_hint(self):
        """A small, constant reminder in the corner that a controls
        reference exists -- otherwise the only place 'H' is ever mentioned
        is the opening title screen, which is easy to forget mid-round."""
        surf = self._fontSmall.render("Press H for help", True, DIM)
        rect = surf.get_rect(bottomright=(self.width - 14, self.height - 10))
        self.screen.blit(surf, rect)

    def _draw_toast(self):
        """Bottom-LEFT corner, deliberately mirroring (not sharing) the
        help hint's bottom-right spot, and drawn regardless of
        title/help/normal state -- every other piece of content in this
        module lives in the top half, is horizontally centered, or sits in
        the bottom-right, so this corner is never fought over. Self-clears
        once its expiry passes; no explicit clear call needed."""
        if self._toast is None:
            return
        text, expiry = self._toast
        if time.time() >= expiry:
            self._toast = None
            return
        surf = self._fontBody.render(text, True, ACCENT)
        rect = surf.get_rect(bottomleft=(14, self.height - 10))
        self.screen.blit(surf, rect)

    def _scaled_blit(self, surf, rect_kwargs, scale):
        """Renders `surf` at `scale` (a pop-in transform) if scale != 1.0,
        anchored per rect_kwargs (e.g. center=(...) or midleft=(...)) --
        shared by every pop-animated draw call below so each one doesn't
        repeat the same smoothscale/get_rect dance."""
        if scale != 1.0:
            w, h = surf.get_size()
            surf = pygame.transform.smoothscale(surf, (max(1, int(w * scale)), max(1, int(h * scale))))
        rect = surf.get_rect(**rect_kwargs)
        self.screen.blit(surf, rect)

    def _font_for(self, kind):
        return {"title": self._fontTitle, "header": self._fontHeader,
                "body": self._fontBody, "small": self._fontSmall}[kind]

    def _draw_logo(self, cx, cy, scale=1.0):
        """A small drawn golf-ball-on-a-tee-with-a-flag mark -- no image
        asset, just primitives, so it costs nothing to keep in sync with
        the rest of this module's palette. Purely decorative, sits above
        the title screens."""
        poleX = int(cx + 34 * scale)
        pygame.draw.line(self.screen, DIM, (poleX, cy - 22 * scale), (poleX, cy + 14 * scale), max(1, int(2 * scale)))
        flagPoints = [(poleX, cy - 22 * scale), (poleX + 16 * scale, cy - 16 * scale), (poleX, cy - 10 * scale)]
        pygame.draw.polygon(self.screen, (210, 60, 60), flagPoints)
        ballRadius = int(9 * scale)
        ballCenter = (int(cx - 14 * scale), int(cy + 10 * scale))
        pygame.draw.circle(self.screen, FG, ballCenter, ballRadius)
        for dx, dy in [(-3, -2), (3, -2), (0, 2), (-3, 3), (3, 3)]:
            pygame.draw.circle(self.screen, (200, 200, 195),
                                (ballCenter[0] + int(dx * scale * 0.6), ballCenter[1] + int(dy * scale * 0.6)),
                                max(1, int(1.2 * scale)))
        pygame.draw.line(self.screen, DIM, (ballCenter[0], ballCenter[1] + ballRadius),
                          (ballCenter[0], ballCenter[1] + ballRadius + int(6 * scale)), max(1, int(2 * scale)))

    def _draw_title_lines(self):
        scale = _pop_scale(self._titleAnimStart)
        lineHeights = [self._font_for(kind).get_height() + 8 for _, kind, _ in self._titleLines]
        y = self.height // 2 - sum(lineHeights) // 2 + 20
        for (text, kind, color), lineHeight in zip(self._titleLines, lineHeights):
            font = self._font_for(kind)
            surf = font.render(text, True, color)
            self._scaled_blit(surf, {"center": (self.width // 2, y + lineHeight // 2)}, scale)
            y += lineHeight

    def _draw_banner(self):
        text, color = self._banner
        surf = self._fontTitle.render(text, True, color)
        scale = _pop_scale(self._bannerAnimStart)
        self._scaled_blit(surf, {"center": (self.width // 2, self.height - 60)}, scale)

    def _draw_help_overlay(self):
        """The controls-reference screen -- refresh() only calls this
        instead of the header/prompt/power/banner/title block, never
        alongside it, so there's never two sets of text sharing the same
        pixels. A plain opaque panel, not translucent: nothing needs to
        show through it since nothing else is drawn underneath while it's
        up."""
        topPad, linePad, bottomPad, sidePad = 16, 6, 16, 18
        lineHeights = [self._font_for(kind).get_height() for _, kind in _HELP_LINES]
        contentHeight = sum(lineHeights) + linePad * (len(lineHeights) - 1)
        maxTextWidth = max(self._font_for(kind).size(text)[0] for text, kind in _HELP_LINES)
        panelW = min(self.width - 20, maxTextWidth + sidePad * 2)
        panelH = topPad + contentHeight + bottomPad
        panelX, panelY = (self.width - panelW) // 2, (self.height - panelH) // 2

        pygame.draw.rect(self.screen, PANEL, (panelX, panelY, panelW, panelH), border_radius=12)
        pygame.draw.rect(self.screen, PANEL_BORDER, (panelX, panelY, panelW, panelH), width=1, border_radius=12)
        y = panelY + topPad
        for text, kind in _HELP_LINES:
            font = self._font_for(kind)
            color = ACCENT if kind == "header" else FG
            self.screen.blit(font.render(text, True, color), (panelX + sidePad, y))
            y += font.get_height() + linePad

    def _draw_text(self, text, y, font, color, x=20):
        surf = font.render(text, True, color)
        self.screen.blit(surf, (x, y))
        return y + font.get_height() + 6

    def _draw_text_popped(self, text, y, font, color, animStart, x=20):
        """Like _draw_text, but pops in (from animStart) rather than
        snapping straight to full size -- anchored at the same (x, y) a
        plain _draw_text would use, and always advances y by the
        *unscaled* line height so the pop itself never shifts surrounding
        layout."""
        surf = font.render(text, True, color)
        scale = _pop_scale(animStart, duration=0.2, startScale=0.85)
        self._scaled_blit(surf, {"midleft": (x, y + font.get_height() // 2)}, scale)
        return y + font.get_height() + 6

    def _draw_header(self, y):
        holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime = self._header

        # Panel height is MEASURED from the three lines' real font metrics,
        # not a hardcoded guess -- a fixed constant here (96, previously)
        # silently clipped the "Best: ..." line whenever the actual
        # rendered text turned out taller than whatever this machine's
        # SysFont metrics were when that number was picked. topPad/lineGap
        # below match exactly what _draw_text/_draw_text_popped actually
        # advance by (font height + 6), so this can never drift out of
        # sync with what's really drawn.
        topPad, lineGap, bottomPad = 12, 6, 14
        headerH, bodyH, smallH = (self._fontHeader.get_height(), self._fontBody.get_height(),
                                   self._fontSmall.get_height())
        panelHeight = topPad + headerH + lineGap + bodyH + lineGap + smallH + bottomPad

        panelRect = (10, y, self.width - 20, panelHeight)
        pygame.draw.rect(self.screen, PANEL, panelRect, border_radius=10)
        pygame.draw.rect(self.screen, PANEL_BORDER, panelRect, width=1, border_radius=10)
        self._draw_logo(self.width - 46, y + panelHeight // 2, scale=0.85)

        innerY = y + topPad
        parStr = f"  --  Par {par}" if par is not None else ""
        innerY = self._draw_text(f"{holeName} ({difficulty}){parStr}", innerY, self._fontHeader, ACCENT)
        minutes, seconds = divmod(int(elapsed), 60)
        innerY = self._draw_text_popped(f"Strokes: {strokes}      Time: {minutes}:{seconds:02d}", innerY,
                                         self._fontBody, FG, self._headerAnimStart)
        bestStr = f"Best: {bestStrokes} strokes / {bestTime:.1f}s" if bestStrokes is not None else "Best: --"
        self._draw_text(bestStr, innerY, self._fontSmall, DIM)
        return y + panelHeight + 14

    def _draw_power_meter(self, y):
        from robo_putt.ball import power_color   # local import: keeps hud_window importable standalone for quick checks
        power, predictedDistance = self._power
        # Ease the drawn fill toward the real target each frame instead of
        # snapping -- power_phase already calls refresh() every step while
        # a key is held, so this reads as a responsive-but-smoothed meter
        # rather than a rigid bar. The percentage text below stays exact
        # (uses `power`, not the eased value) so the number itself is never
        # behind what the player actually dialed in.
        self._displayedPower += (power - self._displayedPower) * 0.35
        barX, barW, barH = 20, self.width - 40, 28
        pygame.draw.rect(self.screen, BAR_EMPTY, (barX, y, barW, barH), border_radius=8)
        fillW = int(barW * self._displayedPower)
        if fillW > 0:
            r, g, b = power_color(self._displayedPower)
            fillColor = (int(r * 255), int(g * 255), int(b * 255))
            pygame.draw.rect(self.screen, fillColor, (barX, y, fillW, barH), border_radius=8)
            # A thin lighter strip along the top of the fill -- a cheap
            # glossy highlight so the bar doesn't read as a flat block.
            highlight = tuple(min(255, c + 45) for c in fillColor)
            pygame.draw.rect(self.screen, highlight, (barX + 3, y + 3, max(0, fillW - 6), 4), border_radius=2)
        pygame.draw.rect(self.screen, PANEL_BORDER, (barX, y, barW, barH), width=2, border_radius=8)
        y += barH + 8
        self._draw_text(f"POWER {int(power * 100)}%   ~{predictedDistance:.2f}m", y, self._fontBody, FG)

    def close(self):
        pygame.quit()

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
import os
import sys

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
        self._header = (holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime)

    def set_prompt(self, text):
        self._prompt = text

    def clear_prompt(self):
        self._prompt = None

    def set_power(self, power, predictedDistance):
        self._power = (power, predictedDistance)

    def clear_power(self):
        self._power = None

    def show_banner(self, text, color=FG):
        self._banner = (text, color)

    def clear_banner(self):
        self._banner = None

    def show_title(self, lines):
        """lines: list of (text, fontKind, color) tuples, fontKind one of
        'title'/'header'/'body'/'small'. Pass None to clear it (returns to
        showing the header/prompt/power state instead)."""
        self._titleLines = lines

    # --- drawing ---

    def pump(self):
        """Drain this window's event queue without a full redraw -- call
        this every simulation step (see camera.py's hud hook) so Windows
        never sees it go quiet for the several seconds a swing/walk
        animation can take between actual content changes."""
        pygame.event.pump()

    def refresh(self):
        """Full redraw -- call this whenever content actually changed
        (aim/power updates, a new hole, strokes incrementing, a banner)."""
        self.pump()
        self.screen.blit(self._bgGradient, (0, 0))
        if self._titleLines:
            self._draw_logo(self.width // 2, 34, scale=1.3)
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
                text, color = self._banner
                surf = self._fontTitle.render(text, True, color)
                rect = surf.get_rect(center=(self.width // 2, self.height - 60))
                self.screen.blit(surf, rect)
        pygame.display.flip()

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
        lineHeights = [self._font_for(kind).get_height() + 8 for _, kind, _ in self._titleLines]
        y = self.height // 2 - sum(lineHeights) // 2 + 20
        for (text, kind, color), lineHeight in zip(self._titleLines, lineHeights):
            font = self._font_for(kind)
            surf = font.render(text, True, color)
            rect = surf.get_rect(center=(self.width // 2, y + lineHeight // 2))
            self.screen.blit(surf, rect)
            y += lineHeight

    def _draw_text(self, text, y, font, color, x=20):
        surf = font.render(text, True, color)
        self.screen.blit(surf, (x, y))
        return y + font.get_height() + 6

    def _draw_header(self, y):
        holeName, difficulty, par, strokes, elapsed, bestStrokes, bestTime = self._header
        panelRect = (10, y, self.width - 20, 96)
        pygame.draw.rect(self.screen, PANEL, panelRect, border_radius=10)
        pygame.draw.rect(self.screen, PANEL_BORDER, panelRect, width=1, border_radius=10)
        self._draw_logo(self.width - 46, y + 48, scale=0.85)

        innerY = y + 12
        parStr = f"  --  Par {par}" if par is not None else ""
        innerY = self._draw_text(f"{holeName} ({difficulty}){parStr}", innerY, self._fontHeader, ACCENT)
        minutes, seconds = divmod(int(elapsed), 60)
        innerY = self._draw_text(f"Strokes: {strokes}      Time: {minutes}:{seconds:02d}", innerY,
                                  self._fontBody, FG)
        bestStr = f"Best: {bestStrokes} strokes / {bestTime:.1f}s" if bestStrokes is not None else "Best: --"
        self._draw_text(bestStr, innerY, self._fontSmall, DIM)
        return y + 96 + 14

    def _draw_power_meter(self, y):
        from robo_putt.ball import power_color   # local import: keeps hud_window importable standalone for quick checks
        power, predictedDistance = self._power
        barX, barW, barH = 20, self.width - 40, 28
        pygame.draw.rect(self.screen, BAR_EMPTY, (barX, y, barW, barH), border_radius=8)
        fillW = int(barW * power)
        if fillW > 0:
            r, g, b = power_color(power)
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

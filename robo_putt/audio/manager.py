"""Sound for Robo-Putt: short procedurally-synthesized SFX plus a looping
ambient pad (see generate.py -- these .wav files are generated once and
committed, not downloaded). AudioManager wraps pygame.mixer the same
best-effort way hud_window.py's window positioning and camera.py's debug-
camera calls already do elsewhere in this project: a missing/broken audio
device (or a headless test run under p.DIRECT, with no real display) must
never fail the game -- it just plays nothing.
"""
import os

import pygame

_ASSETS_DIR = os.path.join(os.path.dirname(__file__), "assets")

_SOUND_FILES = {
    "putt_impact": "putt_impact.wav",
    "swing_whoosh": "swing_whoosh.wav",
    "wall_bank": "wall_bank.wav",
    "sand_shuffle": "sand_shuffle.wav",
    "sink": "sink.wav",
    "give_up": "give_up.wav",
    "ui_confirm": "ui_confirm.wav",
    "round_complete": "round_complete.wav",
}
_AMBIENT_FILE = "ambient_loop.wav"
_AMBIENT_VOLUME = 0.35


class AudioManager:
    def __init__(self):
        self._enabled = True
        self._muted = False
        self._sounds = {}
        self._ambient = None
        self._ambientChannel = None
        try:
            pygame.mixer.init()
            for name, filename in _SOUND_FILES.items():
                self._sounds[name] = pygame.mixer.Sound(os.path.join(_ASSETS_DIR, filename))
            self._ambient = pygame.mixer.Sound(os.path.join(_ASSETS_DIR, _AMBIENT_FILE))
        except Exception:
            # No audio device, .wav files not yet generated, or any other
            # mixer hiccup -- sound is a nice-to-have, never worth failing
            # the game over, same as this project's other best-effort
            # integrations (see hud_window's window positioning).
            self._enabled = False

    def play(self, name):
        if not self._enabled or self._muted:
            return
        sound = self._sounds.get(name)
        if sound is not None:
            sound.play()

    def start_ambient(self):
        if not self._enabled or self._ambient is None:
            return
        self._ambient.set_volume(0.0 if self._muted else _AMBIENT_VOLUME)
        self._ambientChannel = self._ambient.play(loops=-1)

    def toggle_mute(self):
        """Returns the new muted state, so callers can show it in the HUD
        without keeping their own copy in sync."""
        self._muted = not self._muted
        if self._ambientChannel is not None:
            self._ambientChannel.set_volume(0.0 if self._muted else _AMBIENT_VOLUME)
        return self._muted

    def close(self):
        if self._enabled:
            try:
                pygame.mixer.quit()
            except Exception:
                pass

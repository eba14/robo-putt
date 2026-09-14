"""Robo-Putt's audio subsystem: AudioManager (manager.py) wraps
pygame.mixer around a set of short SFX and a looping ambient pad, all
procedurally synthesized once by generate.py -- see manager.py's own
docstring for why (no downloaded/licensed audio).

Re-exports AudioManager directly, so `from robo_putt.audio import
AudioManager` keeps working without needing to know it lives in
manager.py specifically.
"""
from robo_putt.audio.manager import AudioManager

__all__ = ["AudioManager"]

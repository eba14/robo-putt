"""Procedurally synthesizes Robo-Putt's sound effects and ambient loop into
robo_putt/audio/assets/*.wav -- no downloaded/licensed audio, the same
"generate once, commit the output" pattern as course/generate_textures.py's
grass images. Re-run this (`python -m robo_putt.audio.generate` from the
repo root, with the robotsim env active) only if a sound's synthesis
function changes below; the committed .wav files are what actually ships
and loads at runtime (see manager.py). Every noise-based sound uses a
fixed seed so re-running this script reproduces byte-identical output.
"""
import os
import wave

import numpy as np

_ASSETS_DIR = os.path.join(os.path.dirname(__file__), "assets")
SAMPLE_RATE = 44100


# --- small synthesis toolkit -------------------------------------------

def _t(duration):
    return np.linspace(0, duration, int(SAMPLE_RATE * duration), endpoint=False)


def _sine(freq, duration, phase=0.0):
    return np.sin(2 * np.pi * freq * _t(duration) + phase)


def _exp_decay(duration, tau):
    return np.exp(-_t(duration) / tau)


def _linear_env(duration, attack, release):
    n = int(SAMPLE_RATE * duration)
    attackN = max(1, min(n, int(attack * SAMPLE_RATE)))
    releaseN = max(1, min(n, int(release * SAMPLE_RATE)))
    env = np.ones(n)
    env[:attackN] = np.linspace(0, 1, attackN)
    env[-releaseN:] = np.linspace(1, 0, releaseN)
    return env


def _noise(duration, seed):
    rng = np.random.default_rng(seed)
    return rng.uniform(-1.0, 1.0, len(_t(duration)))


def _lowpass(x, alpha):
    """Simple one-pole exponential-moving-average lowpass -- enough to turn
    white noise into a soft "whoosh"/"shuffle" without needing scipy."""
    y = np.empty_like(x)
    y[0] = x[0]
    for i in range(1, len(x)):
        y[i] = alpha * x[i] + (1 - alpha) * y[i - 1]
    return y


def _bandpass_noise(duration, seed, lowAlpha, highAlpha):
    """A crude bandpass: lowpass first, then subtract a heavier lowpass of
    that (a one-pole highpass), leaving a mid-band "whoosh" texture."""
    noise = _noise(duration, seed)
    soft = _lowpass(noise, lowAlpha)
    return soft - _lowpass(soft, highAlpha)


def _normalize(x, peak=0.9):
    m = np.max(np.abs(x))
    if m < 1e-9:
        return x
    return x / m * peak


def _note(freq, duration, tau=0.12):
    return _sine(freq, duration) * _exp_decay(duration, tau=tau)


def _write_wav(path, samples):
    samples = np.clip(samples, -1.0, 1.0)
    ints = (samples * 32767).astype(np.int16)
    with wave.open(path, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(SAMPLE_RATE)
        f.writeframes(ints.tobytes())


# --- individual sounds --------------------------------------------------

def make_putt_impact():
    """A sharp, short click -- the putter face meeting the ball."""
    duration = 0.09
    tone = _sine(750, duration) * _exp_decay(duration, tau=0.018)
    click = _noise(duration, seed=1) * _exp_decay(duration, tau=0.006)
    return _normalize(tone * 0.7 + click * 0.5)


def make_swing_whoosh():
    """A brief mid-band noise swell for the backswing."""
    duration = 0.25
    shaped = _bandpass_noise(duration, seed=2, lowAlpha=0.06, highAlpha=0.02)
    env = _linear_env(duration, attack=0.06, release=0.17)
    return _normalize(shaped * env)


def make_wall_bank():
    """A lower, duller thud -- the ball banking off a wall."""
    duration = 0.12
    tone = _sine(140, duration) * _exp_decay(duration, tau=0.025)
    thump = _noise(duration, seed=3) * _exp_decay(duration, tau=0.01)
    return _normalize(tone * 0.8 + thump * 0.3)


def make_sand_shuffle():
    """A soft, muffled shuffle -- entering a sand trap."""
    duration = 0.15
    shaped = _lowpass(_noise(duration, seed=4), alpha=0.08)
    env = _linear_env(duration, attack=0.02, release=0.12)
    return _normalize(shaped * env * 0.6)


def make_sink():
    """An ascending three-note chime -- C5, E5, G5."""
    notes = [523.25, 659.25, 783.99]
    parts = [_note(f, 0.16) for f in notes]
    return _normalize(np.concatenate(parts))


def make_give_up():
    """A gentle two-note descent -- not punishing, just a soft close."""
    notes = [440.0, 349.23]
    parts = [_note(f, 0.22, tau=0.15) * 0.7 for f in notes]
    return _normalize(np.concatenate(parts))


def make_ui_confirm():
    """A short bright blip -- aim/power confirm."""
    duration = 0.06
    return _normalize(_sine(1200, duration) * _exp_decay(duration, tau=0.015))


def make_round_complete():
    """A bigger ascending flourish -- C5, E5, G5, C6."""
    notes = [523.25, 659.25, 783.99, 1046.50]
    parts = [_note(f, 0.13, tau=0.1) for f in notes]
    return _normalize(np.concatenate(parts))


def make_ambient_loop():
    """A soft, slow background pad, built to loop with zero click at the
    seam. Three sine layers at a 4:5:6 ratio (a major triad) above a
    fundamental f0, held for exactly 165/f0 seconds -- that duration is
    165 = 6*27.5 cycles of the *lowest* layer (4*f0) and, not
    coincidentally, an exact whole number of cycles of every layer at
    once (4x, 5x, 6x all divide evenly into it), so every layer's phase
    at the end matches its phase at the start exactly. A one-cycle
    amplitude swell (the lfo below) is built the same way -- one full
    sine period over the same duration -- so the whole mix, LFO included,
    tiles seamlessly when pygame loops the clip."""
    f0 = 27.5
    duration = 165 / f0  # exactly 6.0s
    layerFreqs = [4 * f0, 5 * f0, 6 * f0]
    layers = sum(_sine(f, duration) for f in layerFreqs) / len(layerFreqs)
    lfo = 0.7 + 0.3 * _sine(1 / duration, duration, phase=-np.pi / 2)
    return _normalize(layers * lfo, peak=0.35)


def generate_all():
    os.makedirs(_ASSETS_DIR, exist_ok=True)
    sounds = {
        "putt_impact.wav": make_putt_impact(),
        "swing_whoosh.wav": make_swing_whoosh(),
        "wall_bank.wav": make_wall_bank(),
        "sand_shuffle.wav": make_sand_shuffle(),
        "sink.wav": make_sink(),
        "give_up.wav": make_give_up(),
        "ui_confirm.wav": make_ui_confirm(),
        "round_complete.wav": make_round_complete(),
        "ambient_loop.wav": make_ambient_loop(),
    }
    for name, samples in sounds.items():
        path = os.path.join(_ASSETS_DIR, name)
        _write_wav(path, samples)
        print(f"wrote {name} ({len(samples) / SAMPLE_RATE:.2f}s)")


if __name__ == "__main__":
    generate_all()

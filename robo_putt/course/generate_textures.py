"""One-time asset generation: procedural grass textures for the ground
backdrop and fairway lanes in Robo-Putt.

Run once (`python -m robo_putt.course.generate_textures` from the repo
root) to (re)write assets/*.png -- these are committed as static files and
loaded at runtime via p.loadTexture(),
not regenerated on every game launch. No network/downloaded images: pure
numpy noise, layered and blurred into a mottled grass look, which is
enough to read as real turf instead of a flat, undifferentiated color or
(worse) the default checkerboard ground plane pybullet ships with.
"""
import numpy as np
from PIL import Image, ImageFilter

RNG = np.random.default_rng(7)


def _layered_noise(size, octaves):
    """Sum of progressively finer, progressively fainter noise layers
    (a cheap stand-in for real Perlin/simplex noise) -- gives mottled,
    natural-looking variation instead of uniform static."""
    total = np.zeros((size, size), dtype=np.float64)
    amplitude = 1.0
    for octave in octaves:
        cellSize, weight = octave
        cells = size // cellSize + 2
        coarse = RNG.random((cells, cells))
        layer = Image.fromarray((coarse * 255).astype(np.uint8)).resize(
            (size, size), Image.BICUBIC)
        total += (np.asarray(layer, dtype=np.float64) / 255.0) * weight
        amplitude += weight
    return total / amplitude


def make_grass_texture(path, size=512, base=(58, 108, 46), variation=34, clumpy=True):
    noise = _layered_noise(size, [(64, 1.0), (16, 0.6), (4, 0.3)])
    noise = (noise - noise.mean())  # center around 0 so it can darken or lighten

    rgb = np.empty((size, size, 3), dtype=np.float64)
    for channel in range(3):
        rgb[:, :, channel] = base[channel] + noise * variation

    if clumpy:
        # A handful of soft, irregular darker "clumps" -- rough patches,
        # not a repeating pattern -- for a less uniformly mowed look than
        # the fairway texture below.
        clumpMask = np.zeros((size, size), dtype=np.float64)
        for _ in range(14):
            cx, cy = RNG.integers(0, size, 2)
            r = RNG.integers(size // 14, size // 6)
            yy, xx = np.ogrid[:size, :size]
            dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
            clumpMask += np.clip(1.0 - dist / r, 0, 1) ** 2
        clumpMask = np.clip(clumpMask, 0, 1)
        rgb *= (1.0 - clumpMask[:, :, None] * 0.22)

    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    img = Image.fromarray(rgb, "RGB").filter(ImageFilter.GaussianBlur(radius=0.6))
    img.save(path)
    print(f"wrote {path}")


def make_fairway_texture(path, size=512, base=(70, 128, 54), variation=14):
    """Tighter, more regular noise (no big dark clumps) plus faint mowing
    stripes -- the tidy, freshly-mown look for the lane itself, distinct
    from the rougher backdrop texture."""
    noise = _layered_noise(size, [(32, 1.0), (6, 0.4)])
    noise = noise - noise.mean()

    stripeWidth = size // 10
    stripes = (((np.arange(size) // stripeWidth) % 2) * 2 - 1) * 6.0
    stripes = np.tile(stripes[np.newaxis, :], (size, 1))

    rgb = np.empty((size, size, 3), dtype=np.float64)
    for channel in range(3):
        rgb[:, :, channel] = base[channel] + noise * variation + stripes
    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    img = Image.fromarray(rgb, "RGB").filter(ImageFilter.GaussianBlur(radius=0.4))
    img.save(path)
    print(f"wrote {path}")


if __name__ == "__main__":
    import os
    assetsDir = os.path.join(os.path.dirname(__file__), "assets")
    os.makedirs(assetsDir, exist_ok=True)
    make_grass_texture(os.path.join(assetsDir, "rough_grass.png"))
    make_fairway_texture(os.path.join(assetsDir, "fairway_grass.png"))

/**
 * Procedural grass textures -- canvas-based, same "procedural, not
 * downloaded" stance as generate_textures.py's PIL/numpy noise, just
 * generated in-browser (same technique main.ts's makeSkyGradient already
 * uses for the sky, extended to 2D noise here) instead of offline. Two
 * variants, mirroring generate_textures.py's rough_grass.png (darker,
 * clumpier -- the always-present backdrop) vs fairway_grass.png (lighter,
 * mowing-striped -- each hole's lane).
 */
import * as THREE from 'three';

function mulberry32(seed: number) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function blotches(
  ctx: CanvasRenderingContext2D,
  rand: () => number,
  size: number,
  base: [number, number, number],
  variation: number,
  count: number,
  radiusRange: [number, number],
) {
  for (let i = 0; i < count; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = radiusRange[0] + rand() * (radiusRange[1] - radiusRange[0]);
    const delta = (rand() - 0.5) * variation * 2;
    const c: [number, number, number] = [
      Math.max(0, Math.min(255, base[0] + delta)),
      Math.max(0, Math.min(255, base[1] + delta)),
      Math.max(0, Math.min(255, base[2] + delta)),
    ];
    ctx.fillStyle = `rgba(${c[0]}, ${c[1]}, ${c[2]}, 0.3)`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** A soft blur pass via a second canvas (not self-drawing the same canvas
 * through a filter -- that's well-defined in some browsers and not others;
 * drawing a finished source canvas onto a fresh one with `ctx.filter` set
 * is the safe, standard way to blur canvas content). */
function blurred(source: HTMLCanvasElement, radiusPx: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = source.width;
  out.height = source.height;
  const ctx = out.getContext('2d')!;
  ctx.filter = `blur(${radiusPx}px)`;
  ctx.drawImage(source, 0, 0);
  return out;
}

function toTexture(canvas: HTMLCanvasElement, repeat: number): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(repeat, repeat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/** Rough -- a smooth, solid dark green (the user's explicit ask: no
 * visible spots/blotches, just a flat-read dark green backdrop). A very
 * low-contrast, heavily-blurred fine noise keeps it from looking like a
 * flat color swatch up close, but at any normal viewing distance it reads
 * as smooth, uniform dark green -- no discrete circles. */
export function makeRoughTexture(size = 512, repeat = 24): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const rand = mulberry32(7);
  // A richer, more saturated forest green than before -- still dark
  // relative to the fairway (real contrast between rough/fairway matters),
  // but with the green channel pulled well above red/blue instead of
  // sitting close to them, which read as a muddy/desaturated olive rather
  // than a "dark green golf-course rough" under this scene's brighter
  // lighting pass.
  const base: [number, number, number] = [28, 82, 38];

  ctx.fillStyle = `rgb(${base[0]}, ${base[1]}, ${base[2]})`;
  ctx.fillRect(0, 0, size, size);
  blotches(ctx, rand, size, base, 8, 260, [6, 16]);

  return toTexture(blurred(canvas, 4), repeat);
}

/** Fairway -- lighter, tighter/more regular noise, plus faint mowing
 * stripes -- the tidy, freshly-mown look, distinct from the rougher
 * backdrop. Matches generate_textures.py's make_fairway_texture. */
export function makeFairwayTexture(size = 512, repeat = 6): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const rand = mulberry32(11);
  const base: [number, number, number] = [82, 152, 64];

  ctx.fillStyle = `rgb(${base[0]}, ${base[1]}, ${base[2]})`;
  ctx.fillRect(0, 0, size, size);
  blotches(ctx, rand, size, base, 10, 700, [3, 9]);

  const stripeWidth = size / 10;
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 1) continue;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.fillRect(i * stripeWidth, 0, stripeWidth, size);
  }

  return toTexture(blurred(canvas, 0.8), repeat);
}

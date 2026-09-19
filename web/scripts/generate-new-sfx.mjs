// One-time procedural synthesis of the two SFX added on top of the
// original PyBullet-era set (see audio.ts's own comment) -- same
// "procedural, not downloaded" discipline the original robo_putt/audio/
// generate.py used, just written directly to WAV here instead of via a
// Python synthesis library. Run once with `node scripts/generate-new-sfx.mjs`;
// output is checked into public/audio/, this script is not needed at runtime.
import { writeFileSync } from 'node:fs';

const SAMPLE_RATE = 44100;

function writeWav(path, samples) {
  const numSamples = samples.length;
  const buffer = Buffer.alloc(44 + numSamples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 2, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  writeFileSync(path, buffer);
  console.log(`wrote ${path} (${(numSamples / SAMPLE_RATE).toFixed(2)}s)`);
}

function mulberry32(seed) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- robot_glide.wav: a soft electric-servo glide, matching input.ts's
// MOVE_DURATION (0.7s). Rewritten from a raw-sawtooth carrier (too buzzy
// per direct user feedback -- "don't like that SFX") to two detuned sine
// oscillators plus a quiet second harmonic -- a rounder, "hover/glide"
// tone with almost none of a sawtooth's full harsh harmonic series, a
// gentle pitch rise as it "gets going," and only a faint texture noise.
{
  const duration = 0.68;
  const n = Math.floor(duration * SAMPLE_RATE);
  const rand = mulberry32(19);
  const samples = new Float32Array(n);
  const baseFreq = 165;
  let phaseA = 0;
  let phaseB = 0;
  let phaseHarm = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const wobble = Math.sin(2 * Math.PI * 5.2 * t) * 3;
    const freq = baseFreq + wobble + t * 14; // a gentle rising pitch as it "gets going"
    phaseA += (2 * Math.PI * freq) / SAMPLE_RATE;
    phaseB += (2 * Math.PI * (freq * 1.008)) / SAMPLE_RATE; // slightly detuned -- a soft chorus, not a single thin tone
    phaseHarm += (2 * Math.PI * freq * 2) / SAMPLE_RATE;
    const tone = (Math.sin(phaseA) + Math.sin(phaseB)) * 0.5 * 0.45 + Math.sin(phaseHarm) * 0.08;
    const noise = (rand() * 2 - 1) * 0.015;
    const attack = Math.min(1, t / 0.09);
    const release = Math.min(1, (duration - t) / 0.16);
    const envelope = Math.min(attack, release);
    samples[i] = (tone + noise) * envelope * 0.55;
  }
  writeWav('public/audio/robot_glide.wav', samples);
}

// --- splash.wav: a quick low "plop" impact followed by a filtered noise
// burst that decays away -- the impact + spreading-water read.
{
  const duration = 0.55;
  const n = Math.floor(duration * SAMPLE_RATE);
  const rand = mulberry32(41);
  const samples = new Float32Array(n);
  let lp = 0; // simple one-pole low-pass state, tames the raw white noise into something less harsh
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const plop = Math.sin(2 * Math.PI * 160 * t) * Math.exp(-t * 28) * 0.7;
    const noiseRaw = rand() * 2 - 1;
    lp += (noiseRaw - lp) * 0.35;
    const noise = lp * Math.exp(-t * 7) * 0.6;
    samples[i] = plop + noise;
  }
  writeWav('public/audio/splash.wav', samples);
}

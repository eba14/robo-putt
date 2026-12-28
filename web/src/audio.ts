/**
 * Sound effects -- the actual .wav files this ports from
 * robo_putt/audio/generate.py's procedurally-synthesized output (not
 * downloaded; that discipline happened once, offline, in Python -- these
 * are the same bytes, recovered from git history after the Python source
 * was removed, not regenerated). Web Audio (not a pile of <audio>
 * elements) so one-shot SFX can overlap (a putt's impact and a wall bank
 * landing close together shouldn't cut each other off) and the ambient
 * loop/mute share one master gain node cleanly.
 *
 * Browsers block audio until a real user gesture -- `resume()` is called
 * from input.ts's title-screen Enter/Space handler, which already is one.
 */
// Root-absolute paths resolve against the actual domain root, not this
// app's own deployed base -- fine on a local dev server or a Pages site
// hosted at a domain's true root, but GitHub Pages' ordinary project
// sites (https://<user>.github.io/<repo>/) serve from a REAL subpath, so
// a hardcoded '/audio/...' 404s there even though the exact same file
// loads fine locally. import.meta.env.BASE_URL is Vite's own resolved
// `base` config (see vite.config.ts) -- already '/' in dev, so this is a
// no-op locally and only actually matters once deployed.
const BASE = import.meta.env.BASE_URL;
export const SOUND_URLS = {
  swingWhoosh: `${BASE}audio/swing_whoosh.wav`,
  puttImpact: `${BASE}audio/putt_impact.wav`,
  wallBank: `${BASE}audio/wall_bank.wav`,
  sandShuffle: `${BASE}audio/sand_shuffle.wav`,
  sink: `${BASE}audio/sink.wav`,
  giveUp: `${BASE}audio/give_up.wav`,
  uiConfirm: `${BASE}audio/ui_confirm.wav`,
  roundComplete: `${BASE}audio/round_complete.wav`,
  ambientLoop: `${BASE}audio/ambient_loop.wav`,
  // Two new clips (the other 9 above are the original PyBullet-era set,
  // recovered byte-for-byte from git history -- see this file's own
  // comment). These didn't exist before; synthesized fresh with the same
  // procedural, not-downloaded approach via scripts/generate-new-sfx.mjs.
  robotGlide: `${BASE}audio/robot_glide.wav`, // the between-strokes glide (input.ts's 'moving' phase) was silent before
  splash: `${BASE}audio/splash.wav`, // hole 8's water hazard ("Balancing Act", formerly "The Beam")
} as const;

export type SoundName = keyof typeof SOUND_URLS;

export class AudioManager {
  private ctx: AudioContext;
  private masterGain: GainNode;
  private buffers = new Map<SoundName, AudioBuffer>();
  private ambientSource: AudioBufferSourceNode | null = null;
  private muted = false;

  constructor() {
    this.ctx = new AudioContext();
    this.masterGain = this.ctx.createGain();
    this.masterGain.connect(this.ctx.destination);
  }

  /** Fetches + decodes every sound up front -- these are all small clips
   * (the ambient loop is the biggest, ~500KB), decoding them all before
   * the title screen's own load finishes is cheap enough not to be worth
   * lazy-loading per-sound. */
  async loadAll(): Promise<void> {
    await Promise.all(
      (Object.entries(SOUND_URLS) as [SoundName, string][]).map(async ([name, url]) => {
        const response = await fetch(url);
        const arrayBuffer = await response.arrayBuffer();
        const buffer = await this.ctx.decodeAudioData(arrayBuffer);
        this.buffers.set(name, buffer);
      }),
    );
  }

  /** Must be called from inside a real user-gesture handler (a keydown
   * listener counts) -- browsers start every AudioContext 'suspended'
   * until one unlocks it. */
  resume() {
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  play(name: SoundName, volume = 1) {
    const buffer = this.buffers.get(name);
    if (!buffer) return; // still loading, or loadAll hasn't been awaited yet -- silently skip, not worth blocking gameplay over
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    const gain = this.ctx.createGain();
    gain.gain.value = volume;
    source.connect(gain).connect(this.masterGain);
    source.start();
  }

  playAmbientLoop(volume = 0.22) {
    if (this.ambientSource) return; // already playing
    const buffer = this.buffers.get('ambientLoop');
    if (!buffer) return;
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = this.ctx.createGain();
    gain.gain.value = volume;
    source.connect(gain).connect(this.masterGain);
    source.start();
    this.ambientSource = source;
  }

  /** Matches game.py's `M` mute/unmute -- one master gain node means this
   * silences the ambient loop and every one-shot in flight together,
   * without needing to touch anything already scheduled to play. */
  toggleMute(): boolean {
    this.muted = !this.muted;
    this.masterGain.gain.value = this.muted ? 0 : 1;
    return this.muted;
  }

  get isMuted(): boolean {
    return this.muted;
  }
}

/**
 * A real DOM/CSS HUD -- what actually resolves the Python version's "two
 * separate windows" design constraint, for free: hud_window.py needed a
 * whole separate pygame window because PyBullet's debug text has no font
 * choice and drifts with the camera (see its module docstring). Here the
 * HUD is just DOM elements layered over the same canvas via CSS, so none
 * of that applies -- one window, real fonts, real CSS layout.
 */
import type { Color } from 'three';
import { type HoleBest, relativeParLabel } from './scores';
import type { Hole } from './course';

export class HudPanel {
  private panelEl: HTMLElement;
  private headerEl: HTMLElement;
  private promptEl: HTMLElement;
  private powerBarEl: HTMLElement;
  private powerFillEl: HTMLElement;
  private powerTextEl: HTMLElement;
  private precisionBarEl: HTMLElement;
  private precisionNeedleEl: HTMLElement;
  private precisionTextEl: HTMLElement;
  private bannerEl: HTMLElement;
  private startScreenEl: HTMLElement;
  private holeIntroEl: HTMLElement;
  private roundSummaryEl: HTMLElement;
  private muteIndicatorEl: HTMLElement;

  constructor(container: HTMLElement) {
    const panel = document.createElement('div');
    panel.id = 'hud-panel';
    container.appendChild(panel);
    this.panelEl = panel;

    this.headerEl = document.createElement('div');
    this.headerEl.className = 'hud-header';
    panel.appendChild(this.headerEl);

    this.promptEl = document.createElement('div');
    this.promptEl.className = 'hud-prompt';
    panel.appendChild(this.promptEl);

    this.powerBarEl = document.createElement('div');
    this.powerBarEl.className = 'hud-power-bar';
    this.powerFillEl = document.createElement('div');
    this.powerFillEl.className = 'hud-power-fill';
    this.powerBarEl.appendChild(this.powerFillEl);
    panel.appendChild(this.powerBarEl);

    this.powerTextEl = document.createElement('div');
    this.powerTextEl.className = 'hud-power-text';
    panel.appendChild(this.powerTextEl);

    // The precision/steadiness meter -- a sweeping needle over a bar with
    // four concentric green/yellow/red/black bands, shown between
    // confirming power and the actual swing. Direct user request: the old
    // aim+power flow always delivered exactly the direction/speed you
    // dialed in, which reads as predictable/easy once a player works out
    // one good line -- this adds one more real, timing-based skill check
    // before the putt actually fires, same spirit as a classic golf-game
    // swing meter. The bands themselves are a plain CSS gradient (set
    // directly in showPrecisionMeter) rather than separate overlay
    // elements per band -- there's no need for more than one DOM node to
    // paint four flat color stops.
    this.precisionBarEl = document.createElement('div');
    this.precisionBarEl.className = 'hud-precision-bar';
    this.precisionNeedleEl = document.createElement('div');
    this.precisionNeedleEl.className = 'hud-precision-needle';
    this.precisionBarEl.appendChild(this.precisionNeedleEl);
    panel.appendChild(this.precisionBarEl);

    this.precisionTextEl = document.createElement('div');
    this.precisionTextEl.className = 'hud-power-text';
    panel.appendChild(this.precisionTextEl);

    this.bannerEl = document.createElement('div');
    this.bannerEl.id = 'hud-banner';
    container.appendChild(this.bannerEl);

    this.startScreenEl = document.createElement('div');
    this.startScreenEl.id = 'start-screen';
    container.appendChild(this.startScreenEl);

    this.holeIntroEl = document.createElement('div');
    this.holeIntroEl.id = 'hole-intro';
    container.appendChild(this.holeIntroEl);

    this.roundSummaryEl = document.createElement('div');
    this.roundSummaryEl.id = 'round-summary';
    container.appendChild(this.roundSummaryEl);

    this.muteIndicatorEl = document.createElement('div');
    this.muteIndicatorEl.id = 'mute-indicator';
    container.appendChild(this.muteIndicatorEl);

    this.clearPower();
    this.clearBanner();
    this.hideStartScreen();
    this.hideHoleIntro();
    this.hideRoundSummary();
    this.setMuted(false);
  }

  /** Matches game.py's `M` mute/unmute -- a small always-present
   * indicator, same spirit as the camera-hint in main.ts, so the toggle
   * is discoverable without needing the title screen's controls list. */
  setMuted(muted: boolean) {
    this.muteIndicatorEl.textContent = muted ? 'Muted (M)' : 'Sound on (M)';
    this.muteIndicatorEl.classList.toggle('muted', muted);
  }

  /** M7's title screen -- shown once, before the round's timer/input do
   * anything at all (direct counterpart to game.py's wait_for_start).
   * Static content, no per-hole data needed. */
  showStartScreen() {
    this.panelEl.style.visibility = 'hidden';
    this.startScreenEl.innerHTML = `
      <div class="start-card">
        <div class="start-title">ROBO-PUTT</div>
        <div class="start-subtitle">10 holes, played by a real KUKA Iiwa robot arm</div>
        <div class="start-controls">
          <div><span class="start-key">&larr; &rarr;</span> Aim</div>
          <div><span class="start-key">&uarr; &darr;</span> Power</div>
          <div><span class="start-key">Enter / Space</span> Confirm</div>
          <div><span class="start-key">Backspace</span> Go back a step (power -> aim, precision -> power)</div>
          <div><span class="start-key">Drag / Scroll / Right-drag</span> Orbit / zoom / pan camera</div>
          <div><span class="start-key">M</span> Mute / unmute</div>
        </div>
        <div class="start-prompt">Press ENTER to start</div>
      </div>
    `;
    this.startScreenEl.style.visibility = 'visible';
  }

  hideStartScreen() {
    this.startScreenEl.style.visibility = 'hidden';
    this.panelEl.style.visibility = 'visible';
  }

  /** M7's per-hole intro card -- a brief pause before each hole's aim
   * phase actually goes live (direct counterpart to game.py's
   * show_hole_intro), so the player has a beat to read what's coming
   * instead of the course just appearing mid-thought. */
  showHoleIntro(holeNumber: number, totalHoles: number, name: string, par: number) {
    this.holeIntroEl.innerHTML = `
      <div class="hole-intro-card">
        <div class="hole-intro-number">Hole ${holeNumber} / ${totalHoles}</div>
        <div class="hole-intro-name">${name}</div>
        <div class="hole-intro-detail">Par ${par}</div>
      </div>
    `;
    this.holeIntroEl.style.visibility = 'visible';
  }

  hideHoleIntro() {
    this.holeIntroEl.style.visibility = 'hidden';
  }

  /** The end-of-round screen -- a real per-hole strokes breakdown + total
   * (not just a "Round complete!" banner that fades and leaves you
   * nowhere), plus the meaningful browser-game equivalent of an "exit":
   * there's no window to close, but there is a clear stopping point and a
   * way to play again without reloading the page. */
  showRoundSummary(holes: Hole[], strokes: number[]) {
    this.panelEl.style.visibility = 'hidden';
    const total = strokes.reduce((sum, s) => sum + s, 0);
    const totalPar = holes.reduce((sum, h) => sum + h.par, 0);
    const relativeToPar = total - totalPar;
    const relativeText = relativeToPar === 0 ? 'Even Par' : relativeToPar > 0 ? `+${relativeToPar}` : `${relativeToPar}`;

    const rows = holes
      .map((hole, i) => {
        const s = strokes[i] ?? 0;
        const diffText = relativeParLabel(s - hole.par);
        return `<div class="summary-row">
          <span class="summary-hole-name">${i + 1}. ${hole.name}</span>
          <span class="summary-hole-strokes">${s} <span class="summary-hole-diff">(${diffText})</span></span>
        </div>`;
      })
      .join('');

    this.roundSummaryEl.innerHTML = `
      <div class="summary-card">
        <div class="summary-title">Round Complete!</div>
        <div class="summary-total">${total} strokes <span class="summary-total-par">(${relativeText})</span></div>
        <div class="summary-rows">${rows}</div>
        <div class="start-prompt">Press ENTER to play again</div>
      </div>
    `;
    this.roundSummaryEl.style.visibility = 'visible';
  }

  hideRoundSummary() {
    this.roundSummaryEl.style.visibility = 'hidden';
    this.panelEl.style.visibility = 'visible';
  }

  setHeader(
    name: string,
    par: number,
    strokes: number,
    elapsedSeconds: number,
    best: HoleBest | null,
    roundScoreLabel: string,
  ) {
    const minutes = Math.floor(elapsedSeconds / 60);
    const seconds = Math.floor(elapsedSeconds % 60)
      .toString()
      .padStart(2, '0');
    const bestLine = best
      ? `Best: ${best.bestStrokes} strokes / ${best.bestTime.toFixed(1)}s`
      : 'Best: --';
    this.headerEl.innerHTML =
      `<div class="hud-title">${name} &ndash; Par ${par}</div>` +
      `<div class="hud-stats">Strokes: ${strokes}&nbsp;&nbsp;&nbsp;Time: ${minutes}:${seconds}</div>` +
      (roundScoreLabel ? `<div class="hud-round">${roundScoreLabel}</div>` : '') +
      `<div class="hud-best">${bestLine}</div>`;
  }

  setPrompt(text: string) {
    this.promptEl.textContent = text;
  }

  clearPrompt() {
    this.promptEl.textContent = '';
  }

  setPower(power: number, distance: number, color: Color) {
    this.powerBarEl.style.visibility = 'visible';
    this.powerTextEl.style.visibility = 'visible';
    this.powerFillEl.style.width = `${Math.round(power * 100)}%`;
    this.powerFillEl.style.backgroundColor = colorToCss(color);
    this.powerTextEl.textContent = `POWER ${Math.round(power * 100)}%   ~${distance.toFixed(2)}m`;
  }

  clearPower() {
    this.powerBarEl.style.visibility = 'hidden';
    this.powerTextEl.style.visibility = 'hidden';
  }

  /** `greenHalf`/`yellowHalf`/`redHalf` are all half-widths FROM the bar's
   * own center (0.5), same convention input.ts's PRECISION_*_HALF_WIDTH
   * constants use -- beyond `redHalf`, out to the bar's own edge, is the
   * black band. Drawn once per phase entry as a plain hard-stop CSS
   * gradient (symmetric both sides of center) -- the zones themselves
   * never move mid-sweep, only the needle does. */
  showPrecisionMeter(greenHalf: number, yellowHalf: number, redHalf: number) {
    this.precisionBarEl.style.visibility = 'visible';
    this.precisionTextEl.style.visibility = 'visible';
    const left = (half: number) => `${(0.5 - half) * 100}%`;
    const right = (half: number) => `${(0.5 + half) * 100}%`;
    const stops = [
      `#1a1a1a 0%`,
      `#1a1a1a ${left(redHalf)}`,
      `#dc2626 ${left(redHalf)}`,
      `#dc2626 ${left(yellowHalf)}`,
      `#facc15 ${left(yellowHalf)}`,
      `#facc15 ${left(greenHalf)}`,
      `#4ade80 ${left(greenHalf)}`,
      `#4ade80 ${right(greenHalf)}`,
      `#facc15 ${right(greenHalf)}`,
      `#facc15 ${right(yellowHalf)}`,
      `#dc2626 ${right(yellowHalf)}`,
      `#dc2626 ${right(redHalf)}`,
      `#1a1a1a ${right(redHalf)}`,
      `#1a1a1a 100%`,
    ];
    this.precisionBarEl.style.background = `linear-gradient(to right, ${stops.join(', ')})`;
    this.precisionTextEl.textContent = 'HOLD STEADY -- Enter/Space to lock the putter';
  }

  /** `needle` is the live sweep position, 0..1 across the bar. */
  setPrecisionNeedle(needle: number) {
    this.precisionNeedleEl.style.left = `${needle * 100}%`;
  }

  /** Shown for a brief beat right after the player locks (or the sweep
   * times out) -- reads as "here's what that lock actually did," not just
   * a silent cut straight to the swing animation. */
  showPrecisionResult(text: string, color: string) {
    this.precisionTextEl.textContent = text;
    this.precisionTextEl.style.color = color;
  }

  clearPrecisionMeter() {
    this.precisionBarEl.style.visibility = 'hidden';
    this.precisionTextEl.style.visibility = 'hidden';
    this.precisionTextEl.style.color = '';
  }

  showBanner(text: string, color: string) {
    this.bannerEl.textContent = text;
    this.bannerEl.style.color = color;
    this.bannerEl.style.visibility = 'visible';
  }

  clearBanner() {
    this.bannerEl.style.visibility = 'hidden';
  }
}

function colorToCss(color: Color): string {
  return `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`;
}


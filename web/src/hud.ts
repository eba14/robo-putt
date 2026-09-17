/**
 * A real DOM/CSS HUD -- what actually resolves the Python version's "two
 * separate windows" design constraint, for free: hud_window.py needed a
 * whole separate pygame window because PyBullet's debug text has no font
 * choice and drifts with the camera (see its module docstring). Here the
 * HUD is just DOM elements layered over the same canvas via CSS, so none
 * of that applies -- one window, real fonts, real CSS layout.
 */
import type { Color } from 'three';
import type { HoleBest } from './scores';

export class HudPanel {
  private headerEl: HTMLElement;
  private promptEl: HTMLElement;
  private powerBarEl: HTMLElement;
  private powerFillEl: HTMLElement;
  private powerTextEl: HTMLElement;
  private bannerEl: HTMLElement;

  constructor(container: HTMLElement) {
    const panel = document.createElement('div');
    panel.id = 'hud-panel';
    container.appendChild(panel);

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

    this.bannerEl = document.createElement('div');
    this.bannerEl.id = 'hud-banner';
    container.appendChild(this.bannerEl);

    this.clearPower();
    this.clearBanner();
  }

  setHeader(
    name: string,
    difficulty: string,
    par: number,
    strokes: number,
    elapsedSeconds: number,
    best: HoleBest | null,
  ) {
    const minutes = Math.floor(elapsedSeconds / 60);
    const seconds = Math.floor(elapsedSeconds % 60)
      .toString()
      .padStart(2, '0');
    const bestLine = best
      ? `Best: ${best.bestStrokes} strokes / ${best.bestTime.toFixed(1)}s`
      : 'Best: --';
    this.headerEl.innerHTML =
      `<div class="hud-title">${name} (${difficulty}) &ndash; Par ${par}</div>` +
      `<div>Strokes: ${strokes}&nbsp;&nbsp;&nbsp;Time: ${minutes}:${seconds}</div>` +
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

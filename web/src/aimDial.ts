/**
 * A draggable circular aim control, bottom-left corner -- direct user
 * request: stop defaulting the aim to point straight at the hole (a free
 * giveaway of the correct direction, especially on a bent hole), and give
 * the player a real 360-degree dial to choose their own heading instead
 * of only the incremental Left/Right arrow-key nudge. Purely a view onto
 * input.ts's own `aimOffset` -- this class owns no aim state itself, just
 * the DOM circle/handle and the pointer-drag math that turns a mouse/
 * touch position into an angle, via `onChange`. `setValue` is the reverse
 * direction: keeps the handle in sync when aimOffset changes some OTHER
 * way (the arrow keys, or the rate-limited base-turn easing).
 */
const DIAL_SIZE = 84; // px
const HANDLE_RADIUS = 30; // px, how far the handle sits from center

export class AimDial {
  private rootEl: HTMLElement;
  private handleEl: HTMLElement;
  private dragging = false;
  private value = 0; // radians, same convention as input.ts's aimOffset

  /** Fired with a new aimOffset value while the user is actively
   * dragging -- input.ts wires this straight into `this.aimOffset`. */
  onChange: ((value: number) => void) | null = null;

  constructor(container: HTMLElement) {
    const root = document.createElement('div');
    root.id = 'aim-dial';
    root.hidden = true;

    const ring = document.createElement('div');
    ring.className = 'aim-dial-ring';
    root.appendChild(ring);

    const center = document.createElement('div');
    center.className = 'aim-dial-center';
    root.appendChild(center);

    const handle = document.createElement('div');
    handle.className = 'aim-dial-handle';
    root.appendChild(handle);
    this.handleEl = handle;

    const label = document.createElement('div');
    label.className = 'aim-dial-label';
    label.textContent = 'AIM';
    root.appendChild(label);

    this.rootEl = root;
    container.appendChild(root);

    root.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      root.setPointerCapture(e.pointerId);
      this.updateFromPointer(e);
    });
    root.addEventListener('pointermove', (e) => {
      if (this.dragging) this.updateFromPointer(e);
    });
    const stopDrag = () => { this.dragging = false; };
    root.addEventListener('pointerup', stopDrag);
    root.addEventListener('pointercancel', stopDrag);

    this.render();
  }

  private updateFromPointer(e: PointerEvent) {
    const rect = this.rootEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    // Standard screen-to-math angle (Y inverted -- screen Y grows
    // downward, this dial's own angle convention grows counterclockwise
    // like everywhere else this codebase uses atan2 on a 2D ground
    // plane), so dragging fully around the ring sweeps a real, full
    // 360-degree range with no dead zone.
    const angle = Math.atan2(-(e.clientY - cy), e.clientX - cx);
    this.value = angle;
    this.render();
    this.onChange?.(this.value);
  }

  /** Syncs the handle's visual position to an externally-driven value
   * (arrow-key adjustment, or the rate-limited base-turn catching up) --
   * does NOT fire onChange itself, so callers never get an echo of their
   * own update. */
  setValue(value: number) {
    if (this.dragging) return; // the user's own drag is authoritative while it's happening
    this.value = value;
    this.render();
  }

  private render() {
    const hx = Math.cos(this.value) * HANDLE_RADIUS;
    const hy = -Math.sin(this.value) * HANDLE_RADIUS; // negated back to screen space
    this.handleEl.style.transform = `translate(${hx}px, ${hy}px)`;
  }

  show() { this.rootEl.hidden = false; }
  hide() { this.rootEl.hidden = true; this.dragging = false; }
}

export { DIAL_SIZE };

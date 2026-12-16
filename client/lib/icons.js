/**
 * `<orbit-icon>` — framework-free icon element backed by a shared SVG sprite.
 *
 * The local Node deployment serves the pinned sprite from `db.icons`; the
 * static build ships the same pins as `icons.svg` next to the shell. Resolving
 * the URL from `import.meta.url` keeps it valid under a GitHub Pages project
 * subpath. Light DOM, so the global stylesheet and `currentColor` keep working.
 *
 *   <orbit-icon name="phone"></orbit-icon>
 *   <orbit-icon name="chevron-right" size="16"></orbit-icon>
 *   <orbit-icon name="phone-filled" size="20"></orbit-icon>
 *   <orbit-icon name="camera" size="20" label="Take a photo"></orbit-icon>
 *
 * `name` is the symbol id: Tabler's own name for the outline set, plus a
 * `-filled` suffix for the filled variant.
 */

const SPRITE = new URL('../../icons.svg', import.meta.url).href;
const SVG_NS = 'http://www.w3.org/2000/svg';

export class OrbitIcon extends HTMLElement {
  static observedAttributes = ['name', 'size', 'label'];

  #svg = null;
  #use = null;

  connectedCallback() {
    this.#ensure();
    this.#apply();
  }

  attributeChangedCallback() {
    if (this.#svg) this.#apply();
  }

  #ensure() {
    if (this.#svg) return;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.setProperty('display', 'inline-block');
    svg.style.setProperty('vertical-align', 'middle');
    svg.style.setProperty('flex', 'none');

    const use = document.createElementNS(SVG_NS, 'use');
    svg.append(use);
    this.append(svg);

    this.#svg = svg;
    this.#use = use;
  }

  #apply() {
    const name = this.getAttribute('name');
    if (!name) {
      this.#use.removeAttribute('href');
      return;
    }
    this.#use.setAttribute('href', `${SPRITE}#${name}`);

    const raw = this.getAttribute('size') ?? '24';
    const size = Number.parseFloat(raw);
    const value = Number.isFinite(size) && size > 0 ? String(size) : '24';
    this.#svg.setAttribute('width', value);
    this.#svg.setAttribute('height', value);

    const label = this.getAttribute('label');
    if (label) {
      this.#svg.setAttribute('role', 'img');
      this.#svg.setAttribute('aria-label', label);
      this.#svg.removeAttribute('aria-hidden');
    } else {
      this.#svg.removeAttribute('role');
      this.#svg.removeAttribute('aria-label');
      this.#svg.setAttribute('aria-hidden', 'true');
    }
  }
}

if (!customElements.get('orbit-icon')) customElements.define('orbit-icon', OrbitIcon);

export default OrbitIcon;

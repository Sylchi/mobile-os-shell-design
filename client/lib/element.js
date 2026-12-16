/**
 * The only framework glue in the client.
 *
 * Lit renders light DOM (`createRenderRoot` returns `this`), so the global
 * stylesheet, `currentColor`, and the existing selectors keep working. Elements
 * are plain classes with `static properties` — no decorators, no build step.
 */
import { LitElement, html, svg, nothing, noChange } from 'lit';

export { LitElement, html, svg, nothing, noChange };
export { repeat } from 'lit/directives/repeat.js';
export { when } from 'lit/directives/when.js';
export { choose } from 'lit/directives/choose.js';
export { classMap } from 'lit/directives/class-map.js';
export { styleMap } from 'lit/directives/style-map.js';
export { live } from 'lit/directives/live.js';
export { ifDefined } from 'lit/directives/if-defined.js';
export { guard } from 'lit/directives/guard.js';
export { ref, createRef } from 'lit/directives/ref.js';

/**
 * Base element with explicit cleanup. Anything registered here runs once on
 * disconnect, which keeps timers, bus streams and store subscriptions honest.
 */
export class OrbitElement extends LitElement {
  #disposers = [];

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    this.onConnected?.();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.onDisconnected?.();
    for (const dispose of this.#disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // A disposed resource must never block the rest of the teardown.
      }
    }
  }

  /** Register a teardown callback. */
  onCleanup(dispose) {
    if (typeof dispose === 'function') this.#disposers.push(dispose);
    return dispose;
  }

  /** Re-render whenever a nanostores atom changes. */
  subscribeStore(store) {
    const unsubscribe = store.subscribe(() => this.requestUpdate());
    this.onCleanup(unsubscribe);
    return unsubscribe;
  }

  /** `addEventListener` with automatic removal on disconnect. */
  on(target, type, listener, options) {
    target.addEventListener(type, listener, options);
    this.onCleanup(() => target.removeEventListener(type, listener, options));
  }
}

/** Define an element once, even if the module is imported twice. */
export function define(tag, ctor) {
  if (!customElements.get(tag)) customElements.define(tag, ctor);
  return ctor;
}

/** Join class names, dropping falsy entries. */
export function cx(...values) {
  return values.filter(Boolean).join(' ');
}

/**
 * On-demand happy-dom globals for the few client-render tests that live inside an otherwise
 * Node-environment suite (host tests need Node's `fetch`/`URL`/`import.meta.url`, which happy-dom's
 * full environment would override). `setupDom` injects only DOM globals — never fetch/URL/Response —
 * and `teardownDom` restores the previous globals so host tests stay pure Node.
 */
import { Window } from 'happy-dom'

const DOM_GLOBALS = [
  'document', 'window', 'navigator', 'location', 'history', 'screen',
  'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'HTMLDivElement', 'HTMLSpanElement',
  'HTMLAnchorElement', 'HTMLStyleElement', 'HTMLTemplateElement', 'HTMLFormElement', 'HTMLSelectElement',
  'HTMLTextAreaElement', 'HTMLLabelElement', 'HTMLUListElement', 'HTMLLIElement', 'HTMLParagraphElement',
  'Element', 'Node', 'Text', 'Comment', 'DocumentFragment', 'ShadowRoot', 'SVGElement', 'Image',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent', 'InputEvent',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'CSSStyleSheet', 'DOMParser',
  'XMLSerializer', 'NodeFilter', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  'matchMedia', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'scrollTo', 'scroll',
] as const

const BIND_TO_WINDOW = new Set<string>([
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'scrollTo', 'scroll',
])

let activeWindow: Window | undefined
const saved = new Map<string, { had: boolean; value: unknown }>()

export function setupDom(): void {
  if (activeWindow) return
  const window = new Window({ url: 'http://localhost/' })
  const g = globalThis as unknown as Record<string, unknown>
  const w = window as unknown as Record<string, unknown>
  for (const key of DOM_GLOBALS) {
    if (!(key in w)) continue
    saved.set(key, { had: key in g, value: g[key] })
    const value = w[key]
    const resolved = BIND_TO_WINDOW.has(key) && typeof value === 'function'
      ? (value as (...args: unknown[]) => unknown).bind(window)
      : value
    Object.defineProperty(g, key, { value: resolved, configurable: true, writable: true })
  }
  activeWindow = window
}

export function teardownDom(): void {
  if (!activeWindow) return
  const g = globalThis as unknown as Record<string, unknown>
  for (const [key, prev] of saved) {
    if (prev.had) Object.defineProperty(g, key, { value: prev.value, configurable: true, writable: true })
    else delete g[key]
  }
  saved.clear()
  void activeWindow.happyDOM?.close?.()
  activeWindow = undefined
}

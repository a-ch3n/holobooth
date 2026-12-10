/**
 * brand.js — the HoloBooth logo: a thin chrome card outline with a
 * four-point sparkle, as an inline SVG with its own gradient id each time
 * (several logos on one page would otherwise share, and break, one id).
 *
 * In the page, an element with data-hb-logo is filled on load:
 *   data-hb-logo="stacked"     mark above the HOLOBOOTH wordmark
 *   data-hb-logo="horizontal"  mark beside the wordmark
 *   data-hb-logo="mark"        the mark alone
 *   data-hb-logo="card"        the card outline without the sparkle (the
 *                              pay screen's "tap here" graphic)
 * plus optional data-variant="graphite" (solid, for light backgrounds) and
 * data-stroke="14" (a heavier line for marks under 32px tall).
 *
 * Decorative only: no app state, no logic.
 */

const STOPS = [
  [0, '#FFFFFF'], [0.24, '#D3D9E2'], [0.48, '#5E6673'], [0.5, '#14171C'],
  [0.62, '#8F99A8'], [0.82, '#F4F7FA'], [1, '#9AA4B2'],
];
const SPARKLE = 'M85 92 L91 109 L108 115 L91 121 L85 138 L79 121 L62 115 L79 109 Z';
let seq = 0;

/**
 * The mark as an SVG string.
 * @param {object} [o]
 * @param {'chrome'|'graphite'} [o.variant]
 * @param {number} [o.strokeWidth]  5 by default; ~14 for marks under 32px tall
 * @param {boolean} [o.sparkle]
 * @param {string|null} [o.label]   accessible name; null = decorative
 */
export function logoMark({ variant = 'chrome', strokeWidth = 5, sparkle = true, label = 'HoloBooth' } = {}) {
  const id = `hb-chrome-${++seq}`;
  const paint = variant === 'graphite' ? '#2A2F37' : `url(#${id})`;
  const inset = Math.max(5, strokeWidth / 2);             // keep a heavy stroke inside the box
  const defs = variant === 'graphite' ? '' : `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${
    STOPS.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('')}</linearGradient></defs>`;
  const a11y = label ? `role="img" aria-label="${label}"` : 'aria-hidden="true" focusable="false"';
  return `<svg viewBox="0 0 170 230" ${a11y}>${defs}`
    + `<rect x="${inset}" y="${inset}" width="${170 - 2 * inset}" height="${230 - 2 * inset}" rx="14" fill="none" stroke="${paint}" stroke-width="${strokeWidth}"/>`
    + (sparkle ? `<path d="${SPARKLE}" fill="${paint}"/>` : '')
    + '</svg>';
}

/** Mark + wordmark. */
export function logoLockup({ layout = 'horizontal', variant = 'chrome', strokeWidth } = {}) {
  return `<span class="hb-logo ${layout}" role="img" aria-label="HoloBooth">`
    + logoMark({ variant, strokeWidth, label: null })
    + '<span class="hb-wordmark" aria-hidden="true">HOLOBOOTH</span></span>';
}

/** Fills every [data-hb-logo] element under root. */
export function mountLogos(root = document) {
  for (const el of root.querySelectorAll('[data-hb-logo]')) {
    const kind = el.dataset.hbLogo;
    const variant = el.dataset.variant === 'graphite' ? 'graphite' : 'chrome';
    const strokeWidth = Number(el.dataset.stroke) || undefined;
    el.innerHTML = kind === 'stacked' || kind === 'horizontal'
      ? logoLockup({ layout: kind, variant, strokeWidth })
      : logoMark({ variant, strokeWidth, sparkle: kind !== 'card', label: el.hasAttribute('aria-hidden') ? null : 'HoloBooth' });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => mountLogos());
  else mountLogos();
}

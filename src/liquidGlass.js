// Liquid glass: the edge of a glass surface bends what is behind it, like a lens.
// We draw one displacement map (neutral in the middle, pushing inward near the rim),
// put it in an SVG filter, and let floating surfaces use it as a backdrop filter.
// Only Chromium can use an SVG filter as a backdrop filter; elsewhere the frosted glass stays.

function makeMap(size = 256, rim = 0.2, radius = 0.32) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  const r = radius * size; const band = rim * size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // Distance to the edge of a rounded rectangle, and the direction to its middle.
      const px = x + 0.5; const py = y + 0.5;
      const qx = Math.max(r - px, 0, px - (size - r)); const qy = Math.max(r - py, 0, py - (size - r));
      const inCorner = qx > 0 && qy > 0;
      const d = inCorner ? r - Math.hypot(qx, qy) : Math.min(px, py, size - px, size - py);
      let dx = 0; let dy = 0;
      if (d < band && d > -1) {
        const t = 1 - Math.max(0, d) / band; // 1 at the rim, 0 inside
        const k = t * t * (3 - 2 * t);        // smooth lens curve
        let nx; let ny;
        if (inCorner) { const l = Math.hypot(qx, qy) || 1; nx = (px < size / 2 ? qx : -qx) / l; ny = (py < size / 2 ? qy : -qy) / l; }
        else {
          const m = Math.min(px, py, size - px, size - py);
          nx = m === px ? 1 : m === size - px ? -1 : 0; ny = m === py ? 1 : m === size - py ? -1 : 0;
        }
        dx = nx * k; dy = ny * k;
      }
      const i = (y * size + x) * 4;
      img.data[i] = 128 + dx * 127; img.data[i + 1] = 128 + dy * 127; img.data[i + 2] = 128; img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c.toDataURL();
}

function installShine() {
  // The shine follows the scroll, so glass seems to catch light as things move. One cheap CSS variable.
  let queued = false;
  let y = 0;
  const set = () => { queued = false; document.documentElement.style.setProperty('--shine', ((y / 900) % 1).toFixed(3)); };
  window.addEventListener('scroll', (e) => {
    const t = e.target;
    y = t === document || t === document.documentElement ? window.scrollY : (t.scrollTop || 0);
    if (!queued) { queued = true; requestAnimationFrame(set); }
  }, { passive: true, capture: true });
  set();
}

export function installLiquidGlass() {
  if (typeof document === 'undefined' || document.getElementById('lg-defs')) return;
  installShine();
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  const chromium = brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/.test(b.brand));
  if (!chromium) return; // Safari and Firefox keep the frosted glass
  const map = makeMap();
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('id', 'lg-defs'); svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
  const filter = (id) => `
    <filter id="${id}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feImage href="${map}" x="0" y="0" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
      <feDisplacementMap in="SourceGraphic" in2="map" scale="46" xChannelSelector="R" yChannelSelector="G"/>
    </filter>`;
  svg.innerHTML = filter('lg');
  document.body.appendChild(svg);
  document.documentElement.classList.add('lg-on');
}

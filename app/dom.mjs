// dom.mjs — tiny DOM and formatting helpers shared by the interface modules.

export const $ = id => document.getElementById(id);
export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const num = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d).replace(/^-(?=[0.]*$)/, "").replace("-", "−") : "—");
export const deg3 = v => `${String(Math.round(((v % 360) + 360) % 360) % 360).padStart(3, "0")}°`;
export const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Write HTML only when it changed, so hover, focus and scroll survive the 5 Hz panel refresh. */
export function setHTML(el, html) {
  if (el.__html === html) return false;
  el.innerHTML = html;
  el.__html = html;
  return true;
}
export function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

/** Match a canvas' backing store to its CSS size; returns {w, h, dpr} in CSS px, or null while it has no size. */
export function fitCanvas(canvas) {
  const r = canvas.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  return { w: r.width, h: r.height, dpr };
}

/** Pressed state for a group of buttons that share a data attribute. */
export function pressOne(attr, value) {
  for (const b of document.querySelectorAll(`button[data-${attr}]`)) b.setAttribute("aria-pressed", String(b.dataset[attr] === String(value)));
}

let toastTimer = 0;
export function toast(text) {
  const t = $("toast");
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

export function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

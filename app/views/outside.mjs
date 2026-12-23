// outside.mjs — the 3D tab: cameras, and the bridge with its live chart and radar monitors.

import { $, deg3, num, pressOne, setHTML } from "../dom.mjs";

const CAMERAS = ["bridge", "chase", "orbit", "top"];
const LENS_SHIFT = 0.34;              // lifts the horizon above the console, which covers the lower third
const MONITOR_NM = 3;

export function createOutside(model, { chart, radar, openView }) {
  let camera = "chase", scene = null, loading = null, chartT = 0, textT = 0, fromBridge = false;

  for (const b of document.querySelectorAll("button[data-cam]")) b.addEventListener("click", () => setCamera(b.dataset.cam));
  model.on("load", () => { scene?.dispose(); scene = null; loading = null; });

  function setCamera(cam) {
    camera = CAMERAS.includes(cam) ? cam : "chase";
    pressOne("cam", camera);
    $("bridge").hidden = camera !== "bridge";
    scene?.setCamera(camera); scene?.setViewShift(camera === "bridge" ? LENS_SHIFT : 0);
    $("scene-canvas").dispatchEvent(new CustomEvent("camerachange", { bubbles: true }));
  }

  async function open() {
    const { sim } = model;
    try {
      const { createView3D } = await import("./scene/scene3d.mjs");
      if (sim !== model.sim || scene) return;
      scene = createView3D($("scene-canvas"), { world: sim.world, ice: sim.ice, chart: model.chart });
      setCamera(camera);
      $("scene-msg").hidden = true;
    } catch (e) { fail(e); }
  }
  function fail(e) {
    console.error(e);
    $("scene-msg").textContent = "The 3D view needs WebGL, and this browser did not provide it. The chart and the radar show the same voyage.";
    $("scene-msg").hidden = false;
    scene = null; loading = Promise.resolve();
  }

  function render(now) {
    if (!scene) { loading ??= open(); return; }
    try { scene.render(model.state); } catch (e) { fail(e); return; }
    if (camera !== "bridge") return;
    radar.render($("mini-radar"), now);
    if (now - chartT > 250) { chartT = now; chart.mini($("mini-chart"), MONITOR_NM); }
    if (now - textT > 200) { textT = now; conning(); }
  }

  function conning() {
    const s = model.state, { ship, polaris: p } = s;
    const rows = [["Heading", deg3(ship.hdg)], ["Speed", `${num(ship.stw)} kn`], ["Order", `${num(ship.vOrder)} kn`], ["RIO", num(p.rio)], ["Ice", `${s.iceOwn.egg.ctText === "0" ? "none" : `${s.iceOwn.egg.ctText}/10`}`], ["Visibility", `${num(s.env.visNm)} nm`]];
    setHTML($("conning"), rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(""));
  }

  // A monitor opens its full view, and the way back stays on screen.
  const leave = view => { fromBridge = true; openView(view); };
  $("mon-chart").addEventListener("click", () => { leave("chart"); requestAnimationFrame(() => chart.follow(MONITOR_NM)); });
  $("mon-radar").addEventListener("click", () => leave("radar"));
  $("to-bridge").addEventListener("click", () => { openView("3d"); setCamera("bridge"); });

  return {
    render, setCamera, get camera() { return camera; },
    viewChanged(view) { if (view === "3d") fromBridge = false; $("to-bridge").hidden = !fromBridge; }
  };
}

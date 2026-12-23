// help.mjs — text of the help sheet.

export const HELP = `<div class="sheet-head"><h2 id="help-title">How to read this</h2><button type="button" class="close" aria-label="Close">×</button></div>
<div class="sheet-body help-body">
  <div><h3>The question</h3><p>A cargo ship follows a passage plan through Arctic ice. Every ten seconds an autonomous navigator asks what the ice is, what this ship may do in it, and whether the way ahead is open. The order at the top right is its answer.</p></div>
  <div><h3>From ice to risk</h3><p>The oval is the Egg Code of ice charts: total ice in tenths, then each stage of ice from oldest to youngest, its share, its code and its floe size. POLARIS multiplies each share by a risk value for the ship’s ice class and adds them up. At zero or above the ship may operate normally. Below zero a polar-class ship slows down, and below −10 she needs special consideration. Weaker ships need it as soon as the sum is negative.</p></div>
  <div><h3>The strip</h3><p>The whole voyage is sailed ahead of time and drawn along the bottom. Drag it to go anywhere. The marks above it are alarms, route changes and holds. The magenta line is the ordered speed; the dark line is what the ice let her make.</p></div>
  <div><h3>Keys</h3><p class="keys"><kbd>Space</kbd><span>Play or pause</span><kbd>, .</kbd><span>Slower, faster</span><kbd>← →</kbd><span>One minute, with the strip focused (Shift: ten)</span><kbd>C R V B</kbd><span>Chart, radar, 3D, bridge</span><kbd>S</kbd><span>Choose a scenario</span><kbd>T</kbd><span>Go to the trigger</span><kbd>L</kbd><span>Day, dusk, night</span></p></div>
  <div><h3>What it is not</h3><p>The sound, its ice and its ships are invented, and the ice, radar and ship models are illustrative. The POLARIS tables, Egg Code and Polar Code checks follow the published texts. Do not navigate by it.</p></div>
</div>`;

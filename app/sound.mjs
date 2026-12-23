// sound.mjs — audible bridge alarms while the clock runs: three beeps for a new alarm, one for a new caution.

export function createSound(model) {
  let on = false, ctx = null, known = new Set();
  const keys = s => new Set(s.alarms.map(a => `${a.code}|${a.level}`));

  function beep(freq, n) {
    for (let k = 0; k < n; k++) {
      const t0 = ctx.currentTime + k * 0.22, o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "square"; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.06, t0 + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.15);
      o.connect(g).connect(ctx.destination); o.start(t0); o.stop(t0 + 0.16);
    }
  }
  model.on("state", ({ jump }) => {
    const now = keys(model.state);
    if (on && !jump) {                       // alarms skipped over by a jump stay silent
      const fresh = model.state.alarms.filter(a => !known.has(`${a.code}|${a.level}`));
      if (fresh.some(a => a.level === "ALARM")) beep(880, 3); else if (fresh.some(a => a.level === "CAUTION")) beep(660, 1);
    }
    known = now;
  });
  model.on("load", () => { known = keys(model.state); });

  return {
    /** Switch sound on or off (needs a user gesture); returns the new setting. */
    toggle() {
      on = !on;
      try { ctx ??= new (window.AudioContext || window.webkitAudioContext)(); ctx.resume(); if (on) beep(660, 1); } catch { on = false; }
      return on;
    }
  };
}

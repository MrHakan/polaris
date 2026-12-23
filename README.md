# Polaris

A polar navigation simulator for the browser. A cargo ship sails 34 nautical miles through Arctic ice, across 80° N,
with an autonomous navigator on the bridge that decides how fast and which way, and shows why.

![The ice chart: the ship has gone round a tongue of old ice](docs/images/chart.jpg)

It is built around three things:

- **The order.** One sentence says what the ship should do now, why, and what comes next. Alarms sit directly below it.
- **The ice as a sum.** The Egg Code of the ice around the ship, the sea surface in tenths, and each ice type times its
  POLARIS risk value, adding up to the RIO. Below it, the same ice for eleven other ice classes. Press one to sail it.
- **The voyage strip.** The whole passage is sailed ahead of time in the background and drawn along the bottom: risk,
  speed, ice, and every alarm and change of route. Drag it to go anywhere at once.

![On the bridge, following the icebreaker](docs/images/bridge.jpg)

The same voyage can be seen on an ice chart, on an ice radar, and in 3D from the bridge, where the chart and radar run
on the console. The screen has the day, dusk and night brightness of a real ECDIS.

> Polaris Sound, its ice and its ships are invented. **Not for navigation.**

## Run it

There is nothing to install and nothing to build: plain ES modules, no dependencies, no network requests.

```bash
npm start          # http://127.0.0.1:8765 (needs python3; any static file server will do)
```

```bash
npm test           # Node 20 or newer, about 30 s
```

```bash
npm run batch      # every scenario → out/all_scenarios.{md,csv}; add row numbers to run only those: npm run batch 8 14
```

| Key | | Key | |
|---|---|---|---|
| `Space` | play, pause | `S` | choose a scenario |
| `,` `.` | slower, faster | `T` | go to the trigger |
| `C` `R` `V` `B` | chart, radar, 3D, bridge | `L` | day, dusk, night |
| `←` `→` | one minute, on the strip (`Shift`: ten) | `?` | help |

The address always points at what is on screen: `?sc=8&class=PC7&t=9000&tab=3d&cam=bridge`. *Copy link to this moment*
in the log includes the time, and works for scenarios you build yourself.

## What is simulated

**Ice.** Concentration, stage of development, floe size and ridging on a 0.2 nm grid, drifting with wind and current.
Onshore wind closes the pack, raises pressure and builds ridges, and can stop the ship. Offshore wind opens leads that
freeze over again. Each ice regime gets its Egg Code automatically, and the codes change as the ice does.

**Risk.** POLARIS (IMO MSC.1/Circ.1519): the RIO from Table 1.3, or from Table 1.4 once decay is confirmed, the
conservative columns when the visibility is too poor to confirm the ice types, and the speed limits of Table 1.2.

**Icebergs.** From growlers to very large bergs. They drift, run aground, calve and break up. Ice that nobody has
reported stays unknown to the navigator until its radar tracks it or the lookout sees it.

**Sensors.** X- and S-band radar with sea clutter, snow, antenna icing and target tracking. Gyro error near the pole,
and the switch to a GNSS compass at 80° N that the Polar Code asks for.

**The navigator.** Sixteen rules every ten seconds: assess the ice, look half an hour ahead, set a speed that still stops
short of a growler, plan a way round with A\*, hold when there is none, and call an icebreaker and follow in her channel.
Every command is logged with the number of its rule. The full reasoning at the trigger is kept under *Checks*.

There are 28 prepared scenarios, from a growler in fog to a storm that shuts the route, and a form to combine your own.

## How it is put together

```
index.html
app/            the interface
  main.mjs        starts and wires everything
  model.mjs       one scenario, one live simulation, one recorded voyage, one clock
  recorder*.mjs   records the voyage in a worker
  order.mjs       state → plain sentences
  panels.mjs  strip.mjs  scenarios.mjs  report.mjs  egg.mjs  sound.mjs  help.mjs
  views/          chart, radar, 3D and bridge
  css/            tokens.css holds the design language and its three palettes
sim/            the simulation: no DOM, no clock, seeded, runs in Node, page and worker alike
  engine.mjs      one-second ticks, snapshot and restore
  rules.mjs       the navigator, one function per rule
  ice.mjs  bergs.mjs  ship.mjs  radar.mjs  escort.mjs  planner.mjs  route.mjs  events.mjs …
  tables.mjs      every published table, with its source
data/           the sound (chart.json) and the scenarios
test/  tools/  docs/SPEC.md
```

Going back in time does not re-run the voyage. The recorder keeps a full snapshot every five minutes, and any moment is
the nearest snapshot plus a few minutes of simulation. Both runs are deterministic, so they agree to the last bit; the
tests check that. [docs/SPEC.md](docs/SPEC.md) describes the interfaces, the state and the rules.

## Assumptions

Exact, from the published texts: POLARIS Tables 1.1 to 1.4, Egg Code stage and form codes, IIP iceberg size classes,
Overland spray-icing classes, the gyro speed-error formula, and the Polar Code chapter 9 requirements.

Illustrative, and worth checking before you draw conclusions from them:

- **Area.** Depth grows with distance from land, with three added banks and no tide. Safety depth is the 8.5 m draft plus
  1.5 m under the keel.
- **Ice drift.** About 2 % of the wind speed, 28° to its right, plus the current; slower in compact ice.
- **Deformation.** Concentration follows the divergence of the drift. Beyond 10/10, new ice rafts first and the rest
  becomes ridges. Pressure is slight, moderate or severe at convergence rates of 0.03, 0.07 and 0.15 per hour in ice of
  9.5/10 or more.
- **New ice** covers sheltered leads at 0.035 per hour and degree below freezing, less where the pack is open.
- **Ice regimes** fade into each other over 1.2 nm. The flaw lead has a sharper edge and fast ice a sharp one.
- **Speed in ice.** `15 · exp(−k · h)` knots, where `h` is an equivalent thickness from concentration, floe size and
  ridges, and `k` gives 3 kn at the capability of the ice class. Each pressure level takes 22 %. Below 0.5 kn for 30 s
  the ship is beset.
- **Safe speed** lets the ship stop inside the range at which a growler is certain to be seen: 30 s to react plus a crash
  stop of 0.0038 nm per knot squared, shorter in ice.
- **Radar** ranges, clutter and detection probabilities, and iceberg stand-off distances (0.25 to 1.5 nm), are typical
  values, not those of a set or an operator's manual.
- **Icebreaker.** PC2, 16 kn in open water, 15 min to get under way, escort at up to 8 kn with a 0.4 nm gap. A fresh
  channel keeps 45 % of its ice and closes at 0.3 per hour, faster under pressure.

These numbers live in [sim/tables.mjs](sim/tables.mjs) and [sim/constants.mjs](sim/constants.mjs).

The typeface is [B612](https://github.com/polarsys/b612), drawn for cockpit displays (SIL Open Font License, included).

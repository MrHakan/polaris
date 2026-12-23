// index.mjs — public API of the simulation core. Views, tools and tests import from here.

export { createSim } from "./engine.mjs";
export { fmtClock, parseStart } from "./clock.mjs";
export { describeTrigger, loadScenarios, normalizeScenario, normalizeTrigger, TRIGGER_TYPES } from "./scenario.mjs";
export { attainableSpeed, gyroSpeedError, safeSpeedFor, stoppingDistance, visualRange } from "./performance.mjs";
export { fmtLat, fmtLon } from "./world.mjs";
export { ICE_CLASSES } from "./tables.mjs";
export * from "./constants.mjs";

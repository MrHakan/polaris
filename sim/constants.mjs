// constants.mjs — the engine's own tuning parameters (not from a standard; see README "Assumptions").
// Tables that do come from a standard live in tables.mjs.

export const RULE_PERIOD_S = 10;
export const END_S = 9 * 3600;            // hard stop, 9 h after the start (15:00 UTC)

// Look-ahead and routing
export const LOOKAHEAD_MIN = 30;          // look-ahead run (min) along the active route
export const LOOKAHEAD_MIN_NM = 2.5;      // … but at least this far
export const APPROACH_NM = 1.0;           // slow down this far before an elevated-risk regime
export const ARRIVAL_NM = 0.3;
export const OWN_REGIME_NM = 0.5;         // radius of the "ice regime encountered" around the ship
export const REPLAN_COOLDOWN_S = 60;
export const HOLD_RETRY_S = 120;
export const HOLD_BEFORE_NM = 0.8;        // stop this far before an obstruction when no route exists
export const ESCAPE_NM = 0.6;             // blocked cells this close to the ship never trap the planner
export const BERG_UNCERT_NM = 0.1;

// Ship handling
export const REACTION_S = 30;             // detection → engine order
export const STOP_K = 0.0038;             // crash-stop distance, nm per kn², open water (≈ 0.55 nm at 12 kn)

// Sensors and information
export const HEADING_DISC_DEG = 1.5;
export const ICE_CHART_MAX_AGE_H = 12;

// Icebreaker escort (POLARIS 1.6)
export const IB_FOLLOW_NM = 0.4;          // gap the escorted ship keeps behind the icebreaker
export const IB_MEET_NM = 0.5;            // "on scene" distance
export const IB_ESCORT_MAX_KN = 8;
export const IB_REPLAN_S = 120;
export const CHANNEL_F0 = 0.45;           // fraction of the ice left in a fresh channel
export const CHANNEL_CLOSE_PER_H = 0.3;   // channel closing per hour without pressure, + 1.5/h per pressure level
export const CHANNEL_HALFW_NM = 0.08;     // the ship uses channel ice within this distance of the channel line
export const ESCORT_RELEASE_S = 300;      // released after the unescorted route has been clear this long

// journal.mjs — command log, alarms, one-per-episode messages and the T_sim decision trace.

export function log(ctx, rule, level, text) {
  const { S } = ctx;
  S.log.push({ t: S.t, clock: ctx.clock(S.t), rule, level, text });
}

/** Log a message once per episode; `endEpisode` re-arms it. Returns true when it was logged. */
export function once(ctx, key, rule, level, text) {
  if (ctx.S.episodes.has(key)) return false;
  ctx.S.episodes.add(key);
  log(ctx, rule, level, text);
  return true;
}
export const endEpisode = (ctx, key) => ctx.S.episodes.delete(key);

export function setAlarm(ctx, code, level, text, rule) {
  const { S } = ctx;
  const a = S.alarms.get(code);
  if (a && a.level === level && a.text === text) return;
  if (!a || a.level !== level) log(ctx, rule, level, `${level}: ${text}`);
  S.alarms.set(code, { ...a, level, code, text, t: a?.t ?? S.t, rule });
}

export function clearAlarm(ctx, code, rule, text) {
  if (!ctx.S.alarms.has(code)) return;
  ctx.S.alarms.delete(code);
  if (text) log(ctx, rule, "INFO", text);
}

/** One row of the rule trace recorded in the cycle at T_sim: [#, rule, input, result, branch]. */
export function trace(ctx, rule, input, result, branch) {
  const { S } = ctx;
  if (S.tracing) S.tracing.push([S.tracing.length + 1, rule, input, result, branch]);
}

/** Defaults for the operational plan; saved per-phase values (including zero) win. */
export const DEFAULT_SCHEDULE_TARGET_REST_MINUTES = 20;

type RestSettings = {
  schedulePolicy?: { waitStrategy?: unknown } | null;
  scheduleMinimumRestMinutes?: number | null;
  schedulePreferredRestMinutes?: number | null;
};
type PhaseRestRule = {
  groupMinimumRestMinutes?: number | null;
  finalMinimumRestMinutes?: number | null;
  groupPreferredRestMinutes?: number | null;
  finalPreferredRestMinutes?: number | null;
};

/** Existing saved plans are not silently migrated; new plans default to balanced. */
export function resolveScheduleWaitStrategy(settings: RestSettings): "balanced" | "legacy" {
  if (!settings.schedulePolicy) return "balanced";
  return settings.schedulePolicy.waitStrategy === "balanced" ? "balanced" : "legacy";
}

export function resolveOperationalRest(
  settings: RestSettings,
  rule: PhaseRestRule,
  phase: "group" | "final",
  waitStrategy = resolveScheduleWaitStrategy(settings),
) {
  const minimum = Math.max(0, Number(
    (phase === "group" ? rule.groupMinimumRestMinutes : rule.finalMinimumRestMinutes)
      ?? settings.scheduleMinimumRestMinutes ?? 0,
  ));
  const preferred = Math.max(minimum, Number(
    (phase === "group" ? rule.groupPreferredRestMinutes : rule.finalPreferredRestMinutes)
      ?? settings.schedulePreferredRestMinutes ?? (waitStrategy === "balanced" ? 0 : DEFAULT_SCHEDULE_TARGET_REST_MINUTES),
  ));
  return { minimum, preferred };
}

/** Keep the historical strict fallback in existing plans; new plans may lend gaps. */
export function operationalReservationMode(
  value: unknown,
  existingPlan: boolean,
): "strict" | "flexible" {
  return value === "strict" || value === "flexible"
    ? value : existingPlan ? "strict" : "flexible";
}

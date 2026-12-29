import { expect, it } from "vitest";
import { operationalReservationMode, resolveOperationalRest } from "./TournamentDayScheduleDefaults";

it("uses a soft 20-minute default for the operational plan", () => {
  expect(resolveOperationalRest({}, {}, "group")).toEqual({ minimum: 0, preferred: 20 });
  expect(resolveOperationalRest({}, {}, "final")).toEqual({ minimum: 0, preferred: 20 });
});
it("preserves explicit zero, existing per-phase rules and stronger minimums", () => {
  const settings = { scheduleMinimumRestMinutes: 5, schedulePreferredRestMinutes: 12 };
  const rule = {
    groupMinimumRestMinutes: 0, groupPreferredRestMinutes: 0,
    finalMinimumRestMinutes: 35, finalPreferredRestMinutes: 20,
  };
  expect(resolveOperationalRest(settings, rule, "group")).toEqual({ minimum: 0, preferred: 0 });
  expect(resolveOperationalRest(settings, rule, "final")).toEqual({ minimum: 35, preferred: 35 });
  expect(resolveOperationalRest(settings, {}, "group")).toEqual({ minimum: 5, preferred: 12 });
});
it("defaults new plans to flexible but preserves existing explicit and implicit reservations", () => {
  expect(operationalReservationMode(undefined, false)).toBe("flexible");
  expect(operationalReservationMode(undefined, true)).toBe("strict");
  expect(operationalReservationMode("strict", false)).toBe("strict");
  expect(operationalReservationMode("flexible", true)).toBe("flexible");
});

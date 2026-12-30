import { expect, it } from "vitest";
import { generateGlobalTournamentSchedule, type GlobalScheduleUnit } from "./global-schedule";

const base = {
  dailyStart: "09:00",
  dailyEnd: "18:00",
  courtCount: 3,
  defaultMatchMinutes: 30,
  minimumRestSlots: 1,
  preferredRestSlots: 2,
};

function standard(id: string, categoryId: string, participants: string[], extra: Partial<GlobalScheduleUnit> = {}): GlobalScheduleUnit {
  return { id, categoryId, categoryName: categoryId, kind: "standard", date: "2026-11-15", stage: "group", participants, durationMinutes: 30, ...extra };
}

it("mixes Standard categories when courts are available", () => {
  const result = generateGlobalTournamentSchedule({ settings: base, units: [
    standard("a1", "+40", ["p1", "p2"]),
    standard("a2", "+40", ["p3", "p4"]),
    standard("b1", "+50", ["p5", "p6"]),
  ]});
  expect(result.complete).toBe(true);
  const first = result.assignments.filter((row) => row.startAt === result.assignments[0]!.startAt);
  expect(new Set(first.map((row) => row.categoryId)).size).toBeGreaterThan(1);
});

it("treats minimum rest as hard", () => {
  const result = generateGlobalTournamentSchedule({ settings: { ...base, courtCount: 2 }, units: [
    standard("a1", "A", ["p1", "p2"]),
    standard("a2", "A", ["p1", "p3"]),
  ]});
  const first = result.assignments.find((row) => row.unitId === "a1")!;
  const second = result.assignments.find((row) => row.unitId === "a2")!;
  expect(second.startAt - first.endAt).toBeGreaterThanOrEqual(30 * 60_000);
});

it("prevents overlapping matches for the same participant even with zero minimum rest", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      courtCount: 2,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
    },
    units: [
      standard("a1", "A", ["p1", "p2"]),
      standard("a2", "A", ["p1", "p3"]),
    ],
  });

  const first = result.assignments.find((row) => row.unitId === "a1")!;
  const second = result.assignments.find((row) => row.unitId === "a2")!;

  expect(
    first.startAt < second.endAt &&
    second.startAt < first.endAt,
  ).toBe(false);

  expect(second.startAt).toBe(first.endAt);
});

it("reserves recovery time after dependencies for a provisional knockout round", () => {
  const result = generateGlobalTournamentSchedule({
    settings: { ...base, courtCount: 2 },
    units: [
      standard("g1", "A", ["p1", "p2"]),
      standard("g2", "A", ["p3", "p4"]),
      standard("semi", "A", [], {
        stage: "playoff",
        dependencyIds: ["g1", "g2"],
        dependencyRestSlots: 1,
      }),
    ],
  });

  const groupsEnd = Math.max(
    ...result.assignments
      .filter((row) => row.unitId === "g1" || row.unitId === "g2")
      .map((row) => row.endAt),
  );
  const semi = result.assignments.find((row) => row.unitId === "semi")!;

  expect(semi.startAt - groupsEnd).toBeGreaterThanOrEqual(30 * 60_000);
});

it("honors category start times and one-minute scheduling precision", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "18:00",
      dailyEnd: "20:00",
      courtCount: 2,
      defaultMatchMinutes: 13,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
      stepMinutes: 1,
    },
    units: [
      standard("male-1", "M50", [], {
        notBefore: "18:15",
        durationMinutes: 13,
      }),
      standard("male-2", "M50", [], {
        notBefore: "18:15",
        durationMinutes: 13,
        dependencyIds: ["male-1"],
      }),
      standard("female-1", "F50", [], {
        notBefore: "18:40",
        durationMinutes: 13,
      }),
    ],
  });

  const male1 = result.assignments.find((row) => row.unitId === "male-1")!;
  const male2 = result.assignments.find((row) => row.unitId === "male-2")!;
  const female1 = result.assignments.find((row) => row.unitId === "female-1")!;

  expect(male1.startAt).toBe(new Date("2026-11-15T18:15:00").getTime());
  expect(male2.startAt).toBe(new Date("2026-11-15T18:28:00").getTime());
  expect(female1.startAt).toBe(new Date("2026-11-15T18:40:00").getTime());
});

it("enforces dailyEnd", () => {
  const result = generateGlobalTournamentSchedule({ settings: { ...base, dailyEnd: "09:30", courtCount: 1 }, units: [
    standard("a1", "A", ["p1", "p2"]),
    standard("a2", "A", ["p3", "p4"]),
  ]});
  expect(result.complete).toBe(false);
  expect(result.unscheduledUnitIds).toHaveLength(1);
  expect(result.conflicts.some((row) => row.code === "SCHEDULE_EXCEEDS_DAILY_END")).toBe(true);
});

it("keeps a Team encounter on one court and rubbers sequential", () => {
  const team: GlobalScheduleUnit = {
    id: "team-1", categoryId: "+40", kind: "team", date: "2026-11-15", stage: "group", participants: ["a", "b", "c", "d"], durationMinutes: 0,
    rubbers: [
      { id: "md", label: "MD", durationMinutes: 20 },
      { id: "wd", label: "WD", durationMinutes: 20 },
      { id: "ms", label: "MS", durationMinutes: 20 },
      { id: "ws", label: "WS", durationMinutes: 20 },
      { id: "xd", label: "XD", durationMinutes: 20, conditional: true },
    ],
  };
  const result = generateGlobalTournamentSchedule({ settings: base, units: [team] });
  const row = result.assignments[0]!;
  expect(row.rubbers).toHaveLength(5);
  expect(row.rubbers.every((rubber, index) => index === 0 || rubber.startAt === row.rubbers[index - 1]!.endAt)).toBe(true);
  expect(row.endAt - row.startAt).toBe(100 * 60_000);
});

it("allows independent Team encounters simultaneously", () => {
  const unit = (id: string, categoryId: string, participants: string[]): GlobalScheduleUnit => ({
    id, categoryId, kind: "team", date: "2026-11-15", stage: "group", participants, durationMinutes: 0,
    rubbers: [{ id: `${id}-1`, label: "MD", durationMinutes: 20 }, { id: `${id}-2`, label: "WD", durationMinutes: 20 }],
  });
  const result = generateGlobalTournamentSchedule({ settings: base, units: [unit("t1", "A", ["a","b"]), unit("t2", "B", ["c","d"])] });
  expect(result.assignments[0]!.startAt).toBe(result.assignments[1]!.startAt);
  expect(result.assignments[0]!.court).not.toBe(result.assignments[1]!.court);
});

it("does not schedule leg 2 before every leg 1 unit in the same barrier", () => {
  const result = generateGlobalTournamentSchedule({ settings: { ...base, courtCount: 2 }, units: [
    standard("l1a", "A", ["1","2"], { barrierKey: "A:G1", legNumber: 1 }),
    standard("l1b", "A", ["3","4"], { barrierKey: "A:G1", legNumber: 1 }),
    standard("l2a", "A", ["1","3"], { barrierKey: "A:G1", legNumber: 2 }),
  ]});
  const l2 = result.assignments.find((row) => row.unitId === "l2a")!;
  const leg1End = Math.max(...result.assignments.filter((row) => row.unitId.startsWith("l1")).map((row) => row.endAt));
  expect(l2.startAt).toBeGreaterThanOrEqual(leg1End);
});

it("uses effective match duration for rest slots", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      courtCount: 2,
      defaultMatchMinutes: 30,
      minimumRestSlots: 1,
      preferredRestSlots: 1,
    },
    units: [
      standard("short", "A", ["p1", "p2"], { durationMinutes: 20 }),
      standard("long", "B", ["p1", "p3"], {
        durationMinutes: 40,
        dependencyIds: ["short"],
      }),
    ],
  });

  const first = result.assignments.find((row) => row.unitId === "short")!;
  const second = result.assignments.find((row) => row.unitId === "long")!;
  expect(second.startAt - first.endAt).toBeGreaterThanOrEqual(40 * 60_000);
});

it("uses another ready category to buy preferred rest when both can start in the same wave", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      courtCount: 1,
      minimumRestSlots: 0,
      preferredRestSlots: 1,
    },
    units: [
      standard("a1", "A", ["p1", "p2"], { durationMinutes: 30, priority: -1 }),
      standard("a2", "A", ["p1", "p3"], { durationMinutes: 30, dependencyIds: ["a1"], priority: -1 }),
      standard("b1", "B", ["p4", "p5"], { durationMinutes: 30, notBefore: "09:30", priority: -2 }),
    ],
  });

  const a1 = result.assignments.find((row) => row.unitId === "a1")!;
  const b1 = result.assignments.find((row) => row.unitId === "b1")!;
  const a2 = result.assignments.find((row) => row.unitId === "a2")!;
  expect(b1.startAt).toBe(a1.endAt);
  expect(a2.startAt).toBe(b1.endAt);
});

it("does not idle a legal earlier slot only to chase preferred rest", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      courtCount: 1,
      minimumRestSlots: 0,
      preferredRestSlots: 1,
    },
    units: [
      standard("r1", "A", ["p1", "p2"], { durationMinutes: 30 }),
      standard("r2", "A", ["p1", "p3"], { durationMinutes: 30, dependencyIds: ["r1"] }),
    ],
  });
  const first = result.assignments.find((row) => row.unitId === "r1")!;
  const second = result.assignments.find((row) => row.unitId === "r2")!;
  expect(second.startAt).toBe(first.endAt);
});

it("honors a phase-specific hard end before the global daily end", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "09:00",
      dailyEnd: "12:00",
      courtCount: 1,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
    },
    units: [
      standard("p1", "A", ["a", "b"], { durationMinutes: 20, notAfter: "09:30" }),
      standard("p2", "A", ["c", "d"], { durationMinutes: 20, notAfter: "09:30", dependencyIds: ["p1"] }),
    ],
  });

  expect(result.assignments.some((row) => row.unitId === "p1")).toBe(true);
  expect(result.assignments.some((row) => row.unitId === "p2")).toBe(false);
  expect(result.unscheduledUnitIds).toContain("p2");
});

it("scopes exclusive courts to their operational day", () => {
  const dayOne = standard("exclusive-day-1", "A", ["a", "b"], {
    date: "2026-11-15",
    exclusiveCourts: [2],
  });
  const dayTwo = standard("allowed-day-2", "B", ["c", "d"], {
    date: "2026-11-16",
    allowedCourts: [2],
  });
  const result = generateGlobalTournamentSchedule({
    settings: { ...base, courtCount: 2 },
    units: [dayOne, dayTwo],
  });
  expect(result.assignments.find((row) => row.unitId === "exclusive-day-1")!.court).toBe(2);
  expect(result.assignments.find((row) => row.unitId === "allowed-day-2")!.court).toBe(2);
});

it("keeps continuity without leaving earlier courts idle", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      courtCount: 4,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
    },
    units: [
      standard("a1", "A", ["a1", "a2"], { continuityKey: "block:A", maxConcurrentCourts: 2, priority: -1 }),
      standard("a2", "A", ["a3", "a4"], { continuityKey: "block:A", maxConcurrentCourts: 2, priority: -1 }),
      standard("a3", "A", ["a5", "a6"], { continuityKey: "block:A", maxConcurrentCourts: 2, priority: -1 }),
      standard("b1", "B", ["b1", "b2"], { continuityKey: "block:B", maxConcurrentCourts: 2, priority: -2 }),
      standard("b2", "B", ["b3", "b4"], { continuityKey: "block:B", maxConcurrentCourts: 2, priority: -2 }),
      standard("c1", "C", ["c1", "c2"], { continuityKey: "block:C", maxConcurrentCourts: 2, priority: -3 }),
      standard("c2", "C", ["c3", "c4"], { continuityKey: "block:C", maxConcurrentCourts: 2, priority: -3 }),
    ],
  });

  const firstStart = Math.min(...result.assignments.map((row) => row.startAt));
  const firstWave = result.assignments.filter((row) => row.startAt === firstStart);
  expect(firstWave).toHaveLength(4);
  expect(firstWave.filter((row) => row.categoryId === "A")).toHaveLength(2);
  expect(firstWave.filter((row) => row.categoryId === "B")).toHaveLength(2);
  expect(firstWave.filter((row) => row.categoryId === "C")).toHaveLength(0);
  expect(result.assignments.find((row) => row.unitId === "a3")!.startAt).toBeGreaterThan(firstStart);
  expect(result.complete).toBe(true);
});

it("supports explicit hard and target rest in minutes across categories", () => {
  const result = generateGlobalTournamentSchedule({
    settings: { ...base, courtCount: 1, minimumRestSlots: 0, preferredRestSlots: 0 },
    units: [
      standard("a1", "A", ["shared", "a"], { durationMinutes: 20, minimumRestMinutes: 0, preferredRestMinutes: 25, priority: -1 }),
      standard("b1", "B", ["b", "c"], { durationMinutes: 15, notBefore: "09:20", priority: -2 }),
      standard("a2", "A", ["shared", "d"], { durationMinutes: 20, minimumRestMinutes: 0, preferredRestMinutes: 25, dependencyIds: ["a1"], priority: -1 }),
    ],
  });
  const first = result.assignments.find((row) => row.unitId === "a1")!;
  const filler = result.assignments.find((row) => row.unitId === "b1")!;
  const second = result.assignments.find((row) => row.unitId === "a2")!;
  expect(filler.startAt).toBe(first.endAt);
  expect(second.startAt).toBe(filler.endAt);
});

it("releases courts from a short anchored category to the next queue item", () => {
  const result = generateGlobalTournamentSchedule({
    settings: { ...base, dailyStart: "09:00", dailyEnd: "12:00", courtCount: 4, minimumRestSlots: 0, preferredRestSlots: 0 },
    units: [
      standard("a1", "A", ["a1","a2"], { durationMinutes: 30, notBefore: "09:00", maxConcurrentCourts: 2, priority: -1, continuityKey: "A" }),
      standard("a2", "A", ["a3","a4"], { durationMinutes: 30, notBefore: "09:00", maxConcurrentCourts: 2, priority: -1, continuityKey: "A" }),
      standard("a3", "A", ["a5","a6"], { durationMinutes: 30, notBefore: "09:00", maxConcurrentCourts: 2, priority: -1, continuityKey: "A" }),
      standard("b1", "B", ["b1","b2"], { durationMinutes: 15, notBefore: "09:00", maxConcurrentCourts: 2, priority: -2, continuityKey: "B" }),
      standard("b2", "B", ["b3","b4"], { durationMinutes: 15, notBefore: "09:00", maxConcurrentCourts: 2, priority: -2, continuityKey: "B" }),
      standard("c1", "C", ["c1","c2"], { durationMinutes: 20, notBefore: "09:00", maxConcurrentCourts: 2, priority: -3, continuityKey: "C" }),
      standard("c2", "C", ["c3","c4"], { durationMinutes: 20, notBefore: "09:00", maxConcurrentCourts: 2, priority: -3, continuityKey: "C" }),
    ],
  });
  const atNine = result.assignments.filter((row) => row.startAt === new Date("2026-11-15T09:00:00").getTime());
  expect(atNine.filter((row) => row.categoryId === "A")).toHaveLength(2);
  expect(atNine.filter((row) => row.categoryId === "B")).toHaveLength(2);
  const cStart = Math.min(...result.assignments.filter((row) => row.categoryId === "C").map((row) => row.startAt));
  expect(cStart).toBe(new Date("2026-11-15T09:15:00").getTime());
});

it("keeps a strict reserved court idle instead of leaking it to the next category", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "09:00",
      dailyEnd: "11:00",
      courtCount: 4,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
    },
    units: [
      standard("a1", "A", ["shared", "a"], {
        durationMinutes: 15,
        minimumRestMinutes: 15,
        preferredRestMinutes: 15,
        reservationKey: "A",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 1,
        maxConcurrentCourts: 2,
      }),
      standard("a2", "A", ["shared", "b"], {
        durationMinutes: 15,
        minimumRestMinutes: 15,
        preferredRestMinutes: 15,
        reservationKey: "A",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 1,
        maxConcurrentCourts: 2,
      }),
      standard("b1", "B", ["b1", "b2"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("b2", "B", ["b3", "b4"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("b3", "B", ["b5", "b6"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("b4", "B", ["b7", "b8"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("c1", "C", ["c1", "c2"], {
        durationMinutes: 15,
        reservationKey: "C",
        reservationMode: "strict",
        reservedCourts: 4,
        reservationBlock: 2,
        reservationOrder: 3,
        maxConcurrentCourts: 4,
      }),
    ],
  });

  const c = result.assignments.find((row) => row.unitId === "c1")!;
  expect(c.startAt).toBeGreaterThanOrEqual(
    new Date("2026-11-15T09:30:00").getTime(),
  );
});

it("releases a finished strict reservation progressively to the next queue item", () => {
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "09:00",
      dailyEnd: "11:00",
      courtCount: 4,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
    },
    units: [
      standard("a1", "A", ["a1", "a2"], {
        durationMinutes: 30,
        reservationKey: "A",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 1,
        maxConcurrentCourts: 2,
      }),
      standard("a2", "A", ["a3", "a4"], {
        durationMinutes: 30,
        reservationKey: "A",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 1,
        maxConcurrentCourts: 2,
      }),
      standard("a3", "A", ["a5", "a6"], {
        durationMinutes: 30,
        reservationKey: "A",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 1,
        maxConcurrentCourts: 2,
      }),
      standard("b1", "B", ["b1", "b2"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("b2", "B", ["b3", "b4"], {
        durationMinutes: 15,
        reservationKey: "B",
        reservationMode: "strict",
        reservedCourts: 2,
        reservationBlock: 1,
        reservationOrder: 2,
        maxConcurrentCourts: 2,
      }),
      standard("c1", "C", ["c1", "c2"], {
        durationMinutes: 15,
        reservationKey: "C",
        reservationMode: "strict",
        reservedCourts: 4,
        reservationBlock: 2,
        reservationOrder: 3,
        maxConcurrentCourts: 4,
      }),
      standard("c2", "C", ["c3", "c4"], {
        durationMinutes: 15,
        reservationKey: "C",
        reservationMode: "strict",
        reservedCourts: 4,
        reservationBlock: 2,
        reservationOrder: 3,
        maxConcurrentCourts: 4,
      }),
    ],
  });

  const cStart = Math.min(
    ...result.assignments
      .filter((row) => row.categoryId === "C")
      .map((row) => row.startAt),
  );
  expect(cStart).toBe(new Date("2026-11-15T09:15:00").getTime());
  expect(
    result.assignments.filter(
      (row) => row.categoryId === "C" && row.startAt === cStart,
    ),
  ).toHaveLength(2);
});

it("handles a national-sized strict-reservation plan with event-driven search", () => {
  const units: GlobalScheduleUnit[] = [];
  const date = "2026-11-27";
  const categoryCount = 12;
  const matchesPerCategory = 18;

  for (let categoryIndex = 0; categoryIndex < categoryCount; categoryIndex += 1) {
    const categoryId = `stress-${categoryIndex + 1}`;
    const block = Math.floor(categoryIndex / 2) + 1;

    for (let matchIndex = 0; matchIndex < matchesPerCategory; matchIndex += 1) {
      units.push(
        standard(
          `${categoryId}-m${matchIndex + 1}`,
          categoryId,
          [
            `${categoryId}-p${matchIndex * 2 + 1}`,
            `${categoryId}-p${matchIndex * 2 + 2}`,
          ],
          {
            date,
            durationMinutes: 15,
            notBefore: "08:00",
            minimumRestMinutes: 0,
            preferredRestMinutes: 0,
            maxConcurrentCourts: 2,
            reservationKey: `manual:group:${categoryId}`,
            reservationMode: "strict",
            reservedCourts: 2,
            reservationBlock: block,
            reservationOrder: categoryIndex + 1,
            priority: -(categoryIndex + 1),
          },
        ),
      );
    }
  }

  const startedAt = Date.now();
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "08:00",
      dailyEnd: "22:30",
      courtCount: 4,
      defaultMatchMinutes: 15,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
      stepMinutes: 1,
    },
    units,
  });
  const elapsedMs = Date.now() - startedAt;

  expect(result.complete).toBe(true);
  expect(result.assignments).toHaveLength(
    categoryCount * matchesPerCategory,
  );
  expect(elapsedMs).toBeLessThan(5000);
}, 8000);

it("shrinks an adaptive strict reservation by structural round without leaking temporary gaps", () => {
  const date = "2026-11-27";
  const a = (id: string, round: number, deps: string[] = []) =>
    standard(id, "A", [`${id}-1`, `${id}-2`], {
      date,
      durationMinutes: 15,
      dependencyIds: deps,
      reservationKey: "manual:final:A",
      reservationMode: "strict",
      reservedCourts: 4,
      reservationBlock: 1,
      reservationOrder: 1,
      reservationAdaptive: true,
      reservationRoundKey: `final:${round}`,
      reservationRoundOrder: 1000 + round,
      roundNumber: round,
      maxConcurrentCourts: 4,
      minimumRestMinutes: 0,
      preferredRestMinutes: 0,
    });
  const b = (id: string) =>
    standard(id, "B", [`${id}-1`, `${id}-2`], {
      date,
      durationMinutes: 15,
      reservationKey: "manual:final:B",
      reservationMode: "strict",
      reservedCourts: 4,
      reservationBlock: 1,
      reservationOrder: 2,
      reservationAdaptive: true,
      reservationRoundKey: "final:1",
      reservationRoundOrder: 1001,
      roundNumber: 1,
      maxConcurrentCourts: 4,
      minimumRestMinutes: 0,
      preferredRestMinutes: 0,
    });

  const quarterIds = ["q1", "q2", "q3", "q4"];
  const result = generateGlobalTournamentSchedule({
    settings: {
      ...base,
      dailyStart: "09:00",
      dailyEnd: "11:00",
      courtCount: 4,
      minimumRestSlots: 0,
      preferredRestSlots: 0,
      stepMinutes: 1,
    },
    units: [
      ...quarterIds.map((id) => a(id, 1)),
      a("s1", 2, quarterIds),
      a("s2", 2, quarterIds),
      a("f1", 3, ["s1", "s2"]),
      b("b1"),
      b("b2"),
      b("b3"),
      b("b4"),
    ],
  });

  expect(result.complete).toBe(true);

  const start = (id: string) =>
    result.assignments.find((row) => row.unitId === id)!.startAt;

  const qStart = start("q1");
  expect(quarterIds.every((id) => start(id) === qStart)).toBe(true);
  expect(start("b1")).toBeGreaterThan(qStart);

  const semiStart = start("s1");
  expect(start("s2")).toBe(semiStart);
  expect(
    result.assignments.filter(
      (row) =>
        row.categoryId === "B" &&
        row.startAt === semiStart,
    ),
  ).toHaveLength(2);

  const finalStart = start("f1");
  expect(finalStart).toBeGreaterThan(semiStart);
  expect(
    result.assignments.some(
      (row) =>
        row.categoryId === "B" &&
        row.startAt === finalStart,
    ),
  ).toBe(true);
});

it("respects both categories' hard rest irrespective of assignment order", () => {
  for (const [leftRest,rightRest] of [[20,0],[0,20]] as const) {
    const result = generateGlobalTournamentSchedule({
      settings: { ...base, courtCount: 2, minimumRestSlots: 0, preferredRestSlots: 0 },
      units: [
        standard("a", "A", ["p1", "p2"], { durationMinutes: 20, minimumRestMinutes: leftRest, preferredRestMinutes: leftRest }),
        standard("b", "B", ["p1", "p3"], { durationMinutes: 20, minimumRestMinutes: rightRest, preferredRestMinutes: rightRest }),
      ],
    });
    expect(result.complete).toBe(true);
    expect(result.assignments[1]!.startAt - result.assignments[0]!.endAt).toBeGreaterThanOrEqual(20 * 60_000);
  }
});

const balancedSettings = {
  ...base, courtCount: 1, minimumRestSlots: 0, preferredRestSlots: 0,
  waitStrategy: "balanced" as const,
};
const scheduleTime = (clock: string) => new Date(`2026-11-15T${clock}:00`).getTime();

it("prioritizes long same-category waits over fresh starts without delaying a legal court", () => {
  const units = [
    standard("prior", "A", ["p1", "p2"], { durationMinutes: 20 }),
    standard("aged", "A", ["p1", "p3"], { durationMinutes: 20, notBefore: "10:00" }),
    standard("fresh", "B", ["p4", "p5"], { durationMinutes: 20, notBefore: "10:00", priority: 10 }),
  ];
  const locks = [{ unitId: "prior", court: 1, startAt: scheduleTime("09:00"), endAt: scheduleTime("09:20") }];
  const result = generateGlobalTournamentSchedule({ settings: balancedSettings, units, locks });
  expect(result.complete).toBe(true);
  expect(result.assignments.find(row => row.unitId === "aged")!.startAt).toBe(scheduleTime("10:00"));
  const legacy = generateGlobalTournamentSchedule({ settings: { ...balancedSettings, waitStrategy: "legacy" }, units, locks });
  expect(legacy.assignments.find(row => row.unitId === "fresh")!.startAt).toBe(scheduleTime("10:00"));
});

it("normalizes wait age using the candidate phase duration instead of fixed minutes", () => {
  const units = [
    standard("single-prior", "S", ["s"], { durationMinutes: 15 }),
    standard("double-prior", "D", ["d"], { durationMinutes: 20 }),
    standard("single-next", "S", ["s"], { durationMinutes: 15, notBefore: "10:00" }),
    standard("double-next", "D", ["d"], { durationMinutes: 20, notBefore: "10:00", priority: 10 }),
  ];
  const locks = [
    { unitId: "single-prior", court: 1, startAt: scheduleTime("09:10"), endAt: scheduleTime("09:25") },
    { unitId: "double-prior", court: 1, startAt: scheduleTime("09:00"), endAt: scheduleTime("09:20") },
  ];
  // Use two courts for the history but restrict both next matches to court 1.
  locks[0]!.court = 2;
  units[2]!.allowedCourts = [1];
  units[3]!.allowedCourts = [1];
  // 35 minutes / 15 = 2 rounds and 40 / 20 = 2 rounds (priority wins).
  const tie = generateGlobalTournamentSchedule({ settings: { ...balancedSettings, courtCount: 2 }, units, locks });
  expect(tie.assignments.find(row => row.unitId === "double-next")!.startAt).toBe(scheduleTime("10:00"));
  // Now allow 45 minutes for singles: 3 rounds beats 2 double rounds.
  locks[0] = { ...locks[0]!, startAt: scheduleTime("09:00"), endAt: scheduleTime("09:15") };
  const result = generateGlobalTournamentSchedule({ settings: { ...balancedSettings, courtCount: 2 }, units, locks });
  expect(result.complete).toBe(true);
  expect(result.assignments.find(row => row.unitId === "single-next")!.startAt).toBe(scheduleTime("10:00"));
});

it("does not treat time spent playing another category as idle", () => {
  const units = [
    standard("prior", "A", ["p"], { durationMinutes: 20 }),
    standard("busy", "B", ["p"], { durationMinutes: 40 }),
    standard("next", "A", ["p"], { durationMinutes: 20, notBefore: "10:00" }),
    standard("fresh", "C", ["q"], { durationMinutes: 20, notBefore: "10:00", priority: 10 }),
  ];
  const locks = [
    {unitId: "prior",court:1,startAt:scheduleTime("09:00"),endAt:scheduleTime("09:20")},
    {unitId: "busy",court:1,startAt:scheduleTime("09:20"),endAt:scheduleTime("10:00")},
  ];
  const result = generateGlobalTournamentSchedule({ settings: balancedSettings, units, locks });
  expect(result.complete).toBe(true);
  expect(result.assignments.find(row => row.unitId === "fresh")!.startAt).toBe(scheduleTime("10:00"));
});

it("allows consecutive games in small round robins and preserves explicit minimum recovery", () => {
  const units = [
    standard("a", "A", ["p", "q"], {durationMinutes:20}),
    standard("b", "A", ["p", "r"], {durationMinutes:20}),
    standard("c", "A", ["q", "r"], {durationMinutes:20}),
  ];
  const result = generateGlobalTournamentSchedule({ settings: balancedSettings, units });
  expect(result.complete).toBe(true);
  expect(result.assignments[1]!.startAt).toBe(result.assignments[0]!.endAt);
  expect(result.assignments[2]!.startAt).toBe(result.assignments[1]!.endAt);
  const minimum = generateGlobalTournamentSchedule({ settings: {...balancedSettings, minimumRestMinutes:5}, units });
  expect(minimum.complete).toBe(true);
  expect(minimum.assignments[1]!.startAt - minimum.assignments[0]!.endAt).toBeGreaterThanOrEqual(5*60_000);
  expect(minimum.assignments[2]!.startAt - minimum.assignments[1]!.endAt).toBeGreaterThanOrEqual(5*60_000);
});

it("uses canonical wait keys rather than counting entry aliases as idle players", () => {
  const units = [
    standard("prior", "A", ["p", "alias-a"], { durationMinutes: 20, waitParticipantKeys: ["p"] }),
    standard("busy", "B", ["p", "alias-b"], { durationMinutes: 40, waitParticipantKeys: ["p"] }),
    standard("next", "A", ["p", "alias-a"], { durationMinutes: 20, waitParticipantKeys: ["p"], notBefore: "10:00" }),
    standard("fresh", "C", ["q"], { durationMinutes: 20, notBefore: "10:00", priority: 10 }),
  ];
  const locks = [
    {unitId:"prior",court:1,startAt:scheduleTime("09:00"),endAt:scheduleTime("09:20")},
    {unitId:"busy",court:1,startAt:scheduleTime("09:20"),endAt:scheduleTime("10:00")},
  ];
  const input = {settings:balancedSettings, units, locks};
  const result = generateGlobalTournamentSchedule(input);
  expect(result.complete).toBe(true);
  expect(result.assignments.find(row => row.unitId === "fresh")!.startAt).toBe(scheduleTime("10:00"));
  expect(generateGlobalTournamentSchedule(input)).toEqual(result);
});

it("does not outrank hard windows, closed courts and playoff dependencies", () => {
  const units = [
    standard("prior", "A", ["p"], { durationMinutes: 20 }),
    standard("aged", "A", ["p"], { durationMinutes: 20, notBefore: "10:00", allowedCourts: [1] }),
    standard("fresh", "B", ["q"], { durationMinutes: 20, notBefore: "10:00", allowedCourts: [2] }),
    standard("final", "A", [], { durationMinutes: 20, stage:"final", dependencyIds:["aged"], dependencyRestMinutes:5 }),
  ];
  const result = generateGlobalTournamentSchedule({
    settings:{...balancedSettings,courtCount:2,dailyEnd:"11:30"},units,
    locks:[{unitId:"prior",court:1,startAt:scheduleTime("09:00"),endAt:scheduleTime("09:20")}],
    closedCourts:[{court:1,startAt:scheduleTime("10:00"),endAt:scheduleTime("10:20")}],
  });
  expect(result.complete).toBe(true);
  expect(result.assignments.find(row=>row.unitId==="fresh")!.startAt).toBe(scheduleTime("10:00"));
  expect(result.assignments.find(row=>row.unitId==="aged")!.startAt).toBe(scheduleTime("10:20"));
  expect(result.assignments.find(row=>row.unitId==="final")!.startAt).toBeGreaterThanOrEqual(scheduleTime("10:45"));
});

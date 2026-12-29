/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import {
  buildCompetitionFromGroups,
  generateFinalPhase,
  type Competition,
} from "@huau/core";
import {
  advanceLocalLiveDraw,
  generateLocalStandardStructure,
  generateLocalTeamStructure,
  setLocalTeamResult,
  setLocalStandardResult,
  startLocalLiveDraw,
  syncStandardCompetition,
} from "./TournamentDayEngine";
import {
  activeDayParticipantCount,
  buildPublicLive,
  buildPublicStructure,
  clearDayCategoryResults,
  createNationalCircuitQaFixture,
  createQaFixture,
  createSeniorTeamQaFixture,
  setDayTeamCourts,
  ensureDayLocalMeta,
  initializeReformSnapshot,
  isDayQaFixture,
  previewAdminMerge,
  publicReadModelHasPrivateKeys,
  regenerateGlobalSchedule,
  previewDaySuspension,
  applyDaySuspension,
  setScheduleUnitLocked,
  rebuildDayStandardFinalPhase,
  removeParticipantFromCategory,
  setParticipantNoShow,
  standardFinalPlan,
  swapDayStandardFirstRoundEntry,
  updateDayParticipant,
  type TournamentDayReformSnapshot,
} from "./TournamentDayReformEngine";

type QaPlayer = {
  id: string;
  sportGender?: string;
};

type QaRosterMember = {
  personId: string;
};

type QaTeamEntry = {
  roster: QaRosterMember[];
};

type QaEncounter = {
  roundNumber?: number;
};

type QaTeamCategory = {
  id: string;
  entries: QaTeamEntry[];
  encounters: QaEncounter[];
};

type QaScheduleRow = {
  provisional?: boolean;
  roundLabel?: string | null;
  stage?: string;
  encounterId?: string | null;
  startAt?: number | null;
  endAt?: number | null;
  sideA?: string | null;
  sideB?: string | null;
  courtLabel?: string | null;
};

type QaStandardMatchRow = {
  encounterId?: string | null;
  scheduleStart?: number | null;
  courtLabel?: string | null;
};

type QaPlayerCategoryRow = {
  playerProfileId?: string | null;
  categoryId?: string | null;
};

type QaStandardEntryRow = {
  categoryId?: string | null;
};

function snapshot(): TournamentDayReformSnapshot {
  return {
    schemaVersion: 1,
    tournamentId: "t1",
    baseRevision: 1,
    createdAt: Date.now(),
    workspace: {
      core: {
        tournament: { id: "t1", slug: "qa", name: "QA", startAt: 1_800_000_000, courtCount: 2 },
        settings: { dailyStart: "09:00", dailyEnd: "18:00", defaultMatchMinutes: 30, minimumRestSlots: 1 },
        categories: [{ id: "c1", name: "Singles", entryType: "individual" }],
        summary: {},
      },
      participants: {
        players: [
          {
            id: "p1",
            organizationPersonId: "person1",
            displayName: "Ana",
            contact: "private@example.com",
            sportGender: "female",
            duprSingles: 3.5,
            duprDoubles: 3.4,
            playerStatus: "confirmed",
          },
        ],
        playerCategories: [{ playerProfileId: "p1", categoryId: "c1", partnerProfileId: null }],
      },
      standard: {
        entries: [{ id: "e1", categoryId: "c1", displayName: "Ana", sourceKey: "p1", localProfileIds: ["p1"] }],
        groups: [],
        matches: [],
        drawSessions: [],
        standings: [],
        crossGroup: [],
        categoryProgress: [],
        competitions: [],
      },
      schedule: { schedule: [] },
    },
    team: { profiles: [], categories: [] },
  };
}

describe("Tournament Day reform ownership", () => {
  it("keeps a local tombstone across Admin refresh", () => {
    const local = snapshot();
    const meta = ensureDayLocalMeta(local);
    setParticipantNoShow(local, "p1");
    const incoming = snapshot();
    incoming.baseRevision = 2;
    const preview = previewAdminMerge(local, incoming);
    expect(preview.items.some((item) => item.id === "p1" && item.conflict)).toBe(false);
    expect(meta.participantTombstones.p1).toBeTruthy();
  });

  it("does not silently overwrite a local participant override", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    updateDayParticipant(local, "p1", { duprSingles: 3.7 });
    const incoming = snapshot();
    incoming.workspace.participants.players[0].duprSingles = 3.6;
    const preview = previewAdminMerge(local, incoming);
    expect(preview.items.find((item) => item.id === "p1")?.conflict).toBe(true);
    expect(local.workspace.participants.players[0].duprSingles).toBe(3.7);
  });
});

describe("Standard participant withdrawal", () => {
  it("removes an imported entry identified by organization person id", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    local.workspace.standard.entries = [
      {
        id: "imported-entry-1",
        categoryId: "c1",
        displayName: "Ana",
        status: "confirmed",
        sourceKind: "registration",
        sourceKey: "registration-1",
        participantIds: "person1",
      },
    ];

    removeParticipantFromCategory(local, "p1", "c1");

    expect(
      (local.workspace.participants.playerCategories as QaPlayerCategoryRow[]).some(
        (row) =>
          String(row.playerProfileId) === "p1" &&
          String(row.categoryId) === "c1",
      ),
    ).toBe(false);

    expect(
      (local.workspace.standard.entries as QaStandardEntryRow[]).some(
        (entry) => String(entry.categoryId) === "c1",
      ),
    ).toBe(false);
  });
});

describe("Tournament Day participant hardening", () => {
  it("counts only active players in the operational header", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    expect(activeDayParticipantCount(local)).toBe(1);

    setParticipantNoShow(local, "p1");

    expect(activeDayParticipantCount(local)).toBe(0);
  });

  it("invalidates a stale Standard structure when membership changes before results", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    local.workspace.participants.players.push({
      id: "p2",
      organizationPersonId: "person2",
      displayName: "Beatriz",
      sportGender: "female",
      playerStatus: "confirmed",
    } as any);

    local.workspace.participants.playerCategories.push({
      playerProfileId: "p2",
      categoryId: "c1",
      partnerProfileId: null,
    } as any);

    local.workspace.standard.entries.push({
      id: "e2",
      categoryId: "c1",
      displayName: "Beatriz",
      sourceKey: "p2",
      localProfileIds: ["p2"],
      status: "ready",
    } as any);

    const competition = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [{
        id: "g1",
        name: "A",
        entries: [
          {
            id: "e1",
            name: "Ana",
            participantIds: ["p1"],
            rating: 0,
          },
          {
            id: "e2",
            name: "Beatriz",
            participantIds: ["p2"],
            rating: 0,
          },
        ],
      }],
      format: {
        playoffMode: "league_only",
      },
    });

    local.workspace.standard.competitions = [competition];
    syncStandardCompetition(local, competition);

    local.workspace.schedule.schedule = [{
      id: "schedule:e1-e2",
      categoryId: "c1",
      encounterId: competition.encounters[0]?.id,
      entryAId: "e1",
      entryBId: "e2",
    }] as any[];

    removeParticipantFromCategory(local, "p1", "c1");

    expect(
      (local.workspace.standard.competitions as Competition[])
        .some((row) => row.categoryId === "c1"),
    ).toBe(false);

    expect(
      (local.workspace.schedule.schedule as any[])
        .some((row) => String(row.categoryId) === "c1"),
    ).toBe(false);
  });
});

describe("provisional Standard playoff scheduling", () => {
  it("reserves semifinals/final before groups finish and binds those slots when qualifiers resolve", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    const names = ["Ana", "Beatriz", "Cecilia", "Daniela", "Elena"];

    local.workspace.participants.players = names.map((name, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: name,
      sportGender: "female",
      playerStatus: "confirmed",
    }));

    local.workspace.participants.playerCategories = names.map((_, index) => ({
      playerProfileId: `p${index + 1}`,
      categoryId: "c1",
      partnerProfileId: null,
    }));

    local.workspace.standard.entries = names.map((name, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: name,
      sourceKey: `p${index + 1}`,
      localProfileIds: [`p${index + 1}`],
      status: "ready",
    }));

    const competition = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [
        {
          id: "g1",
          name: "A",
          entries: names.map((name, index) => ({
            id: `e${index + 1}`,
            name,
            participantIds: [`p${index + 1}`],
            rating: 0,
          })),
        },
      ],
      format: {
        playoffMode: "top4_semis",
        bronzeMatch: false,
      },
    });

    local.workspace.standard.competitions = [competition];
    syncStandardCompetition(local, competition);
    regenerateGlobalSchedule(local);

    const reserved = (local.workspace.schedule.schedule as QaScheduleRow[]).filter(
      (row) => row.provisional,
    );

    expect(
      reserved.filter((row) => row.roundLabel === "Semifinal"),
    ).toHaveLength(2);
    expect(
      reserved.filter((row) => row.roundLabel === "Final"),
    ).toHaveLength(1);

    const groupEnd = Math.max(
      ...(local.workspace.schedule.schedule as QaScheduleRow[])
        .filter((row) => row.stage === "group")
        .map((row) => Number(row.endAt)),
    );
    const semifinalStart = Math.min(
      ...reserved
        .filter((row) => row.roundLabel === "Semifinal")
        .map((row) => Number(row.startAt)),
    );

    expect(semifinalStart - groupEnd).toBeGreaterThanOrEqual(30 * 60);

    for (const encounter of competition.encounters) {
      if (encounter.stage !== "group" || !encounter.entryA || !encounter.entryB) continue;
      encounter.status = "finished";
      encounter.scoreA = 15;
      encounter.scoreB = 10;
      encounter.winnerEntryId = encounter.entryA.id;
      encounter.sets = [{ scoreA: 15, scoreB: 10 }];
    }

    const withFinals = generateFinalPhase(competition);
    local.workspace.standard.competitions = [withFinals];
    syncStandardCompetition(local, withFinals);

    const semiRow = (local.workspace.schedule.schedule as QaScheduleRow[]).find(
      (row) => row.encounterId === "playoff:semi:1",
    );
    const semiMatch = (local.workspace.standard.matches as QaStandardMatchRow[]).find(
      (row) => row.encounterId === "playoff:semi:1",
    );

    if (!semiRow || !semiMatch) {
      throw new Error("EXPECTED_SCHEDULED_SEMIFINAL");
    }

    expect(semiRow.provisional).toBe(false);
    expect(semiRow.sideA).toBeTruthy();
    expect(semiRow.sideB).toBeTruthy();
    expect(semiMatch.scheduleStart).toBe(semiRow.startAt);
    expect(semiMatch.courtLabel).toBe(semiRow.courtLabel);

    regenerateGlobalSchedule(local);

    const regeneratedFinal = (local.workspace.schedule.schedule as QaScheduleRow[]).find(
      (row) => row.encounterId === "playoff:final",
    );

    if (!regeneratedFinal) {
      throw new Error("EXPECTED_REGENERATED_FINAL");
    }

    expect(regeneratedFinal).toBeTruthy();
    expect(regeneratedFinal.roundLabel).toBe("Final");
    expect(Number(regeneratedFinal.startAt)).toBeGreaterThan(0);
  });
});

describe("rebuilding Standard final phase", () => {
  it("preserves group results and rebuilds the playoff without immediate group rematches", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    const base = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [
        {
          id: "group-A",
          name: "A",
          entries: ["A1", "A2", "A3", "A4", "A5"].map((id, index) => ({
            id,
            name: id,
            participantIds: [`pa${index + 1}`],
            rating: 10 - index,
          })),
        },
        {
          id: "group-B",
          name: "B",
          entries: ["B1", "B2", "B3", "B4", "B5"].map((id, index) => ({
            id,
            name: id,
            participantIds: [`pb${index + 1}`],
            rating: 10 - index,
          })),
        },
      ],
      format: {
        qualifiersPerGroup: 4,
        wildcardQualifiers: 0,
        playoffMode: "standard",
        avoidGroupRematches: true,
        bronzeMatch: false,
      },
    });

    for (const encounter of base.encounters) {
      if (encounter.stage !== "group" || !encounter.entryA || !encounter.entryB) continue;

      const rankA = Number(encounter.entryA.id.slice(1));
      const rankB = Number(encounter.entryB.id.slice(1));
      const aWins = rankA < rankB;

      encounter.status = "finished";
      encounter.scoreA = aWins ? 15 : 6;
      encounter.scoreB = aWins ? 6 : 15;
      encounter.winnerEntryId = aWins ? encounter.entryA.id : encounter.entryB.id;
      encounter.sets = [{
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
      }];
    }

    const groupBefore = base.encounters
      .filter((encounter) => encounter.stage === "group")
      .map((encounter) => ({
        id: encounter.id,
        status: encounter.status,
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
        winnerEntryId: encounter.winnerEntryId,
      }));

    const stale = generateFinalPhase(base);

    const quarterfinals = stale.encounters.filter(
      (encounter) =>
        encounter.stage !== "group" &&
        encounter.stage !== "consolation" &&
        encounter.roundNumber === 1,
    );

    const q1 = quarterfinals[0];
    const groupA = stale.groups.find((group) => group.id === "group-A");

    if (!q1 || !groupA?.entries[0] || !groupA.entries[3]) {
      throw new Error("EXPECTED_STALE_QUARTERFINAL");
    }

    // Simula el bug real del torneo: A1-A4.
    q1.entryA = groupA.entries[0];
    q1.entryB = groupA.entries[3];
    q1.status = "finished";
    q1.scoreA = 15;
    q1.scoreB = 10;
    q1.winnerEntryId = q1.entryA.id;
    q1.sets = [{ scoreA: 15, scoreB: 10 }];

    local.workspace.standard.competitions = [stale];
    syncStandardCompetition(local, stale);

    rebuildDayStandardFinalPhase(local, "c1");

    const rebuilt = (
      local.workspace.standard.competitions as Competition[]
    ).find((competition) => competition.categoryId === "c1");

    if (!rebuilt) {
      throw new Error("EXPECTED_REBUILT_FINAL_PHASE");
    }

    const groupAfter = rebuilt.encounters
      .filter((encounter) => encounter.stage === "group")
      .map((encounter) => ({
        id: encounter.id,
        status: encounter.status,
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
        winnerEntryId: encounter.winnerEntryId,
      }));

    expect(groupAfter).toEqual(groupBefore);

    const rebuiltQuarterfinals = rebuilt.encounters.filter(
      (encounter) =>
        encounter.stage !== "group" &&
        encounter.stage !== "consolation" &&
        encounter.roundNumber === 1,
    );

    const rebuiltPairs = rebuiltQuarterfinals.map((encounter) => [
      encounter.entryA?.id,
      encounter.entryB?.id,
    ]);

    expect(rebuiltPairs).toHaveLength(4);

    expect(
      rebuiltPairs.every(
        ([left, right]) =>
          Boolean(left) &&
          Boolean(right) &&
          String(left).charAt(0) !== String(right).charAt(0),
      ),
    ).toBe(true);

    expect(
      new Set(rebuiltPairs.flat().filter(Boolean)),
    ).toHaveLength(8);

    expect(
      rebuilt.encounters
        .filter((encounter) => encounter.stage !== "group")
        .every((encounter) => encounter.status !== "finished"),
    ).toBe(true);
  });
});

describe("manual Standard first-round override", () => {
  it("swaps qualifiers without touching completed group results", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    const base = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [
        {
          id: "group-A",
          name: "A",
          entries: ["A1", "A2", "A3", "A4"].map(
            (id, index) => ({
              id,
              name: id,
              participantIds: [`pa${index + 1}`],
              rating: 10 - index,
            }),
          ),
        },
        {
          id: "group-B",
          name: "B",
          entries: ["B1", "B2", "B3", "B4"].map(
            (id, index) => ({
              id,
              name: id,
              participantIds: [`pb${index + 1}`],
              rating: 10 - index,
            }),
          ),
        },
      ],
      format: {
        qualifiersPerGroup: 2,
        wildcardQualifiers: 0,
        playoffMode: "standard",
        avoidGroupRematches: true,
        bronzeMatch: false,
      },
    });

    for (const encounter of base.encounters) {
      if (
        encounter.stage !== "group" ||
        !encounter.entryA ||
        !encounter.entryB
      ) {
        continue;
      }

      const rankA = Number(encounter.entryA.id.slice(1));
      const rankB = Number(encounter.entryB.id.slice(1));
      const aWins = rankA < rankB;

      encounter.status = "finished";
      encounter.scoreA = aWins ? 15 : 7;
      encounter.scoreB = aWins ? 7 : 15;
      encounter.winnerEntryId =
        aWins ? encounter.entryA.id : encounter.entryB.id;
      encounter.sets = [{
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
      }];
    }

    const generated = generateFinalPhase(base);
    local.workspace.standard.competitions = [generated];
    syncStandardCompetition(local, generated);

    const groupBefore = generated.encounters
      .filter((encounter) => encounter.stage === "group")
      .map((encounter) => ({
        id: encounter.id,
        status: encounter.status,
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
        winnerEntryId: encounter.winnerEntryId,
      }));

    const firstBefore = generated.encounters.filter(
      (encounter) =>
        encounter.stage !== "group" &&
        encounter.stage !== "consolation" &&
        encounter.roundNumber === 1,
    );

    const target = firstBefore[0];
    const source = firstBefore[1];

    if (
      !target?.entryA ||
      !source?.entryA
    ) {
      throw new Error("EXPECTED_EDITABLE_FIRST_ROUND");
    }

    const originalTargetId = target.entryA.id;
    const replacementId = source.entryA.id;

    swapDayStandardFirstRoundEntry(
      local,
      "c1",
      target.id,
      "A",
      replacementId,
    );

    const rebuilt = (
      local.workspace.standard.competitions as Competition[]
    ).find((competition) => competition.categoryId === "c1");

    if (!rebuilt) {
      throw new Error("EXPECTED_REBUILT_COMPETITION");
    }

    const firstAfter = rebuilt.encounters.filter(
      (encounter) =>
        encounter.stage !== "group" &&
        encounter.stage !== "consolation" &&
        encounter.roundNumber === 1,
    );

    expect(
      firstAfter.find((encounter) => encounter.id === target.id)
        ?.entryA?.id,
    ).toBe(replacementId);

    expect(
      firstAfter.some(
        (encounter) =>
          encounter.id === source.id &&
          (
            encounter.entryA?.id === originalTargetId ||
            encounter.entryB?.id === originalTargetId
          ),
      ),
    ).toBe(true);

    const ids = firstAfter.flatMap((encounter) =>
      [encounter.entryA?.id, encounter.entryB?.id]
        .filter(Boolean),
    );

    expect(new Set(ids).size).toBe(ids.length);

    expect(
      rebuilt.encounters
        .filter((encounter) => encounter.stage === "group")
        .map((encounter) => ({
          id: encounter.id,
          status: encounter.status,
          scoreA: encounter.scoreA,
          scoreB: encounter.scoreB,
          winnerEntryId: encounter.winnerEntryId,
        })),
    ).toEqual(groupBefore);
  });
});

describe("clearing Standard results", () => {
  it("removes a generated final phase from the stored competition", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    const base = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [
        {
          id: "g1",
          name: "A",
          entries: ["Ana", "Beatriz", "Cecilia", "Daniela"].map(
            (name, index) => ({
              id: `e${index + 1}`,
              name,
              participantIds: [`p${index + 1}`],
              rating: 0,
            }),
          ),
        },
      ],
      format: {
        playoffMode: "top4_semis",
        bronzeMatch: false,
      },
    });

    for (const encounter of base.encounters) {
      if (!encounter.entryA || !encounter.entryB) continue;
      encounter.status = "finished";
      encounter.scoreA = 15;
      encounter.scoreB = 8;
      encounter.winnerEntryId = encounter.entryA.id;
      encounter.sets = [{ scoreA: 15, scoreB: 8 }];
    }

    const withFinals = generateFinalPhase(base);

    local.workspace.standard.competitions = [withFinals];
    syncStandardCompetition(local, withFinals);

    clearDayCategoryResults(local, "c1");

    const rebuilt = (
      local.workspace.standard.competitions as Competition[]
    ).find((competition) => competition.categoryId === "c1");

    if (!rebuilt) {
      throw new Error("EXPECTED_REBUILT_STANDARD_COMPETITION");
    }

    expect(rebuilt.finalGenerated).toBe(false);
    expect(
      rebuilt.encounters.every((encounter) => encounter.stage === "group"),
    ).toBe(true);
    expect(
      rebuilt.encounters.every((encounter) => encounter.status !== "finished"),
    ).toBe(true);
  });
});

describe("public read models", () => {
  it("sanitizes private contact/payment identity fields", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    const structure = buildPublicStructure(local);
    const live = buildPublicLive(local);
    expect(publicReadModelHasPrivateKeys(structure)).toBe(false);
    expect(publicReadModelHasPrivateKeys(live)).toBe(false);
    expect(JSON.stringify(structure)).not.toContain("private@example.com");
  });
});

describe("private QA fixture", () => {
  it("builds 65 players with 6 +40 teams and 7 +50 teams without duplicate roster members", () => {
    const qa = createQaFixture(snapshot());
    const qaPlayers = (qa.workspace.participants.players as QaPlayer[]).filter((player) =>
      player.id.startsWith("local-player:qa-"),
    );
    expect(qaPlayers).toHaveLength(65);
    expect(qaPlayers.filter((player) => player.sportGender === "male")).toHaveLength(33);
    expect(qaPlayers.filter((player) => player.sportGender === "female")).toHaveLength(32);

    const qaCategories = qa.team.categories as QaTeamCategory[];
    const c40 = qaCategories.find((category) => category.id === "qa-team-40");
    const c50 = qaCategories.find((category) => category.id === "qa-team-50");
    expect(c40).toBeDefined();
    expect(c50).toBeDefined();
    if (!c40 || !c50) throw new Error("QA_TEAM_CATEGORY_MISSING");

    expect(c40.entries).toHaveLength(6);
    expect(c50.entries).toHaveLength(7);
    for (const category of [c40, c50]) {
      const ids = category.entries.flatMap((entry) => entry.roster.map((member) => member.personId));
      expect(new Set(ids).size).toBe(ids.length);
      expect(category.entries.every((entry) => entry.roster.length >= 4 && entry.roster.length <= 6)).toBe(true);
    }
    const c50Rounds = new Set(c50.encounters.map((encounter) => encounter.roundNumber));
    expect(c50Rounds.size).toBe(7);
  });
});

describe("national circuit QA fixture", () => {
  it("loads 105 registered players across 13 real-world Standard categories without prebuilding competition", () => {
    const qa = createNationalCircuitQaFixture(
      snapshot(),
    );

    expect(
      qa.workspace.participants.players,
    ).toHaveLength(105);

    expect(
      qa.workspace.participants.players
        .filter(
          (player: any) =>
            player.sportGender === "male",
        ),
    ).toHaveLength(66);

    expect(
      qa.workspace.participants.players
        .filter(
          (player: any) =>
            player.sportGender === "female",
        ),
    ).toHaveLength(39);

    expect(
      new Set(
        qa.workspace.participants.players
          .map(
            (player: any) =>
              player.displayName,
          ),
      ).size,
    ).toBe(105);

    expect(
      qa.workspace.core.tournament.courtCount,
    ).toBe(4);

    expect(
      qa.workspace.core.categories,
    ).toHaveLength(13);

    expect(
      qa.team.categories,
    ).toHaveLength(0);

    expect(
      qa.workspace.standard.competitions,
    ).toHaveLength(0);

    expect(
      qa.workspace.standard.groups,
    ).toHaveLength(0);

    expect(
      qa.workspace.standard.matches,
    ).toHaveLength(0);

    expect(
      qa.workspace.schedule.schedule,
    ).toHaveLength(0);

    expect(
      isDayQaFixture(qa),
    ).toBe(true);

    expect(
      new Set(
        Object.values(
          ensureDayLocalMeta(qa)
            .schedule.categoryDates,
        ),
      ).size,
    ).toBe(3);
  });

  it("matches the reference registration counts and never exceeds three categories per player", () => {
    const qa = createNationalCircuitQaFixture(
      snapshot(),
    );

    const entries =
      qa.workspace.standard.entries as any[];

    const entryCount = (
      categoryId: string,
    ) =>
      entries.filter(
        (entry) =>
          String(entry.categoryId) ===
          categoryId,
      ).length;

    expect({
      singleMA: entryCount("qa-single-m-a"),
      singleMB: entryCount("qa-single-m-b"),
      singleF: entryCount("qa-single-f"),
      singleM50: entryCount("qa-single-m-50"),

      doubleFA: entryCount("qa-double-f-a"),
      doubleFB: entryCount("qa-double-f-b"),
      doubleMB: entryCount("qa-double-m-b"),
      doubleMA: entryCount("qa-double-m-a"),
      doubleM50: entryCount("qa-double-m-50"),
      doubleF50: entryCount("qa-double-f-50"),

      mixedA: entryCount("qa-mixed-a"),
      mixedB: entryCount("qa-mixed-b"),
      mixed50: entryCount("qa-mixed-50"),
    }).toEqual({
      singleMA: 10,
      singleMB: 12,
      singleF: 8,
      singleM50: 9,

      // Cantidad de PAREJAS.
      doubleFA: 7,
      doubleFB: 8,
      doubleMB: 18,
      doubleMA: 14,
      doubleM50: 8,
      doubleF50: 6,

      mixedA: 9,
      mixedB: 20,
      mixed50: 7,
    });

    expect(entries).toHaveLength(136);

    const assignments =
      qa.workspace.participants
        .playerCategories as any[];

    expect(assignments).toHaveLength(233);

    const counts = new Map<string, number>();

    for (const assignment of assignments) {
      const id = String(
        assignment.playerProfileId,
      );

      counts.set(
        id,
        (counts.get(id) ?? 0) + 1,
      );
    }

    expect(counts.size).toBe(105);

    expect(
      [...counts.values()].every(
        (count) =>
          count >= 1 &&
          count <= 3,
      ),
    ).toBe(true);

    expect(
      [...counts.values()].some(
        (count) => count === 3,
      ),
    ).toBe(true);

    // Mixto B es la categoría de parejas más grande.
    expect(
      entryCount("qa-mixed-b"),
    ).toBeGreaterThan(
      entryCount("qa-double-m-b"),
    );
  });

  it("stays comfortably inside checkpoint and public R2 payload limits", () => {
    const qa = createNationalCircuitQaFixture(
      snapshot(),
    );

    const structure =
      buildPublicStructure(qa);

    const live =
      buildPublicLive(qa);

    expect(
      publicReadModelHasPrivateKeys(
        structure,
      ),
    ).toBe(false);

    expect(
      publicReadModelHasPrivateKeys(
        live,
      ),
    ).toBe(false);

    const snapshotBytes =
      new TextEncoder()
        .encode(JSON.stringify(qa))
        .byteLength;

    const structureBytes =
      new TextEncoder()
        .encode(JSON.stringify(structure))
        .byteLength;

    const liveBytes =
      new TextEncoder()
        .encode(JSON.stringify(live))
        .byteLength;

    expect(snapshotBytes)
      .toBeLessThan(20_000_000);

    expect(structureBytes)
      .toBeLessThan(1_500_000);

    expect(liveBytes)
      .toBeLessThan(1_500_000);
  });

  it("removes withdrawn players from the public participant model", () => {
    const qa = createNationalCircuitQaFixture(
      snapshot(),
    );

    const withdrawn =
      qa.workspace.participants.players[0] as any;

    withdrawn.playerStatus =
      "withdrawn";

    const structure =
      buildPublicStructure(qa) as any;

    expect(
      structure.players.some(
        (player: any) =>
          player.id === withdrawn.id,
      ),
    ).toBe(false);
  });
});

describe("definitive Tournament Day QA regressions", () => {
  it("schedules groups and final phase on different operational days with different durations", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    local.workspace.core.settings.schedulePolicy = {
      mode: "blocks",
      categories: {
        c1: {
          order: 1,
          phase: 1,
          sequence: "rounds",
          groupDate: "2027-01-10",
          finalDate: "2027-01-11",
          groupNotBefore: "09:15",
          finalNotBefore: "10:30",
          groupMatchMinutes: 20,
          finalMatchMinutes: 35,
          preferredRestSlots: 1,
          maxConcurrentCourts: 2,
        },
      },
    };

    local.workspace.participants.players = ["A", "B", "C", "D"].map((name, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: name,
      sportGender: "female",
      duprSingles: 4 - index * 0.1,
      duprDoubles: 4 - index * 0.1,
      playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = ["A", "B", "C", "D"].map((name, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: name,
      localProfileIds: [`p${index + 1}`],
      sourceKey: `p${index + 1}`,
      status: "ready",
    }));

    generateLocalStandardStructure(local, "c1", 1, "snake");
    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    competition.format.playoffMode = "top4_semis";
    syncStandardCompetition(local, competition);
    regenerateGlobalSchedule(local);

    const rows = local.workspace.schedule.schedule as QaScheduleRow[];
    const groups = rows.filter((row) => row.stage === "group");
    const finals = rows.filter((row) => row.stage !== "group");
    expect(groups.length).toBeGreaterThan(0);
    expect(finals.length).toBeGreaterThan(0);

    const localDate = (seconds: number) => {
      const date = new Date(seconds * 1000);
      const pad = (value: number) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    };

    expect(groups.every((row) => localDate(Number(row.startAt)) === "2027-01-10")).toBe(true);
    expect(finals.every((row) => localDate(Number(row.startAt)) === "2027-01-11")).toBe(true);
    expect(Number(groups[0]!.endAt) - Number(groups[0]!.startAt)).toBe(20 * 60);
    expect(Number(finals[0]!.endAt) - Number(finals[0]!.startAt)).toBe(35 * 60);
  });

  it("pins the highest DUPR entry in a different group when heads are enabled", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    (local.workspace.core.categories[0] as any).daySeedHeads = true;

    local.workspace.participants.players = Array.from({ length: 8 }, (_, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: `P${index + 1}`,
      sportGender: "male",
      duprSingles: 5 - index * 0.2,
      duprDoubles: 5 - index * 0.2,
      playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = Array.from({ length: 8 }, (_, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: `P${index + 1}`,
      localProfileIds: [`p${index + 1}`],
      sourceKey: `p${index + 1}`,
      status: "ready",
    }));

    generateLocalStandardStructure(local, "c1", 2, "random");
    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    const headGroups = competition.groups
      .filter((group) => group.entries.some((entry) => ["e1", "e2"].includes(entry.id)))
      .map((group) => group.id);
    expect(new Set(headGroups).size).toBe(2);
  });

  it("keeps DUPR heads pinned while the remaining entries are drawn live", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    (local.workspace.core.categories[0] as any).daySeedHeads = true;

    local.workspace.participants.players = Array.from({ length: 8 }, (_, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: `P${index + 1}`,
      sportGender: "male",
      duprSingles: 5 - index * 0.2,
      duprDoubles: 5 - index * 0.2,
      playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = Array.from({ length: 8 }, (_, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: `P${index + 1}`,
      localProfileIds: [`p${index + 1}`],
      sourceKey: `p${index + 1}`,
      status: "ready",
    }));

    startLocalLiveDraw(local, "c1", 2);
    let session = (local.workspace.standard.drawSessions as any[])[0]!;
    let state = JSON.parse(String(session.stateJson));
    expect(state.assignments.A[0]).toBe("e1");
    expect(state.assignments.B[0]).toBe("e2");

    while (state.status !== "complete") {
      advanceLocalLiveDraw(local, "c1");
      session = (local.workspace.standard.drawSessions as any[])[0]!;
      state = JSON.parse(String(session.stateJson));
    }

    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    expect(competition.groups.find((group) => group.name === "A")?.entries[0]?.id).toBe("e1");
    expect(competition.groups.find((group) => group.name === "B")?.entries[0]?.id).toBe("e2");
  });

  it("uses the sum of both doubles DUPRs as pair rating", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    local.workspace.core.categories[0] = { id: "c1", name: "Dobles", entryType: "pair" } as any;
    local.workspace.participants.players = [
      { id: "p1", organizationPersonId: "person1", displayName: "A", duprDoubles: 4.1, playerStatus: "confirmed" },
      { id: "p2", organizationPersonId: "person2", displayName: "B", duprDoubles: 3.8, playerStatus: "confirmed" },
      { id: "p3", organizationPersonId: "person3", displayName: "C", duprDoubles: 3.5, playerStatus: "confirmed" },
      { id: "p4", organizationPersonId: "person4", displayName: "D", duprDoubles: 3.3, playerStatus: "confirmed" },
    ];
    local.workspace.standard.entries = [
      { id: "pair1", categoryId: "c1", displayName: "A / B", localProfileIds: ["p1", "p2"], status: "ready", seedRating: 3.95 },
      { id: "pair2", categoryId: "c1", displayName: "C / D", localProfileIds: ["p3", "p4"], status: "ready", seedRating: 3.4 },
    ];

    generateLocalStandardStructure(local, "c1", 1, "snake");
    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    expect(competition.groups[0]!.entries.find((entry) => entry.id === "pair1")?.rating).toBeCloseTo(7.9, 3);
    expect(competition.groups[0]!.entries.find((entry) => entry.id === "pair2")?.rating).toBeCloseTo(6.8, 3);
  });

  it("cascades a late knockout correction only through the affected branch", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    const base = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [{
        id: "g1",
        name: "A",
        entries: ["A", "B", "C", "D"].map((id, index) => ({ id, name: id, participantIds: [`p${index + 1}`], rating: 4 - index })),
      }],
      format: { playoffMode: "top4_semis", bronzeMatch: false },
    });
    for (const encounter of base.encounters) {
      if (!encounter.entryA || !encounter.entryB) continue;
      encounter.status = "finished";
      encounter.scoreA = 15;
      encounter.scoreB = 10;
      encounter.winnerEntryId = encounter.entryA.id;
      encounter.sets = [{ scoreA: 15, scoreB: 10 }];
    }
    const finals = generateFinalPhase(base);
    local.workspace.standard.competitions = [finals];
    syncStandardCompetition(local, finals);
    const semis = finals.encounters.filter((encounter) => encounter.roundLabel === "Semifinal");
    setLocalStandardResult(local, "c1", semis[0]!.id, { scoreA: 15, scoreB: 10 });
    setLocalStandardResult(local, "c1", semis[1]!.id, { scoreA: 15, scoreB: 11 });
    let current = (local.workspace.standard.competitions as Competition[])[0]!;
    const final = current.encounters.find((encounter) => encounter.stage === "final")!;
    setLocalStandardResult(local, "c1", final.id, { scoreA: 15, scoreB: 12 });

    setLocalStandardResult(local, "c1", semis[0]!.id, { scoreA: 10, scoreB: 15 }, { cascade: true });
    current = (local.workspace.standard.competitions as Competition[])[0]!;
    const corrected = current.encounters.find((encounter) => encounter.id === semis[0]!.id)!;
    const untouched = current.encounters.find((encounter) => encounter.id === semis[1]!.id)!;
    const resetFinal = current.encounters.find((encounter) => encounter.stage === "final")!;
    expect(corrected.status).toBe("finished");
    expect(untouched.status).toBe("finished");
    expect(resetFinal.status).not.toBe("finished");
    expect(resetFinal.winnerEntryId).toBeNull();
    expect(resetFinal.entryA?.id).toBe(corrected.winnerEntryId);
  });

  it("rebuilds the final phase after a late group correction while preserving every other group result", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    local.workspace.participants.players = ["A", "B", "C", "D"].map((name, index) => ({ id: `p${index + 1}`, organizationPersonId: `person${index + 1}`, displayName: name, duprSingles: 4 - index * 0.1, playerStatus: "confirmed" }));
    local.workspace.standard.entries = ["A", "B", "C", "D"].map((name, index) => ({ id: `e${index + 1}`, categoryId: "c1", displayName: name, localProfileIds: [`p${index + 1}`], sourceKey: `p${index + 1}`, status: "ready" }));
    generateLocalStandardStructure(local, "c1", 1, "snake");
    let competition = (local.workspace.standard.competitions as Competition[])[0]!;
    competition.format.playoffMode = "top4_semis";
    syncStandardCompetition(local, competition);
    for (const encounter of [...competition.encounters]) {
      setLocalStandardResult(local, "c1", encounter.id, { scoreA: 15, scoreB: 10 });
    }
    competition = (local.workspace.standard.competitions as Competition[])[0]!;
    const firstGroup = competition.encounters.find((encounter) => encounter.stage === "group")!;
    const otherGroup = competition.encounters.find((encounter) => encounter.stage === "group" && encounter.id !== firstGroup.id)!;
    const otherBefore = { scoreA: otherGroup.scoreA, scoreB: otherGroup.scoreB, winner: otherGroup.winnerEntryId };
    const semi = competition.encounters.find((encounter) => encounter.roundLabel === "Semifinal")!;
    setLocalStandardResult(local, "c1", semi.id, { scoreA: 15, scoreB: 10 });

    setLocalStandardResult(local, "c1", firstGroup.id, { scoreA: 10, scoreB: 15 }, { cascade: true });
    competition = (local.workspace.standard.competitions as Competition[])[0]!;
    const preserved = competition.encounters.find((encounter) => encounter.id === otherGroup.id)!;
    expect({ scoreA: preserved.scoreA, scoreB: preserved.scoreB, winner: preserved.winnerEntryId }).toEqual(otherBefore);
    expect(competition.finalGenerated).toBe(true);
    expect(competition.encounters.filter((encounter) => encounter.stage !== "group").every((encounter) => encounter.status !== "finished")).toBe(true);
  });

  it("marks QA public models, preserves Team phase metadata and never treats an unmaterialized fixture as finished", () => {
    const qa = createNationalCircuitQaFixture(snapshot());
    const structure = buildPublicStructure(qa) as any;
    const live = buildPublicLive(qa) as any;
    expect(structure.qaFixture).toBe(true);
    expect(live.qaFixture).toBe(true);
    expect(live.status).toBe("live");

    const teamQa = createQaFixture(snapshot());
    const teamLive = buildPublicLive(teamQa) as any;
    expect(teamLive.results.team.length).toBeGreaterThan(0);
    expect(teamLive.results.team[0].stage).toBe("group");
    expect(teamLive.results.team[0].roundLabel).toBeTruthy();
  });
});

describe("manual-first operational scheduling", () => {
  it("uses 20 minutes of soft rest when minute policy is omitted, and preserves explicit zero", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    local.workspace.core.tournament.courtCount = 1;
    local.workspace.core.settings.dailyStart = "09:00";
    local.workspace.core.settings.dailyEnd = "12:00";
    local.workspace.core.settings.minimumRestSlots = 0;
    local.workspace.core.categories = ["a", "b", "c"].map(id => ({
      id, name: id, entryType: "individual", scheduledDate: "2026-11-15",
    }));
    const people = [["p1", "p2"], ["p1", "p3"], ["p4", "p5"]];
    local.workspace.standard.entries = people.flatMap((pair, i) =>
      pair.map((person, side) => ({ id: `e${i}${side}`, categoryId: ["a","b","c"][i],
        displayName: person, sourceKey: person, localProfileIds: [person] })),
    );
    local.workspace.standard.matches = ["a","b","c"].map((id,i) => ({
      categoryId: id, categoryName: id, encounterId: id, matchId: id,
      stage: "group", status: "ready", entryAId: `e${i}0`, entryBId: `e${i}1`,
    }));
    const rule = (groupOrder: number, groupNotBefore: string) => ({
      groupOrder, groupDate: "2026-11-15", groupNotBefore, groupMatchMinutes: 20,
      groupReservationMode: "flexible",
    });
    local.workspace.core.settings.schedulePolicy = { mode: "manual_flow", categories: {
      a: rule(1, "09:00"), b: rule(2, "09:00"), c: rule(3, "09:20"),
    }};
    const implicit = regenerateGlobalSchedule(local);
    expect(implicit.complete).toBe(true);
    expect(implicit.assignments.map(r => r.categoryId)).toEqual(["a", "c", "b"]);
    const rules = (local.workspace.core.settings.schedulePolicy as any).categories;
    rules.a.groupPreferredRestMinutes = 0;
    rules.b.groupPreferredRestMinutes = 0;
    rules.c.groupPreferredRestMinutes = 0;
    const explicit = regenerateGlobalSchedule(local);
    expect(explicit.complete).toBe(true);
    expect(explicit.assignments.map(r => r.categoryId)).toEqual(["a", "b", "c"]);
  });

  it("starts two explicitly anchored categories together without a hard category barrier", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    (local.workspace.core.tournament as any).courtCount = 3;
    (local.workspace.core.settings as any).dailyStart = "08:00";
    (local.workspace.core.settings as any).dailyEnd = "12:00";
    (local.workspace.core.settings as any).minimumRestSlots = 0;
    (local.workspace.core.settings as any).preferredRestSlots = 0;

    local.workspace.core.categories = [
      { id: "c1", name: "A", entryType: "individual" },
      { id: "c2", name: "B", entryType: "individual" },
      { id: "c3", name: "C", entryType: "individual" },
    ] as any[];

    local.workspace.participants.players = ["p1","p2","p3","p4","p5","p6"].map((id) => ({
      id,
      organizationPersonId: `person-${id}`,
      displayName: id,
      sportGender: "unspecified",
      playerStatus: "confirmed",
    })) as any[];

    local.workspace.participants.playerCategories = [
      { playerProfileId: "p1", categoryId: "c1", partnerProfileId: null },
      { playerProfileId: "p2", categoryId: "c1", partnerProfileId: null },
      { playerProfileId: "p3", categoryId: "c2", partnerProfileId: null },
      { playerProfileId: "p4", categoryId: "c2", partnerProfileId: null },
      { playerProfileId: "p5", categoryId: "c3", partnerProfileId: null },
      { playerProfileId: "p6", categoryId: "c3", partnerProfileId: null },
    ] as any[];

    local.workspace.standard.entries = [
      { id: "e1", categoryId: "c1", displayName: "p1", sourceKey: "p1", localProfileIds: ["p1"], status: "ready" },
      { id: "e2", categoryId: "c1", displayName: "p2", sourceKey: "p2", localProfileIds: ["p2"], status: "ready" },
      { id: "e3", categoryId: "c2", displayName: "p3", sourceKey: "p3", localProfileIds: ["p3"], status: "ready" },
      { id: "e4", categoryId: "c2", displayName: "p4", sourceKey: "p4", localProfileIds: ["p4"], status: "ready" },
      { id: "e5", categoryId: "c3", displayName: "p5", sourceKey: "p5", localProfileIds: ["p5"], status: "ready" },
      { id: "e6", categoryId: "c3", displayName: "p6", sourceKey: "p6", localProfileIds: ["p6"], status: "ready" },
    ] as any[];

    const competitionA = buildCompetitionFromGroups({
      id: "competition:c1",
      categoryId: "c1",
      groups: [{ id: "g1", name: "A", entries: [
        { id: "e1", name: "p1", participantIds: ["p1"], rating: 0 },
        { id: "e2", name: "p2", participantIds: ["p2"], rating: 0 },
      ] }],
      format: { playoffMode: "league_only" },
    });
    const competitionB = buildCompetitionFromGroups({
      id: "competition:c2",
      categoryId: "c2",
      groups: [{ id: "g2", name: "A", entries: [
        { id: "e3", name: "p3", participantIds: ["p3"], rating: 0 },
        { id: "e4", name: "p4", participantIds: ["p4"], rating: 0 },
      ] }],
      format: { playoffMode: "league_only" },
    });
    const competitionC = buildCompetitionFromGroups({
      id: "competition:c3",
      categoryId: "c3",
      groups: [{ id: "g3", name: "A", entries: [
        { id: "e5", name: "p5", participantIds: ["p5"], rating: 0 },
        { id: "e6", name: "p6", participantIds: ["p6"], rating: 0 },
      ] }],
      format: { playoffMode: "league_only" },
    });

    local.workspace.standard.competitions = [competitionA, competitionB, competitionC];
    syncStandardCompetition(local, competitionA);
    syncStandardCompetition(local, competitionB);
    syncStandardCompetition(local, competitionC);

    (local.workspace.core.settings as any).schedulePolicy = {
      mode: "manual_flow",
      categories: {
        c1: { groupOrder: 1, groupDate: "2026-11-15", groupNotBefore: "09:00", groupMatchMinutes: 25, groupMinimumRestMinutes: 0, groupPreferredRestMinutes: 0, groupMaxConcurrentCourts: 1 },
        c2: { groupOrder: 2, groupDate: "2026-11-15", groupNotBefore: "09:00", groupMatchMinutes: 25, groupMinimumRestMinutes: 0, groupPreferredRestMinutes: 0, groupMaxConcurrentCourts: 1 },
        c3: { groupOrder: 3, groupDate: "2026-11-15", groupMatchMinutes: 25, groupMinimumRestMinutes: 0, groupPreferredRestMinutes: 0, groupMaxConcurrentCourts: 1 },
      },
    };

    regenerateGlobalSchedule(local);
    const rows = (local.workspace.schedule.schedule as QaScheduleRow[]).filter((row) => row.stage === "group" && !row.provisional);
    expect(rows).toHaveLength(3);
    const expectedStart = Math.floor(
      new Date("2026-11-15T09:00:00").getTime() / 1000,
    );
    expect(rows.every((row) => Number(row.startAt) === expectedStart)).toBe(true);
    expect(new Set(rows.map((row) => row.courtLabel)).size).toBe(3);
  });
});

describe("Tournament Day schedule closeout regressions", () => {
  it("describes the planned Standard final phase before qualifiers are known", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);

    local.workspace.participants.players = ["A", "B", "C", "D"].map((name, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: name,
      sportGender: "female",
      duprSingles: 4 - index * 0.1,
      duprDoubles: 4 - index * 0.1,
      playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = ["A", "B", "C", "D"].map((name, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: name,
      localProfileIds: [`p${index + 1}`],
      sourceKey: `p${index + 1}`,
      status: "ready",
    }));

    generateLocalStandardStructure(local, "c1", 1, "snake");
    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    competition.format.playoffMode = "top4_semis";
    syncStandardCompetition(local, competition);

    const plan = standardFinalPlan(local, "c1");
    expect(plan).not.toBeNull();
    expect(plan!.qualifierCount).toBe(4);
    expect(plan!.totalMatches).toBe(4);
    expect(plan!.peakUsefulCourts).toBe(2);
    expect(plan!.rounds.map((row) => row.matches)).toEqual([2, 2]);
    expect(plan!.rounds[1]?.label).toContain("Third place");
    expect(plan!.rounds[1]?.label).toContain("Final");
  });

  it("splits a final phase from a chosen round and serializes the championship final on the TV court", () => {
    const local = snapshot();
    ensureDayLocalMeta(local);
    (local.workspace.core.tournament as any).courtCount = 3;

    local.workspace.participants.players = ["A", "B", "C", "D"].map((name, index) => ({
      id: `p${index + 1}`,
      organizationPersonId: `person${index + 1}`,
      displayName: name,
      sportGender: "female",
      duprSingles: 4 - index * 0.1,
      duprDoubles: 4 - index * 0.1,
      playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = ["A", "B", "C", "D"].map((name, index) => ({
      id: `e${index + 1}`,
      categoryId: "c1",
      displayName: name,
      localProfileIds: [`p${index + 1}`],
      sourceKey: `p${index + 1}`,
      status: "ready",
    }));

    generateLocalStandardStructure(local, "c1", 1, "snake");
    const competition = (local.workspace.standard.competitions as Competition[])[0]!;
    competition.format.playoffMode = "top4_semis";
    syncStandardCompetition(local, competition);

    local.workspace.core.settings.schedulePolicy = {
      mode: "manual_flow",
      days: {
        "2027-01-10": {
          start: "09:00",
          end: "20:00",
          courts: 3,
          finalCourt: 3,
        },
        "2027-01-11": {
          start: "09:00",
          end: "20:00",
          courts: 3,
          finalCourt: 3,
        },
      },
      categories: {
        c1: {
          groupOrder: 1,
          finalOrder: 1,
          groupDate: "2027-01-10",
          finalDate: "2027-01-11",
          finalSplitRound: 2,
          groupReservedCourts: 2,
          finalReservedCourts: 2,
          groupReservationMode: "strict",
          finalReservationMode: "strict",
          groupMatchMinutes: 20,
          finalMatchMinutes: 20,
          groupMinimumRestMinutes: 0,
          groupPreferredRestMinutes: 0,
          finalMinimumRestMinutes: 0,
          finalPreferredRestMinutes: 0,
          groupSequence: "rounds",
          finalSequence: "rounds",
        },
      },
    };

    regenerateGlobalSchedule(local);

    const rows = local.workspace.schedule.schedule as QaScheduleRow[];
    const semifinals = rows.filter(
      (row) => String(row.roundLabel) === "Semifinal",
    );
    const final = rows.find(
      (row) => String(row.roundLabel) === "Final",
    );

    const dateKey = (seconds: number | null | undefined) => {
      const date = new Date(Number(seconds ?? 0) * 1000);
      const pad = (value: number) => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    };

    expect(semifinals).toHaveLength(2);
    expect(
      semifinals.every(
        (row) => dateKey(row.startAt) === "2027-01-10",
      ),
    ).toBe(true);
    expect(final).toBeTruthy();
    expect(dateKey(final!.startAt)).toBe("2027-01-11");
    expect(final!.courtLabel).toBe("Cancha 3");
  });
});

describe("Senior Team QA — actual results V2", () => {
  function setup() {
    const qa = createSeniorTeamQaFixture(snapshot());
    const cats = qa.team.categories as any[];
    for (const [i,category] of cats.entries()) generateLocalTeamStructure(qa, category.id, i===1?2:1);
    return {qa,cats};
  }
  function participants(category:any,encounter:any,match:any) {
    const side = (id:string) => {
      const roster = category.entries.find((e:any)=>e.id===id).roster as any[];
      if (match.competitionGender==="mixed") return [roster.find(m=>m.sportGender==="male").personId,roster.find(m=>m.sportGender==="female").personId];
      return roster.filter(m=>m.sportGender===match.competitionGender||match.competitionGender==="open").slice(0,match.mode==="singles"?1:2).map(m=>m.personId);
    };
    return {sideAPlayerIds:side(encounter.entryAId),sideBPlayerIds:side(encounter.entryBId)};
  }
  it("isolates 75 players and 15 teams, with 5/6/4 teams and editable competition",()=>{
    const base = snapshot(); const qa=createSeniorTeamQaFixture(base);
    expect(isDayQaFixture(qa)).toBe(true);
    expect(qa.workspace.participants.players).toHaveLength(75);
    expect(qa.team.categories.map((c:any)=>c.entries.length)).toEqual([5,6,4]);
    expect(qa.team.categories.every((c:any)=>c.encounters.length===0)).toBe(true);
    const ids=qa.team.categories.flatMap((c:any)=>c.entries.flatMap((e:any)=>e.roster.map((m:any)=>m.personId)));
    expect(new Set(ids).size).toBe(75);
    expect(base.workspace.core.categories[0].id).toBe("c1");
    expect(buildPublicLive(qa).qaFixture).toBe(true);
  });
  it("records participants and score without lineups, rejects outsiders and preserves actual names on reload",()=>{
    const {qa,cats}=setup();
    const category=cats[0];const encounter=category.encounters[0];const match=encounter.matches[0];
    expect(encounter.lineups).toEqual([]);
    const actual=participants(category,encounter,match);
    expect(()=>setLocalTeamResult(qa,category.id,encounter.id,match.id,[{scoreA:15,scoreB:9}],{...actual,sideAPlayerIds:["outsider"]})).toThrow();
    expect(match.resultStatus).toBeFalsy();
    setLocalTeamResult(qa,category.id,encounter.id,match.id,[{scoreA:15,scoreB:9}],actual);
    expect(match.participants).toEqual(actual);
    expect(encounter.lineups).toEqual([]);
    const live=buildPublicLive(JSON.parse(JSON.stringify(qa)));
    const row=live.results.team.find((r:any)=>r.encounterId===encounter.id)!.rubbers.find((m:any)=>m.id===match.id)!;
    expect(row.lineupA).toHaveLength(2);
    expect(row.lineupB).toHaveLength(2);
    expect(row.lineupA[0]).toContain("QA");
  });
  it("simulates all three categories, 2 groups of 3, conditional mixed and finals without any prior lineup",()=>{
    const {qa,cats}=setup();
    expect(cats.map(c=>c.encounters.length)).toEqual([10,6,6]);
    const groups=new Map<string,number>();
    for(const row of cats[1].groups)groups.set(row.id,(groups.get(row.id)??0)+1);
    expect([...groups.values()].sort()).toEqual([3,3]);
    let played=0, skipped=0, tied=0;
    for(const category of cats){
      let loop=0;
      const pendingFinalIds = new Map<string,string[]>();
      while(loop++<200){
        for (const e of category.encounters) {
          if (e.stage === "group" || e.status !== "pending" || !e.matches.length) continue;
          pendingFinalIds.set(e.id, e.matches.map((m:any)=>m.id));
        }
        for (const e of category.encounters) {
          if (e.status !== "ready" || !pendingFinalIds.has(e.id)) continue;
          expect(e.matches.map((m:any)=>m.id)).toEqual(pendingFinalIds.get(e.id));
          expect(e.matches.filter((m:any)=>m.status==="ready")).toHaveLength(1);
          pendingFinalIds.delete(e.id);
        }
        const encounter=category.encounters.find((e:any)=>e.matches.some((m:any)=>m.status==="ready"&&!m.resultStatus));
        if(!encounter)break;
        const match=encounter.matches.find((m:any)=>m.status==="ready"&&!m.resultStatus);
        expect(encounter.lineups).toEqual([]);
        const i=category.encounters.indexOf(encounter);
        const aWins=i%2===0?Number(match.rubberOrder)%2===1:true;
        const actual=participants(category,encounter,match);
        setLocalTeamResult(qa,category.id,encounter.id,match.id,[{scoreA:aWins?15:9,scoreB:aWins?9:15}],actual);
        expect(match.participants).toEqual(actual);played++;
        if(match.rubberKey==="xd")tied++;
      }
      expect(loop).toBeLessThan(200);
      const unfinished = category.encounters.filter((e:any)=>!["finished","bye"].includes(e.status)).map((e:any)=>({stage:e.stage,status:e.status,sideA:e.sideA,sideB:e.sideB,rubbers:e.matches.map((m:any)=>({key:m.rubberKey,status:m.status}))}));
      expect(unfinished, `${category.name}: unfinished encounters`).toEqual([]);
      for(const e of category.encounters)for(const m of e.matches)if(m.status==="skipped"){skipped++;expect(m.resultStatus).toBeFalsy();expect(m.participants).toBeUndefined();}
      expect(category.standings.length).toBeGreaterThan(0);
    }
    expect(played).toBeGreaterThanOrEqual(88);
    expect(skipped).toBeGreaterThan(0);expect(tied).toBeGreaterThan(0);
  });
});


describe("Team two-court operational QA", () => {
  it("keeps existing group IDs, schedules both courts, accepts female doubles first and preserves the conditional gate", () => {
    const qa=createSeniorTeamQaFixture(snapshot());
    const category=qa.team.categories[0] as any;
    generateLocalTeamStructure(qa,category.id,1);
    const encounter=category.encounters[0];
    const ids=encounter.matches.map((m:any)=>m.id);
    setDayTeamCourts(qa,category.id,2);
    expect(encounter.matches.map((m:any)=>m.id)).toEqual(ids);
    expect(encounter.matches.filter((m:any)=>m.status==="ready").map((m:any)=>m.rubberKey)).toEqual(["md","wd"]);
    const settings=qa.workspace.core.settings;
    settings.dailyStart="08:00"; settings.dailyEnd="23:00"; settings.defaultMatchMinutes=20;
    settings.minimumRestSlots=0; settings.preferredRestSlots=0;
    const schedule=regenerateGlobalSchedule(qa);
    const assignment=schedule.assignments.find(a=>a.unitId.endsWith(`:${encounter.id}`))!;
    expect(assignment.courts).toHaveLength(2);
    expect(assignment.rubbers[0]!.startAt).toBe(assignment.rubbers[1]!.startAt);
    expect(assignment.rubbers[0]!.court).not.toBe(assignment.rubbers[1]!.court);
    const play=(key:string,aWins:boolean)=>{
      const match=encounter.matches.find((m:any)=>m.rubberKey===key);
      const players=(id:string)=>{
        const roster=category.entries.find((e:any)=>e.id===id).roster as any[];
        return match.competitionGender==="mixed" ? [roster.find(m=>m.sportGender==="male").personId,roster.find(m=>m.sportGender==="female").personId] : roster.filter(m=>m.sportGender===match.competitionGender).slice(0,match.mode==="singles"?1:2).map(m=>m.personId);
      };
      setLocalTeamResult(qa,category.id,encounter.id,match.id,[{scoreA:aWins?15:9,scoreB:aWins?9:15}],{sideAPlayerIds:players(encounter.entryAId),sideBPlayerIds:players(encounter.entryBId)});
    };
    play("wd",false);
    expect(encounter.matches.find((m:any)=>m.rubberKey==="ms").status).toBe("pending");
    play("md",true);
    expect(encounter.matches.filter((m:any)=>m.status==="ready").map((m:any)=>m.rubberKey)).toEqual(["ms","ws"]);
    play("ws",false); play("ms",true);
    expect(encounter.matches.find((m:any)=>m.rubberKey==="xd").status).toBe("ready");
    play("xd",true);
    expect(encounter.status).toBe("finished");
  });
});


describe("Senior +40 actual mixed doubles waves",()=>{
  it("schedules the custom format and rejects a player used on both simultaneous mixed courts",()=>{
    const qa=createSeniorTeamQaFixture(snapshot());
    const category=qa.team.categories[0] as any;
    category.format.encounter.rubbers=category.format.encounter.rubbers.map((r:any,i:number)=>i===2||i===3?{...r,key:`mixed${i}`,mode:"doubles",gender:"mixed"}:r);
    generateLocalTeamStructure(qa,category.id,1);
    setDayTeamCourts(qa,category.id,2);
    const encounter=category.encounters[0];
    const settings=qa.workspace.core.settings;
    settings.dailyStart="08:00";settings.dailyEnd="23:00";settings.defaultMatchMinutes=20;
    settings.minimumRestSlots=0;settings.preferredRestSlots=0;
    const schedule=regenerateGlobalSchedule(qa);
    const a=schedule.assignments.find(row=>row.unitId.endsWith(`:${encounter.id}`))!;
    expect(a.courts).toHaveLength(2);
    expect(a.rubbers[2]!.startAt).toBe(a.rubbers[3]!.startAt);
    expect(a.rubbers[2]!.court).not.toBe(a.rubbers[3]!.court);
    const play=(key:string,winner:"A"|"B",pairIndex=0)=>{
      const match=encounter.matches.find((m:any)=>m.rubberKey===key);
      const side=(id:string)=>{
        const roster=category.entries.find((e:any)=>e.id===id).roster as any[];
        const men=roster.filter(m=>m.sportGender==="male"),women=roster.filter(m=>m.sportGender==="female");
        return match.competitionGender==="mixed"?[men[pairIndex].personId,women[pairIndex].personId]:(match.competitionGender==="male"?men:women).slice(0,2).map(m=>m.personId);
      };
      setLocalTeamResult(qa,category.id,encounter.id,match.id,[{scoreA:winner==="A"?15:9,scoreB:winner==="B"?15:9}],{sideAPlayerIds:side(encounter.entryAId),sideBPlayerIds:side(encounter.entryBId)});
    };
    play("wd","B");play("md","A");
    play("mixed3","B",1);
    expect(()=>play("mixed2","A",1)).toThrow("TEAM_RESULT_PLAYER_REPEATED_IN_PARALLEL_MATCH");
    expect(encounter.matches.find((m:any)=>m.rubberKey==="mixed2").resultStatus).toBeFalsy();
    play("mixed2","A",0);
    const decider=encounter.matches.find((m:any)=>m.rubberKey==="xd");
    expect(decider.status).toBe("ready");
    const later=()=>JSON.parse(JSON.stringify(encounter.matches.filter((m:any)=>!["md","xd"].includes(m.rubberKey))));
    const preserved=later();
    const slot=()=>qa.workspace.schedule.schedule.find((r:any)=>String(r.matchId)===String(decider.id));
    const beforeSlot=JSON.parse(JSON.stringify(slot()));
    const beforeIds=encounter.matches.map((m:any)=>m.id);
    // 2-2 -> 1-3: cancel the unplayed decider but preserve all mandatory results.
    play("md","B");
    expect(later()).toEqual(preserved);
    expect(encounter.matches.map((m:any)=>m.id)).toEqual(beforeIds);
    expect(decider.status).toBe("skipped");
    expect(decider.resultStatus).toBeFalsy();
    expect(encounter.status).toBe("finished");
    expect(encounter.winnerEntryId).toBe(encounter.entryBId);
    expect(slot()).toEqual({...beforeSlot,status:"cancelled"});
    // 1-3 -> 2-2: the same conditional slot becomes ready again.
    play("md","A");
    expect(later()).toEqual(preserved);
    expect(decider.status).toBe("ready");
    expect(encounter.winnerEntryId).toBeNull();
    expect(slot()).toEqual({...beforeSlot,status:"bound"});
    play("xd","A",0);
    expect(encounter.status).toBe("finished");
    // A played decider must not disappear silently when an earlier score changes.
    const beforeRejected=JSON.parse(JSON.stringify(qa));
    expect(()=>play("md","B")).toThrow("TEAM_RESULT_HAS_DOWNSTREAM_RUBBER");
    expect(qa).toEqual(beforeRejected);
  });
});


describe("safe same-day suspension", () => {
  const date = "2026-11-15";
  function makeFixture(options: { minimum?: number; end?: string; finalTomorrow?: boolean } = {}) {
    const local = snapshot();
    ensureDayLocalMeta(local);
    local.workspace.core.tournament.courtCount = 1;
    const settings = local.workspace.core.settings;
    settings.dailyStart = "09:00";
    settings.dailyEnd = options.end ?? "18:00";
    settings.minimumRestSlots = 0;
    local.workspace.core.categories = [
      { id: "c1", name: "Singles", entryType: "individual", scheduledDate: date },
      { id: "next", name: "Tomorrow", entryType: "individual", scheduledDate: "2026-11-16" },
    ];
    const people = ["p1","p2","p3","p4","p5","p6"];
    local.workspace.participants.players = people.map(id => ({
      id, organizationPersonId: id, displayName: id, playerStatus: "confirmed",
    }));
    local.workspace.standard.entries = people.map((id,i) => ({
      id: `e${i}`, categoryId: i < 4 ? "c1" : "next",
      displayName: id, sourceKey: id, localProfileIds: [id], status: "ready",
    }));
    const makeCompetition = (categoryId: string, from: number, to: number) =>
      buildCompetitionFromGroups({
        id: `comp:${categoryId}`, categoryId, groups: [{ id: `g:${categoryId}`, name: "A",
        entries: people.slice(from,to).map((name,i)=>({ id: `e${from+i}`, name, participantIds: [name], rating: 0 })) }],
        format: { playoffMode: options.finalTomorrow && categoryId === "c1" ? "top2_final" : "league_only" },
      });
    local.workspace.standard.competitions = [makeCompetition("c1",0,4),makeCompetition("next",4,6)];
    for (const item of local.workspace.standard.competitions as Competition[]) syncStandardCompetition(local,item);
    settings.schedulePolicy = { mode: "manual_flow", categories: {
      c1: { groupOrder: 1, groupDate: date, groupNotBefore: "09:00", groupMatchMinutes: 20,
        groupMinimumRestMinutes: options.minimum ?? 0, groupPreferredRestMinutes: options.minimum ?? 0, groupReservationMode: "flexible",
        ...(options.finalTomorrow ? { finalDate:"2026-11-16",finalNotBefore:"09:20",finalMatchMinutes:20,finalMinimumRestMinutes:0,finalPreferredRestMinutes:0,finalReservationMode:"flexible" } : {}) },
      next: { groupOrder: 2, groupDate: "2026-11-16", groupNotBefore: "09:00", groupMatchMinutes: 20,
        groupMinimumRestMinutes: 0, groupPreferredRestMinutes: 0, groupReservationMode: "flexible" },
    }};
    expect(regenerateGlobalSchedule(local).complete).toBe(true);
    const first = (local.workspace.schedule.schedule as any[]).find(row => row.categoryId === "c1")!;
    setLocalStandardResult(local,"c1",first.encounterId,{scoreA:11,scoreB:5});
    return {local, firstId: String(first.id), firstEncounter: String(first.encounterId)};
  }
  const input = {date, stoppedAt:"09:20", resumeAt:"10:00", scope:"remaining_day" as const, confirmedStopped:true};

  it("preserves scored matches, actual structure, next day schedule and all IDs; only changes selected pending fields", () => {
    const {local,firstId,firstEncounter}=makeFixture();
    initializeReformSnapshot(local);
    const before = structuredClone(local);
    const preview = previewDaySuspension(local,input);
    expect(preview.canApply, preview.conflicts.join("|")).toBe(true);
    expect(preview.affectedCount).toBe(5);
    expect(preview.frozenCount).toBe(2);
    expect(local).toEqual(before);
    // The real admin mutate pathway reconciles a clone before and after apply.
    initializeReformSnapshot(local);
    applyDaySuspension(local,preview);
    initializeReformSnapshot(local);
    const originalRows = before.workspace.schedule.schedule as any[];
    const rows = local.workspace.schedule.schedule as any[];
    expect(rows).toHaveLength(originalRows.length);
    expect(rows.map(r=>r.id).sort()).toEqual(originalRows.map(r=>r.id).sort());
    expect(rows.find(r=>r.id===firstId)).toEqual(originalRows.find(r=>r.id===firstId));
    expect(rows.find(r=>r.categoryId==="next")).toEqual(originalRows.find(r=>r.categoryId==="next"));
    expect((local.workspace.standard.matches as any[]).find(r=>r.encounterId===firstEncounter)).toEqual(
      (before.workspace.standard.matches as any[]).find(r=>r.encounterId===firstEncounter));
    expect(local.workspace.standard.competitions).toEqual(before.workspace.standard.competitions);
    expect(local.workspace.standard.standings).toEqual(before.workspace.standard.standings);
    expect(rows.filter(r=>r.categoryId==="c1"&&r.id!==firstId).every(r=>r.startAt>=preview.earliestResume)).toBe(true);
    expect(ensureDayLocalMeta(local).schedule.breaks).toHaveLength(1);
    expect(()=>applyDaySuspension(local,preview)).toThrow("SUSPENSION_PREVIEW_STALE");
  });

  it("does not apply conflicting overlap-only previews, and rejects stale, missing-result or unconfirmed previews", () => {
    const {local,firstEncounter}=makeFixture();
    const before = structuredClone(local);
    const overlap = previewDaySuspension(local,{...input,scope:"overlap"});
    expect(overlap.canApply).toBe(false);
    expect(local).toEqual(before);
    expect(()=>applyDaySuspension(local,overlap)).toThrow("SUSPENSION_");
    const safe = previewDaySuspension(local,input);
    expect(safe.canApply,safe.conflicts.join("|")).toBe(true);
    (local.workspace.standard.matches as any[]).find(r=>r.encounterId===firstEncounter)!.scoreB = 6;
    expect(()=>applyDaySuspension(local,safe)).toThrow("SUSPENSION_PREVIEW_STALE");
    expect(previewDaySuspension(before,{...input,confirmedStopped:false}).canApply).toBe(false);
    expect(previewDaySuspension(before,{...input,stoppedAt:"09:45"}).conflicts).toContain("SUSPENSION_EARLIER_RESULT_MISSING");
  });

  it("uses the confirmed stop as conservative actual-end bound for hard rest", () => {
    const {local}=makeFixture({minimum:30});
    const second=(local.workspace.schedule.schedule as any[]).filter(r=>r.categoryId==="c1")[1]!;
    setLocalStandardResult(local,"c1",second.encounterId,{scoreA:11,scoreB:7});
    const preview=previewDaySuspension(local,{...input,stoppedAt:"09:45",resumeAt:"09:50"});
    expect(preview.canApply,preview.conflicts.join("|")).toBe(true);
    expect(preview.earliestResume).toBe(new Date(`${date}T10:15:00`).getTime()/1000);
    expect(preview.moves.every(m=>m.startAt>=preview.earliestResume)).toBe(true);
  });

  it("carries Friday pending matches into a planned Saturday window around unchanged Saturday fixtures", () => {
    const {local,firstId}=makeFixture();
    initializeReformSnapshot(local);
    const before=structuredClone(local);
    const carry = {...input,resumeDate:"2026-11-16",resumeAt:"09:00",resumeEnd:"15:00",targetCourts:[1]};
    const preview=previewDaySuspension(local,carry);
    expect(preview.canApply,preview.conflicts.join("|")).toBe(true);
    expect(preview.moves).toHaveLength(5);
    const saturday=(before.workspace.schedule.schedule as any[]).find(r=>r.categoryId==="next")!;
    expect(preview.moves.every(m=>m.startAt>=saturday.endAt&&m.window?.date==="2026-11-16")).toBe(true);
    expect(local).toEqual(before);
    applyDaySuspension(local,preview);
    initializeReformSnapshot(local);
    const rows=local.workspace.schedule.schedule as any[];
    expect(rows.find(r=>r.categoryId==="next")).toEqual(saturday);
    expect(rows.find(r=>r.id===firstId)).toEqual((before.workspace.schedule.schedule as any[]).find(r=>r.id===firstId));
    expect(local.workspace.standard.competitions).toEqual(before.workspace.standard.competitions);
    expect(local.workspace.standard.standings).toEqual(before.workspace.standard.standings);
    const published=buildPublicStructure(local);
    for (const move of preview.moves) {
      expect(published.schedule.find(r=>r.id===move.rowId)?.startAt).toBe(move.startAt);
      expect(rows.find(r=>r.id===move.rowId)?.suspensionWindow?.date).toBe("2026-11-16");
    }
    expect(()=>regenerateGlobalSchedule(local)).toThrow("SUSPENSION_USE_PREVIEW_OR_BACKUP");
    const savedMoved=preview.moves[0]!;
    const movedRow=rows.find(r=>r.id===savedMoved.rowId)!;
    setLocalStandardResult(local,"c1",String(movedRow.encounterId),{scoreA:11,scoreB:8});
    const scored=(local.workspace.schedule.schedule as any[]).find(r=>r.id===savedMoved.rowId)!;
    expect(scored.status).toBe("completed");
    expect(scored.suspensionWindow?.date).toBe("2026-11-16");
    expect(scored.startAt).toBe(savedMoved.startAt);
    // A new preview after carrying over must recognize persisted operating windows.
    const next=previewDaySuspension(local,{date:"2026-11-16",stoppedAt:"09:00",resumeAt:"09:20",scope:"remaining_day",confirmedStopped:true});
    expect(next.conflicts).not.toContain("SUSPENSION_OPERATING_DATE_MISMATCH");
  });

  it("rejects a move that would overrun a previously reserved Saturday final", ()=>{
    const {local}=makeFixture({finalTomorrow:true});
    const before=structuredClone(local);
    const preview=previewDaySuspension(local,{...input,resumeDate:"2026-11-16",resumeAt:"09:30",resumeEnd:"15:00",targetCourts:[1]});
    expect(preview.canApply).toBe(false);
    expect(local).toEqual(before);
  });

  it("fits the synthetic Friday carryover at Horneros volume with 8 scored and 193 unchanged future matches",()=>{
    const local=snapshot();
    local.workspace.core.tournament.courtCount=4;
    local.workspace.core.settings.dailyStart="08:00";
    local.workspace.core.settings.dailyEnd="23:30";
    local.workspace.core.settings.minimumRestSlots=0;
    const dates=["2026-12-18","2026-12-19","2026-12-20"];
    const specs=[{id:"singles",count:46,date:dates[0],start:"18:30",duration:15,pair:false},
      {id:"saturday",count:136,date:dates[1],start:"09:30",duration:20,pair:true},
      {id:"sunday",count:57,date:dates[2],start:"10:00",duration:20,pair:true}];
    local.workspace.core.categories=specs.map(spec=>({id:spec.id,name:spec.id,entryType:spec.pair?"pair":"individual",scheduledDate:spec.date}));
    const ids=Array.from({length:94},(_,i)=>`p${i}`);
    local.workspace.participants.players=ids.map(id=>({id,organizationPersonId:id,displayName:id,playerStatus:"confirmed"}));
    local.workspace.standard.entries=[];
    local.workspace.standard.matches=[];
    local.workspace.standard.competitions=[];
    local.workspace.schedule.schedule=[];
    local.workspace.core.settings.schedulePolicy={mode:"manual_flow",categories:Object.fromEntries(specs.map((spec,i)=>[spec.id,{
      groupDate:spec.date,groupOrder:i+1,groupNotBefore:spec.start,groupMatchMinutes:spec.duration,
      groupMinimumRestMinutes:0,groupPreferredRestMinutes:20,groupReservationMode:"flexible",groupSequence:"none",
    }]))};
    for (const spec of specs) {
      const magnitude=spec.pair?47:94;
      for(let i=0;i<magnitude;i++) {
        const people=spec.pair?ids.slice(i*2,i*2+2):[ids[i]!];
        (local.workspace.standard.entries as any[]).push({
          id:`${spec.id}-e${i}`,categoryId:spec.id,displayName:people.join("+"),status:"ready",localProfileIds:people,
        });
      }
      const first=new Date(`${spec.date}T${spec.start}:00`).getTime()/1000;
      for(let i=0;i<spec.count;i++) {
        const [a,b]=[(i*2)%magnitude,(i*2+1)%magnitude];
        const eA=`${spec.id}-e${a}`,eB=`${spec.id}-e${b}`,encounterId=`m${i}`;
        const id=`std:${spec.id}:${encounterId}`,startAt=first+Math.floor(i/4)*spec.duration*60,endAt=startAt+spec.duration*60;
        const courtLabel=`Cancha ${i%4+1}`,finished=spec.id==="singles"&&i<8;
        const match={categoryId:spec.id,categoryName:spec.id,encounterId,matchId:id,entryAId:eA,entryBId:eB,sideA:eA,sideB:eB,
          stage:"group",status:finished?"finished":"ready",resultStatus:finished?"local":null,scoreA:finished?15:null,scoreB:finished?9:null,
          scheduleStart:startAt,scheduleEnd:endAt,courtLabel};
        (local.workspace.standard.matches as any[]).push(match);
        (local.workspace.schedule.schedule as any[]).push({...match,id:`row:${id}`,scheduleUnitId:id,startAt,endAt,
          status:finished?"completed":"bound",categoryEntryType:spec.pair?"pair":"individual"});
      }
    }
    ensureDayLocalMeta(local);
    initializeReformSnapshot(local);
    const before=structuredClone(local);
    const preview=previewDaySuspension(local,{date:dates[0]!,stoppedAt:"19:00",resumeDate:dates[1]!,resumeAt:"08:00",resumeEnd:"23:30",targetCourts:[1,2,3,4],scope:"remaining_day",confirmedStopped:true});
    expect(preview.canApply,preview.conflicts.join("|")).toBe(true);
    expect(preview.moves).toHaveLength(38);
    expect(preview.frozenCount).toBe(201);
    applyDaySuspension(local,preview);
    const rows=local.workspace.schedule.schedule as any[];
    expect(rows).toHaveLength(239);
    const moved=new Set(preview.moves.map(m=>m.rowId));
    for (const row of before.workspace.schedule.schedule as any[]) {
      if (!moved.has(row.id)) expect(rows.find(current=>current.id===row.id)).toEqual(row);
    }
    const byEntry=new Map((local.workspace.standard.entries as any[]).map(e=>[e.id,e.localProfileIds] as const));
    for (let i=0;i<rows.length;i++) for(let j=i+1;j<rows.length;j++) {
      const a=rows[i]!,b=rows[j]!;
      if(a.startAt>=b.endAt||b.startAt>=a.endAt)continue;
      expect(a.courtLabel).not.toBe(b.courtLabel);
      const people=[...byEntry.get(a.entryAId),...byEntry.get(a.entryBId)];
      expect([...byEntry.get(b.entryAId),...byEntry.get(b.entryBId)].some(p=>people.includes(p))).toBe(false);
    }
  });

  it("rejects an impossible destination, unplanned date, or absent destination court without touching the snapshot",()=>{
    const {local}=makeFixture();
    const before=structuredClone(local);
    const carry={...input,resumeDate:"2026-11-16",resumeAt:"09:00",resumeEnd:"09:40",targetCourts:[1]};
    expect(previewDaySuspension(local,carry).canApply).toBe(false);
    expect(previewDaySuspension(local,{...carry,resumeDate:"2026-11-17",resumeEnd:"15:00"}).conflicts).toContain("SUSPENSION_DESTINATION_DAY_NOT_PLANNED");
    expect(previewDaySuspension(local,{...carry,targetCourts:[]}).conflicts).toContain("SUSPENSION_DESTINATION_WINDOW_INVALID");
    expect(previewDaySuspension(local,{...carry,scope:"overlap"}).conflicts).toContain("SUSPENSION_CROSS_DAY_SCOPE");
    expect(local).toEqual(before);
  });

  it("blocks in-progress, explicitly locked, unsupported Team and insufficient capacity without changing state", () => {
    const {local}=makeFixture();
    const inProgress=structuredClone(local);
    (inProgress.workspace.standard.matches as any[]).find(m=>m.status!=="finished")!.status="in_progress";
    expect(previewDaySuspension(inProgress,input).conflicts).toContain("SUSPENSION_IN_PROGRESS");
    const lock=structuredClone(local);
    const affected=(lock.workspace.schedule.schedule as any[]).filter(r=>r.categoryId==="c1")[1]!;
    setScheduleUnitLocked(lock,affected.scheduleUnitId,true);
    expect(previewDaySuspension(lock,input).conflicts[0]).toContain("SUSPENSION_AFFECTED_LOCKED");
    const team=structuredClone(local);
    team.team.categories=[{id:"team",encounters:[{id:"e"}]}];
    expect(previewDaySuspension(team,input).conflicts).toContain("SUSPENSION_TEAM_UNSUPPORTED");
    const tight=makeFixture({end:"11:00"}).local;
    const original=structuredClone(tight);
    const blocked=previewDaySuspension(tight,input);
    expect(blocked.canApply).toBe(false);
    expect(tight).toEqual(original);
  });
});

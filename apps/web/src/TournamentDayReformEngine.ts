/* eslint-disable @typescript-eslint/no-explicit-any */
import { resolveOperationalRest, resolveScheduleWaitStrategy } from "./TournamentDayScheduleDefaults";
import { actualTeamPlayerIds } from "./TeamResultParticipants";
import {
  buildCompetitionFromGroups,
  generateFinalPhase,
  generateGlobalTournamentSchedule,
  progressEncounterSources,
  generateTeamRoundRobinEncounters,
  teamRubberWaves,
  teamInitialRubberReady,
  knockoutRoundLabel,
  nextPowerOfTwo,
  standardSeedOrder,
  type GlobalScheduleBreak,
  type GlobalScheduleClosedCourt,
  type GlobalScheduleConflict,
  type GlobalScheduleLock,
  type GlobalScheduleUnit,
  type Competition,
  type CompetitionEncounter,
  type TeamFormat,
  type TeamRosterMember,
} from "@huau/core";
import {
  addLocalPlayer,
  addLocalStandardEntry,
  cloneDay,
  createLocalTeam,
  generateLocalTeamStructure,
  reconcileTournamentDaySnapshot,
  syncStandardCompetition,
  teamFormatPreset,
  updateLocalTeamRoster,
  type TournamentDaySnapshot,
} from "./TournamentDayEngine";

export type DayParticipantOverride = Partial<{
  displayName: string;
  sportGender: "male" | "female" | "unspecified";
  club: string;
  contact: string;
  duprSingles: number;
  duprDoubles: number;
  playerStatus: string;
}> & { updatedAt: number };

export type DayTombstone = {
  reason: "no_show" | "withdrawn_local" | "replaced";
  at: number;
  replacementProfileId?: string | null;
};

export type DayPublicDirty = {
  structure: number;
  live: number;
  lastStructurePublishedAt: number | null;
  lastLivePublishedAt: number | null;
  structureRevision: number;
  liveRevision: number;
};

export type DayLocalMeta = {
  schemaVersion: 1;
  adminBaseRevision: number;
  importedAt: number;
  participantOverrides: Record<string, DayParticipantOverride>;
  participantTombstones: Record<string, DayTombstone>;
  teamOverrides: Record<string, { updatedAt: number; name?: string; roster?: TeamRosterMember[] }>;
  teamTombstones: Record<string, { at: number; reason: string }>;
  localParticipantIds: string[];
  localTeamIds: string[];
  qaFixture?: {
    kind: "national_circuit_105" | "senior_team_75";
    createdAt: number;
  } | null;
  schedule: {
    categoryDates: Record<string, string>;
    lockedUnitIds: string[];
    closedCourts: GlobalScheduleClosedCourt[];
    breaks: GlobalScheduleBreak[];
    lastConflicts: GlobalScheduleConflict[];
    suspensionApplied?: boolean;
  };
  publicDirty: DayPublicDirty;
  adminBase: {
    participants: Record<string, string>;
    standardEntries: Record<string, string>;
    teams: Record<string, string>;
  };
};

export type TournamentDayReformSnapshot = TournamentDaySnapshot & { localMeta?: DayLocalMeta };

export type ParticipantImpact = {
  profileId: string;
  structuredCategoryIds: string[];
  scheduledRows: number;
  finishedMatches: number;
  dangerous: boolean;
};

export type AdminMergeItem = {
  kind:
    | "participant_new"
    | "participant_cancelled"
    | "participant_modified"
    | "standard_entry_new"
    | "standard_entry_modified"
    | "standard_entry_cancelled"
    | "team_new"
    | "team_modified"
    | "team_cancelled";
  id: string;
  label: string;
  safe: boolean;
  conflict: boolean;
  detail: string;
};

export type AdminMergePreview = {
  items: AdminMergeItem[];
  summary: {
    participantNew: number;
    participantCancelled: number;
    participantModified: number;
    registrationNew: number;
    registrationModified: number;
    registrationCancelled: number;
    teamNew: number;
    teamModified: number;
    teamCancelled: number;
    conflicts: number;
  };
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function participantFingerprint(player: any) {
  return stableJson({
    displayName: player.displayName ?? "",
    sportGender: player.sportGender ?? "unspecified",
    club: player.club ?? "",
    contact: player.contact ?? "",
    duprSingles: Number(player.duprSingles ?? 0),
    duprDoubles: Number(player.duprDoubles ?? 0),
    playerStatus: player.playerStatus ?? "confirmed",
  });
}

function teamFingerprint(entry: any) {
  return stableJson({
    displayName: entry.displayName ?? "",
    roster: [...(entry.roster ?? [])]
      .map((member: any) => ({ personId: member.personId, role: member.role, sportGender: member.sportGender }))
      .sort((a, b) => String(a.personId).localeCompare(String(b.personId))),
  });
}

function standardEntryFingerprint(entry: any) {
  return stableJson({
    categoryId: String(entry.categoryId ?? ""),
    displayName: String(entry.displayName ?? ""),
    status: String(entry.status ?? ""),
    sourceKind: String(entry.sourceKind ?? ""),
    sourceKey: String(entry.sourceKey ?? ""),
    localProfileIds: Array.isArray(entry.localProfileIds) ? entry.localProfileIds.map(String).sort() : [],
    participantIds: String(entry.participantIds ?? ""),
    members: String(entry.members ?? ""),
  });
}

function currentAdminBase(snapshot: TournamentDayReformSnapshot) {
  const participants = Object.fromEntries(
    (snapshot.workspace.participants.players as any[])
      .filter((player) => !String(player.id).startsWith("local-player:"))
      .map((player) => [String(player.id), participantFingerprint(player)]),
  );
  const standardEntries = Object.fromEntries(
    (snapshot.workspace.standard.entries as any[])
      .filter((entry) => !String(entry.id).startsWith("local-entry:"))
      .map((entry) => [String(entry.id), standardEntryFingerprint(entry)]),
  );
  const teams = Object.fromEntries(
    (snapshot.team.categories as any[]).flatMap((category) =>
      (category.entries ?? [])
        .filter((entry: any) => !String(entry.id).startsWith("local-team:"))
        .map((entry: any) => [String(entry.id), teamFingerprint(entry)]),
    ),
  );
  return { participants, standardEntries, teams };
}

export function ensureDayLocalMeta(snapshot: TournamentDayReformSnapshot): DayLocalMeta {
  if (!snapshot.localMeta) {
    snapshot.localMeta = {
      schemaVersion: 1,
      adminBaseRevision: Number(snapshot.baseRevision ?? 0),
      importedAt: Date.now(),
      participantOverrides: {},
      participantTombstones: {},
      teamOverrides: {},
      teamTombstones: {},
      localParticipantIds: [],
      localTeamIds: [],
      qaFixture: null,
      schedule: { categoryDates: {}, lockedUnitIds: [], closedCourts: [], breaks: [], lastConflicts: [] },
      publicDirty: {
        structure: 0,
        live: 0,
        lastStructurePublishedAt: null,
        lastLivePublishedAt: null,
        structureRevision: 0,
        liveRevision: 0,
      },
      adminBase: currentAdminBase(snapshot),
    };
  }
  snapshot.localMeta.schemaVersion = 1;
  snapshot.localMeta.adminBaseRevision ??= Number(snapshot.baseRevision ?? 0);
  snapshot.localMeta.importedAt ??= Date.now();
  snapshot.localMeta.participantOverrides ??= {};
  snapshot.localMeta.participantTombstones ??= {};
  snapshot.localMeta.teamOverrides ??= {};
  snapshot.localMeta.teamTombstones ??= {};
  snapshot.localMeta.localParticipantIds ??= [];
  snapshot.localMeta.localTeamIds ??= [];
  snapshot.localMeta.qaFixture ??= null;
  snapshot.localMeta.schedule ??= { categoryDates: {}, lockedUnitIds: [], closedCourts: [], breaks: [], lastConflicts: [] };
  snapshot.localMeta.schedule.categoryDates ??= {};
  snapshot.localMeta.publicDirty ??= {
    structure: 0,
    live: 0,
    lastStructurePublishedAt: null,
    lastLivePublishedAt: null,
    structureRevision: 0,
    liveRevision: 0,
  };
  snapshot.localMeta.adminBase ??= currentAdminBase(snapshot);
  snapshot.localMeta.adminBase.participants ??= {};
  snapshot.localMeta.adminBase.standardEntries ??= Object.fromEntries(
    (snapshot.workspace.standard.entries as any[])
      .filter((entry) => !String(entry.id).startsWith("local-entry:"))
      .map((entry) => [String(entry.id), standardEntryFingerprint(entry)]),
  );
  snapshot.localMeta.adminBase.teams ??= {};
  return snapshot.localMeta;
}

export function initializeReformSnapshot(snapshot: TournamentDayReformSnapshot) {
  reconcileTournamentDaySnapshot(snapshot);
  ensureDayLocalMeta(snapshot);
  return snapshot;
}

export function markStructureDirty(snapshot: TournamentDayReformSnapshot, amount = 1) {
  ensureDayLocalMeta(snapshot).publicDirty.structure += Math.max(1, amount);
}

export function markLiveDirty(snapshot: TournamentDayReformSnapshot, amount = 1) {
  ensureDayLocalMeta(snapshot).publicDirty.live += Math.max(1, amount);
}

export function activeDayParticipantCount(
  snapshot: TournamentDayReformSnapshot,
) {
  const meta = ensureDayLocalMeta(snapshot);

  return (snapshot.workspace.participants.players as any[]).filter(
    (player) => {
      const id = String(player.id);
      const status = String(
        player.playerStatus ?? "confirmed",
      );

      if (meta.participantTombstones[id]) return false;

      return ![
        "no_show",
        "withdrawn",
        "withdrawn_local",
        "withdrawn_admin",
        "rejected",
      ].includes(status);
    },
  ).length;
}

export function isDayQaFixture(
  snapshot: TournamentDayReformSnapshot,
) {
  return Boolean(ensureDayLocalMeta(snapshot).qaFixture);
}

export function markStructurePublished(snapshot: TournamentDayReformSnapshot, at = Date.now()) {
  const dirty = ensureDayLocalMeta(snapshot).publicDirty;
  dirty.structure = 0;
  dirty.structureRevision += 1;
  dirty.lastStructurePublishedAt = at;
}

export function markLivePublished(snapshot: TournamentDayReformSnapshot, at = Date.now()) {
  const dirty = ensureDayLocalMeta(snapshot).publicDirty;
  dirty.live = 0;
  dirty.liveRevision += 1;
  dirty.lastLivePublishedAt = at;
}

export function participantImpact(snapshot: TournamentDayReformSnapshot, profileId: string): ParticipantImpact {
  const categories = new Set<string>();
  const assignments = snapshot.workspace.participants.playerCategories as any[];
  assignments.filter((row) => row.playerProfileId === profileId || row.partnerProfileId === profileId).forEach((row) => categories.add(String(row.categoryId)));
  const player = (snapshot.workspace.participants.players as any[]).find((row) => row.id === profileId);
  const personKeys = new Set([profileId, player?.organizationPersonId, player?.userId].filter(Boolean).map(String));
  for (const category of snapshot.team.categories as any[]) {
    if ((category.entries ?? []).some((entry: any) => (entry.roster ?? []).some((member: any) => personKeys.has(String(member.personId))))) categories.add(String(category.id));
  }
  const structuredCategoryIds = [...categories].filter((categoryId) => {
    const standard = (snapshot.workspace.standard.competitions as any[]).find((row) => row.categoryId === categoryId);
    const team = (snapshot.team.categories as any[]).find((row) => row.id === categoryId);
    return Boolean(standard?.encounters?.length || team?.encounters?.length);
  });
  const teamEntryIds = new Set<string>();
  for (const category of snapshot.team.categories as any[]) {
    for (const entry of category.entries ?? []) {
      if ((entry.roster ?? []).some((member: any) => personKeys.has(String(member.personId)))) {
        teamEntryIds.add(String(entry.id));
      }
    }
  }
  const schedule = snapshot.workspace.schedule.schedule as any[];
  const affectedScheduleUnits = new Set<string>();
  for (const row of schedule) {
    if (!categories.has(String(row.categoryId))) continue;
    const standardHit = [row.entryAId, row.entryBId].some(
      (id) => id && standardEntryContainsProfile(snapshot, String(id), profileId),
    );
    const teamHit = [row.entryAId, row.entryBId].some(
      (id) => id && teamEntryIds.has(String(id)),
    );
    if (standardHit || teamHit) {
      affectedScheduleUnits.add(String(row.scheduleUnitId ?? row.encounterId ?? row.id));
    }
  }
  const scheduledRows = affectedScheduleUnits.size;
  const finishedMatches =
    (snapshot.workspace.standard.matches as any[]).filter(
      (match) =>
        match.status === "finished" &&
        categories.has(String(match.categoryId)) &&
        [match.entryAId, match.entryBId].some(
          (id) => id && standardEntryContainsProfile(snapshot, String(id), profileId),
        ),
    ).length +
    (snapshot.team.categories as any[])
      .flatMap((category) => category.encounters ?? [])
      .filter(
        (encounter: any) =>
          teamEntryIds.has(String(encounter.entryAId)) ||
          teamEntryIds.has(String(encounter.entryBId)),
      )
      .flatMap((encounter: any) => encounter.matches ?? [])
      .filter((match: any) => match.status === "finished").length;
  return { profileId, structuredCategoryIds, scheduledRows, finishedMatches, dangerous: finishedMatches > 0 };
}

function standardEntryContainsProfile(snapshot: TournamentDayReformSnapshot, entryId: string, profileId: string) {
  const entry = (snapshot.workspace.standard.entries as any[]).find(
    (row) => String(row.id) === entryId,
  );
  if (!entry) return false;

  const player = (snapshot.workspace.participants.players as any[]).find(
    (row) => String(row.id) === profileId,
  );

  const personKeys = new Set(
    [
      profileId,
      player?.organizationPersonId,
      player?.userId,
    ]
      .filter(Boolean)
      .map(String),
  );

  if (
    Array.isArray(entry.localProfileIds) &&
    entry.localProfileIds.some((value: unknown) => personKeys.has(String(value)))
  ) {
    return true;
  }

  const sourceKey = String(entry.sourceKey ?? "");
  if (sourceKey && personKeys.has(sourceKey)) return true;

  if (entry.sourceKind === "legacy_pair" && sourceKey) {
    if (
      sourceKey
        .split(":")
        .filter(Boolean)
        .some((value: string) => personKeys.has(value))
    ) {
      return true;
    }
  }

  const participantIds = Array.isArray(entry.participantIds)
    ? entry.participantIds.map(String)
    : String(entry.participantIds ?? "")
        .split("|")
        .map((value) => value.trim())
        .filter(Boolean);

  return participantIds.some((value: string) => personKeys.has(value));
}

export function addDayParticipant(snapshot: TournamentDayReformSnapshot, input: {
  name: string;
  sportGender: "male" | "female" | "unspecified";
  club?: string;
  contact?: string;
  duprSingles?: number;
  duprDoubles?: number;
  categoryIds?: string[];
}) {
  const before = new Set((snapshot.workspace.participants.players as any[]).map((row) => String(row.id)));
  addLocalPlayer(snapshot, {
    name: input.name,
    sportGender: input.sportGender,
    club: input.club ?? "",
    contact: input.contact ?? "",
    duprSingles: Number(input.duprSingles ?? 0),
    duprDoubles: Number(input.duprDoubles ?? 0),
    categoryId: null,
  });
  const player = (snapshot.workspace.participants.players as any[]).find((row) => !before.has(String(row.id)));
  if (!player) throw new Error("DAY_PARTICIPANT_CREATE_FAILED");
  const meta = ensureDayLocalMeta(snapshot);
  if (!meta.localParticipantIds.includes(String(player.id))) meta.localParticipantIds.push(String(player.id));
  for (const categoryId of input.categoryIds ?? []) {
    assignParticipantToCategory(snapshot, String(player.id), categoryId);
  }
  markStructureDirty(snapshot);
  return player;
}

export function updateDayParticipant(snapshot: TournamentDayReformSnapshot, profileId: string, patch: Partial<{
  displayName: string;
  sportGender: "male" | "female" | "unspecified";
  club: string;
  contact: string;
  duprSingles: number;
  duprDoubles: number;
  playerStatus: string;
}>) {
  const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
  if (!player) throw new Error("DAY_PARTICIPANT_NOT_FOUND");
  Object.assign(player, patch);
  const meta = ensureDayLocalMeta(snapshot);
  if (!meta.localParticipantIds.includes(profileId)) {
    meta.participantOverrides[profileId] = { ...(meta.participantOverrides[profileId] ?? { updatedAt: Date.now() }), ...patch, updatedAt: Date.now() };
  }
  for (const profile of snapshot.team.profiles as any[]) {
    if (String(profile.id) === profileId || String(profile.personId) === String(player.organizationPersonId)) {
      if (patch.displayName !== undefined) profile.displayName = patch.displayName;
      if (patch.sportGender !== undefined) profile.sportGender = patch.sportGender;
      if (patch.duprSingles !== undefined) profile.duprSingles = patch.duprSingles;
      if (patch.duprDoubles !== undefined) profile.duprDoubles = patch.duprDoubles;
    }
  }
  markStructureDirty(snapshot);
}

export function setParticipantNoShow(snapshot: TournamentDayReformSnapshot, profileId: string, reason: DayTombstone["reason"] = "no_show") {
  const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
  if (!player) throw new Error("DAY_PARTICIPANT_NOT_FOUND");
  const impact = participantImpact(snapshot, profileId);
  player.playerStatus = reason === "no_show" ? "no_show" : "withdrawn_local";
  ensureDayLocalMeta(snapshot).participantTombstones[profileId] = { reason, at: Date.now() };
  if (!impact.dangerous) {
    const affectedCategoryIds = new Set(
      (snapshot.workspace.participants.playerCategories as any[])
        .filter((row) => String(row.playerProfileId) === profileId || String(row.partnerProfileId) === profileId)
        .map((row) => String(row.categoryId)),
    );
    snapshot.workspace.standard.entries = (snapshot.workspace.standard.entries as any[]).filter(
      (entry) => !standardEntryContainsProfile(snapshot, String(entry.id), profileId),
    );
    snapshot.workspace.participants.playerCategories = (snapshot.workspace.participants.playerCategories as any[]).filter(
      (row) => String(row.playerProfileId) !== profileId && String(row.partnerProfileId) !== profileId,
    );
    const personId = String(player.organizationPersonId ?? profileId);
    for (const category of snapshot.team.categories as any[]) {
      for (const entry of category.entries ?? []) {
        const before = (entry.roster ?? []).length;
        entry.roster = (entry.roster ?? []).filter((member: any) => String(member.personId) !== personId);
        if (entry.roster.length !== before) {
          affectedCategoryIds.add(String(category.id));
          for (const encounter of category.encounters ?? []) {
            encounter.lineups = (encounter.lineups ?? []).filter((lineup: any) => String(lineup.entryId) !== String(entry.id));
          }
        }
      }
    }
    for (const categoryId of affectedCategoryIds) {
      snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[]).filter(
        (row) => String(row.categoryId) !== categoryId,
      );
    }
    reconcileTournamentDaySnapshot(snapshot);
  }
  markStructureDirty(snapshot);
  return impact;
}

export function restoreParticipant(snapshot: TournamentDayReformSnapshot, profileId: string) {
  const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
  if (!player) throw new Error("DAY_PARTICIPANT_NOT_FOUND");
  player.playerStatus = "confirmed";
  delete ensureDayLocalMeta(snapshot).participantTombstones[profileId];
  markStructureDirty(snapshot);
}

export function assignParticipantToCategory(snapshot: TournamentDayReformSnapshot, profileId: string, categoryId: string) {
  const category = (snapshot.workspace.core.categories as any[]).find((row) => String(row.id) === categoryId);
  if (!category) throw new Error("DAY_CATEGORY_NOT_FOUND");

  const competition = (snapshot.workspace.standard.competitions as any[]).find(
    (row) => String(row.categoryId) === categoryId,
  );
  const teamCategory = (snapshot.team.categories as any[]).find(
    (row) => String(row.id) === categoryId,
  );

  const hasResults = Boolean(
    competition?.encounters?.some((encounter: any) =>
      ["finished", "in_progress"].includes(String(encounter.status)),
    ) ||
    teamCategory?.encounters?.some((encounter: any) =>
      (encounter.matches ?? []).some(
        (match: any) =>
          match.resultStatus ||
          ["finished", "in_progress"].includes(String(match.status)),
      ),
    ),
  );

  if (hasResults) {
    throw new Error("DAY_CATEGORY_ASSIGN_HAS_RESULTS");
  }

  const assignments = snapshot.workspace.participants.playerCategories as any[];
  if (!assignments.some((row) => String(row.playerProfileId) === profileId && String(row.categoryId) === categoryId)) {
    assignments.push({ playerProfileId: profileId, categoryId, partnerProfileId: null, source: "day" });
  }
  if (category.entryType === "individual") {
    const exists = (snapshot.workspace.standard.entries as any[]).some((entry) => String(entry.categoryId) === categoryId && standardEntryContainsProfile(snapshot, String(entry.id), profileId));
    if (!exists) {
      const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
      addLocalStandardEntry(snapshot, {
        categoryId,
        profileIds: [profileId],
        rating: Math.max(Number(player?.duprSingles ?? 0), Number(player?.duprDoubles ?? 0)),
      });
    }
  }

  // Si ya existía una estructura previa, reconcile detecta que el set
  // de entries cambió y la invalida antes de que quede un cuadro viejo.
  reconcileTournamentDaySnapshot(snapshot);
  markStructureDirty(snapshot);
}

export function removeParticipantFromCategory(snapshot: TournamentDayReformSnapshot, profileId: string, categoryId: string) {
  const competition = (snapshot.workspace.standard.competitions as any[]).find((row) => String(row.categoryId) === categoryId);
  const teamCategory = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  const hasResults = Boolean(
    competition?.encounters?.some((encounter: any) => ["finished", "in_progress"].includes(encounter.status)) ||
    teamCategory?.encounters?.some((encounter: any) => (encounter.matches ?? []).some((match: any) => match.resultStatus)),
  );
  if (hasResults) throw new Error("DAY_CATEGORY_REMOVE_HAS_RESULTS");
  snapshot.workspace.participants.playerCategories = (snapshot.workspace.participants.playerCategories as any[]).filter((row) => !(String(row.playerProfileId) === profileId && String(row.categoryId) === categoryId));
  snapshot.workspace.standard.entries = (snapshot.workspace.standard.entries as any[]).filter((entry) => !(String(entry.categoryId) === categoryId && standardEntryContainsProfile(snapshot, String(entry.id), profileId)));
  if (teamCategory) {
    const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
    const personId = String(player?.organizationPersonId ?? profileId);
    for (const entry of teamCategory.entries ?? []) {
      entry.roster = (entry.roster ?? []).filter(
        (member: any) => String(member.personId) !== personId,
      );
    }
  }

  // Un cambio de nómina pre-start invalida el cronograma de esa
  // categoría. En Standard, reconcile también elimina una estructura
  // que todavía referencia una entry retirada.
  snapshot.workspace.schedule.schedule = (
    snapshot.workspace.schedule.schedule as any[]
  ).filter((row) => String(row.categoryId) !== categoryId);

  reconcileTournamentDaySnapshot(snapshot);
  markStructureDirty(snapshot);
}

export function createDayTeam(snapshot: TournamentDayReformSnapshot, categoryId: string, name: string) {
  const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  if (!category) throw new Error("TEAM_CATEGORY_NOT_FOUND");
  const before = new Set((category.entries ?? []).map((row: any) => String(row.id)));
  createLocalTeam(snapshot, categoryId, name);
  const created = (category.entries ?? []).find((row: any) => !before.has(String(row.id)));
  if (!created) throw new Error("DAY_TEAM_CREATE_FAILED");
  ensureDayLocalMeta(snapshot).localTeamIds.push(String(created.id));
  markStructureDirty(snapshot);
  return created;
}

export function updateDayTeam(snapshot: TournamentDayReformSnapshot, categoryId: string, entryId: string, input: { name?: string; roster?: TeamRosterMember[] }) {
  const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  const entry = category?.entries?.find((row: any) => String(row.id) === entryId);
  if (!entry) throw new Error("DAY_TEAM_NOT_FOUND");
  if (input.name !== undefined) entry.displayName = input.name.trim();
  if (input.roster !== undefined) updateLocalTeamRoster(snapshot, categoryId, entryId, input.roster);
  const meta = ensureDayLocalMeta(snapshot);
  if (!meta.localTeamIds.includes(entryId)) meta.teamOverrides[entryId] = { updatedAt: Date.now(), ...input };
  markStructureDirty(snapshot);
}

export function deleteDayTeam(snapshot: TournamentDayReformSnapshot, categoryId: string, entryId: string) {
  const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  const entry = category?.entries?.find((row: any) => String(row.id) === entryId);
  if (!entry) throw new Error("DAY_TEAM_NOT_FOUND");
  if ((category.encounters ?? []).some((encounter: any) => [encounter.entryAId, encounter.entryBId].includes(entryId) && (encounter.matches ?? []).some((match: any) => match.resultStatus))) {
    throw new Error("DAY_TEAM_DELETE_HAS_RESULTS");
  }
  category.entries = category.entries.filter((row: any) => String(row.id) !== entryId);
  category.groups = (category.groups ?? []).filter((row: any) => String(row.entryId) !== entryId);
  if (!ensureDayLocalMeta(snapshot).localTeamIds.includes(entryId)) ensureDayLocalMeta(snapshot).teamTombstones[entryId] = { at: Date.now(), reason: "deleted_local" };
  markStructureDirty(snapshot);
}

function standardEntryParticipantKeys(snapshot: TournamentDayReformSnapshot, entryId: string | null | undefined) {
  if (!entryId) return [];
  const entry = (snapshot.workspace.standard.entries as any[]).find((row) => String(row.id) === String(entryId));
  if (!entry) return [String(entryId)];
  const ids = new Set<string>();
  if (Array.isArray(entry.localProfileIds)) entry.localProfileIds.forEach((id: unknown) => ids.add(String(id)));
  String(entry.participantIds ?? "").split("|").map((value) => value.trim()).filter(Boolean).forEach((value) => ids.add(value));
  if (entry.sourceKey) ids.add(String(entry.sourceKey));
  return [...ids];
}

function teamEntryParticipantKeys(category: any, entryId: string | null | undefined) {
  const entry = category.entries?.find((row: any) => String(row.id) === String(entryId));
  return (entry?.roster ?? []).map((member: any) => String(member.personId));
}

function dayDate(snapshot: TournamentDayReformSnapshot, category: any) {
  const categoryId = String(category?.id ?? "");
  const override = categoryId
    ? ensureDayLocalMeta(snapshot).schedule.categoryDates[categoryId]
    : undefined;
  if (override) return String(override);
  if (category?.scheduledDate) return String(category.scheduledDate);
  const raw = Number(snapshot.workspace.core.tournament.startAt ?? Date.now());
  return new Date(raw < 10_000_000_000 ? raw * 1000 : raw).toISOString().slice(0, 10);
}

function moveUnixToCalendarDate(value: number, targetDate: string) {
  const raw = Number(value);
  const seconds = raw < 10_000_000_000;
  const date = new Date(seconds ? raw * 1000 : raw);
  const [year, month, day] = targetDate.split("-").map(Number);
  if (!year || !month || !day) throw new Error("SCHEDULE_CATEGORY_DATE_INVALID");
  date.setFullYear(year, month - 1, day);
  return seconds ? Math.floor(date.getTime() / 1000) : date.getTime();
}

function syncScheduleRowTargets(snapshot: TournamentDayReformSnapshot, row: any) {
  if (String(row.categoryEntryType) === "team") {
    const category = (snapshot.team.categories as any[]).find(
      (candidate) => String(candidate.id) === String(row.categoryId),
    );
    const encounter = category?.encounters?.find(
      (candidate: any) => String(candidate.id) === String(row.encounterId),
    );
    const match = encounter?.matches?.find(
      (candidate: any) => String(candidate.id) === String(row.matchId),
    );
    if (match) {
      match.scheduleStart = Number(row.startAt);
      match.scheduleEnd = Number(row.endAt);
      match.courtLabel = row.courtLabel ?? null;
      match.scheduleStatus = row.status ?? "bound";
    }
    return;
  }

  const match = (snapshot.workspace.standard.matches as any[]).find(
    (candidate) =>
      String(candidate.categoryId) === String(row.categoryId) &&
      (
        String(candidate.matchId ?? "") === String(row.matchId ?? "") ||
        String(candidate.encounterId ?? "") === String(row.encounterId ?? "")
      ),
  );
  if (match) {
    match.scheduleStart = Number(row.startAt);
    match.scheduleEnd = Number(row.endAt);
    match.courtLabel = row.courtLabel ?? null;
  }
}

export function setCategoryScheduleDate(
  snapshot: TournamentDayReformSnapshot,
  categoryId: string,
  targetDate: string,
) {
  if (ensureDayLocalMeta(snapshot).schedule.suspensionApplied) throw new Error("SUSPENSION_USE_PREVIEW_OR_BACKUP");
  const normalized = String(targetDate ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw new Error("SCHEDULE_CATEGORY_DATE_INVALID");
  }

  const categoryExists = (snapshot.workspace.core.categories as any[]).some(
    (category) => String(category.id) === String(categoryId),
  );
  if (!categoryExists) throw new Error("SCHEDULE_CATEGORY_NOT_FOUND");

  const meta = ensureDayLocalMeta(snapshot);
  const hadPrevious = Object.prototype.hasOwnProperty.call(meta.schedule.categoryDates, categoryId);
  const previousDate = meta.schedule.categoryDates[categoryId];
  const rows = (snapshot.workspace.schedule.schedule as any[]).filter(
    (row) => String(row.categoryId) === String(categoryId),
  );
  const backup = rows.map((row) => ({
    row,
    startAt: row.startAt,
    endAt: row.endAt,
    courtLabel: row.courtLabel,
  }));

  meta.schedule.categoryDates[categoryId] = normalized;
  for (const row of rows) {
    const duration = Number(row.endAt) - Number(row.startAt);
    row.startAt = moveUnixToCalendarDate(Number(row.startAt), normalized);
    row.endAt = Number(row.startAt) + duration;
    syncScheduleRowTargets(snapshot, row);
  }

  const conflicts = rows.length ? validateGlobalSchedule(snapshot) : [];
  if (conflicts.length) {
    if (hadPrevious && previousDate) meta.schedule.categoryDates[categoryId] = previousDate;
    else delete meta.schedule.categoryDates[categoryId];
    for (const item of backup) {
      item.row.startAt = item.startAt;
      item.row.endAt = item.endAt;
      item.row.courtLabel = item.courtLabel;
      syncScheduleRowTargets(snapshot, item.row);
    }
    throw new Error(
      `SCHEDULE_CATEGORY_DATE_CONFLICT:${conflicts.map((conflict) => conflict.unitId).join(",")}`,
    );
  }

  markStructureDirty(snapshot);
}


function scheduleClockValue(value: string | null | undefined) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function laterScheduleClock(...values: Array<string | null | undefined>) {
  const valid = values
    .map((value) => ({ value: String(value ?? "").trim(), minute: scheduleClockValue(value) }))
    .filter((row): row is { value: string; minute: number } => row.minute !== null);
  if (!valid.length) return "";
  valid.sort((a, b) => b.minute - a.minute);
  return valid[0]!.value;
}

function earlierScheduleClock(...values: Array<string | null | undefined>) {
  const valid = values
    .map((value) => ({ value: String(value ?? "").trim(), minute: scheduleClockValue(value) }))
    .filter((row): row is { value: string; minute: number } => row.minute !== null);
  if (!valid.length) return "";
  valid.sort((a, b) => a.minute - b.minute);
  return valid[0]!.value;
}

function applySchedulePolicy(
  snapshot: TournamentDayReformSnapshot,
  units: GlobalScheduleUnit[],
): GlobalScheduleUnit[] {
  const settings = snapshot.workspace.core.settings as any;
  const policy = settings.schedulePolicy as
    | {
        mode?: string;
        categories?: Record<string, any>;
        days?: Record<string, {
          start?: string;
          end?: string;
          courts?: number;
          finalCourt?: number | null;
        }>;
      }
    | undefined;
  if (!policy || !policy.categories) return units;

  const mode = String(policy.mode ?? "efficiency");
  const groupOrder = new Map<string, Map<string, number>>();
  for (const categoryId of new Set(units.map((unit) => unit.categoryId))) {
    const groups = [...new Map(
      units
        .filter((unit) => unit.categoryId === categoryId && unit.groupId)
        .map((unit) => [String(unit.groupId), String(unit.groupName ?? unit.groupId)] as const),
    ).entries()]
      .sort((a, b) => a[1].localeCompare(b[1]));
    groupOrder.set(categoryId, new Map(groups.map(([id], index) => [id, index + 1])));
  }

  const manualFlowMeta = new Map<
    string,
    { notBefore: string; reservationBlock: number; reservationOrder: number }
  >();
  if (mode === "manual_flow") {
    for (const phase of ["group", "final"] as const) {
      const representativeDate = new Map<string, string>();

      for (const unit of units) {
        const unitPhase = unit.stage === "group" ? "group" : "final";
        if (unitPhase !== phase) continue;
        if (!representativeDate.has(unit.categoryId)) {
          representativeDate.set(unit.categoryId, unit.date);
        }
      }

      const ordered = [...representativeDate.entries()]
        .map(([categoryId, fallbackDate]) => {
          const rule = policy.categories?.[categoryId] ?? {};
          const order = Math.max(
            1,
            Number(
              phase === "group"
                ? rule.groupOrder ?? rule.order ?? 999
                : rule.finalOrder ?? rule.order ?? 999,
            ),
          );
          const configuredDate = String(
            phase === "group"
              ? rule.groupDate ?? ""
              : rule.finalFollowsGroups
                ? rule.groupDate ?? ""
                : rule.finalDate ?? "",
          ).trim();
          const date =
            /^\d{4}-\d{2}-\d{2}$/.test(configuredDate)
              ? configuredDate
              : fallbackDate;
          const configuredStart = String(
            phase === "group"
              ? rule.groupNotBefore ?? rule.notBefore ?? ""
              : rule.finalFollowsGroups
                ? ""
                : rule.finalNotBefore ?? rule.notBefore ?? "",
          ).trim();
          const explicitStart =
            /^\d{2}:\d{2}$/.test(configuredStart)
              ? configuredStart
              : "";

          return { categoryId, order, date, explicitStart };
        })
        .sort(
          (a, b) =>
            a.order - b.order ||
            a.categoryId.localeCompare(b.categoryId),
        );

      const anchorByDate = new Map<string, string>();
      const blockStateByDate = new Map<
        string,
        { block: number; explicitAnchor: string | null }
      >();

      for (const row of ordered) {
        const state = blockStateByDate.get(row.date) ?? {
          block: 0,
          explicitAnchor: null,
        };

        if (row.explicitStart) {
          if (state.explicitAnchor !== row.explicitStart) {
            state.block += 1;
            state.explicitAnchor = row.explicitStart;
          }
          anchorByDate.set(row.date, row.explicitStart);
        } else {
          state.block += 1;
          state.explicitAnchor = null;
        }

        blockStateByDate.set(row.date, state);
        const dayStart = String(
          policy.days?.[row.date]?.start ??
            settings.dailyStart ??
            "09:00",
        );
        const effectiveStart =
          row.explicitStart ||
          anchorByDate.get(row.date) ||
          dayStart;

        manualFlowMeta.set(`${phase}:${row.categoryId}`, {
          notBefore: effectiveStart,
          reservationBlock: Math.max(1, state.block),
          reservationOrder: row.order,
        });
      }
    }
  }

  return units.map((unit) => {
    const rule = policy.categories?.[unit.categoryId] ?? {};
    const postGroup = unit.stage !== "group";
    const unitRound = Math.max(1, Number(unit.roundNumber ?? 1));
    const configuredFinalSplitRound = Math.max(
      1,
      Number(rule.finalSplitRound ?? 1),
    );
    const splitFinals =
      postGroup &&
      !rule.finalFollowsGroups &&
      configuredFinalSplitRound > 1;
    const finalStaysWithGroups =
      splitFinals &&
      unitRound < configuredFinalSplitRound;
    const attachedToGroupDay =
      postGroup &&
      (Boolean(rule.finalFollowsGroups) || finalStaysWithGroups);
    const legacyOrder = Math.max(1, Number(rule.order ?? 999));
    const operationalOrder = Math.max(
      1,
      Number(postGroup ? rule.finalOrder ?? legacyOrder : rule.groupOrder ?? legacyOrder),
    );
    const phase =
      mode === "manual_flow"
        ? 0
        : mode === "categories"
          ? legacyOrder
          : mode === "blocks"
            ? Math.max(1, Number(rule.phase ?? 1))
            : 0;

    const dateCandidate = String(
      postGroup
        ? attachedToGroupDay
          ? rule.groupDate ?? ""
          : rule.finalDate ?? ""
        : rule.groupDate ?? "",
    ).trim();
    const resolvedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateCandidate)
      ? dateCandidate
      : unit.date;
    const explicitNotBefore = String(
      postGroup
        ? attachedToGroupDay
          ? ""
          : rule.finalNotBefore ?? rule.notBefore ?? ""
        : rule.groupNotBefore ?? rule.notBefore ?? "",
    ).trim();
    const flowMeta =
      mode === "manual_flow"
        ? manualFlowMeta.get(
            `${postGroup && !attachedToGroupDay ? "final" : "group"}:${unit.categoryId}`,
          )
        : undefined;
    const inheritedNotBefore = flowMeta?.notBefore ?? "";
    const dayPolicy = policy.days?.[resolvedDate] ?? {};
    const dayStart = String(dayPolicy.start ?? settings.dailyStart ?? "09:00");
    const dayEnd = String(dayPolicy.end ?? settings.dailyEnd ?? "20:00");
    const notBeforeCandidate = laterScheduleClock(
      explicitNotBefore || inheritedNotBefore,
      dayStart,
    );
    const phaseNotAfter = String(
      postGroup
        ? attachedToGroupDay
          ? ""
          : rule.finalNotAfter ?? ""
        : rule.groupNotAfter ?? "",
    ).trim();
    const notAfterCandidate = earlierScheduleClock(phaseNotAfter, dayEnd);
    const durationCandidate = Math.max(
      5,
      Number(
        postGroup
          ? rule.finalMatchMinutes ?? (unit.kind === "team" ? unit.rubbers?.[0]?.durationMinutes ?? unit.durationMinutes : unit.durationMinutes)
          : rule.groupMatchMinutes ?? (unit.kind === "team" ? unit.rubbers?.[0]?.durationMinutes ?? unit.durationMinutes : unit.durationMinutes),
      ),
    );

    const { minimum: minimumRestMinutes, preferred: preferredRestMinutes } =
      resolveOperationalRest(settings, rule, postGroup ? "final" : "group");

    const preferredRestSlots = Math.max(
      Number(unit.minimumRestSlots ?? 0),
      Number(rule.preferredRestSlots ?? unit.preferredRestSlots ?? 0),
    );
    const sequence = String(
      postGroup
        ? rule.finalSequence ?? rule.sequence ?? "rounds"
        : rule.groupSequence ?? rule.sequence ?? "rounds",
    );
    let sequenceKey: string | null = null;
    let sequenceIndex: number | null = null;

    if (sequence === "rounds") {
      sequenceKey = `rounds:${unit.categoryId}:${postGroup ? "final" : "group"}`;
      sequenceIndex = Math.max(1, Number(unit.roundNumber ?? 1));
    } else if (
      !postGroup &&
      (sequence === "groups" || sequence === "group_pairs") &&
      unit.groupId
    ) {
      const groupIndex = groupOrder.get(unit.categoryId)?.get(String(unit.groupId)) ?? 1;
      sequenceKey = `groups:${unit.categoryId}`;
      sequenceIndex = sequence === "group_pairs" ? Math.ceil(groupIndex / 2) : groupIndex;
    }

    const phaseMaxCourtsRaw = postGroup
      ? rule.finalReservedCourts ?? rule.finalMaxConcurrentCourts ?? rule.maxConcurrentCourts
      : rule.groupReservedCourts ?? rule.groupMaxConcurrentCourts ?? rule.maxConcurrentCourts;
    const dayCourtCount = Math.max(
      0,
      Math.trunc(Number(dayPolicy.courts ?? 0)),
    );
    const reservedCourts =
      phaseMaxCourtsRaw === null ||
      phaseMaxCourtsRaw === undefined ||
      phaseMaxCourtsRaw === ""
        ? null
        : Math.max(
            1,
            dayCourtCount > 0
              ? Math.min(dayCourtCount, Number(phaseMaxCourtsRaw))
              : Number(phaseMaxCourtsRaw),
          );
    const reservationMode = String(
      postGroup
        ? rule.finalReservationMode ?? rule.reservationMode ?? "strict"
        : rule.groupReservationMode ?? rule.reservationMode ?? "strict",
    ) === "flexible"
      ? "flexible"
      : "strict";
    const phaseName = postGroup ? "final" : "group";
    const attachedFinals = Boolean(rule.finalFollowsGroups);
    const splitPackage =
      !attachedFinals &&
      configuredFinalSplitRound > 1;
    const reservationScope =
      attachedFinals
        ? "full"
        : splitPackage && (!postGroup || finalStaysWithGroups)
          ? "early"
          : phaseName;
    const reservationKey =
      mode === "manual_flow"
        ? `manual:${reservationScope}:${unit.categoryId}`
        : null;
    const reservationRoundKey =
      `${postGroup ? "final" : "group"}:${unitRound}`;
    const reservationRoundOrder =
      (postGroup ? 1000 : 0) + unitRound;
    const configuredAllowedCourts = Array.isArray(rule.allowedCourts)
      ? rule.allowedCourts.map(Number)
      : [];
    const dayAllowedCourts = dayCourtCount > 0
      ? Array.from({ length: dayCourtCount }, (_, index) => index + 1)
      : [];
    const dayFinalCourtRaw = Math.trunc(Number(dayPolicy.finalCourt ?? 0));
    const dayFinalCourt =
      dayFinalCourtRaw >= 1 &&
      (!dayAllowedCourts.length || dayAllowedCourts.includes(dayFinalCourtRaw))
        ? dayFinalCourtRaw
        : 0;
    const forceFinalCourt =
      unit.stage === "final" &&
      dayFinalCourt > 0;

    const allowedCourts = forceFinalCourt
      ? unit.courtSpan === 2
        ? [dayFinalCourt, ...(dayAllowedCourts.length ? dayAllowedCourts : Array.from({length:Math.max(1,Number(snapshot.workspace.core.tournament.courtCount??1))},(_,i)=>i+1)).filter(court => court !== dayFinalCourt && (!configuredAllowedCourts.length || configuredAllowedCourts.includes(court)))]
        : [dayFinalCourt]
      : dayAllowedCourts.length
        ? configuredAllowedCourts.length
          ? configuredAllowedCourts.filter((court: number) =>
              dayAllowedCourts.includes(court),
            )
          : dayAllowedCourts
        : configuredAllowedCourts;
    const preferredCourts = forceFinalCourt
      ? [dayFinalCourt]
      : Array.isArray(rule.preferredCourts)
        ? rule.preferredCourts
            .map(Number)
            .filter((court: number) => !allowedCourts.length || allowedCourts.includes(court))
        : [];
    const exclusiveCourts = Array.isArray(rule.exclusiveCourts)
      ? rule.exclusiveCourts
          .map(Number)
          .filter(
            (court: number) =>
              (!allowedCourts.length || allowedCourts.includes(court)) &&
              (!dayFinalCourt || court !== dayFinalCourt),
          )
      : [];

    return {
      ...unit,
      ...(forceFinalCourt && unit.courtSpan === 2 ? { requiredCourt: dayFinalCourt } : {}),
      date: resolvedDate,
      durationMinutes: durationCandidate,
      ...(unit.rubbers
        ? { rubbers: unit.rubbers.map((rubber) => ({ ...rubber, durationMinutes: durationCandidate })) }
        : {}),
      policyPhase: phase || null,
      policySequenceKey: sequenceKey,
      policySequenceIndex: sequenceIndex,
      continuityKey:
        mode === "manual_flow"
          ? reservationKey
          : mode === "blocks" || mode === "categories"
            ? `${unit.categoryId}:${phase || legacyOrder}`
            : null,
      reservationKey,
      reservationMode: mode === "manual_flow" ? reservationMode : null,
      reservedCourts: mode === "manual_flow" ? reservedCourts : null,
      reservationBlock:
        mode === "manual_flow" ? flowMeta?.reservationBlock ?? operationalOrder : null,
      reservationOrder:
        mode === "manual_flow" ? flowMeta?.reservationOrder ?? operationalOrder : null,
      reservationAdaptive:
        mode === "manual_flow" && reservationMode === "strict"
          ? true
          : null,
      reservationRoundKey:
        mode === "manual_flow" ? reservationRoundKey : null,
      reservationRoundOrder:
        mode === "manual_flow" ? reservationRoundOrder : null,
      notBefore: /^\d{2}:\d{2}$/.test(notBeforeCandidate) ? notBeforeCandidate : null,
      notAfter: /^\d{2}:\d{2}$/.test(notAfterCandidate) ? notAfterCandidate : null,
      priority:
        mode === "manual_flow"
          ? -operationalOrder
          : mode === "priority" || mode === "blocks"
            ? -legacyOrder
            : unit.priority ?? 0,
      ...(mode === "manual_flow"
        ? {
            minimumRestMinutes,
            preferredRestMinutes,
            ...(postGroup ? { dependencyRestMinutes: minimumRestMinutes } : {}),
          }
        : {}),
      preferredRestSlots,
      allowedCourts,
      preferredCourts,
      exclusiveCourts,
      maxConcurrentCourts: reservedCourts,
    };
  });
}

type ProvisionalStandardFinalSpec = {
  encounterId: string;
  stage: "playoff" | "bronze" | "final";
  roundLabel: string;
  roundNumber: number;
  dependencyEncounterIds: string[];
};

function expectedStandardQualifierCount(competition: Competition) {
  const format = competition.format;
  const totalEntries = competition.groups.reduce(
    (sum, group) => sum + group.entries.length,
    0,
  );

  if (format.playoffMode === "league_only") return 0;
  if (format.playoffMode === "top2_final") return Math.min(2, totalEntries);
  if (format.playoffMode === "top4_semis") return Math.min(4, totalEntries);
  if (format.playoffMode === "top3_step") return Math.min(3, totalEntries);

  const qualifiersPerGroup = Math.max(
    1,
    Math.trunc(Number(format.qualifiersPerGroup ?? 1)),
  );
  const fixed = competition.groups.reduce(
    (sum, group) => sum + Math.min(qualifiersPerGroup, group.entries.length),
    0,
  );
  const availableWildcards = Math.max(0, totalEntries - fixed);
  const wildcards = Math.min(
    availableWildcards,
    Math.max(0, Math.trunc(Number(format.wildcardQualifiers ?? 0))),
  );

  return Math.min(totalEntries, fixed + wildcards);
}

function provisionalStandardFinalSpecs(
  competition: Competition,
): ProvisionalStandardFinalSpec[] {
  const format = competition.format;
  if (format.playoffMode === "league_only") return [];

  const groupDependencies = competition.encounters
    .filter((encounter) => encounter.stage === "group")
    .map((encounter) => encounter.id);

  const specs: ProvisionalStandardFinalSpec[] = [];
  const totalEntries = competition.groups.reduce(
    (sum, group) => sum + group.entries.length,
    0,
  );

  if (format.playoffMode === "top2_final") {
    const hasBronze = Boolean(format.bronzeMatch && totalEntries >= 4);

    if (hasBronze) {
      specs.push({
        encounterId: "playoff:bronze",
        stage: "bronze",
        roundLabel: "Third place",
        roundNumber: 1,
        dependencyEncounterIds: groupDependencies,
      });
    }

    specs.push({
      encounterId: "playoff:final",
      stage: "final",
      roundLabel: "Final",
      roundNumber: 1,
      dependencyEncounterIds:
        hasBronze && format.medalSchedule === "sequential"
          ? ["playoff:bronze"]
          : groupDependencies,
    });

    return specs;
  }

  if (format.playoffMode === "top4_semis") {
    const semifinalIds = ["playoff:semi:1", "playoff:semi:2"];

    semifinalIds.forEach((encounterId) => {
      specs.push({
        encounterId,
        stage: "playoff",
        roundLabel: "Semifinal",
        roundNumber: 1,
        dependencyEncounterIds: groupDependencies,
      });
    });

    if (format.bronzeMatch) {
      specs.push({
        encounterId: "playoff:bronze",
        stage: "bronze",
        roundLabel: "Third place",
        roundNumber: 2,
        dependencyEncounterIds: semifinalIds,
      });
    }

    specs.push({
      encounterId: "playoff:final",
      stage: "final",
      roundLabel: "Final",
      roundNumber: 2,
      dependencyEncounterIds:
        format.bronzeMatch && format.medalSchedule === "sequential"
          ? [...semifinalIds, "playoff:bronze"]
          : semifinalIds,
    });

    return specs;
  }

  if (format.playoffMode === "top3_step") {
    specs.push({
      encounterId: "playoff:preliminary",
      stage: "playoff",
      roundLabel: "Preliminary round",
      roundNumber: 1,
      dependencyEncounterIds: groupDependencies,
    });
    specs.push({
      encounterId: "playoff:final",
      stage: "final",
      roundLabel: "Final",
      roundNumber: 2,
      dependencyEncounterIds: ["playoff:preliminary"],
    });
    return specs;
  }

  const qualifierCount = expectedStandardQualifierCount(competition);
  if (qualifierCount < 2) return [];

  const bracketSize = nextPowerOfTwo(qualifierCount);
  const totalRounds = Math.round(Math.log2(bracketSize));
  const seedOrder = standardSeedOrder(bracketSize);
  let previousRoundIds: string[] = [];

  for (let roundIndex = 0; roundIndex < totalRounds; roundIndex += 1) {
    const roundNumber = roundIndex + 1;
    const matchCount = bracketSize / 2 ** roundNumber;
    const allRoundIds = Array.from(
      { length: matchCount },
      (_, index) => `playoff:r${roundNumber}:m${index + 1}`,
    );

    const scheduledIds =
      roundIndex === 0
        ? allRoundIds.filter((_, index) => {
            const leftSeed = seedOrder[index * 2] ?? Number.MAX_SAFE_INTEGER;
            const rightSeed =
              seedOrder[index * 2 + 1] ?? Number.MAX_SAFE_INTEGER;
            return leftSeed <= qualifierCount && rightSeed <= qualifierCount;
          })
        : allRoundIds;

    const dependencies =
      roundIndex === 0 ? groupDependencies : previousRoundIds;
    const finalRound = roundIndex === totalRounds - 1;

    scheduledIds.forEach((encounterId) => {
      specs.push({
        encounterId,
        stage: finalRound ? "final" : "playoff",
        roundLabel: knockoutRoundLabel(totalRounds, roundIndex),
        roundNumber,
        dependencyEncounterIds: dependencies,
      });
    });

    previousRoundIds = allRoundIds;
  }

  if (format.bronzeMatch && qualifierCount >= 4) {
    const semifinalRound = totalRounds - 1;
    const semifinalIds = [
      `playoff:r${semifinalRound}:m1`,
      `playoff:r${semifinalRound}:m2`,
    ];

    specs.push({
      encounterId: "playoff:bronze",
      stage: "bronze",
      roundLabel: "Third place",
      roundNumber: totalRounds,
      dependencyEncounterIds: semifinalIds,
    });

    if (format.medalSchedule === "sequential") {
      const final = specs.find(
        (spec) => spec.stage === "final" && spec.roundNumber === totalRounds,
      );
      if (final) {
        final.dependencyEncounterIds = [
          ...new Set([
            ...final.dependencyEncounterIds,
            "playoff:bronze",
          ]),
        ];
      }
    }
  }

  return specs;
}

export type StandardFinalPlanSummary = {
  qualifierCount: number;
  totalMatches: number;
  peakUsefulCourts: number;
  rounds: Array<{
    roundNumber: number;
    label: string;
    matches: number;
  }>;
};

export function standardFinalPlan(
  snapshot: TournamentDayReformSnapshot,
  categoryId: string,
): StandardFinalPlanSummary | null {
  const competition = (snapshot.workspace.standard.competitions as Competition[])
    .find((row) => String(row.categoryId) === String(categoryId));
  if (!competition) return null;

  const specs = provisionalStandardFinalSpecs(competition);
  if (!specs.length) return null;

  const byRound = new Map<
    number,
    { labels: string[]; matches: number }
  >();

  for (const spec of specs) {
    const roundNumber = Math.max(1, Number(spec.roundNumber ?? 1));
    const row = byRound.get(roundNumber) ?? {
      labels: [],
      matches: 0,
    };
    if (!row.labels.includes(spec.roundLabel)) {
      row.labels.push(spec.roundLabel);
    }
    row.matches += 1;
    byRound.set(roundNumber, row);
  }

  const rounds = [...byRound.entries()]
    .sort(([a], [b]) => a - b)
    .map(([roundNumber, row]) => ({
      roundNumber,
      label: row.labels.join(" + "),
      matches: row.matches,
    }));

  return {
    qualifierCount: expectedStandardQualifierCount(competition),
    totalMatches: specs.length,
    peakUsefulCourts: Math.max(
      1,
      ...rounds.map((round) => round.matches),
    ),
    rounds,
  };
}

function standardRoundPairKey(
  groupId: string | null | undefined,
  entryAId: string | null | undefined,
  entryBId: string | null | undefined,
) {
  if (!groupId || !entryAId || !entryBId) return null;
  const entries = [String(entryAId), String(entryBId)].sort();
  return JSON.stringify([String(groupId), entries[0], entries[1]]);
}

function standardRoundMap(competition: any) {
  const result = new Map<string, number>();

  for (const group of competition?.groups ?? []) {
    const entries = (group.entries ?? []).map((entry: any) => String(entry.id));
    if (entries.length < 2) continue;

    const slots: Array<string | null> = [...entries];
    if (slots.length % 2 === 1) slots.push(null);

    const fixed = slots[0] ?? null;
    let rotating = slots.slice(1);

    for (let roundIndex = 0; roundIndex < slots.length - 1; roundIndex += 1) {
      const layout = [fixed, ...rotating];

      for (let index = 0; index < layout.length / 2; index += 1) {
        const left = layout[index];
        const right = layout[layout.length - 1 - index];
        if (!left || !right) continue;

        const key = standardRoundPairKey(String(group.id), left, right);
        if (key) result.set(key, roundIndex + 1);
      }

      rotating = [
        rotating[rotating.length - 1] ?? null,
        ...rotating.slice(0, -1),
      ];
    }
  }

  return result;
}

function inferredStandardGroupRound(
  row: any,
  roundMap: Map<string, number>,
) {
  const explicit = Number(row?.roundNumber ?? 0);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;

  const key = standardRoundPairKey(
    row?.groupId,
    row?.entryAId ?? row?.entryA?.id,
    row?.entryBId ?? row?.entryB?.id,
  );

  return key ? roundMap.get(key) ?? null : null;
}

export function setDayTeamCourts(snapshot: TournamentDayReformSnapshot, categoryId: string, courts: 1 | 2) {
  const category = (snapshot.team.categories as any[]).find(row => String(row.id) === categoryId);
  if (!category) throw new Error("TEAM_CATEGORY_NOT_FOUND");
  if (!category.format) {
    if (courts === 1) return;
    throw new Error("TEAM_FORMAT_NOT_FOUND");
  }
  if ((category.format.encounter.courtsPerEncounter ?? 1) === courts) return;
  const format = cloneDay(category.format) as TeamFormat;
  format.encounter.courtsPerEncounter = courts;
  teamRubberWaves(format);
  if ((category.encounters ?? []).some((e: any) => !["finished","bye"].includes(String(e.status)) && (e.matches ?? []).some((m: any) => m.resultStatus))) {
    throw new Error("TEAM_PARALLEL_SERIES_IN_PROGRESS");
  }
  const locks = new Set(ensureDayLocalMeta(snapshot).schedule.lockedUnitIds);
  if ((snapshot.workspace.schedule.schedule as any[]).some(row => String(row.categoryId) === categoryId && locks.has(String(row.scheduleUnitId)))) {
    throw new Error("TEAM_PARALLEL_UNLOCK_SCHEDULE_FIRST");
  }
  category.format = format;
  const core = (snapshot.workspace.core.categories as any[]).find(row => String(row.id) === categoryId);
  if (core) core.configJson = JSON.stringify(format);
  for (const encounter of category.encounters ?? []) {
    if (["finished","bye"].includes(String(encounter.status))) continue;
    for (const match of encounter.matches ?? []) {
      if (match.resultStatus || match.status === "skipped") continue;
      match.status = encounter.entryAId && encounter.entryBId && teamInitialRubberReady(format, String(match.rubberKey)) ? "ready" : "pending";
    }
  }
  markStructureDirty(snapshot);
}

function globalUnits(snapshot: TournamentDayReformSnapshot, includeCompletedStandard = false): GlobalScheduleUnit[] {
  const settings = snapshot.workspace.core.settings as any;
  const categories = new Map((snapshot.workspace.core.categories as any[]).map((category) => [String(category.id), category] as const));
  const units: GlobalScheduleUnit[] = [];
  const meta = ensureDayLocalMeta(snapshot);
  const tombstonedKeys = new Set<string>();
  for (const profileId of Object.keys(meta.participantTombstones)) {
    tombstonedKeys.add(profileId);
    const player = (snapshot.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
    if (player?.organizationPersonId) tombstonedKeys.add(String(player.organizationPersonId));
    if (player?.userId) tombstonedKeys.add(String(player.userId));
  }
  const standardByCategory = new Map((snapshot.workspace.standard.competitions as any[]).map((competition) => [String(competition.categoryId), competition] as const));

  for (const match of snapshot.workspace.standard.matches as any[]) {
    if (["bye", "skipped"].includes(String(match.status)) || (!includeCompletedStandard && String(match.status) === "finished")) continue;
    const category = categories.get(String(match.categoryId));
    const competition = standardByCategory.get(String(match.categoryId));
    const encounter = competition?.encounters?.find((row: any) => String(row.id) === String(match.encounterId));
    const roundMap = standardRoundMap(competition);
    const roundNumber =
      inferredStandardGroupRound(encounter ?? match, roundMap) ??
      match.roundNumber ??
      encounter?.roundNumber ??
      null;

    const deps = [
      encounter?.sourceEncounterAId,
      encounter?.sourceEncounterBId,
      encounter?.sourceLoserAId,
      encounter?.sourceLoserBId,
    ].filter(Boolean).map((id) => `std:${match.categoryId}:${id}`);

    if (
      String(match.stage ?? encounter?.stage) === "group" &&
      match.groupId &&
      Number(roundNumber ?? 0) > 1
    ) {
      const previousRound = Number(roundNumber) - 1;

      for (const candidate of competition?.encounters ?? []) {
        if (String(candidate.stage) !== "group") continue;
        if (String(candidate.groupId) !== String(match.groupId)) continue;
        if (
          Number(candidate.legNumber ?? 1) !==
          Number(match.legNumber ?? encounter?.legNumber ?? 1)
        ) continue;

        const candidateRound = inferredStandardGroupRound(candidate, roundMap);
        if (candidateRound !== previousRound) continue;

        deps.push(`std:${match.categoryId}:${candidate.id}`);
      }
    }

    const uniqueDeps = [...new Set(deps)];

    const unresolvedFinalPhase =
      String(match.stage) !== "group" &&
      deps.length > 0 &&
      (!match.entryAId || !match.entryBId);

    if ((!match.entryAId || !match.entryBId) && !unresolvedFinalPhase) continue;

    const participants = [
      ...standardEntryParticipantKeys(snapshot, match.entryAId),
      ...standardEntryParticipantKeys(snapshot, match.entryBId),
    ];
    if (participants.some((participant) => tombstonedKeys.has(participant))) continue;
    units.push({
      id: `std:${match.categoryId}:${match.encounterId}`,
      categoryId: String(match.categoryId),
      categoryName: String(match.categoryName ?? category?.name ?? ""),
      kind: "standard",
      date: dayDate(snapshot, category),
      stage: String(match.stage ?? "group"),
      roundLabel: match.roundLabel ?? null,
      roundNumber,
      groupId: match.groupId ? String(match.groupId) : null,
      groupName: match.groupName ? String(match.groupName) : null,
      legNumber: match.legNumber ?? encounter?.legNumber ?? 1,
      barrierKey: match.groupId ? `${match.categoryId}:${match.groupId}` : null,
      participants,
      dependencyIds: uniqueDeps,
      durationMinutes: Math.max(5, Number(settings.defaultMatchMinutes ?? 30)),
      minimumRestSlots: Math.max(0, Number(settings.minimumRestSlots ?? 1)),
      preferredRestSlots: Math.max(0, Number(competition?.format?.preferredRestSlots ?? settings.preferredRestSlots ?? settings.minimumRestSlots ?? 1)),
    });
  }

  for (const competition of standardByCategory.values()) {
    if (competition.finalGenerated) continue;

    const category = categories.get(String(competition.categoryId));
    const specs = provisionalStandardFinalSpecs(competition as Competition);

    for (const spec of specs) {
      const unitId = `std:${competition.categoryId}:${spec.encounterId}`;
      if (units.some((unit) => unit.id === unitId)) continue;

      units.push({
        id: unitId,
        categoryId: String(competition.categoryId),
        categoryName: String(category?.name ?? ""),
        kind: "standard",
        date: dayDate(snapshot, category),
        stage: spec.stage,
        roundLabel: spec.roundLabel,
        roundNumber: spec.roundNumber,
        groupId: null,
        groupName: null,
        legNumber: 1,
        barrierKey: null,
        participants: [],
        dependencyIds: spec.dependencyEncounterIds.map(
          (encounterId) =>
            `std:${competition.categoryId}:${encounterId}`,
        ),
        dependencyRestSlots: Math.max(
          0,
          Number(settings.minimumRestSlots ?? 1),
        ),
        durationMinutes: Math.max(
          5,
          Number(settings.defaultMatchMinutes ?? 30),
        ),
        minimumRestSlots: Math.max(
          0,
          Number(settings.minimumRestSlots ?? 1),
        ),
        preferredRestSlots: Math.max(
          0,
          Number(
            competition.format?.preferredRestSlots ??
              settings.preferredRestSlots ??
              settings.minimumRestSlots ??
              1,
          ),
        ),
      });
    }
  }

  for (const teamCategory of snapshot.team.categories as any[]) {
    const coreCategory = categories.get(String(teamCategory.id));
    const format = teamCategory.format as TeamFormat | null;
    for (const encounter of teamCategory.encounters ?? []) {
      if (!encounter.entryAId || !encounter.entryBId || ["bye", "finished"].includes(String(encounter.status))) continue;
      const activeMatches = (encounter.matches ?? []).filter((match: any) => match.status !== "skipped" && match.status !== "finished");
      if (!activeMatches.length) continue;
      const defs = new Map<string, any>((format?.encounter?.rubbers ?? []).map((rubber: any) => [String(rubber.key), rubber] as const));
      const waves = format ? teamRubberWaves(format) : [];
      const waveByKey = new Map(waves.flatMap((wave,index) => wave.map(rubber => [rubber.key,index] as const)));
      const activeKeys = new Set(activeMatches.map((match: any)=>String(match.rubberKey)));
      const parallel = format?.encounter.courtsPerEncounter === 2 && waves.some(wave => wave.filter(rubber=>activeKeys.has(rubber.key)).length === 2);
      units.push({
        id: `team:${teamCategory.id}:${encounter.id}`,
        categoryId: String(teamCategory.id),
        categoryName: String(teamCategory.name ?? coreCategory?.name ?? ""),
        kind: "team",
        ...(parallel ? { courtSpan: 2 as const } : {}),
        date: dayDate(snapshot, coreCategory ?? teamCategory),
        stage: String(encounter.stage ?? "group"),
        roundLabel: encounter.roundLabel ?? null,
        roundNumber: encounter.roundNumber ?? null,
        groupId: encounter.groupId ? String(encounter.groupId) : null,
        groupName: encounter.groupName ? String(encounter.groupName) : null,
        legNumber: encounter.legNumber ?? 1,
        barrierKey: encounter.groupId ? `${teamCategory.id}:${encounter.groupId}` : null,
        participants: [...teamEntryParticipantKeys(teamCategory, encounter.entryAId), ...teamEntryParticipantKeys(teamCategory, encounter.entryBId)],
        dependencyIds: [encounter.sourceEncounterAId, encounter.sourceEncounterBId, encounter.sourceLoserAId, encounter.sourceLoserBId].filter(Boolean).map((id: string) => `team:${teamCategory.id}:${id}`),
        durationMinutes: 0,
        minimumRestSlots: Math.max(0, Number(settings.minimumRestSlots ?? 1)),
        preferredRestSlots: Math.max(0, Number(settings.preferredRestSlots ?? settings.minimumRestSlots ?? 1)),
        rubbers: activeMatches.sort((a: any, b: any) => Number(a.rubberOrder) - Number(b.rubberOrder)).map((match: any) => ({
          id: String(match.id),
          label: String(defs.get(String(match.rubberKey))?.label ?? match.rubberKey ?? "Rubber"),
          durationMinutes: Math.max(5, Number(settings.teamRubberMinutes ?? settings.defaultMatchMinutes ?? 30)),
          conditional: String(defs.get(String(match.rubberKey))?.play ?? "always") === "if_tied",
          ...(parallel ? { wave: waveByKey.get(String(match.rubberKey)) ?? Number(match.rubberOrder) } : {}),
        })),
      });
    }
  }
  if (settings.schedulePolicy && resolveScheduleWaitStrategy(settings) === "balanced") {
    // The conflict index also contains entry/source aliases. Count only known
    // profile identities for wait scoring so a pair's alias cannot turn time
    // spent playing another category into fictitious idle time.
    const profileByKey = new Map<string, string>();
    for (const player of snapshot.workspace.participants.players as any[]) {
      for (const key of [player.id, player.userId, player.organizationPersonId]) {
        if (key) profileByKey.set(String(key), String(player.id));
      }
    }
    for (const unit of units) {
      unit.waitParticipantKeys = [...new Set(unit.participants.flatMap(key => {
        const profileId = profileByKey.get(key);
        return profileId ? [profileId] : [];
      }))];
    }
  }
  const configured = applySchedulePolicy(snapshot, units);
  // An approved cross-day contingency has a per-match operating window;
  // retain category/phase policy for every other row.
  const overrides = new Map((snapshot.workspace.schedule.schedule as any[])
    .filter(row=>row.suspensionWindow)
    .map(row=>[String(row.scheduleUnitId), row.suspensionWindow as DaySuspensionWindow] as const));
  return configured.map(unit => {
    const window = overrides.get(unit.id);
    if (!window) return unit;
    return { ...unit, date: window.date, notBefore: window.notBefore,
      notAfter: window.notAfter, allowedCourts: [...window.allowedCourts] };
  });
}

function lockedUnits(snapshot: TournamentDayReformSnapshot, units: GlobalScheduleUnit[]): GlobalScheduleLock[] {
  const meta = ensureDayLocalMeta(snapshot);
  const locked = new Set(meta.schedule.lockedUnitIds);
  const schedule = snapshot.workspace.schedule.schedule as any[];
  const result: GlobalScheduleLock[] = [];
  for (const unit of units) {
    if (!locked.has(unit.id)) continue;
    if (unit.kind === "standard") {
      const encounterId = unit.id.split(":").slice(2).join(":");
      const row = schedule.find((item) => String(item.encounterId) === encounterId && String(item.categoryId) === unit.categoryId);
      if (row?.startAt && row?.endAt) result.push({ unitId: unit.id, court: Number(String(row.courtLabel).match(/\d+/)?.[0] ?? 1), startAt: Number(row.startAt) * (Number(row.startAt) < 10_000_000_000 ? 1000 : 1), endAt: Number(row.endAt) * (Number(row.endAt) < 10_000_000_000 ? 1000 : 1) });
    } else {
      const encounterId = unit.id.split(":").slice(2).join(":");
      const rows = schedule.filter((item) => String(item.encounterId) === encounterId && String(item.categoryId) === unit.categoryId);
      if (rows.length) {
        const startAt = Math.min(...rows.map((row) => Number(row.startAt) * (Number(row.startAt) < 10_000_000_000 ? 1000 : 1)));
        const endAt = Math.max(...rows.map((row) => Number(row.endAt) * (Number(row.endAt) < 10_000_000_000 ? 1000 : 1)));
        const ordered = [...rows].sort((a,b)=>Number(a.rubberOrder??0)-Number(b.rubberOrder??0));
        const courts = [...new Set(ordered.map(row=>Number(String(row.courtLabel).match(/\d+/)?.[0]??1)))];
        result.push({ unitId: unit.id, court: courts[0]!, ...(unit.courtSpan === 2 ? { courts } : {}), startAt, endAt });
      }
    }
  }
  return result;
}

export function regenerateGlobalSchedule(snapshot: TournamentDayReformSnapshot, options: { onlyUnlocked?: boolean } = {}) {
  if (ensureDayLocalMeta(snapshot).schedule.suspensionApplied) throw new Error("SUSPENSION_USE_PREVIEW_OR_BACKUP");
  const units = globalUnits(snapshot);
  const settings = snapshot.workspace.core.settings as any;
  const tournament = snapshot.workspace.core.tournament as any;
  const meta = ensureDayLocalMeta(snapshot);
  const result = generateGlobalTournamentSchedule({
    settings: {
      dailyStart: String(settings.dailyStart ?? "09:00"),
      dailyEnd: String(settings.dailyEnd ?? "20:00"),
      courtCount: Math.max(1, Number(tournament.courtCount ?? 1)),
      defaultMatchMinutes: Math.max(5, Number(settings.defaultMatchMinutes ?? 30)),
      minimumRestSlots: Math.max(0, Number(settings.minimumRestSlots ?? 1)),
      preferredRestSlots: Math.max(0, Number(settings.preferredRestSlots ?? settings.minimumRestSlots ?? 1)),
      stepMinutes: 1,
      ...(settings.schedulePolicy ? { waitStrategy: resolveScheduleWaitStrategy(settings) } : {}),
      regenerateOnlyUnlocked: Boolean(options.onlyUnlocked),
    },
    units,
    locks: options.onlyUnlocked ? lockedUnits(snapshot, units) : [],
    closedCourts: meta.schedule.closedCourts,
    breaks: meta.schedule.breaks,
  });
  meta.schedule.lastConflicts = result.conflicts;
  settings.scheduleGeneratedPlanRevision = Number(settings.schedulePlanRevision ?? 0);
  const old = snapshot.workspace.schedule.schedule as any[];
  const preserved = options.onlyUnlocked ? old.filter((row) => meta.schedule.lockedUnitIds.includes(row.scheduleUnitId)) : old.filter((row) => row.status === "completed");
  const generated: any[] = [];
  const unitById = new Map(units.map((unit) => [unit.id, unit] as const));
  for (const assignment of result.assignments) {
    const unit = unitById.get(assignment.unitId)!;
    const courtLabel = `Cancha ${assignment.court}`;
    if (assignment.kind === "standard") {
      const encounterId = assignment.unitId.split(":").slice(2).join(":");
      const match = (snapshot.workspace.standard.matches as any[]).find(
        (row) =>
          String(row.categoryId) === unit.categoryId &&
          String(row.encounterId) === encounterId,
      );
      const category = (snapshot.workspace.core.categories as any[]).find(
        (row) => String(row.id) === unit.categoryId,
      );

      if (match) {
        match.scheduleStart = Math.floor(assignment.startAt / 1000);
        match.scheduleEnd = Math.floor(assignment.endAt / 1000);
        match.courtLabel = courtLabel;
      }

      generated.push({
        id: `local-global-schedule:${assignment.unitId}`,
        scheduleUnitId: assignment.unitId,
        categoryId: unit.categoryId,
        categoryName: unit.categoryName ?? match?.categoryName ?? "",
        categoryEntryType: String(category?.entryType ?? "individual"),
        encounterId,
        matchId: match?.matchId ?? null,
        stage: unit.stage,
        roundLabel: unit.roundLabel,
        roundNumber: unit.roundNumber,
        courtLabel,
        startAt: Math.floor(assignment.startAt / 1000),
        endAt: Math.floor(assignment.endAt / 1000),
        status: match ? "bound" : "reserved",
        groupId: match?.groupId ?? null,
        groupName: match?.groupName ?? null,
        legNumber: match?.legNumber ?? 1,
        entryAId: match?.entryAId ?? null,
        sideA: match?.sideA ?? null,
        entryBId: match?.entryBId ?? null,
        sideB: match?.sideB ?? null,
        provisional: !match,
        locked: assignment.locked,
      });
    } else {
      const encounterId = assignment.unitId.split(":").slice(2).join(":");
      const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === unit.categoryId);
      const encounter = category?.encounters?.find((row: any) => String(row.id) === encounterId);
      if (!encounter) continue;
      for (const rubber of assignment.rubbers) {
        const courtLabel = `Cancha ${rubber.court ?? assignment.court}`;
        const match = encounter.matches.find((row: any) => String(row.id) === rubber.id);
        if (!match) continue;
        match.scheduleStart = Math.floor(rubber.startAt / 1000);
        match.scheduleEnd = Math.floor(rubber.endAt / 1000);
        match.courtLabel = courtLabel;
        match.scheduleStatus = "bound";
        generated.push({
          id: `local-global-schedule:${assignment.unitId}:${match.id}`,
          scheduleUnitId: assignment.unitId,
          categoryId: unit.categoryId,
          categoryName: unit.categoryName ?? category?.name ?? "",
          categoryEntryType: "team",
          encounterId,
          matchId: match.id,
          stage: unit.stage,
          roundLabel: unit.roundLabel,
          roundNumber: unit.roundNumber,
          courtLabel,
          startAt: Math.floor(rubber.startAt / 1000),
          endAt: Math.floor(rubber.endAt / 1000),
          status: "bound",
          groupId: encounter.groupId ?? null,
          groupName: encounter.groupName ?? null,
          legNumber: encounter.legNumber ?? 1,
          entryAId: encounter.entryAId,
          sideA: encounter.sideA,
          entryBId: encounter.entryBId,
          sideB: encounter.sideB,
          rubberKey: match.rubberKey,
          rubberCode: String((category?.format?.encounter?.rubbers ?? []).find((definition: any) => String(definition.key) === String(match.rubberKey))?.displayCode ?? match.rubberKey ?? ""),
          rubberOrder: match.rubberOrder,
          conditional: Boolean(rubber.conditional),
          locked: assignment.locked,
        });
      }
    }
  }
  const generatedIds = new Set(generated.map((row) => row.id));
  snapshot.workspace.schedule.schedule = [...preserved.filter((row) => !generatedIds.has(row.id)), ...generated].sort((a, b) => Number(a.startAt) - Number(b.startAt) || String(a.courtLabel).localeCompare(String(b.courtLabel)));
  markStructureDirty(snapshot);
  return result;
}

export type DaySuspensionWindow = {
  date: string;
  notBefore: string;
  notAfter: string;
  allowedCourts: number[];
};

export type DaySuspensionInput = {
  date: string;
  stoppedAt: string;
  resumeAt: string;
  resumeDate?: string;
  resumeEnd?: string;
  targetCourts?: number[];

  scope: "overlap" | "remaining_day";
  confirmedStopped: boolean;
};

export type DaySuspensionMove = {
  rowId: string;
  unitId: string;
  category: string;
  name: string;
  oldCourt: string;
  court: string;
  oldStartAt: number;
  oldEndAt: number;
  startAt: number;
  endAt: number;
  window?: DaySuspensionWindow;
};

export type DaySuspensionPreview = {
  input: DaySuspensionInput;
  // Local-only, never published or stored with the schedule. Exact comparison
  // rejects concurrent result, plan, participant or calendar edits.
  source: string;
  moves: DaySuspensionMove[];
  affectedCount: number;
  frozenCount: number;
  earliestResume: number;
  conflicts: string[];
  canApply: boolean;
};

function suspensionDateTime(date: string, clock: string, timezone: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(clock)) {
    throw new Error("SUSPENSION_INVALID_TIME");
  }
  const at = new Date(`${date}T${clock}:00`);
  if (!Number.isFinite(at.getTime())) throw new Error("SUSPENSION_INVALID_TIME");
  const actual = new Intl.DateTimeFormat("en-CA", {
    ...(timezone ? { timeZone: timezone } : {}),
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const value = (type: string) => actual.find(part => part.type === type)?.value;
  if (`${value("year")}-${value("month")}-${value("day")}T${value("hour")}:${value("minute")}` !== `${date}T${clock}`) {
    // The existing scheduler uses the browser timezone for its local day.
    // Refuse an ambiguous input instead of changing historical timestamps.
    throw new Error("SUSPENSION_TIMEZONE_OR_DATE_MISMATCH");
  }
  return at.getTime();
}

const suspensionMs = (value: unknown) => {
  const raw = Number(value);
  return raw < 10_000_000_000 ? raw * 1000 : raw;
};
const suspensionClock = (at: number) => {
  const local = new Date(at);
  return `${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")}`;
};
const suspensionDay = (at: number) => {
  const local = new Date(at);
  return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
};

/**
 * An explicitly bounded Standard contingency. Does not mutate the supplied
 * snapshot. Cross-day carryover is opt-in with a destination time/court window.
 * Team/partial suspensions require a rubber-level actual-play timeline.
 */
export function previewDaySuspension(
  original: TournamentDayReformSnapshot,
  input: DaySuspensionInput,
): DaySuspensionPreview {
  const source = JSON.stringify(original);
  const result: DaySuspensionPreview = {
    input: cloneDay(input), source, moves: [], affectedCount: 0, frozenCount: 0,
    earliestResume: 0, conflicts: [], canApply: false,
  };
  const reject = (message: string) => {
    result.conflicts.push(message);
    return result;
  };

  if (!input.confirmedStopped) return reject("SUSPENSION_CONFIRM_STOPPED_AND_RESULTS");
  if (input.scope !== "overlap" && input.scope !== "remaining_day") return reject("SUSPENSION_SCOPE_INVALID");
  const snapshot = cloneDay(original) as TournamentDayReformSnapshot;
  const settings = snapshot.workspace.core.settings as any;
  const tournament = snapshot.workspace.core.tournament as any;
  const meta = ensureDayLocalMeta(snapshot);
  if (Number(settings.schedulePlanRevision ?? 0) !== Number(settings.scheduleGeneratedPlanRevision ?? 0)) {
    return reject("SUSPENSION_PLAN_NOT_GENERATED");
  }
  if ((snapshot.team.categories as any[]).some(category => (category.encounters ?? []).length > 0)) {
    return reject("SUSPENSION_TEAM_UNSUPPORTED");
  }

  const resumeDate = input.resumeDate || input.date;
  const crossDay = resumeDate !== input.date;
  if (crossDay && (resumeDate < input.date || input.scope !== "remaining_day")) {
    return reject("SUSPENSION_CROSS_DAY_SCOPE");
  }
  const timezone = String(tournament.timezone ?? "");
  const targetDay = settings.schedulePolicy?.days?.[resumeDate] ?? {};
  const sourceDay = settings.schedulePolicy?.days?.[input.date] ?? {};
  const courtCount = Math.max(1, Number(tournament.courtCount ?? 1));
  const dayCourtCount = Math.min(courtCount, Math.max(1, Number(targetDay.courts ?? courtCount)));
  const targetCourts = crossDay ? [...new Set(input.targetCourts ?? [])] : [];
  let stopped: number, resumed: number, targetEnd: number, breakEnd: number;
  try {
    stopped = suspensionDateTime(input.date, input.stoppedAt, timezone);
    resumed = suspensionDateTime(resumeDate, input.resumeAt, timezone);
    const dayStart = suspensionDateTime(resumeDate, String(targetDay.start ?? settings.dailyStart ?? "09:00"), timezone);
    const dayEnd = suspensionDateTime(resumeDate, String(targetDay.end ?? settings.dailyEnd ?? "20:00"), timezone);
    targetEnd = crossDay ? suspensionDateTime(resumeDate, input.resumeEnd ?? "", timezone) : dayEnd;
    breakEnd = crossDay ? suspensionDateTime(input.date, String(sourceDay.end ?? settings.dailyEnd ?? "20:00"), timezone) : resumed;
    if (crossDay && (resumed < dayStart || targetEnd > dayEnd || targetEnd <= resumed || breakEnd <= stopped ||
      !targetCourts.length || targetCourts.some(court=>!Number.isInteger(court)||court<1||court>dayCourtCount))) {
      return reject("SUSPENSION_DESTINATION_WINDOW_INVALID");
    }
  } catch (cause) {
    return reject(cause instanceof Error ? cause.message : "SUSPENSION_INVALID_TIME");
  }
  if (resumed <= stopped) return reject("SUSPENSION_INVALID_TIME");

  const rows = (snapshot.workspace.schedule.schedule as any[]);
  const units = globalUnits(snapshot, true);
  if (crossDay && !settings.schedulePolicy?.days?.[resumeDate] && !units.some(unit=>unit.date===resumeDate)) {
    return reject("SUSPENSION_DESTINATION_DAY_NOT_PLANNED");
  }
  const byUnit = new Map(units.map(unit => [unit.id, unit] as const));
  const matches = new Map<string, any>((snapshot.workspace.standard.matches as any[]).map(match => [
    `std:${String(match.categoryId)}:${String(match.encounterId)}`, match,
  ] as const));
  const rowByUnit = new Map<string, any>();
  const seenRowIds = new Set<string>();
  for (const row of rows) {
    const rowId = String(row.id ?? "");
    if (!rowId || seenRowIds.has(rowId)) return reject("SUSPENSION_UNRECOGNIZED_OR_DUPLICATE_ROW");
    seenRowIds.add(rowId);
    if (["cancelled", "skipped", "bye"].includes(String(row.status))) continue;
    const id = String(row.scheduleUnitId ?? "");
    if (!id || !byUnit.has(id) || rowByUnit.has(id)) return reject("SUSPENSION_UNRECOGNIZED_OR_DUPLICATE_ROW");
    const start = suspensionMs(row.startAt), end = suspensionMs(row.endAt);
    const court = Number(String(row.courtLabel ?? "").match(/\d+$/)?.[0] ?? 0);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end <= start || !Number.isInteger(court) || court<1) {
      return reject("SUSPENSION_INVALID_SCHEDULE_ROW");
    }
    // No stale/missing operating-day overrides from older imports.
    if (suspensionDay(start) !== byUnit.get(id)!.date || suspensionDay(start) !== suspensionDay(end - 1)) {
      return reject("SUSPENSION_OPERATING_DATE_MISMATCH");
    }
    rowByUnit.set(id, row);
  }
  if (!rowByUnit.size || units.some(unit => !rowByUnit.has(unit.id))) return reject("SUSPENSION_SCHEDULE_INCOMPLETE");

  const locks: GlobalScheduleLock[] = [];
  const affected = new Set<string>();
  const sameDayCompleted: GlobalScheduleUnit[] = [];
  for (const unit of units) {
    const row = rowByUnit.get(unit.id)!;
    const match = matches.get(unit.id);
    const start = suspensionMs(row.startAt), end = suspensionMs(row.endAt);
    const day = suspensionDay(start);
    const resultRecorded = match?.status === "finished";
    if (!resultRecorded && (match?.resultStatus || match?.winnerEntryId || match?.sets?.length || match?.scoreA != null || match?.scoreB != null)) {
      return reject("SUSPENSION_UNRESOLVED_RESULT");
    }
    if (match?.status === "in_progress") return reject("SUSPENSION_IN_PROGRESS");
    if (String(row.status) === "completed" && !resultRecorded) return reject("SUSPENSION_UNRESOLVED_RESULT");
    if (resultRecorded) {
      // No inferred actual end time: the operator's certified stop time is
      // a conservative upper bound. Past published rows remain untouched.
      if (day > input.date || (day === input.date && end > stopped)) return reject("SUSPENSION_COMPLETED_AFTER_STOP");
      if (day === input.date) sameDayCompleted.push(unit);
    } else {
      if (day < input.date || (day === input.date && start < stopped)) {
        return reject("SUSPENSION_EARLIER_RESULT_MISSING");
      }
      if (day === input.date && start >= stopped &&
        (input.scope === "remaining_day" || (start < resumed && end > stopped))) {
        if (row.locked || meta.schedule.lockedUnitIds.includes(unit.id)) {
          return reject(`SUSPENSION_AFFECTED_LOCKED: ${unit.categoryName ?? unit.categoryId}`);
        }
        affected.add(unit.id);
        continue;
      }
    }
    locks.push({ unitId: unit.id, court: Number(String(row.courtLabel).match(/\d+$/)?.[0]),
      startAt: start, endAt: end });
  }
  result.affectedCount = affected.size;
  result.frozenCount = rows.length - affected.size;
  if (!affected.size) return reject("SUSPENSION_NO_AFFECTED_MATCHES");

  // We know play ended no later than stoppedAt, not the actual finish time of
  // each historical match. A shared worst-case hard-rest buffer also protects
  // unknown finalists and source dependencies without inventing timestamps.
  const longestMatch = Math.max(1, ...units.map(unit => unit.durationMinutes));
  const hardMinutes = (unit: GlobalScheduleUnit) => Math.max(0,
    unit.minimumRestMinutes ?? (unit.minimumRestSlots ?? settings.minimumRestSlots ?? 1) * longestMatch,
    unit.dependencyRestMinutes ?? (unit.dependencyRestSlots ?? 0) * longestMatch,
  );
  const maximumHard = sameDayCompleted.length ? Math.max(0, ...units.map(hardMinutes)) : 0;
  const safeResume = Math.max(resumed, stopped + maximumHard * 60_000);
  result.earliestResume = safeResume / 1000;
  if (suspensionDay(safeResume) !== resumeDate || safeResume >= targetEnd) return reject("SUSPENSION_RESTART_NEXT_DAY_REQUIRED");
  if (locks.some(lock => {
    const unit = byUnit.get(lock.unitId)!;
    // Existing destination-date fixtures before the restart window stay
    // unchanged. Only a conservative actual-end hard-rest bound must hold.
    const historicalSafe = stopped + maximumHard * 60_000;
    return (unit.date === input.date && lock.startAt >= stopped && lock.startAt < safeResume) ||
      (crossDay && unit.date === resumeDate && lock.startAt < historicalSafe);
  })) return reject("SUSPENSION_UNAFFECTED_LOCK_INSIDE_REST_WINDOW");

  const windows = new Map<string, DaySuspensionWindow>();
  if (crossDay) {
    for (const id of affected) {
      const unit = byUnit.get(id)!;
      let allowedCourts = targetCourts.filter(court=>!unit.allowedCourts?.length || unit.allowedCourts.includes(court));
      if (unit.stage === "final" && Number(targetDay.finalCourt ?? 0)>0) {
        allowedCourts = allowedCourts.filter(court=>court===Number(targetDay.finalCourt));
      }
      if (!allowedCourts.length) return reject("SUSPENSION_DESTINATION_COURT_CONFLICT");
      windows.set(id,{date:resumeDate,notBefore:suspensionClock(safeResume),notAfter:input.resumeEnd!,allowedCourts});
    }
  }
  const plannedUnits = units.map(unit => {
    if (!affected.has(unit.id)) return unit;
    const window = windows.get(unit.id);
    return window ? { ...unit, date: window.date, notBefore: window.notBefore, notAfter: window.notAfter, allowedCourts: window.allowedCourts }
      : { ...unit, notBefore: laterScheduleClock(unit.notBefore ?? "", suspensionClock(safeResume)) };
  });
  const newBreak: GlobalScheduleBreak = { startAt: stopped, endAt: breakEnd, label: "Suspensión" };
  const generated = generateGlobalTournamentSchedule({
    settings: {
      dailyStart: String(settings.dailyStart ?? "09:00"),
      dailyEnd: String(settings.dailyEnd ?? "20:00"),
      courtCount: Math.max(1, Number(tournament.courtCount ?? 1)),
      defaultMatchMinutes: Math.max(5, Number(settings.defaultMatchMinutes ?? 30)),
      minimumRestSlots: Math.max(0, Number(settings.minimumRestSlots ?? 1)),
      preferredRestSlots: Math.max(0, Number(settings.preferredRestSlots ?? settings.minimumRestSlots ?? 1)),
      stepMinutes: 1,
      ...(settings.schedulePolicy ? { waitStrategy: resolveScheduleWaitStrategy(settings) } : {}),
    },
    units: plannedUnits, locks, closedCourts: meta.schedule.closedCourts,
    breaks: [...meta.schedule.breaks, newBreak],
  });
  if (!generated.complete || generated.conflicts.length || generated.assignments.length !== units.length) {
    return reject("SUSPENSION_PLAN_CONFLICT: " + generated.conflicts.map(conflict => conflict.message).join(" | "));
  }
  const assignmentById = new Map(generated.assignments.map(a => [a.unitId, a] as const));
  // The general generator checks dependencies of locked units, but its final
  // validation does not check their policy phase/sequence ordering. We do.
  for (const unit of plannedUnits) {
    const assignment = assignmentById.get(unit.id)!;
    const preceding = plannedUnits.filter(other=>other.id!==unit.id && other.date===unit.date &&
      ((Number(unit.policyPhase ?? 0)>1 && Number(other.policyPhase ?? 0)>0 && Number(other.policyPhase ?? 0)<Number(unit.policyPhase)) ||
      (unit.policySequenceKey && other.policySequenceKey===unit.policySequenceKey &&
        Number(other.policySequenceIndex ?? 0)>0 && Number(other.policySequenceIndex ?? 0)<Number(unit.policySequenceIndex ?? 0))));
    if (preceding.some(other=>assignmentById.get(other.id)!.endAt > assignment.startAt)) {
      return reject("SUSPENSION_POLICY_SEQUENCE_CONFLICT");
    }
  }
  for (const lock of locks) {
    const actual = assignmentById.get(lock.unitId);
    if (!actual?.locked || actual.startAt !== lock.startAt || actual.endAt !== lock.endAt || actual.court !== lock.court) {
      return reject("SUSPENSION_FROZEN_MOVED");
    }
  }
  for (const id of affected) {
    const a = assignmentById.get(id);
    const row = rowByUnit.get(id)!;
    if (!a || a.startAt < safeResume || suspensionDay(a.startAt) !== resumeDate || a.endAt > targetEnd) {
      return reject("SUSPENSION_INVALID_RESTART");
    }
    const oldStartAt = suspensionMs(row.startAt) / 1000, oldEndAt = suspensionMs(row.endAt) / 1000;
    if (oldStartAt !== a.startAt / 1000 || oldEndAt !== a.endAt / 1000 || String(row.courtLabel) !== `Cancha ${a.court}`) {
      result.moves.push({
        rowId: String(row.id), unitId: id, category: String(row.categoryName ?? ""),
        name: row.sideA && row.sideB ? `${row.sideA} vs ${row.sideB}` : String(row.roundLabel ?? row.stage ?? ""),
        oldCourt: String(row.courtLabel), court: `Cancha ${a.court}`,
        oldStartAt, oldEndAt, startAt: a.startAt / 1000, endAt: a.endAt / 1000,
        ...(windows.has(id) ? { window: windows.get(id)! } : {}),
      });
    }
  }
  result.moves.sort((a,b)=>a.startAt-b.startAt||a.court.localeCompare(b.court)||a.unitId.localeCompare(b.unitId));
  if (!result.moves.length) return reject("SUSPENSION_NO_CHANGES");
  result.canApply = true;
  return result;
}

/** Apply only a still-current preview, recomputed from authoritative local data. */
export function applyDaySuspension(
  snapshot: TournamentDayReformSnapshot,
  preview: DaySuspensionPreview,
) {
  if (JSON.stringify(snapshot) !== preview.source) throw new Error("SUSPENSION_PREVIEW_STALE");
  const verified = previewDaySuspension(snapshot, preview.input);
  if (!preview.canApply || !verified.canApply) throw new Error(verified.conflicts[0] ?? "SUSPENSION_PREVIEW_INVALID");
  if (JSON.stringify(verified.moves) !== JSON.stringify(preview.moves)) throw new Error("SUSPENSION_PREVIEW_CHANGED");
  const moved = new Map(verified.moves.map(move => [move.rowId, move] as const));
  const rows = snapshot.workspace.schedule.schedule as any[];
  for (const row of rows) {
    const move = moved.get(String(row.id));
    if (!move) continue;
    row.startAt = move.startAt;
    row.endAt = move.endAt;
    row.courtLabel = move.court;
    if (move.window) row.suspensionWindow = cloneDay(move.window);
    syncScheduleRowTargets(snapshot, row);
  }
  // Keep the break as a real future constraint. No result, score, team,
  // category date, identity, policy or explicit lock is regenerated.
  const timezone = String((snapshot.workspace.core.tournament as any).timezone ?? "");
  const stopped = suspensionDateTime(verified.input.date, verified.input.stoppedAt, timezone);
  const crossDay = verified.input.resumeDate && verified.input.resumeDate !== verified.input.date;
  const settings = snapshot.workspace.core.settings as any;
  const end = crossDay ? String(settings.schedulePolicy?.days?.[verified.input.date]?.end ?? settings.dailyEnd ?? "20:00") : verified.input.resumeAt;
  const resumed = suspensionDateTime(verified.input.date, end, timezone);
  const meta = ensureDayLocalMeta(snapshot);
  meta.schedule.breaks.push({ startAt: stopped, endAt: resumed, label: "Suspensión" });
  meta.schedule.suspensionApplied = true;
  meta.schedule.lastConflicts = [];
  snapshot.workspace.schedule.schedule = rows.sort((a,b)=>Number(a.startAt)-Number(b.startAt)||String(a.courtLabel).localeCompare(String(b.courtLabel)));
  markStructureDirty(snapshot);
}

export function setScheduleUnitLocked(snapshot: TournamentDayReformSnapshot, scheduleUnitId: string, locked: boolean) {
  const list = ensureDayLocalMeta(snapshot).schedule.lockedUnitIds;
  const set = new Set(list);
  if (locked) set.add(scheduleUnitId); else set.delete(scheduleUnitId);
  ensureDayLocalMeta(snapshot).schedule.lockedUnitIds = [...set];
  for (const row of snapshot.workspace.schedule.schedule as any[]) if (row.scheduleUnitId === scheduleUnitId) row.locked = locked;
}

export function closeCourt(snapshot: TournamentDayReformSnapshot, court: number, startAt: number, endAt: number, label = "Cancha cerrada") {
  ensureDayLocalMeta(snapshot).schedule.closedCourts.push({ court, startAt: startAt * (startAt < 10_000_000_000 ? 1000 : 1), endAt: endAt * (endAt < 10_000_000_000 ? 1000 : 1), label });
  markStructureDirty(snapshot);
}

export function addScheduleBreak(snapshot: TournamentDayReformSnapshot, startAt: number, endAt: number, label = "Descanso") {
  ensureDayLocalMeta(snapshot).schedule.breaks.push({ startAt: startAt * (startAt < 10_000_000_000 ? 1000 : 1), endAt: endAt * (endAt < 10_000_000_000 ? 1000 : 1), label });
  markStructureDirty(snapshot);
}

function currentScheduleLocks(snapshot: TournamentDayReformSnapshot, units: GlobalScheduleUnit[]): GlobalScheduleLock[] {
  const schedule = snapshot.workspace.schedule.schedule as any[];
  const result: GlobalScheduleLock[] = [];
  for (const unit of units) {
    if (unit.kind === "standard") {
      const encounterId = unit.id.split(":").slice(2).join(":");
      const row = schedule.find((item) => String(item.encounterId) === encounterId && String(item.categoryId) === unit.categoryId);
      if (!row?.startAt || !row?.endAt) continue;
      result.push({ unitId: unit.id, court: Number(String(row.courtLabel).match(/\d+/)?.[0] ?? 1), startAt: Number(row.startAt) * (Number(row.startAt) < 10_000_000_000 ? 1000 : 1), endAt: Number(row.endAt) * (Number(row.endAt) < 10_000_000_000 ? 1000 : 1) });
    } else {
      const encounterId = unit.id.split(":").slice(2).join(":");
      const rows = schedule.filter((item) => String(item.encounterId) === encounterId && String(item.categoryId) === unit.categoryId);
      if (!rows.length) continue;
      const courts = new Set(rows.map((row) => String(row.courtLabel)));
      if (courts.size !== 1) {
        result.push({ unitId: unit.id, court: -1, startAt: 0, endAt: 0 });
        continue;
      }
      result.push({ unitId: unit.id, court: Number(String(rows[0].courtLabel).match(/\d+/)?.[0] ?? 1), startAt: Math.min(...rows.map((row) => Number(row.startAt) * (Number(row.startAt) < 10_000_000_000 ? 1000 : 1))), endAt: Math.max(...rows.map((row) => Number(row.endAt) * (Number(row.endAt) < 10_000_000_000 ? 1000 : 1))) });
    }
  }
  return result;
}

export function validateGlobalSchedule(snapshot: TournamentDayReformSnapshot) {
  const units = globalUnits(snapshot);
  const settings = snapshot.workspace.core.settings as any;
  const tournament = snapshot.workspace.core.tournament as any;
  const meta = ensureDayLocalMeta(snapshot);
  return generateGlobalTournamentSchedule({
    settings: { dailyStart: String(settings.dailyStart ?? "09:00"), dailyEnd: String(settings.dailyEnd ?? "20:00"), courtCount: Math.max(1, Number(tournament.courtCount ?? 1)), defaultMatchMinutes: Math.max(5, Number(settings.defaultMatchMinutes ?? 30)), minimumRestSlots: Math.max(0, Number(settings.minimumRestSlots ?? 1)), preferredRestSlots: Math.max(0, Number(settings.preferredRestSlots ?? settings.minimumRestSlots ?? 1)), stepMinutes: 1 },
    units,
    locks: currentScheduleLocks(snapshot, units),
    closedCourts: meta.schedule.closedCourts,
    breaks: meta.schedule.breaks,
  }).conflicts.filter((conflict: GlobalScheduleConflict) => conflict.code === "SCHEDULE_LOCK_CONFLICT");
}

export function updateScheduleUnit(snapshot: TournamentDayReformSnapshot, scheduleUnitId: string, patch: { court?: number; startAt?: number; durationMinutes?: number }) {
  if (ensureDayLocalMeta(snapshot).schedule.suspensionApplied) throw new Error("SUSPENSION_USE_PREVIEW_OR_BACKUP");
  const rows = (snapshot.workspace.schedule.schedule as any[]).filter((row) => row.scheduleUnitId === scheduleUnitId).sort((a, b) => Number(a.startAt) - Number(b.startAt));
  if (!rows.length) throw new Error("SCHEDULE_UNIT_NOT_FOUND");
  const backup = rows.map((row) => ({ row, startAt: row.startAt, endAt: row.endAt, courtLabel: row.courtLabel, locked: row.locked }));
  const oldStart = Number(rows[0].startAt);
  const oldEnd = Number(rows[rows.length - 1].endAt);
  const startAt = patch.startAt ?? oldStart;
  const duration = patch.durationMinutes ? patch.durationMinutes * 60 : oldEnd - oldStart;
  const delta = startAt - oldStart;
  for (const row of rows) {
    row.startAt = Number(row.startAt) + delta;
    row.endAt = Number(row.endAt) + delta;
    if (patch.court) row.courtLabel = `Cancha ${patch.court}`;
  }
  if (rows.length === 1 && patch.durationMinutes) rows[0].endAt = startAt + duration;
  for (const row of rows) syncScheduleRowTargets(snapshot, row);
  const conflicts = validateGlobalSchedule(snapshot);
  if (conflicts.length) {
    for (const item of backup) {
      item.row.startAt = item.startAt;
      item.row.endAt = item.endAt;
      item.row.courtLabel = item.courtLabel;
      item.row.locked = item.locked;
      syncScheduleRowTargets(snapshot, item.row);
    }
    throw new Error(`SCHEDULE_MANUAL_MOVE_CONFLICT:${conflicts.map((conflict: GlobalScheduleConflict) => conflict.unitId).join(",")}`);
  }
  setScheduleUnitLocked(snapshot, scheduleUnitId, true);
  markStructureDirty(snapshot);
}

export function previewAdminMerge(local: TournamentDayReformSnapshot, incoming: TournamentDayReformSnapshot): AdminMergePreview {
  const meta = ensureDayLocalMeta(local);
  const items: AdminMergeItem[] = [];
  const incomingPlayers = new Map((incoming.workspace.participants.players as any[]).map((row) => [String(row.id), row] as const));
  const localPlayers = new Map((local.workspace.participants.players as any[]).map((row) => [String(row.id), row] as const));
  for (const [id, player] of incomingPlayers) {
    const priorHash = meta.adminBase.participants[id];
    if (!priorHash && !localPlayers.has(id)) {
      items.push({ kind: "participant_new", id, label: String(player.displayName ?? id), safe: true, conflict: false, detail: "Nuevo en Administración." });
      continue;
    }
    if (priorHash && priorHash !== participantFingerprint(player)) {
      const override = meta.participantOverrides[id];
      const tombstone = meta.participantTombstones[id];
      items.push({ kind: "participant_modified", id, label: String(player.displayName ?? id), safe: !override && !tombstone, conflict: Boolean(override || tombstone), detail: tombstone ? "Existe tombstone local; no se resucita automáticamente." : override ? "Existe override local; requiere resolución." : "Cambio de datos base en Administración." });
    }
  }
  for (const [id] of Object.entries(meta.adminBase.participants)) {
    if (!incomingPlayers.has(id) && localPlayers.has(id)) {
      const impact = participantImpact(local, id);
      items.push({ kind: "participant_cancelled", id, label: String(localPlayers.get(id)?.displayName ?? id), safe: !impact.dangerous && impact.structuredCategoryIds.length === 0, conflict: impact.structuredCategoryIds.length > 0, detail: impact.dangerous ? "Cancelación afecta resultados; no se aplica silenciosamente." : impact.structuredCategoryIds.length ? "Cancelación afecta estructura o cronograma." : "Cancelado en Administración." });
    }
  }
  const incomingStandardEntries = new Map(
    (incoming.workspace.standard.entries as any[]).map((entry) => [String(entry.id), entry] as const),
  );
  const localStandardEntries = new Map(
    (local.workspace.standard.entries as any[]).map((entry) => [String(entry.id), entry] as const),
  );
  for (const [id, entry] of incomingStandardEntries) {
    const priorHash = meta.adminBase.standardEntries[id];
    const categoryId = String(entry.categoryId ?? "");
    const competition = (local.workspace.standard.competitions as any[]).find(
      (candidate) => String(candidate.categoryId) === categoryId,
    );
    const started = Boolean(
      competition?.encounters?.some((encounter: any) =>
        ["finished", "in_progress"].includes(String(encounter.status)),
      ),
    );
    const structured = Boolean(competition?.encounters?.length || competition?.groups?.length);
    if (!priorHash && !localStandardEntries.has(id)) {
      items.push({
        kind: "standard_entry_new",
        id,
        label: String(entry.displayName ?? id),
        safe: !structured,
        conflict: structured,
        detail: started
          ? "Inscripción nueva, pero la categoría ya tiene resultados."
          : structured
            ? "Inscripción nueva; requiere rearmar la estructura de la categoría."
            : "Inscripción/entry nueva en Administración.",
      });
    } else if (priorHash && priorHash !== standardEntryFingerprint(entry)) {
      items.push({
        kind: "standard_entry_modified",
        id,
        label: String(entry.displayName ?? id),
        safe: !structured,
        conflict: structured,
        detail: started
          ? "La inscripción cambió y la categoría ya tiene resultados."
          : structured
            ? "La inscripción cambió; requiere revisar grupos/cronograma."
            : "La inscripción/entry cambió en Administración.",
      });
    }
  }
  for (const [id] of Object.entries(meta.adminBase.standardEntries)) {
    const localEntry = localStandardEntries.get(id);
    if (!incomingStandardEntries.has(id) && localEntry) {
      const categoryId = String(localEntry.categoryId ?? "");
      const competition = (local.workspace.standard.competitions as any[]).find(
        (candidate) => String(candidate.categoryId) === categoryId,
      );
      const started = Boolean(
        competition?.encounters?.some((encounter: any) =>
          ["finished", "in_progress"].includes(String(encounter.status)),
        ),
      );
      const structured = Boolean(competition?.encounters?.length || competition?.groups?.length);
      items.push({
        kind: "standard_entry_cancelled",
        id,
        label: String(localEntry.displayName ?? id),
        safe: !structured,
        conflict: structured,
        detail: started
          ? "Cancelación afecta resultados; no se aplica silenciosamente."
          : structured
            ? "Cancelación afecta estructura o cronograma."
            : "Inscripción/entry retirada en Administración.",
      });
    }
  }

  const incomingTeams = new Map<string, { category: any; entry: any }>((incoming.team.categories as any[]).flatMap((category) => (category.entries ?? []).map((entry: any) => [String(entry.id), { category, entry }] as const)));
  const localTeams = new Map<string, { category: any; entry: any }>((local.team.categories as any[]).flatMap((category) => (category.entries ?? []).map((entry: any) => [String(entry.id), { category, entry }] as const)));
  for (const [id, value] of incomingTeams) {
    const priorHash = meta.adminBase.teams[id];
    if (!priorHash && !localTeams.has(id)) items.push({ kind: "team_new", id, label: String(value.entry.displayName ?? id), safe: true, conflict: false, detail: "Equipo nuevo en Administración." });
    else if (priorHash && priorHash !== teamFingerprint(value.entry)) {
      const override = meta.teamOverrides[id];
      const tombstone = meta.teamTombstones[id];
      const localCategory = (local.team.categories as any[]).find((category) => String(category.id) === String(value.category.id));
      const started = localCategory?.encounters?.some((encounter: any) => (encounter.matches ?? []).some((match: any) => match.resultStatus));
      items.push({ kind: "team_modified", id, label: String(value.entry.displayName ?? id), safe: !override && !tombstone && !started, conflict: Boolean(override || tombstone || started), detail: started ? "El equipo ya participa en resultados." : override ? "Existe override Team local." : tombstone ? "Equipo eliminado localmente." : "Roster/equipo cambió en Administración." });
    }
  }
  for (const [id, priorHash] of Object.entries(meta.adminBase.teams)) {
    if (priorHash && !incomingTeams.has(id) && localTeams.has(id)) items.push({ kind: "team_cancelled", id, label: String(localTeams.get(id)?.entry.displayName ?? id), safe: false, conflict: true, detail: "Equipo eliminado/cancelado en Administración; revisar impacto antes de aplicar." });
  }
  const count = (kind: AdminMergeItem["kind"]) => items.filter((item) => item.kind === kind).length;
  return {
    items,
    summary: {
      participantNew: count("participant_new"),
      participantCancelled: count("participant_cancelled"),
      participantModified: count("participant_modified"),
      registrationNew: count("standard_entry_new"),
      registrationModified: count("standard_entry_modified"),
      registrationCancelled: count("standard_entry_cancelled"),
      teamNew: count("team_new"),
      teamModified: count("team_modified"),
      teamCancelled: count("team_cancelled"),
      conflicts: items.filter((item) => item.conflict).length,
    },
  };
}

function copyParticipantRelations(local: TournamentDayReformSnapshot, incoming: TournamentDayReformSnapshot, profileId: string) {
  const incomingPlayer = (incoming.workspace.participants.players as any[]).find((row) => String(row.id) === profileId);
  if (!incomingPlayer) return;
  const index = (local.workspace.participants.players as any[]).findIndex((row) => String(row.id) === profileId);
  if (index >= 0) (local.workspace.participants.players as any[])[index] = cloneDay(incomingPlayer); else (local.workspace.participants.players as any[]).push(cloneDay(incomingPlayer));
  local.workspace.participants.playerCategories = (local.workspace.participants.playerCategories as any[]).filter((row) => String(row.playerProfileId) !== profileId);
  (local.workspace.participants.playerCategories as any[]).push(...cloneDay((incoming.workspace.participants.playerCategories as any[]).filter((row) => String(row.playerProfileId) === profileId)));
  const incomingProfile = (incoming.team.profiles as any[]).find((row) => String(row.id) === profileId || String(row.personId) === String(incomingPlayer.organizationPersonId));
  if (incomingProfile && !(local.team.profiles as any[]).some((row) => String(row.id) === String(incomingProfile.id))) (local.team.profiles as any[]).push(cloneDay(incomingProfile));
  for (const entry of incoming.workspace.standard.entries as any[]) {
    const uses = Array.isArray(entry.localProfileIds) ? entry.localProfileIds.map(String).includes(profileId) : String(entry.sourceKey ?? "") === profileId;
    if (uses && !(local.workspace.standard.entries as any[]).some((row) => String(row.id) === String(entry.id))) (local.workspace.standard.entries as any[]).push(cloneDay(entry));
  }
}

export function applySafeAdminMerge(local: TournamentDayReformSnapshot, incoming: TournamentDayReformSnapshot, preview = previewAdminMerge(local, incoming)) {
  const safeItems = preview.items.filter((item) => item.safe && !item.conflict);
  const meta = ensureDayLocalMeta(local);
  for (const item of safeItems) {
    if (item.kind === "participant_new" || item.kind === "participant_modified") copyParticipantRelations(local, incoming, item.id);
    if (item.kind === "participant_cancelled") {
      const player = (local.workspace.participants.players as any[]).find((row) => String(row.id) === item.id);
      if (player) player.playerStatus = "withdrawn_admin";
    }
    if (item.kind === "standard_entry_new" || item.kind === "standard_entry_modified") {
      const incomingEntry = (incoming.workspace.standard.entries as any[]).find(
        (entry) => String(entry.id) === item.id,
      );
      if (incomingEntry) {
        const index = (local.workspace.standard.entries as any[]).findIndex(
          (entry) => String(entry.id) === item.id,
        );
        if (index >= 0) (local.workspace.standard.entries as any[])[index] = cloneDay(incomingEntry);
        else (local.workspace.standard.entries as any[]).push(cloneDay(incomingEntry));
        const relatedProfileIds = new Set<string>();
        if (Array.isArray(incomingEntry.localProfileIds)) incomingEntry.localProfileIds.forEach((id: unknown) => relatedProfileIds.add(String(id)));
        if (incomingEntry.sourceKey) relatedProfileIds.add(String(incomingEntry.sourceKey));
        for (const profileId of relatedProfileIds) copyParticipantRelations(local, incoming, profileId);
      }
    }
    if (item.kind === "standard_entry_cancelled") {
      local.workspace.standard.entries = (local.workspace.standard.entries as any[]).filter(
        (entry) => String(entry.id) !== item.id,
      );
    }
    if (item.kind === "team_new" || item.kind === "team_modified") {
      const incomingPair = (incoming.team.categories as any[]).flatMap((category) => (category.entries ?? []).map((entry: any) => ({ category, entry }))).find((value) => String(value.entry.id) === item.id);
      if (!incomingPair) continue;
      const localCategory = (local.team.categories as any[]).find((category) => String(category.id) === String(incomingPair.category.id));
      if (!localCategory) (local.team.categories as any[]).push(cloneDay({ ...incomingPair.category, entries: [incomingPair.entry], groups: [], encounters: [], standings: [] }));
      else {
        const idx = localCategory.entries.findIndex((entry: any) => String(entry.id) === item.id);
        if (idx >= 0) localCategory.entries[idx] = cloneDay(incomingPair.entry); else localCategory.entries.push(cloneDay(incomingPair.entry));
      }
    }
  }
  meta.adminBaseRevision = Number(incoming.baseRevision ?? meta.adminBaseRevision);
  meta.importedAt = Date.now();
  meta.adminBase = currentAdminBase(incoming);
  markStructureDirty(local, safeItems.length || 1);
  reconcileTournamentDaySnapshot(local);
  return { applied: safeItems, blocked: preview.items.filter((item) => !item.safe || item.conflict) };
}

function publicPlayer(player: any) {
  return {
    id: String(player.id),
    name: String(player.displayName ?? "Jugador"),
    gender: String(player.sportGender ?? "unspecified"),
    club: String(player.club ?? ""),
    duprSingles: Number(player.duprSingles ?? 0) || null,
    duprDoubles: Number(player.duprDoubles ?? 0) || null,
    status: String(player.playerStatus ?? "confirmed"),
  };
}

function publicTeam(category: any, entry: any) {
  return {
    id: String(entry.id),
    categoryId: String(category.id),
    name: String(entry.displayName ?? "Equipo"),
    roster: (entry.roster ?? []).map((member: any, index: number) => ({
      id: `${String(entry.id)}:p${index + 1}`,
      name: String(member.name ?? "Jugador"),
      gender: String(member.sportGender ?? "unspecified"),
      role: String(member.role ?? "player"),
    })),
  };
}

function publicStandardGroups(groups: any[]) {
  return (groups ?? []).map((group: any) => ({
    id: String(group.id),
    name: String(group.name ?? ""),
    entries: (group.entries ?? []).map((entry: any) => ({
      id: String(entry.id),
      name: String(entry.name ?? entry.displayName ?? ""),
      rating: Number(entry.rating ?? entry.seedRating ?? 0),
    })),
  }));
}

function publicRubberDisplay(
  snapshot: TournamentDayReformSnapshot,
  row: { categoryId?: unknown; rubberKey?: unknown; rubberCode?: unknown; rubberLabel?: unknown; rubberOrder?: unknown },
) {
  const category = (snapshot.team.categories as any[]).find(
    (candidate) => String(candidate.id) === String(row.categoryId ?? ""),
  );
  const definition = (category?.format?.encounter?.rubbers ?? []).find(
    (candidate: any) => String(candidate.key) === String(row.rubberKey ?? ""),
  );
  const candidate = String(definition?.displayCode ?? row.rubberCode ?? "").trim();
  const technical = !candidate || /^custom[-_:]/i.test(candidate) || /^r?\d{8,}$/i.test(candidate);
  const order = Math.max(0, Number(row.rubberOrder ?? definition?.order ?? 0));
  const code = technical ? `R${order || 1}` : candidate;
  const label = String(definition?.label ?? row.rubberLabel ?? code).trim() || code;
  return { code, label, order };
}

function publicScheduleRow(snapshot: TournamentDayReformSnapshot, row: any) {
  const rubber = row.rubberKey ? publicRubberDisplay(snapshot, row) : null;
  return {
    id: String(row.id),
    scheduleUnitId: row.scheduleUnitId ? String(row.scheduleUnitId) : null,
    categoryId: String(row.categoryId),
    categoryName: String(row.categoryName ?? ""),
    kind: String(row.categoryEntryType ?? "individual"),
    encounterId: row.encounterId ? String(row.encounterId) : null,
    matchId: row.matchId ? String(row.matchId) : null,
    stage: String(row.stage ?? "group"),
    roundLabel: row.roundLabel ? String(row.roundLabel) : null,
    court: String(row.courtLabel ?? ""),
    startAt: Number(row.startAt ?? 0),
    endAt: Number(row.endAt ?? 0),
    status: String(row.status ?? "bound"),
    groupId: row.groupId ? String(row.groupId) : null,
    groupName: row.groupName ? String(row.groupName) : null,
    roundNumber: row.roundNumber == null ? null : Number(row.roundNumber),
    entryAId: row.entryAId ? String(row.entryAId) : null,
    sideA: row.sideA ? String(row.sideA) : null,
    entryBId: row.entryBId ? String(row.entryBId) : null,
    sideB: row.sideB ? String(row.sideB) : null,
    rubberKey: rubber?.code ?? null,
    rubberCode: rubber?.code ?? null,
    rubberLabel: rubber?.label ?? null,
    rubberOrder: rubber?.order ?? null,
  };
}

export function buildPublicStructure(snapshot: TournamentDayReformSnapshot) {
  const tournament = snapshot.workspace.core.tournament as any;
  const meta = ensureDayLocalMeta(snapshot);
  return {
    schemaVersion: 1,
    kind: "structure",
    qaFixture: Boolean(meta.qaFixture),
    tournament: {
      id: String(tournament.id ?? snapshot.tournamentId),
      slug: String(tournament.slug ?? ""),
      name: String(tournament.name ?? "Torneo"),
      sport: String(tournament.sport ?? "pickleball"),
      startAt: Number(tournament.startAt ?? 0),
      endAt: tournament.endAt ? Number(tournament.endAt) : null,
      courtCount: Number(tournament.courtCount ?? 1),
      venue:
        typeof tournament.venueName === "string"
          ? tournament.venueName
          : typeof tournament.locationName === "string"
            ? tournament.locationName
            : typeof tournament.venue === "string"
              ? tournament.venue
              : null,
      heroImageUrl: tournament.publicHeroR2Key
        ? `/api/public/tournaments/${encodeURIComponent(String(tournament.slug ?? ""))}/hero`
        : null,
    },
    revision: meta.publicDirty.structureRevision + 1,
    generatedAt: Date.now(),
    categories: (snapshot.workspace.core.categories as any[]).map((category) => ({
      id: String(category.id),
      name: String(category.name ?? ""),
      entryType: String(category.entryType ?? "individual"),
      competitionGender: String(category.competitionGender ?? "open"),
      scheduledDate:
        (snapshot.workspace.core.settings as any).schedulePolicy?.categories?.[String(category.id)]?.groupDate ??
        meta.schedule.categoryDates[String(category.id)] ??
        category.scheduledDate ??
        null,
      groupDate:
        (snapshot.workspace.core.settings as any).schedulePolicy?.categories?.[String(category.id)]?.groupDate ??
        meta.schedule.categoryDates[String(category.id)] ??
        category.scheduledDate ??
        null,
      finalDate:
        (snapshot.workspace.core.settings as any).schedulePolicy?.categories?.[String(category.id)]?.finalDate ??
        (snapshot.workspace.core.settings as any).schedulePolicy?.categories?.[String(category.id)]?.groupDate ??
        meta.schedule.categoryDates[String(category.id)] ??
        category.scheduledDate ??
        null,
    })),
    players: (snapshot.workspace.participants.players as any[])
      .filter(
        (player) =>
          !meta.participantTombstones[String(player.id)] &&
          ![
            "no_show",
            "withdrawn",
            "withdrawn_local",
            "withdrawn_admin",
            "rejected",
          ].includes(String(player.playerStatus)),
      )
      .map(publicPlayer),
    teams: (snapshot.team.categories as any[]).flatMap((category) => (category.entries ?? []).filter((entry: any) => !meta.teamTombstones[String(entry.id)]).map((entry: any) => publicTeam(category, entry))),
    standard: (snapshot.workspace.standard.competitions as any[]).map((competition) => ({ categoryId: String(competition.categoryId), format: cloneDay(competition.format), groups: publicStandardGroups(competition.groups ?? []), bracket: cloneDay((competition.encounters ?? []).filter((encounter: any) => encounter.stage !== "group").map((encounter: any) => ({ id: encounter.id, stage: encounter.stage, roundLabel: encounter.roundLabel, entryA: encounter.entryA?.name ?? null, entryB: encounter.entryB?.name ?? null, status: encounter.status }))) })),
    team: (snapshot.team.categories as any[]).map((category) => ({ categoryId: String(category.id), format: cloneDay(category.format), groups: cloneDay(category.groups ?? []).map((row: any) => ({ id: row.id, name: row.name, entryId: row.entryId, entryName: row.entryName })), bracket: cloneDay((category.encounters ?? []).filter((encounter: any) => encounter.stage !== "group").map((encounter: any) => ({ id: encounter.id, stage: encounter.stage, roundLabel: encounter.roundLabel, sideA: encounter.sideA, sideB: encounter.sideB, status: encounter.status }))) })),
    schedule: (snapshot.workspace.schedule.schedule as any[]).map((row: any) => publicScheduleRow(snapshot, row)),
  };
}

function competitionCompleteLocal(snapshot: TournamentDayReformSnapshot) {
  const terminal = new Set(["finished", "bye", "skipped"]);
  const inactiveEntry = new Set(["withdrawn", "rejected", "no_show"]);
  const coreCategories = snapshot.workspace.core.categories as any[];
  if (!coreCategories.length) return false;

  let materializedCategory = false;

  for (const coreCategory of coreCategories) {
    if (String(coreCategory.entryType) === "team") {
      const category = (snapshot.team.categories as any[]).find(
        (candidate) => String(candidate.id) === String(coreCategory.id),
      );
      const activeEntries = (category?.entries ?? []).filter(
        (entry: any) => !inactiveEntry.has(String(entry.status ?? "confirmed")),
      );
      if (!activeEntries.length) continue;
      materializedCategory = true;
      const encounters = category?.encounters ?? [];
      if (!encounters.length || !encounters.every(
        (encounter: any) => terminal.has(String(encounter.status)),
      )) return false;
      continue;
    }

    const activeEntries = (snapshot.workspace.standard.entries as any[]).filter(
      (entry) =>
        String(entry.categoryId) === String(coreCategory.id) &&
        !inactiveEntry.has(String(entry.status ?? "ready")),
    );
    if (!activeEntries.length) continue;
    materializedCategory = true;
    const competition = (snapshot.workspace.standard.competitions as any[]).find(
      (candidate) => String(candidate.categoryId) === String(coreCategory.id),
    );
    const encounters = competition?.encounters ?? [];
    if (!encounters.length || !encounters.every(
      (encounter: any) => terminal.has(String(encounter.status)),
    )) return false;
  }

  return materializedCategory;
}

function publicTeamLineupNames(
  snapshot: TournamentDayReformSnapshot,
  category: any,
  encounter: any,
  entryId: string | null | undefined,
  rubberKey: string,
) {
  if (!entryId) return [];
  const match = (encounter.matches ?? []).find((row: any) => String(row.rubberKey) === rubberKey);
  const personIds = actualTeamPlayerIds(encounter, match, String(encounter.entryAId) === String(entryId) ? "A" : "B");
  const entry = (category.entries ?? []).find((row: any) => String(row.id) === String(entryId));
  const knownRoster = [...(entry?.roster ?? []), ...(entry?.rosterHistory ?? [])];
  const profiles = snapshot.team.profiles as any[];
  return personIds.map((personId: string) => {
    const member = knownRoster.find((row: any) => String(row.personId) === String(personId));
    if (member?.name) return String(member.name);
    const profile = profiles.find((row: any) => String(row.personId) === String(personId));
    return String(profile?.displayName ?? "Jugador");
  });
}

export function buildPublicLive(snapshot: TournamentDayReformSnapshot) {
  const tournament = snapshot.workspace.core.tournament as any;
  const meta = ensureDayLocalMeta(snapshot);
  const standardResults = (snapshot.workspace.standard.matches as any[])
    .filter((match) => match.status === "finished")
    .map((match) => ({
      id: String(match.matchId ?? match.encounterId),
      categoryId: String(match.categoryId),
      encounterId: String(match.encounterId),
      stage: String(match.stage ?? "group"),
      groupId: match.groupId ? String(match.groupId) : null,
      groupName: match.groupName ? String(match.groupName) : null,
      roundLabel: match.roundLabel ? String(match.roundLabel) : null,
      roundNumber: match.roundNumber == null ? null : Number(match.roundNumber),
      sideA: match.sideA ?? null,
      sideB: match.sideB ?? null,
      scoreA: match.scoreA ?? null,
      scoreB: match.scoreB ?? null,
      sets: cloneDay(match.sets ?? []),
      status: "finished",
    }));
  const teamResults = (snapshot.team.categories as any[]).flatMap((category) =>
    (category.encounters ?? []).map((encounter: any) => ({
      categoryId: String(category.id),
      encounterId: String(encounter.id),
      stage: String(encounter.stage ?? "group"),
      roundLabel: encounter.roundLabel ? String(encounter.roundLabel) : null,
      groupId: encounter.groupId ? String(encounter.groupId) : null,
      groupName: encounter.groupName ? String(encounter.groupName) : null,
      roundNumber: encounter.roundNumber == null ? null : Number(encounter.roundNumber),
      sideA: encounter.sideA ?? null,
      sideB: encounter.sideB ?? null,
      status: String(encounter.status ?? "pending"),
      winnerEntryId: encounter.winnerEntryId ?? null,
      rubbers: (encounter.matches ?? []).map((match: any) => {
        const definition = (category.format?.encounter?.rubbers ?? []).find(
          (rubber: any) => String(rubber.key) === String(match.rubberKey),
        );
        const internalKey = String(match.rubberKey ?? "");
        const publicRubber = publicRubberDisplay(snapshot, {
          categoryId: category.id,
          rubberKey: internalKey,
          rubberCode: definition?.displayCode,
          rubberLabel: definition?.label,
          rubberOrder: match.rubberOrder,
        });
        return {
          id: String(match.id),
          key: publicRubber.code,
          label: publicRubber.label,
          order: Number(match.rubberOrder ?? 0),
          weight: Number(definition?.weight ?? 1),
          status: String(match.status ?? "pending"),
          winnerSide: match.winnerSide ?? null,
          scoreA: match.scoreA ?? null,
          scoreB: match.scoreB ?? null,
          sets: cloneDay(match.sets ?? []),
          lineupA: publicTeamLineupNames(snapshot, category, encounter, encounter.entryAId, internalKey),
          lineupB: publicTeamLineupNames(snapshot, category, encounter, encounter.entryBId, internalKey),
        };
      }),
    })),
  );
  return {
    schemaVersion: 1,
    kind: "live",
    qaFixture: Boolean(meta.qaFixture),
    tournament: { id: String(tournament.id ?? snapshot.tournamentId), slug: String(tournament.slug ?? ""), name: String(tournament.name ?? "Torneo") },
    revision: meta.publicDirty.liveRevision + 1,
    generatedAt: Date.now(),
    status: competitionCompleteLocal(snapshot) ? "finished" : "live",
    schedule: (snapshot.workspace.schedule.schedule as any[]).map((row: any) => publicScheduleRow(snapshot, row)),
    results: { standard: standardResults, team: teamResults },
    standings: { standard: cloneDay(snapshot.workspace.standard.standings ?? []), team: (snapshot.team.categories as any[]).flatMap((category) => (category.standings ?? []).map((standing: any) => ({ categoryId: category.id, categoryName: category.name, groupId: standing.groupId, groupName: standing.groupName, rows: cloneDay(standing.rows ?? []) }))) },
    bracket: {
      standard: (snapshot.workspace.standard.competitions as any[]).flatMap((competition) => (competition.encounters ?? []).filter((encounter: any) => encounter.stage !== "group").map((encounter: any) => ({ categoryId: competition.categoryId, id: encounter.id, stage: encounter.stage, roundLabel: encounter.roundLabel, sideA: encounter.entryA?.name ?? null, sideB: encounter.entryB?.name ?? null, winnerEntryId: encounter.winnerEntryId ?? null, status: encounter.status }))),
      team: (snapshot.team.categories as any[]).flatMap((category) => (category.encounters ?? []).filter((encounter: any) => encounter.stage !== "group").map((encounter: any) => ({ categoryId: category.id, id: encounter.id, stage: encounter.stage, roundLabel: encounter.roundLabel, sideA: encounter.sideA ?? null, sideB: encounter.sideB ?? null, winnerEntryId: encounter.winnerEntryId ?? null, status: encounter.status }))),
    },
  };
}

const PRIVATE_PUBLIC_KEYS = new Set(["contact", "email", "phone", "payment", "proof", "proofkey", "userid", "organizationpersonid", "registrationid", "notes"]);
export function publicReadModelHasPrivateKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(publicReadModelHasPrivateKeys);
  if (!value || typeof value !== "object") return false;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, "");
    if (PRIVATE_PUBLIC_KEYS.has(normalized)) return true;
    if (publicReadModelHasPrivateKeys(item)) return true;
  }
  return false;
}

export function createQaFixture(base: TournamentDayReformSnapshot) {
  const snapshot = cloneDay(base) as TournamentDayReformSnapshot;
  initializeReformSnapshot(snapshot);

  // QA is a sandbox island. Never index or append onto real/local tournament entities.
  snapshot.workspace.core.categories = [];
  snapshot.workspace.participants.players = [];
  snapshot.workspace.participants.playerCategories = [];
  snapshot.workspace.standard.entries = [];
  snapshot.workspace.standard.groups = [];
  snapshot.workspace.standard.matches = [];
  snapshot.workspace.standard.drawSessions = [];
  snapshot.workspace.standard.standings = [];
  snapshot.workspace.standard.crossGroup = [];
  snapshot.workspace.standard.categoryProgress = [];
  snapshot.workspace.standard.competitions = [];
  snapshot.workspace.schedule.schedule = [];
  snapshot.team.profiles = [];
  snapshot.team.categories = [];
  snapshot.workspace.core.summary = {
    ...(snapshot.workspace.core.summary ?? {}),
    completedStandardMatches: 0,
  };
  delete snapshot.localMeta;
  initializeReformSnapshot(snapshot);

  const existingCategories = snapshot.workspace.core.categories as any[];
  const makeCategory = (id: string, name: string) => {
    let core = existingCategories.find((category) => String(category.id) === id);
    if (!core) {
      core = { id, name, entryType: "team", competitionGender: "mixed", registrationStatus: "closed", scheduledDate: new Date(Number(snapshot.workspace.core.tournament.startAt) * (Number(snapshot.workspace.core.tournament.startAt) < 10_000_000_000 ? 1000 : 1)).toISOString().slice(0,10), sortOrder: existingCategories.length };
      existingCategories.push(core);
    }
    let team = (snapshot.team.categories as any[]).find((category) => String(category.id) === id);
    if (!team) {
      team = { id, name, scheduledDate: core.scheduledDate, format: teamFormatPreset("senior_cup_2026"), competitionStatus: null, entries: [], groups: [], encounters: [], standings: [] };
      (snapshot.team.categories as any[]).push(team);
    }
    if (!team.format) team.format = teamFormatPreset("senior_cup_2026");
    return team;
  };
  const c40 = makeCategory("qa-team-40", "Equipos +40");
  const c50 = makeCategory("qa-team-50", "Equipos +50");
  const qaNames = [
    "Nicolás Silva", "Camila Rodríguez",
    "Martín Pereira", "Sofía Fernández",
    "Joaquín García", "Lucía Martínez",
    "Mateo González", "Valentina López",
    "Santiago Cabrera", "Martina Sosa",
    "Federico Bentancur", "Julieta Viera",
    "Ignacio Suárez", "Florencia Ramos",
    "Bruno Acosta", "Agustina Méndez",
    "Facundo Moreira", "Manuela Castro",
    "Tomás Olivera", "Catalina Núñez",
    "Sebastián Rivero", "Josefina Correa",
    "Gonzalo Barrios", "Paula Cardozo",
    "Rodrigo Delgado", "Emilia Techera",
    "Andrés Fagúndez", "Victoria Fontes",
    "Leandro Machado", "María Paz Duarte",
    "Franco Pintos", "Renata Álvarez",
    "Diego Etcheverry", "Clara Lorenzo",
    "Pablo Giménez", "Antonella Díaz",
    "Álvaro Ferreira", "Milagros Píriz",
    "Emiliano Santos", "Delfina Larrosa",
    "Juan Manuel Pérez", "Micaela Romero",
    "Mauricio Vidal", "Belén Cabrera",
    "Ramiro Silveira", "Carolina Méndez",
    "Hernán Freitas", "Malena Rocha",
    "Lucas Perdomo", "Ana Inés Silva",
    "Marcos Rodríguez", "Pilar Pereira",
    "Agustín García", "Noelia Fernández",
    "Felipe González", "Victoria López",
    "Lautaro Sosa", "Jimena Martínez",
    "Matías Suárez", "Rocío Viera",
    "Gabriel Acosta", "Cecilia Ramos",
    "Maximiliano Castro", "Lorena Núñez",
    "Alejandro Rivero",
  ] as const;
  const genders = Array.from({ length: qaNames.length }, (_, index) => index % 2 === 0 ? "male" : "female");
  for (let index = 0; index < qaNames.length; index += 1) {
    const id = `local-player:qa-${index + 1}`;
    if ((snapshot.workspace.participants.players as any[]).some((player) => player.id === id)) continue;
    const displayName = qaNames[index]!;
    const personId = `local-person:qa-${index + 1}`;
    (snapshot.workspace.participants.players as any[]).push({ id, organizationPersonId: personId, displayName, sportGender: genders[index], club: "HUAU QA", contact: "", duprSingles: Number((3.1 + (index % 15) * 0.07).toFixed(3)), duprDoubles: Number((3.2 + (index % 17) * 0.065).toFixed(3)), paymentStatus: "paid", playerStatus: "confirmed", source: "qa" });
    (snapshot.team.profiles as any[]).push({ id, personId, displayName, sportGender: genders[index], duprSingles: Number((3.1 + (index % 15) * 0.07).toFixed(3)), duprDoubles: Number((3.2 + (index % 17) * 0.065).toFixed(3)) });
    ensureDayLocalMeta(snapshot).localParticipantIds.push(id);
  }
  const profiles = snapshot.team.profiles as any[];
  const teamNamesByCategory: Record<string, readonly string[]> = {
    "qa-team-40": ["Costa Sur", "Los Ceibos", "Bahía Pickle", "Rambla Norte", "Monteverde", "Delta"],
    "qa-team-50": ["Atlántico", "Laguna", "La Brava", "Arenas", "Solís", "Punta Norte", "Cordón Pickle"],
  };
  const buildTeams = (category: any, count: number, offset: number) => {
    category.entries = [];
    const teamNames = teamNamesByCategory[String(category.id)] ?? [];
    if (teamNames.length !== count) throw new Error("QA_TEAM_NAMES_MISMATCH");
    let cursor = offset;
    for (let teamIndex = 0; teamIndex < count; teamIndex += 1) {
      const size = 4 + (teamIndex % 3);
      const roster = Array.from({ length: size }, (_, memberIndex) => {
        const profile = profiles[cursor + memberIndex]!;
        return { personId: profile.personId, name: profile.displayName, sportGender: profile.sportGender, role: memberIndex === 0 ? "captain" : "player" };
      });
      cursor += size;
      const teamId = `local-team:${category.id}:${teamIndex + 1}`;
      category.entries.push({ id: teamId, categoryId: category.id, displayName: teamNames[teamIndex]!, status: "confirmed", roster, seedRating: Number((roster.reduce((sum: number, member: any) => { const profile = profiles.find((row) => row.personId === member.personId); return sum + Number(profile?.duprDoubles ?? 0); }, 0) / roster.length).toFixed(3)), seedOrder: teamIndex + 1 });
      const meta = ensureDayLocalMeta(snapshot);
      if (!meta.localTeamIds.includes(teamId)) meta.localTeamIds.push(teamId);
      for (const member of roster) {
        const profile = profiles.find((row) => String(row.personId) === String(member.personId));
        if (!profile) continue;
        const profileId = String(profile.id);
        const assignments = snapshot.workspace.participants.playerCategories as any[];
        if (!assignments.some((row) => String(row.playerProfileId) === profileId && String(row.categoryId) === String(category.id))) {
          assignments.push({ playerProfileId: profileId, categoryId: String(category.id), partnerProfileId: null, source: "qa" });
        }
      }
    }
  };
  buildTeams(c40, 6, 0);
  buildTeams(c50, 7, 30);
  generateLocalTeamStructure(snapshot, String(c40.id), 1);
  generateLocalTeamStructure(snapshot, String(c50.id), 1);
  markStructureDirty(snapshot, 65);
  return snapshot;
}




/** Local-only senior Team QA; formats remain editable and no groups/results are generated. */
export function createSeniorTeamQaFixture(base: TournamentDayReformSnapshot) {
  const snapshot = cloneDay(base) as TournamentDayReformSnapshot;
  snapshot.workspace.core.categories = [];
  snapshot.workspace.participants.players = [];
  snapshot.workspace.participants.playerCategories = [];
  for (const key of ["entries","groups","matches","drawSessions","standings","crossGroup","categoryProgress","competitions"]) snapshot.workspace.standard[key] = [];
  snapshot.workspace.schedule.schedule = [];
  snapshot.team.profiles = [];
  snapshot.team.categories = [];
  snapshot.workspace.core.summary = { ...(snapshot.workspace.core.summary ?? {}), completedStandardMatches: 0 };
  snapshot.workspace.core.tournament.courtCount = 4;
  snapshot.workspace.core.settings.dailyStart = "08:00";
  snapshot.workspace.core.settings.dailyEnd = "23:00";
  delete snapshot.localMeta;
  initializeReformSnapshot(snapshot);
  const meta = ensureDayLocalMeta(snapshot);
  meta.qaFixture = { kind: "senior_team_75", createdAt: Date.now() };
  const rawStart = Number(snapshot.workspace.core.tournament.startAt ?? Date.now());
  const day = new Date(rawStart < 1e10 ? rawStart*1000 : rawStart).toISOString().slice(0,10);
  const names = [["Costa Sur","Ceibos","Rambla","Delta","Monteverde"], ["Atlántico","Laguna","Brava","Arenas","Solís","Cordón"], ["Ombú","Punta Norte","Sierra","Bahía"]];
  const ages = [40,50,60];
  let cursor = 0;
  for (const [index,teams] of names.entries()) {
    const age = ages[index]!;
    const id = `qa-senior-${age}`;
    const name = `Equipos +${age}`;
    snapshot.workspace.core.categories.push({id,name,entryType:"team",competitionGender:"mixed",registrationStatus:"closed",scheduledDate:day,sortOrder:index,entryCount:teams.length,structureLocked:0});
    const category = {id,name,scheduledDate:day,format:teamFormatPreset("senior_cup_2026"),competitionStatus:null,entries:[] as any[],groups:[],encounters:[],standings:[],structureLocked:0};
    snapshot.team.categories.push(category);
    for (const [teamIndex,teamName] of teams.entries()) {
      const teamId = `local-team:${id}:${teamIndex+1}`;
      const roster = Array.from({length:5},(_,memberIndex)=>{
        cursor++;
        const profileId = `local-player:qa-senior-${cursor}`;
        const personId = `local-person:qa-senior-${cursor}`;
        const sportGender = memberIndex===4 ? (teamIndex%2===0?"male":"female") : (memberIndex%2===0?"male":"female");
        const displayName = `QA ${age} · ${teamName} · ${sportGender==="male"?"M":"F"}${memberIndex+1}`;
        const duprSingles = Number((3.2+(cursor%12)*0.07).toFixed(3));
        const duprDoubles = Number((3.2+(cursor%15)*0.06).toFixed(3));
        snapshot.workspace.participants.players.push({id:profileId,organizationPersonId:personId,displayName,sportGender,club:"HUAU QA",contact:"",duprSingles,duprDoubles,paymentStatus:"paid",playerStatus:"confirmed",source:"qa"});
        snapshot.team.profiles.push({id:profileId,personId,displayName,sportGender,duprSingles,duprDoubles});
        snapshot.workspace.participants.playerCategories.push({playerProfileId:profileId,categoryId:id,partnerProfileId:null,source:"qa"});
        meta.localParticipantIds.push(profileId);
        return {personId,name:displayName,sportGender,role:memberIndex===0?"captain":memberIndex===4?"substitute":"player"};
      });
      category.entries.push({id:teamId,categoryId:id,displayName:teamName,status:"confirmed",roster,seedRating:3.5,seedOrder:teamIndex+1});
      meta.localTeamIds.push(teamId);
    }
  }
  markStructureDirty(snapshot,75);
  return snapshot;
}

export function createNationalCircuitQaFixture(
  base: TournamentDayReformSnapshot,
) {
  const snapshot = cloneDay(base) as TournamentDayReformSnapshot;
  initializeReformSnapshot(snapshot);

  // Isla QA: jamás mezcla entidades del torneo real.
  snapshot.workspace.core.categories = [];
  snapshot.workspace.participants.players = [];
  snapshot.workspace.participants.playerCategories = [];

  snapshot.workspace.standard.entries = [];
  snapshot.workspace.standard.groups = [];
  snapshot.workspace.standard.matches = [];
  snapshot.workspace.standard.drawSessions = [];
  snapshot.workspace.standard.standings = [];
  snapshot.workspace.standard.crossGroup = [];
  snapshot.workspace.standard.categoryProgress = [];
  snapshot.workspace.standard.competitions = [];

  snapshot.workspace.schedule.schedule = [];

  snapshot.team.profiles = [];
  snapshot.team.categories = [];

  snapshot.workspace.core.summary = {
    ...(snapshot.workspace.core.summary ?? {}),
    completedStandardMatches: 0,
  };

  const tournament =
    snapshot.workspace.core.tournament as any;
  const settings =
    snapshot.workspace.core.settings as any;

  tournament.courtCount = 4;

  // Ventana global amplia.
  // Viernes 18:00 se configura luego a nivel operativo,
  // junto con el formato real elegido para cada categoría.
  settings.dailyStart = "08:00";
  settings.dailyEnd = "23:00";

  delete snapshot.localMeta;
  initializeReformSnapshot(snapshot);

  const meta = ensureDayLocalMeta(snapshot);

  meta.qaFixture = {
    kind: "national_circuit_105",
    createdAt: Date.now(),
  };

  const rawStart = Number(
    tournament.startAt ?? Date.now(),
  );

  const startMs =
    rawStart < 10_000_000_000
      ? rawStart * 1000
      : rawStart;

  const day1 = new Date(startMs)
    .toISOString()
    .slice(0, 10);

  const day2 = new Date(startMs + 86_400_000)
    .toISOString()
    .slice(0, 10);

  const day3 = new Date(startMs + 172_800_000)
    .toISOString()
    .slice(0, 10);

  const categories =
    snapshot.workspace.core.categories as any[];

  const addCategory = (input: {
    id: string;
    name: string;
    entryType: "individual" | "pair";
    competitionGender: "male" | "female" | "mixed";
    scheduledDate: string;
  }) => {
    const category = {
      id: input.id,
      name: input.name,
      entryType: input.entryType,
      competitionGender: input.competitionGender,
      registrationStatus: "closed",
      scheduledDate: input.scheduledDate,
      sortOrder: categories.length,
      entryCount: 0,
    };

    categories.push(category);

    meta.schedule.categoryDates[input.id] =
      input.scheduledDate;

    return category;
  };

  // VIERNES · singles
  const singleMA = addCategory({
    id: "qa-single-m-a",
    name: "Single Masculino A",
    entryType: "individual",
    competitionGender: "male",
    scheduledDate: day1,
  });

  const singleMB = addCategory({
    id: "qa-single-m-b",
    name: "Single Masculino B",
    entryType: "individual",
    competitionGender: "male",
    scheduledDate: day1,
  });

  const singleF = addCategory({
    id: "qa-single-f",
    name: "Single Femenino",
    entryType: "individual",
    competitionGender: "female",
    scheduledDate: day1,
  });

  const singleM50 = addCategory({
    id: "qa-single-m-50",
    name: "Single Masculino +50",
    entryType: "individual",
    competitionGender: "male",
    scheduledDate: day1,
  });

  // SÁBADO · categorías grandes A/B
  const doubleFA = addCategory({
    id: "qa-double-f-a",
    name: "Dobles Femenino A",
    entryType: "pair",
    competitionGender: "female",
    scheduledDate: day2,
  });

  const doubleFB = addCategory({
    id: "qa-double-f-b",
    name: "Dobles Femenino B",
    entryType: "pair",
    competitionGender: "female",
    scheduledDate: day2,
  });

  const doubleMB = addCategory({
    id: "qa-double-m-b",
    name: "Dobles Masculino B",
    entryType: "pair",
    competitionGender: "male",
    scheduledDate: day2,
  });

  const doubleMA = addCategory({
    id: "qa-double-m-a",
    name: "Dobles Masculino A",
    entryType: "pair",
    competitionGender: "male",
    scheduledDate: day2,
  });

  const mixedB = addCategory({
    id: "qa-mixed-b",
    name: "Dobles Mixto B",
    entryType: "pair",
    competitionGender: "mixed",
    scheduledDate: day2,
  });

  // DOMINGO · +50 y mixtos restantes
  const doubleM50 = addCategory({
    id: "qa-double-m-50",
    name: "Dobles Masculino +50",
    entryType: "pair",
    competitionGender: "male",
    scheduledDate: day3,
  });

  const doubleF50 = addCategory({
    id: "qa-double-f-50",
    name: "Dobles Femenino +50",
    entryType: "pair",
    competitionGender: "female",
    scheduledDate: day3,
  });

  const mixedA = addCategory({
    id: "qa-mixed-a",
    name: "Dobles Mixto A",
    entryType: "pair",
    competitionGender: "mixed",
    scheduledDate: day3,
  });

  const mixed50 = addCategory({
    id: "qa-mixed-50",
    name: "Dobles Mixto +50",
    entryType: "pair",
    competitionGender: "mixed",
    scheduledDate: day3,
  });

  const surnames = [
    "Silva",
    "Pereira",
    "Rodríguez",
  ] as const;

  const maleFirstNames = [
    "Nicolás",
    "Martín",
    "Joaquín",
    "Mateo",
    "Santiago",
    "Federico",
    "Ignacio",
    "Bruno",
    "Facundo",
    "Tomás",
    "Sebastián",
    "Gonzalo",
    "Rodrigo",
    "Andrés",
    "Leandro",
    "Franco",
    "Diego",
    "Pablo",
    "Álvaro",
    "Emiliano",
    "Mauricio",
    "Ramiro",
  ] as const;

  const femaleFirstNames = [
    "Camila",
    "Sofía",
    "Lucía",
    "Valentina",
    "Martina",
    "Julieta",
    "Florencia",
    "Agustina",
    "Manuela",
    "Catalina",
    "Josefina",
    "Paula",
    "Emilia",
  ] as const;

  const maleNames = maleFirstNames.flatMap(
    (firstName) =>
      surnames.map(
        (surname) => `${firstName} ${surname}`,
      ),
  );

  const femaleNames = femaleFirstNames.flatMap(
    (firstName) =>
      surnames.map(
        (surname) => `${firstName} ${surname}`,
      ),
  );

  if (
    maleNames.length !== 66 ||
    femaleNames.length !== 39
  ) {
    throw new Error("QA_NATIONAL_NAMES_INVALID");
  }

  const players =
    snapshot.workspace.participants.players as any[];

  const createPlayers = (
    names: string[],
    gender: "male" | "female",
  ) => {
    return names.map((displayName, index) => {
      const tierA =
        gender === "male"
          ? index < 30
          : index < 18;

      const id =
        `local-player:national-${gender}-${index + 1}`;

      const personId =
        `local-person:national-${gender}-${index + 1}`;

      const duprSingles = Number(
        (
          tierA
            ? 4.05 + (index % 9) * 0.07
            : 3.15 + (index % 10) * 0.065
        ).toFixed(3),
      );

      const duprDoubles = Number(
        (
          tierA
            ? 4.10 + (index % 9) * 0.07
            : 3.20 + (index % 10) * 0.065
        ).toFixed(3),
      );

      const player = {
        id,
        organizationPersonId: personId,
        displayName,
        sportGender: gender,
        club:
          index % 4 === 0
            ? "Club Atlántico"
            : index % 4 === 1
              ? "Costa Pickle"
              : index % 4 === 2
                ? "Rambla Sports"
                : "Punta Pickle",
        contact: "",
        duprSingles,
        duprDoubles,
        paymentStatus: "paid",
        playerStatus: "confirmed",
        source: "qa-national-circuit",
      };

      players.push(player);
      meta.localParticipantIds.push(id);

      return player;
    });
  };

  const malePlayers =
    createPlayers(maleNames, "male");

  const femalePlayers =
    createPlayers(femaleNames, "female");

  if (players.length !== 105) {
    throw new Error("QA_NATIONAL_PLAYER_COUNT_INVALID");
  }

  // Cohortes A/B deliberadamente separadas.
  // Así un jugador A no termina artificialmente anotado
  // en la misma disciplina B.
  const maleA = malePlayers.slice(0, 30);
  const maleB = malePlayers.slice(30);

  const femaleA = femalePlayers.slice(0, 18);
  const femaleB = femalePlayers.slice(18);

  // Pool +50 distribuido entre A y B.
  const seniorMale = [
    ...maleA.slice(0, 12),
    ...maleB.slice(0, 12),
  ];

  const seniorFemale = [
    ...femaleA.slice(0, 8),
    ...femaleB.slice(0, 8),
  ];

  const allPlayers = [
    ...malePlayers,
    ...femalePlayers,
  ];

  const order = new Map(
    allPlayers.map(
      (player, index) => [
        String(player.id),
        index,
      ],
    ),
  );

  const categoryLoad = new Map(
    allPlayers.map(
      (player) => [
        String(player.id),
        0,
      ],
    ),
  );

  const loadFor = (player: any) =>
    Number(
      categoryLoad.get(String(player.id)) ?? 0,
    );

  const take = (
    pool: any[],
    count: number,
    label: string,
  ) => {
    const eligible = pool
      .filter(
        (player) => loadFor(player) < 3,
      )
      .sort(
        (a, b) =>
          loadFor(a) - loadFor(b) ||
          Number(order.get(String(a.id)) ?? 0) -
            Number(order.get(String(b.id)) ?? 0),
      );

    if (eligible.length < count) {
      throw new Error(
        `QA_NATIONAL_MAX_THREE_FAILED:${label}`,
      );
    }

    const selected =
      eligible.slice(0, count);

    for (const player of selected) {
      categoryLoad.set(
        String(player.id),
        loadFor(player) + 1,
      );
    }

    return selected;
  };

  const addSingles = (
    category: any,
    pool: any[],
    count: number,
  ) => {
    const selected = take(
      pool,
      count,
      String(category.id),
    );

    for (const player of selected) {
      addLocalStandardEntry(snapshot, {
        categoryId: String(category.id),
        profileIds: [String(player.id)],
        rating: Number(
          player.duprSingles ?? 0,
        ),
      });
    }
  };

  const addSameGenderPairs = (
    category: any,
    pool: any[],
    personCount: number,
  ) => {
    if (personCount % 2 !== 0) {
      throw new Error(
        `QA_NATIONAL_PAIR_COUNT_INVALID:${category.id}`,
      );
    }

    const selected = take(
      pool,
      personCount,
      String(category.id),
    );

    for (
      let index = 0;
      index < selected.length;
      index += 2
    ) {
      const first = selected[index]!;
      const second = selected[index + 1]!;

      addLocalStandardEntry(snapshot, {
        categoryId: String(category.id),
        profileIds: [
          String(first.id),
          String(second.id),
        ],
        rating: Number(
          (
            Number(first.duprDoubles ?? 0) +
            Number(second.duprDoubles ?? 0)
          ).toFixed(3),
        ),
      });
    }
  };

  const addMixedPairs = (
    category: any,
    malePool: any[],
    femalePool: any[],
    pairCount: number,
  ) => {
    const males = take(
      malePool,
      pairCount,
      `${category.id}:male`,
    );

    const females = take(
      femalePool,
      pairCount,
      `${category.id}:female`,
    );

    for (
      let index = 0;
      index < pairCount;
      index += 1
    ) {
      const male = males[index]!;
      const female = females[index]!;

      addLocalStandardEntry(snapshot, {
        categoryId: String(category.id),
        profileIds: [
          String(male.id),
          String(female.id),
        ],
        rating: Number(
          (
            (
              Number(male.duprDoubles ?? 0) +
              Number(female.duprDoubles ?? 0)
            ) / 2
          ).toFixed(3),
        ),
      });
    }
  };

  // Primero reservamos capacidad de los +50.
  addSingles(
    singleM50,
    seniorMale,
    9,
  );

  addSameGenderPairs(
    doubleM50,
    seniorMale,
    16,
  );

  addSameGenderPairs(
    doubleF50,
    seniorFemale,
    12,
  );

  addMixedPairs(
    mixed50,
    seniorMale,
    seniorFemale,
    7,
  );

  // Singles generales.
  addSingles(
    singleMA,
    maleA,
    10,
  );

  addSingles(
    singleMB,
    maleB,
    12,
  );

  addSingles(
    singleF,
    femalePlayers,
    8,
  );

  // Dobles A/B.
  addSameGenderPairs(
    doubleMA,
    maleA,
    28,
  );

  addSameGenderPairs(
    doubleMB,
    maleB,
    36,
  );

  addSameGenderPairs(
    doubleFA,
    femaleA,
    14,
  );

  addSameGenderPairs(
    doubleFB,
    femaleB,
    16,
  );

  // Mixtos.
  addMixedPairs(
    mixedA,
    maleA,
    femaleA,
    9,
  );

  addMixedPairs(
    mixedB,
    maleB,
    femaleB,
    20,
  );

  const loads = [
    ...categoryLoad.values(),
  ];

  if (
    loads.some(
      (count) => count < 1 || count > 3,
    )
  ) {
    throw new Error(
      "QA_NATIONAL_CATEGORY_LIMIT_INVALID",
    );
  }

  if (
    snapshot.workspace.standard.competitions.length ||
    snapshot.workspace.standard.groups.length ||
    snapshot.workspace.standard.matches.length ||
    snapshot.workspace.schedule.schedule.length ||
    snapshot.team.categories.length
  ) {
    throw new Error(
      "QA_NATIONAL_MUST_START_UNCONFIGURED",
    );
  }

  markStructureDirty(snapshot, 105);

  return snapshot;
}


export function clearDaySchedule(snapshot: TournamentDayReformSnapshot) {
  if (ensureDayLocalMeta(snapshot).schedule.suspensionApplied) throw new Error("SUSPENSION_USE_PREVIEW_OR_BACKUP");
  snapshot.workspace.schedule.schedule = [];
  for (const match of snapshot.workspace.standard.matches as any[]) {
    match.scheduleStart = null;
    match.scheduleEnd = null;
    match.courtLabel = null;
  }
  for (const category of snapshot.team.categories as any[]) {
    for (const encounter of category.encounters ?? []) {
      for (const match of encounter.matches ?? []) {
        match.scheduleStart = null;
        match.scheduleEnd = null;
        match.courtLabel = null;
        match.scheduleStatus = null;
      }
    }
  }
  const meta = ensureDayLocalMeta(snapshot);
  meta.schedule.lockedUnitIds = [];
  meta.schedule.lastConflicts = [];
  markStructureDirty(snapshot);
}

export function resetDayCategoryCompetition(snapshot: TournamentDayReformSnapshot, categoryId: string) {
  snapshot.workspace.standard.competitions = (snapshot.workspace.standard.competitions as any[]).filter(
    (competition) => String(competition.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.groups = (snapshot.workspace.standard.groups as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.matches = (snapshot.workspace.standard.matches as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.drawSessions = (snapshot.workspace.standard.drawSessions as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.standings = (snapshot.workspace.standard.standings as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.crossGroup = (snapshot.workspace.standard.crossGroup as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  snapshot.workspace.standard.categoryProgress = (snapshot.workspace.standard.categoryProgress as any[]).filter(
    (row) => String(row.id ?? row.categoryId) !== categoryId,
  );
  const teamCategory = (snapshot.team.categories as any[]).find((category) => String(category.id) === categoryId);
  if (teamCategory) {
    teamCategory.groups = [];
    teamCategory.encounters = [];
    teamCategory.standings = [];
    teamCategory.structureLocked = 0;
    teamCategory.competitionStatus = null;
  }
  snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  const core = (snapshot.workspace.core.categories as any[]).find((category) => String(category.id) === categoryId);
  if (core) {
    core.structureLocked = 0;
    core.competitionStatus = null;
    core.groupMatchCount = 0;
    core.finishedGroupMatchCount = 0;
    core.finalMatchCount = 0;
  }
  markStructureDirty(snapshot);
  markLiveDirty(snapshot);
}

function replaceAndSyncStandardCompetition(
  snapshot: TournamentDayReformSnapshot,
  competition: Competition,
) {
  const competitions = snapshot.workspace.standard.competitions as Competition[];
  const index = competitions.findIndex(
    (candidate) => String(candidate.categoryId) === String(competition.categoryId),
  );

  if (index >= 0) competitions[index] = competition;
  else competitions.push(competition);

  syncStandardCompetition(snapshot, competition);
}

export function rebuildDayStandardFinalPhase(
  snapshot: TournamentDayReformSnapshot,
  categoryId: string,
) {
  const competition = (snapshot.workspace.standard.competitions as Competition[]).find(
    (candidate) => String(candidate.categoryId) === categoryId,
  );

  if (!competition) throw new Error("STANDARD_COMPETITION_NOT_FOUND");

  const groupEncounters = competition.encounters.filter(
    (encounter) => encounter.stage === "group",
  );

  if (!groupEncounters.length) {
    throw new Error("STANDARD_GROUP_STAGE_NOT_FOUND");
  }

  if (groupEncounters.some((encounter) => encounter.status !== "finished")) {
    throw new Error("GROUP_STAGE_INCOMPLETE");
  }

  const rebuilt = generateFinalPhase({
    ...competition,
    encounters: cloneDay(groupEncounters),
    finalGenerated: false,
  });

  replaceAndSyncStandardCompetition(snapshot, rebuilt);

  const encounterById = new Map(
    rebuilt.encounters.map((encounter) => [String(encounter.id), encounter] as const),
  );
  snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[])
    .filter((row) => {
      if (String(row.categoryId) !== String(categoryId)) return true;
      if (String(row.stage) === "group") return true;
      return encounterById.has(String(row.encounterId ?? ""));
    })
    .map((row) => {
      if (String(row.categoryId) !== String(categoryId)) return row;
      const encounter = encounterById.get(String(row.encounterId ?? ""));
      if (!encounter) return row;
      return {
        ...row,
        entryAId: encounter.entryA?.id ?? null,
        sideA: encounter.entryA?.name ?? null,
        entryBId: encounter.entryB?.id ?? null,
        sideB: encounter.entryB?.name ?? null,
        status: encounter.status === "finished" ? "completed" : "bound",
        provisional: false,
      };
    });

  markStructureDirty(snapshot);
  markLiveDirty(snapshot);

  return rebuilt;
}

export function swapDayStandardFirstRoundEntry(
  snapshot: TournamentDayReformSnapshot,
  categoryId: string,
  encounterId: string,
  side: "A" | "B",
  replacementEntryId: string,
) {
  const current = (
    snapshot.workspace.standard.competitions as Competition[]
  ).find(
    (candidate) =>
      String(candidate.categoryId) === String(categoryId),
  );

  if (!current) {
    throw new Error("STANDARD_COMPETITION_NOT_FOUND");
  }

  if (
    current.format.playoffMode !== "standard" ||
    !current.finalGenerated
  ) {
    throw new Error("STANDARD_FIRST_ROUND_NOT_READY");
  }

  const postGroupStarted = current.encounters.some(
    (encounter) =>
      encounter.stage !== "group" &&
      ["finished", "in_progress"].includes(
        String(encounter.status),
      ),
  );

  if (postGroupStarted) {
    throw new Error("STANDARD_FIRST_ROUND_EDIT_AFTER_RESULTS");
  }

  const next = cloneDay(current) as Competition;

  const firstRound = next.encounters.filter(
    (encounter) =>
      encounter.stage !== "group" &&
      encounter.stage !== "consolation" &&
      Number(encounter.roundNumber) === 1,
  );

  const target = firstRound.find(
    (encounter) => String(encounter.id) === encounterId,
  );

  if (!target) {
    throw new Error("STANDARD_FIRST_ROUND_MATCH_NOT_FOUND");
  }

  const currentEntry =
    side === "A" ? target.entryA : target.entryB;

  if (!currentEntry) {
    throw new Error("STANDARD_FIRST_ROUND_EMPTY_SIDE");
  }

  if (currentEntry.id === replacementEntryId) return current;

  let source:
    | { encounter: typeof target; side: "A" | "B" }
    | null = null;

  for (const encounter of firstRound) {
    if (encounter.entryA?.id === replacementEntryId) {
      source = { encounter, side: "A" };
      break;
    }
    if (encounter.entryB?.id === replacementEntryId) {
      source = { encounter, side: "B" };
      break;
    }
  }

  if (!source) {
    throw new Error("STANDARD_FIRST_ROUND_ENTRY_NOT_FOUND");
  }

  const replacement =
    source.side === "A"
      ? source.encounter.entryA
      : source.encounter.entryB;

  if (!replacement) {
    throw new Error("STANDARD_FIRST_ROUND_ENTRY_NOT_FOUND");
  }

  if (side === "A") target.entryA = cloneDay(replacement);
  else target.entryB = cloneDay(replacement);

  if (source.side === "A") {
    source.encounter.entryA = cloneDay(currentEntry);
  } else {
    source.encounter.entryB = cloneDay(currentEntry);
  }

  const firstRoundIds = new Set(
    firstRound.map((encounter) => encounter.id),
  );

  next.encounters = next.encounters.map((encounter) => {
    if (
      encounter.stage === "group" ||
      encounter.stage === "consolation"
    ) {
      return encounter;
    }

    const isFirstRound = firstRoundIds.has(encounter.id);
    const copy: CompetitionEncounter = {
      ...encounter,
      winnerEntryId: null,
      scoreA: null,
      scoreB: null,
      sets: [],
    };

    if (isFirstRound) {
      if (copy.entryA && copy.entryB) {
        copy.status = "ready";
      } else if (copy.entryA || copy.entryB) {
        copy.status = "bye";
        copy.winnerEntryId =
          copy.entryA?.id ?? copy.entryB?.id ?? null;
      } else {
        copy.status = "pending";
      }
      return copy;
    }

    if (
      copy.sourceEncounterAId ||
      copy.sourceLoserAId
    ) {
      copy.entryA = null;
    }

    if (
      copy.sourceEncounterBId ||
      copy.sourceLoserBId
    ) {
      copy.entryB = null;
    }

    copy.status = "pending";
    return copy;
  });

  const progressed = progressEncounterSources(next);

  replaceAndSyncStandardCompetition(snapshot, progressed);

  const encounterById = new Map(
    progressed.encounters.map(
      (encounter) => [String(encounter.id), encounter] as const,
    ),
  );

  // Los bloques ya programados mantienen horario/cancha por ID,
  // pero sus lados visibles se actualizan al nuevo cuadro.
  for (const row of snapshot.workspace.schedule.schedule as any[]) {
    if (String(row.categoryId) !== String(categoryId)) continue;

    const encounter = encounterById.get(
      String(row.encounterId ?? ""),
    );
    if (!encounter) continue;

    row.entryAId = encounter.entryA?.id ?? null;
    row.sideA = encounter.entryA?.name ?? null;
    row.entryBId = encounter.entryB?.id ?? null;
    row.sideB = encounter.entryB?.name ?? null;
  }

  markStructureDirty(snapshot);
  return progressed;
}

export function clearDayCategoryResults(snapshot: TournamentDayReformSnapshot, categoryId: string) {
  const competition = (snapshot.workspace.standard.competitions as any[]).find(
    (candidate) => String(candidate.categoryId) === categoryId,
  );
  if (competition?.groups?.length) {
    const rebuilt = buildCompetitionFromGroups({
      id: competition.id,
      categoryId,
      groups: cloneDay(competition.groups),
      format: competition.format,
    });
    replaceAndSyncStandardCompetition(snapshot, rebuilt);
  }
  const teamCategory = (snapshot.team.categories as any[]).find(
    (category) => String(category.id) === categoryId,
  );
  if (teamCategory?.format) {
    const rows = teamCategory.groups ?? [];
    const groupIds = [...new Set(rows.map((row: any) => String(row.id)))];
    const entryById = new Map<string, any>(
      (teamCategory.entries ?? []).map((entry: any) => [String(entry.id), entry] as const),
    );
    const encounters: any[] = [];
    for (const groupId of groupIds) {
      const groupRows = rows.filter((row: any) => String(row.id) === groupId);
      if (!groupRows.length) continue;
      const group = {
        id: groupId,
        name: String(groupRows[0]?.name ?? groupId),
        entries: groupRows.map((row: any) => ({
          id: String(row.entryId),
          name: String(row.entryName),
          roster: cloneDay(entryById.get(String(row.entryId))?.roster ?? []),
        })),
      };
      for (const plan of generateTeamRoundRobinEncounters(group as any, teamCategory.format)) {
        const id = `local-team-encounter:${categoryId}:${plan.id}`;
        encounters.push({
          id,
          categoryId,
          stage: "group",
          roundLabel: teamCategory.format.competition.groupRounds === 2
            ? `Group stage · Leg ${plan.legNumber}`
            : "Group stage",
          roundNumber: plan.roundNumber ?? null,
          groupId: plan.groupId,
          groupName: plan.groupName,
          legNumber: plan.legNumber,
          entryAId: plan.entryAId,
          sideA: entryById.get(String(plan.entryAId))?.displayName ?? null,
          entryBId: plan.entryBId,
          sideB: entryById.get(String(plan.entryBId))?.displayName ?? null,
          sourceEncounterAId: null,
          sourceEncounterBId: null,
          sourceLoserAId: null,
          sourceLoserBId: null,
          status: "ready",
          winnerEntryId: null,
          matches: teamMatchRowsForPlan(teamCategory, id, plan.rubbers),
          lineups: [],
        });
      }
    }
    teamCategory.encounters = encounters;
    teamCategory.standings = [];
    teamCategory.competitionStatus = encounters.length ? "group_stage" : null;
  }
  snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[]).filter(
    (row) => String(row.categoryId) !== categoryId,
  );
  markStructureDirty(snapshot);
  markLiveDirty(snapshot);
}

export function teamEntryRating(snapshot: TournamentDayReformSnapshot, categoryId: string, entryId: string) {
  const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  const entry = category?.entries?.find((row: any) => String(row.id) === entryId);
  if (!entry?.roster?.length) return 0;
  const profiles = new Map((snapshot.team.profiles as any[]).map((profile) => [String(profile.personId), profile] as const));
  const values = entry.roster.map((member: any) => Number(profiles.get(String(member.personId))?.duprDoubles ?? 0)).filter((value: number) => value > 0);
  return values.length ? values.reduce((sum: number, value: number) => sum + value, 0) / values.length : 0;
}

export function moveLocalStandardEntryToGroup(snapshot: TournamentDayReformSnapshot, categoryId: string, entryId: string, targetGroupId: string) {
  const competition = (snapshot.workspace.standard.competitions as any[]).find((row) => String(row.categoryId) === categoryId);
  if (!competition) throw new Error("STANDARD_COMPETITION_NOT_FOUND");
  if ((competition.encounters ?? []).some((encounter: any) => ["finished", "in_progress"].includes(String(encounter.status)))) throw new Error("STANDARD_GROUP_MOVE_HAS_RESULTS");
  const groups = cloneDay(competition.groups ?? []);
  let moved: any = null;
  for (const group of groups) {
    const index = group.entries.findIndex((entry: any) => String(entry.id) === entryId);
    if (index >= 0) moved = group.entries.splice(index, 1)[0];
  }
  const target = groups.find((group: any) => String(group.id) === targetGroupId);
  if (!moved || !target) throw new Error("STANDARD_GROUP_MOVE_TARGET_NOT_FOUND");
  target.entries.push(moved);
  const rebuilt = buildCompetitionFromGroups({ id: competition.id, categoryId, groups, format: competition.format });
  replaceAndSyncStandardCompetition(snapshot, rebuilt);
  snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[]).filter((row) => String(row.categoryId) !== categoryId);
  markStructureDirty(snapshot);
}

function teamMatchRowsForPlan(category: any, encounterId: string, rubbers: any[]) {
  return rubbers.sort((a,b)=>Number(a.order)-Number(b.order)).map((rubber: any) => ({
    id: `local-team-match:${encounterId}:${rubber.key}`,
    encounterId,
    rubberKey: rubber.key,
    rubberOrder: rubber.order,
    mode: rubber.mode,
    competitionGender: rubber.gender,
    bestOf: rubber.bestOf,
    pointTarget: rubber.pointTarget,
    scoringMode: rubber.scoringMode,
    status: teamInitialRubberReady(category.format, String(rubber.key)) ? "ready" : "pending",
    winnerSide: null, scoreA: null, scoreB: null, resultStatus: null,
    scheduleStart: null, scheduleEnd: null, courtLabel: null, scheduleStatus: null, sets: [],
  }));
}

export function moveLocalTeamEntryToGroup(snapshot: TournamentDayReformSnapshot, categoryId: string, entryId: string, targetGroupId: string) {
  const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
  if (!category?.format) throw new Error("TEAM_FORMAT_NOT_FOUND");
  if ((category.encounters ?? []).some((encounter: any) => (encounter.matches ?? []).some((match: any) => match.resultStatus))) throw new Error("TEAM_GROUP_MOVE_HAS_RESULTS");
  const rows = category.groups ?? [];
  const current = rows.find((row: any) => String(row.entryId) === entryId);
  const targetSeed = rows.find((row: any) => String(row.id) === targetGroupId);
  if (!current || !targetSeed) throw new Error("TEAM_GROUP_MOVE_TARGET_NOT_FOUND");
  current.id = targetSeed.id;
  current.name = targetSeed.name;
  const groupIds = [...new Set(rows.map((row: any) => String(row.id)))];
  const entryById = new Map<string, any>((category.entries ?? []).map((entry: any) => [String(entry.id), entry] as const));
  const encounters: any[] = [];
  for (const groupId of groupIds) {
    const groupRows = rows.filter((row: any) => String(row.id) === groupId);
    const group = { id: groupId, name: String(groupRows[0]?.name ?? groupId), entries: groupRows.map((row: any) => ({ id: String(row.entryId), name: String(row.entryName), rating: Number(entryById.get(String(row.entryId))?.seedRating ?? 0) })) };
    for (const plan of generateTeamRoundRobinEncounters(group as any, category.format)) {
      const id = `local-team-encounter:${categoryId}:${plan.id}`;
      const a = entryById.get(String(plan.entryAId)); const b = entryById.get(String(plan.entryBId));
      encounters.push({ id, categoryId, stage: "group", roundLabel: category.format.competition.groupRounds===2?`Group stage · Leg ${plan.legNumber}`:"Group stage", roundNumber: plan.roundNumber ?? null, groupId: plan.groupId, groupName: plan.groupName, legNumber: plan.legNumber, entryAId: plan.entryAId, sideA: a?.displayName ?? null, entryBId: plan.entryBId, sideB: b?.displayName ?? null, sourceEncounterAId:null, sourceEncounterBId:null, sourceLoserAId:null, sourceLoserBId:null, status:"ready", winnerEntryId:null, matches:teamMatchRowsForPlan(category,id,plan.rubbers), lineups:[] });
    }
  }
  category.encounters = encounters;
  category.standings = [];
  category.competitionStatus = "group_stage";
  snapshot.workspace.schedule.schedule = (snapshot.workspace.schedule.schedule as any[]).filter((row) => String(row.categoryId) !== categoryId);
  markStructureDirty(snapshot);
}

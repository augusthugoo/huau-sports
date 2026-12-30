import { resolveOperationalRest, resolveScheduleWaitStrategy, operationalReservationMode } from "./TournamentDayScheduleDefaults";
import { summarizeGeneratedSchedule } from "./TournamentDayScheduleSummary";
import { showActionNotice } from "./AdminActionNotice";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { actualTeamPlayerIds } from "./TeamResultParticipants";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Locale } from "./i18n";
import {
  advanceLocalLiveDraw,
  applyLocalTeamPreset,
  cloneDay,
  generateLocalStandardStructure,
  generateLocalTeamStructure,
  saveLocalStandardFormat,
  setLocalTeamFormat,
  startLocalLiveDraw,
} from "./TournamentDayEngine";
import { normalizeStandardScoringMode } from "@huau/core";
import type {
  StandardStandingCriterion,
  TeamFormat,
} from "@huau/core";
import {
  ensureDayLocalMeta,
  regenerateGlobalSchedule,
  setDayTeamCourts,
  markStructureDirty,
  moveLocalStandardEntryToGroup,
  moveLocalTeamEntryToGroup,
  swapDayStandardFirstRoundEntry,
  standardFinalPlan,
  teamEntryRating,
  type TournamentDayReformSnapshot,
} from "./TournamentDayReformEngine";
import { FormatExplanationPanel, explanationForPersistedFormat } from "./FormatExplanationPanel";
import { HuauBroadcastTV } from "./HuauBroadcastTV";

export type EpicDayMutate = (
  fn: (snapshot: TournamentDayReformSnapshot) => void,
  message?: string,
  kind?: "structure" | "live" | "neutral",
) => Promise<void>;

const tr = (locale: Locale, es: string, en: string) => (locale === "es" ? es : en);
const round2 = (value: number) => Math.round(value * 100) / 100;

const STANDARD_STANDING_CRITERIA: Array<{
  id: StandardStandingCriterion;
  es: string;
  en: string;
}> = [
  { id: "head_to_head", es: "Enfrentamiento directo", en: "Head-to-head" },
  { id: "mini_wins", es: "Victorias mini-tabla (3+)", en: "Mini-table wins (3+)" },
  { id: "mini_diff", es: "Diferencia mini-tabla (3+)", en: "Mini-table differential (3+)" },
  { id: "point_diff", es: "Diferencia total de puntos", en: "Overall point differential" },
  { id: "points_for", es: "Puntos anotados", en: "Points scored" },
  { id: "rating", es: "Rating", en: "Rating" },
];

const DEFAULT_STANDARD_CRITERIA =
  STANDARD_STANDING_CRITERIA.map((criterion) => criterion.id);

// Only competition rules travel to the next unconfigured category.
// Group counts, entries, teams and generated fixtures never carry over.
const FORMAT_DRAFT_FIELDS = [
  "groupRounds", "qualifiers", "wildcards", "playoffMode", "bronze",
  "crossGroupMethod", "finalDrawMethod", "consolationMode", "medalSchedule",
  "preBestOf", "preTarget", "medalBestOf", "medalTarget",
  "groupScoringMode", "finalScoringMode",
  "avoidGroupRematches", "preferredRestSlots",
  ...STANDARD_STANDING_CRITERIA.map((criterion) => `standardCriterionOrder:${criterion.id}`),
];
const FORMAT_DRAFT_CHECKBOXES = new Set(["bronze", "avoidGroupRematches"]);

function standardCriterionLabel(
  locale: Locale,
  id: StandardStandingCriterion,
) {
  const row = STANDARD_STANDING_CRITERIA.find(
    (criterion) => criterion.id === id,
  );
  return row ? tr(locale, row.es, row.en) : id;
}

function standardCriteriaSummary(locale: Locale, format: any) {
  const criteria = Array.isArray(format?.standingsCriteria) &&
    format.standingsCriteria.length
    ? format.standingsCriteria as StandardStandingCriterion[]
    : DEFAULT_STANDARD_CRITERIA;

  return [
    tr(locale, "Victorias", "Wins"),
    ...criteria.map((criterion) =>
      standardCriterionLabel(locale, criterion),
    ),
  ].join(" → ");
}


function rubberDisplayCode(rubber: any) {
  const candidate = String(rubber?.displayCode ?? rubber?.rubberCode ?? rubber?.key ?? "").trim();
  if (candidate && !/^custom[-_:]/i.test(candidate) && !/^r?\d{8,}$/i.test(candidate)) return candidate;
  const order = Math.max(1, Number(rubber?.order ?? rubber?.rubberOrder ?? 1) || 1);
  return `R${order}`;
}

function seedingMethodFor(snapshot: TournamentDayReformSnapshot, category: any) {
  const source = category?.entryType === "team"
    ? (snapshot.team.categories as any[]).find((row) => String(row.id) === String(category?.id))
    : category;
  const value = String(source?.seedingMethod ?? source?.daySeedingMethod ?? "snake");
  return ["snake", "random", "manual", "live"].includes(value) ? value : "snake";
}

function seedingMethodLabel(locale: Locale, method: string) {
  if (method === "random") return tr(locale, "Aleatorio", "Random");
  if (method === "manual") return tr(locale, "Manual", "Manual");
  if (method === "live") return tr(locale, "Sorteo en vivo", "Live draw");
  return tr(locale, "DUPR / serpentina", "DUPR / snake");
}

function toMs(value: number) {
  return value < 10_000_000_000 ? value * 1000 : value;
}

function dayMinutes(start: string, end: string) {
  const parse = (value: string) => {
    const [h = 0, m = 0] = value.split(":").map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  return Math.max(0, parse(end) - parse(start));
}

function balancedSizes(entries: number, groups: number) {
  const count = Math.max(1, Math.min(groups, Math.max(1, entries)));
  return Array.from({ length: count }, (_, index) =>
    Math.floor(entries / count) + (index < entries % count ? 1 : 0),
  );
}

function roundRobinMatches(sizes: number[], rounds = 1) {
  return sizes.reduce((sum, size) => sum + (size * (size - 1)) / 2, 0) * Math.max(1, rounds);
}

function playoffMatches(
  groups: number,
  qualifiersPerGroup: number,
  wildcards: number,
  mode: string,
  bronze: boolean,
) {
  if (mode === "league_only") return 0;
  if (mode === "top2_final") return 1;
  if (mode === "top3_step") return 2 + (bronze ? 1 : 0);
  if (mode === "top4_semis") return 3 + (bronze ? 1 : 0);
  const qualified = Math.max(2, groups * Math.max(1, qualifiersPerGroup) + Math.max(0, wildcards));
  return Math.max(1, qualified - 1) + (bronze && qualified >= 4 ? 1 : 0);
}

function suggestedGroups(entries: number, preferred: number, maxGroups: number) {
  let best = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let groups = 1; groups <= Math.max(1, maxGroups); groups += 1) {
    const sizes = balancedSizes(entries, groups);
    if (sizes.some((size) => size < 2)) continue;
    const score = sizes.reduce((sum, size) => sum + Math.abs(size - preferred), 0);
    if (score < bestScore) {
      best = groups;
      bestScore = score;
    }
  }
  return best;
}

function activeGroupCount(snapshot: TournamentDayReformSnapshot, categoryId: string, isTeam: boolean) {
  if (isTeam) {
    const category = (snapshot.team.categories as any[]).find((row) => String(row.id) === categoryId);
    return new Set((category?.groups ?? []).map((row: any) => String(row.id))).size;
  }
  const competition = (snapshot.workspace.standard.competitions as any[]).find(
    (row) => String(row.categoryId) === categoryId,
  );
  return competition?.groups?.length ?? 0;
}

function categoryEntryCount(snapshot: TournamentDayReformSnapshot, category: any) {
  if (category.entryType === "team") {
    return (
      (snapshot.team.categories as any[]).find((row) => String(row.id) === String(category.id))?.entries?.length ?? 0
    );
  }
  return (snapshot.workspace.standard.entries as any[]).filter(
    (row) => String(row.categoryId) === String(category.id),
  ).length;
}

function categoryFormat(snapshot: TournamentDayReformSnapshot, category: any) {
  if (category.entryType === "team") {
    return (snapshot.team.categories as any[]).find((row) => String(row.id) === String(category.id))?.format ?? null;
  }
  const competition = (snapshot.workspace.standard.competitions as any[]).find(
    (row) => String(row.categoryId) === String(category.id),
  );
  if (competition?.format) return competition.format;
  try {
    return category.configJson ? JSON.parse(category.configJson) : null;
  } catch {
    return null;
  }
}

function formatModeLabel(locale: Locale, value: string) {
  const labels: Record<string, [string, string]> = {
    standard: ["Cuadro estándar", "Standard bracket"],
    top2_final: ["Top 2 → final", "Top 2 → final"],
    top4_semis: ["Top 4 → semifinales", "Top 4 → semifinals"],
    top3_step: ["Escalera Top 3", "Top 3 ladder"],
    league_only: ["Liga / grupos solamente", "League / groups only"],
  };
  const pair = labels[value] ?? [value, value];
  return tr(locale, pair[0], pair[1]);
}

function capacityEstimate(input: {
  entries: number;
  groups: number;
  rounds: number;
  qualifiers: number;
  wildcards: number;
  playoffMode: string;
  bronze: boolean;
  courts: number;
  availableMinutes: number;
  matchMinutes: number;
  isTeam: boolean;
  rubberSlots: number;
}) {
  const sizes = balancedSizes(input.entries, input.groups);
  const groupSeries = roundRobinMatches(sizes, input.rounds);
  const finals = playoffMatches(input.groups, input.qualifiers, input.wildcards, input.playoffMode, input.bronze);
  const totalSeries = Math.round(groupSeries + finals);
  const unitMultiplier = input.isTeam ? Math.max(1, input.rubberSlots) : 1;
  const courtMinutes = totalSeries * input.matchMinutes * unitMultiplier;
  const elapsed = Math.ceil(courtMinutes / Math.max(1, input.courts));
  const minimumSeries = Math.max(0, Math.min(...sizes) - 1) * Math.max(1, input.rounds);
  return {
    sizes,
    groupSeries: Math.round(groupSeries),
    finals,
    totalSeries,
    courtMinutes,
    elapsed,
    minimumSeries,
    fits: elapsed <= input.availableMinutes,
  };
}

export function EpicFormatStudio({
  locale,
  snapshot,
  mutate,
}: {
  locale: Locale;
  snapshot: TournamentDayReformSnapshot;
  mutate: EpicDayMutate;
}) {
  const categories = snapshot.workspace.core.categories as any[];
  const settings = snapshot.workspace.core.settings as any;
  const tournament = snapshot.workspace.core.tournament as any;
  const [categoryId, setCategoryId] = useState(String(categories[0]?.id ?? ""));
  const category = categories.find((row) => String(row.id) === categoryId) ?? categories[0];
  const isTeam = category?.entryType === "team";
  const entries = category ? categoryEntryCount(snapshot, category) : 0;
  const format = category ? categoryFormat(snapshot, category) : null;
  const activeGroups = category ? activeGroupCount(snapshot, String(category.id), isTeam) : 0;
  const maxGroups = Math.max(1, Math.floor(entries / 2));
  const preferred = Math.max(2, Number(settings.preferredGroup ?? 4));
  const recommended = suggestedGroups(entries, preferred, maxGroups);
  const [groups, setGroups] = useState(activeGroups || recommended);
  const storedSeeding = category ? seedingMethodFor(snapshot, category) : "snake";
  const [seeding, setSeeding] = useState<"snake" | "random">(storedSeeding === "random" ? "random" : "snake");
  const formRef = useRef<HTMLFormElement | null>(null);
  const [simulation, setSimulation] = useState<any>(null);
  const formatDrafts = useRef<Record<string, Record<string, string>>>({});
  const groupDrafts = useRef<Record<string, number>>({});
  const lastRules = useRef<{
    source: string;
    kind: "team" | "standard";
    fields: Record<string, string>;
  } | null>(null);
  const [inheritedFrom, setInheritedFrom] = useState("");

  const selectFormatCategory = (nextCategory: any) => {
    if (!category || String(category.id) === String(nextCategory.id)) return;
    const form = formRef.current;
    if (form) {
      const data = new FormData(form);
      const fields: Record<string, string> = {};
      for (const name of FORMAT_DRAFT_FIELDS) {
        if (data.has(name)) fields[name] = String(data.get(name) ?? "");
        else if (FORMAT_DRAFT_CHECKBOXES.has(name)) fields[name] = "";
      }
      formatDrafts.current[String(category.id)] = fields;
      groupDrafts.current[String(category.id)] = groups;
      lastRules.current = {
        source: String(category.name),
        kind: category.entryType === "team" ? "team" : "standard",
        fields,
      };
    }
    setCategoryId(String(nextCategory.id));
  };

  useEffect(() => {
    if (!category) return;
    const current = activeGroupCount(snapshot, String(category.id), category.entryType === "team");
    const count = categoryEntryCount(snapshot, category);
    setGroups(groupDrafts.current[String(category.id)] ?? (current || suggestedGroups(count, preferred, Math.max(1, Math.floor(count / 2)))));
    const method = seedingMethodFor(snapshot, category);
    setSeeding(method === "random" ? "random" : "snake");

    const ownDraft = formatDrafts.current[String(category.id)];
    const prior = lastRules.current;
    const canInherit = current === 0 && !categoryFormat(snapshot, category) &&
      prior?.kind === (category.entryType === "team" ? "team" : "standard");
    const draft = ownDraft ?? (canInherit ? prior?.fields ?? null : null);
    const form = formRef.current;
    if (draft && form) {
      for (const [name, value] of Object.entries(draft)) {
        const control = form.elements.namedItem(name);
        if (control instanceof HTMLInputElement) {
          if (control.type === "checkbox") control.checked = value === "on";
          else control.value = value;
        } else if (control instanceof HTMLSelectElement) {
          control.value = value;
        }
      }
      const data = new FormData(form);
      const dailyStart = String(data.get("dailyStart") ?? settings.dailyStart ?? "09:00");
      const dailyEnd = String(data.get("dailyEnd") ?? settings.dailyEnd ?? "20:00");
      setSimulation({
        rounds: Number(data.get("groupRounds")) === 2 ? 2 : 1,
        qualifiers: Math.max(1, Number(data.get("qualifiers") ?? 2)),
        wildcards: Math.max(0, Number(data.get("wildcards") ?? 0)),
        playoffMode: String(data.get("playoffMode") ?? "standard"),
        bronze: data.get("bronze") === "on",
        courts: Math.max(1, Number(data.get("courts") ?? tournament.courtCount ?? 1)),
        availableMinutes: dayMinutes(dailyStart, dailyEnd),
        matchMinutes: Math.max(5, Number(data.get("matchMinutes") ?? settings.defaultMatchMinutes ?? 30)),
        rubberSlots: category.entryType === "team"
          ? (categoryFormat(snapshot, category)?.encounter?.rubbers ?? []).length
          : 1,
      });
    } else {
      setSimulation(null);
    }
    setInheritedFrom(canInherit && !ownDraft ? prior?.source ?? "" : "");
  }, [categoryId]);

  if (!category) return <div className="empty-state">{tr(locale, "No hay categorías.", "No categories.")}</div>;

  const rounds = Number(format?.competition?.groupRounds ?? format?.groupRounds ?? 1) === 2 ? 2 : 1;
  const qualifiers = Math.max(1, Number(format?.competition?.qualifiersPerGroup ?? format?.qualifiersPerGroup ?? 2));
  const wildcards = Math.max(0, Number(format?.competition?.wildcardQualifiers ?? format?.wildcardQualifiers ?? 0));
  const playoffMode = String(format?.competition?.playoffMode ?? format?.playoffMode ?? "standard");
  const bronze = Boolean(format?.competition?.bronzeMatch ?? format?.bronzeMatch ?? true);
  const rubbers = isTeam ? (format?.encounter?.rubbers ?? []) : [];
  const matchMinutes = Math.max(5, Number(settings.defaultMatchMinutes ?? 30));
  const courts = Math.max(1, Number(tournament.courtCount ?? 1));
  const availableMinutes = dayMinutes(String(settings.dailyStart ?? "09:00"), String(settings.dailyEnd ?? "20:00"));
  const optionCounts = Array.from({ length: maxGroups }, (_, index) => index + 1).filter((count) => {
    const sizes = balancedSizes(entries, count);
    return sizes.every((size) => size >= 2);
  });
  const calculated = simulation ?? { rounds, qualifiers, wildcards, playoffMode, bronze, courts, availableMinutes, matchMinutes, rubberSlots: isTeam ? rubbers.length : 1 };
  const calculateOptions = () => {
    if (!formRef.current) return;
    const data = new FormData(formRef.current);
    const dailyStart = String(data.get("dailyStart") ?? settings.dailyStart ?? "09:00");
    const dailyEnd = String(data.get("dailyEnd") ?? settings.dailyEnd ?? "20:00");
    setSimulation({
      rounds: Number(data.get("groupRounds")) === 2 ? 2 : 1,
      qualifiers: Math.max(1, Number(data.get("qualifiers") ?? qualifiers)),
      wildcards: Math.max(0, Number(data.get("wildcards") ?? wildcards)),
      playoffMode: String(data.get("playoffMode") ?? playoffMode),
      bronze: data.get("bronze") === "on",
      courts: Math.max(1, Number(data.get("courts") ?? courts)),
      availableMinutes: dayMinutes(dailyStart, dailyEnd),
      matchMinutes: Math.max(5, Number(data.get("matchMinutes") ?? matchMinutes)),
      rubberSlots: isTeam ? rubbers.length : 1,
    });
  };

  const apply = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const nextRounds = Number(data.get("groupRounds")) === 2 ? 2 : 1;
    const nextQualifiers = Math.max(1, Number(data.get("qualifiers") ?? qualifiers));
    const nextWildcards = Math.max(0, Number(data.get("wildcards") ?? wildcards));
    const nextPlayoff = String(data.get("playoffMode") ?? playoffMode);
    const nextBronze = data.get("bronze") === "on";
    if (!isTeam) {
      const selectedOrders = STANDARD_STANDING_CRITERIA
        .map((criterion) => Number(data.get(`standardCriterionOrder:${criterion.id}`) ?? 0))
        .filter((value) => value > 0);
      if (new Set(selectedOrders).size !== selectedOrders.length) {
        showActionNotice(locale,"error",
          tr(
            locale,
            "Cada posición de desempate puede usarse una sola vez. Corregí los números repetidos.",
            "Each tiebreak position can only be used once. Fix the duplicated numbers.",
          ),
        );
        return;
      }
    }
    await mutate(
      (next) => {
        // Los inputs de tiempo/canchas de Formato sirven sólo para simular
        // capacidad. La verdad operativa vive en Cronograma → Plan Operativo.
        if (isTeam) {
          const nextCategory = (next.team.categories as any[]).find(
            (row) => String(row.id) === String(category.id),
          );
          if (!nextCategory?.format) throw new Error("TEAM_FORMAT_NOT_FOUND");
          const nextFormat = cloneDay(nextCategory.format) as TeamFormat;
          nextFormat.competition.groupRounds = nextRounds;
          nextFormat.competition.qualifiersPerGroup = nextQualifiers;
          nextFormat.competition.wildcardQualifiers = nextWildcards;
          nextFormat.competition.playoffMode = nextPlayoff as any;
          nextFormat.competition.bronzeMatch = nextBronze;
          nextFormat.roster.min = Math.max(1, Number(data.get("rosterMin") ?? nextFormat.roster.min));
          nextFormat.roster.max = Math.max(nextFormat.roster.min, Number(data.get("rosterMax") ?? nextFormat.roster.max));
          nextFormat.roster.composition = String(data.get("rosterComposition") ?? nextFormat.roster.composition) as any;
          nextFormat.roster.rules.maleMin = Math.max(0, Number(data.get("maleMin") ?? nextFormat.roster.rules.maleMin));
          nextFormat.roster.rules.femaleMin = Math.max(0, Number(data.get("femaleMin") ?? nextFormat.roster.rules.femaleMin));
          nextFormat.roster.rules.maleMax = String(data.get("maleMax") ?? "").trim() ? Math.max(0, Number(data.get("maleMax"))) : null;
          nextFormat.roster.rules.femaleMax = String(data.get("femaleMax") ?? "").trim() ? Math.max(0, Number(data.get("femaleMax"))) : null;
          nextFormat.roster.substitutesAllowed = data.get("substitutesAllowed") === "on";
          nextFormat.roster.captainRequired = data.get("captainRequired") === "on";
          nextFormat.encounter.winnerRule = String(data.get("winnerRule") ?? nextFormat.encounter.winnerRule) as any;
          nextFormat.encounter.targetWins = String(data.get("targetWins") ?? "").trim() ? Math.max(1, Number(data.get("targetWins"))) : null;
          nextFormat.encounter.playRemainingAfterClinched = data.get("playRemainingAfterClinched") === "on";
          const criteria = ["standing_points", "encounter_wins", "encounter_win_rate", "head_to_head", "rubber_diff", "point_diff", "points_for"]
            .filter((criterion) => data.get(`criterion:${criterion}`) === "on");
          nextFormat.standings.criteria = (criteria.length ? criteria : ["standing_points", "head_to_head", "rubber_diff", "point_diff"]) as any;
          nextFormat.encounter.rubbers = nextFormat.encounter.rubbers.map((rubber, index) => ({
            ...rubber,
            displayCode: String(data.get(`rubber:${rubber.key}:code`) ?? rubber.displayCode ?? rubber.key).trim() || String(rubber.key).toUpperCase(),
            label: String(data.get(`rubber:${rubber.key}:label`) ?? rubber.label).trim() || rubber.label,
            order: index + 1,
            mode: String(data.get(`rubber:${rubber.key}:mode`) ?? rubber.mode) as any,
            gender: String(data.get(`rubber:${rubber.key}:gender`) ?? rubber.gender) as any,
            play: String(data.get(`rubber:${rubber.key}:play`) ?? rubber.play) as any,
            isTiebreaker: data.get(`rubber:${rubber.key}:tiebreaker`) === "on",
            weight: Math.max(0, Number(data.get(`rubber:${rubber.key}:weight`) ?? rubber.weight)),
            bestOf: Number(data.get(`rubber:${rubber.key}:bestOf`)) === 3 ? 3 : 1,
            pointTarget: Math.max(1, Number(data.get(`rubber:${rubber.key}:target`) ?? rubber.pointTarget)),
            scoringMode: String(data.get(`rubber:${rubber.key}:scoringMode`) ?? "").trim() || null,
          }));
          setLocalTeamFormat(next, String(category.id), nextFormat);
          nextCategory.seedingMethod = seeding;

          const ordered = [...nextCategory.entries];
          if (seeding === "snake") {
            ordered.sort(
              (a: any, b: any) =>
                teamEntryRating(next, String(category.id), String(b.id)) -
                  teamEntryRating(next, String(category.id), String(a.id)) ||
                String(a.displayName).localeCompare(String(b.displayName)),
            );
          } else {
            ordered.sort(() => Math.random() - 0.5);
          }
          ordered.forEach((entry: any, index: number) => {
            entry.seedOrder = index + 1;
            entry.seedRating = teamEntryRating(next, String(category.id), String(entry.id));
          });
          generateLocalTeamStructure(next, String(category.id), groups);
        } else {
          const standingCriteria = STANDARD_STANDING_CRITERIA
            .map((criterion, fallbackIndex) => ({
              id: criterion.id,
              order: Math.max(
                0,
                Number(
                  data.get(
                    `standardCriterionOrder:${criterion.id}`,
                  ) ?? 0,
                ),
              ),
              fallbackIndex,
            }))
            .filter((criterion) => criterion.order > 0)
            .sort(
              (a, b) =>
                a.order - b.order ||
                a.fallbackIndex - b.fallbackIndex,
            )
            .map((criterion) => criterion.id);

          saveLocalStandardFormat(next, String(category.id), {
            groupScoringMode: normalizeStandardScoringMode(data.get("groupScoringMode")),
            finalScoringMode: normalizeStandardScoringMode(data.get("finalScoringMode")),
            groupRounds: nextRounds,
            qualifiersPerGroup: nextQualifiers,
            wildcardQualifiers: nextWildcards,
            playoffMode: nextPlayoff as any,
            crossGroupMethod: String(data.get("crossGroupMethod") ?? format?.crossGroupMethod ?? "normalized") as any,
            standingsCriteria: standingCriteria.length
              ? standingCriteria
              : DEFAULT_STANDARD_CRITERIA,
            consolationMode: String(data.get("consolationMode") ?? format?.consolationMode ?? "none") as any,
            avoidGroupRematches: data.get("avoidGroupRematches") === "on",
            bronzeMatch: nextBronze,
            finalDrawMethod: String(data.get("finalDrawMethod") ?? format?.finalDrawMethod ?? "performance") as any,
            medalSchedule: String(data.get("medalSchedule") ?? format?.medalSchedule ?? "simultaneous") as any,
            preferredRestSlots: Math.max(0, Number(data.get("preferredRestSlots") ?? format?.preferredRestSlots ?? 1)),
            preliminary: {
              bestOf: Number(data.get("preBestOf")) === 3 ? 3 : 1,
              pointTarget: Math.max(1, Number(data.get("preTarget") ?? format?.preliminary?.pointTarget ?? 15)),
            },
            medal: {
              bestOf: Number(data.get("medalBestOf")) === 1 ? 1 : 3,
              pointTarget: Math.max(1, Number(data.get("medalTarget") ?? format?.medal?.pointTarget ?? 11)),
            },
          });
          const coreCategory = (next.workspace.core.categories as any[]).find((row) => String(row.id) === String(category.id));
          if (coreCategory) coreCategory.daySeedingMethod = seeding;
          generateLocalStandardStructure(next, String(category.id), groups, seeding);
        }
        next.workspace.schedule.schedule = (
          next.workspace.schedule.schedule as any[]
        ).filter(
          (row) => String(row.categoryId) !== String(category.id),
        );
        markStructureDirty(next);
      },
      tr(
        locale,
        `Formato aplicado a ${category.name}: ${groups} grupo(s).`,
        `Format applied to ${category.name}: ${groups} group(s).`,
      ),
      "structure",
    );
  };

  const mutateTeamRubber = async (action: "add" | "up" | "down" | "remove", index = -1) => {
    if (!isTeam) return;
    await mutate((next) => {
      const nextCategory = (next.team.categories as any[]).find((row) => String(row.id) === String(category.id));
      if (!nextCategory?.format) throw new Error("TEAM_FORMAT_NOT_FOUND");
      const nextFormat = cloneDay(nextCategory.format) as TeamFormat;
      if (action === "add") {
        const order = nextFormat.encounter.rubbers.length + 1;
        nextFormat.encounter.rubbers.push({ key: `custom-${Date.now()}-${order}`, displayCode: `R${order}`, label: `${tr(locale,"Partido","Rubber")} ${order}`, order, mode: "doubles", gender: "open", play: "always", isTiebreaker: false, weight: 1, bestOf: 1, pointTarget: 15, scoringMode: null });
      } else if (index >= 0 && index < nextFormat.encounter.rubbers.length) {
        if (action === "remove") {
          if (nextFormat.encounter.rubbers.length <= 1) throw new Error("TEAM_RUBBER_REQUIRED");
          nextFormat.encounter.rubbers.splice(index, 1);
        } else {
          const target = action === "up" ? index - 1 : index + 1;
          if (target < 0 || target >= nextFormat.encounter.rubbers.length) return;
          [nextFormat.encounter.rubbers[index], nextFormat.encounter.rubbers[target]] = [nextFormat.encounter.rubbers[target]!, nextFormat.encounter.rubbers[index]!];
        }
      }
      nextFormat.encounter.rubbers = nextFormat.encounter.rubbers.map((rubber, rubberIndex) => ({ ...rubber, order: rubberIndex + 1 }));
      setLocalTeamFormat(next, String(category.id), nextFormat);
      markStructureDirty(next);
    }, tr(locale,"Reglas Team actualizadas. Revisá la simulación antes de generar.","Team rules updated. Review the simulation before generating."),"structure");
  };

  return (
    <section className="td-stack epic-format-studio">
      <article className="panel epic-format-hero">
        <div>
          <div className="eyebrow">{tr(locale, "DISEÑO DE COMPETENCIA", "COMPETITION DESIGN")}</div>
          <h2>{tr(locale, "Formato por categoría", "Category format")}</h2>
          <p className="muted">
            {tr(
              locale,
              "Elegí cómo querés jugar esta categoría. HUAU traduce la decisión a grupos, partidos, clasificación y tiempo estimado antes de generar nada.",
              "Choose how this category should be played. HUAU translates the decision into groups, matches, qualification and estimated time before generating anything.",
            )}
          </p>
        </div>
        <div className="epic-format-context">
          <strong>{entries}</strong>
          <span>{isTeam ? tr(locale, "equipos", "teams") : tr(locale, "participantes", "entries")}</span>
          <b>{courts} {tr(locale, "canchas", "courts")}</b>
        </div>
      </article>

      <article className="panel">
        <div className="td-category-tabs epic-category-tabs">
          {categories.map((row) => (
            <button
              type="button"
              key={row.id}
              className={String(row.id) === String(category.id) ? "light small" : "ghost small"}
              onClick={() => selectFormatCategory(row)}
            >
              {row.name}
            </button>
          ))}
        </div>
      </article>

      <form ref={formRef} className="td-stack" onSubmit={apply} key={String(category.id)}>
        <article className="panel epic-format-category">
          <div className="panel-title">
            <div>
              <span className="eyebrow">{isTeam ? "TEAM" : "STANDARD"}</span>
              <h2>{category.name}</h2>
              <p className="muted">
                {activeGroups
                  ? tr(locale, `Estructura activa: ${activeGroups} grupo(s).`, `Active structure: ${activeGroups} group(s).`)
                  : tr(locale, "Todavía no hay estructura generada.", "No structure has been generated yet.")}
              </p>
            </div>
            {isTeam && String(format?.presetId ?? "").includes("senior") ? (
              <span className="epic-badge">Senior Cup 2026</span>
            ) : null}
          </div>

          {inheritedFrom ? <p className="epic-format-inherited" role="status">
            {tr(locale, `Reglas tomadas de ${inheritedFrom} como punto de partida. Esta categoría no cambia hasta aplicar el formato.`, `Rules copied from ${inheritedFrom} as a starting point. This category will not change until you apply the format.`)}
          </p> : null}
          <div className="epic-format-controls">
            <label>
              <span>{tr(locale, "Vueltas en grupos", "Group rounds")}</span>
              <select name="groupRounds" defaultValue={String(rounds)}>
                <option value="1">1 · {tr(locale, "todos contra todos", "round robin")}</option>
                <option value="2">2 · {tr(locale, "ida y vuelta", "double round robin")}</option>
              </select>
            </label>
            <label>
              <span>{tr(locale, "Clasifican por grupo", "Qualifiers per group")}</span>
              <input name="qualifiers" type="number" min="1" defaultValue={qualifiers} />
            </label>
            <label>
              <span>{tr(locale, "Cupos extra por rendimiento", "Extra performance spots")}</span>
              <input name="wildcards" type="number" min="0" defaultValue={wildcards} />
            </label>
            <label>
              <span>{tr(locale, "Fase posterior", "Post-group phase")}</span>
              <select name="playoffMode" defaultValue={playoffMode}>
                <option value="standard">{formatModeLabel(locale, "standard")}</option>
                <option value="top2_final">{formatModeLabel(locale, "top2_final")}</option>
                <option value="top4_semis">{formatModeLabel(locale, "top4_semis")}</option>
                <option value="top3_step">{formatModeLabel(locale, "top3_step")}</option>
                <option value="league_only">{formatModeLabel(locale, "league_only")}</option>
              </select>
            </label>
            <label className="check epic-check">
              <input name="bronze" type="checkbox" defaultChecked={bronze} />
              <span>{tr(locale, "Partido por 3.º puesto", "Bronze match")}</span>
            </label>
          </div>

          {!isTeam && <div className="epic-format-controls">
            <label><span>{tr(locale,"Puntuación · fase de grupos","Scoring · group stage")}</span><select name="groupScoringMode" defaultValue={normalizeStandardScoringMode(format?.groupScoringMode) ?? ""}><option value="">{tr(locale,"Sin definir","Not set")}</option><option value="sideout">Sideout</option><option value="rally">Rally</option></select></label>
            <label><span>{tr(locale,"Puntuación · fase final","Scoring · final phase")}</span><select name="finalScoringMode" defaultValue={normalizeStandardScoringMode(format?.finalScoringMode) ?? ""}><option value="">{tr(locale,"Sin definir","Not set")}</option><option value="sideout">Sideout</option><option value="rally">Rally</option></select></label>
            <p className="muted">{tr(locale,"La fase final incluye todo el cuadro posterior a grupos. La modalidad se conserva al aplicar el formato y se utiliza en la exportación DUPR; no cambia la validación del marcador.","Final phase includes all post-group rounds. The method is saved with the format and used in DUPR export; it does not change score validation.")}</p>
          </div>}

          {!isTeam ? (
            <details className="epic-advanced">
              <summary>{tr(locale, "Reglas deportivas avanzadas", "Advanced sport rules")}</summary>
              <p className="muted">{tr(locale,"Normalizada compara porcentajes/promedios. Equiparar tamaño de grupos recorta el grupo más grande al mismo volumen competitivo para que un partido extra no distorsione el ranking. Consolación crea un cuadro secundario para quienes no clasifican.","Normalized compares percentages/averages. Equalize group sizes trims the larger group to the same competitive volume so an extra match does not distort ranking. Consolation creates a secondary bracket for non-qualifiers.")}</p>
              <div className="epic-format-controls">
                <label><span>{tr(locale,"Comparación entre grupos","Cross-group comparison")}</span><select name="crossGroupMethod" defaultValue={String(format?.crossGroupMethod ?? "normalized")}><option value="normalized">{tr(locale,"Normalizada · porcentajes/promedios","Normalized · percentages/averages")}</option><option value="equalized">{tr(locale,"Equiparar tamaño de grupos","Equalize group sizes")}</option></select></label>
                <label><span>{tr(locale,"Armado fase final","Final draw")}</span><select name="finalDrawMethod" defaultValue={String(format?.finalDrawMethod ?? "performance")}><option value="performance">{tr(locale,"Rendimiento cruzado","Cross-group performance")}</option><option value="pots">{tr(locale,"Bombos","Pots")}</option></select></label>
                <label><span>{tr(locale,"Consolación","Consolation")}</span><select name="consolationMode" defaultValue={String(format?.consolationMode ?? "none")}><option value="none">{tr(locale,"No","No")}</option><option value="knockout">{tr(locale,"Sí · cuadro para no clasificados","Yes · bracket for non-qualifiers")}</option></select></label>
                <label><span>{tr(locale,"Medallas","Medal scheduling")}</span><select name="medalSchedule" defaultValue={String(format?.medalSchedule ?? "simultaneous")}><option value="simultaneous">{tr(locale,"Final y bronce simultáneos","Final & bronze simultaneous")}</option><option value="sequential">{tr(locale,"Secuenciales","Sequential")}</option></select></label>
                <label><span>{tr(locale,"Grupos","Groups")}</span><select name="preBestOf" defaultValue={String(format?.preliminary?.bestOf ?? 1)}><option value="1">1 set</option><option value="3">Mejor de 3</option></select></label>
                <label><span>{tr(locale,"Puntos grupos","Group target")}</span><input name="preTarget" type="number" min="1" defaultValue={Number(format?.preliminary?.pointTarget ?? 15)} /></label>
                <label><span>{tr(locale,"Final / bronce","Final / bronze")}</span><select name="medalBestOf" defaultValue={String(format?.medal?.bestOf ?? 3)}><option value="1">1 set</option><option value="3">Mejor de 3</option></select></label>
                <label><span>{tr(locale,"Puntos final","Final target")}</span><input name="medalTarget" type="number" min="1" defaultValue={Number(format?.medal?.pointTarget ?? 11)} /></label>
                <label className="check epic-check"><input name="avoidGroupRematches" type="checkbox" defaultChecked={Boolean(format?.avoidGroupRematches ?? true)} /><span>{tr(locale,"Evitar revancha inmediata de grupo","Avoid immediate group rematch")}</span></label>
              </div>

              <div className="epic-team-advanced-block">
                <h4>{tr(locale,"Desempates de grupo","Group tiebreaks")}</h4>
                <p className="muted">
                  {tr(
                    locale,
                    "Victorias siempre es el primer criterio. Elegí el orden de los siguientes; 0 desactiva. No repitas números. H2H se usa para empates de 2; mini-tabla para 3 o más.",
                    "Wins are always first. Order the next criteria; 0 disables. Do not repeat numbers. H2H is for 2-way ties; mini-table for 3+.",
                  )}
                </p>
                <div className="epic-format-controls">
                  {STANDARD_STANDING_CRITERIA.map((criterion) => {
                    const currentCriteria =
                      Array.isArray(format?.standingsCriteria) &&
                      format.standingsCriteria.length
                        ? format.standingsCriteria
                        : DEFAULT_STANDARD_CRITERIA;
                    const index = currentCriteria.indexOf(criterion.id);

                    return (
                      <label key={criterion.id}>
                        <span>{standardCriterionLabel(locale, criterion.id)}</span>
                        <select
                          name={`standardCriterionOrder:${criterion.id}`}
                          defaultValue={String(index >= 0 ? index + 1 : 0)}
                        >
                          <option value="0">{tr(locale,"No usar","Off")}</option>
                          {Array.from({ length: 6 }, (_, optionIndex) => (
                            <option
                              key={optionIndex + 1}
                              value={optionIndex + 1}
                            >
                              {optionIndex + 1}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
              </div>
            </details>
          ) : (
            <>
              <div className="epic-team-format-summary">
                <div><span>{tr(locale,"Roster","Roster")}</span><strong>{format?.roster?.min ?? "—"}–{format?.roster?.max ?? "—"}</strong><small>{format?.roster?.composition ?? "—"}</small></div>
                <div><span>{tr(locale,"Serie","Encounter")}</span><strong>{rubbers.length} rubbers</strong><small>{rubbers.map((rubber: any) => rubberDisplayCode(rubber)).join(" → ")}</small></div>
                <div><span>{tr(locale,"Desempate","Tiebreak")}</span><strong>{rubbers.find((rubber: any) => rubber.play === "if_tied" || rubber.isTiebreaker)?.label ?? tr(locale,"No","No")}</strong><small>{tr(locale,"misma cancha durante la serie","same court for the full encounter")}</small></div>
              </div>
              <details className="epic-advanced">
                <summary>{tr(locale, "Reglas Team avanzadas", "Advanced Team rules")}</summary>
                <div className="epic-team-advanced-block">
                  <h4>{tr(locale,"Roster","Roster")}</h4>
                  <div className="epic-format-controls">
                    <label><span>{tr(locale,"Mínimo","Minimum")}</span><input name="rosterMin" type="number" min="1" defaultValue={Number(format?.roster?.min ?? 1)} /></label>
                    <label><span>{tr(locale,"Máximo","Maximum")}</span><input name="rosterMax" type="number" min="1" defaultValue={Number(format?.roster?.max ?? 6)} /></label>
                    <label><span>{tr(locale,"Composición","Composition")}</span><select name="rosterComposition" defaultValue={String(format?.roster?.composition ?? "open")}><option value="open">Open</option><option value="mixed">Mixed</option><option value="male">Male</option><option value="female">Female</option></select></label>
                    <label><span>{tr(locale,"Hombres mín.","Men min.")}</span><input name="maleMin" type="number" min="0" defaultValue={Number(format?.roster?.rules?.maleMin ?? 0)} /></label>
                    <label><span>{tr(locale,"Hombres máx.","Men max.")}</span><input name="maleMax" type="number" min="0" defaultValue={format?.roster?.rules?.maleMax ?? ""} /></label>
                    <label><span>{tr(locale,"Mujeres mín.","Women min.")}</span><input name="femaleMin" type="number" min="0" defaultValue={Number(format?.roster?.rules?.femaleMin ?? 0)} /></label>
                    <label><span>{tr(locale,"Mujeres máx.","Women max.")}</span><input name="femaleMax" type="number" min="0" defaultValue={format?.roster?.rules?.femaleMax ?? ""} /></label>
                    <label className="check epic-check"><input name="captainRequired" type="checkbox" defaultChecked={Boolean(format?.roster?.captainRequired)} /><span>{tr(locale,"Capitán obligatorio","Captain required")}</span></label>
                    <label className="check epic-check"><input name="substitutesAllowed" type="checkbox" defaultChecked={Boolean(format?.roster?.substitutesAllowed)} /><span>{tr(locale,"Permitir suplentes y cambios futuros","Allow substitutes and future roster changes")}</span></label>
                  </div>
                </div>
                <div className="epic-team-advanced-block">
                  <h4>{tr(locale,"Serie","Encounter")}</h4>
                  <div className="epic-format-controls">
                    <label><span>{tr(locale,"Regla ganador","Winner rule")}</span><select name="winnerRule" defaultValue={String(format?.encounter?.winnerRule ?? "majority")}><option value="majority">Majority</option><option value="first_to">First to</option></select></label>
                    <label><span>{tr(locale,"Objetivo victorias","Target wins")}</span><input name="targetWins" type="number" min="1" defaultValue={format?.encounter?.targetWins ?? ""} /></label>
                    <label className="check epic-check"><input name="playRemainingAfterClinched" type="checkbox" defaultChecked={Boolean(format?.encounter?.playRemainingAfterClinched)} /><span>{tr(locale,"Jugar restantes tras definir","Play remaining after clinched")}</span></label>
                  </div>
                </div>
                <div className="epic-team-advanced-block">
                  <div className="panel-title"><h4>Rubbers</h4><button type="button" className="ghost small" onClick={()=>void mutateTeamRubber("add")}>{tr(locale,"Agregar rubber","Add rubber")}</button></div>
                  <div className="epic-team-rubber-editor">
                    {rubbers.map((rubber: any, index: number) => <div key={rubber.key} className="epic-team-rubber-edit"><header><b>{index+1}</b><div><strong>{rubberDisplayCode(rubber)}</strong><small>{rubber.label}</small></div><div><button type="button" className="ghost small" disabled={index===0} onClick={()=>void mutateTeamRubber("up",index)}>↑</button><button type="button" className="ghost small" disabled={index===rubbers.length-1} onClick={()=>void mutateTeamRubber("down",index)}>↓</button><button type="button" className="danger small" disabled={rubbers.length<=1} onClick={()=>void mutateTeamRubber("remove",index)}>×</button></div></header><label><span>{tr(locale,"Código visible","Display code")}</span><input name={`rubber:${rubber.key}:code`} maxLength={12} defaultValue={rubberDisplayCode(rubber)} /></label><label><span>{tr(locale,"Nombre","Label")}</span><input name={`rubber:${rubber.key}:label`} defaultValue={rubber.label} /></label><label><span>{tr(locale,"Modo","Mode")}</span><select name={`rubber:${rubber.key}:mode`} defaultValue={rubber.mode}><option value="singles">Singles</option><option value="doubles">Doubles</option></select></label><label><span>{tr(locale,"Género","Gender")}</span><select name={`rubber:${rubber.key}:gender`} defaultValue={rubber.gender}><option value="male">Male</option><option value="female">Female</option><option value="mixed">Mixed</option><option value="open">Open</option></select></label><label><span>{tr(locale,"Cuándo juega","Play condition")}</span><select name={`rubber:${rubber.key}:play`} defaultValue={rubber.play}><option value="always">Always</option><option value="if_tied">If tied</option></select></label><label><span>{tr(locale,"Peso","Weight")}</span><input name={`rubber:${rubber.key}:weight`} type="number" min="0" step="1" defaultValue={rubber.weight} /></label><label><span>Best of</span><select name={`rubber:${rubber.key}:bestOf`} defaultValue={String(rubber.bestOf)}><option value="1">1</option><option value="3">3</option></select></label><label><span>{tr(locale,"Puntos","Target")}</span><input name={`rubber:${rubber.key}:target`} type="number" min="1" defaultValue={rubber.pointTarget} /></label><label><span>{tr(locale,"Scoring","Scoring")}</span><input name={`rubber:${rubber.key}:scoringMode`} defaultValue={rubber.scoringMode ?? ""} /></label><label className="check epic-check"><input name={`rubber:${rubber.key}:tiebreaker`} type="checkbox" defaultChecked={Boolean(rubber.isTiebreaker)} /><span>{tr(locale,"Desempate","Tiebreaker")}</span></label></div>)}
                  </div>
                </div>
                <div className="epic-team-advanced-block"><h4>{tr(locale,"Desempates de tabla","Standings tie-breaks")}</h4><div className="epic-criteria-grid">{["standing_points","encounter_wins","encounter_win_rate","head_to_head","rubber_diff","point_diff","points_for"].map((criterion)=><label className="check epic-check" key={criterion}><input name={`criterion:${criterion}`} type="checkbox" defaultChecked={(format?.standings?.criteria??[]).includes(criterion)} /><span>{criterion.replaceAll("_"," ")}</span></label>)}</div></div>
              </details>
            </>
          )}
        </article>

        <article className="panel epic-options-panel">
          <div className="panel-title">
            <div>
              <div className="eyebrow">{tr(locale,"SIMULACIÓN","SIMULATION")}</div>
              <h2>{tr(locale,"Elegí la estructura", "Choose the structure")}</h2>
              <small className="muted">{simulation ? tr(locale,"Cálculo actualizado con los valores del formulario.","Calculation updated with current form values.") : tr(locale,"Mostrando la última configuración guardada. Tocá Calcular opciones después de cambiar reglas.","Showing the last saved configuration. Use Calculate options after changing rules.")}</small>
            </div>
            <div className="epic-simulation-actions"><span>{entries} · {calculated.courts} {tr(locale,"canchas","courts")} · {calculated.matchMinutes} min</span><button type="button" className="ghost small" onClick={calculateOptions}>{tr(locale,"Calcular opciones","Calculate options")}</button></div>
          </div>
          <div className="epic-option-grid">
            {optionCounts.map((count) => {
              const estimate = capacityEstimate({ entries, groups: count, rounds: calculated.rounds, qualifiers: calculated.qualifiers, wildcards: calculated.wildcards, playoffMode: calculated.playoffMode, bronze: calculated.bronze, courts: calculated.courts, availableMinutes: calculated.availableMinutes, matchMinutes: calculated.matchMinutes, isTeam, rubberSlots: calculated.rubberSlots });
              const recommendedOption = count === recommended;
              const selected = count === groups;
              return (
                <button type="button" key={count} aria-pressed={selected} className={`epic-option-card ${selected ? "selected" : ""}`} onClick={() => setGroups(count)}>
                  <header><span>{recommendedOption ? tr(locale,"RECOMENDADA","RECOMMENDED") : tr(locale,"OPCIÓN","OPTION")}</span><b className={estimate.fits ? "fits" : "over"}>{estimate.fits ? tr(locale,"Entra en horario","Fits") : tr(locale,"Excede estimación","Over estimate")}</b></header>
                  {selected ? <span className="epic-option-selection" aria-live="polite">
                    {activeGroups === count
                      ? tr(locale, "✓ ESTRUCTURA ACTUAL", "✓ CURRENT STRUCTURE")
                      : tr(locale, "✓ ELEGIDA · PENDIENTE DE APLICAR", "✓ SELECTED · NOT APPLIED")}
                  </span> : null}
                  <h3>{count} {count === 1 ? tr(locale,"grupo","group") : tr(locale,"grupos","groups")}</h3>
                  <p>{estimate.sizes.map((size, index) => `${String.fromCharCode(65 + index)}: ${size}`).join(" · ")}</p>
                  <div className="epic-option-kpis">
                    <span><strong>{estimate.minimumSeries}</strong>{tr(locale,isTeam?"series mín./equipo":"partidos mínimos","min. encounters/matches")}</span>
                    <span><strong>{estimate.totalSeries}</strong>{tr(locale,isTeam?"series totales":"partidos totales","total encounters/matches")}</span>
                    <span><strong>{Math.floor(estimate.elapsed / 60)}h {estimate.elapsed % 60}m</strong>{tr(locale,"duración estimada","estimated duration")}</span>
                    <span><strong>{Math.min(entries, count * qualifiers + wildcards)}</strong>{tr(locale,"clasificación","qualifying")}</span>
                  </div>
                  <small>{calculated.rounds} {tr(locale,"vuelta(s) · fase de grupos","round(s) · group phase")} {estimate.groupSeries} · {tr(locale,"fase posterior","post-group")} {estimate.finals}</small>
                </button>
              );
            })}
          </div>
        </article>

        <article className="panel epic-format-apply">
          <div className="epic-operational-strip">
            <span className="muted">
              {tr(
                locale,
                "SIMULACIÓN · estos valores sólo estiman capacidad; no cambian el cronograma real.",
                "SIMULATION · these values only estimate capacity; they do not change the real schedule.",
              )}
            </span>
            <label><span>{tr(locale,"Inicio simulado","Simulated start")}</span><input name="dailyStart" type="time" defaultValue={String(settings.dailyStart ?? "09:00")} /></label>
            <label><span>{tr(locale,"Fin simulado","Simulated end")}</span><input name="dailyEnd" type="time" defaultValue={String(settings.dailyEnd ?? "20:00")} /></label>
            <label><span>{tr(locale,"Canchas simuladas","Simulated courts")}</span><input name="courts" type="number" min="1" defaultValue={courts} /></label>
            <label><span>{tr(locale,"Min/partido simulados","Simulated min/match")}</span><input name="matchMinutes" type="number" min="5" defaultValue={matchMinutes} /></label>
          </div>
          <div className="panel-title">
            <p className="muted">{tr(locale,"Aplicar reconstruye solamente esta categoría y limpia su cronograma local para regenerarlo después.","Apply rebuilds only this category and clears its local schedule so it can be regenerated afterwards.")}</p>
            <button className="light epic-primary" disabled={entries < 2}>{tr(locale,"Usar este formato y generar","Use this format & generate")}</button>
          </div>
        </article>
      </form>

      {format ? (() => { const explanation = explanationForPersistedFormat(isTeam ? "team" : "standard", format, locale); return explanation ? <FormatExplanationPanel explanation={explanation} locale={locale} compact title={tr(locale,"Explicación del formato activo","Active format explanation")} /> : null; })() : null}

      {isTeam ? (
        <article className="panel epic-preset-strip">
          <div><strong>{tr(locale,"Preset rápido","Quick preset")}</strong><span>{tr(locale,"Senior Cup 2026 restaura roster, rubbers, pesos y XD condicional.","Senior Cup 2026 restores roster, rubbers, weights and conditional XD.")}</span></div>
          <button type="button" className="ghost" onClick={() => void mutate((next) => applyLocalTeamPreset(next, String(category.id), "senior_cup_2026"), tr(locale,"Senior Cup 2026 aplicado.","Senior Cup 2026 applied."), "structure")}>Senior Cup 2026</button>
        </article>
      ) : null}
    </section>
  );
}

function stageDescription(locale: Locale, format: any) {
  const q = Math.max(1, Number(format?.competition?.qualifiersPerGroup ?? format?.qualifiersPerGroup ?? 2));
  const wild = Math.max(0, Number(format?.competition?.wildcardQualifiers ?? format?.wildcardQualifiers ?? 0));
  const mode = String(format?.competition?.playoffMode ?? format?.playoffMode ?? "standard");
  if (mode === "league_only") return tr(locale, "La clasificación se define en la liga/grupos; no hay cuadro posterior.", "Standings are decided in league/groups; there is no post-group bracket.");
  return tr(
    locale,
    `Clasifican ${q} por grupo${wild ? ` + ${wild} cupo(s) por rendimiento` : ""}. ${formatModeLabel(locale, mode)}.`,
    `${q} qualify per group${wild ? ` + ${wild} performance spot(s)` : ""}. ${formatModeLabel(locale, mode)}.`,
  );
}

function teamEncounterScore(category: any, encounter: any) {
  let a = 0;
  let b = 0;
  for (const match of encounter.matches ?? []) {
    if (!match.resultStatus) continue;
    const definition = (category.format?.encounter?.rubbers ?? []).find(
      (rubber: any) => String(rubber.key) === String(match.rubberKey),
    );
    const weight = Number(definition?.weight ?? 1);
    if (match.winnerSide === "A") a += weight;
    if (match.winnerSide === "B") b += weight;
  }
  return { a, b };
}

function TeamRoundView({ locale, category, groupId, mutate }: { locale: Locale; category: any; groupId: string; mutate: EpicDayMutate }) {
  const groupRows = (category.groups ?? []).filter((row: any) => String(row.id) === groupId);
  const encounters = (category.encounters ?? []).filter((row: any) => String(row.groupId) === groupId && row.stage === "group");
  const rounds = new Map<number, any[]>();
  for (const encounter of encounters) {
    const round = Math.max(1, Number(encounter.roundNumber ?? 1));
    const list = rounds.get(round) ?? [];
    list.push(encounter);
    rounds.set(round, list);
  }
  return (
    <div className="epic-group-competition">
      <header><div><span className="eyebrow">{tr(locale,"GRUPO","GROUP")} {groupRows[0]?.name}</span><h3>{groupRows.length} {tr(locale,"equipos","teams")}</h3></div></header>
      <div className="epic-group-members">
        {groupRows.map((row: any, index: number) => (
          <span key={row.entryId}><b>{index + 1}</b><strong>{row.entryName}</strong>{String(category.seedingMethod??"snake")==="manual" ? <select value={groupId} aria-label={tr(locale,"Mover equipo de grupo","Move team between groups")} onChange={(event)=>void mutate(next=>moveLocalTeamEntryToGroup(next,String(category.id),String(row.entryId),event.target.value),tr(locale,"Equipo movido y cruces Team recalculados.","Team moved and Team encounters rebuilt."),"structure")}>{[...new Map<string,string>((category.groups??[]).map((groupRow:any)=>[String(groupRow.id),String(groupRow.name)] as [string,string])).entries()].map(([id,name])=><option key={id} value={id}>{tr(locale,"Grupo","Group")} {name}</option>)}</select> : null}</span>
        ))}
      </div>
      <div className="epic-rounds">
        {[...rounds.entries()].sort(([a], [b]) => a - b).map(([round, rows]) => {
          const used = new Set(rows.flatMap((encounter: any) => [String(encounter.entryAId), String(encounter.entryBId)]));
          const bye = groupRows.filter((row: any) => !used.has(String(row.entryId)));
          return (
            <section key={round}>
              <div className="epic-round-heading"><strong>{tr(locale,"Ronda","Round")} {round}</strong>{bye.length ? <span>{tr(locale,"Libre","Bye")}: {bye.map((row: any) => row.entryName).join(", ")}</span> : null}</div>
              {rows.map((encounter: any) => {
                const score = teamEncounterScore(category, encounter);
                return (
                  <details className="epic-encounter" key={encounter.id} open={encounter.status === "in_progress"}>
                    <summary>
                      <div><strong>{encounter.sideA}</strong><span>vs</span><strong>{encounter.sideB}</strong></div>
                      <div className="epic-encounter-score"><b>{score.a} — {score.b}</b><span>{encounter.status}</span></div>
                    </summary>
                    <p className="muted">{tr(locale,"Los jugadores se registran al cargar cada resultado.","Players are recorded when each result is entered.")}</p>
                  </details>
                );
              })}
            </section>
          );
        })}
      </div>
    </div>
  );
}


function EpicStandardDrawControls({ locale, snapshot, category, competition, mutate }: { locale: Locale; snapshot: TournamentDayReformSnapshot; category: any; competition: any; mutate: EpicDayMutate }) {
  const entries = (snapshot.workspace.standard.entries as any[]).filter(
    (row) => String(row.categoryId) === String(category.id),
  );
  const groups = Math.max(1, competition?.groups?.length ?? 1);
  const [heads, setHeads] = useState(Boolean(category?.daySeedHeads));
  useEffect(() => {
    setHeads(Boolean(category?.daySeedHeads));
  }, [category?.id, category?.daySeedHeads]);
  const session = (snapshot.workspace.standard.drawSessions as any[]).find(
    (row) => String(row.categoryId) === String(category.id),
  );
  let drawState: any = null;
  try { drawState = session?.stateJson ? JSON.parse(String(session.stateJson)) : null; } catch { drawState = null; }
  const entryName = (id: string) => entries.find((entry) => String(entry.id) === String(id))?.displayName ?? id;

  const generate = async (method: "snake" | "random" | "manual") => {
    if (method === "manual") setHeads(false);
    await mutate((next) => {
      const core = (next.workspace.core.categories as any[]).find(
        (row) => String(row.id) === String(category.id),
      );
      if (core) {
        core.daySeedingMethod = method;
        core.daySeedHeads = method === "manual" ? false : heads;
      }
      generateLocalStandardStructure(
        next,
        String(category.id),
        groups,
        method === "random" ? "random" : "snake",
      );
    }, method === "manual"
      ? tr(locale,"Modo manual activo. Mové participantes entre grupos debajo.","Manual mode enabled. Move entries between groups below.")
      : tr(locale,"Grupos regenerados localmente.","Groups regenerated locally."), "structure");
  };

  const prepareLive = async () => mutate((next) => {
    const core = (next.workspace.core.categories as any[]).find(
      (row) => String(row.id) === String(category.id),
    );
    if (core) {
      core.daySeedingMethod = "live";
      core.daySeedHeads = heads;
    }
    startLocalLiveDraw(next, String(category.id), groups);
  }, tr(locale,"Sorteo en vivo preparado localmente.","Live draw prepared locally."), "structure");

  const reveal = async () => mutate(
    (next) => advanceLocalLiveDraw(next, String(category.id)),
    tr(locale,"Siguiente entrada sorteada.","Next entry drawn."),
    "structure",
  );
  const activeMethod = seedingMethodFor(snapshot, category);

  return <article className="panel epic-draw-panel">
    <div className="panel-title">
      <div>
        <div className="eyebrow">{tr(locale,"SIEMBRA Y SORTEO","SEEDING & DRAW")}</div>
        <h3>{seedingMethodLabel(locale,activeMethod)}</h3>
        <p className="muted">
          {tr(
            locale,
            `Formato fijó ${groups} grupo(s). Acá sólo decidís cómo repartir los participantes.`,
            `Format fixed ${groups} group(s). Here you only decide how entries are distributed.`,
          )}
        </p>
      </div>
      <span className="epic-draw-groups"><b>{groups}</b> {tr(locale,"grupo(s)","group(s)")}</span>
    </div>
    {category.entryType==="pair"?<p className="muted">{tr(locale,"DUPR pareja = suma de DUPR Doubles de ambos integrantes. La suma conserva el mismo orden que el promedio, pero muestra la fuerza total de la pareja.","Pair DUPR = the sum of both players' Doubles DUPR. The sum preserves the same ranking as the average while showing total pair strength.")}</p>:null}
    <div className="epic-draw-methods">
      <button type="button" className={activeMethod==="snake"?"light":"ghost"} onClick={()=>void generate("snake")}>DUPR</button>
      <button type="button" className={activeMethod==="random"?"light":"ghost"} onClick={()=>void generate("random")}>{tr(locale,"Aleatorio","Random")}</button>
      <button type="button" className={activeMethod==="manual"?"light":"ghost"} onClick={()=>void generate("manual")}>{tr(locale,"Editar distribución","Edit distribution")}</button>
      <button type="button" className={activeMethod==="live"?"light":"ghost"} onClick={()=>void prepareLive()}>{tr(locale,drawState&&drawState.status!=="complete"?"Reiniciar sorteo en vivo":"Sorteo en vivo",drawState&&drawState.status!=="complete"?"Restart live draw":"Live draw")}</button>
      {activeMethod!=="manual" ? <label className="check epic-check">
        <input type="checkbox" checked={heads} onChange={(event)=>setHeads(event.target.checked)} />
        <span>{tr(locale,"Fijar 1 cabeza DUPR por grupo","Pin 1 DUPR head per group")}</span>
      </label> : null}
    </div>
    {drawState ? <div className="epic-live-draw-panel">
      <div className="epic-live-draw-reveal">
        <small>{drawState.status==="complete"?tr(locale,"SORTEO COMPLETO","DRAW COMPLETE"):tr(locale,"ÚLTIMO SORTEO","LAST DRAW")}</small>
        <strong>{drawState.lastEntryId?entryName(String(drawState.lastEntryId)):"HUAU"}</strong>
        <span>{drawState.lastGroup?`${tr(locale,"Grupo","Group")} ${drawState.lastGroup}`:"—"}</span>
        <em>{Number(drawState.revealIndex??0)+Number(drawState.seededHeadIds?.length??0)}/{entries.length}</em>
      </div>
      {Array.isArray(drawState.seededHeadIds)&&drawState.seededHeadIds.length ? <p className="muted">{tr(locale,"Cabezas DUPR ya fijadas; el sorteo completa los lugares restantes.","DUPR heads are already pinned; the draw fills the remaining slots.")}</p> : null}
      <div className="epic-live-draw-groups">
        {(Object.entries(drawState.assignments??{}) as Array<[string,string[]]>).map(([label,ids])=><section key={label}><b>{tr(locale,"Grupo","Group")} {label}</b>{(ids as string[]).map((id)=><span key={id}>{entryName(id)}</span>)}</section>)}
      </div>
      {drawState.status!=="complete"?<button type="button" className="light" onClick={()=>void reveal()}>{tr(locale,"Sacar siguiente","Draw next")}</button>:null}
    </div> : null}
  </article>;
}

function EpicTeamDrawControls({ locale, category, mutate }: { locale: Locale; category: any; mutate: EpicDayMutate }) {
  const groupCount = Math.max(1, new Set((category.groups??[]).map((row:any)=>String(row.id))).size || 1);
  const activeMethod = String(category.seedingMethod ?? "snake");
  const generate = async (method: "snake" | "random" | "manual") => mutate((next) => {
    const nextCategory = (next.team.categories as any[]).find((row)=>String(row.id)===String(category.id));
    if (!nextCategory) throw new Error("TEAM_CATEGORY_NOT_FOUND");
    nextCategory.seedingMethod = method;
    if (method !== "manual") {
      const ordered = [...nextCategory.entries];
      if (method === "snake") ordered.sort((a:any,b:any)=>teamEntryRating(next,String(category.id),String(b.id))-teamEntryRating(next,String(category.id),String(a.id))||String(a.displayName).localeCompare(String(b.displayName)));
      else ordered.sort(()=>Math.random()-0.5);
      ordered.forEach((entry:any,index:number)=>{ entry.seedOrder=index+1; entry.seedRating=teamEntryRating(next,String(category.id),String(entry.id)); });
      generateLocalTeamStructure(next,String(category.id),groupCount);
    }
    markStructureDirty(next);
  }, method==="manual"?tr(locale,"Modo manual activo. Mové equipos entre grupos debajo.","Manual mode enabled. Move teams between groups below."):tr(locale,"Siembra Team regenerada.","Team seeding regenerated."), "structure");
  return <article className="panel epic-draw-panel"><div className="panel-title"><div><div className="eyebrow">{tr(locale,"SIEMBRA TEAM","TEAM SEEDING")}</div><h3>{seedingMethodLabel(locale,activeMethod)}</h3><p className="muted">{tr(locale,"DUPR y Aleatorio regeneran la distribución. Manual conserva la estructura y habilita mover equipos desde cada grupo.","DUPR and Random regenerate distribution. Manual keeps the structure and lets you move teams from each group.")}</p></div></div><div className="epic-draw-methods"><button type="button" className={activeMethod==="snake"?"light":"ghost"} onClick={()=>void generate("snake")}>DUPR</button><button type="button" className={activeMethod==="random"?"light":"ghost"} onClick={()=>void generate("random")}>{tr(locale,"Aleatorio","Random")}</button><button type="button" className={activeMethod==="manual"?"light":"ghost"} onClick={()=>void generate("manual")}>{tr(locale,"Manual","Manual")}</button></div></article>;
}

export function EpicCompetitionStudio({
  locale,
  snapshot,
  mutate,
}: {
  locale: Locale;
  snapshot: TournamentDayReformSnapshot;
  mutate: EpicDayMutate;
}) {
  const coreCategories = snapshot.workspace.core.categories as any[];
  const available = coreCategories.filter((category) => {
    if (category.entryType === "team") {
      const team = (snapshot.team.categories as any[]).find((row) => String(row.id) === String(category.id));
      return Boolean(team?.groups?.length || team?.encounters?.length);
    }
    const competition = (snapshot.workspace.standard.competitions as any[]).find((row) => String(row.categoryId) === String(category.id));
    return Boolean(competition?.groups?.length || competition?.encounters?.length);
  });
  const [categoryId, setCategoryId] = useState(String(available[0]?.id ?? ""));
  useEffect(() => {
    if (available.length && !available.some((row) => String(row.id) === categoryId)) setCategoryId(String(available[0].id));
  }, [available.length, categoryId]);
  const core = available.find((row) => String(row.id) === categoryId) ?? available[0];

  if (!core) {
    return <section className="td-stack"><article className="panel"><h2>{tr(locale,"Todavía no hay competencia generada.","No competition generated yet.")}</h2><p className="muted">{tr(locale,"Definí el formato de una categoría y generala desde Formato.","Define a category format and generate it from Format.")}</p></article></section>;
  }

  const isTeam = core.entryType === "team";
  const teamCategory = isTeam ? (snapshot.team.categories as any[]).find((row) => String(row.id) === String(core.id)) : null;
  const competition = !isTeam ? (snapshot.workspace.standard.competitions as any[]).find((row) => String(row.categoryId) === String(core.id)) : null;
  const format = isTeam ? teamCategory?.format : competition?.format;
  const groupCount = isTeam ? new Set((teamCategory?.groups ?? []).map((row: any) => String(row.id))).size : competition?.groups?.length ?? 0;
  const entries = isTeam ? teamCategory?.entries?.length ?? 0 : competition?.groups?.reduce((sum: number, group: any) => sum + (group.entries?.length ?? 0), 0) ?? 0;
  const standardStandings = !isTeam && competition
    ? (snapshot.workspace.standard.standings as any[]).filter(
        (standing) => String(standing.categoryId) === String(core.id),
      )
    : [];

  const standardFirstRound = !isTeam && competition
    ? (competition.encounters ?? []).filter(
        (encounter: any) =>
          encounter.stage !== "group" &&
          encounter.stage !== "consolation" &&
          Number(encounter.roundNumber) === 1,
      )
    : [];

  const standardPostGroupStarted = !isTeam && competition
    ? (competition.encounters ?? []).some(
        (encounter: any) =>
          encounter.stage !== "group" &&
          ["finished", "in_progress"].includes(
            String(encounter.status),
          ),
      )
    : false;

  const standardFirstRoundEntryMap = new Map<string, any>();
  for (const encounter of standardFirstRound) {
    if (encounter.entryA) {
      standardFirstRoundEntryMap.set(
        String(encounter.entryA.id),
        encounter.entryA,
      );
    }
    if (encounter.entryB) {
      standardFirstRoundEntryMap.set(
        String(encounter.entryB.id),
        encounter.entryB,
      );
    }
  }
  const standardFirstRoundEntries = [
    ...standardFirstRoundEntryMap.values(),
  ];

  const canEditStandardFirstRound = Boolean(
    !isTeam &&
    competition?.format?.playoffMode === "standard" &&
    competition?.finalGenerated &&
    !standardPostGroupStarted &&
    standardFirstRoundEntries.length >= 2,
  );

  const groupByStandardEntry = new Map<string, string>();
  if (competition) {
    for (const group of competition.groups ?? []) {
      for (const entry of group.entries ?? []) {
        groupByStandardEntry.set(
          String(entry.id),
          String(group.id),
        );
      }
    }
  }

  const immediateRematches = standardFirstRound.filter(
    (encounter: any) =>
      encounter.entryA &&
      encounter.entryB &&
      groupByStandardEntry.get(String(encounter.entryA.id)) ===
        groupByStandardEntry.get(String(encounter.entryB.id)),
  );

  return (
    <section className="td-stack epic-competition-studio">
      <article className="panel epic-competition-hero">
        <div><div className="eyebrow">{tr(locale,"COMPETENCIA MATERIALIZADA","LIVE COMPETITION")}</div><h2>{tr(locale,"Grupos, rondas y fase final", "Groups, rounds & finals")}</h2><p className="muted">{tr(locale,"Acá ves exactamente lo que se va a jugar. La siembra define quién cae en cada grupo; esta pantalla muestra el resultado deportivo real.","This is exactly what will be played. Seeding decides group placement; this screen shows the actual sporting structure.")}</p></div>
        <div className="epic-format-context"><strong>{entries}</strong><span>{isTeam?tr(locale,"equipos","teams"):tr(locale,"participantes","entries")}</span><b>{groupCount} {tr(locale,"grupos","groups")}</b></div>
      </article>
      <article className="panel"><div className="td-category-tabs epic-category-tabs">{available.map((row) => <button key={row.id} className={String(row.id)===String(core.id)?"light small":"ghost small"} onClick={() => setCategoryId(String(row.id))}>{row.name}</button>)}</div></article>

      <article className="panel epic-sport-criteria">
        <div>
          <strong>{tr(locale,"Criterio deportivo","Sport logic")}</strong>
          <p>{stageDescription(locale, format)}</p>
          {!isTeam ? (
            <small>
              {tr(locale,"Desempate","Tiebreak")}:{" "}
              {standardCriteriaSummary(locale, format)}
            </small>
          ) : null}
        </div>
        <span>{seedingMethodLabel(locale,seedingMethodFor(snapshot,core))} · {formatModeLabel(locale, String(format?.competition?.playoffMode ?? format?.playoffMode ?? "standard"))}</span>
      </article>

      {!isTeam && competition ? <EpicStandardDrawControls locale={locale} snapshot={snapshot} category={core} competition={competition} mutate={mutate} /> : null}
      {isTeam && teamCategory ? <EpicTeamDrawControls locale={locale} category={teamCategory} mutate={mutate} /> : null}

      {!isTeam && competition ? (
        <>
          <div className="epic-standard-groups">
            {competition.groups.map((group: any) => (
              <article className="panel epic-standard-group" key={group.id}>
                <div className="panel-title"><div><span className="eyebrow">{tr(locale,"GRUPO","GROUP")} {group.name}</span><h3>{group.entries.length} {tr(locale,"participantes","entries")}</h3></div></div>
                {group.entries.map((entry: any, index: number) => (
                  <div className="epic-group-entry" key={entry.id}>
                    <b>{index+1}</b>
                    <strong>{entry.name}</strong>
                    <em>{core.entryType==="pair"?tr(locale,"DUPR pareja","Pair DUPR"):"DUPR"} {round2(Number(entry.rating ?? 0)).toFixed(3)}</em>
                    {seedingMethodFor(snapshot,core)==="manual" ? (
                      <select value={group.id} onChange={(event)=>void mutate(next=>moveLocalStandardEntryToGroup(next,String(competition.categoryId),String(entry.id),event.target.value),tr(locale,"Participante movido y grupos recalculados.","Entry moved and groups rebuilt."),"structure")}>
                        {competition.groups.map((target:any)=><option key={target.id} value={target.id}>{tr(locale,"Grupo","Group")} {target.name}</option>)}
                      </select>
                    ) : null}
                  </div>
                ))}
              </article>
            ))}
          </div>
          {(competition.encounters ?? []).some((row: any) => row.stage !== "group") ? (
            <article className="panel">
              <div className="panel-title">
                <div>
                  <div className="eyebrow">{tr(locale,"FASE POSTERIOR","POST-GROUP PHASE")}</div>
                  <h3>{tr(locale,"Cuadro eliminatorio","Knockout bracket")}</h3>
                </div>
              </div>

              {canEditStandardFirstRound ? (
                <p className="muted">
                  {tr(
                    locale,
                    "Antes de cargar resultados podés corregir manualmente cualquier participante de la primera ronda. HUAU intercambia posiciones: nadie se duplica ni desaparece del cuadro.",
                    "Before entering results you may manually correct any first-round participant. HUAU swaps positions so nobody is duplicated or removed from the bracket.",
                  )}
                </p>
              ) : null}

              {immediateRematches.length > 0 &&
              Boolean(competition.format?.avoidGroupRematches) ? (
                <p className="warning-line">
                  ⚠{" "}
                  {tr(
                    locale,
                    `${immediateRematches.length} cruce(s) de la primera ronda repiten grupo. La asignación automática no pudo evitarlos o el cuadro fue editado manualmente.`,
                    `${immediateRematches.length} first-round matchup(s) repeat a group. Automatic allocation could not avoid them or the bracket was edited manually.`,
                  )}
                </p>
              ) : null}

              <div className="epic-bracket-grid">
                {(competition.encounters ?? [])
                  .filter((row:any)=>row.stage!=="group")
                  .map((row:any)=>{
                    const editable =
                      canEditStandardFirstRound &&
                      row.stage !== "consolation" &&
                      Number(row.roundNumber) === 1;

                    return (
                      <div key={row.id}>
                        <span>{row.roundLabel ?? row.stage}</span>

                        {editable && row.entryA ? (
                          <select
                            value={String(row.entryA.id)}
                            onChange={(event) =>
                              void mutate(
                                (next) => {
                                  swapDayStandardFirstRoundEntry(
                                    next,
                                    String(competition.categoryId),
                                    String(row.id),
                                    "A",
                                    event.target.value,
                                  );
                                },
                                tr(
                                  locale,
                                  "Cuadro Standard corregido manualmente.",
                                  "Standard bracket corrected manually.",
                                ),
                                "structure",
                              )
                            }
                          >
                            {standardFirstRoundEntries.map((entry:any) => (
                              <option key={entry.id} value={entry.id}>
                                {entry.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <strong>{row.entryA?.name ?? (row.status==="bye" ? "BYE" : "TBD")}</strong>
                        )}

                        <em>vs</em>

                        {editable && row.entryB ? (
                          <select
                            value={String(row.entryB.id)}
                            onChange={(event) =>
                              void mutate(
                                (next) => {
                                  swapDayStandardFirstRoundEntry(
                                    next,
                                    String(competition.categoryId),
                                    String(row.id),
                                    "B",
                                    event.target.value,
                                  );
                                },
                                tr(
                                  locale,
                                  "Cuadro Standard corregido manualmente.",
                                  "Standard bracket corrected manually.",
                                ),
                                "structure",
                              )
                            }
                          >
                            {standardFirstRoundEntries.map((entry:any) => (
                              <option key={entry.id} value={entry.id}>
                                {entry.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <strong>{row.entryB?.name ?? (row.status==="bye" ? "BYE" : "TBD")}</strong>
                        )}

                        <small>{row.status}</small>
                      </div>
                    );
                  })}
              </div>
            </article>
          ) : null}

          {standardStandings.length ? (
            <article className="panel">
              <div className="eyebrow">STANDINGS</div>
              <div className="td-standing-grid">
                {standardStandings.map((standing:any)=>
                  <div className="td-standing-card" key={standing.groupId}>
                    <strong>{tr(locale,"Grupo","Group")} {standing.groupName}</strong>
                    {(standing.rows??[]).map((row:any,index:number)=>
                      <span key={row.entryId}>
                        {row.position ?? index+1}. {row.name} · <b>{row.wins}-{row.losses}</b> · {row.played} PJ · {Number(row.diff??0)>=0?"+":""}{row.diff??0}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </article>
          ) : null}
        </>
      ) : null}

      {isTeam && teamCategory ? (
        <>
          <article className="panel epic-seed-overview"><div className="panel-title"><div><div className="eyebrow">{tr(locale,"SIEMBRA ACTUAL","CURRENT SEEDING")}</div><h3>{seedingMethodLabel(locale,String(teamCategory.seedingMethod??"snake"))}</h3></div></div><div className="td-seed-list">{[...(teamCategory.entries??[])].sort((a:any,b:any)=>Number(a.seedOrder??999)-Number(b.seedOrder??999)).map((entry:any,index:number)=><span key={entry.id}><b>{index+1}</b>{entry.displayName}<em>{round2(teamEntryRating(snapshot,String(teamCategory.id),String(entry.id))).toFixed(3)}</em></span>)}</div></article>
          <div className="epic-team-groups">{[...new Set<string>((teamCategory.groups??[]).map((row:any)=>String(row.id)))].map((groupId)=><TeamRoundView key={groupId} locale={locale} category={teamCategory} groupId={groupId} mutate={mutate}/>)}</div>
          {(teamCategory.encounters ?? []).some((row:any)=>row.stage!=="group") ? <article className="panel"><div className="eyebrow">{tr(locale,"FASE POSTERIOR","POST-GROUP PHASE")}</div><div className="epic-bracket-grid">{(teamCategory.encounters??[]).filter((row:any)=>row.stage!=="group").map((row:any)=>{const score=teamEncounterScore(teamCategory,row);return <div key={row.id}><span>{row.roundLabel??row.stage}</span><strong>{row.sideA??"TBD"}</strong><em>{score.a} — {score.b}</em><strong>{row.sideB??"TBD"}</strong><small>{row.status}</small></div>})}</div></article> : null}
          {teamCategory.standings?.length ? <article className="panel"><div className="eyebrow">STANDINGS</div><div className="td-standing-grid">{teamCategory.standings.map((standing:any)=><div className="td-standing-card" key={standing.groupId}><strong>{tr(locale,"Grupo","Group")} {standing.groupName}</strong>{standing.rows.map((row:any,index:number)=><span key={row.entryId}>{index+1}. {row.entryName} · <b>{row.standingPoints} PTS</b> · {row.wins}-{row.losses}</span>)}</div>)}</div></article> : null}
        </>
      ) : null}
    </section>
  );
}

function parseCourtList(value: string) {
  return [...new Set(value.split(/[,;\s]+/).map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0))];
}

function scheduleClockMinutes(value: string) {
  const [h = Number.NaN, m = Number.NaN] = value.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

function categoryParticipantIds(snapshot: TournamentDayReformSnapshot, categoryId: string) {
  const ids = new Set<string>();
  const canonical = (value: unknown) => {
    const raw = String(value ?? "");
    if (!raw) return "";
    const player = (snapshot.workspace.participants.players as any[]).find((candidate) =>
      [candidate.id, candidate.organizationPersonId, candidate.userId]
        .filter(Boolean)
        .map(String)
        .includes(raw),
    );
    return String(player?.id ?? raw);
  };
  for (const row of snapshot.workspace.participants.playerCategories as any[]) {
    if (String(row.categoryId) !== categoryId) continue;
    for (const value of [row.playerProfileId, row.partnerProfileId]) {
      const id = canonical(value);
      if (id) ids.add(id);
    }
  }
  for (const entry of snapshot.workspace.standard.entries as any[]) {
    if (String(entry.categoryId) !== categoryId) continue;
    for (const value of entry.localProfileIds ?? []) {
      const id = canonical(value);
      if (id) ids.add(id);
    }
  }
  for (const teamCategory of snapshot.team.categories as any[]) {
    if (String(teamCategory.id) !== categoryId) continue;
    for (const entry of teamCategory.entries ?? []) {
      for (const member of entry.roster ?? []) {
        const id = canonical(member.personId);
        if (id) ids.add(id);
      }
    }
  }
  return ids;
}

function sharedParticipantSummary(snapshot: TournamentDayReformSnapshot, categoryId: string) {
  const current = categoryParticipantIds(snapshot, categoryId);
  return (snapshot.workspace.core.categories as any[])
    .filter((category) => String(category.id) !== categoryId)
    .map((category) => {
      const other = categoryParticipantIds(snapshot, String(category.id));
      let count = 0;
      for (const value of current) if (other.has(value)) count += 1;
      return { id: String(category.id), name: String(category.name), count };
    })
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function standardGroupPeakUsefulCourts(
  snapshot: TournamentDayReformSnapshot,
  categoryId: string,
) {
  const competition = (snapshot.workspace.standard.competitions as any[])
    .find((row) => String(row.categoryId) === categoryId);
  if (!competition) return null;

  return Math.max(
    1,
    (competition.groups ?? []).reduce(
      (sum: number, group: any) =>
        sum + Math.floor((group.entries ?? []).length / 2),
      0,
    ),
  );
}

function finalRoundLabel(locale: Locale, value: string) {
  const labelOne = (part: string) => {
    const key = part.trim().toLowerCase();
    if (key.includes("preliminary")) return tr(locale, "Ronda previa", "Preliminary round");
    if (key.includes("round of 32")) return tr(locale, "Ronda de 32", "Round of 32");
    if (key.includes("round of 16")) return tr(locale, "Octavos", "Round of 16");
    if (key.includes("quarter")) return tr(locale, "Cuartos", "Quarterfinal");
    if (key.includes("semi")) return tr(locale, "Semifinal", "Semifinal");
    if (key.includes("third") || key.includes("bronze")) return tr(locale, "3.er puesto", "Third place");
    if (key.includes("final")) return tr(locale, "Final", "Final");
    return part.trim();
  };

  return value
    .split(" + ")
    .map(labelOne)
    .join(" + ");
}

function preventScheduleWheelMutation(event: any) {
  const target = event.target;
  if (
    target instanceof HTMLInputElement &&
    (target.type === "number" || target.type === "time") &&
    document.activeElement === target
  ) {
    target.blur();
  }
}

export function EpicSchedulePolicyPanel({ locale, snapshot, mutate, busy = false }: { locale: Locale; snapshot: TournamentDayReformSnapshot; mutate: EpicDayMutate; busy?: boolean }) {
  const settings = snapshot.workspace.core.settings as any;
  const categories = snapshot.workspace.core.categories as any[];
  const existing = settings.schedulePolicy ?? { mode: "manual_flow", categories: {} };
  const planRevision = Number(settings.schedulePlanRevision ?? 0);
  const [draftDirty,setDraftDirty] = useState(false);
  const report = useMemo(() => summarizeGeneratedSchedule(snapshot), [snapshot]);
  const suspended = Boolean(snapshot.localMeta?.schedule?.suspensionApplied);
  useEffect(() => { setDraftDirty(false); }, [planRevision]);
  const regenerate = (onlyUnlocked: boolean) => {
    if (busy || draftDirty || suspended) return;
    void mutate(next => { regenerateGlobalSchedule(next, {onlyUnlocked}); },
      onlyUnlocked ? tr(locale,"Se regeneró sólo lo no bloqueado.","Only unlocked blocks were regenerated.")
        : tr(locale,"Cronograma global regenerado.","Global schedule regenerated."));
  };

  const fallbackDate = (category: any) => {
    const local = ensureDayLocalMeta(snapshot).schedule.categoryDates?.[String(category.id)];
    if (local) return String(local);
    if (category?.scheduledDate) return String(category.scheduledDate);
    const raw = Number(snapshot.workspace.core.tournament.startAt ?? Date.now());
    return new Date(raw < 10_000_000_000 ? raw * 1000 : raw).toISOString().slice(0, 10);
  };

  const sortedIds = (phase: "group" | "final") =>
    [...categories]
      .sort((a, b) => {
        const ar = existing.categories?.[String(a.id)] ?? {};
        const br = existing.categories?.[String(b.id)] ?? {};
        const ak = phase === "group" ? ar.groupOrder ?? ar.order : ar.finalOrder ?? ar.order;
        const bk = phase === "group" ? br.groupOrder ?? br.order : br.finalOrder ?? br.order;
        return Number(ak ?? 999) - Number(bk ?? 999);
      })
      .map((category) => String(category.id));

  const [groupOrder, setGroupOrder] = useState<string[]>(() => sortedIds("group"));
  const [finalOrder, setFinalOrder] = useState<string[]>(() => sortedIds("final"));
  const [finalModes, setFinalModes] = useState<Record<string, "after_groups" | "custom">>(() =>
    Object.fromEntries(
      categories.map((category) => {
        const id = String(category.id);
        return [
          id,
          existing.categories?.[id]?.finalFollowsGroups ||
          (existing.categories?.[id]?.groupDate &&
            existing.categories?.[id]?.finalDate === existing.categories?.[id]?.groupDate &&
            !existing.categories?.[id]?.finalNotBefore)
            ? "after_groups"
            : "custom",
        ];
      }),
    ),
  );

  const operationalDays = [...new Set(
    categories.flatMap((category) => {
      const id = String(category.id);
      const rule = existing.categories?.[id] ?? {};
      const groupDay = String(rule.groupDate ?? fallbackDate(category));
      const finalDay = String(
        rule.finalFollowsGroups
          ? groupDay
          : rule.finalDate ?? groupDay,
      );
      return [groupDay, finalDay];
    }),
  )].sort();

  useEffect(() => {
    const ids = new Set(categories.map((category) => String(category.id)));
    setGroupOrder((current) => [
      ...current.filter((id) => ids.has(id)),
      ...categories.map((category) => String(category.id)).filter((id) => !current.includes(id)),
    ]);
    setFinalOrder((current) => [
      ...current.filter((id) => ids.has(id)),
      ...categories.map((category) => String(category.id)).filter((id) => !current.includes(id)),
    ]);
    setFinalModes((current) => ({
      ...Object.fromEntries(
        categories.map((category) => {
          const id = String(category.id);
          return [
            id,
            existing.categories?.[id]?.finalFollowsGroups ||
            (existing.categories?.[id]?.groupDate &&
              existing.categories?.[id]?.finalDate === existing.categories?.[id]?.groupDate &&
              !existing.categories?.[id]?.finalNotBefore)
              ? "after_groups"
              : "custom",
          ];
        }),
      ),
      ...Object.fromEntries(
        Object.entries(current).filter(([id]) => ids.has(id)),
      ),
    }));
  }, [categories.length]);

  const move = (list: string[], setList: (value: string[]) => void, dragged: string, target: string) => {
    if (busy || !dragged || dragged === target || !list.includes(dragged)) return;
    setDraftDirty(true);
    const next = list.filter((id) => id !== dragged);
    const targetIndex = next.indexOf(target);
    next.splice(targetIndex < 0 ? next.length : targetIndex, 0, dragged);
    setList(next);
  };

  const realGroupMatches = (categoryId: string) =>
    (snapshot.workspace.standard.matches as any[]).filter(
      (row) =>
        String(row.categoryId) === categoryId &&
        String(row.stage ?? "group") === "group" &&
        !["bye", "skipped", "finished"].includes(String(row.status)),
    ).length +
    (snapshot.team.categories as any[])
      .filter((category) => String(category.id) === categoryId)
      .reduce(
        (sum, category) =>
          sum +
          (category.encounters ?? []).filter(
            (encounter: any) =>
              String(encounter.stage ?? "group") === "group" &&
              !["bye", "finished"].includes(String(encounter.status)),
          ).length,
        0,
      );

  const categoryById = new Map(categories.map((category) => [String(category.id), category] as const));

  const phaseEffectiveStarts = (
    phase: "group" | "final",
    order: string[],
  ) => {
    const result = new Map<string, string>();
    const anchorByDate = new Map<string, string>();

    for (const id of order) {
      const category = categoryById.get(id);
      if (!category) continue;
      const rule = existing.categories?.[id] ?? {};
      const day = String(
        phase === "group"
          ? rule.groupDate ?? fallbackDate(category)
          : rule.finalDate ?? rule.groupDate ?? fallbackDate(category),
      );
      const explicit = String(
        phase === "group"
          ? rule.groupNotBefore ?? ""
          : rule.finalNotBefore ?? "",
      ).trim();

      if (/^\d{2}:\d{2}$/.test(explicit)) {
        anchorByDate.set(day, explicit);
        result.set(id, explicit);
        continue;
      }

      result.set(
        id,
        anchorByDate.get(day) ??
          String(existing.days?.[day]?.start ?? settings.dailyStart ?? "09:00"),
      );
    }

    return result;
  };

  const groupEffectiveStarts =
    phaseEffectiveStarts("group", groupOrder);
  const finalEffectiveStarts =
    phaseEffectiveStarts("final", finalOrder);

  const capacityRows = (() => {
    const byDay = new Map<string, { minutes: number; matches: number; earliest: number }>();
    for (const id of groupOrder) {
      const category = categoryById.get(id);
      if (!category) continue;
      const rule = existing.categories?.[id] ?? {};
      const day = String(rule.groupDate ?? fallbackDate(category));
      const minutes = Math.max(5, Number(rule.groupMatchMinutes ?? settings.defaultMatchMinutes ?? 30));
      const matches = realGroupMatches(id);
      const startMinute =
        scheduleClockMinutes(
          String(
            groupEffectiveStarts.get(id) ??
              settings.dailyStart ??
              "09:00",
          ),
        ) ?? 540;
      const row = byDay.get(day) ?? { minutes: 0, matches: 0, earliest: startMinute };
      row.minutes += matches * minutes;
      row.matches += matches;
      row.earliest = Math.min(row.earliest, startMinute);
      byDay.set(day, row);
    }
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, row]) => {
      const dayRule = existing.days?.[day] ?? {};
      const endMinute = scheduleClockMinutes(String(dayRule.end ?? settings.dailyEnd ?? "20:00")) ?? 1200;
      const courts = Math.max(1, Number(dayRule.courts ?? snapshot.workspace.core.tournament.courtCount ?? 1));
      const capacity = Math.max(0, endMinute - row.earliest) * courts;
      const occupancy = capacity > 0 ? Math.round((row.minutes / capacity) * 100) : 999;
      return { day, ...row, capacity, occupancy };
    });
  })();

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);

    for (const day of operationalDays) {
      const start = String(data.get(`dayStart:${day}`) ?? "");
      const end = String(data.get(`dayEnd:${day}`) ?? "");
      const startMinutes = scheduleClockMinutes(start);
      const endMinutes = scheduleClockMinutes(end);
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        showActionNotice(locale,"error",
          tr(
            locale,
            `Revisá la ventana operativa de ${day}: el fin debe ser posterior al inicio.`,
            `Check the operating window for ${day}: end must be after start.`,
          ),
        );
        return;
      }
    }

    for (const category of categories) {
      const id = String(category.id);
      const groupDate = String(data.get(`groupDate:${id}`) ?? "");
      const finalDate = String(data.get(`finalDate:${id}`) ?? "");
      if (groupDate && finalDate && finalDate < groupDate) {
        showActionNotice(locale,"error",tr(locale,`La fase final de ${category.name} no puede quedar antes que sus grupos.`,`The final phase for ${category.name} cannot be before its groups.`));
        return;
      }
      for (const [label, startKey, endKey] of [
        [tr(locale,"grupos","groups"), `groupStart:${id}`, `groupEnd:${id}`],
        [tr(locale,"fase final","final phase"), `finalStart:${id}`, `finalEnd:${id}`],
      ] as const) {
        const startValue = String(data.get(startKey) ?? "");
        const endValue = String(data.get(endKey) ?? "");
        const startMinutes = startValue ? scheduleClockMinutes(startValue) : null;
        const endMinutes = endValue ? scheduleClockMinutes(endValue) : null;
        if (startMinutes !== null && endMinutes !== null && endMinutes <= startMinutes) {
          showActionNotice(locale,"error",tr(locale,`En ${category.name}, el fin de ${label} debe ser posterior al inicio.`,`For ${category.name}, the ${label} end must be after the start.`));
          return;
        }
      }
      for (const phase of ["group", "final"] as const) {
        const minimum = Math.max(0, Number(data.get(`${phase}MinRest:${id}`) ?? 0));
        const preferred = Math.max(0, Number(data.get(`${phase}PreferredRest:${id}`) ?? minimum));
        if (preferred < minimum) {
          showActionNotice(locale,"error",tr(locale,`En ${category.name}, el descanso objetivo no puede ser menor al mínimo.`,`For ${category.name}, target rest cannot be lower than minimum rest.`));
          return;
        }
      }
    }

    await mutate((next) => {
      const targetSettings = next.workspace.core.settings as any;
      const previous = targetSettings.schedulePolicy?.categories ?? {};
      const categoryRules: Record<string, any> = {};
      const dayRules: Record<string, any> = {};

      for (const day of operationalDays) {
        const courts = Math.max(
          1,
          Number(
            data.get(`dayCourts:${day}`) ??
              (next.workspace.core.tournament as any).courtCount ??
              1,
          ),
        );
        const finalCourtRaw = String(
          data.get(`dayFinalCourt:${day}`) ?? "",
        ).trim();
        const finalCourt = finalCourtRaw
          ? Math.max(
              1,
              Math.min(courts, Number(finalCourtRaw)),
            )
          : null;

        dayRules[day] = {
          start: String(data.get(`dayStart:${day}`) ?? targetSettings.dailyStart ?? "09:00"),
          end: String(data.get(`dayEnd:${day}`) ?? targetSettings.dailyEnd ?? "20:00"),
          courts,
          finalCourt,
        };
      }

      for (const category of categories) {
        const id = String(category.id);
        const old = previous[id] ?? {};
        const groupIndex = Math.max(0, groupOrder.indexOf(id));
        const finalIndex = Math.max(0, finalOrder.indexOf(id));
        const groupRestDefaults = resolveOperationalRest(settings, old, "group");
        const finalRestDefaults = resolveOperationalRest(settings, old, "final");
        const groupMinimumRestMinutes = Math.max(0, Number(data.get(`groupMinRest:${id}`) ?? groupRestDefaults.minimum));
        const finalMinimumRestMinutes = Math.max(0, Number(data.get(`finalMinRest:${id}`) ?? finalRestDefaults.minimum));
        const groupReservationMode = operationalReservationMode(
          data.get(`groupReservationMode:${id}`) ?? old.groupReservationMode ?? old.reservationMode,
          Boolean(settings.schedulePolicy),
        );
        const finalReservationMode = operationalReservationMode(
          data.get(`finalReservationMode:${id}`) ?? old.finalReservationMode ?? old.reservationMode,
          Boolean(settings.schedulePolicy),
        );

        const groupDate = String(data.get(`groupDate:${id}`) ?? "").trim() || null;
        const finalFollowsGroups = finalModes[id] === "after_groups";
        const groupReservedRaw = String(data.get(`groupReserved:${id}`) ?? "").trim();
        const finalReservedRaw = String(data.get(`finalReserved:${id}`) ?? "").trim();
        const groupReservedCourts = groupReservedRaw
          ? Math.max(1, Number(groupReservedRaw))
          : null;
        const finalReservedCourts = finalFollowsGroups
          ? groupReservedCourts
          : finalReservedRaw
            ? Math.max(1, Number(finalReservedRaw))
            : null;

        if (category.entryType === "team" && data.has(`teamCourts:${id}`)) {
          setDayTeamCourts(next,id,String(data.get(`teamCourts:${id}`)) === "2" ? 2 : 1);
        }
        categoryRules[id] = {
          ...old,
          order: groupIndex + 1,
          groupOrder: groupIndex + 1,
          finalOrder: finalFollowsGroups ? groupIndex + 1 : finalIndex + 1,
          phase: 1,
          groupDate,
          finalFollowsGroups,
          finalDate: finalFollowsGroups
            ? groupDate
            : String(data.get(`finalDate:${id}`) ?? "").trim() || null,
          finalSplitRound: finalFollowsGroups
            ? null
            : Math.max(
                1,
                Number(
                  data.get(`finalSplitRound:${id}`) ??
                    old.finalSplitRound ??
                    1,
                ),
              ),
          groupNotBefore: String(data.get(`groupStart:${id}`) ?? "").trim() || null,
          groupNotAfter: String(data.get(`groupEnd:${id}`) ?? "").trim() || null,
          finalNotBefore: finalFollowsGroups
            ? null
            : String(data.get(`finalStart:${id}`) ?? "").trim() || null,
          finalNotAfter: finalFollowsGroups
            ? null
            : String(data.get(`finalEnd:${id}`) ?? "").trim() || null,
          groupMatchMinutes: Math.max(5, Number(data.get(`groupMinutes:${id}`) ?? settings.defaultMatchMinutes ?? 30)),
          finalMatchMinutes: Math.max(5, Number(data.get(`finalMinutes:${id}`) ?? data.get(`groupMinutes:${id}`) ?? settings.defaultMatchMinutes ?? 30)),
          groupMinimumRestMinutes,
          groupPreferredRestMinutes: Math.max(groupMinimumRestMinutes, Number(data.get(`groupPreferredRest:${id}`) ?? groupRestDefaults.preferred)),
          finalMinimumRestMinutes: finalFollowsGroups
            ? groupMinimumRestMinutes
            : finalMinimumRestMinutes,
          finalPreferredRestMinutes: finalFollowsGroups
            ? Math.max(groupMinimumRestMinutes, Number(data.get(`groupPreferredRest:${id}`) ?? groupRestDefaults.preferred))
            : Math.max(finalMinimumRestMinutes, Number(data.get(`finalPreferredRest:${id}`) ?? finalRestDefaults.preferred)),
          groupReservedCourts,
          finalReservedCourts,
          groupMaxConcurrentCourts: groupReservedCourts,
          finalMaxConcurrentCourts: finalReservedCourts,
          groupReservationMode,
          finalReservationMode: finalFollowsGroups ? groupReservationMode : finalReservationMode,
          groupSequence: String(data.get(`groupSequence:${id}`) ?? old.groupSequence ?? old.sequence ?? "rounds"),
          finalSequence: String(data.get(`finalSequence:${id}`) ?? old.finalSequence ?? old.sequence ?? "rounds"),
          allowedCourts: parseCourtList(String(data.get(`allowed:${id}`) ?? "")),
          preferredCourts: parseCourtList(String(data.get(`preferred:${id}`) ?? "")),
          exclusiveCourts: parseCourtList(String(data.get(`exclusive:${id}`) ?? "")),
        };
      }

      targetSettings.schedulePolicy = {
        mode: "manual_flow",
        waitStrategy: data.get("waitStrategy") === "balanced" ? "balanced" : "legacy",
        days: dayRules,
        categories: categoryRules,
      };
      const dayValues = Object.values(dayRules);
      const orderedStarts = dayValues
        .map((row: any) => String(row.start))
        .sort((a, b) => (scheduleClockMinutes(a) ?? 0) - (scheduleClockMinutes(b) ?? 0));
      const orderedEnds = dayValues
        .map((row: any) => String(row.end))
        .sort((a, b) => (scheduleClockMinutes(b) ?? 0) - (scheduleClockMinutes(a) ?? 0));
      if (orderedStarts[0]) targetSettings.dailyStart = orderedStarts[0];
      if (orderedEnds[0]) targetSettings.dailyEnd = orderedEnds[0];
      if (dayValues.length) {
        (next.workspace.core.tournament as any).courtCount = Math.max(
          1,
          ...dayValues.map((row: any) => Number(row.courts ?? 1)),
        );
      }
      targetSettings.minimumRestSlots = 0;
      targetSettings.preferredRestSlots = 0;
      targetSettings.schedulePlanRevision = Number(targetSettings.schedulePlanRevision ?? 0) + 1;
      markStructureDirty(next);
    }, tr(locale,"Plan operativo guardado. El cronograma quedó pendiente de regenerar.","Operational plan saved. Schedule regeneration is pending."),"structure");
  };

  const renderPhaseRows = (
    phase: "group" | "final",
    order: string[],
    setOrder: (value: string[]) => void,
  ) => order.map((id, index) => {
    const category = categoryById.get(id);
    if (!category) return null;
    const rule = existing.categories?.[id] ?? {};
    const isGroup = phase === "group";
    if (!isGroup && finalModes[id] === "after_groups") return null;
    const visibleOrder = isGroup ? order : order.filter(categoryId=>finalModes[categoryId]!=="after_groups");
    const visibleIndex = visibleOrder.indexOf(id);
    const reorder = (direction: -1 | 1) => {
      const target = visibleOrder[visibleIndex+direction];
      if (!target) return;
      const next=[...order],targetIndex=next.indexOf(target);
      [next[index],next[targetIndex]]=[next[targetIndex]!,next[index]!];
      setOrder(next);setDraftDirty(true);
    };
    const shared = sharedParticipantSummary(snapshot, id);
    const baseDate = fallbackDate(category);
    const date = String(isGroup ? rule.groupDate ?? baseDate : rule.finalDate ?? rule.groupDate ?? baseDate);
    const startValue = String(isGroup ? rule.groupNotBefore ?? "" : rule.finalNotBefore ?? "");
    const effectiveStart = String(
      (isGroup ? groupEffectiveStarts : finalEffectiveStarts).get(id) ??
        settings.dailyStart ??
        "09:00",
    );
    const endValue = String(isGroup ? rule.groupNotAfter ?? "" : rule.finalNotAfter ?? "");
    const minutes = Number(
      isGroup
        ? rule.groupMatchMinutes ?? settings.defaultMatchMinutes ?? 30
        : rule.finalMatchMinutes ?? rule.groupMatchMinutes ?? settings.defaultMatchMinutes ?? 30,
    );
    const { minimum: minRest, preferred: preferredRest } =
      resolveOperationalRest(settings, rule, phase);
    const reservedCourts = isGroup
      ? rule.groupReservedCourts ?? rule.groupMaxConcurrentCourts ?? rule.maxConcurrentCourts ?? ""
      : rule.finalReservedCourts ?? rule.finalMaxConcurrentCourts ?? rule.maxConcurrentCourts ?? "";
    const reservationMode = operationalReservationMode(
      isGroup ? rule.groupReservationMode ?? rule.reservationMode
        : rule.finalReservationMode ?? rule.reservationMode,
      Boolean(settings.schedulePolicy),
    );
    const finalPlan = !isGroup
      ? standardFinalPlan(snapshot, id)
      : null;
    const groupPeakUseful = isGroup
      ? standardGroupPeakUsefulCourts(snapshot, id)
      : null;
    const peakUsefulCourts =
      finalPlan?.peakUsefulCourts ??
      groupPeakUseful;
    const reservedNumber = Number(reservedCourts || 0);
    const overReserved =
      Boolean(peakUsefulCourts) &&
      reservedNumber > Number(peakUsefulCourts);
    const splitRound = Math.max(
      1,
      Number(rule.finalSplitRound ?? 1),
    );
    const estimatedFinalMinutes =
      finalPlan && reservedNumber > 0
        ? finalPlan.rounds.reduce(
            (sum, round, roundIndex) =>
              sum +
              Math.ceil(
                round.matches /
                  Math.max(
                    1,
                    Math.min(reservedNumber, round.matches),
                  ),
              ) *
                minutes +
              (roundIndex > 0 ? minRest : 0),
            0,
          )
        : null;

    return <div
      className="epic-flow-row"
      key={`${phase}:${id}`}
      onDragOver={(event)=>event.preventDefault()}
      onDrop={(event)=>{event.preventDefault();move(order,setOrder,event.dataTransfer.getData("text/plain"),id)}}
    >
      <span
        className="epic-flow-handle"
        title={tr(locale,"Arrastrá para ordenar","Drag to reorder")}
        draggable
        onDragStart={(event)=>{
          event.dataTransfer.effectAllowed="move";
          event.dataTransfer.setData("text/plain",id);
        }}
      >☰</span>
      <div className="h5-flow-reorder">
        <button type="button" disabled={visibleIndex === 0 || busy} aria-label={tr(locale,`Subir ${category.name}`,`Move ${category.name} up`)} onClick={()=>reorder(-1)}>↑</button>
        <button type="button" disabled={visibleIndex === visibleOrder.length-1 || busy} aria-label={tr(locale,`Bajar ${category.name}`,`Move ${category.name} down`)} onClick={()=>reorder(1)}>↓</button>
      </div>
      <details className="h5-flow-details">
        <summary className="h5-flow-summary"><strong>{visibleIndex + 1}. {category.name}</strong><span>{isGroup ? `${realGroupMatches(id)} ${tr(locale,"partidos/series","matches/encounters")}` : tr(locale,"Fase final","Final phase")}</span><b aria-hidden="true">⌄</b></summary>
        <div className="h5-flow-fields">
      <div className="epic-flow-category">
        <small>
          {isGroup
            ? `${realGroupMatches(id)} ${tr(locale,"partidos/series de grupos","group matches/series")}`
            : tr(locale,"fase final · orden independiente","final phase · independent order")}
          {shared.length
            ? ` · ${tr(locale,"Comparte jugadores con","Shares players with")}: ${shared.map((row) => `${row.name} (${row.count})`).join(", ")}`
            : ` · ${tr(locale,"sin cruces detectados","no overlaps detected")}`}
        </small>
        {finalPlan ? <small className="epic-final-plan">
          <b>{finalPlan.qualifierCount} {tr(locale,"clasificados","qualifiers")}</b>
          <span>{finalPlan.rounds.map((round)=>`${finalRoundLabel(locale,round.label)} ${round.matches}`).join(" → ")}</span>
          <span>{finalPlan.totalMatches} {tr(locale,"partidos","matches")} · {tr(locale,"pico útil","useful peak")} {finalPlan.peakUsefulCourts} {tr(locale,"canchas","courts")}{estimatedFinalMinutes!==null?` · ~${estimatedFinalMinutes} min`:""}</span>
        </small> : null}
        {overReserved ? <small className="epic-reservation-warning">
          {tr(locale,"Reserva sobredimensionada","Oversized reservation")}: {reservedNumber} {tr(locale,"canchas","courts")} · {tr(locale,"máximo estructural útil","structural useful maximum")} {peakUsefulCourts}
        </small> : null}
        {isGroup ? <label className="epic-final-link">
          <span>{tr(locale,"Finales","Finals")}</span>
          <select
            value={finalModes[id] ?? "custom"}
            onChange={(event)=>setFinalModes((current)=>({
              ...current,
              [id]: event.target.value === "after_groups" ? "after_groups" : "custom",
            }))}
          >
            <option value="after_groups">{tr(locale,"Después de grupos · mismo día","After groups · same day")}</option>
            <option value="custom">{tr(locale,"Planificar aparte","Plan separately")}</option>
          </select>
        </label> : null}
      </div>
      {isGroup && category.entryType === "team" ? <label><span>{tr(locale,"Canchas por enfrentamiento","Courts per encounter")}</span><select name={`teamCourts:${id}`} defaultValue={String((snapshot.team.categories as any[]).find(c=>String(c.id)===id)?.format?.encounter?.courtsPerEncounter??1)}><option value="1">1 · {tr(locale,"Consecutivos","Sequential")}</option><option value="2">2 · {tr(locale,"Partidos simultáneos de a dos","Parallel matches in pairs")}</option></select><small>{tr(locale,"Aplica a grupos y finales. Los condicionales van solos.","Applies to groups and finals. Conditional matches are separate.")}</small></label> : null}
      <label><span>{tr(locale,"Día","Day")}</span><input name={`${phase}Date:${id}`} type="date" defaultValue={date}/></label>
      {!isGroup && finalPlan ? <label><span>{tr(locale,"Mover a este día desde","Move to this day from")}</span><select name={`finalSplitRound:${id}`} defaultValue={String(splitRound)}>
        {finalPlan.rounds.map((round)=><option key={round.roundNumber} value={round.roundNumber}>{finalRoundLabel(locale,round.label)}</option>)}
      </select></label> : null}
      <label className="epic-flow-start-field"><span>{tr(locale,"No antes de","Not before")}</span><input name={`${phase}Start:${id}`} type="time" defaultValue={startValue}/><small>{startValue ? tr(locale,"ancla manual","manual anchor") : tr(locale,`vacío = continúa la cola desde ${effectiveStart}`,`blank = continue queue from ${effectiveStart}`)}</small></label>
      <label><span>{tr(locale,"Hora límite","Latest end")}</span><input name={`${phase}End:${id}`} type="time" defaultValue={endValue}/></label>
      <label><span>{tr(locale,"Duración del partido (min)","Match duration (min)")}</span><input name={`${phase}Minutes:${id}`} type="number" min="5" defaultValue={minutes}/></label>
      <label><span>{tr(locale,"Descanso mínimo (min)","Minimum rest (min)")}</span><input name={`${phase}MinRest:${id}`} type="number" min="0" defaultValue={minRest}/></label>
      <label><span>{tr(locale,"Recuperación preferida (min)","Preferred recovery (min)")}</span><input name={`${phase}PreferredRest:${id}`} type="number" min="0" defaultValue={preferredRest}/></label>
      <label><span>{tr(locale,"Canchas reservadas","Reserved courts")}</span><input name={`${phase}Reserved:${id}`} type="number" min="1" placeholder="—" defaultValue={reservedCourts}/></label>
      <label><span>{tr(locale,"Uso de reserva","Reservation use")}</span><select name={`${phase}ReservationMode:${id}`} defaultValue={reservationMode}>
        <option value="strict">{tr(locale,"Estricto · no prestar huecos","Strict · do not lend gaps")}</option>
        <option value="flexible">{tr(locale,"Flexible · rellenar huecos","Flexible · fill gaps")}</option>
      </select></label>
        </div>
      </details>
    </div>;
  });

  return <article className="panel epic-policy-panel">
    <div className="panel-title"><div>
      <div className="eyebrow">{tr(locale,"PLAN OPERATIVO · CONTROL MANUAL","OPERATIONAL PLAN · MANUAL CONTROL")}</div>
      <h2>{tr(locale,"Vos definís el torneo; HUAU resuelve las canchas","You define the tournament; HUAU resolves the courts")}</h2>
      <p className="muted">{tr(locale,"Definí horarios, canchas y categorías. Las reservas estrictas no prestan huecos temporales; las flexibles permiten compartirlos. Los descansos mínimos son obligatorios.","Set times, courts and categories. Strict reservations do not lend temporary gaps; flexible reservations share them. Minimum rests are mandatory.")}</p>
    </div></div>

    <form onSubmit={save} onChange={()=>setDraftDirty(true)} onWheelCapture={preventScheduleWheelMutation} className="td-stack">
      <fieldset disabled={busy} className="h5-schedule-form">
      <div className="h5-schedule-actions">
        <div role="status" aria-live="polite">
          <strong>{draftDirty ? tr(locale,"Cambios sin guardar","Unsaved changes") : report.stale ? tr(locale,"Plan guardado · falta regenerar","Plan saved · regenerate needed") : !report.scheduledUnits ? tr(locale,"Sin cronograma generado","No generated schedule") : tr(locale,"Plan guardado","Plan saved")}</strong>
          <small>{draftDirty ? tr(locale,"Guardá el plan antes de regenerar.","Save the plan before regenerating.") : tr(locale,"Guardar y regenerar son acciones locales. Ninguna publica el cronograma.","Save and regenerate are local actions. Neither publishes the schedule.")}</small>
        </div>
        <div className="form-actions">
          <button type="submit" className="light" disabled={busy}>{tr(locale,"Guardar plan operativo","Save operational plan")}</button>
          <button type="button" className="light" disabled={busy||draftDirty||suspended} onClick={()=>regenerate(false)}>{tr(locale,"Regenerar cronograma completo","Regenerate complete schedule")}</button>
          <button type="button" className="ghost" disabled={busy||draftDirty||suspended} onClick={()=>regenerate(true)}>{tr(locale,"Regenerar solo no bloqueados","Regenerate unlocked only")}</button>
        </div>
        {suspended?<small role="status">{tr(locale,"Hay una contingencia aplicada: usá la herramienta de suspensión o recuperá el respaldo.","A contingency is active: use the suspension tool or recover the backup.")}</small>:null}
      </div>

      <section className="h5-generated-summary" aria-label={tr(locale,"Resumen del cronograma generado","Generated schedule summary")}>
        <header>
          <strong>{tr(locale,"Cronograma generado","Generated schedule")}</strong>
          <span>{report.scheduledUnits} {tr(locale,"bloques programados","scheduled blocks")} · {report.conflicts} {tr(locale,"conflictos","conflicts")} · {report.unscheduled} {tr(locale,"sin programar por conflicto","unscheduled due to conflicts")}</span>
          {report.stale||draftDirty?<small>{tr(locale,"Este resumen corresponde al cronograma anterior. Guardá los cambios y regenerá para evaluarlos.","This summary reflects the previous schedule. Save changes and regenerate to evaluate them.")}</small>:null}
        </header>
        {report.days.length ? <div className="h5-summary-days">{report.days.map(day=><article key={day.day}>
          <b>{new Date(`${day.day}T12:00:00`).toLocaleDateString(locale==="es"?"es-UY":"en-US",{weekday:"short",day:"numeric",month:"numeric"})}</b>
          <strong>{tr(locale,"Termina","Ends")} {new Date(day.endAt).toLocaleTimeString(locale==="es"?"es-UY":"en-US",{hour:"2-digit",minute:"2-digit",hour12:false})}</strong>
          <small>{day.rows} {tr(locale,"partidos / reservas","matches / slots")} · {day.courts} {tr(locale,"canchas usadas","courts used")}</small>
          {day.provisional>0?<small>{day.provisional} {tr(locale,"reservas sin definir","unresolved slots")}</small>:null}
        </article>)}</div>:<small>{tr(locale,"Regenerá el cronograma para ver los horarios reales planificados.","Regenerate to see the actual planned times.")}</small>}
        {!report.stale && report.waits.short + report.waits.two + report.waits.long > 0 ? <>
          <h3>{tr(locale,"Esperas dentro de una categoría","Waits within a category")}</h3>
          <div className="h5-wait-counts">
            <span><b>{report.waits.short}</b>{tr(locale,"0–1 turno libre","0–1 idle round")}</span>
            <span><b>{report.waits.two}</b>{tr(locale,"2 turnos libres","2 idle rounds")}</span>
            <span><b>{report.waits.long}</b>{tr(locale,"3+ turnos libres","3+ idle rounds")}</span>
          </div>
          <small>{tr(locale,`Intervalos de ${report.waits.knownPlayers} jugadores conocidos, descontando partidos de otras categorías en el mismo día. 1 turno = duración de la fase. No incluye equipos ni finales sin participantes definidos.`,`Intervals for ${report.waits.knownPlayers} known players, excluding time spent playing other categories on the same day. 1 round = phase duration. Excludes teams and unresolved finalists.`)}</small>
          <details className="h5-wait-details"><summary>{tr(locale,"Ver esperas por categoría","View waits by category")}</summary>
            <div className="h5-wait-table" role="table" aria-label={tr(locale,"Esperas por categoría","Waits by category")}>
              <div role="row"><b role="columnheader">{tr(locale,"Categoría","Category")}</b><b role="columnheader">0–1</b><b role="columnheader">2</b><b role="columnheader">3+</b></div>
              {report.waits.categories.map(row=><div role="row" key={row.id}><span role="cell">{row.name}</span><span role="cell">{row.short}</span><span role="cell">{row.two}</span><span role="cell">{row.long}</span></div>)}
            </div>
          </details>
        </>:null}
      </section>
      <label>
        <span>{tr(locale,"Estrategia del cronograma","Schedule strategy")}</span>
        <select name="waitStrategy" defaultValue={resolveScheduleWaitStrategy(settings)}>
          <option value="balanced">{tr(locale,"Equilibrado · evitar esperas largas","Balanced · avoid long waits")}</option>
          <option value="legacy">{tr(locale,"Tradicional · priorizar recuperación y orden","Traditional · prioritize recovery and order")}</option>
        </select>
        <small>{tr(locale,"Equilibrado busca 0–1 turno libre entre partidos de la misma categoría. Un turno dura lo que configurás por fase. No agrega descanso obligatorio.","Balanced aims for 0–1 idle round between matches in the same category. A round uses the configured phase duration. It adds no mandatory rest.")}</small>
      </label>
      <section className="epic-day-windows">
      <header><strong>{tr(locale,"Ventana y canchas por día","Window and courts by day")}</strong><small>{tr(locale,"Ésta es la autoridad operativa. No hay otro “inicio global” que tengas que mantener a mano.","This is the operating authority. There is no second “global start” to maintain manually.")}</small></header>
      <div>
        {operationalDays.map((day)=>{
          const dayRule=existing.days?.[day]??{};
          return <article key={day}>
            <b>{day}</b>
            <label><span>{tr(locale,"Inicio","Start")}</span><input name={`dayStart:${day}`} type="time" defaultValue={String(dayRule.start??settings.dailyStart??"09:00")} required/></label>
            <label><span>{tr(locale,"Hora límite","Latest end")}</span><input name={`dayEnd:${day}`} type="time" defaultValue={String(dayRule.end??settings.dailyEnd??"20:00")} required/></label>
            <label><span>{tr(locale,"Canchas","Courts")}</span><input name={`dayCourts:${day}`} type="number" min="1" defaultValue={Math.max(1,Number(dayRule.courts??snapshot.workspace.core.tournament.courtCount??1))}/></label>
            <label><span>{tr(locale,"Cancha finales / TV","Finals / TV court")}</span><input name={`dayFinalCourt:${day}`} type="number" min="1" max={Math.max(1,Number(dayRule.courts??snapshot.workspace.core.tournament.courtCount??1))} placeholder="—" defaultValue={dayRule.finalCourt??""}/></label>
          </article>;
        })}
      </div>
    </section>

    <details className="epic-advanced"><summary>{tr(locale,"Estimación de capacidad (sólo grupos)","Capacity estimate (groups only)")}</summary>
    <div className="epic-capacity-grid">
      {capacityRows.map((row)=><span key={row.day} className={row.occupancy > 100 ? "over" : row.occupancy >= 85 ? "tight" : ""}>
        <b>{row.day}</b>
        <strong>{row.matches} {tr(locale,"partidos/series de grupos","group matches/series")} · {Math.floor(row.minutes/60)}h {row.minutes%60}m</strong>
        <small>{tr(locale,"Capacidad teórica","Theoretical capacity")}: {Math.floor(row.capacity/60)}h {row.capacity%60}m · {row.occupancy}%</small>
      </span>)}
    </div></details>

      <section className="epic-flow-phase">
        <header><div><span>1</span><div><strong>{tr(locale,"Grupos","Groups")}</strong><small>{tr(locale,"Arrastrá o usá las flechas para definir el orden de entrada.","Drag or use the arrows to set the entry order.")}</small></div></div></header>
        <div className="epic-flow-table">{renderPhaseRows("group",groupOrder,setGroupOrder)}</div>
      </section>

      <section className="epic-flow-phase">
        <header><div><span>2</span><div><strong>{tr(locale,"Finales planificadas aparte","Separately planned finals")}</strong><small>{tr(locale,"Las categorías marcadas “Después de grupos” quedan adjuntas arriba y no duplican una fila acá.","Categories marked “After groups” stay attached above and do not duplicate a row here.")}</small></div></div></header>
        <div className="epic-flow-table">{renderPhaseRows("final",finalOrder,setFinalOrder)}</div>
      </section>

      <details className="epic-advanced">
        <summary>{tr(locale,"Opciones avanzadas de canchas y ritmo interno","Advanced court and internal-rhythm options")}</summary>
        <div className="epic-flow-advanced-grid">
          {categories.map((category)=>{
            const id=String(category.id);
            const rule=existing.categories?.[id]??{};
            return <details className="h5-category-advanced" key={`advanced:${id}`}>
              <summary>{category.name}</summary>
              <div>
              <label><span>{tr(locale,"Ritmo grupos","Group rhythm")}</span><select name={`groupSequence:${id}`} defaultValue={String(rule.groupSequence??rule.sequence??"rounds")}>
                <option value="rounds">{tr(locale,"Rondas compactas","Compact rounds")}</option>
                <option value="free">{tr(locale,"Libre","Free")}</option>
                <option value="groups">{tr(locale,"Grupo por grupo","Group by group")}</option>
                <option value="group_pairs">{tr(locale,"Grupos de a 2","Groups in pairs")}</option>
              </select></label>
              <label><span>{tr(locale,"Ritmo finales","Final rhythm")}</span><select name={`finalSequence:${id}`} defaultValue={String(rule.finalSequence??rule.sequence??"rounds")}>
                <option value="rounds">{tr(locale,"Rondas compactas","Compact rounds")}</option>
                <option value="free">{tr(locale,"Libre","Free")}</option>
              </select></label>
              <label><span>{tr(locale,"Canchas permitidas","Allowed courts")}</span><input name={`allowed:${id}`} placeholder={tr(locale,"vacío = todas","empty = all")} defaultValue={(rule.allowedCourts??[]).join(",")}/></label>
              <label><span>{tr(locale,"Canchas preferidas","Preferred courts")}</span><input name={`preferred:${id}`} placeholder="1,2" defaultValue={(rule.preferredCourts??[]).join(",")}/></label>
              <label><span>{tr(locale,"Canchas exclusivas","Exclusive courts")}</span><input name={`exclusive:${id}`} placeholder="—" defaultValue={(rule.exclusiveCourts??[]).join(",")}/></label>
              </div>
            </details>;
          })}
        </div>
      </details>

      <div className="h5-schedule-actions">
        <small>{draftDirty ? tr(locale,"Guardá los cambios antes de regenerar.","Save changes before regenerating.") : report.stale ? tr(locale,"Plan guardado. Ya podés regenerar.","Plan saved. You can regenerate now.") : tr(locale,"Las acciones son locales; no publican el cronograma.","Actions are local; they do not publish the schedule.")}</small>
        <div className="form-actions">
          <button type="submit" className="light" disabled={busy}>{tr(locale,"Guardar plan operativo","Save operational plan")}</button>
          <button type="button" className="light" disabled={busy||draftDirty||suspended} onClick={()=>regenerate(false)}>{tr(locale,"Regenerar cronograma completo","Regenerate complete schedule")}</button>
          <button type="button" className="ghost" disabled={busy||draftDirty||suspended} onClick={()=>regenerate(true)}>{tr(locale,"Regenerar solo no bloqueados","Regenerate unlocked only")}</button>
        </div>
      </div>
      </fieldset>
    </form>
  </article>;
}

function teamTvLineupNames(category: any, encounter: any, entryId: string, rubberKey: string) {
  const match = (encounter.matches ?? []).find((row: any)=>String(row.rubberKey)===rubberKey);
  const entry = (category.entries ?? []).find((row: any) => String(row.id) === String(entryId));
  const knownRoster = [...(entry?.roster ?? []), ...(entry?.rosterHistory ?? [])];
  const names = actualTeamPlayerIds(encounter, match, String(encounter.entryAId) === entryId ? "A" : "B").map((personId: string) =>
    knownRoster.find((member: any) => String(member.personId) === String(personId))?.name ?? personId,
  );
  return names.join(" / ") || "—";
}

function EpicTvTeamCard({ locale, category, encounter, scheduleRows }: { locale: Locale; category: any; encounter: any; scheduleRows: any[] }) {
  const score = teamEncounterScore(category, encounter);
  const defs = category.format?.encounter?.rubbers ?? [];
  const ordered = [...(encounter.matches ?? [])].sort((a:any,b:any)=>Number(a.rubberOrder)-Number(b.rubberOrder));
  const assignedCourt = String(scheduleRows[0]?.courtLabel??"");
  const onCourt = ordered.filter((row:any)=>String(row.courtLabel??"")===assignedCourt);
  const relevant = assignedCourt && onCourt.length ? onCourt : ordered;
  const active = relevant.find((row:any)=>["ready","in_progress"].includes(String(row.status))) ?? relevant.find((row:any)=>!["finished","skipped"].includes(String(row.status))) ?? relevant[relevant.length-1];
  const definition = defs.find((row:any)=>String(row.key)===String(active?.rubberKey));
  const first = [...scheduleRows].sort((a,b)=>Number(a.startAt)-Number(b.startAt))[0];
  return <article className="epic-tv-team-card">
    <header><span>{category.name} · {encounter.groupName ? `${tr(locale,"Grupo","Group")} ${encounter.groupName}` : encounter.roundLabel ?? encounter.stage}</span><b>{first?.courtLabel ?? active?.courtLabel ?? ""}</b></header>
    <div className="epic-tv-score"><strong>{encounter.sideA}</strong><b>{score.a}</b><em>—</em><b>{score.b}</b><strong>{encounter.sideB}</strong></div>
    {active ? <div className="epic-tv-rubber"><span>{rubberDisplayCode(definition ?? active)} · {definition?.label ?? active.rubberKey}</span><div><strong>{teamTvLineupNames(category,encounter,String(encounter.entryAId),String(active.rubberKey))}</strong><em>vs</em><strong>{teamTvLineupNames(category,encounter,String(encounter.entryBId),String(active.rubberKey))}</strong></div>{active.resultStatus ? <b>{active.scoreA ?? "—"} — {active.scoreB ?? "—"}</b> : <small>{tr(locale,"Rubber actual / próximo","Current / next rubber")}</small>}</div> : null}
    <div className="epic-tv-progress">{ordered.map((match:any)=>{const def=defs.find((row:any)=>String(row.key)===String(match.rubberKey));return <span className={match.status==="finished"?"done":match.status==="skipped"?"skip":["ready","in_progress"].includes(String(match.status))?"live":""} key={match.id}>{rubberDisplayCode(def ?? match)}{def?.play==="if_tied"?"*":""}</span>})}</div>
  </article>;
}

export function EpicTournamentDayTV({ snapshot, locale, embedded = false }: { snapshot: TournamentDayReformSnapshot; locale: Locale; embedded?: boolean }) {
  const [mode,setMode]=useState<"auto"|"general"|"category"|"courts">("auto");
  const [categoryId,setCategoryId]=useState("");
  const [court,setCourt]=useState("");
  const schedule=[...(snapshot.workspace.schedule.schedule as any[])].sort((a,b)=>Number(a.startAt)-Number(b.startAt));
  const categories=snapshot.workspace.core.categories as any[];
  const teamCategories=snapshot.team.categories as any[];
  const now=Math.floor(Date.now()/1000);

  const teamBlockCourts = new Map<string,Set<string>>();
  for (const row of schedule) {
    if (row.categoryEntryType !== "team") continue;
    const key = String(row.scheduleUnitId??row.encounterId??row.id);
    const courts = teamBlockCourts.get(key) ?? new Set<string>();
    courts.add(String(row.courtLabel??""));
    teamBlockCourts.set(key,courts);
  }
  const blockMap=new Map<string,any[]>();
  for(const row of schedule){
    const baseKey=String(row.scheduleUnitId??row.encounterId??row.id);
    const key=(teamBlockCourts.get(baseKey)?.size??0)>1 ? `${baseKey}:${row.courtLabel}` : baseKey;
    const list=blockMap.get(key)??[];
    list.push(row);
    blockMap.set(key,list);
  }

  let blocks=[...blockMap.entries()].map(([id,rows])=>({
    id,
    rows,
    first:[...rows].sort((a,b)=>Number(a.startAt)-Number(b.startAt))[0],
  }));

  if(mode==="category"&&categoryId){
    blocks=blocks.filter((block)=>String(block.first.categoryId)===categoryId);
  }

  if(mode==="courts"&&court){
    blocks=blocks.filter(
      (block)=>String(block.first.courtLabel).match(/\d+/)?.[0]===court,
    );
  }

  const activeBlocks=blocks.filter((block)=>
    block.rows.some((row)=>row.status!=="completed"&&row.status!=="cancelled")
  );

  const orderedActive=[...activeBlocks].sort(
    (a,b)=>Math.min(...a.rows.map((r)=>Number(r.startAt)))-Math.min(...b.rows.map((r)=>Number(r.startAt))),
  );
  const firstWaveStart=orderedActive.length
    ? Math.min(...orderedActive[0]!.rows.map((r)=>Number(r.startAt)))
    : null;
  const firstWaveStarted=firstWaveStart!==null&&firstWaveStart<=now;
  const current=firstWaveStarted
    ? orderedActive.filter(
        (block)=>Math.min(...block.rows.map((r)=>Number(r.startAt)))===firstWaveStart,
      )
    : [];
  const future=firstWaveStart===null
    ? []
    : orderedActive.filter(
        (block)=>Math.min(...block.rows.map((r)=>Number(r.startAt)))>(firstWaveStarted?firstWaveStart:0),
      );

  const display=mode==="auto"
    ? (current.length?current:future.slice(0,6))
    : orderedActive.slice(0,12);

  const standardStandings=(snapshot.workspace.standard.standings as any[]).map((standing:any)=>({
    kind:"standard",
    categoryId:String(standing.categoryId),
    categoryName:String(
      categories.find((category:any)=>String(category.id)===String(standing.categoryId))?.name??""
    ),
    ...standing,
  }));

  const teamStandings=teamCategories.flatMap((category:any)=>
    (category.standings??[]).map((standing:any)=>({
      kind:"team",
      categoryId:String(category.id),
      categoryName:category.name,
      ...standing,
    }))
  );

  const visibleStandings=[...standardStandings,...teamStandings].filter(
    (standing:any)=>{
      const categoryMatches =
        mode!=="category" ||
        !categoryId ||
        String(standing.categoryId)===categoryId;
      const started=(standing.rows??[]).some(
        (row:any)=>Number(row.played??0)>0
      );
      return categoryMatches && started;
    }
  );

  const standardFinished=(snapshot.workspace.standard.matches as any[])
    .filter((match:any)=>
      String(match.status)==="finished" &&
      match.entryAId &&
      match.entryBId
    )
    .map((match:any)=>{
      const sets=(Array.isArray(match.sets)?match.sets:[]).filter(
        (set:any)=>
          set?.scoreA!==null &&
          set?.scoreA!==undefined &&
          set?.scoreB!==null &&
          set?.scoreB!==undefined
      );

      return {
        id:`standard:${match.categoryId}:${match.encounterId}`,
        categoryId:String(match.categoryId),
        categoryName:String(
          match.categoryName ??
          categories.find((category:any)=>String(category.id)===String(match.categoryId))?.name ??
          ""
        ),
        roundLabel:String(match.roundLabel??match.stage??""),
        sideA:String(match.sideA??""),
        sideB:String(match.sideB??""),
        score:sets.length
          ? sets.map((set:any)=>`${set.scoreA}-${set.scoreB}`).join(" · ")
          : `${match.scoreA??"—"} — ${match.scoreB??"—"}`,
        startAt:Number(match.scheduleStart??0),
        courtLabel:String(match.courtLabel??""),
      };
    });

  const teamFinished=teamCategories.flatMap((category:any)=>
    (category.encounters??[])
      .filter((encounter:any)=>String(encounter.status)==="finished")
      .map((encounter:any)=>{
        const score=teamEncounterScore(category,encounter);
        const scheduled=(encounter.matches??[]).filter(
          (match:any)=>Number(match.scheduleStart??0)>0
        );

        return {
          id:`team:${category.id}:${encounter.id}`,
          categoryId:String(category.id),
          categoryName:String(category.name??""),
          roundLabel:String(encounter.roundLabel??encounter.stage??""),
          sideA:String(encounter.sideA??""),
          sideB:String(encounter.sideB??""),
          score:`${score.a} — ${score.b}`,
          startAt:scheduled.length
            ? Math.max(...scheduled.map((match:any)=>Number(match.scheduleStart)))
            : 0,
          courtLabel:String(scheduled[0]?.courtLabel??""),
        };
      })
  );

  let finishedResults=[...standardFinished,...teamFinished];

  if(mode==="category"&&categoryId){
    finishedResults=finishedResults.filter(
      (result)=>String(result.categoryId)===categoryId
    );
  }

  if(mode==="courts"&&court){
    finishedResults=finishedResults.filter(
      (result)=>String(result.courtLabel).match(/\d+/)?.[0]===court
    );
  }

  finishedResults=finishedResults
    .sort((a,b)=>Number(b.startAt)-Number(a.startAt))
    .slice(0,6);

  const standardBrackets=(snapshot.workspace.standard.competitions as any[])
    .map((competition:any)=>{
      const category=categories.find(
        (row:any)=>String(row.id)===String(competition.categoryId)
      );
      const encounters=(competition.encounters??[])
        .filter((encounter:any)=>String(encounter.stage)!=="group")
        .map((encounter:any)=>{
          const scheduled=schedule.find(
            (row:any)=>
              String(row.categoryId)===String(competition.categoryId) &&
              String(row.encounterId)===String(encounter.id)
          );
          const sets=(encounter.sets??[]).filter(
            (set:any)=>
              set?.scoreA!==null &&
              set?.scoreA!==undefined &&
              set?.scoreB!==null &&
              set?.scoreB!==undefined
          );
          return {
            id:String(encounter.id),
            roundNumber:Math.max(1,Number(encounter.roundNumber??1)),
            roundLabel:String(encounter.roundLabel??encounter.stage??""),
            sideA:String(encounter.entryA?.name??(encounter.status==="bye"?"BYE":"TBD")),
            sideB:String(encounter.entryB?.name??(encounter.status==="bye"?"BYE":"TBD")),
            status:String(encounter.status??"pending"),
            score:String(encounter.status)==="finished"
              ? (
                  sets.length
                    ? sets.map((set:any)=>`${set.scoreA}-${set.scoreB}`).join(" · ")
                    : `${encounter.scoreA??"—"} — ${encounter.scoreB??"—"}`
                )
              : null,
            schedule:scheduled??null,
          };
        });
      return {
        kind:"standard",
        categoryId:String(competition.categoryId),
        categoryName:String(category?.name??""),
        encounters,
      };
    });

  const teamBrackets=teamCategories.map((category:any)=>{
    const encounters=(category.encounters??[])
      .filter((encounter:any)=>String(encounter.stage)!=="group")
      .map((encounter:any)=>{
        const score=teamEncounterScore(category,encounter);
        const scheduled=schedule.find(
          (row:any)=>
            String(row.categoryId)===String(category.id) &&
            String(row.encounterId)===String(encounter.id)
        );
        return {
          id:String(encounter.id),
          roundNumber:Math.max(1,Number(encounter.roundNumber??1)),
          roundLabel:String(encounter.roundLabel??encounter.stage??""),
          sideA:String(encounter.sideA??"TBD"),
          sideB:String(encounter.sideB??"TBD"),
          status:String(encounter.status??"pending"),
          score:String(encounter.status)==="finished"
            ? `${score.a} — ${score.b}`
            : null,
          schedule:scheduled??null,
        };
      });
    return {
      kind:"team",
      categoryId:String(category.id),
      categoryName:String(category.name??""),
      encounters,
    };
  });

  let finalBrackets=[...standardBrackets,...teamBrackets]
    .filter((bracket:any)=>bracket.encounters.length>0);

  if(mode==="category"&&categoryId){
    finalBrackets=finalBrackets.filter(
      (bracket:any)=>String(bracket.categoryId)===categoryId
    );
  }

  // Only the dedicated ?view=tv screen uses Broadcast.
  // The embedded admin TV stays untouched; no engine/API/data changes.
  if (!embedded) {
    return <HuauBroadcastTV
      locale={locale}
      title={String(snapshot.workspace.core.tournament.name ?? "HUAU")}
      mode={mode}
      onModeChange={setMode}
      categoryId={categoryId}
      onCategoryChange={setCategoryId}
      court={court}
      onCourtChange={setCourt}
      categories={categories.map((category) => ({ id: String(category.id), name: String(category.name ?? "") }))}
      courtCount={Math.max(1, Number(snapshot.workspace.core.tournament.courtCount ?? 1))}
      blocks={display.map((block) => {
        const first = block.first;
        const teamCategory = first.categoryEntryType === "team"
          ? teamCategories.find((item) => String(item.id) === String(first.categoryId))
          : undefined;
        const encounter = teamCategory?.encounters?.find((item: any) => String(item.id) === String(first.encounterId));
        const teamScore = teamCategory && encounter ? teamEncounterScore(teamCategory, encounter) : null;
        const allRubbers = [...(encounter?.matches ?? [])].sort((a: any, b: any) => Number(a.rubberOrder) - Number(b.rubberOrder));
        const onCourt = allRubbers.filter((row:any)=>String(row.courtLabel??"")===String(first.courtLabel??""));
        const orderedRubbers = onCourt.length ? onCourt : allRubbers;
        const activeRubber = orderedRubbers.find((row: any) => ["ready", "in_progress"].includes(String(row.status)))
          ?? orderedRubbers.find((row: any) => !["finished", "skipped"].includes(String(row.status)))
          ?? orderedRubbers[orderedRubbers.length - 1];
        const rubberDef = (teamCategory?.format?.encounter?.rubbers ?? []).find((row: any) => String(row.key) === String(activeRubber?.rubberKey));
        return {
          id: String(block.id),
          categoryId: String(first.categoryId ?? ""),
          categoryName: String(first.categoryName ?? teamCategory?.name ?? ""),
          courtLabel: String(first.courtLabel ?? ""),
          startAt: Number(first.startAt ?? 0),
          roundLabel: String(first.roundLabel ?? first.stage ?? ""),
          sideA: String(first.sideA ?? encounter?.sideA ?? ""),
          sideB: String(first.sideB ?? encounter?.sideB ?? ""),
          score: teamScore && (encounter?.status === "finished" || encounter?.status === "in_progress")
            ? `${teamScore.a} — ${teamScore.b}` : null,
          teamDetail: teamCategory && encounter && activeRubber ? {
            label: String(rubberDef?.label ?? activeRubber.rubberKey ?? ""),
            lineupA: teamTvLineupNames(teamCategory, encounter, String(encounter.entryAId), String(activeRubber.rubberKey)),
            lineupB: teamTvLineupNames(teamCategory, encounter, String(encounter.entryBId), String(activeRubber.rubberKey)),
            score: activeRubber.resultStatus ? `${activeRubber.scoreA ?? "—"} — ${activeRubber.scoreB ?? "—"}` : null,
          } : null,
        };
      })}
      standings={visibleStandings}
      brackets={finalBrackets}
      results={finishedResults}
    />;
  }

  return (
    <section className={`epic-tv ${embedded?"embedded":""}`}>
      <header className="epic-tv-header">
        <div className="epic-tv-brand">
          <img src="/huau-logo.png" alt="HUAU"/>
          <div>
            <span className="eyebrow">HUAU LIVE · LOCAL · 0 D1</span>
            <h1>{snapshot.workspace.core.tournament.name}</h1>
          </div>
        </div>
        <span className="epic-live-dot">● LIVE</span>
      </header>

      <div className="epic-tv-controls">
        <button className={mode==="auto"?"active":""} onClick={()=>setMode("auto")}>auto</button>
        <button className={mode==="general"?"active":""} onClick={()=>setMode("general")}>general</button>
        <button className={mode==="category"?"active":""} onClick={()=>setMode("category")}>category</button>
        <button className={mode==="courts"?"active":""} onClick={()=>setMode("courts")}>courts</button>

        {mode==="category"?(
          <select value={categoryId} onChange={(e)=>setCategoryId(e.target.value)}>
            <option value="">{tr(locale,"Todas","All")}</option>
            {categories.map((category)=>
              <option key={category.id} value={category.id}>{category.name}</option>
            )}
          </select>
        ):null}

        {mode==="courts"?(
          <select value={court} onChange={(e)=>setCourt(e.target.value)}>
            <option value="">{tr(locale,"Todas","All")}</option>
            {Array.from(
              {length:Math.max(1,Number(snapshot.workspace.core.tournament.courtCount??1))},
              (_,index)=>
                <option key={index+1} value={String(index+1)}>Cancha {index+1}</option>
            )}
          </select>
        ):null}
      </div>

      <div className="epic-tv-layout">
        <main>
          <div className="epic-tv-section-title">
            <span>
              {current.length
                ? tr(locale,"AHORA","NOW")
                : tr(locale,"AHORA / PRÓXIMOS","NOW / NEXT")}
            </span>
            <b>{display.length}</b>
          </div>

          <div className="epic-tv-cards">
            {display.map((block)=>{
              const first=block.first;

              if(first.categoryEntryType==="team"){
                const category=teamCategories.find(
                  (row)=>String(row.id)===String(first.categoryId)
                );
                const encounter=category?.encounters?.find(
                  (row:any)=>String(row.id)===String(first.encounterId)
                );

                if(category&&encounter){
                  return (
                    <EpicTvTeamCard
                      key={block.id}
                      locale={locale}
                      category={category}
                      encounter={encounter}
                      scheduleRows={block.rows}
                    />
                  );
                }
              }

              return (
                <article className="epic-tv-standard-card" key={block.id}>
                  <header>
                    <span>{first.categoryName}</span>
                    <b>{first.courtLabel}</b>
                  </header>
                  <div>
                    <strong>{first.sideA||first.roundLabel||first.categoryName}</strong>
                    {first.sideB
                      ? <><em>vs</em><strong>{first.sideB}</strong></>
                      : null}
                  </div>
                  <small>
                    {new Date(toMs(Number(first.startAt))).toLocaleTimeString(
                      [],
                      {hour:"2-digit",minute:"2-digit"}
                    )} · {first.roundLabel??first.stage}
                  </small>
                </article>
              );
            })}
          </div>

          {finalBrackets.length ? (
            <section className="epic-tv-brackets">
              <div className="epic-tv-section-title">
                <span>{tr(locale,"FASE FINAL","FINAL BRACKET")}</span>
                <b>{finalBrackets.length}</b>
              </div>

              {finalBrackets.map((bracket:any)=>{
                const rounds=[
                  ...new Set<number>(
                    bracket.encounters.map(
                      (encounter:any)=>Number(encounter.roundNumber??1)
                    )
                  )
                ].sort((a,b)=>a-b);

                return (
                  <article
                    className="epic-tv-bracket-category"
                    key={`${bracket.kind}:${bracket.categoryId}`}
                  >
                    <header>
                      <strong>{bracket.categoryName}</strong>
                      <span>
                        {bracket.kind==="team"
                          ? "TEAM"
                          : tr(locale,"CUADRO","BRACKET")}
                      </span>
                    </header>

                    <div className="epic-tv-bracket-grid">
                      {rounds.map((round:number)=>{
                        const matches=bracket.encounters.filter(
                          (encounter:any)=>
                            Number(encounter.roundNumber??1)===round
                        );

                        return (
                          <section
                            className="epic-tv-bracket-round"
                            key={`${bracket.categoryId}:round:${round}`}
                          >
                            <h4>
                              {matches.length===1
                                ? matches[0]?.roundLabel
                                : `${tr(locale,"Ronda","Round")} ${round}`}
                            </h4>

                            <div>
                              {matches.map((encounter:any)=>(
                                <article
                                  className={`epic-tv-bracket-match status-${encounter.status}`}
                                  key={encounter.id}
                                >
                                  <small>{encounter.roundLabel}</small>

                                  <div className="epic-tv-bracket-player">
                                    <strong>{encounter.sideA}</strong>
                                  </div>

                                  <div className="epic-tv-bracket-player">
                                    <strong>{encounter.sideB}</strong>
                                  </div>

                                  {encounter.score ? (
                                    <b className="epic-tv-bracket-score">
                                      {encounter.score}
                                    </b>
                                  ) : null}

                                  <span>
                                    {encounter.schedule
                                      ? `${new Date(
                                          toMs(Number(encounter.schedule.startAt))
                                        ).toLocaleTimeString(
                                          [],
                                          {hour:"2-digit",minute:"2-digit"}
                                        )} · ${encounter.schedule.courtLabel??""}`
                                      : tr(locale,"Sin horario","Unscheduled")}
                                  </span>
                                </article>
                              ))}
                            </div>
                          </section>
                        );
                      })}
                    </div>
                  </article>
                );
              })}
            </section>
          ):null}

          {finishedResults.length ? (
            <section className="epic-tv-history">
              <div className="epic-tv-section-title">
                <span>{tr(locale,"ÚLTIMOS RESULTADOS","LATEST RESULTS")}</span>
                <b>{finishedResults.length}</b>
              </div>

              <div className="epic-tv-cards epic-tv-history-cards">
                {finishedResults.map((result)=>(
                  <article className="epic-tv-standard-card" key={result.id}>
                    <header>
                      <span>{result.categoryName} · {result.roundLabel}</span>
                      <b>{result.courtLabel}</b>
                    </header>

                    <div>
                      <strong>{result.sideA}</strong>
                      <em>{result.score}</em>
                      <strong>{result.sideB}</strong>
                    </div>

                    <small>
                      {result.startAt
                        ? new Date(toMs(Number(result.startAt))).toLocaleTimeString(
                            [],
                            {hour:"2-digit",minute:"2-digit"}
                          )
                        : "—"}
                    </small>
                  </article>
                ))}
              </div>
            </section>
          ):null}
        </main>

        <aside>
          <div className="epic-tv-section-title">
            <span>{tr(locale,"TABLAS","STANDINGS")}</span>
          </div>

          {visibleStandings.length ? (
            <div className="epic-tv-standings">
              {visibleStandings.map((standing:any)=>(
                <section key={`${standing.kind}:${standing.categoryId}:${standing.groupId}`}>
                  <h3>{standing.categoryName} · {standing.groupName}</h3>

                  {(standing.rows??[]).slice(0,8).map((row:any,index:number)=>(
                    <div key={row.entryId}>
                      <b>{row.position??index+1}</b>

                      <strong>
                        {standing.kind==="team"
                          ? row.entryName
                          : row.name}
                      </strong>

                      <span>
                        {standing.kind==="team"
                          ? `${row.played} PJ · ${row.wins} PG · ${row.losses} PP · ${row.standingPoints} PTS`
                          : `${row.played} PJ · ${row.wins} PG · ${row.losses} PP · ${Number(row.diff??0)>=0?"+":""}${row.diff??0}`}
                      </span>
                    </div>
                  ))}
                </section>
              ))}
            </div>
          ):(
            <p className="epic-tv-empty">
              {tr(
                locale,
                "Las tablas aparecerán cuando exista una competencia de grupos.",
                "Standings will appear when a group competition exists."
              )}
            </p>
          )}
        </aside>
      </div>
    </section>
  );
}

type HumanError = { title: string; lines: string[] };

function humanError(locale: Locale, raw: string): HumanError {
  const text = String(raw || "").trim();
  const codes = text.split(",").map((item)=>item.trim()).filter(Boolean);
  const lineupMap: Record<string,[string,string]> = {
    LINEUP_GENDER_MALE:["Dobles/Singles masculino debe usar únicamente jugadores M.","Male doubles/singles must use M players only."],
    LINEUP_GENDER_FEMALE:["Dobles/Singles femenino debe usar únicamente jugadoras F.","Female doubles/singles must use F players only."],
    LINEUP_GENDER_MIXED:["El dobles mixto necesita una persona M y una F.","Mixed doubles requires one M and one F player."],
    LINEUP_SIZE_INVALID:["Revisá la cantidad de jugadores seleccionados en cada rubber.","Check the number of selected players in each rubber."],
    LINEUP_PLAYER_NOT_IN_ROSTER:["Hay un jugador seleccionado que ya no pertenece al roster.","A selected player is no longer on the roster."],
  };
  if (codes.some((code)=>lineupMap[code])) {
    return { title: tr(locale,"No se puede bloquear la alineación","Lineup cannot be locked"), lines:[...new Set(codes.map((code)=>lineupMap[code]?tr(locale,lineupMap[code][0],lineupMap[code][1]):tr(locale,"Revisá la alineación seleccionada.","Review the selected lineup.")))] };
  }
  if (text.includes("TEAM_ROSTER_PERSON_ALREADY_ASSIGNED")) return {title:tr(locale,"Jugador ya asignado","Player already assigned"),lines:[tr(locale,"Ese jugador ya pertenece a otro equipo de la misma categoría.","That player already belongs to another team in this category.")]};
  if (text.includes("TEAM_ROSTER_AFTER_RESULTS")) return {title:tr(locale,"Roster protegido","Roster protected"),lines:[tr(locale,"La categoría ya comenzó. Solo se permiten cambios futuros cuando el formato habilita suplentes; los resultados históricos nunca se reescriben.","The category has started. Future-only roster changes require substitutes to be enabled; historical results are never rewritten.")]};
  if (text.includes("TEAM_ROSTER_INVALID")) return {title:tr(locale,"Roster inválido","Invalid roster"),lines:[tr(locale,"Revisá cantidad de jugadores, composición M/F y capitán requerido.","Check roster size, M/F composition and required captain.")]};
  if (text.includes("SCHEDULE_MANUAL_MOVE_CONFLICT")||text.includes("SCHEDULE_LOCK_CONFLICT")) return {title:tr(locale,"Ese movimiento genera un conflicto","That move creates a conflict"),lines:[tr(locale,"Revisá cancha, horario, descanso mínimo o una restricción bloqueada.","Check court, time, minimum rest or a locked restriction.")]};
  if (text.includes("STANDARD_FORMAT_AFTER_RESULTS")||text.includes("TEAM_FORMAT_AFTER_RESULTS")||text.includes("STRUCTURE_AFTER_RESULTS")) return {title:tr(locale,"La competencia ya comenzó","Competition already started"),lines:[tr(locale,"El formato estructural no se puede reconstruir después de cargar resultados. Corregí resultados o usá recuperación si realmente necesitás volver atrás.","The structural format cannot be rebuilt after results have been entered. Correct results or use recovery if you truly need to roll back.")]};
  if (text.includes("DAY_CATEGORY_REMOVE_HAS_RESULTS")||text.includes("DAY_CATEGORY_ASSIGN_HAS_RESULTS")||text.includes("DAY_TEAM_DELETE_HAS_RESULTS")||text.includes("STANDARD_FIRST_ROUND_EDIT_AFTER_RESULTS")) return {title:tr(locale,"Cambio protegido","Protected change"),lines:[tr(locale,"Ese cambio afectaría una competencia que ya tiene resultados y HUAU no los reescribe ni los borra silenciosamente.","That change would affect a competition with existing results and HUAU never silently rewrites or deletes them.")]};
  if (text.includes("QA_FIXTURE_PUBLISH_BLOCKED")) return {title:tr(locale,"QA protegido","Protected QA"),lines:[tr(locale,"Esta fecha ficticia vive únicamente en la copia local y no puede publicarse ni sincronizarse con el torneo real. Restaurá una copia real cuando termines el QA.","This simulated event lives only in the local copy and cannot be published or synced with the real tournament. Restore a real copy when QA is complete.")]};
  if (text.includes("PUBLIC_MODEL")) return {title:tr(locale,"No se pudo publicar","Could not publish"),lines:[tr(locale,"La información pública no pasó la validación de seguridad. La copia local sigue intacta.","Public information failed the safety validation. The local copy remains intact.")]};
  return {title:tr(locale,"No se pudo completar la acción","Action could not be completed"),lines:[text.replaceAll("_"," ").toLowerCase().replace(/^./,(letter)=>letter.toUpperCase())]};
}

export function EpicErrorModal({ locale, error, onClose }: { locale: Locale; error: string; onClose: () => void }) {
  if (!error) return null;
  const message = humanError(locale,error);
  return <div className="epic-modal-backdrop" role="presentation" onMouseDown={(event)=>{if(event.target===event.currentTarget)onClose()}}><section className="epic-error-modal" role="dialog" aria-modal="true" aria-labelledby="epic-error-title"><button className="epic-modal-close" onClick={onClose} aria-label={tr(locale,"Cerrar","Close")}>×</button><div className="epic-error-icon">×</div><h2 id="epic-error-title">{message.title}</h2><div className="epic-error-lines">{message.lines.map((line,index)=><p key={`${line}-${index}`}>{line}</p>)}</div><button className="light" onClick={onClose}>{tr(locale,"Corregir","Fix it")}</button></section></div>;
}

export function EpicPublicLinkCard({
  locale,
  snapshot,
  busy = false,
  onToggleLanding,
}: {
  locale: Locale;
  snapshot: TournamentDayReformSnapshot;
  busy?: boolean;
  onToggleLanding?: (enabled: boolean) => Promise<void>;
}) {
  const [copied,setCopied]=useState(false);
  const tournament=snapshot.workspace.core.tournament as any;
  const slug=String(tournament.slug??"").trim();
  const dirty=ensureDayLocalMeta(snapshot).publicDirty;
  const promoted=Boolean(tournament.publicLive);
  if(!slug)return null;
  const url=`${window.location.origin}/tournaments/${encodeURIComponent(slug)}/live`;
  const copy=async()=>{await navigator.clipboard.writeText(url);setCopied(true);window.setTimeout(()=>setCopied(false),1800)};
  return <article className="panel epic-public-link">
    <div>
      <div className="eyebrow">{tr(locale,"PÁGINA PÚBLICA","PUBLIC PAGE")}</div>
      <h2>{tr(locale,"Compartir torneo","Share tournament")}</h2>
      <p className="muted">{tr(locale,"Publicar el seguimiento Live y promocionarlo en la portada son decisiones separadas.","Publishing Live tracking and promoting it on the home page are separate decisions.")}</p>
    </div>
    <div className="epic-public-url">
      <code>{url}</code>
      <div>
        <button className="ghost" onClick={()=>void copy()}>{copied?tr(locale,"Copiado ✓","Copied ✓"):tr(locale,"Copiar enlace","Copy link")}</button>
        <button className="light" onClick={()=>window.open(url,"_blank","noopener")}>{tr(locale,"Abrir página pública","Open public page")} ↗</button>
      </div>
    </div>
    <div className="toggle-row">
      <span>{tr(locale,"Mostrar Live en portada","Show Live on home")}</span>
      <button
        type="button"
        className={promoted?"light small":"ghost small"}
        disabled={busy || !onToggleLanding}
        onClick={()=>void onToggleLanding?.(!promoted)}
      >{busy?"…":promoted?"ON":"OFF"}</button>
    </div>
    <small>{promoted
      ? tr(locale,"La franja Live de huau.app puede mostrar este torneo cuando haya información pública publicada.","The huau.app Live ticker may show this tournament when public information is published.")
      : tr(locale,"Este torneo NO aparece en la franja Live de la portada.","This tournament does NOT appear in the home-page Live ticker.")
    }</small>
    <small>{dirty.lastStructurePublishedAt?tr(locale,"Estructura pública disponible.","Public structure available."):tr(locale,"Publicá información para habilitar la página.","Publish structure to enable the page.")}</small>
    {!onToggleLanding ? <small>{tr(locale,"La promoción en portada se controla desde Administración.","Home-page promotion is controlled from Administration.")}</small> : null}
  </article>;
}

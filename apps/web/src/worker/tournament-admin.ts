import { isValidCategoryDuprMax, categoryDuprMode } from "../CategoryDuprPolicy";
import { normalizeAdminDuprId, MANUAL_DUPR_CONFLICT_SQL } from "../AdminProfileSafety";
import { isAdminDuprRating } from "../AdminDuprRating";
import { saveTournamentProfileRatings } from "./participant-ratings";
import { syncManualProfileCharge } from "./payments";
import { blocksLegacyPair, LEGACY_PAIR_UNREFERENCED_SQL } from "../PairEntryIntegrity";
import {
  advanceLiveDraw,
  balancedGroupSizes,
  buildCompetitionFromGroups,
  buildLegacyFormatOptions,
  calculateGroupStandings,
  createLiveDrawState,
  crossGroupStatsForEntry,
  distributeEntriesIntoGroups,
  distributeEntriesRandomly,
  distributeEntriesSnake,
  generateFinalPhase,
  groupsFromEntryIds,
  importLegacyTournamentState,
  generateTournamentSchedule,
  normalizeStandardFormat,
  normalizeStandardScoringMode,
  standardScoringModeFor,
  parseTeamFormat,
  tournamentSetupChecklist,
  withEncounterResult,
  type Competition,
  type CompetitionEncounter,
  type EncounterResultInput,
  type LegacySeedingMethod,
  type LiveDrawState,
  type ScheduleCategory,
  type StandardCompetitionFormat,
  type TeamFormat,
  type TournamentEntry,
  type TournamentGroup,
  type TournamentPersistenceBundle,
} from "@huau/core";
import {
  cleanupDeletedTournamentPublicArtifacts,
  setTournamentLandingPromotion,
} from "./tournament-day-public";

type CurrentUser = { id: string; name: string; email: string };
type AccessHelpers = {
  requireUser: (request: Request, env: Env) => Promise<CurrentUser | null>;
  isOrgAdmin: (userId: string, organizationId: string, env: Env, request?: Request) => Promise<boolean>;
};

type CategoryRow = {
  id: string;
  tournamentId: string;
  name: string;
  entryType: "individual" | "pair" | "team";
  competitionGender: "male" | "female" | "mixed" | "open" | null;
  minAge: number | null;
  maxAge: number | null;
  duprMax?: number | null;
  maxEntries: number | null;
  registrationStatus: "closed" | "open" | "waitlist_only";
  priceScope: "free" | "per_entry" | "per_person";
  priceMinor: number | null;
  currency: string | null;
  scheduledDate: string | null;
  sortOrder: number;
  structureLocked: number;
  formatVersionId: string | null;
};

type TournamentRow = {
  id: string;
  organizerOrganizationId: string;
  name: string;
  slug: string;
  sport: "pickleball" | "padel" | "tennis";
  status: string;
  visibility: string;
  startAt: number;
  endAt: number | null;
  timezone: string;
  courtCount: number;
  publicParticipants: number;
  publicLive: number;
  structureLocked: number;
  publishedRevision: number;
  workingRevision: number;
};

type SqlValue = string | number | null;
type SqlRow = Record<string, SqlValue>;

type CategorySnapshotPayload = {
  snapshotVersion?: number;
  category: SqlRow;
  entries?: SqlRow[];
  entryMembers?: SqlRow[];
  playerProfiles?: SqlRow[];
  playerCategories?: SqlRow[];
  drawSessions?: SqlRow[];
  formatVersions: SqlRow[];
  competitions: SqlRow[];
  groups: SqlRow[];
  groupEntries: SqlRow[];
  encounters: SqlRow[];
  matches: SqlRow[];
  matchResults: SqlRow[];
  matchSets: SqlRow[];
  scheduleItems: SqlRow[];
  teamLineups?: SqlRow[];
  teamLineupAssignments?: SqlRow[];
  matchSideMembers?: SqlRow[];
  registrations?: SqlRow[];
  entryInvitations?: SqlRow[];
  registrationMatchInvitations?: SqlRow[];
  registrationAdjustments?: SqlRow[];
};

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...init.headers,
    },
  });

const readJson = async <T>(request: Request): Promise<T> => (await request.json()) as T;
const uuid = () => crypto.randomUUID();
const unixNow = () => Math.floor(Date.now() / 1000);
const asBool = (value: unknown) => (value ? 1 : 0);
const publicLandingSnapshotKey = "public/landing.json";
const publicTournamentSnapshotKey = (slug: string) => `public/tournaments/${slug}/core.json`;
const tournamentCommunityLinkKey = (slug: string) => `public/tournaments/${slug}/community-link.json`;
const DEFAULT_COMMUNITY_LINK_TITLE = "¿No tenés equipo o te faltan jugadores para completar?";

async function invalidatePublicLandingSnapshot(env: Env) {
  await env.HUAU_ASSETS.delete(publicLandingSnapshotKey).catch(() => undefined);
}

async function invalidatePublicTournamentSnapshot(env: Env, slug: string) {
  await env.HUAU_ASSETS.delete(publicTournamentSnapshotKey(slug)).catch(() => undefined);
}

async function invalidatePublicCatalogState(env: Env, slug: string) {
  await Promise.all([
    invalidatePublicLandingSnapshot(env),
    invalidatePublicTournamentSnapshot(env, slug),
  ]);
}

function slugify(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function dateFromUnix(value: number): string {
  const ms = value < 10_000_000_000 ? value * 1000 : value;
  return new Date(ms).toISOString().slice(0, 10);
}

function unixFromLocal(date: string, time = "00:00", timezone = "America/Montevideo"): number {
  const suffix = timezone === "America/Montevideo" ? "-03:00" : "Z";
  return Math.floor(Date.parse(`${date}T${time}:00${suffix}`) / 1000);
}

async function runBatches(db: D1Database, statements: D1PreparedStatement[]) {
  for (let index = 0; index < statements.length; index += 70) {
    await db.batch(statements.slice(index, index + 70));
  }
}

async function tournamentForAccess(
  tournamentId: string,
  request: Request,
  env: Env,
  access: AccessHelpers,
): Promise<{ user: CurrentUser; tournament: TournamentRow } | Response> {
  const [user, tournament] = await Promise.all([
    access.requireUser(request, env),
    env.HUAU_DB.prepare(
      `SELECT id, organizer_organization_id as organizerOrganizationId, name, slug, sport, status, visibility,
              start_at as startAt, end_at as endAt, timezone, court_count as courtCount,
              public_participants as publicParticipants, public_live as publicLive,
              structure_locked as structureLocked, published_revision as publishedRevision,
              working_revision as workingRevision
         FROM tournaments WHERE id=?`,
    )
      .bind(tournamentId)
      .first<TournamentRow>(),
  ]);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  if (!tournament) return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });
  if (!(await access.isOrgAdmin(user.id, tournament.organizerOrganizationId, env, request))) {
    return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
  }
  return { user, tournament };
}

async function categoryForAccess(
  categoryId: string,
  request: Request,
  env: Env,
  access: AccessHelpers,
): Promise<{ user: CurrentUser; tournament: TournamentRow; category: CategoryRow } | Response> {
  const [user, row] = await Promise.all([
    access.requireUser(request, env),
    env.HUAU_DB.prepare(
      `SELECT tc.id, tc.tournament_id as tournamentId, tc.name, tc.entry_type as entryType,
              tc.competition_gender as competitionGender, tc.min_age as minAge, tc.max_age as maxAge, tc.dupr_max as duprMax,
              tc.max_entries as maxEntries, tc.registration_status as registrationStatus,
              tc.price_scope as priceScope, tc.price_minor as priceMinor, tc.currency,
              tc.scheduled_date as scheduledDate, tc.sort_order as sortOrder,
              tc.structure_locked as structureLocked, tc.format_version_id as formatVersionId,
              t.organizer_organization_id as tournamentOrganizerOrganizationId,
              t.name as tournamentName, t.slug as tournamentSlug, t.sport as tournamentSport,
              t.status as tournamentStatus, t.visibility as tournamentVisibility,
              t.start_at as tournamentStartAt, t.end_at as tournamentEndAt,
              t.timezone as tournamentTimezone, t.court_count as tournamentCourtCount,
              t.public_participants as tournamentPublicParticipants, t.public_live as tournamentPublicLive,
              t.structure_locked as tournamentStructureLocked, t.published_revision as tournamentPublishedRevision,
              t.working_revision as tournamentWorkingRevision
         FROM tournament_categories tc JOIN tournaments t ON t.id=tc.tournament_id
        WHERE tc.id=?`,
    )
      .bind(categoryId)
      .first<CategoryRow & {
        tournamentOrganizerOrganizationId: string;
        tournamentName: string;
        tournamentSlug: string;
        tournamentSport: TournamentRow["sport"];
        tournamentStatus: string;
        tournamentVisibility: string;
        tournamentStartAt: number;
        tournamentEndAt: number | null;
        tournamentTimezone: string;
        tournamentCourtCount: number;
        tournamentPublicParticipants: number;
        tournamentPublicLive: number;
        tournamentStructureLocked: number;
        tournamentPublishedRevision: number;
        tournamentWorkingRevision: number;
      }>(),
  ]);
  if (!row) return json({ ok: false, code: "CATEGORY_NOT_FOUND" }, { status: 404 });
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  if (!(await access.isOrgAdmin(user.id, row.tournamentOrganizerOrganizationId, env, request))) {
    return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
  }
  const tournament: TournamentRow = {
    id: row.tournamentId,
    organizerOrganizationId: row.tournamentOrganizerOrganizationId,
    name: row.tournamentName,
    slug: row.tournamentSlug,
    sport: row.tournamentSport,
    status: row.tournamentStatus,
    visibility: row.tournamentVisibility,
    startAt: row.tournamentStartAt,
    endAt: row.tournamentEndAt,
    timezone: row.tournamentTimezone,
    courtCount: row.tournamentCourtCount,
    publicParticipants: row.tournamentPublicParticipants,
    publicLive: row.tournamentPublicLive,
    structureLocked: row.tournamentStructureLocked,
    publishedRevision: row.tournamentPublishedRevision,
    workingRevision: row.tournamentWorkingRevision,
  };
  const category: CategoryRow = row;
  return { user, tournament, category };
}

type TournamentSettingsRow = {
  tournamentId: string;
  club: string;
  city: string;
  location: string;
  description: string;
  contact: string;
  regulationsText: string;
  regulationsVersion: number;
  duprRequired: number;
  duprMax: number | null;
  duprAsOfDate: string | null;
  allowNoDupr: number;
  dailyStart: string;
  dailyEnd: string;
  defaultMatchMinutes: number;
  paymentType: "per_category" | "base_plus_extra" | "free";
  entryFeeMinor: number | null;
  baseFeeMinor: number | null;
  extraCategoryFeeMinor: number | null;
  registrationCloseAt: number | null;
  maxCategoriesPerPlayer: number | null;
  teamIndividualFeeMinor: number | null;
  teamFullFeeMinor: number | null;
  teamAdditionalParticipationMode: "full" | "extra" | "free";
  teamAdditionalFeeMinor: number | null;
  allowTeamAgeDivisionOverlap: number;
  minimumGroup: number;
  preferredGroup: number;
  maximumGroup: number;
  suggestedQualifiersPerGroup: number;
  seedingMethod: LegacySeedingMethod;
  minimumRestSlots: number;
};

type PlayerProfileRow = {
  id: string;
  tournamentId: string;
  organizationPersonId: string | null;
  userId: string | null;
  displayName: string;
  club: string;
  contact: string;
  duprSingles: number;
  duprDoubles: number;
  duprId?: string | null;
  accountEmail?: string | null;
  phone?: string | null;
  paymentStatus: "pending" | "paid";
  playerStatus: "pending" | "confirmed";
  sportGender: "male" | "female" | "unspecified";
  notes: string;
  sortOrder: number;
};

type PlayerAssignmentRow = {
  playerProfileId: string;
  categoryId: string;
  partnerProfileId: string | null;
};

async function ensureTournamentSettings(env: Env, tournamentId: string) {
  await env.HUAU_DB.prepare(
    `INSERT OR IGNORE INTO tournament_settings
     (tournament_id,club,city,location,description,contact,daily_start,daily_end,default_match_minutes,payment_type,
      entry_fee_minor,base_fee_minor,extra_category_fee_minor,registration_close_at,minimum_group,preferred_group,maximum_group,
      suggested_qualifiers_per_group,seeding_method,minimum_rest_slots,updated_at)
     VALUES (?,'','Piriápolis','','','','09:00','20:00',30,'per_category',NULL,NULL,NULL,NULL,3,4,4,2,'snake',1,?)`,
  ).bind(tournamentId, unixNow()).run();
}

async function readTournamentSettings(env: Env, tournamentId: string): Promise<TournamentSettingsRow> {
  const row = await env.HUAU_DB.prepare(
    `SELECT tournament_id as tournamentId,club,city,location,description,contact,COALESCE(regulations_text,'') as regulationsText,COALESCE(regulations_version,0) as regulationsVersion,COALESCE(dupr_required,0) as duprRequired,dupr_max as duprMax,dupr_as_of_date as duprAsOfDate,COALESCE(allow_no_dupr,0) as allowNoDupr,daily_start as dailyStart,daily_end as dailyEnd,
            default_match_minutes as defaultMatchMinutes,payment_type as paymentType,entry_fee_minor as entryFeeMinor,
            base_fee_minor as baseFeeMinor,extra_category_fee_minor as extraCategoryFeeMinor,registration_close_at as registrationCloseAt,
            max_categories_per_player as maxCategoriesPerPlayer,team_individual_fee_minor as teamIndividualFeeMinor,team_full_fee_minor as teamFullFeeMinor,
            COALESCE(team_additional_participation_mode,'full') as teamAdditionalParticipationMode,team_additional_fee_minor as teamAdditionalFeeMinor,
            COALESCE(allow_team_age_division_overlap,1) as allowTeamAgeDivisionOverlap,minimum_group as minimumGroup,preferred_group as preferredGroup,maximum_group as maximumGroup,
            suggested_qualifiers_per_group as suggestedQualifiersPerGroup,seeding_method as seedingMethod,
            minimum_rest_slots as minimumRestSlots
       FROM tournament_settings WHERE tournament_id=?`,
  ).bind(tournamentId).first<TournamentSettingsRow>();
  return row ?? {
    tournamentId,
    club: "",
    city: "Piriápolis",
    location: "",
    description: "",
    contact: "",
    regulationsText: "",
    regulationsVersion: 0,
    duprRequired: 0,
    duprMax: null,
    duprAsOfDate: null,
    allowNoDupr: 0,
    dailyStart: "09:00",
    dailyEnd: "20:00",
    defaultMatchMinutes: 30,
    paymentType: "per_category",
    entryFeeMinor: null,
    baseFeeMinor: null,
    extraCategoryFeeMinor: null,
    registrationCloseAt: null,
    maxCategoriesPerPlayer: null,
    teamIndividualFeeMinor: null,
    teamFullFeeMinor: null,
    teamAdditionalParticipationMode: "full",
    teamAdditionalFeeMinor: null,
    allowTeamAgeDivisionOverlap: 1,
    minimumGroup: 3,
    preferredGroup: 4,
    maximumGroup: 4,
    suggestedQualifiersPerGroup: 2,
    seedingMethod: "snake",
    minimumRestSlots: 1,
  };
}

function splitDisplayName(value: string) {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  const firstName = parts.shift() || value.trim() || "Jugador";
  return { firstName, lastName: parts.join(" ") };
}

async function loadPlayerAssignments(env: Env, tournamentId: string): Promise<PlayerAssignmentRow[]> {
  const rows = await env.HUAU_DB.prepare(
    `SELECT pc.player_profile_id as playerProfileId,pc.category_id as categoryId,pc.partner_profile_id as partnerProfileId
       FROM tournament_player_categories pc JOIN tournament_player_profiles p ON p.id=pc.player_profile_id
      WHERE p.tournament_id=? ORDER BY p.sort_order,pc.category_id`,
  ).bind(tournamentId).all<PlayerAssignmentRow>();
  return rows.results;
}

async function loadPlayerProfile(env: Env, profileId: string): Promise<PlayerProfileRow | null> {
  return env.HUAU_DB.prepare(
    `SELECT p.id,p.tournament_id as tournamentId,p.organization_person_id as organizationPersonId,op.user_id as userId,p.display_name as displayName,p.club,p.contact,
            p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles,p.payment_status as paymentStatus,p.player_status as playerStatus,
            COALESCE(op.sport_gender,'unspecified') as sportGender,p.notes,p.sort_order as sortOrder
       FROM tournament_player_profiles p LEFT JOIN organization_people op ON op.id=p.organization_person_id WHERE p.id=?`,
  ).bind(profileId).first<PlayerProfileRow>();
}

async function invalidateCategoryCompetition(env: Env, categoryId: string) {
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=?`).bind(categoryId),
    env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id=?`).bind(categoryId),
    env.HUAU_DB.prepare(`DELETE FROM tournament_draw_sessions WHERE category_id=?`).bind(categoryId),
    env.HUAU_DB.prepare(`UPDATE tournament_categories SET structure_locked=0,updated_at=?,version=version+1 WHERE id=?`).bind(unixNow(), categoryId),
  ]);
}

async function syncDerivedEntriesForCategory(env: Env, categoryId: string, userId: string) {
  const category = await env.HUAU_DB.prepare(
    `SELECT id,entry_type as entryType FROM tournament_categories WHERE id=?`,
  ).bind(categoryId).first<{ id: string; entryType: "individual" | "pair" | "team" }>();
  if (!category || category.entryType === "team") return;
  const onlinePeople = category.entryType === "individual"
    ? await env.HUAU_DB.prepare(
      `SELECT DISTINCT em.organization_person_id as personId
         FROM tournament_entries e
         JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
        WHERE e.category_id=?
          AND e.entry_type='individual'
          AND e.source_kind='online_registration'
          AND e.status NOT IN ('withdrawn','rejected')`,
    ).bind(categoryId).all<{ personId: string }>()
    : { results: [] as Array<{ personId: string }> };
  const onlinePersonIds = new Set(onlinePeople.results.map((row) => row.personId));
  // Non-legacy entries are authoritative, including registration_match,
  // admin_online_pair and assisted_pair. Load once per category, never per player.
  const canonicalPairMembers = category.entryType === "pair"
    ? await env.HUAU_DB.prepare(
      `SELECT DISTINCT em.organization_person_id as personId
         FROM tournament_entries e
         JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
        WHERE e.category_id=? AND e.entry_type='pair'
          AND e.source_kind<>'legacy_pair'
          AND e.status NOT IN ('withdrawn','rejected')`,
    ).bind(categoryId).all<{ personId: string }>()
    : { results: [] as Array<{ personId: string }> };
  const canonicalPairPeople = new Set(canonicalPairMembers.results.map((row) => row.personId));
  const protectedLegacyKeys = new Set<string>();
  const rows = await env.HUAU_DB.prepare(
    `SELECT pc.player_profile_id as playerId,pc.partner_profile_id as partnerId,
            p.display_name as name,p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles,p.player_status as playerStatus,
            p.organization_person_id as personId,p.sort_order as sortOrder
       FROM tournament_player_categories pc JOIN tournament_player_profiles p ON p.id=pc.player_profile_id
      WHERE pc.category_id=? ORDER BY p.sort_order,p.display_name`,
  ).bind(categoryId).all<{ playerId: string; partnerId: string | null; name: string; duprSingles: number; duprDoubles: number; playerStatus: string; personId: string | null; sortOrder: number }>();
  const byId = new Map(rows.results.map((row) => [row.playerId, row]));
  type Desired = { sourceKind: string; sourceKey: string; displayName: string; rating: number; members: string[] };
  const desired = new Map<string, Desired>();
  if (category.entryType === "individual") {
    for (const row of rows.results) {
      if (row.playerStatus !== "confirmed" || !row.personId || onlinePersonIds.has(row.personId)) continue;
      desired.set(row.playerId, { sourceKind: "legacy_player", sourceKey: row.playerId, displayName: row.name, rating: Number(row.duprSingles || 0), members: [row.personId] });
    }
  } else {
    for (const row of rows.results) {
      if (row.playerStatus !== "confirmed" || !row.partnerId || !row.personId) continue;
      const partner = byId.get(row.partnerId);
      if (!partner || partner.playerStatus !== "confirmed" || !partner.personId || partner.partnerId !== row.playerId) continue;
      const ids = [row.playerId, partner.playerId].sort();
      const key = ids.join(":");
      if (blocksLegacyPair([row.personId, partner.personId], canonicalPairPeople)) {
        // Never recreate a canonical pair or create a conflicting second pair.
        // Existing conflicts are left intact for the guarded repair, not silently deleted.
        protectedLegacyKeys.add(key);
        continue;
      }
      if (desired.has(key)) continue;
      const ordered = row.sortOrder <= partner.sortOrder ? [row, partner] : [partner, row];
      desired.set(key, {
        sourceKind: "legacy_pair",
        sourceKey: key,
        displayName: `${ordered[0]!.name} / ${ordered[1]!.name}`,
        rating: Math.max(Number(row.duprDoubles || 0), Number(partner.duprDoubles || 0)),
        members: [ordered[0]!.personId!, ordered[1]!.personId!],
      });
    }
  }
  const existing = await env.HUAU_DB.prepare(
    `SELECT id,source_kind as sourceKind,source_key as sourceKey FROM tournament_entries
      WHERE category_id=? AND source_kind IN ('legacy_player','legacy_pair')`,
  ).bind(categoryId).all<{ id: string; sourceKind: string; sourceKey: string }>();
  const existingMap = new Map(existing.results.map((row) => [row.sourceKey, row]));
  const stamp = unixNow();
  const statements: D1PreparedStatement[] = [];
  for (const row of existing.results) {
    if (desired.has(row.sourceKey) || protectedLegacyKeys.has(row.sourceKey)) continue;
    if (row.sourceKind === "legacy_pair") {
      statements.push(env.HUAU_DB.prepare(`DELETE FROM tournament_entries WHERE id=? AND source_kind='legacy_pair' AND
        ${LEGACY_PAIR_UNREFERENCED_SQL}`).bind(row.id));
    } else {
      statements.push(env.HUAU_DB.prepare(`DELETE FROM tournament_entries WHERE id=?`).bind(row.id));
    }
  }
  for (const item of desired.values()) {
    const current = existingMap.get(item.sourceKey);
    const entryId = current?.id ?? uuid();
    if (current) {
      statements.push(env.HUAU_DB.prepare(
        `UPDATE tournament_entries SET display_name=?,seed_rating=?,status='confirmed',updated_at=?,version=version+1 WHERE id=?`,
      ).bind(item.displayName, item.rating, stamp, entryId));
      statements.push(env.HUAU_DB.prepare(`DELETE FROM entry_members WHERE entry_id=?`).bind(entryId));
    } else {
      statements.push(env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries
         (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version)
         VALUES (?,?,?,?,NULL,'confirmed',NULL,?,?,1,?,?,?, ?,1)`,
      ).bind(entryId, categoryId, category.entryType, item.displayName, item.rating, userId, item.sourceKind, item.sourceKey, stamp, stamp));
    }
    item.members.forEach((personId, index) => statements.push(env.HUAU_DB.prepare(
      `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
       VALUES (?,?,?, ?,NULL,'manual',NULL,?,?,?)`,
    ).bind(uuid(), entryId, personId, index === 0 ? "captain" : "player", stamp, stamp, stamp)));
  }
  if (statements.length) await runBatches(env.HUAU_DB, statements);
}

async function refreshDerivedDisplaysForCategories(env: Env, categoryIds: string[], userId: string) {
  const ids = [...new Set(categoryIds)].filter(Boolean);
  if (!ids.length) return;
  await Promise.all(ids.map((categoryId) => syncDerivedEntriesForCategory(env, categoryId, userId)));
  const placeholders = ids.map(() => "?").join(",");
  await env.HUAU_DB.prepare(
    `UPDATE matches SET side_a_label=(SELECT display_name FROM tournament_entries e JOIN competition_encounters ce ON ce.entry_a_id=e.id WHERE ce.id=matches.encounter_id),
                        side_b_label=(SELECT display_name FROM tournament_entries e JOIN competition_encounters ce ON ce.entry_b_id=e.id WHERE ce.id=matches.encounter_id),
                        updated_at=?
      WHERE encounter_id IN (SELECT ce.id FROM competition_encounters ce JOIN competitions c ON c.id=ce.competition_id WHERE c.category_id IN (${placeholders}))`,
  ).bind(unixNow(), ...ids).run();
}

function sameStringSet(a: string[], b: string[]) {
  return [...a].sort().join("|") === [...b].sort().join("|");
}

async function persistCompetitionStructure(
  env: Env,
  accessResult: { user: CurrentUser; tournament: TournamentRow; category: CategoryRow },
  format: StandardCompetitionFormat,
  groups: TournamentGroup[],
  config: Record<string, unknown>,
  scheduledDate: string,
) {
  const categoryId = accessResult.category.id;
  const competition = buildCompetitionFromGroups({ id: uuid(), categoryId, groups: groups.map((group) => ({ ...group, id: uuid() })), format });
  const normalizedGroups = competition.groups;
  const versionRow = await env.HUAU_DB.prepare(`SELECT COALESCE(MAX(version_number),0)+1 as nextVersion FROM competition_format_versions WHERE category_id=?`).bind(categoryId).first<{ nextVersion: number }>();
  const formatId = uuid(); const stamp = unixNow();
  const statements: D1PreparedStatement[] = [
    env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=?`).bind(categoryId),
    env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id=?`).bind(categoryId),
    env.HUAU_DB.prepare(`INSERT INTO competition_format_versions (id,category_id,version_number,format_kind,config_json,explanation_schema_version,created_by_user_id,created_at,locked_at) VALUES (?,?,?,'standard',?,1,?,?,?)`).bind(formatId,categoryId,versionRow?.nextVersion??1,JSON.stringify(config),accessResult.user.id,stamp,stamp),
    env.HUAU_DB.prepare(`INSERT INTO competitions (id,category_id,format_version_id,status,structure_revision,created_at,updated_at) VALUES (?,?,?,'groups_generated',1,?,?)`).bind(competition.id,categoryId,formatId,stamp,stamp),
  ];
  normalizedGroups.forEach((group, groupIndex) => {
    statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_groups (id,competition_id,name,sort_order) VALUES (?,?,?,?)`).bind(group.id,competition.id,group.name,groupIndex));
    group.entries.forEach((entry, entryIndex) => statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_group_entries (group_id,entry_id,seed,sort_order) VALUES (?,?,?,?)`).bind(group.id,entry.id,entryIndex+1,entryIndex)));
  });
  competition.encounters.forEach((encounter) => {
    statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_encounters (id,competition_id,stage,group_id,round_label,round_number,leg_number,entry_a_id,entry_b_id,source_encounter_a_id,source_encounter_b_id,source_loser_a_id,source_loser_b_id,status,winner_entry_id,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,?,?,1)`).bind(encounter.id,competition.id,encounter.stage,encounter.groupId,encounter.roundLabel,encounter.roundNumber,encounter.legNumber,encounter.entryA?.id??null,encounter.entryB?.id??null,encounter.sourceEncounterAId,encounter.sourceEncounterBId,encounter.sourceLoserAId,encounter.sourceLoserBId,stamp,stamp));
    statements.push(env.HUAU_DB.prepare(`INSERT INTO matches (id,encounter_id,rubber_key,rubber_order,mode,competition_gender,best_of,point_target,scoring_mode,status,side_a_label,side_b_label,winner_side,manual_override,created_at,updated_at,version) VALUES (?,?,NULL,1,?, ?,?,?,?,'pending',?,?,NULL,0,?,?,1)`).bind(uuid(),encounter.id,accessResult.category.entryType==="individual"?"singles":"doubles",accessResult.category.competitionGender,encounter.bestOf,encounter.pointTarget,standardScoringModeFor(competition.format,encounter.stage),encounter.entryA?.name??null,encounter.entryB?.name??null,stamp,stamp));
  });
  statements.push(env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=?,scheduled_date=?,structure_locked=1,updated_at=?,version=version+1 WHERE id=?`).bind(formatId,scheduledDate,stamp,categoryId));
  await runBatches(env.HUAU_DB, statements);
}


type PlayerAssignmentInput = { categoryId: string; partnerProfileId?: string | null };

type LegacyStateShape = {
  version: string;
  tournament: Record<string, unknown>;
  players: Array<Record<string, unknown>>;
  formats: Record<string, Record<string, unknown>>;
  competitions: Record<string, Record<string, unknown>>;
  drawSessions: Record<string, unknown>;
  schedule: Array<Record<string, unknown>>;
};

function normalizedPlayerStatus(value: unknown): "pending" | "confirmed" {
  return value === "pending" ? "pending" : "confirmed";
}

function normalizedPaymentStatus(value: unknown): "pending" | "paid" {
  return value === "paid" ? "paid" : "pending";
}

function normalizedSportGender(value: unknown): "male" | "female" | "unspecified" {
  return value === "male" || value === "female" ? value : "unspecified";
}

function safeLegacySeeding(value: unknown): LegacySeedingMethod {
  return value === "manual" || value === "random" || value === "live" ? value : "snake";
}

function legacyPaymentType(value: unknown): "per_category" | "base_plus_extra" | "free" {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "base_plus_extra" || normalized.includes("fijo") || normalized.includes("adicional") || normalized.includes("extra")) return "base_plus_extra";
  if (normalized === "free" || normalized.includes("grat")) return "free";
  return "per_category";
}

function legacyLocalDateTimeToUnix(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  const source = String(value ?? "").trim();
  if (!source) return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?$/.exec(source);
  if (!match) return null;
  const parsed = Date.parse(`${match[1]}T${match[2]}:00-03:00`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function safePlayoffMode(value: unknown): StandardCompetitionFormat["playoffMode"] {
  return value === "top2_final" || value === "top3_step" || value === "top4_semis" || value === "league_only"
    ? value
    : "standard";
}

async function lockedCategoriesAmong(env: Env, categoryIds: string[]) {
  if (!categoryIds.length) return [] as CategoryRow[];
  const placeholders = categoryIds.map(() => "?").join(",");
  const rows = await env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,min_age as minAge,max_age as maxAge,max_entries as maxEntries,registration_status as registrationStatus,price_scope as priceScope,price_minor as priceMinor,currency,
            scheduled_date as scheduledDate,sort_order as sortOrder,structure_locked as structureLocked,format_version_id as formatVersionId
       FROM tournament_categories WHERE id IN (${placeholders}) AND structure_locked=1`,
  ).bind(...categoryIds).all<CategoryRow>();
  return rows.results;
}

async function teamCategoryIdsForPerson(env: Env, tournamentId: string, personId: string | null): Promise<string[]> {
  if (!personId) return [];
  const rows = await env.HUAU_DB.prepare(
    `SELECT DISTINCT tc.id
       FROM entry_members em
       JOIN tournament_entries e ON e.id=em.entry_id
       JOIN tournament_categories tc ON tc.id=e.category_id
      WHERE tc.tournament_id=? AND tc.entry_type='team' AND em.organization_person_id=? AND em.status IN ('accepted','manual')`,
  ).bind(tournamentId, personId).all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

async function removePersonFromTeamRosters(env: Env, tournamentId: string, personId: string | null) {
  if (!personId) return;
  await env.HUAU_DB.prepare(
    `DELETE FROM entry_members
      WHERE organization_person_id=?
        AND entry_id IN (
          SELECT e.id FROM tournament_entries e JOIN tournament_categories tc ON tc.id=e.category_id
           WHERE tc.tournament_id=? AND tc.entry_type='team'
        )`,
  ).bind(personId, tournamentId).run();
}

async function snapshotAndInvalidateCategories(
  env: Env,
  tournament: TournamentRow,
  user: CurrentUser,
  categories: CategoryRow[],
  reason: string,
) {
  for (const category of categories) {
    await snapshotCategory(env, tournament, category, user.id, reason);
    await invalidateCategoryCompetition(env, category.id);
  }
}

async function assertPartnerAvailability(
  env: Env,
  profileId: string,
  assignments: PlayerAssignmentInput[],
) {
  const paired = assignments.filter((assignment) => Boolean(assignment.partnerProfileId));
  for (const assignment of paired) {
    if (assignment.partnerProfileId === profileId) throw new Error("PLAYER_CANNOT_PARTNER_SELF");
  }
  if (!paired.length) return;

  const categoryIds = [...new Set(paired.map((assignment) => assignment.categoryId))];
  const partnerIds = [...new Set(paired.map((assignment) => assignment.partnerProfileId!).filter(Boolean))];
  const categoryPlaceholders = categoryIds.map(() => "?").join(",");
  const partnerPlaceholders = partnerIds.map(() => "?").join(",");

  const [categoryRows, existingRows] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT id,entry_type as entryType FROM tournament_categories WHERE id IN (${categoryPlaceholders})`,
    ).bind(...categoryIds).all<{ id: string; entryType: string }>(),
    env.HUAU_DB.prepare(
      `SELECT player_profile_id as playerProfileId,category_id as categoryId,partner_profile_id as partnerId
         FROM tournament_player_categories
        WHERE player_profile_id IN (${partnerPlaceholders}) AND category_id IN (${categoryPlaceholders})`,
    ).bind(...partnerIds, ...categoryIds).all<{ playerProfileId: string; categoryId: string; partnerId: string | null }>(),
  ]);

  const categoryType = new Map(categoryRows.results.map((row) => [row.id, row.entryType] as const));
  const existingByKey = new Map(existingRows.results.map((row) => [`${row.playerProfileId}:${row.categoryId}`, row] as const));

  for (const assignment of paired) {
    if (categoryType.get(assignment.categoryId) !== "pair") throw new Error("PARTNER_ONLY_ALLOWED_FOR_PAIR_CATEGORY");
    const existing = existingByKey.get(`${assignment.partnerProfileId}:${assignment.categoryId}`);
    if (existing?.partnerId && existing.partnerId !== profileId) throw new Error("PARTNER_ALREADY_ASSIGNED");
  }
}

async function replacePlayerAssignments(
  env: Env,
  profileId: string,
  assignments: PlayerAssignmentInput[],
) {
  await assertPartnerAvailability(env, profileId, assignments);
  const stamp = unixNow();
  const previous = await env.HUAU_DB.prepare(
    `SELECT category_id as categoryId,partner_profile_id as partnerId FROM tournament_player_categories WHERE player_profile_id=?`,
  ).bind(profileId).all<{categoryId:string;partnerId:string|null}>();
  const statements: D1PreparedStatement[] = [
    env.HUAU_DB.prepare(`DELETE FROM tournament_player_categories WHERE player_profile_id=?`).bind(profileId),
  ];
  for (const old of previous.results) {
    if (!old.partnerId) continue;
    statements.push(
      env.HUAU_DB.prepare(
        `UPDATE tournament_player_categories SET partner_profile_id=NULL,updated_at=? WHERE player_profile_id=? AND category_id=? AND partner_profile_id=?`,
      ).bind(stamp, old.partnerId, old.categoryId, profileId),
    );
  }
  for (const assignment of assignments) {
    statements.push(
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at) VALUES (?,?,?,?,?)`,
      ).bind(profileId, assignment.categoryId, assignment.partnerProfileId ?? null, stamp, stamp),
    );
    if (assignment.partnerProfileId) {
      statements.push(
        env.HUAU_DB.prepare(
          `INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at)
           VALUES (?,?,?,?,?) ON CONFLICT(player_profile_id,category_id) DO UPDATE SET partner_profile_id=excluded.partner_profile_id,updated_at=excluded.updated_at`,
        ).bind(assignment.partnerProfileId, assignment.categoryId, profileId, stamp, stamp),
      );
    }
  }
  await runBatches(env.HUAU_DB, statements);
}

async function createOrUpdateOrganizationPerson(
  env: Env,
  tournament: TournamentRow,
  profileId: string | null,
  displayName: string,
  contact: string,
  sportGender: "male" | "female" | "unspecified",
): Promise<string> {
  const parts = splitDisplayName(displayName);
  let personId: string | null = null;
  if (profileId) {
    const profile = await loadPlayerProfile(env, profileId);
    personId = profile?.organizationPersonId ?? null;
  }
  const stamp = unixNow();
  if (personId) {
    await env.HUAU_DB.prepare(
      `UPDATE organization_people SET first_name=?,last_name=?,phone=CASE WHEN user_id IS NULL THEN ? ELSE phone END,sport_gender=?,updated_at=? WHERE id=?`,
    ).bind(parts.firstName, parts.lastName, contact || null, sportGender === "unspecified" ? null : sportGender, stamp, personId).run();
    return personId;
  }
  personId = uuid();
  await env.HUAU_DB.prepare(
    `INSERT INTO organization_people (id,organization_id,user_id,first_name,last_name,email,phone,sport_gender,source,status,created_at,updated_at)
     VALUES (?,?,NULL,?,?,NULL,?,?,'manual','active',?,?)`,
  ).bind(personId, tournament.organizerOrganizationId, parts.firstName, parts.lastName, contact || null, sportGender === "unspecified" ? null : sportGender, stamp, stamp).run();
  return personId;
}


async function sourceUserIdentityForTournament(
  env: Env,
  tournament: TournamentRow,
  sourceUserId: string,
): Promise<{ personId: string; displayName: string; contact: string; sportGender: "male" | "female" | "unspecified" } | null> {
  const source = await env.HUAU_DB.prepare(
    `SELECT u.name,u.email,up.first_name as firstName,up.last_name as lastName,up.phone,up.birth_date as birthDate,COALESCE(up.sport_gender,'unspecified') as sportGender
       FROM user u LEFT JOIN user_profiles up ON up.user_id=u.id
      WHERE u.id=? AND EXISTS (
        SELECT 1 FROM tournament_registrations tr
         WHERE tr.tournament_id=? AND tr.user_id=u.id AND tr.status NOT IN ('cancelled','rejected')
      )`,
  ).bind(sourceUserId, tournament.id).first<{ name: string; email: string; firstName: string | null; lastName: string | null; phone: string | null; birthDate: string | null; sportGender: string }>();
  if (!source) return null;
  const firstName = source.firstName?.trim() || splitDisplayName(source.name).firstName;
  const lastName = source.lastName?.trim() || splitDisplayName(source.name).lastName;
  const displayName = `${firstName} ${lastName}`.trim() || source.name;
  const sportGender = normalizedSportGender(source.sportGender);
  const stamp = unixNow();
  const existing = await env.HUAU_DB.prepare(
    `SELECT id FROM organization_people WHERE organization_id=? AND user_id=?`,
  ).bind(tournament.organizerOrganizationId, sourceUserId).first<{ id: string }>();
  if (existing) {
    await env.HUAU_DB.prepare(
      `UPDATE organization_people SET first_name=?,last_name=?,email=?,phone=?,birth_date=?,sport_gender=?,source='user',status='active',updated_at=? WHERE id=?`,
    ).bind(firstName,lastName,source.email,source.phone,source.birthDate,sportGender === "unspecified" ? null : sportGender,stamp,existing.id).run();
    return { personId: existing.id, displayName, contact: source.phone || source.email, sportGender };
  }
  const personId = uuid();
  await env.HUAU_DB.prepare(
    `INSERT INTO organization_people (id,organization_id,user_id,first_name,last_name,email,phone,birth_date,sport_gender,source,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?, 'user','active',?,?)`,
  ).bind(personId,tournament.organizerOrganizationId,sourceUserId,firstName,lastName,source.email,source.phone,source.birthDate,sportGender === "unspecified" ? null : sportGender,stamp,stamp).run();
  return { personId, displayName, contact: source.phone || source.email, sportGender };
}

async function restorePartnerLinksForSourceAssignments(
  env: Env,
  tournamentId: string,
  sourceUserId: string,
  assignments: PlayerAssignmentInput[],
): Promise<PlayerAssignmentInput[]> {
  const hydrated: PlayerAssignmentInput[] = [];
  for (const assignment of assignments) {
    if (assignment.partnerProfileId) { hydrated.push(assignment); continue; }
    const category = await env.HUAU_DB.prepare(`SELECT entry_type as entryType FROM tournament_categories WHERE id=? AND tournament_id=?`).bind(assignment.categoryId,tournamentId).first<{ entryType: string }>();
    if (category?.entryType !== "pair") { hydrated.push(assignment); continue; }
    const partner = await env.HUAU_DB.prepare(
      `SELECT pp.id as partnerProfileId
         FROM tournament_registrations tr
         JOIN entry_members em ON em.entry_id=tr.entry_id AND em.status IN ('accepted','manual')
         JOIN organization_people op ON op.id=em.organization_person_id
         JOIN tournament_player_profiles pp ON pp.organization_person_id=op.id AND pp.tournament_id=tr.tournament_id
        WHERE tr.tournament_id=? AND tr.category_id=? AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected')
          AND op.user_id IS NOT NULL AND op.user_id<>?
        LIMIT 1`,
    ).bind(tournamentId,assignment.categoryId,sourceUserId,sourceUserId).first<{ partnerProfileId: string }>();
    hydrated.push({ categoryId: assignment.categoryId, partnerProfileId: partner?.partnerProfileId ?? null });
  }
  return hydrated;
}

function parseSavedConfig(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
}

async function saveCategoryFormatVersion(
  env: Env,
  category: CategoryRow,
  userId: string,
  config: Record<string, unknown>,
  lock = false,
): Promise<string> {
  const version = await env.HUAU_DB.prepare(
    `SELECT COALESCE(MAX(version_number),0)+1 as nextVersion FROM competition_format_versions WHERE category_id=?`,
  ).bind(category.id).first<{nextVersion:number}>();
  const id = uuid();
  const stamp = unixNow();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(
      `INSERT INTO competition_format_versions (id,category_id,version_number,format_kind,config_json,explanation_schema_version,created_by_user_id,created_at,locked_at)
       VALUES (?,?,?,'standard',?,1,?,?,?)`,
    ).bind(id, category.id, version?.nextVersion ?? 1, JSON.stringify(config), userId, stamp, lock ? stamp : null),
    env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=?,updated_at=?,version=version+1 WHERE id=?`).bind(id, stamp, category.id),
  ]);
  return id;
}

async function savedCategoryConfig(env: Env, category: CategoryRow): Promise<Record<string, unknown>> {
  if (!category.formatVersionId) return {};
  const row = await env.HUAU_DB.prepare(`SELECT config_json as configJson FROM competition_format_versions WHERE id=?`).bind(category.formatVersionId).first<{configJson:string}>();
  return parseSavedConfig(row?.configJson);
}

function formatForConfig(config: Record<string, unknown>, fallbackRest = 1): StandardCompetitionFormat {
  return normalizeStandardFormat({
    groupScoringMode: normalizeStandardScoringMode(config.groupScoringMode),
    finalScoringMode: normalizeStandardScoringMode(config.finalScoringMode),
    groupRounds: Number(config.groupRounds) === 2 ? 2 : 1,
    qualifiersPerGroup: Math.max(1, Number(config.qualifiersPerGroup ?? 2)),
    wildcardQualifiers: Math.max(0, Number(config.wildcardQualifiers ?? 0)),
    crossGroupMethod: config.crossGroupMethod === "equalized" ? "equalized" : "normalized",
    playoffMode: safePlayoffMode(config.playoffMode),
    consolationMode: config.consolationMode === "knockout" ? "knockout" : "none",
    avoidGroupRematches: config.avoidGroupRematches !== false,
    bronzeMatch: config.bronzeMatch === true,
    medalSchedule: config.medalSchedule === "simultaneous" ? "simultaneous" : "sequential",
    finalDrawMethod: config.finalDrawMethod === "pots" ? "pots" : "performance",
    preliminary: { bestOf: 1, pointTarget: Math.max(1, Number(config.standardPointTarget ?? config.preliminaryPointTarget ?? 15)) },
    medal: { bestOf: Number(config.medalBestOf) === 3 ? 3 : 1, pointTarget: Math.max(1, Number(config.medalPointTarget ?? 11)) },
    preferredRestSlots: Math.max(0, Number(config.preferredRestSlots ?? fallbackRest)),
  });
}

async function buildAndPersistCategoryGroups(
  env: Env,
  accessResult: { user: CurrentUser; tournament: TournamentRow; category: CategoryRow },
  input: { seedingMethod?: LegacySeedingMethod; groupSizes?: number[]; orderedEntryIds?: string[]; config?: Record<string, unknown>; scheduledDate?: string },
) {
  await syncDerivedEntriesForCategory(env, accessResult.category.id, accessResult.user.id);
  const entries = await loadEntryModels(env, accessResult.category.id);
  if (entries.length < 2) throw new Error("NOT_ENOUGH_ENTRIES");
  const settings = await readTournamentSettings(env, accessResult.tournament.id);
  const existingConfig = await savedCategoryConfig(env, accessResult.category);
  const config = { ...existingConfig, ...(input.config ?? {}) };
  const sizesRaw = (input.groupSizes?.length ? input.groupSizes : Array.isArray(config.groupSizes) ? config.groupSizes as number[] : null);
  const groupCount = Math.max(1, Math.trunc(Number(config.groupCount ?? 1)));
  const groupSizes = (sizesRaw ?? balancedGroupSizes(entries.length, groupCount)).map((value) => Math.max(1, Math.trunc(Number(value))));
  if (groupSizes.reduce((sum, value) => sum + value, 0) !== entries.length) throw new Error("GROUP_SIZE_MISMATCH");
  const method = safeLegacySeeding(input.seedingMethod ?? config.seedingMethod ?? settings.seedingMethod);
  let groups: TournamentGroup[];
  if (method === "manual") groups = groupsFromEntryIds(entries, groupSizes, input.orderedEntryIds ?? []);
  else if (method === "random") groups = distributeEntriesRandomly(entries, groupSizes);
  else groups = distributeEntriesSnake(entries, groupSizes);
  const finalConfig: Record<string, unknown> = {
    ...config,
    groupCount: groupSizes.length,
    groupSizes,
    seedingMethod: method,
    preferredRestSlots: Math.max(0, Number(config.preferredRestSlots ?? settings.minimumRestSlots)),
    matchMinutes: Math.max(5, Number(config.matchMinutes ?? settings.defaultMatchMinutes)),
    dailyStart: typeof config.dailyStart === "string" ? config.dailyStart : settings.dailyStart,
  };
  const format = formatForConfig(finalConfig, settings.minimumRestSlots);
  await persistCompetitionStructure(
    env,
    accessResult,
    format,
    groups,
    finalConfig,
    input.scheduledDate || accessResult.category.scheduledDate || dateFromUnix(accessResult.tournament.startAt),
  );
  await regenerateTournamentSchedule(env, accessResult.tournament, accessResult.user.id, settings.dailyStart);
  await audit(env, accessResult.tournament, accessResult.user.id, "category.groups_generated", `Generated ${method} groups`, "category", accessResult.category.id, { groupSizes, seedingMethod: method });
}

async function createFinalPhaseForCategory(
  env: Env,
  accessResult: { user: CurrentUser; tournament: TournamentRow; category: CategoryRow },
  auto = false,
) {
  const categoryId = accessResult.category.id;
  const competition = await loadCompetition(env, categoryId);
  if (!competition) throw new Error("COMPETITION_NOT_GENERATED");
  if (competition.finalGenerated) return;
  if (competition.encounters.some((encounter) => encounter.stage === "group" && encounter.status !== "finished")) throw new Error("GROUPS_INCOMPLETE");
  if (competition.format.playoffMode === "league_only") {
    await env.HUAU_DB.prepare(`UPDATE competitions SET status='completed',updated_at=? WHERE id=?`).bind(unixNow(), competition.id).run();
    return;
  }
  await snapshotCategory(env, accessResult.tournament, accessResult.category, accessResult.user.id, auto ? "Before automatic final phase generation" : "Before final phase generation");
  const generated = generateFinalPhase(competition);
  const newEncounters = generated.encounters.filter((encounter) => encounter.stage !== "group");
  const stamp = unixNow();
  const statements: D1PreparedStatement[] = [];
  for (const encounter of newEncounters) {
    const matchId = uuid();
    statements.push(env.HUAU_DB.prepare(
      `INSERT INTO competition_encounters (id,competition_id,stage,group_id,round_label,round_number,leg_number,entry_a_id,entry_b_id,source_encounter_a_id,source_encounter_b_id,source_loser_a_id,source_loser_b_id,status,winner_entry_id,created_at,updated_at,version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    ).bind(encounter.id, competition.id, encounter.stage, null, encounter.roundLabel, encounter.roundNumber, encounter.legNumber,
      encounter.entryA?.id ?? null, encounter.entryB?.id ?? null, encounter.sourceEncounterAId, encounter.sourceEncounterBId,
      encounter.sourceLoserAId, encounter.sourceLoserBId, encounter.status, encounter.winnerEntryId, stamp, stamp));
    statements.push(env.HUAU_DB.prepare(
      `INSERT INTO matches (id,encounter_id,rubber_key,rubber_order,mode,competition_gender,best_of,point_target,scoring_mode,status,side_a_label,side_b_label,winner_side,manual_override,created_at,updated_at,version)
       VALUES (?,?,NULL,1,?,?,?,?,?,?,?,?,NULL,0,?,?,1)`,
    ).bind(matchId, encounter.id, accessResult.category.entryType === "individual" ? "singles" : "doubles", accessResult.category.competitionGender,
      encounter.bestOf, encounter.pointTarget, standardScoringModeFor(generated.format, encounter.stage), encounter.status === "bye" ? "finished" : "pending", encounter.entryA?.name ?? null, encounter.entryB?.name ?? null, stamp, stamp));
  }
  statements.push(
    env.HUAU_DB.prepare(`UPDATE competitions SET status='final_phase',structure_revision=structure_revision+1,updated_at=? WHERE id=?`).bind(stamp, competition.id),
    env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(stamp, accessResult.tournament.id),
  );
  await runBatches(env.HUAU_DB, statements);
  const settings = await readTournamentSettings(env, accessResult.tournament.id);
  await regenerateTournamentSchedule(env, accessResult.tournament, accessResult.user.id, settings.dailyStart);
  await audit(env, accessResult.tournament, accessResult.user.id, auto ? "category.final_phase.auto" : "category.final_phase", auto ? "Generated final phase automatically" : "Generated final phase", "category", categoryId, { matchCount: newEncounters.length });
}

async function persistImportedBundle(env: Env, bundle: TournamentPersistenceBundle) {
  const statements: D1PreparedStatement[] = [];
  for (const row of bundle.people) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO organization_people (id,organization_id,user_id,first_name,last_name,email,phone,sport_gender,source,status,created_at,updated_at) VALUES (?,?,NULL,?,?,?,?,?,'import','active',?,?)`,
  ).bind(row.id,row.organizationId,row.firstName,row.lastName,row.email,row.phone,row.sportGender,row.createdAt,row.updatedAt));
  const t = bundle.tournament;
  statements.push(env.HUAU_DB.prepare(
    `INSERT INTO tournaments (id,organizer_organization_id,host_venue_id,name,slug,sport,status,visibility,start_at,end_at,timezone,court_count,public_participants,public_live,structure_locked,published_revision,working_revision,created_by_user_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(t.id,t.organizerOrganizationId,t.hostVenueId,t.name,t.slug,t.sport,t.status,t.visibility,t.startAt,t.endAt,t.timezone,t.courtCount,asBool(t.publicParticipants),asBool(t.publicLive),asBool(t.structureLocked),t.publishedRevision,t.workingRevision,t.createdByUserId,t.createdAt,t.updatedAt));
  for (const row of bundle.categories) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO tournament_categories (id,tournament_id,name,entry_type,competition_gender,max_entries,registration_status,price_scope,price_minor,currency,format_version_id,scheduled_date,sort_order,structure_locked,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.tournamentId,row.name,row.entryType,row.competitionGender,row.maxEntries,row.registrationStatus,row.priceScope,row.priceMinor,row.currency,row.formatVersionId,row.scheduledDate,row.sortOrder,asBool(row.structureLocked),row.createdAt,row.updatedAt,row.version));
  for (const row of bundle.entries) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`,
  ).bind(row.id,row.categoryId,row.entryType,row.displayName,row.captainUserId,row.status,row.waitlistPosition,row.seedRating,row.createdByUserId,asBool(row.createdByAdmin),row.createdAt,row.updatedAt,row.version));
  for (const row of bundle.entryMembers) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.entryId,row.organizationPersonId,row.memberRole,row.rosterSlot,row.status,row.invitedUserId,row.acceptedAt,row.createdAt,row.updatedAt));
  for (const row of bundle.formatVersions) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competition_format_versions (id,category_id,version_number,format_kind,config_json,explanation_schema_version,created_by_user_id,created_at,locked_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.categoryId,row.versionNumber,row.formatKind,row.configJson,row.explanationSchemaVersion,row.createdByUserId,row.createdAt,row.lockedAt));
  for (const row of bundle.competitions) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competitions (id,category_id,format_version_id,status,structure_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(row.id,row.categoryId,row.formatVersionId,row.status,row.structureRevision,row.createdAt,row.updatedAt));
  for (const row of bundle.groups) statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_groups (id,competition_id,name,sort_order) VALUES (?,?,?,?)`).bind(row.id,row.competitionId,row.name,row.sortOrder));
  for (const row of bundle.groupEntries) statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_group_entries (group_id,entry_id,seed,sort_order) VALUES (?,?,?,?)`).bind(row.groupId,row.entryId,row.seed,row.sortOrder));
  for (const row of bundle.encounters) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competition_encounters (id,competition_id,stage,group_id,round_label,round_number,leg_number,entry_a_id,entry_b_id,source_encounter_a_id,source_encounter_b_id,source_loser_a_id,source_loser_b_id,status,winner_entry_id,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.competitionId,row.stage,row.groupId,row.roundLabel,row.roundNumber,row.legNumber,row.entryAId,row.entryBId,row.sourceEncounterAId,row.sourceEncounterBId,row.sourceLoserAId,row.sourceLoserBId,row.status,row.winnerEntryId,row.createdAt,row.updatedAt,row.version));
  for (const row of bundle.matches) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO matches (id,encounter_id,rubber_key,rubber_order,mode,competition_gender,best_of,point_target,scoring_mode,status,side_a_label,side_b_label,winner_side,manual_override,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.encounterId,row.rubberKey,row.rubberOrder,row.mode,row.competitionGender,row.bestOf,row.pointTarget,row.scoringMode,row.status,row.sideALabel,row.sideBLabel,row.winnerSide,asBool(row.manualOverride),row.createdAt,row.updatedAt,row.version));
  for (const row of bundle.matchResults) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO match_results (match_id,score_a,score_b,winner_side,result_status,entered_by_user_id,entered_at,corrected_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(row.matchId,row.scoreA,row.scoreB,row.winnerSide,row.resultStatus,row.enteredByUserId,row.enteredAt,row.correctedAt,row.updatedAt));
  for (const row of bundle.matchSets) statements.push(env.HUAU_DB.prepare(`INSERT INTO match_sets (id,match_id,set_number,score_a,score_b,winner_side) VALUES (?,?,?,?,?,?)`).bind(row.id,row.matchId,row.setNumber,row.scoreA,row.scoreB,row.winnerSide));
  for (const row of bundle.scheduleItems) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO schedule_items (id,tournament_id,category_id,encounter_id,match_id,placeholder_key,stage,round_label,court_label,start_at,end_at,status,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.tournamentId,row.categoryId,row.encounterId,row.matchId,row.placeholderKey,row.stage,row.roundLabel,row.courtLabel,row.startAt,row.endAt,row.status,row.createdAt,row.updatedAt,row.version));
  for (const row of bundle.scheduleRevisions) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO schedule_revisions (id,tournament_id,revision_number,generated_from_structure_revision,created_by_user_id,created_at,is_current) VALUES (?,?,?,?,?,?,?)`,
  ).bind(row.id,row.tournamentId,row.revisionNumber,row.generatedFromStructureRevision,row.createdByUserId,row.createdAt,asBool(row.isCurrent)));
  for (const row of bundle.snapshots) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO tournament_snapshots (id,tournament_id,scope_type,scope_id,reason,revision,payload_json,created_by_user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.tournamentId,row.scopeType,row.scopeId,row.reason,row.revision,row.payloadJson,row.createdByUserId,row.createdAt));
  for (const row of bundle.auditEvents) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.organizationId,row.tournamentId,row.actorUserId,row.actorType,row.action,row.entityType,row.entityId,row.summary,row.metadataJson,row.createdAt));
  await runBatches(env.HUAU_DB, statements);
}

async function addLegacyProfilesAfterImport(env: Env, bundle: TournamentPersistenceBundle, input: unknown) {
  const root = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const state = (root.state && typeof root.state === "object" ? root.state : root) as Record<string, unknown>;
  const sourcePlayers = Array.isArray(state.players) ? state.players as Array<Record<string, unknown>> : [];
  const tournamentSource = state.tournament && typeof state.tournament === "object" ? state.tournament as Record<string, unknown> : {};
  const categoryByName = new Map(bundle.categories.map((category) => [category.name, category.id]));
  const profileByLegacy = new Map<string, string>();
  const stamp = unixNow();
  const statements: D1PreparedStatement[] = [];
  sourcePlayers.forEach((player, index) => {
    const legacyId = String(player.id ?? index + 1);
    const profileId = uuid();
    profileByLegacy.set(legacyId, profileId);
    const person = bundle.people[index];
    statements.push(env.HUAU_DB.prepare(
      `INSERT INTO tournament_player_profiles (id,tournament_id,organization_person_id,display_name,club,contact,dupr_singles,dupr_doubles,payment_status,player_status,notes,sort_order,created_at,updated_at,version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    ).bind(profileId,bundle.tournament.id,person?.id ?? null,String(player.name ?? `Jugador ${index+1}`),String(player.club ?? ""),String(player.contact ?? ""),Number(player.duprSingles ?? 0),Number(player.duprDoubles ?? 0),
      String(player.payment ?? "").toLowerCase().includes("pagado") ? "paid" : "pending",String(player.status ?? "").toLowerCase().includes("confirm") ? "confirmed" : "pending",String(player.notes ?? ""),index,stamp,stamp));
  });
  await runBatches(env.HUAU_DB, statements);
  const assignmentStatements: D1PreparedStatement[] = [];
  sourcePlayers.forEach((player, index) => {
    const profileId = profileByLegacy.get(String(player.id ?? index+1));
    if (!profileId) return;
    const categories = Array.isArray(player.categories) ? player.categories.map(String) : [];
    const partners = player.partners && typeof player.partners === "object" ? player.partners as Record<string, unknown> : {};
    for (const categoryName of categories) {
      const categoryId = categoryByName.get(categoryName);
      if (!categoryId) continue;
      const partnerLegacy = partners[categoryName];
      const partnerProfileId = partnerLegacy === undefined || partnerLegacy === null || partnerLegacy === "" ? null : profileByLegacy.get(String(partnerLegacy)) ?? null;
      assignmentStatements.push(env.HUAU_DB.prepare(
        `INSERT OR REPLACE INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at) VALUES (?,?,?,?,?)`,
      ).bind(profileId,categoryId,partnerProfileId,stamp,stamp));
    }
  });
  if (assignmentStatements.length) await runBatches(env.HUAU_DB, assignmentStatements);
  await env.HUAU_DB.prepare(
    `INSERT OR REPLACE INTO tournament_settings (tournament_id,club,city,location,description,contact,daily_start,daily_end,default_match_minutes,payment_type,entry_fee_minor,base_fee_minor,extra_category_fee_minor,registration_close_at,max_categories_per_player,minimum_group,preferred_group,maximum_group,suggested_qualifiers_per_group,seeding_method,minimum_rest_slots,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(bundle.tournament.id,String(tournamentSource.club ?? ""),String(tournamentSource.city ?? "Piriápolis"),String(tournamentSource.location ?? ""),String(tournamentSource.description ?? ""),String(tournamentSource.contact ?? ""),
    String(tournamentSource.dailyStart ?? "09:00"),String(tournamentSource.dailyEnd ?? "20:00"),Math.max(5,Number(tournamentSource.matchMinutes ?? 30)),legacyPaymentType(tournamentSource.paymentType),
    tournamentSource.entryFee ? Math.round(Number(tournamentSource.entryFee)*100) : null,tournamentSource.baseFee ? Math.round(Number(tournamentSource.baseFee)*100) : null,
    tournamentSource.extraCategoryFee ? Math.round(Number(tournamentSource.extraCategoryFee)*100) : null,legacyLocalDateTimeToUnix(tournamentSource.registrationClose),
    tournamentSource.maxCategoriesPerPlayer ? Math.max(1,Math.trunc(Number(tournamentSource.maxCategoriesPerPlayer))) : null,Math.max(2,Number(tournamentSource.minimumGroup ?? 3)),Math.max(2,Number(tournamentSource.preferredGroup ?? 4)),Math.max(2,Number(tournamentSource.maximumGroup ?? 4)),
    Number(tournamentSource.qualifiersPerGroup ?? 2),String(tournamentSource.seedingMethod ?? "").toLowerCase().includes("manual") ? "manual" : String(tournamentSource.seedingMethod ?? "").toLowerCase().includes("aleat") ? "random" : "snake",Math.max(0,Number(tournamentSource.minimumRestSlots ?? 1)),stamp).run();
  for (const category of bundle.categories) await syncDerivedEntriesForCategory(env, category.id, bundle.tournament.createdByUserId);
}
/* eslint-disable @typescript-eslint/no-explicit-any -- legacy V2.4.2 adapter intentionally accepts dynamic backup shapes */
async function legacyStateForTournament(env: Env, tournamentId: string): Promise<LegacyStateShape> {
  const detail = await tournamentDetail(env, tournamentId);
  if (!detail) throw new Error("TOURNAMENT_NOT_FOUND");
  const categoryNameById = new Map((detail.categories as Array<{id:string;name:string}>).map((category) => [category.id, category.name]));
  const assignments = detail.playerCategories as PlayerAssignmentRow[];
  const categoryDates: Record<string,string> = {};
  (detail.categories as Array<{id:string;name:string;scheduledDate:string|null}>).forEach((category) => {
    if (category.scheduledDate) categoryDates[category.name] = category.scheduledDate;
  });
  const players = (detail.players as Array<PlayerProfileRow>).map((player) => {
    const own = assignments.filter((assignment) => assignment.playerProfileId === player.id);
    const categories = own.map((assignment) => categoryNameById.get(assignment.categoryId)).filter((value): value is string => Boolean(value));
    const partners: Record<string,string> = {};
    own.forEach((assignment) => {
      const categoryName = categoryNameById.get(assignment.categoryId);
      if (categoryName && assignment.partnerProfileId) partners[categoryName] = assignment.partnerProfileId;
    });
    return {
      id: player.id, name: player.displayName, club: player.club, contact: player.contact, duprSingles: player.duprSingles,
      duprDoubles: player.duprDoubles, categories, partners, payment: player.paymentStatus === "paid" ? "Pagado" : "Pendiente",
      status: player.playerStatus === "confirmed" ? "Confirmado" : "Pendiente", notes: player.notes,
    };
  });
  const formats: Record<string,Record<string,unknown>> = {};
  for (const category of detail.categories as Array<{id:string;name:string;configJson:string|null}>) {
    const config = parseSavedConfig(category.configJson);
    const groupRows = (detail.groups as Array<{categoryId:string;name:string;entryId:string|null}>).filter((group) => group.categoryId === category.id);
    const sizeByGroup = new Map<string,number>();
    groupRows.forEach((row) => { if (row.entryId) sizeByGroup.set(row.name, (sizeByGroup.get(row.name) ?? 0) + 1); });
    const sizes = [...sizeByGroup.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([,size]) => size);
    formats[category.name] = {
      ...config,
      groups: sizes.length || Number(config.groupCount ?? 1),
      sizes: sizes.length ? sizes : (Array.isArray(config.groupSizes) ? config.groupSizes : []),
      matchMinutes: Number(config.matchMinutes ?? detail.settings.defaultMatchMinutes),
      standardPointTarget: Number(config.standardPointTarget ?? 15), medalPointTarget: Number(config.medalPointTarget ?? 11),
    };
  }
  const legacyEncounterId = new Map<string,number>();
  (detail.matches as Array<{encounterId:string}>).forEach((match, index) => legacyEncounterId.set(match.encounterId, 1000 + index));
  const entriesByCategory = new Map<string,Array<Record<string,unknown>>>();
  for (const raw of detail.entries as Array<{id:string;categoryId:string;displayName:string;seedRating:number;sourceKind?:string|null;sourceKey?:string|null}>) {
    const playerIds = raw.sourceKind === "legacy_pair" ? String(raw.sourceKey ?? "").split(":").filter(Boolean) : raw.sourceKind === "legacy_player" && raw.sourceKey ? [raw.sourceKey] : [];
    const list = entriesByCategory.get(raw.categoryId) ?? [];
    list.push({ id: raw.id, name: raw.displayName, playerIds, rating: raw.seedRating });
    entriesByCategory.set(raw.categoryId, list);
  }
  const competitions: Record<string,Record<string,unknown>> = {};
  for (const category of detail.categories as Array<{id:string;name:string}>) {
    const entries = entriesByCategory.get(category.id) ?? [];
    const entryById = new Map(entries.map((entry) => [String(entry.id), entry]));
    const groupRows = detail.groups as Array<{id:string;name:string;categoryId:string;entryId:string|null;sortOrder:number|null}>;
    const groupNames = [...new Set(groupRows.filter((row) => row.categoryId === category.id).map((row) => row.name))];
    const groups = groupNames.map((name) => ({
      name,
      entries: groupRows.filter((row) => row.categoryId === category.id && row.name === name && row.entryId).sort((a,b)=>Number(a.sortOrder??0)-Number(b.sortOrder??0)).map((row) => entryById.get(String(row.entryId))).filter(Boolean),
    }));
    const matches = (detail.matches as Array<any>).filter((match) => match.categoryId === category.id).map((match) => ({
      id: legacyEncounterId.get(match.encounterId), category: category.name, stage: match.stage === "group" ? "Grupo" : "Final", group: match.groupName ?? "",
      round: match.roundLabel ?? (match.stage === "final" ? "Final" : match.stage), legNumber: match.legNumber ?? 1,
      teamA: match.sideA ?? "", teamB: match.sideB ?? "", entryAId: match.entryAId ?? "", entryBId: match.entryBId ?? "",
      teamAIds: entryById.get(String(match.entryAId ?? ""))?.playerIds ?? [], teamBIds: entryById.get(String(match.entryBId ?? ""))?.playerIds ?? [],
      scoreA: match.scoreA ?? "", scoreB: match.scoreB ?? "", status: match.status === "finished" ? "Finalizado" : match.status === "bye" ? "Bye" : "Pendiente",
      winnerEntry: match.winnerEntryId ? entryById.get(String(match.winnerEntryId)) ?? null : null,
      sourceA: match.sourceEncounterAId ? legacyEncounterId.get(match.sourceEncounterAId) ?? 0 : 0,
      sourceB: match.sourceEncounterBId ? legacyEncounterId.get(match.sourceEncounterBId) ?? 0 : 0,
      sourceLoserA: match.sourceLoserAId ? legacyEncounterId.get(match.sourceLoserAId) ?? 0 : 0,
      sourceLoserB: match.sourceLoserBId ? legacyEncounterId.get(match.sourceLoserBId) ?? 0 : 0,
      bestOf: match.bestOf, pointTarget: match.pointTarget,
      sets: (match.sets ?? []).map((set:any) => ({ a: set.scoreA, b: set.scoreB })),
    }));
    if (groups.length || matches.length) competitions[category.name] = { format: formats[category.name], groups, matches, finalGenerated: matches.some((match:any) => match.stage !== "Grupo") };
  }
  const schedule = (detail.schedule as Array<any>).map((item) => ({
    id: item.id, category: item.categoryName, matchId: item.encounterId ? legacyEncounterId.get(item.encounterId) ?? 0 : 0,
    date: dateFromUnix(Number(item.startAt)), time: new Date(toMsForServer(Number(item.startAt))).toLocaleTimeString("en-GB",{timeZone:detail.tournament.timezone,hour:"2-digit",minute:"2-digit",hour12:false}),
    court: Number(String(item.courtLabel).match(/\d+/)?.[0] ?? 1), durationMinutes: Math.max(1,Math.round((Number(item.endAt)-Number(item.startAt))/60)),
    stage: item.stage === "group" ? "Grupo" : "Final", round: item.roundLabel ?? "", placeholderIndex: item.encounterId ? 0 : 1,
  }));
  return {
    version: "2.4.2-huau-sports-parity",
    tournament: {
      name: detail.tournament.name, club: detail.settings.club, city: detail.settings.city, location: detail.settings.location,
      description: detail.settings.description, contact: detail.settings.contact, startDate: dateFromUnix(detail.tournament.startAt),
      endDate: detail.tournament.endAt ? dateFromUnix(detail.tournament.endAt) : "", dailyStart: detail.settings.dailyStart, dailyEnd: detail.settings.dailyEnd,
      categoryDates, courtCount: detail.tournament.courtCount, matchMinutes: detail.settings.defaultMatchMinutes,
      paymentType: detail.settings.paymentType, entryFee: detail.settings.entryFeeMinor ? detail.settings.entryFeeMinor/100 : "",
      baseFee: detail.settings.baseFeeMinor ? detail.settings.baseFeeMinor/100 : "", extraCategoryFee: detail.settings.extraCategoryFeeMinor ? detail.settings.extraCategoryFeeMinor/100 : "",
      registrationClose: detail.settings.registrationCloseAt ?? "", maxCategoriesPerPlayer: detail.settings.maxCategoriesPerPlayer ?? "", categories: (detail.categories as Array<{name:string}>).map((category)=>category.name),
      categoryOrder: (detail.categories as Array<{name:string}>).map((category)=>category.name), minimumGroup: detail.settings.minimumGroup,
      preferredGroup: detail.settings.preferredGroup, maximumGroup: detail.settings.maximumGroup, qualifiersPerGroup: detail.settings.suggestedQualifiersPerGroup,
      seedingMethod: detail.settings.seedingMethod, scheduleMode: "Categorías completas por jornada", minimumRestSlots: detail.settings.minimumRestSlots,
      status: detail.tournament.status,
    },
    players, formats, competitions,
    drawSessions: Object.fromEntries((detail.drawSessions as Array<any>).map((session) => [categoryNameById.get(session.categoryId) ?? session.categoryId, JSON.parse(session.stateJson)])),
    schedule,
  };
}

/* eslint-enable @typescript-eslint/no-explicit-any */

function toMsForServer(value: number) { return value < 10_000_000_000 ? value * 1000 : value; }

async function snapshotCategory(
  env: Env,
  tournament: TournamentRow,
  category: CategoryRow,
  userId: string,
  reason: string,
): Promise<string> {
  const [
    categoryFull,
    entries,
    entryMembers,
    playerProfiles,
    playerCategories,
    drawSessions,
    formatVersions,
    competitions,
    groups,
    groupEntries,
    encounters,
    matches,
    matchResults,
    matchSets,
    scheduleItems,
    teamLineups,
    teamLineupAssignments,
    matchSideMembers,
    registrations,
    entryInvitations,
    registrationMatchInvitations,
    registrationAdjustments,
  ] = await Promise.all([
    env.HUAU_DB.prepare(`SELECT * FROM tournament_categories WHERE id=?`).bind(category.id).first(),
    env.HUAU_DB.prepare(`SELECT * FROM tournament_entries WHERE category_id=? ORDER BY created_at,id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT em.* FROM entry_members em JOIN tournament_entries e ON e.id=em.entry_id WHERE e.category_id=? ORDER BY em.created_at,em.id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT p.* FROM tournament_player_profiles p JOIN tournament_player_categories pc ON pc.player_profile_id=p.id WHERE pc.category_id=? ORDER BY p.sort_order,p.id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM tournament_player_categories WHERE category_id=? ORDER BY player_profile_id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM tournament_draw_sessions WHERE category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM competition_format_versions WHERE category_id=? ORDER BY version_number`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM competitions WHERE category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT g.* FROM competition_groups g JOIN competitions c ON c.id=g.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT ge.* FROM competition_group_entries ge JOIN competition_groups g ON g.id=ge.group_id JOIN competitions c ON c.id=g.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT e.* FROM competition_encounters e JOIN competitions c ON c.id=e.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT m.* FROM matches m JOIN competition_encounters e ON e.id=m.encounter_id JOIN competitions c ON c.id=e.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT r.* FROM match_results r JOIN matches m ON m.id=r.match_id JOIN competition_encounters e ON e.id=m.encounter_id JOIN competitions c ON c.id=e.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT s.* FROM match_sets s JOIN matches m ON m.id=s.match_id JOIN competition_encounters e ON e.id=m.encounter_id JOIN competitions c ON c.id=e.competition_id WHERE c.category_id=?`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM schedule_items WHERE category_id=? ORDER BY start_at,court_label`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT tl.* FROM team_encounter_lineups tl JOIN competition_encounters ce ON ce.id=tl.encounter_id JOIN competitions c ON c.id=ce.competition_id WHERE c.category_id=? ORDER BY tl.created_at,tl.id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT tla.* FROM team_lineup_assignments tla JOIN team_encounter_lineups tl ON tl.id=tla.lineup_id JOIN competition_encounters ce ON ce.id=tl.encounter_id JOIN competitions c ON c.id=ce.competition_id WHERE c.category_id=? ORDER BY tla.created_at,tla.id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT msm.* FROM match_side_members msm JOIN matches m ON m.id=msm.match_id JOIN competition_encounters ce ON ce.id=m.encounter_id JOIN competitions c ON c.id=ce.competition_id WHERE c.category_id=? ORDER BY msm.match_id,msm.side,msm.position`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM tournament_registrations WHERE category_id=? ORDER BY created_at,id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM entry_invitations WHERE category_id=? ORDER BY created_at,id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT * FROM registration_match_invitations WHERE category_id=? ORDER BY created_at,id`).bind(category.id).all(),
    env.HUAU_DB.prepare(`SELECT ra.* FROM registration_adjustments ra JOIN tournament_registrations tr ON tr.id=ra.registration_id WHERE tr.category_id=? ORDER BY ra.created_at,ra.id`).bind(category.id).all(),
  ]);
  const payload: CategorySnapshotPayload = {
    snapshotVersion: 5,
    category: (categoryFull ?? {}) as SqlRow,
    entries: entries.results as SqlRow[],
    entryMembers: entryMembers.results as SqlRow[],
    playerProfiles: playerProfiles.results as SqlRow[],
    playerCategories: playerCategories.results as SqlRow[],
    drawSessions: drawSessions.results as SqlRow[],
    formatVersions: formatVersions.results as SqlRow[],
    competitions: competitions.results as SqlRow[],
    groups: groups.results as SqlRow[],
    groupEntries: groupEntries.results as SqlRow[],
    encounters: encounters.results as SqlRow[],
    matches: matches.results as SqlRow[],
    matchResults: matchResults.results as SqlRow[],
    matchSets: matchSets.results as SqlRow[],
    scheduleItems: scheduleItems.results as SqlRow[],
    teamLineups: teamLineups.results as SqlRow[],
    teamLineupAssignments: teamLineupAssignments.results as SqlRow[],
    matchSideMembers: matchSideMembers.results as SqlRow[],
    registrations: registrations.results as SqlRow[],
    entryInvitations: entryInvitations.results as SqlRow[],
    registrationMatchInvitations: registrationMatchInvitations.results as SqlRow[],
    registrationAdjustments: registrationAdjustments.results as SqlRow[],
  };
  const snapshotId = uuid();
  await env.HUAU_DB.prepare(
    `INSERT INTO tournament_snapshots
     (id,tournament_id,scope_type,scope_id,reason,revision,payload_json,created_by_user_id,created_at)
     VALUES (?,?,'category',?,?,?,?,?,?)`,
  )
    .bind(snapshotId, tournament.id, category.id, reason, tournament.workingRevision, JSON.stringify(payload), userId, unixNow())
    .run();
  return snapshotId;
}

export async function snapshotCategoryByIdForAdmin(
  env: Env,
  tournamentId: string,
  categoryId: string,
  userId: string,
  reason: string,
): Promise<string> {
  const tournament = await env.HUAU_DB.prepare(
    `SELECT id,organizer_organization_id as organizerOrganizationId,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,
            timezone,court_count as courtCount,public_participants as publicParticipants,public_live as publicLive,
            structure_locked as structureLocked,published_revision as publishedRevision,working_revision as workingRevision
       FROM tournaments WHERE id=?`,
  ).bind(tournamentId).first<TournamentRow>();
  if (!tournament) throw new Error("TOURNAMENT_NOT_FOUND");
  const category = await env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,scheduled_date as scheduledDate,
            sort_order as sortOrder,structure_locked as structureLocked,format_version_id as formatVersionId
       FROM tournament_categories WHERE id=? AND tournament_id=?`,
  ).bind(categoryId,tournamentId).first<CategoryRow>();
  if (!category) throw new Error("CATEGORY_NOT_FOUND");
  return snapshotCategory(env,tournament,category,userId,reason);
}

async function audit(
  env: Env,
  tournament: TournamentRow,
  userId: string,
  action: string,
  summary: string,
  entityType?: string,
  entityId?: string,
  metadata?: unknown,
) {
  await env.HUAU_DB.prepare(
    `INSERT INTO critical_audit_events
     (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at)
     VALUES (?,?,?,?, 'user', ?,?,?,?,?,?)`,
  )
    .bind(uuid(), tournament.organizerOrganizationId, tournament.id, userId, action, entityType ?? null, entityId ?? null, summary, metadata ? JSON.stringify(metadata) : null, unixNow())
    .run();
}

async function loadEntryModels(env: Env, categoryId: string): Promise<TournamentEntry[]> {
  const rows = await env.HUAU_DB.prepare(
    `SELECT e.id, e.display_name as name, COALESCE(e.seed_rating,0) as rating,
            em.organization_person_id as participantId, em.roster_slot as rosterSlot
       FROM tournament_entries e
       LEFT JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
      WHERE e.category_id=? AND e.status IN ('ready','confirmed')
      ORDER BY COALESCE(e.seed_rating,0) DESC, e.created_at ASC, em.created_at ASC`,
  )
    .bind(categoryId)
    .all<{ id: string; name: string; rating: number; participantId: string | null; rosterSlot: string | null }>();
  const byId = new Map<string, TournamentEntry>();
  for (const row of rows.results) {
    const entry = byId.get(row.id) ?? { id: row.id, name: row.name, rating: Number(row.rating || 0), participantIds: [] };
    if (row.participantId) entry.participantIds.push(row.participantId);
    byId.set(row.id, entry);
  }
  return [...byId.values()];
}

async function loadCompetition(env: Env, categoryId: string): Promise<Competition | null> {
  const competitionRow = await env.HUAU_DB.prepare(
    `SELECT c.id, c.category_id as categoryId, c.status, c.format_version_id as formatVersionId,
            f.config_json as configJson
       FROM competitions c JOIN competition_format_versions f ON f.id=c.format_version_id
      WHERE c.category_id=? LIMIT 1`,
  )
    .bind(categoryId)
    .first<{ id: string; categoryId: string; status: string; formatVersionId: string; configJson: string }>();
  if (!competitionRow) return null;
  const format = normalizeStandardFormat(JSON.parse(competitionRow.configJson) as Partial<StandardCompetitionFormat>);
  // Recovery pass: these reads are independent once the competition id is known.
  // Running them in parallel avoids five serial D1 round-trips on every workspace refresh.
  const [entries, groupRows, membershipRows, encounterRows, setRows] = await Promise.all([
    loadEntryModels(env, categoryId),
    env.HUAU_DB.prepare(
      `SELECT g.id,g.name,g.sort_order as sortOrder FROM competition_groups g WHERE g.competition_id=? ORDER BY g.sort_order`,
    ).bind(competitionRow.id).all<{ id: string; name: string; sortOrder: number }>(),
    env.HUAU_DB.prepare(
      `SELECT ge.group_id as groupId,ge.entry_id as entryId,ge.sort_order as sortOrder
         FROM competition_group_entries ge JOIN competition_groups g ON g.id=ge.group_id
        WHERE g.competition_id=? ORDER BY ge.sort_order`,
    ).bind(competitionRow.id).all<{ groupId: string; entryId: string; sortOrder: number }>(),
    env.HUAU_DB.prepare(
      `SELECT e.id,e.stage,e.group_id as groupId,g.name as groupName,e.round_label as roundLabel,
              e.round_number as roundNumber,e.leg_number as legNumber,e.entry_a_id as entryAId,e.entry_b_id as entryBId,
              e.source_encounter_a_id as sourceA,e.source_encounter_b_id as sourceB,
              e.source_loser_a_id as sourceLoserA,e.source_loser_b_id as sourceLoserB,
              e.status,e.winner_entry_id as winnerEntryId,m.id as matchId,m.best_of as bestOf,m.point_target as pointTarget,
              r.score_a as scoreA,r.score_b as scoreB
         FROM competition_encounters e
         LEFT JOIN competition_groups g ON g.id=e.group_id
         LEFT JOIN matches m ON m.encounter_id=e.id AND m.rubber_order=1
         LEFT JOIN match_results r ON r.match_id=m.id
        WHERE e.competition_id=? ORDER BY e.created_at,e.id`,
    ).bind(competitionRow.id).all<{
      id: string; stage: CompetitionEncounter["stage"]; groupId: string | null; groupName: string | null;
      roundLabel: string | null; roundNumber: number | null; legNumber: number; entryAId: string | null; entryBId: string | null;
      sourceA: string | null; sourceB: string | null; sourceLoserA: string | null; sourceLoserB: string | null;
      status: CompetitionEncounter["status"]; winnerEntryId: string | null; matchId: string | null; bestOf: 1 | 3 | null;
      pointTarget: number | null; scoreA: number | null; scoreB: number | null;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT s.match_id as matchId,s.set_number as setNumber,s.score_a as scoreA,s.score_b as scoreB
         FROM match_sets s JOIN matches m ON m.id=s.match_id JOIN competition_encounters e ON e.id=m.encounter_id
        WHERE e.competition_id=? ORDER BY s.match_id,s.set_number`,
    ).bind(competitionRow.id).all<{ matchId: string; setNumber: number; scoreA: number; scoreB: number }>(),
  ]);
  const entryMap = new Map(entries.map((entry) => [entry.id, entry]));
  const byGroup = new Map<string, TournamentEntry[]>();
  for (const membership of membershipRows.results) {
    const entry = entryMap.get(membership.entryId);
    if (!entry) continue;
    const list = byGroup.get(membership.groupId) ?? [];
    list.push(entry);
    byGroup.set(membership.groupId, list);
  }
  const groups: TournamentGroup[] = groupRows.results.map((group) => ({
    id: group.id,
    name: group.name,
    entries: byGroup.get(group.id) ?? [],
  }));
  const setsByMatch = new Map<string, Array<{ scoreA: number; scoreB: number }>>();
  for (const set of setRows.results) {
    const list = setsByMatch.get(set.matchId) ?? [];
    list.push({ scoreA: set.scoreA, scoreB: set.scoreB });
    setsByMatch.set(set.matchId, list);
  }
  const encounters: CompetitionEncounter[] = encounterRows.results.map((row) => ({
    id: row.id,
    stage: row.stage,
    groupId: row.groupId,
    groupName: row.groupName,
    roundLabel: row.roundLabel,
    roundNumber: row.roundNumber,
    legNumber: row.legNumber,
    entryA: row.entryAId ? entryMap.get(row.entryAId) ?? null : null,
    entryB: row.entryBId ? entryMap.get(row.entryBId) ?? null : null,
    sourceEncounterAId: row.sourceA,
    sourceEncounterBId: row.sourceB,
    sourceLoserAId: row.sourceLoserA,
    sourceLoserBId: row.sourceLoserB,
    status: row.status,
    winnerEntryId: row.winnerEntryId,
    scoreA: row.scoreA,
    scoreB: row.scoreB,
    sets: row.matchId ? setsByMatch.get(row.matchId) ?? [] : [],
    bestOf: row.bestOf === 3 ? 3 : 1,
    pointTarget: row.pointTarget ?? (row.stage === "bronze" || row.stage === "final" ? format.medal.pointTarget : format.preliminary.pointTarget),
  }));
  return {
    id: competitionRow.id,
    categoryId,
    format,
    groups,
    encounters,
    finalGenerated: encounters.some((encounter) => encounter.stage !== "group"),
  };
}



type StandardScheduleCategoryRow = {
  id: string;
  competitionId: string;
  scheduledDate: string;
  sortOrder: number;
  configJson: string;
};

async function loadStandardScheduleCompetitions(
  env: Env,
  tournamentId: string,
  categories: StandardScheduleCategoryRow[],
): Promise<Map<string, Competition>> {
  const result = new Map<string, Competition>();
  if (!categories.length) return result;

  const [entryRows, groupRows, membershipRows, encounterRows, setRows] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT e.category_id as categoryId,e.id,e.display_name as name,COALESCE(e.seed_rating,0) as rating,
              em.organization_person_id as participantId
         FROM tournament_entries e
         JOIN tournament_categories tc ON tc.id=e.category_id
         JOIN competitions c ON c.category_id=tc.id
         JOIN competition_format_versions f ON f.id=c.format_version_id
         LEFT JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
        WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL
          AND f.format_kind='standard' AND e.status IN ('ready','confirmed')
        ORDER BY tc.sort_order,COALESCE(e.seed_rating,0) DESC,e.created_at,em.created_at`,
    ).bind(tournamentId).all<{
      categoryId: string;
      id: string;
      name: string;
      rating: number;
      participantId: string | null;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,g.id,g.name,g.sort_order as sortOrder
         FROM competition_groups g
         JOIN competitions c ON c.id=g.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         JOIN competition_format_versions f ON f.id=c.format_version_id
        WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL AND f.format_kind='standard'
        ORDER BY tc.sort_order,g.sort_order`,
    ).bind(tournamentId).all<{
      categoryId: string;
      id: string;
      name: string;
      sortOrder: number;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,ge.group_id as groupId,ge.entry_id as entryId,ge.sort_order as sortOrder
         FROM competition_group_entries ge
         JOIN competition_groups g ON g.id=ge.group_id
         JOIN competitions c ON c.id=g.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         JOIN competition_format_versions f ON f.id=c.format_version_id
        WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL AND f.format_kind='standard'
        ORDER BY tc.sort_order,g.sort_order,ge.sort_order`,
    ).bind(tournamentId).all<{
      categoryId: string;
      groupId: string;
      entryId: string;
      sortOrder: number;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,e.id,e.stage,e.group_id as groupId,g.name as groupName,
              e.round_label as roundLabel,e.round_number as roundNumber,e.leg_number as legNumber,
              e.entry_a_id as entryAId,e.entry_b_id as entryBId,
              e.source_encounter_a_id as sourceA,e.source_encounter_b_id as sourceB,
              e.source_loser_a_id as sourceLoserA,e.source_loser_b_id as sourceLoserB,
              e.status,e.winner_entry_id as winnerEntryId,m.id as matchId,m.best_of as bestOf,
              m.point_target as pointTarget,r.score_a as scoreA,r.score_b as scoreB
         FROM competition_encounters e
         JOIN competitions c ON c.id=e.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         JOIN competition_format_versions f ON f.id=c.format_version_id
         LEFT JOIN competition_groups g ON g.id=e.group_id
         LEFT JOIN matches m ON m.encounter_id=e.id AND m.rubber_order=1
         LEFT JOIN match_results r ON r.match_id=m.id
        WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL AND f.format_kind='standard'
        ORDER BY tc.sort_order,e.created_at,e.id`,
    ).bind(tournamentId).all<{
      categoryId: string;
      id: string;
      stage: CompetitionEncounter["stage"];
      groupId: string | null;
      groupName: string | null;
      roundLabel: string | null;
      roundNumber: number | null;
      legNumber: number;
      entryAId: string | null;
      entryBId: string | null;
      sourceA: string | null;
      sourceB: string | null;
      sourceLoserA: string | null;
      sourceLoserB: string | null;
      status: CompetitionEncounter["status"];
      winnerEntryId: string | null;
      matchId: string | null;
      bestOf: 1 | 3 | null;
      pointTarget: number | null;
      scoreA: number | null;
      scoreB: number | null;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,s.match_id as matchId,s.set_number as setNumber,
              s.score_a as scoreA,s.score_b as scoreB
         FROM match_sets s
         JOIN matches m ON m.id=s.match_id
         JOIN competition_encounters e ON e.id=m.encounter_id
         JOIN competitions c ON c.id=e.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         JOIN competition_format_versions f ON f.id=c.format_version_id
        WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL AND f.format_kind='standard'
        ORDER BY tc.sort_order,s.match_id,s.set_number`,
    ).bind(tournamentId).all<{
      categoryId: string;
      matchId: string;
      setNumber: number;
      scoreA: number;
      scoreB: number;
    }>(),
  ]);

  const entriesByCategory = new Map<string, Map<string, TournamentEntry>>();
  for (const row of entryRows.results) {
    const entryMap = entriesByCategory.get(row.categoryId) ?? new Map<string, TournamentEntry>();
    const entry = entryMap.get(row.id) ?? {
      id: row.id,
      name: row.name,
      rating: Number(row.rating || 0),
      participantIds: [],
    };
    if (row.participantId) entry.participantIds.push(row.participantId);
    entryMap.set(row.id, entry);
    entriesByCategory.set(row.categoryId, entryMap);
  }

  const groupsByCategory = new Map<string, typeof groupRows.results>();
  for (const row of groupRows.results) {
    const list = groupsByCategory.get(row.categoryId) ?? [];
    list.push(row);
    groupsByCategory.set(row.categoryId, list);
  }

  const membershipsByCategory = new Map<string, typeof membershipRows.results>();
  for (const row of membershipRows.results) {
    const list = membershipsByCategory.get(row.categoryId) ?? [];
    list.push(row);
    membershipsByCategory.set(row.categoryId, list);
  }

  const encountersByCategory = new Map<string, typeof encounterRows.results>();
  for (const row of encounterRows.results) {
    const list = encountersByCategory.get(row.categoryId) ?? [];
    list.push(row);
    encountersByCategory.set(row.categoryId, list);
  }

  const setsByCategory = new Map<string, typeof setRows.results>();
  for (const row of setRows.results) {
    const list = setsByCategory.get(row.categoryId) ?? [];
    list.push(row);
    setsByCategory.set(row.categoryId, list);
  }

  for (const category of categories) {
    const format = normalizeStandardFormat(
      JSON.parse(category.configJson) as Partial<StandardCompetitionFormat>,
    );
    const entryMap = entriesByCategory.get(category.id) ?? new Map<string, TournamentEntry>();
    const byGroup = new Map<string, TournamentEntry[]>();

    for (const membership of membershipsByCategory.get(category.id) ?? []) {
      const entry = entryMap.get(membership.entryId);
      if (!entry) continue;
      const list = byGroup.get(membership.groupId) ?? [];
      list.push(entry);
      byGroup.set(membership.groupId, list);
    }

    const groups: TournamentGroup[] = (groupsByCategory.get(category.id) ?? []).map((group) => ({
      id: group.id,
      name: group.name,
      entries: byGroup.get(group.id) ?? [],
    }));

    const setsByMatch = new Map<string, Array<{ scoreA: number; scoreB: number }>>();
    for (const set of setsByCategory.get(category.id) ?? []) {
      const list = setsByMatch.get(set.matchId) ?? [];
      list.push({ scoreA: set.scoreA, scoreB: set.scoreB });
      setsByMatch.set(set.matchId, list);
    }

    const encounters: CompetitionEncounter[] = (encountersByCategory.get(category.id) ?? []).map((row) => ({
      id: row.id,
      stage: row.stage,
      groupId: row.groupId,
      groupName: row.groupName,
      roundLabel: row.roundLabel,
      roundNumber: row.roundNumber,
      legNumber: row.legNumber,
      entryA: row.entryAId ? entryMap.get(row.entryAId) ?? null : null,
      entryB: row.entryBId ? entryMap.get(row.entryBId) ?? null : null,
      sourceEncounterAId: row.sourceA,
      sourceEncounterBId: row.sourceB,
      sourceLoserAId: row.sourceLoserA,
      sourceLoserBId: row.sourceLoserB,
      status: row.status,
      winnerEntryId: row.winnerEntryId,
      scoreA: row.scoreA,
      scoreB: row.scoreB,
      sets: row.matchId ? setsByMatch.get(row.matchId) ?? [] : [],
      bestOf: row.bestOf === 3 ? 3 : 1,
      pointTarget:
        row.pointTarget ??
        (row.stage === "bronze" || row.stage === "final"
          ? format.medal.pointTarget
          : format.preliminary.pointTarget),
    }));

    result.set(category.id, {
      id: category.competitionId,
      categoryId: category.id,
      format,
      groups,
      encounters,
      finalGenerated: encounters.some((encounter) => encounter.stage !== "group"),
    });
  }

  return result;
}

type TeamScheduleMatchRow = {
  categoryId: string;
  matchId: string;
  encounterId: string;
  rubberKey: string;
  rubberOrder: number;
  bestOf: number;
  matchStatus: string;
  stage: string;
  legNumber: number;
  groupName: string | null;
  entryAId: string | null;
  sideA: string | null;
  entryBId: string | null;
  sideB: string | null;
  sourceEncounterAId: string | null;
  sourceEncounterBId: string | null;
  sourceLoserAId: string | null;
  sourceLoserBId: string | null;
};

async function buildTeamScheduleStatements(
  env: Env,
  tournament: TournamentRow,
  settings: TournamentSettingsRow,
  standardItems: Array<{ date: string; time: string; durationMinutes: number }>,
): Promise<D1PreparedStatement[]> {
  const [categories, matchRows] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.scheduled_date as scheduledDate,tc.sort_order as sortOrder,f.config_json as configJson
         FROM tournament_categories tc
         JOIN competitions c ON c.category_id=tc.id
         JOIN competition_format_versions f ON f.id=c.format_version_id
        WHERE tc.tournament_id=? AND tc.entry_type='team' AND tc.scheduled_date IS NOT NULL AND f.format_kind='team'
        ORDER BY tc.sort_order,tc.name`,
    ).bind(tournament.id).all<{ id: string; scheduledDate: string; sortOrder: number; configJson: string }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,m.id as matchId,m.encounter_id as encounterId,
              m.rubber_key as rubberKey,m.rubber_order as rubberOrder,m.best_of as bestOf,
              m.status as matchStatus,ce.stage,ce.leg_number as legNumber,g.name as groupName,
              ce.entry_a_id as entryAId,ea.display_name as sideA,ce.entry_b_id as entryBId,eb.display_name as sideB,
              ce.source_encounter_a_id as sourceEncounterAId,ce.source_encounter_b_id as sourceEncounterBId,
              ce.source_loser_a_id as sourceLoserAId,ce.source_loser_b_id as sourceLoserBId
         FROM matches m
         JOIN competition_encounters ce ON ce.id=m.encounter_id
         JOIN competitions c ON c.id=ce.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         JOIN competition_format_versions f ON f.id=c.format_version_id
         LEFT JOIN competition_groups g ON g.id=ce.group_id
         LEFT JOIN tournament_entries ea ON ea.id=ce.entry_a_id
         LEFT JOIN tournament_entries eb ON eb.id=ce.entry_b_id
        WHERE tc.tournament_id=? AND tc.entry_type='team' AND tc.scheduled_date IS NOT NULL
          AND f.format_kind='team'
        ORDER BY tc.sort_order,tc.name,COALESCE(g.sort_order,999),ce.leg_number,ce.round_number,
                 ce.created_at,m.rubber_order,m.id`,
    ).bind(tournament.id).all<TeamScheduleMatchRow>(),
  ]);
  if (!categories.results.length) return [];

  const rowsByCategory = new Map<string, TeamScheduleMatchRow[]>();
  for (const row of matchRows.results) {
    const list = rowsByCategory.get(row.categoryId) ?? [];
    list.push(row);
    rowsByCategory.set(row.categoryId, list);
  }

  const dayCursor = new Map<string, number>();
  for (const item of standardItems) {
    const end = unixFromLocal(item.date, item.time, tournament.timezone) + Math.max(5, item.durationMinutes) * 60;
    dayCursor.set(item.date, Math.max(dayCursor.get(item.date) ?? 0, end));
  }

  const statements: D1PreparedStatement[] = [];
  const baseDuration = Math.max(5, Number(settings.defaultMatchMinutes || 15));
  const restSeconds = Math.max(0, Math.trunc(settings.minimumRestSlots)) * baseDuration * 60;

  for (const category of categories.results) {
    const format: TeamFormat = parseTeamFormat(JSON.parse(category.configJson) as unknown);
    const rubberByKey = new Map(format.encounter.rubbers.map((rubber) => [rubber.key, rubber] as const));
    const rows = rowsByCategory.get(category.id) ?? [];
    if (!rows.length) continue;

    const encounters = new Map<string, TeamScheduleMatchRow[]>();
    const encounterOrder: string[] = [];
    for (const row of rows) {
      if (!encounters.has(row.encounterId)) encounterOrder.push(row.encounterId);
      const list = encounters.get(row.encounterId) ?? [];
      list.push(row);
      encounters.set(row.encounterId, list);
    }

    const dayStart = unixFromLocal(category.scheduledDate, settings.dailyStart, tournament.timezone);
    const categoryStart = Math.max(dayStart, dayCursor.get(category.scheduledDate) ?? 0);
    const courtAvailable = Array.from({ length: Math.max(1, tournament.courtCount) }, () => categoryStart);
    const nextEncounterAtByTeam = new Map<string, number>();
    const encounterEndById = new Map<string, number>();

    const schedulableEncounterIds = new Set(encounterOrder);
    const scheduleEncounterPool = (poolIds: string[]) => {
      const remaining = new Set(poolIds);
      while (remaining.size) {
        let selected: { encounterId: string; matchRows: TeamScheduleMatchRow[]; first: TeamScheduleMatchRow; court: number; start: number } | null = null;
        for (const encounterId of remaining) {
          const matchRows = encounters.get(encounterId) ?? [];
          const first = matchRows[0];
          if (!first) {
            remaining.delete(encounterId);
            continue;
          }
          const sourceIds = [first.sourceEncounterAId, first.sourceEncounterBId, first.sourceLoserAId, first.sourceLoserBId].filter((value): value is string => Boolean(value));
          const unresolvedDependency = sourceIds.some((sourceId) => schedulableEncounterIds.has(sourceId) && !encounterEndById.has(sourceId));
          if (unresolvedDependency) continue;
          const dependencyReady = sourceIds.reduce((latest, sourceId) => {
            const sourceEnd = encounterEndById.get(sourceId);
            return sourceEnd === undefined ? latest : Math.max(latest, sourceEnd + restSeconds);
          }, categoryStart);
          for (let courtIndex = 0; courtIndex < courtAvailable.length; courtIndex += 1) {
            const earliest = Math.max(
              courtAvailable[courtIndex] ?? categoryStart,
              dependencyReady,
              first.entryAId ? nextEncounterAtByTeam.get(first.entryAId) ?? categoryStart : categoryStart,
              first.entryBId ? nextEncounterAtByTeam.get(first.entryBId) ?? categoryStart : categoryStart,
            );
            if (!selected || earliest < selected.start) {
              selected = { encounterId, matchRows, first, court: courtIndex, start: earliest };
            }
          }
        }
        if (!selected) throw new Error("TEAM_SCHEDULE_DEPENDENCY_CYCLE");

        let cursor = selected.start;
        for (const match of selected.matchRows) {
          const definition = rubberByKey.get(match.rubberKey);
          const durationMinutes = Math.max(5, baseDuration * (Number(match.bestOf) === 3 ? 2 : 1));
          const end = cursor + durationMinutes * 60;
          const scheduleStatus = match.matchStatus === "finished" ? "completed" : match.matchStatus === "skipped" ? "cancelled" : "bound";
          statements.push(
            env.HUAU_DB.prepare(
              `INSERT INTO schedule_items
               (id,tournament_id,category_id,encounter_id,match_id,placeholder_key,stage,round_label,court_label,start_at,end_at,status,created_at,updated_at,version)
               VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,1)`,
            ).bind(
              uuid(), tournament.id, category.id, match.encounterId, match.matchId,
              match.stage, definition?.label ?? match.rubberKey, `Court ${selected.court + 1}`, cursor, end, scheduleStatus, unixNow(), unixNow(),
            ),
          );
          cursor = end;
        }
        courtAvailable[selected.court] = cursor;
        encounterEndById.set(selected.encounterId, cursor);
        if (selected.first.entryAId) nextEncounterAtByTeam.set(selected.first.entryAId, cursor + restSeconds);
        if (selected.first.entryBId) nextEncounterAtByTeam.set(selected.first.entryBId, cursor + restSeconds);
        remaining.delete(selected.encounterId);
      }
    };

    const groupLegs = [...new Set(encounterOrder
      .map((encounterId) => encounters.get(encounterId)?.[0])
      .filter((encounter): encounter is TeamScheduleMatchRow => encounter !== undefined && encounter.stage === "group")
      .map((encounter) => encounter.legNumber))].sort((a, b) => a - b);
    for (const legNumber of groupLegs) {
      scheduleEncounterPool(encounterOrder.filter((encounterId) => {
        const first = encounters.get(encounterId)?.[0];
        return first?.stage === "group" && first.legNumber === legNumber;
      }));
    }
    scheduleEncounterPool(encounterOrder.filter((encounterId) => encounters.get(encounterId)?.[0]?.stage !== "group"));
    dayCursor.set(category.scheduledDate, Math.max(...courtAvailable, dayCursor.get(category.scheduledDate) ?? categoryStart));
  }
  return statements;
}

async function regenerateTournamentSchedule(env: Env, tournament: TournamentRow, userId: string, dailyStart = "09:00") {
  const categoryRows = await env.HUAU_DB.prepare(
    `SELECT tc.id,c.id as competitionId,tc.scheduled_date as scheduledDate,tc.sort_order as sortOrder,
            f.config_json as configJson
       FROM tournament_categories tc
       JOIN competitions c ON c.category_id=tc.id
       JOIN competition_format_versions f ON f.id=c.format_version_id
      WHERE tc.tournament_id=? AND tc.scheduled_date IS NOT NULL AND f.format_kind='standard'
      ORDER BY tc.sort_order`,
  )
    .bind(tournament.id)
    .all<StandardScheduleCategoryRow>();
  const [tournamentSettings, competitionByCategory] = await Promise.all([
    readTournamentSettings(env, tournament.id),
    loadStandardScheduleCompetitions(env, tournament.id, categoryRows.results),
  ]);
  const categories: ScheduleCategory[] = [];
  for (const row of categoryRows.results) {
    const competition = competitionByCategory.get(row.id);
    if (!competition) continue;
    const config = JSON.parse(row.configJson) as { matchMinutes?: number };
    categories.push({
      categoryId: row.id,
      scheduledDate: row.scheduledDate,
      order: row.sortOrder,
      matchMinutes: Math.max(5, Number(config.matchMinutes ?? tournamentSettings.defaultMatchMinutes ?? 15)),
      competition,
    });
  }
  const schedule = generateTournamentSchedule({
    settings: {
      startDate: dateFromUnix(tournament.startAt),
      dailyStart: /^\d{2}:\d{2}$/.test(dailyStart) ? dailyStart : tournamentSettings.dailyStart,
      courtCount: tournament.courtCount,
      preferredRestSlots: Math.max(0, Math.trunc(tournamentSettings.minimumRestSlots)),
    },
    categories,
  });
  // The legacy scheduler reserves final-phase slots before qualifiers are known. Once
  // the bracket exists, bind those exact slots to the real encounters rather than
  // scheduling a second final phase or moving medal times.
  const finalQueues = new Map<string, Competition["encounters"]>();
  for (const [categoryId, competition] of competitionByCategory) {
    const actual = competition.encounters
      .filter((encounter) => encounter.stage !== "group" && encounter.status !== "bye" && encounter.status !== "skipped")
      .sort((a, b) => (a.roundNumber ?? 0) - (b.roundNumber ?? 0) || a.id.localeCompare(b.id));
    for (const encounter of actual) {
      const key = `${categoryId}|${encounter.stage}|${encounter.roundLabel ?? ""}`;
      const queue = finalQueues.get(key) ?? [];
      queue.push(encounter);
      finalQueues.set(key, queue);
    }
  }
  const primaryMatches = await env.HUAU_DB.prepare(
    `SELECT m.id,m.encounter_id as encounterId
       FROM matches m
       JOIN competition_encounters ce ON ce.id=m.encounter_id
       JOIN competitions c ON c.id=ce.competition_id
       JOIN tournament_categories tc ON tc.id=c.category_id
      WHERE tc.tournament_id=? AND tc.entry_type<>'team' AND m.rubber_order=1`,
  ).bind(tournament.id).all<{ id: string; encounterId: string }>();
  const primaryMatchByEncounter = new Map(primaryMatches.results.map((match) => [match.encounterId, match.id] as const));
  const statements: D1PreparedStatement[] = [
    env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE tournament_id=?`).bind(tournament.id),
  ];
  for (const item of schedule.items) {
    const start = unixFromLocal(item.date, item.time, tournament.timezone);
    const end = start + item.durationMinutes * 60;
    let encounterId = item.encounterId;
    if (item.reserved && !encounterId) {
      const key = `${item.categoryId}|${item.stage}|${item.roundLabel ?? ""}`;
      encounterId = finalQueues.get(key)?.shift()?.id ?? null;
    }
    const matchId = encounterId ? primaryMatchByEncounter.get(encounterId) ?? null : null;
    statements.push(
      env.HUAU_DB.prepare(
        `INSERT INTO schedule_items
         (id,tournament_id,category_id,encounter_id,match_id,placeholder_key,stage,round_label,court_label,start_at,end_at,status,created_at,updated_at,version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
      ).bind(
        uuid(), tournament.id, item.categoryId, encounterId, matchId,
        item.reserved && !encounterId ? `${item.categoryId}:${item.stage}:${item.blockIndex}:${item.court}` : null,
        item.stage, item.roundLabel, `Court ${item.court}`, start, end,
        encounterId ? "bound" : item.reserved ? "reserved" : "bound", unixNow(), unixNow(),
      ),
    );
  }
  const teamStatements = await buildTeamScheduleStatements(env, tournament, tournamentSettings, schedule.items);
  statements.push(...teamStatements);
  const revision = tournament.workingRevision + 1;
  statements.push(
    env.HUAU_DB.prepare(`UPDATE schedule_revisions SET is_current=0 WHERE tournament_id=?`).bind(tournament.id),
    env.HUAU_DB.prepare(
      `INSERT INTO schedule_revisions
       (id,tournament_id,revision_number,generated_from_structure_revision,created_by_user_id,created_at,is_current)
       VALUES (?,?,?,?,?,?,1)`,
    ).bind(uuid(), tournament.id, revision, revision, userId, unixNow()),
    env.HUAU_DB.prepare(
      `UPDATE tournaments SET status=CASE WHEN status='draft' THEN 'scheduled' ELSE status END,
              structure_locked=1,working_revision=?,updated_at=? WHERE id=?`,
    ).bind(revision, unixNow(), tournament.id),
  );
  await runBatches(env.HUAU_DB, statements);
  await invalidatePublicCatalogState(env, tournament.slug);
}

export async function regenerateTournamentScheduleForAdmin(env: Env, tournamentId: string, userId: string) {
  const tournament = await env.HUAU_DB.prepare(
    `SELECT id,organizer_organization_id as organizerOrganizationId,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,
            timezone,court_count as courtCount,public_participants as publicParticipants,public_live as publicLive,structure_locked as structureLocked,
            published_revision as publishedRevision,working_revision as workingRevision
       FROM tournaments WHERE id=?`,
  ).bind(tournamentId).first<TournamentRow>();
  if (!tournament) throw new Error("TOURNAMENT_NOT_FOUND");
  const settings = await readTournamentSettings(env, tournamentId);
  await regenerateTournamentSchedule(env, tournament, userId, settings.dailyStart);
}

async function tournamentDailyStart(env: Env, tournamentId: string): Promise<string> {
  const rows = await env.HUAU_DB.prepare(
    `SELECT f.config_json as configJson
       FROM tournament_categories tc
       JOIN competitions c ON c.category_id=tc.id
       JOIN competition_format_versions f ON f.id=c.format_version_id
      WHERE tc.tournament_id=? AND f.format_kind='standard' ORDER BY tc.sort_order LIMIT 1`,
  ).bind(tournamentId).all<{ configJson: string }>();
  const first = rows.results[0];
  if (!first) return "09:00";
  try {
    const config = JSON.parse(first.configJson) as { dailyStart?: string };
    return /^\d{2}:\d{2}$/.test(config.dailyStart ?? "") ? config.dailyStart! : "09:00";
  } catch {
    return "09:00";
  }
}


type WorkspaceCategoryRow = {
  id: string;
  name: string;
  entryType: "individual" | "pair" | "team";
  competitionGender: string | null;
  minAge: number | null;
  maxAge: number | null;
  duprMax?: number | null;
  maxEntries: number | null;
  registrationStatus: "closed" | "open" | "waitlist_only";
  priceScope: "free" | "per_entry" | "per_person";
  priceMinor: number | null;
  currency: string | null;
  scheduledDate: string | null;
  sortOrder: number;
  structureLocked: number;
  formatVersionId: string | null;
  configJson: string | null;
  competitionStatus: string | null;
  entryCount: number;
  assignedPlayerCount: number;
  pairIssueCount: number;
  groupMatchCount: number;
  finishedGroupMatchCount: number;
  finalMatchCount: number;
};

function workspaceTournamentPatch(tournament: TournamentRow) {
  return {
    status: tournament.status,
    structureLocked: tournament.structureLocked,
    publishedRevision: tournament.publishedRevision,
    workingRevision: tournament.workingRevision,
  };
}

async function tournamentWorkspaceCore(env: Env, tournament: TournamentRow) {
  const [settings, categoryBase, entryCounts, assignmentCounts, pairIssues, encounterCounts, summary, hero] = await Promise.all([
    readTournamentSettings(env, tournament.id),
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.name,tc.entry_type as entryType,tc.competition_gender as competitionGender,tc.min_age as minAge,tc.max_age as maxAge,tc.dupr_max as duprMax,
              tc.max_entries as maxEntries,tc.registration_status as registrationStatus,tc.price_scope as priceScope,tc.price_minor as priceMinor,
              tc.currency,tc.scheduled_date as scheduledDate,tc.sort_order as sortOrder,tc.structure_locked as structureLocked,
              tc.format_version_id as formatVersionId,f.config_json as configJson,c.status as competitionStatus
         FROM tournament_categories tc
         LEFT JOIN competitions c ON c.category_id=tc.id
         LEFT JOIN competition_format_versions f ON f.id=COALESCE(c.format_version_id,tc.format_version_id)
        WHERE tc.tournament_id=? ORDER BY tc.sort_order,tc.name`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT e.category_id as categoryId,COUNT(*) as entryCount
         FROM tournament_entries e JOIN tournament_categories tc ON tc.id=e.category_id
        WHERE tc.tournament_id=? AND e.status NOT IN ('withdrawn','rejected') GROUP BY e.category_id`,
    ).bind(tournament.id).all<{ categoryId: string; entryCount: number }>(),
    env.HUAU_DB.prepare(
      `SELECT pc.category_id as categoryId,COUNT(*) as assignedPlayerCount
         FROM tournament_player_categories pc JOIN tournament_categories tc ON tc.id=pc.category_id
        WHERE tc.tournament_id=? GROUP BY pc.category_id`,
    ).bind(tournament.id).all<{ categoryId: string; assignedPlayerCount: number }>(),
    env.HUAU_DB.prepare(
      `SELECT pc.category_id as categoryId,COUNT(*) as pairIssueCount
         FROM tournament_player_categories pc JOIN tournament_categories tc ON tc.id=pc.category_id
        WHERE tc.tournament_id=? AND tc.entry_type='pair'
          AND (pc.partner_profile_id IS NULL OR NOT EXISTS (
            SELECT 1 FROM tournament_player_categories reciprocal
             WHERE reciprocal.player_profile_id=pc.partner_profile_id
               AND reciprocal.category_id=pc.category_id
               AND reciprocal.partner_profile_id=pc.player_profile_id
          ))
        GROUP BY pc.category_id`,
    ).bind(tournament.id).all<{ categoryId: string; pairIssueCount: number }>(),
    env.HUAU_DB.prepare(
      `SELECT c.category_id as categoryId,
              SUM(CASE WHEN ce.stage='group' THEN 1 ELSE 0 END) as groupMatchCount,
              SUM(CASE WHEN ce.stage='group' AND ce.status='finished' THEN 1 ELSE 0 END) as finishedGroupMatchCount,
              SUM(CASE WHEN ce.stage<>'group' THEN 1 ELSE 0 END) as finalMatchCount
         FROM competition_encounters ce JOIN competitions c ON c.id=ce.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
        WHERE tc.tournament_id=? GROUP BY c.category_id`,
    ).bind(tournament.id).all<{ categoryId: string; groupMatchCount: number; finishedGroupMatchCount: number; finalMatchCount: number }>(),
    env.HUAU_DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM tournament_player_profiles WHERE tournament_id=?) as playerCount,
         (SELECT COUNT(*)
            FROM competition_encounters ce
            JOIN competitions c ON c.id=ce.competition_id
            JOIN tournament_categories tc ON tc.id=c.category_id
           WHERE tc.tournament_id=? AND tc.entry_type<>'team' AND ce.status='finished') as completedStandardMatches`,
    ).bind(tournament.id, tournament.id).first<{ playerCount: number; completedStandardMatches: number }>(),
    env.HUAU_DB.prepare(`SELECT public_hero_r2_key as publicHeroR2Key FROM tournaments WHERE id=?`)
      .bind(tournament.id).first<{ publicHeroR2Key: string | null }>(),
  ]);

  const entriesByCategory = new Map(entryCounts.results.map((row) => [row.categoryId, Number(row.entryCount || 0)] as const));
  const assignedByCategory = new Map(assignmentCounts.results.map((row) => [row.categoryId, Number(row.assignedPlayerCount || 0)] as const));
  const issuesByCategory = new Map(pairIssues.results.map((row) => [row.categoryId, Number(row.pairIssueCount || 0)] as const));
  const encountersByCategory = new Map(encounterCounts.results.map((row) => [row.categoryId, row] as const));
  const categories = (categoryBase.results as Array<Omit<WorkspaceCategoryRow, "entryCount" | "assignedPlayerCount" | "pairIssueCount" | "groupMatchCount" | "finishedGroupMatchCount" | "finalMatchCount">>).map((category) => {
    const metrics = encountersByCategory.get(category.id);
    return {
      ...category,
      entryCount: entriesByCategory.get(category.id) ?? 0,
      assignedPlayerCount: assignedByCategory.get(category.id) ?? 0,
      pairIssueCount: issuesByCategory.get(category.id) ?? 0,
      groupMatchCount: Number(metrics?.groupMatchCount ?? 0),
      finishedGroupMatchCount: Number(metrics?.finishedGroupMatchCount ?? 0),
      finalMatchCount: Number(metrics?.finalMatchCount ?? 0),
    };
  });

  return {
    tournament: { ...tournament, publicHeroR2Key: hero?.publicHeroR2Key ?? null },
    settings,
    categories,
    summary: {
      playerCount: Number(summary?.playerCount ?? 0),
      completedStandardMatches: Number(summary?.completedStandardMatches ?? 0),
      pairIssueCount: categories.reduce((total, category) => total + category.pairIssueCount, 0),
    },
  };
}

async function tournamentWorkspaceParticipants(env: Env, tournament: TournamentRow, includeDuprId = false) {
  const [players, playerCategories] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT p.id,p.tournament_id as tournamentId,p.organization_person_id as organizationPersonId,op.user_id as userId,p.display_name as displayName,p.club,p.contact,
              p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles${includeDuprId ? ",CASE WHEN op.user_id IS NULL THEN p.dupr_id ELSE up.dupr_id END as duprId,CASE WHEN op.user_id IS NOT NULL THEN COALESCE(NULLIF(TRIM(u.email),''),NULLIF(TRIM(op.email),'')) ELSE COALESCE(NULLIF(TRIM(op.email),''),CASE WHEN INSTR(p.contact,'@')>0 THEN p.contact END) END as accountEmail,CASE WHEN op.user_id IS NOT NULL THEN CASE WHEN INSTR(COALESCE(up.phone,''),'@')=0 THEN NULLIF(TRIM(up.phone),'') END ELSE CASE WHEN INSTR(COALESCE(op.phone,''),'@')=0 THEN NULLIF(TRIM(op.phone),'') END END as phone" : ""},p.payment_status as paymentStatus,p.player_status as playerStatus,
              COALESCE(op.sport_gender,'unspecified') as sportGender,p.notes,p.sort_order as sortOrder,p.created_at as createdAt,p.updated_at as updatedAt
         FROM tournament_player_profiles p LEFT JOIN organization_people op ON op.id=p.organization_person_id${includeDuprId ? ' LEFT JOIN user_profiles up ON up.user_id=op.user_id LEFT JOIN "user" u ON u.id=op.user_id' : ""}
        WHERE p.tournament_id=? ORDER BY p.sort_order,p.display_name`,
    ).bind(tournament.id).all<PlayerProfileRow>(),
    loadPlayerAssignments(env, tournament.id),
  ]);
  return {
    workingRevision: tournament.workingRevision,
    tournamentPatch: workspaceTournamentPatch(tournament),
    players: players.results,
    playerCategories,
  };
}

async function tournamentWorkspaceSchedule(env: Env, tournament: TournamentRow) {
  const schedule = await env.HUAU_DB.prepare(
    `SELECT si.id,si.category_id as categoryId,tc.name as categoryName,tc.entry_type as categoryEntryType,si.encounter_id as encounterId,si.match_id as matchId,
            si.stage,si.round_label as roundLabel,si.court_label as courtLabel,si.start_at as startAt,si.end_at as endAt,si.status,
            ce.group_id as groupId,g.name as groupName,ce.leg_number as legNumber,
            ce.entry_a_id as entryAId,ea.display_name as sideA,ce.entry_b_id as entryBId,eb.display_name as sideB,
            m.rubber_key as rubberKey,m.rubber_order as rubberOrder,m.mode as matchMode,m.competition_gender as matchGender,m.best_of as bestOf
       FROM schedule_items si JOIN tournament_categories tc ON tc.id=si.category_id
       LEFT JOIN competition_encounters ce ON ce.id=si.encounter_id LEFT JOIN competition_groups g ON g.id=ce.group_id
       LEFT JOIN tournament_entries ea ON ea.id=ce.entry_a_id LEFT JOIN tournament_entries eb ON eb.id=ce.entry_b_id
       LEFT JOIN matches m ON m.id=si.match_id
      WHERE si.tournament_id=? ORDER BY si.start_at,si.court_label`,
  ).bind(tournament.id).all();
  return {
    workingRevision: tournament.workingRevision,
    tournamentPatch: workspaceTournamentPatch(tournament),
    schedule: schedule.results,
  };
}

async function tournamentWorkspaceRecovery(env: Env, tournament: TournamentRow) {
  const snapshots = await env.HUAU_DB.prepare(
    `SELECT s.id,s.scope_type as scopeType,s.scope_id as scopeId,s.reason,s.revision,s.created_at as createdAt,tc.name as categoryName
       FROM tournament_snapshots s LEFT JOIN tournament_categories tc ON tc.id=s.scope_id
      WHERE s.tournament_id=? ORDER BY s.created_at DESC LIMIT 50`,
  ).bind(tournament.id).all();
  return {
    workingRevision: tournament.workingRevision,
    tournamentPatch: workspaceTournamentPatch(tournament),
    snapshots: snapshots.results,
  };
}

async function tournamentWorkspaceStandard(env: Env, tournament: TournamentRow) {
  const [formatRowsRaw, entries, groups, matchRowsRaw, drawSessions, sets] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.format_version_id as formatVersionId,c.id as competitionId,c.status as competitionStatus,
              f.config_json as configJson
         FROM tournament_categories tc
         LEFT JOIN competitions c ON c.category_id=tc.id
         LEFT JOIN competition_format_versions f ON f.id=COALESCE(c.format_version_id,tc.format_version_id)
        WHERE tc.tournament_id=? AND tc.entry_type<>'team'
        ORDER BY tc.sort_order,tc.name`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT e.id,e.category_id as categoryId,e.display_name as displayName,e.entry_type as entryType,e.status,
              COALESCE(e.seed_rating,0) as seedRating,e.source_kind as sourceKind,e.source_key as sourceKey,
              GROUP_CONCAT(TRIM(p.first_name || ' ' || p.last_name),' · ') as members,
              GROUP_CONCAT(em.organization_person_id,'|') as participantIds
         FROM tournament_entries e
         LEFT JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
         LEFT JOIN organization_people p ON p.id=em.organization_person_id
         JOIN tournament_categories tc ON tc.id=e.category_id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team' AND e.status IN ('ready','confirmed')
        GROUP BY e.id ORDER BY e.created_at`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT g.id,g.name,c.category_id as categoryId,ge.entry_id as entryId,e.display_name as entryName,ge.sort_order as sortOrder,ge.seed
         FROM competition_groups g JOIN competitions c ON c.id=g.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         LEFT JOIN competition_group_entries ge ON ge.group_id=g.id
         LEFT JOIN tournament_entries e ON e.id=ge.entry_id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team'
        ORDER BY c.category_id,g.sort_order,ge.sort_order`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT ce.id as encounterId,ce.competition_id as competitionId,c.category_id as categoryId,tc.name as categoryName,
              ce.stage,ce.group_id as groupId,g.name as groupName,ce.round_label as roundLabel,ce.round_number as roundNumber,ce.leg_number as legNumber,
              ce.entry_a_id as entryAId,ea.display_name as sideA,ce.entry_b_id as entryBId,eb.display_name as sideB,
              ce.source_encounter_a_id as sourceA,ce.source_encounter_b_id as sourceB,
              ce.source_loser_a_id as sourceLoserA,ce.source_loser_b_id as sourceLoserB,
              ce.status,ce.winner_entry_id as winnerEntryId,m.id as matchId,m.best_of as bestOf,m.point_target as pointTarget,m.scoring_mode as scoringMode,
              mr.score_a as scoreA,mr.score_b as scoreB,mr.result_status as resultStatus,
              si.start_at as scheduleStart,si.end_at as scheduleEnd,si.court_label as courtLabel
         FROM competition_encounters ce JOIN competitions c ON c.id=ce.competition_id JOIN tournament_categories tc ON tc.id=c.category_id
         LEFT JOIN competition_groups g ON g.id=ce.group_id LEFT JOIN tournament_entries ea ON ea.id=ce.entry_a_id
         LEFT JOIN tournament_entries eb ON eb.id=ce.entry_b_id LEFT JOIN matches m ON m.encounter_id=ce.id AND m.rubber_order=1
         LEFT JOIN match_results mr ON mr.match_id=m.id LEFT JOIN schedule_items si ON si.encounter_id=ce.id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team'
        ORDER BY COALESCE(si.start_at,9223372036854775807),tc.sort_order,
                 CASE ce.stage WHEN 'group' THEN 0 WHEN 'playoff' THEN 1 WHEN 'consolation' THEN 2 WHEN 'bronze' THEN 3 ELSE 4 END,
                 ce.round_number,ce.created_at`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT ds.category_id as categoryId,ds.status,ds.state_json as stateJson,ds.updated_at as updatedAt
         FROM tournament_draw_sessions ds JOIN tournament_categories tc ON tc.id=ds.category_id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team'`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT s.match_id as matchId,s.set_number as setNumber,s.score_a as scoreA,s.score_b as scoreB,s.winner_side as winnerSide
         FROM match_sets s JOIN matches m ON m.id=s.match_id JOIN competition_encounters ce ON ce.id=m.encounter_id
         JOIN competitions c ON c.id=ce.competition_id JOIN tournament_categories tc ON tc.id=c.category_id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team' ORDER BY s.match_id,s.set_number`,
    ).bind(tournament.id).all(),
  ]);

  type FormatRow = { id:string;formatVersionId:string|null;competitionId:string|null;competitionStatus:string|null;configJson:string|null };
  type EntryRow = { id:string;categoryId:string;displayName:string;seedRating:number };
  type GroupRow = { id:string;name:string;categoryId:string;entryId:string|null;entryName:string|null;sortOrder:number|null;seed:number|null };
  type MatchRow = {
    encounterId:string;competitionId:string;categoryId:string;categoryName:string;stage:string;groupId:string|null;groupName:string|null;
    roundLabel:string|null;roundNumber:number|null;legNumber:number;entryAId:string|null;sideA:string|null;entryBId:string|null;sideB:string|null;
    sourceA:string|null;sourceB:string|null;sourceLoserA:string|null;sourceLoserB:string|null;status:string;winnerEntryId:string|null;
    matchId:string|null;bestOf:number|null;pointTarget:number|null;scoringMode:string|null;scoreA:number|null;scoreB:number|null;resultStatus:string|null;
    scheduleStart:number|null;scheduleEnd:number|null;courtLabel:string|null;
    sets?:Array<{setNumber:number;scoreA:number;scoreB:number;winnerSide:string}>;
  };
  type SetRow = { matchId:string;setNumber:number;scoreA:number;scoreB:number;winnerSide:string };

  const formatRows = formatRowsRaw.results as FormatRow[];
  const entryRows = entries.results as EntryRow[];
  const groupRows = groups.results as GroupRow[];
  const matchRows = matchRowsRaw.results as MatchRow[];
  const setRows = sets.results as SetRow[];
  const setsByMatch = new Map<string,SetRow[]>();
  for (const set of setRows) {
    const list = setsByMatch.get(set.matchId) ?? [];
    list.push(set);
    setsByMatch.set(set.matchId,list);
  }
  for (const match of matchRows) {
    match.sets = match.matchId ? (setsByMatch.get(match.matchId) ?? []).map((set) => ({
      setNumber:set.setNumber,scoreA:set.scoreA,scoreB:set.scoreB,winnerSide:set.winnerSide,
    })) : [];
  }

  const standings:Array<Record<string,unknown>>=[];
  const crossGroup:Array<Record<string,unknown>>=[];
  const competitionModels:Competition[]=[];
  for (const row of formatRows) {
    if (!row.competitionId || !row.configJson) continue;
    let format:StandardCompetitionFormat;
    try { format=normalizeStandardFormat(JSON.parse(row.configJson) as Partial<StandardCompetitionFormat>); }
    catch { continue; }
    const models:TournamentEntry[]=entryRows.filter((entry)=>entry.categoryId===row.id).map((entry)=>({
      id:entry.id,name:entry.displayName,rating:Number(entry.seedRating||0),participantIds:[],
    }));
    const entryMap=new Map(models.map((entry)=>[entry.id,entry] as const));
    const categoryGroupRows=groupRows.filter((group)=>group.categoryId===row.id);
    const groupIds=[...new Set(categoryGroupRows.map((group)=>group.id))];
    const competitionGroups:TournamentGroup[]=groupIds.map((groupId)=>({
      id:groupId,
      name:categoryGroupRows.find((group)=>group.id===groupId)?.name??"",
      entries:categoryGroupRows.filter((group)=>group.id===groupId&&group.entryId)
        .map((group)=>entryMap.get(group.entryId!)).filter((entry):entry is TournamentEntry=>Boolean(entry)),
    }));
    const categoryMatches=matchRows.filter((match)=>match.categoryId===row.id);
    const encounters:CompetitionEncounter[]=categoryMatches.map((match)=>({
      id:match.encounterId,
      stage:match.stage as CompetitionEncounter["stage"],
      groupId:match.groupId,groupName:match.groupName,roundLabel:match.roundLabel,roundNumber:match.roundNumber,legNumber:match.legNumber,
      entryA:match.entryAId?entryMap.get(match.entryAId)??null:null,
      entryB:match.entryBId?entryMap.get(match.entryBId)??null:null,
      sourceEncounterAId:match.sourceA,sourceEncounterBId:match.sourceB,sourceLoserAId:match.sourceLoserA,sourceLoserBId:match.sourceLoserB,
      status:match.status as CompetitionEncounter["status"],winnerEntryId:match.winnerEntryId,scoreA:match.scoreA,scoreB:match.scoreB,
      sets:(match.sets??[]).map((set)=>({scoreA:set.scoreA,scoreB:set.scoreB})),bestOf:match.bestOf===3?3:1,
      pointTarget:match.pointTarget??(match.stage==="bronze"||match.stage==="final"?format.medal.pointTarget:format.preliminary.pointTarget),
    }));
    const competition:Competition={id:row.competitionId,categoryId:row.id,format,groups:competitionGroups,encounters,finalGenerated:encounters.some((encounter)=>encounter.stage!=="group")};
    competitionModels.push(competition);
    for (const group of competition.groups) {
      const rows=calculateGroupStandings(competition,group.id);
      standings.push({categoryId:row.id,groupId:group.id,groupName:group.name,rows:rows.map((standing,index)=>({
        position:index+1,entryId:standing.entry.id,name:standing.entry.name,played:standing.played,wins:standing.wins,losses:standing.losses,
        scored:standing.scored,conceded:standing.conceded,diff:standing.diff,rating:standing.entry.rating,
      }))});
      rows.forEach((standing,index)=>{
        const stats=crossGroupStatsForEntry(competition,group.id,standing.entry.id);
        if(!stats)return;
        crossGroup.push({categoryId:row.id,groupId:group.id,groupName:group.name,position:index+1,entryId:standing.entry.id,name:standing.entry.name,
          played:stats.played,wins:stats.wins,winRate:stats.winRate,diff:stats.diff,diffPerMatch:stats.diffPerMatch,scored:stats.scored,
          scoredPerMatch:stats.scoredPerMatch,method:stats.method,ignoredEncounterIds:stats.ignoredEncounterIds});
      });
    }
  }

  const categoryProgress=formatRows.map((row)=>{
    const categoryMatches=matchRows.filter((match)=>match.categoryId===row.id);
    return {
      id:row.id,formatVersionId:row.formatVersionId,configJson:row.configJson,competitionStatus:row.competitionStatus,
      groupMatchCount:categoryMatches.filter((match)=>match.stage==="group").length,
      finishedGroupMatchCount:categoryMatches.filter((match)=>match.stage==="group"&&match.status==="finished").length,
      finalMatchCount:categoryMatches.filter((match)=>match.stage!=="group").length,
    };
  });

  return {
    workingRevision:tournament.workingRevision,
    tournamentPatch:workspaceTournamentPatch(tournament),
    entries:entries.results,groups:groups.results,matches:matchRows,drawSessions:drawSessions.results,standings,crossGroup,categoryProgress,competitions:competitionModels,
  };
}




/* phase9-local-workspace-batch */
type WorkspaceStandardResultOperation = {
  kind: "standard_result";
  matchId: string;
  result: { scoreA: number; scoreB: number } | { sets: Array<{ scoreA: number; scoreB: number }> };
};

type WorkspaceCommitBody = {
  baseRevision?: number;
  operations?: WorkspaceStandardResultOperation[];
  confirmImpact?: boolean;
};

async function tournamentWorkspaceBundle(env: Env, tournament: TournamentRow, includeDuprId = false) {
  const [core, participants, standard, schedule, recovery] = await Promise.all([
    tournamentWorkspaceCore(env, tournament),
    tournamentWorkspaceParticipants(env, tournament, includeDuprId),
    tournamentWorkspaceStandard(env, tournament),
    tournamentWorkspaceSchedule(env, tournament),
    tournamentWorkspaceRecovery(env, tournament),
  ]);
  return {
    baseRevision: tournament.workingRevision,
    core,
    participants,
    standard,
    schedule,
    recovery,
  };
}

async function reloadTournamentRow(env: Env, tournamentId: string): Promise<TournamentRow | null> {
  return env.HUAU_DB.prepare(
    `SELECT id, organizer_organization_id as organizerOrganizationId, name, slug, sport, status, visibility,
            start_at as startAt, end_at as endAt, timezone, court_count as courtCount,
            public_participants as publicParticipants, public_live as publicLive,
            structure_locked as structureLocked, published_revision as publishedRevision,
            working_revision as workingRevision
       FROM tournaments WHERE id=?`,
  ).bind(tournamentId).first<TournamentRow>();
}

type WorkspaceMatchMeta = {
  matchId: string;
  encounterId: string;
  categoryId: string;
  tournamentId: string;
  stage: string;
  bestOf: number;
  hadResult: number;
  competitionId: string;
  categoryName: string;
  entryType: "individual" | "pair";
  competitionGender: CategoryRow["competitionGender"];
  minAge: number | null;
  maxAge: number | null;
  maxEntries: number | null;
  registrationStatus: CategoryRow["registrationStatus"];
  priceScope: CategoryRow["priceScope"];
  priceMinor: number | null;
  currency: string | null;
  scheduledDate: string | null;
  sortOrder: number;
  structureLocked: number;
  formatVersionId: string | null;
};

function workspaceCategoryFromMatch(row: WorkspaceMatchMeta): CategoryRow {
  return {
    id: row.categoryId,
    tournamentId: row.tournamentId,
    name: row.categoryName,
    entryType: row.entryType,
    competitionGender: row.competitionGender,
    minAge: row.minAge,
    maxAge: row.maxAge,
    maxEntries: row.maxEntries,
    registrationStatus: row.registrationStatus,
    priceScope: row.priceScope,
    priceMinor: row.priceMinor,
    currency: row.currency,
    scheduledDate: row.scheduledDate,
    sortOrder: row.sortOrder,
    structureLocked: row.structureLocked,
    formatVersionId: row.formatVersionId,
  };
}

function workspaceResultInput(
  operation: WorkspaceStandardResultOperation,
  bestOf: number,
): EncounterResultInput {
  if (bestOf === 3) {
    if (!("sets" in operation.result) || !Array.isArray(operation.result.sets)) throw new Error("INVALID_SET_COUNT");
    const sets = operation.result.sets.map((set) => ({
      scoreA: Number(set.scoreA),
      scoreB: Number(set.scoreB),
    }));
    if (sets.some((set) => !Number.isInteger(set.scoreA) || !Number.isInteger(set.scoreB) || set.scoreA < 0 || set.scoreB < 0)) {
      throw new Error("INVALID_SCORE");
    }
    return { sets };
  }
  if (!("scoreA" in operation.result) || !("scoreB" in operation.result)) throw new Error("INVALID_SCORE");
  const scoreA = Number(operation.result.scoreA);
  const scoreB = Number(operation.result.scoreB);
  if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) || scoreA < 0 || scoreB < 0) throw new Error("INVALID_SCORE");
  return { scoreA, scoreB };
}

async function commitTournamentWorkspace(
  request: Request,
  env: Env,
  accessResult: { user: CurrentUser; tournament: TournamentRow },
): Promise<Response> {
  const body: WorkspaceCommitBody = await readJson<WorkspaceCommitBody>(request).catch(() => ({}));
  const baseRevision = Number(body.baseRevision);
  if (!Number.isInteger(baseRevision) || baseRevision < 0) {
    return json({ ok: false, code: "WORKSPACE_BASE_REVISION_REQUIRED" }, { status: 400 });
  }
  if (baseRevision !== accessResult.tournament.workingRevision) {
    return json({
      ok: false,
      code: "WORKSPACE_REVISION_CONFLICT",
      serverRevision: accessResult.tournament.workingRevision,
      impact: "El torneo cambió en otro dispositivo. Actualizá el workspace antes de guardar para no pisar cambios.",
    }, { status: 409 });
  }

  const rawOperations = Array.isArray(body.operations) ? body.operations.slice(0, 150) : [];
  const byMatch = new Map<string, WorkspaceStandardResultOperation>();
  for (const operation of rawOperations) {
    if (!operation || operation.kind !== "standard_result" || typeof operation.matchId !== "string" || !operation.matchId) {
      return json({ ok: false, code: "INVALID_WORKSPACE_OPERATION" }, { status: 400 });
    }
    byMatch.set(operation.matchId, operation);
  }
  const operations = [...byMatch.values()];
  if (!operations.length) {
    return json({ ok: true, ...(await tournamentWorkspaceBundle(env, accessResult.tournament, true)) });
  }

  const matchIds = operations.map((operation) => operation.matchId);
  const metadata: WorkspaceMatchMeta[] = [];
  for (let index = 0; index < matchIds.length; index += 50) {
    const chunk = matchIds.slice(index, index + 50);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await env.HUAU_DB.prepare(
      `SELECT m.id as matchId,ce.id as encounterId,tc.id as categoryId,tc.tournament_id as tournamentId,
              ce.stage,m.best_of as bestOf,CASE WHEN mr.match_id IS NULL THEN 0 ELSE 1 END as hadResult,
              c.id as competitionId,tc.name as categoryName,tc.entry_type as entryType,
              tc.competition_gender as competitionGender,tc.min_age as minAge,tc.max_age as maxAge,
              tc.max_entries as maxEntries,tc.registration_status as registrationStatus,tc.price_scope as priceScope,
              tc.price_minor as priceMinor,tc.currency,tc.scheduled_date as scheduledDate,tc.sort_order as sortOrder,
              tc.structure_locked as structureLocked,tc.format_version_id as formatVersionId
         FROM matches m
         JOIN competition_encounters ce ON ce.id=m.encounter_id
         JOIN competitions c ON c.id=ce.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id
         LEFT JOIN match_results mr ON mr.match_id=m.id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team' AND m.id IN (${placeholders})`,
    ).bind(accessResult.tournament.id, ...chunk).all<WorkspaceMatchMeta>();
    metadata.push(...rows.results);
  }
  if (metadata.length !== matchIds.length) {
    return json({ ok: false, code: "WORKSPACE_MATCH_NOT_FOUND" }, { status: 404 });
  }

  const metaByMatch = new Map(metadata.map((row) => [row.matchId, row] as const));
  const operationsByCategory = new Map<string, WorkspaceStandardResultOperation[]>();
  for (const operation of operations) {
    const meta = metaByMatch.get(operation.matchId);
    if (!meta) return json({ ok: false, code: "WORKSPACE_MATCH_NOT_FOUND" }, { status: 404 });
    const list = operationsByCategory.get(meta.categoryId) ?? [];
    list.push(operation);
    operationsByCategory.set(meta.categoryId, list);
  }

  const originalByCategory = new Map<string, Competition>();
  const workingByCategory = new Map<string, Competition>();
  const categoryById = new Map<string, CategoryRow>();
  const resetFinalPhase = new Set<string>();
  const snapshotBeforeCorrection = new Set<string>();

  for (const [categoryId, categoryOperations] of operationsByCategory) {
    const firstMeta = metaByMatch.get(categoryOperations[0]!.matchId)!;
    const category = workspaceCategoryFromMatch(firstMeta);
    categoryById.set(categoryId, category);
    const serverCompetition = await loadCompetition(env, categoryId);
    if (!serverCompetition) return json({ ok: false, code: "COMPETITION_NOT_FOUND" }, { status: 404 });

    const correctingGroupWithFinal = categoryOperations.some((operation) => {
      const row = metaByMatch.get(operation.matchId)!;
      return row.stage === "group" && row.hadResult === 1 && serverCompetition.finalGenerated;
    });
    if (correctingGroupWithFinal) {
      if (categoryOperations.some((operation) => metaByMatch.get(operation.matchId)!.stage !== "group")) {
        return json({
          ok: false,
          code: "WORKSPACE_MIXED_FINAL_CORRECTION",
          impact: "Guardá primero la corrección de grupos y después cargá resultados de la fase final regenerada.",
        }, { status: 409 });
      }
      const finishedFinal = serverCompetition.encounters.some(
        (encounter) => encounter.stage !== "group" && encounter.status === "finished",
      );
      if (finishedFinal && !body.confirmImpact) {
        return json({
          ok: false,
          code: "STRUCTURE_CHANGE_CONFIRM_REQUIRED",
          impact: "Corregir estos resultados cambia los clasificados y una llave ya iniciada. HUAU guardará un snapshot y regenerará la fase final.",
        }, { status: 409 });
      }
      resetFinalPhase.add(categoryId);
    }
    if (categoryOperations.some((operation) => metaByMatch.get(operation.matchId)!.hadResult === 1)) {
      snapshotBeforeCorrection.add(categoryId);
    }

    const baseCompetition: Competition = resetFinalPhase.has(categoryId)
      ? {
          ...serverCompetition,
          encounters: serverCompetition.encounters.filter((encounter) => encounter.stage === "group"),
          finalGenerated: false,
        }
      : serverCompetition;
    originalByCategory.set(categoryId, baseCompetition);

    let working = baseCompetition;
    try {
      for (const operation of categoryOperations) {
        const row = metaByMatch.get(operation.matchId)!;
        working = withEncounterResult(working, row.encounterId, workspaceResultInput(operation, row.bestOf));
      }
    } catch (error) {
      return json({ ok: false, code: error instanceof Error ? error.message : "INVALID_RESULT" }, { status: 400 });
    }
    workingByCategory.set(categoryId, working);
  }

  // All result validation happens before the first state-changing write.
  for (const categoryId of snapshotBeforeCorrection) {
    const category = categoryById.get(categoryId)!;
    await snapshotCategory(
      env,
      accessResult.tournament,
      category,
      accessResult.user.id,
      "Before local workspace result correction",
    );
  }

  const stamp = unixNow();
  const statements: D1PreparedStatement[] = [];

  for (const categoryId of resetFinalPhase) {
    const firstOperation = operationsByCategory.get(categoryId)![0]!;
    const meta = metaByMatch.get(firstOperation.matchId)!;
    statements.push(
      env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=? AND stage!='group'`).bind(categoryId),
      env.HUAU_DB.prepare(`DELETE FROM competition_encounters WHERE competition_id=? AND stage!='group'`).bind(meta.competitionId),
      env.HUAU_DB.prepare(
        `UPDATE competitions SET status='group_stage',updated_at=?,structure_revision=structure_revision+1 WHERE id=?`,
      ).bind(stamp, meta.competitionId),
    );
  }

  for (const [categoryId, working] of workingByCategory) {
    const before = originalByCategory.get(categoryId)!;
    for (const encounter of working.encounters) {
      const previous = before.encounters.find((candidate) => candidate.id === encounter.id);
      if (!previous) continue;
      const changed =
        previous.entryA?.id !== encounter.entryA?.id ||
        previous.entryB?.id !== encounter.entryB?.id ||
        previous.status !== encounter.status ||
        previous.winnerEntryId !== encounter.winnerEntryId;
      if (!changed) continue;
      statements.push(
        env.HUAU_DB.prepare(
          `UPDATE competition_encounters
              SET entry_a_id=?,entry_b_id=?,status=?,winner_entry_id=?,updated_at=?,version=version+1
            WHERE id=?`,
        ).bind(
          encounter.entryA?.id ?? null,
          encounter.entryB?.id ?? null,
          encounter.status,
          encounter.winnerEntryId,
          stamp,
          encounter.id,
        ),
        env.HUAU_DB.prepare(
          `UPDATE matches
              SET side_a_label=?,side_b_label=?,
                  status=CASE WHEN ? IN ('finished','bye','skipped') THEN 'finished' WHEN ?='ready' THEN 'ready' ELSE status END,
                  updated_at=?,version=version+1
            WHERE encounter_id=?`,
        ).bind(
          encounter.entryA?.name ?? null,
          encounter.entryB?.name ?? null,
          encounter.status,
          encounter.status,
          stamp,
          encounter.id,
        ),
      );
    }

    for (const operation of operationsByCategory.get(categoryId) ?? []) {
      const meta = metaByMatch.get(operation.matchId)!;
      const target = working.encounters.find((encounter) => encounter.id === meta.encounterId);
      if (!target || !target.winnerEntryId) {
        return json({ ok: false, code: "ENCOUNTER_NOT_READY" }, { status: 409 });
      }
      const winnerSide = target.winnerEntryId === target.entryA?.id ? "A" : "B";
      statements.push(
        env.HUAU_DB.prepare(
          `UPDATE matches
              SET status='finished',winner_side=?,side_a_label=?,side_b_label=?,updated_at=?,version=version+1
            WHERE id=?`,
        ).bind(
          winnerSide,
          target.entryA?.name ?? null,
          target.entryB?.name ?? null,
          stamp,
          operation.matchId,
        ),
        env.HUAU_DB.prepare(
          `INSERT INTO match_results
           (match_id,score_a,score_b,winner_side,result_status,entered_by_user_id,entered_at,corrected_at,updated_at)
           VALUES (?,?,?,?, 'final',?,?,NULL,?)
           ON CONFLICT(match_id) DO UPDATE SET
             score_a=excluded.score_a,score_b=excluded.score_b,winner_side=excluded.winner_side,
             result_status='corrected',entered_by_user_id=excluded.entered_by_user_id,
             corrected_at=excluded.entered_at,updated_at=excluded.updated_at`,
        ).bind(
          operation.matchId,
          target.scoreA,
          target.scoreB,
          winnerSide,
          accessResult.user.id,
          stamp,
          stamp,
        ),
        env.HUAU_DB.prepare(`DELETE FROM match_sets WHERE match_id=?`).bind(operation.matchId),
        env.HUAU_DB.prepare(
          `UPDATE schedule_items SET status='completed',updated_at=?,version=version+1 WHERE match_id=?`,
        ).bind(stamp, operation.matchId),
      );
      target.sets.forEach((set, index) => statements.push(
        env.HUAU_DB.prepare(
          `INSERT INTO match_sets (id,match_id,set_number,score_a,score_b,winner_side) VALUES (?,?,?,?,?,?)`,
        ).bind(
          uuid(),
          operation.matchId,
          index + 1,
          set.scoreA,
          set.scoreB,
          set.scoreA > set.scoreB ? "A" : "B",
        ),
      ));
    }

    if (
      working.finalGenerated &&
      working.encounters.every(
        (encounter) =>
          encounter.status === "finished" ||
          encounter.status === "bye" ||
          encounter.status === "skipped",
      )
    ) {
      statements.push(
        env.HUAU_DB.prepare(`UPDATE competitions SET status='completed',updated_at=? WHERE id=?`)
          .bind(stamp, working.id),
      );
    }
  }

  statements.push(
    env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`)
      .bind(stamp, accessResult.tournament.id),
  );
  await runBatches(env.HUAU_DB, statements);

  let currentTournament: TournamentRow = {
    ...accessResult.tournament,
    workingRevision: accessResult.tournament.workingRevision + 1,
  };

  for (const [categoryId, working] of workingByCategory) {
    const groups = working.encounters.filter((encounter) => encounter.stage === "group");
    const shouldGenerateFinal =
      groups.length > 0 &&
      !working.finalGenerated &&
      groups.every((encounter) => encounter.status === "finished");
    if (!shouldGenerateFinal) continue;
    const category = categoryById.get(categoryId)!;
    await createFinalPhaseForCategory(
      env,
      { user: accessResult.user, tournament: currentTournament, category },
      true,
    );
    if (working.format.playoffMode !== "league_only") {
      currentTournament = {
        ...currentTournament,
        workingRevision: currentTournament.workingRevision + 1,
      };
    }
  }

  await env.HUAU_DB.prepare(
    `UPDATE tournaments
        SET status=CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM competitions c
            JOIN tournament_categories tc ON tc.id=c.category_id
            WHERE tc.tournament_id=? AND c.status!='completed'
          ) AND EXISTS (
            SELECT 1 FROM competitions c
            JOIN tournament_categories tc ON tc.id=c.category_id
            WHERE tc.tournament_id=?
          )
          THEN 'completed' ELSE status END,
            updated_at=?
      WHERE id=?`,
  ).bind(
    accessResult.tournament.id,
    accessResult.tournament.id,
    stamp,
    accessResult.tournament.id,
  ).run();

  await audit(
    env,
    accessResult.tournament,
    accessResult.user.id,
    "workspace.commit",
    `Saved ${operations.length} local workspace result change(s)`,
    "tournament",
    accessResult.tournament.id,
    { resultCount: operations.length, matchIds },
  );

  const refreshed = await reloadTournamentRow(env, accessResult.tournament.id);
  if (!refreshed) return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });
  return json({ ok: true, ...(await tournamentWorkspaceBundle(env, refreshed, true)) });
}

async function tournamentCoreDetail(env: Env, tournament: TournamentRow) {
  const [settings, categories, hero, summary] = await Promise.all([
    readTournamentSettings(env, tournament.id),
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.name,tc.entry_type as entryType,tc.competition_gender as competitionGender,tc.min_age as minAge,tc.max_age as maxAge,tc.max_entries as maxEntries,tc.registration_status as registrationStatus,tc.price_scope as priceScope,tc.price_minor as priceMinor,tc.currency,tc.scheduled_date as scheduledDate,
              tc.sort_order as sortOrder,tc.structure_locked as structureLocked,tc.format_version_id as formatVersionId,
              f.config_json as configJson,
              (SELECT COUNT(*) FROM tournament_entries e WHERE e.category_id=tc.id AND e.status NOT IN ('withdrawn','rejected')) as entryCount,
              c.status as competitionStatus,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage='group') as groupMatchCount,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage='group' AND ce.status='finished') as finishedGroupMatchCount,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage!='group') as finalMatchCount
         FROM tournament_categories tc
         LEFT JOIN competitions c ON c.category_id=tc.id
         LEFT JOIN competition_format_versions f ON f.id=COALESCE(c.format_version_id,tc.format_version_id)
        WHERE tc.tournament_id=? ORDER BY tc.sort_order,tc.name`,
    ).bind(tournament.id).all(),
    env.HUAU_DB.prepare(
      `SELECT public_hero_r2_key as publicHeroR2Key FROM tournaments WHERE id=?`,
    ).bind(tournament.id).first<{ publicHeroR2Key: string | null }>(),
    env.HUAU_DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM tournament_player_profiles WHERE tournament_id=?) as playerCount,
         (SELECT COUNT(*)
            FROM competition_encounters ce
            JOIN competitions c ON c.id=ce.competition_id
            JOIN tournament_categories tc ON tc.id=c.category_id
           WHERE tc.tournament_id=? AND tc.entry_type<>'team' AND ce.status='finished') as completedStandardMatches,
         (SELECT COUNT(*)
            FROM tournament_player_categories pc
            JOIN tournament_categories tc ON tc.id=pc.category_id
           WHERE tc.tournament_id=? AND tc.entry_type='pair'
             AND (
               pc.partner_profile_id IS NULL OR NOT EXISTS (
                 SELECT 1 FROM tournament_player_categories reciprocal
                  WHERE reciprocal.player_profile_id=pc.partner_profile_id
                    AND reciprocal.category_id=pc.category_id
                    AND reciprocal.partner_profile_id=pc.player_profile_id
               )
             )) as pairIssueCount`,
    ).bind(tournament.id, tournament.id, tournament.id).first<{
      playerCount: number;
      completedStandardMatches: number;
      pairIssueCount: number;
    }>(),
  ]);

  return {
    tournament: { ...tournament, publicHeroR2Key: hero?.publicHeroR2Key ?? null },
    settings,
    categories: categories.results,
    summary: {
      playerCount: Number(summary?.playerCount ?? 0),
      completedStandardMatches: Number(summary?.completedStandardMatches ?? 0),
      pairIssueCount: Number(summary?.pairIssueCount ?? 0),
    },
  };
}

async function tournamentParticipantsCore(env: Env, tournament: TournamentRow) {
  const [players, assignments] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT p.id,p.tournament_id as tournamentId,p.organization_person_id as organizationPersonId,op.user_id as userId,p.display_name as displayName,p.club,p.contact,
              p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles,CASE WHEN op.user_id IS NULL THEN p.dupr_id ELSE up.dupr_id END as duprId,CASE WHEN op.user_id IS NOT NULL THEN COALESCE(NULLIF(TRIM(u.email),''),NULLIF(TRIM(op.email),'')) ELSE COALESCE(NULLIF(TRIM(op.email),''),CASE WHEN INSTR(p.contact,'@')>0 THEN p.contact END) END as accountEmail,CASE WHEN op.user_id IS NOT NULL THEN CASE WHEN INSTR(COALESCE(up.phone,''),'@')=0 THEN NULLIF(TRIM(up.phone),'') END ELSE CASE WHEN INSTR(COALESCE(op.phone,''),'@')=0 THEN NULLIF(TRIM(op.phone),'') END END as phone,p.payment_status as paymentStatus,p.player_status as playerStatus,
              COALESCE(op.sport_gender,'unspecified') as sportGender,p.notes,p.sort_order as sortOrder,p.created_at as createdAt,p.updated_at as updatedAt
         FROM tournament_player_profiles p LEFT JOIN organization_people op ON op.id=p.organization_person_id LEFT JOIN user_profiles up ON up.user_id=op.user_id LEFT JOIN "user" u ON u.id=op.user_id
        WHERE p.tournament_id=? ORDER BY p.sort_order,p.display_name`,
    ).bind(tournament.id).all<PlayerProfileRow>(),
    loadPlayerAssignments(env, tournament.id),
  ]);
  return {
    workingRevision: tournament.workingRevision,
    players: players.results,
    playerCategories: assignments,
  };
}

async function tournamentDetail(env: Env, tournamentId: string) {
  const tournament = await env.HUAU_DB.prepare(
    `SELECT id,organizer_organization_id as organizerOrganizationId,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,
            timezone,court_count as courtCount,public_participants as publicParticipants,public_live as publicLive,
            public_hero_r2_key as publicHeroR2Key,structure_locked as structureLocked,
            published_revision as publishedRevision,working_revision as workingRevision
       FROM tournaments WHERE id=?`,
  ).bind(tournamentId).first<TournamentRow & { publicHeroR2Key: string | null }>();
  if (!tournament) return null;

  const settings = await readTournamentSettings(env, tournamentId);
  const [categories, entries, groups, matchRows, schedule, snapshots, players, drawSessions, assignments, sets] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.name,tc.entry_type as entryType,tc.competition_gender as competitionGender,tc.min_age as minAge,tc.max_age as maxAge,tc.dupr_max as duprMax,tc.max_entries as maxEntries,tc.registration_status as registrationStatus,tc.price_scope as priceScope,tc.price_minor as priceMinor,tc.currency,tc.scheduled_date as scheduledDate,
              tc.sort_order as sortOrder,tc.structure_locked as structureLocked,tc.format_version_id as formatVersionId,
              f.config_json as configJson,
              (SELECT COUNT(*) FROM tournament_entries e WHERE e.category_id=tc.id AND e.status NOT IN ('withdrawn','rejected')) as entryCount,
              c.status as competitionStatus,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage='group') as groupMatchCount,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage='group' AND ce.status='finished') as finishedGroupMatchCount,
              (SELECT COUNT(*) FROM competition_encounters ce WHERE ce.competition_id=c.id AND ce.stage!='group') as finalMatchCount
         FROM tournament_categories tc
         LEFT JOIN competitions c ON c.category_id=tc.id
         LEFT JOIN competition_format_versions f ON f.id=COALESCE(c.format_version_id,tc.format_version_id)
        WHERE tc.tournament_id=? ORDER BY tc.sort_order,tc.name`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT e.id,e.category_id as categoryId,e.display_name as displayName,e.entry_type as entryType,e.status,
              COALESCE(e.seed_rating,0) as seedRating,e.source_kind as sourceKind,e.source_key as sourceKey,
              GROUP_CONCAT(TRIM(p.first_name || ' ' || p.last_name),' · ') as members
         FROM tournament_entries e
         LEFT JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
         LEFT JOIN organization_people p ON p.id=em.organization_person_id
         JOIN tournament_categories tc ON tc.id=e.category_id
        WHERE tc.tournament_id=? GROUP BY e.id ORDER BY e.created_at`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT g.id,g.name,c.category_id as categoryId,ge.entry_id as entryId,e.display_name as entryName,ge.sort_order as sortOrder,ge.seed
         FROM competition_groups g JOIN competitions c ON c.id=g.competition_id
         LEFT JOIN competition_group_entries ge ON ge.group_id=g.id
         LEFT JOIN tournament_entries e ON e.id=ge.entry_id
        WHERE c.category_id IN (SELECT id FROM tournament_categories WHERE tournament_id=?)
        ORDER BY c.category_id,g.sort_order,ge.sort_order`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT ce.id as encounterId,ce.competition_id as competitionId,c.category_id as categoryId,tc.name as categoryName,
              ce.stage,ce.group_id as groupId,g.name as groupName,ce.round_label as roundLabel,ce.round_number as roundNumber,ce.leg_number as legNumber,
              ce.entry_a_id as entryAId,ea.display_name as sideA,ce.entry_b_id as entryBId,eb.display_name as sideB,
              ce.status,ce.winner_entry_id as winnerEntryId,m.id as matchId,m.best_of as bestOf,m.point_target as pointTarget,m.scoring_mode as scoringMode,
              mr.score_a as scoreA,mr.score_b as scoreB,mr.result_status as resultStatus,
              si.start_at as scheduleStart,si.end_at as scheduleEnd,si.court_label as courtLabel
         FROM competition_encounters ce JOIN competitions c ON c.id=ce.competition_id JOIN tournament_categories tc ON tc.id=c.category_id
         LEFT JOIN competition_groups g ON g.id=ce.group_id LEFT JOIN tournament_entries ea ON ea.id=ce.entry_a_id
         LEFT JOIN tournament_entries eb ON eb.id=ce.entry_b_id LEFT JOIN matches m ON m.encounter_id=ce.id AND m.rubber_order=1
         LEFT JOIN match_results mr ON mr.match_id=m.id LEFT JOIN schedule_items si ON si.encounter_id=ce.id
        WHERE tc.tournament_id=? AND tc.entry_type<>'team'
        ORDER BY COALESCE(si.start_at,9223372036854775807),tc.sort_order,CASE ce.stage WHEN 'group' THEN 0 WHEN 'playoff' THEN 1 WHEN 'consolation' THEN 2 WHEN 'bronze' THEN 3 ELSE 4 END,ce.round_number,ce.created_at`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT si.id,si.category_id as categoryId,tc.name as categoryName,tc.entry_type as categoryEntryType,si.encounter_id as encounterId,si.match_id as matchId,
              si.stage,si.round_label as roundLabel,si.court_label as courtLabel,si.start_at as startAt,si.end_at as endAt,si.status,
              ce.group_id as groupId,g.name as groupName,ce.leg_number as legNumber,
              ce.entry_a_id as entryAId,ea.display_name as sideA,ce.entry_b_id as entryBId,eb.display_name as sideB,
              m.rubber_key as rubberKey,m.rubber_order as rubberOrder,m.mode as matchMode,m.competition_gender as matchGender,m.best_of as bestOf
         FROM schedule_items si JOIN tournament_categories tc ON tc.id=si.category_id
         LEFT JOIN competition_encounters ce ON ce.id=si.encounter_id LEFT JOIN competition_groups g ON g.id=ce.group_id
         LEFT JOIN tournament_entries ea ON ea.id=ce.entry_a_id LEFT JOIN tournament_entries eb ON eb.id=ce.entry_b_id
         LEFT JOIN matches m ON m.id=si.match_id
        WHERE si.tournament_id=? ORDER BY si.start_at,si.court_label`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT s.id,s.scope_type as scopeType,s.scope_id as scopeId,s.reason,s.revision,s.created_at as createdAt,tc.name as categoryName
         FROM tournament_snapshots s LEFT JOIN tournament_categories tc ON tc.id=s.scope_id
        WHERE s.tournament_id=? ORDER BY s.created_at DESC LIMIT 50`,
    ).bind(tournamentId).all(),
    env.HUAU_DB.prepare(
      `SELECT p.id,p.tournament_id as tournamentId,p.organization_person_id as organizationPersonId,op.user_id as userId,p.display_name as displayName,p.club,p.contact,
              p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles,p.payment_status as paymentStatus,p.player_status as playerStatus,
              COALESCE(op.sport_gender,'unspecified') as sportGender,p.notes,p.sort_order as sortOrder,p.created_at as createdAt,p.updated_at as updatedAt
         FROM tournament_player_profiles p LEFT JOIN organization_people op ON op.id=p.organization_person_id
        WHERE p.tournament_id=? ORDER BY p.sort_order,p.display_name`,
    ).bind(tournamentId).all<PlayerProfileRow>(),
    env.HUAU_DB.prepare(
      `SELECT ds.category_id as categoryId,ds.status,ds.state_json as stateJson,ds.updated_at as updatedAt
         FROM tournament_draw_sessions ds JOIN tournament_categories tc ON tc.id=ds.category_id WHERE tc.tournament_id=?`,
    ).bind(tournamentId).all(),
    loadPlayerAssignments(env, tournamentId),
    env.HUAU_DB.prepare(
      `SELECT s.match_id as matchId,s.set_number as setNumber,s.score_a as scoreA,s.score_b as scoreB,s.winner_side as winnerSide
         FROM match_sets s JOIN matches m ON m.id=s.match_id JOIN competition_encounters ce ON ce.id=m.encounter_id
         JOIN competitions c ON c.id=ce.competition_id JOIN tournament_categories tc ON tc.id=c.category_id
        WHERE tc.tournament_id=? ORDER BY s.match_id,s.set_number`,
    ).bind(tournamentId).all(),
  ]);

  const matches = matchRows.results as Array<Record<string, unknown>>;
  const setsByMatch = new Map<string, unknown[]>();
  for (const raw of sets.results as Array<{matchId:string;setNumber:number;scoreA:number;scoreB:number;winnerSide:string}>) {
    const list = setsByMatch.get(raw.matchId) ?? [];
    list.push({ setNumber: raw.setNumber, scoreA: raw.scoreA, scoreB: raw.scoreB, winnerSide: raw.winnerSide });
    setsByMatch.set(raw.matchId, list);
  }
  for (const match of matches) {
    match.sets = match.matchId ? (setsByMatch.get(String(match.matchId)) ?? []) : [];
  }

  const standings: Array<Record<string, unknown>> = [];
  const crossGroup: Array<Record<string, unknown>> = [];
  const categoryRows = categories.results as Array<{ id: string; entryType: "individual" | "pair" | "team"; entryCount: number; competitionStatus: string | null; scheduledDate: string | null }>;
  // Standard Tournament standings stay isolated from Team Engine categories.
  const competitions = await Promise.all(categoryRows.map((category) => category.entryType === "team" ? Promise.resolve(null) : loadCompetition(env, category.id)));
  for (let categoryIndex = 0; categoryIndex < categoryRows.length; categoryIndex += 1) {
    const category = categoryRows[categoryIndex]!;
    const competition = competitions[categoryIndex];
    if (!competition) continue;
    for (const group of competition.groups) {
      const rows = calculateGroupStandings(competition, group.id);
      standings.push({
        categoryId: category.id,
        groupId: group.id,
        groupName: group.name,
        rows: rows.map((row, index) => ({
          position: index + 1, entryId: row.entry.id, name: row.entry.name, played: row.played, wins: row.wins, losses: row.losses,
          scored: row.scored, conceded: row.conceded, diff: row.diff, rating: row.entry.rating,
        })),
      });
      rows.forEach((row, index) => {
        const stats = crossGroupStatsForEntry(competition, group.id, row.entry.id);
        if (!stats) return;
        crossGroup.push({
          categoryId: category.id, groupId: group.id, groupName: group.name, position: index + 1, entryId: row.entry.id,
          name: row.entry.name, played: stats.played, wins: stats.wins, winRate: stats.winRate, diff: stats.diff,
          diffPerMatch: stats.diffPerMatch, scored: stats.scored, scoredPerMatch: stats.scoredPerMatch, method: stats.method,
          ignoredEncounterIds: stats.ignoredEncounterIds,
        });
      });
    }
  }

  const checklist = tournamentSetupChecklist({
    hasGeneral: Boolean(tournament.name && tournament.startAt && tournament.courtCount),
    categoryCount: categoryRows.length,
    entryCount: categoryRows.reduce((sum, row) => sum + Number(row.entryCount || 0), 0),
    generatedCategoryCount: categoryRows.filter((row) => row.competitionStatus).length,
    scheduledCategoryCount: categoryRows.filter((row) => row.competitionStatus && row.scheduledDate).length,
  });
  return {
    tournament, settings, categories: categories.results, entries: entries.results, groups: groups.results, matches,
    schedule: schedule.results, snapshots: snapshots.results, players: players.results, playerCategories: assignments,
    drawSessions: drawSessions.results, standings, crossGroup, checklist,
  };
}
async function restoreSnapshot(
  env: Env,
  snapshotId: string,
  request: Request,
  access: AccessHelpers,
): Promise<Response> {
  const snapshot = await env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,scope_id as scopeId,payload_json as payloadJson FROM tournament_snapshots WHERE id=? AND scope_type='category'`,
  ).bind(snapshotId).first<{ id: string; tournamentId: string; scopeId: string; payloadJson: string }>();
  if (!snapshot) return json({ ok: false, code: "SNAPSHOT_NOT_FOUND" }, { status: 404 });
  const accessResult = await tournamentForAccess(snapshot.tournamentId, request, env, access);
  if (accessResult instanceof Response) return accessResult;
  const payload = JSON.parse(snapshot.payloadJson) as CategorySnapshotPayload;
  if (!payload.category || String(payload.category.id ?? "") !== snapshot.scopeId) {
    return json({ ok: false, code: "SNAPSHOT_PAYLOAD_INVALID" }, { status: 400 });
  }

  const currentCategory = await env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,min_age as minAge,max_age as maxAge,dupr_max as duprMax,max_entries as maxEntries,registration_status as registrationStatus,price_scope as priceScope,price_minor as priceMinor,currency,
            scheduled_date as scheduledDate,sort_order as sortOrder,structure_locked as structureLocked,format_version_id as formatVersionId
       FROM tournament_categories WHERE id=?`,
  ).bind(snapshot.scopeId).first<CategoryRow>();
  if (currentCategory) {
    await snapshotCategory(env, accessResult.tournament, currentCategory, accessResult.user.id, "Before restore");
  }

  // Snapshots created before parity v2 did not include entries/assignments. Keep
  // their legacy restore behavior for backwards compatibility. New snapshots
  // are self-contained and can even recreate a category that was deleted.
  const fullSnapshot = Number(payload.snapshotVersion ?? 1) >= 2;
  if (!fullSnapshot && !currentCategory) {
    return json({ ok: false, code: "LEGACY_SNAPSHOT_CATEGORY_MISSING" }, { status: 409 });
  }

  const category = payload.category;
  const statements: D1PreparedStatement[] = [];
  if (fullSnapshot) {
    statements.push(env.HUAU_DB.prepare(`DELETE FROM tournament_categories WHERE id=?`).bind(snapshot.scopeId));
    statements.push(env.HUAU_DB.prepare(
      `INSERT INTO tournament_categories
       (id,tournament_id,name,entry_type,competition_gender,min_age,max_age,dupr_max,max_entries,registration_status,price_scope,price_minor,currency,format_version_id,scheduled_date,sort_order,structure_locked,created_at,updated_at,version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      category.id, category.tournament_id, category.name, category.entry_type, category.competition_gender, category.min_age ?? null, category.max_age ?? null, Object.prototype.hasOwnProperty.call(category,"dupr_max") ? category.dupr_max ?? null : currentCategory?.duprMax ?? null, category.max_entries,
      category.registration_status, category.price_scope, category.price_minor, category.currency, null,
      category.scheduled_date, category.sort_order, category.structure_locked, category.created_at, unixNow(), category.version,
    ));
    for (const row of payload.entries ?? []) statements.push(env.HUAU_DB.prepare(
      `INSERT INTO tournament_entries
       (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(row.id,row.category_id,row.entry_type,row.display_name,row.captain_user_id,row.status,row.waitlist_position,row.seed_rating,row.created_by_user_id,row.created_by_admin,row.source_kind ?? null,row.source_key ?? null,row.created_at,row.updated_at,row.version,row.team_payment_mode ?? null));
    for (const row of payload.entryMembers ?? []) statements.push(env.HUAU_DB.prepare(
      `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).bind(row.id,row.entry_id,row.organization_person_id,row.member_role,row.roster_slot,row.status,row.invited_user_id,row.accepted_at,row.created_at,row.updated_at));
    for (const row of payload.playerProfiles ?? []) statements.push(env.HUAU_DB.prepare(
      `INSERT OR IGNORE INTO tournament_player_profiles
       (id,tournament_id,organization_person_id,display_name,club,contact,dupr_singles,dupr_doubles,payment_status,player_status,notes,sort_order,created_at,updated_at,version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(row.id,row.tournament_id,row.organization_person_id,row.display_name,row.club,row.contact,row.dupr_singles,row.dupr_doubles,row.payment_status,row.player_status,row.notes,row.sort_order,row.created_at,row.updated_at,row.version));
    for (const row of payload.playerCategories ?? []) statements.push(env.HUAU_DB.prepare(
      `INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at) VALUES (?,?,?,?,?)`,
    ).bind(row.player_profile_id,row.category_id,row.partner_profile_id,row.created_at,row.updated_at));
  } else {
    statements.push(
      env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=?`).bind(snapshot.scopeId),
      env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id=?`).bind(snapshot.scopeId),
      env.HUAU_DB.prepare(
        `UPDATE tournament_categories SET name=?,entry_type=?,competition_gender=?,max_entries=?,registration_status=?,price_scope=?,price_minor=?,currency=?,format_version_id=?,scheduled_date=?,sort_order=?,structure_locked=?,updated_at=?,version=? WHERE id=?`,
      ).bind(
        category.name, category.entry_type, category.competition_gender, category.max_entries, category.registration_status,
        category.price_scope, category.price_minor, category.currency, category.format_version_id, category.scheduled_date,
        category.sort_order, category.structure_locked, unixNow(), category.version, snapshot.scopeId,
      ),
    );
  }

  for (const row of payload.formatVersions) statements.push(env.HUAU_DB.prepare(
    `INSERT OR REPLACE INTO competition_format_versions (id,category_id,version_number,format_kind,config_json,explanation_schema_version,created_by_user_id,created_at,locked_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.category_id,row.version_number,row.format_kind,row.config_json,row.explanation_schema_version,row.created_by_user_id,row.created_at,row.locked_at));
  if (fullSnapshot) statements.push(
    env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=? WHERE id=?`).bind(category.format_version_id, snapshot.scopeId),
  );
  for (const row of payload.competitions) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competitions (id,category_id,format_version_id,status,structure_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(row.id,row.category_id,row.format_version_id,row.status,row.structure_revision,row.created_at,row.updated_at));
  for (const row of payload.groups) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competition_groups (id,competition_id,name,sort_order) VALUES (?,?,?,?)`,
  ).bind(row.id,row.competition_id,row.name,row.sort_order));
  for (const row of payload.groupEntries) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competition_group_entries (group_id,entry_id,seed,sort_order) VALUES (?,?,?,?)`,
  ).bind(row.group_id,row.entry_id,row.seed,row.sort_order));
  for (const row of payload.encounters) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO competition_encounters (id,competition_id,stage,group_id,round_label,round_number,leg_number,entry_a_id,entry_b_id,source_encounter_a_id,source_encounter_b_id,source_loser_a_id,source_loser_b_id,status,winner_entry_id,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.competition_id,row.stage,row.group_id,row.round_label,row.round_number,row.leg_number,row.entry_a_id,row.entry_b_id,row.source_encounter_a_id,row.source_encounter_b_id,row.source_loser_a_id,row.source_loser_b_id,row.status,row.winner_entry_id,row.created_at,row.updated_at,row.version));
  for (const row of payload.matches) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO matches (id,encounter_id,rubber_key,rubber_order,mode,competition_gender,best_of,point_target,scoring_mode,status,side_a_label,side_b_label,winner_side,manual_override,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.encounter_id,row.rubber_key,row.rubber_order,row.mode,row.competition_gender,row.best_of,row.point_target,row.scoring_mode,row.status,row.side_a_label,row.side_b_label,row.winner_side,row.manual_override,row.created_at,row.updated_at,row.version));
  for (const row of payload.matchResults) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO match_results (match_id,score_a,score_b,winner_side,result_status,entered_by_user_id,entered_at,corrected_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(row.match_id,row.score_a,row.score_b,row.winner_side,row.result_status,row.entered_by_user_id,row.entered_at,row.corrected_at,row.updated_at));
  for (const row of payload.matchSets) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO match_sets (id,match_id,set_number,score_a,score_b,winner_side) VALUES (?,?,?,?,?,?)`,
  ).bind(row.id,row.match_id,row.set_number,row.score_a,row.score_b,row.winner_side));
  for (const row of payload.scheduleItems) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO schedule_items (id,tournament_id,category_id,encounter_id,match_id,placeholder_key,stage,round_label,court_label,start_at,end_at,status,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(row.id,row.tournament_id,row.category_id,row.encounter_id,row.match_id,row.placeholder_key,row.stage,row.round_label,row.court_label,row.start_at,row.end_at,row.status,row.created_at,row.updated_at,row.version));
  for (const row of payload.teamLineups ?? []) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO team_encounter_lineups (id,encounter_id,entry_id,status,locked_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(row.id,row.encounter_id,row.entry_id,row.status,row.locked_at,row.created_at,row.updated_at));
  for (const row of payload.teamLineupAssignments ?? []) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO team_lineup_assignments (id,lineup_id,rubber_key,organization_person_id,position,created_at) VALUES (?,?,?,?,?,?)`,
  ).bind(row.id,row.lineup_id,row.rubber_key,row.organization_person_id,row.position,row.created_at));
  for (const row of payload.matchSideMembers ?? []) statements.push(env.HUAU_DB.prepare(
    `INSERT INTO match_side_members (match_id,side,organization_person_id,position) VALUES (?,?,?,?)`,
  ).bind(row.match_id,row.side,row.organization_person_id,row.position));
  if (fullSnapshot) {
    for (const row of payload.drawSessions ?? []) statements.push(env.HUAU_DB.prepare(
      `INSERT INTO tournament_draw_sessions (category_id,status,state_json,created_by_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`,
    ).bind(row.category_id,row.status,row.state_json,row.created_by_user_id,row.created_at,row.updated_at));
  }
  statements.push(env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(unixNow(), snapshot.tournamentId));
  for (const row of payload.registrations ?? []) statements.push(env.HUAU_DB.prepare(`INSERT OR REPLACE INTO tournament_registrations (id,tournament_id,category_id,entry_id,user_id,registration_number,status,participant_count,price_scope,base_amount_minor,discount_minor,final_amount_minor,currency,waitlist_position,created_at,updated_at,version,covered_by_registration_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).bind(row.id,row.tournament_id,row.category_id,row.entry_id,row.user_id,row.registration_number,row.status,row.participant_count,row.price_scope,row.base_amount_minor,row.discount_minor,row.final_amount_minor,row.currency,row.waitlist_position,row.created_at,row.updated_at,row.version));
  for (const row of payload.registrations ?? []) if (row.covered_by_registration_id) statements.push(env.HUAU_DB.prepare(`UPDATE tournament_registrations SET covered_by_registration_id=? WHERE id=?`).bind(row.covered_by_registration_id,row.id));
  for (const row of payload.entryInvitations ?? []) statements.push(env.HUAU_DB.prepare(`INSERT OR REPLACE INTO entry_invitations (id,registration_id,entry_id,tournament_id,category_id,inviter_user_id,invitee_email,invitee_user_id,member_role,status,token,expires_at,responded_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(row.id,row.registration_id,row.entry_id,row.tournament_id,row.category_id,row.inviter_user_id,row.invitee_email,row.invitee_user_id,row.member_role,row.status,row.token,row.expires_at,row.responded_at,row.created_at,row.updated_at));
  for (const row of payload.registrationMatchInvitations ?? []) statements.push(env.HUAU_DB.prepare(`INSERT OR REPLACE INTO registration_match_invitations (id,tournament_id,category_id,kind,inviter_registration_id,invitee_registration_id,inviter_user_id,invitee_user_id,team_entry_id,status,expires_at,responded_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(row.id,row.tournament_id,row.category_id,row.kind,row.inviter_registration_id,row.invitee_registration_id,row.inviter_user_id,row.invitee_user_id,row.team_entry_id,row.status,row.expires_at,row.responded_at,row.created_at,row.updated_at));
  for (const row of payload.registrationAdjustments ?? []) statements.push(env.HUAU_DB.prepare(`INSERT OR REPLACE INTO registration_adjustments (id,registration_id,kind,amount_minor,note,created_by_user_id,created_at) VALUES (?,?,?,?,?,?,?)`).bind(row.id,row.registration_id,row.kind,row.amount_minor,row.note,row.created_by_user_id,row.created_at));
  await runBatches(env.HUAU_DB, statements);
  await audit(env, accessResult.tournament, accessResult.user.id, "snapshot.restore", "Restored category snapshot", "category", snapshot.scopeId, { snapshotId, snapshotVersion: payload.snapshotVersion ?? 1 });
  return json({ ok: true });
}


const tournamentHeroTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

function safeTournamentHeroFileName(name: string) {
  const cleanName = name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleanName.slice(-120) || "portada";
}

async function mutateTournamentPublicHero(
  tournamentId: string,
  request: Request,
  env: Env,
  access: AccessHelpers,
): Promise<Response> {
  const accessResult = await tournamentForAccess(tournamentId, request, env, access);
  if (accessResult instanceof Response) return accessResult;

  const current = await env.HUAU_DB.prepare(
    `SELECT public_hero_r2_key as publicHeroR2Key FROM tournaments WHERE id=?`,
  ).bind(tournamentId).first<{ publicHeroR2Key: string | null }>();

  if (request.method === "DELETE") {
    await env.HUAU_DB.prepare(
      `UPDATE tournaments SET public_hero_r2_key=NULL,updated_at=? WHERE id=?`,
    ).bind(unixNow(), tournamentId).run();
    if (current?.publicHeroR2Key) await env.HUAU_ASSETS.delete(current.publicHeroR2Key).catch(() => undefined);
    await audit(
      env,
      accessResult.tournament,
      accessResult.user.id,
      "tournament.public_hero.removed",
      "Removed public tournament cover image",
      "tournament",
      tournamentId,
    );
    await invalidatePublicCatalogState(env, accessResult.tournament.slug);
    return json({ ok: true, heroImageUrl: null });
  }

  const form = await request.formData();
  const raw = form.get("file");
  if (!(raw instanceof File)) return json({ ok: false, code: "TOURNAMENT_HERO_REQUIRED" }, { status: 400 });
  if (!tournamentHeroTypes.has(raw.type)) {
    return json({ ok: false, code: "TOURNAMENT_HERO_TYPE_NOT_ALLOWED" }, { status: 415 });
  }
  if (raw.size <= 0 || raw.size > 8 * 1024 * 1024) {
    return json({ ok: false, code: "TOURNAMENT_HERO_SIZE_INVALID" }, { status: 413 });
  }

  const objectKey = `tournaments/${tournamentId}/public/hero/${uuid()}-${safeTournamentHeroFileName(raw.name)}`;
  await env.HUAU_ASSETS.put(objectKey, raw.stream(), {
    httpMetadata: { contentType: raw.type },
    customMetadata: { tournamentId, kind: "public-hero" },
  });

  try {
    await env.HUAU_DB.prepare(
      `UPDATE tournaments SET public_hero_r2_key=?,updated_at=? WHERE id=?`,
    ).bind(objectKey, unixNow(), tournamentId).run();
  } catch {
    await env.HUAU_ASSETS.delete(objectKey).catch(() => undefined);
    return json({ ok: false, code: "TOURNAMENT_HERO_SAVE_FAILED" }, { status: 500 });
  }

  if (current?.publicHeroR2Key && current.publicHeroR2Key !== objectKey) {
    await env.HUAU_ASSETS.delete(current.publicHeroR2Key).catch(() => undefined);
  }
  await audit(
    env,
    accessResult.tournament,
    accessResult.user.id,
    "tournament.public_hero.updated",
    "Updated public tournament cover image",
    "tournament",
    tournamentId,
    { contentType: raw.type, size: raw.size },
  );
  await invalidatePublicCatalogState(env, accessResult.tournament.slug);
  return json({
    ok: true,
    heroImageUrl: `/api/public/tournaments/${encodeURIComponent(accessResult.tournament.slug)}/hero`,
  });
}

export async function tournamentDayWorkspaceBundleForAdmin(
  env: Env,
  tournamentId: string,
): Promise<unknown> {
  const tournament = await reloadTournamentRow(env, tournamentId);
  if (!tournament) throw new Error("TOURNAMENT_NOT_FOUND");
  return tournamentWorkspaceBundle(env, tournament);
}

export async function handleTournamentAdminApi(
  request: Request,
  env: Env,
  url: URL,
  access: AccessHelpers,
): Promise<Response | null> {
  const publicCommunityRoute = url.pathname.match(/^\/api\/public\/tournaments\/([^/]+)\/community-link$/);
  if (publicCommunityRoute && request.method === "GET") {
    const slug = decodeURIComponent(publicCommunityRoute[1]!);
    const object = await env.HUAU_ASSETS.get(tournamentCommunityLinkKey(slug));
    if (!object) return json({ ok: true, config: { enabled: false, title: DEFAULT_COMMUNITY_LINK_TITLE, url: "" } }, { headers: { "cache-control": "public, max-age=30" } });
    try {
      const config = JSON.parse(await object.text()) as { enabled?: unknown; title?: unknown; url?: unknown };
      return json({ ok: true, config: { enabled: Boolean(config.enabled), title: String(config.title ?? DEFAULT_COMMUNITY_LINK_TITLE), url: String(config.url ?? "") } }, { headers: { "cache-control": "public, max-age=30" } });
    } catch {
      return json({ ok: true, config: { enabled: false, title: DEFAULT_COMMUNITY_LINK_TITLE, url: "" } }, { headers: { "cache-control": "public, max-age=30" } });
    }
  }

  const adminCommunityRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/community-link$/);
  if (adminCommunityRoute && (request.method === "GET" || request.method === "PUT")) {
    const tournamentId = decodeURIComponent(adminCommunityRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    const key = tournamentCommunityLinkKey(accessResult.tournament.slug);
    if (request.method === "GET") {
      const object = await env.HUAU_ASSETS.get(key);
      if (!object) return json({ ok: true, config: { enabled: false, title: DEFAULT_COMMUNITY_LINK_TITLE, url: "" } });
      try {
        const stored = JSON.parse(await object.text()) as { enabled?: unknown; title?: unknown; url?: unknown };
        return json({ ok: true, config: { enabled: Boolean(stored.enabled), title: String(stored.title ?? DEFAULT_COMMUNITY_LINK_TITLE), url: String(stored.url ?? "") } });
      } catch {
        return json({ ok: true, config: { enabled: false, title: DEFAULT_COMMUNITY_LINK_TITLE, url: "" } });
      }
    }
    const body = await readJson<{ enabled?: boolean; title?: string; url?: string }>(request);
    const enabled = Boolean(body.enabled);
    const title = String(body.title ?? DEFAULT_COMMUNITY_LINK_TITLE).trim() || DEFAULT_COMMUNITY_LINK_TITLE;
    const rawUrl = String(body.url ?? "").trim();
    if (title.length > 180) return json({ ok: false, code: "COMMUNITY_LINK_TITLE_TOO_LONG" }, { status: 400 });
    let normalizedUrl = "";
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "https:") throw new Error("INVALID");
        normalizedUrl = parsed.toString();
      } catch {
        return json({ ok: false, code: "COMMUNITY_LINK_INVALID_URL" }, { status: 400 });
      }
    }
    if (enabled && !normalizedUrl) return json({ ok: false, code: "COMMUNITY_LINK_URL_REQUIRED" }, { status: 400 });
    const config = { enabled, title, url: normalizedUrl, updatedAt: Date.now() };
    await env.HUAU_ASSETS.put(key, JSON.stringify(config), {
      httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=30" },
      customMetadata: { tournamentId, kind: "community-link" },
    });
    return json({ ok: true, config: { enabled, title, url: normalizedUrl } });
  }
  const orgTournaments = url.pathname.match(/^\/api\/admin\/organizations\/([^/]+)\/tournaments$/);
  if (orgTournaments) {
    const organizationId = decodeURIComponent(orgTournaments[1]!);
    const user = await access.requireUser(request, env);
    if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
    if (!(await access.isOrgAdmin(user.id, organizationId, env, request))) return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
    if (request.method === "GET") {
      const rows = await env.HUAU_DB.prepare(
        `SELECT id,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,court_count as courtCount,
                structure_locked as structureLocked,working_revision as workingRevision,
                (SELECT COUNT(*) FROM tournament_categories tc WHERE tc.tournament_id=tournaments.id) as categoryCount,
                (SELECT COUNT(*) FROM tournament_entries te JOIN tournament_categories tc ON tc.id=te.category_id WHERE tc.tournament_id=tournaments.id AND te.status NOT IN ('withdrawn','rejected')) as entryCount
           FROM tournaments WHERE organizer_organization_id=? ORDER BY start_at DESC,created_at DESC`,
      ).bind(organizationId).all();
      return json({ ok: true, tournaments: rows.results });
    }
    if (request.method === "POST") {
      const body = await readJson<{ name?: string; sport?: string; startDate?: string; endDate?: string | null; courtCount?: number; visibility?: string }>(request);
      const name = body.name?.trim();
      const sport = body.sport;
      const startDate = body.startDate;
      const courtCount = Math.max(1, Math.trunc(Number(body.courtCount || 1)));
      if (!name || !startDate || !["pickleball","padel","tennis"].includes(sport ?? "")) return json({ ok: false, code: "INVALID_TOURNAMENT" }, { status: 400 });
      const tournamentId = uuid();
      const slug = `${slugify(name)}-${tournamentId.slice(0,6)}`;
      const stamp = unixNow();
      await env.HUAU_DB.prepare(
        `INSERT INTO tournaments (id,organizer_organization_id,host_venue_id,name,slug,sport,status,visibility,start_at,end_at,timezone,court_count,public_participants,public_live,structure_locked,published_revision,working_revision,created_by_user_id,created_at,updated_at)
         VALUES (?,?,NULL,?,?,?,'draft',?,?,?,?,?,1,1,0,0,0,?,?,?)`,
      ).bind(tournamentId,organizationId,name,slug,sport,body.visibility ?? "public",unixFromLocal(startDate),body.endDate ? unixFromLocal(body.endDate,"23:59") : null,"America/Montevideo",courtCount,user.id,stamp,stamp).run();
      await ensureTournamentSettings(env, tournamentId);
      await invalidatePublicCatalogState(env, slug);
      return json({ ok: true, tournament: { id: tournamentId, name, slug } }, { status: 201 });
    }
  }

  const tournamentRevisionRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/revision$/);
  if (tournamentRevisionRoute && request.method === "GET") {
    const tournamentId = decodeURIComponent(tournamentRevisionRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    return json({ ok: true, workingRevision: accessResult.tournament.workingRevision });
  }


  const workspaceBootstrapRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/workspace$/);
  if (workspaceBootstrapRoute && request.method === "GET") {
    const tournamentId = decodeURIComponent(workspaceBootstrapRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    return json({ ok: true, ...(await tournamentWorkspaceBundle(env, accessResult.tournament, true)) });
  }

  const workspaceCommitRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/workspace\/commit$/);
  if (workspaceCommitRoute && request.method === "POST") {
    const tournamentId = decodeURIComponent(workspaceCommitRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    return commitTournamentWorkspace(request, env, accessResult);
  }

  const workspaceRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/workspace\/(core|participants|standard|schedule|recovery)$/);
  if (workspaceRoute && request.method === "GET") {
    const tournamentId = decodeURIComponent(workspaceRoute[1]!);
    const view = workspaceRoute[2]!;
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    if (view === "core") return json({ ok: true, ...(await tournamentWorkspaceCore(env, accessResult.tournament)) });
    if (view === "participants") return json({ ok: true, ...(await tournamentWorkspaceParticipants(env, accessResult.tournament, true)) });
    if (view === "standard") return json({ ok: true, ...(await tournamentWorkspaceStandard(env, accessResult.tournament)) });
    if (view === "schedule") return json({ ok: true, ...(await tournamentWorkspaceSchedule(env, accessResult.tournament)) });
    return json({ ok: true, ...(await tournamentWorkspaceRecovery(env, accessResult.tournament)) });
  }


  const tournamentCoreRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/core$/);
  if (tournamentCoreRoute && request.method === "GET") {
    const tournamentId = decodeURIComponent(tournamentCoreRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    return json({ ok: true, ...(await tournamentCoreDetail(env, accessResult.tournament)) });
  }

  const tournamentParticipantsCoreRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/participants-core$/);
  if (tournamentParticipantsCoreRoute && request.method === "GET") {
    const tournamentId = decodeURIComponent(tournamentParticipantsCoreRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    return json({ ok: true, ...(await tournamentParticipantsCore(env, accessResult.tournament)) });
  }

  const tournamentWildCardsRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/wild-cards$/);
  if (tournamentWildCardsRoute) {
    const tournamentId = decodeURIComponent(tournamentWildCardsRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    if (request.method === "GET") {
      const rows = await env.HUAU_DB.prepare(
        `SELECT wc.user_id as userId,u.name,u.email,wc.note,wc.created_at as createdAt,wc.updated_at as updatedAt
           FROM tournament_wild_cards wc JOIN user u ON u.id=wc.user_id
          WHERE wc.tournament_id=? ORDER BY wc.updated_at DESC`,
      ).bind(tournamentId).all();
      return json({ok:true,wildCards:rows.results});
    }
    if (request.method === "POST") {
      const body: { email?: string; note?: string } =
        await readJson<{ email?: string; note?: string }>(request).catch(() => ({}));
      const email = body.email?.trim().toLowerCase();
      if (!email) return json({ok:false,code:"WILD_CARD_EMAIL_REQUIRED"},{status:400});
      const target = await env.HUAU_DB.prepare(`SELECT id,name,email FROM user WHERE lower(email)=? LIMIT 1`).bind(email).first<{id:string;name:string;email:string}>();
      if (!target) return json({ok:false,code:"WILD_CARD_USER_NOT_FOUND"},{status:404});
      const stamp = unixNow();
      await env.HUAU_DB.prepare(
        `INSERT INTO tournament_wild_cards (tournament_id,user_id,note,created_by_user_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(tournament_id,user_id) DO UPDATE SET note=excluded.note,created_by_user_id=excluded.created_by_user_id,updated_at=excluded.updated_at`,
      ).bind(tournamentId,target.id,body.note?.trim()||null,accessResult.user.id,stamp,stamp).run();
      await audit(env,accessResult.tournament,accessResult.user.id,"tournament.wild_card.granted",`Granted Wild Card to ${target.email}`,"user",target.id,{email:target.email,note:body.note?.trim()||null});
      return json({ok:true,wildCard:{userId:target.id,name:target.name,email:target.email}});
    }
  }

  const tournamentWildCardRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/wild-cards\/([^/]+)$/);
  if (tournamentWildCardRoute && request.method === "DELETE") {
    const tournamentId = decodeURIComponent(tournamentWildCardRoute[1]!);
    const targetUserId = decodeURIComponent(tournamentWildCardRoute[2]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    await env.HUAU_DB.prepare(`DELETE FROM tournament_wild_cards WHERE tournament_id=? AND user_id=?`).bind(tournamentId,targetUserId).run();
    await audit(env,accessResult.tournament,accessResult.user.id,"tournament.wild_card.revoked","Revoked tournament Wild Card","user",targetUserId);
    return json({ok:true});
  }

  const tournamentHeroRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/public-hero$/);
  if (tournamentHeroRoute && (request.method === "PUT" || request.method === "DELETE")) {
    return mutateTournamentPublicHero(decodeURIComponent(tournamentHeroRoute[1]!), request, env, access);
  }

  const tournamentRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)$/);
  if (tournamentRoute) {
    const tournamentId = decodeURIComponent(tournamentRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    if (request.method === "GET") {
      const detail = await tournamentDetail(env, tournamentId);
      return json({ ok: true, ...detail });
    }
    if (request.method === "PUT") {
      const body = await readJson<{ status?: string; publicLive?: boolean; publicParticipants?: boolean; name?: string; courtCount?: number; visibility?: string }>(request);
      const allowedStatuses = ["draft","registration_open","registration_closed","draw_ready","scheduled","live","completed","cancelled"];
      if (body.status && !allowedStatuses.includes(body.status)) return json({ ok: false, code: "INVALID_STATUS" }, { status: 400 });

      await env.HUAU_DB.prepare(
        `UPDATE tournaments SET name=COALESCE(?,name),court_count=COALESCE(?,court_count),visibility=COALESCE(?,visibility),
                status=COALESCE(?,status),public_live=COALESCE(?,public_live),public_participants=COALESCE(?,public_participants),updated_at=? WHERE id=?`,
      ).bind(body.name?.trim() || null,body.courtCount ? Math.max(1,Math.trunc(body.courtCount)) : null,body.visibility ?? null,body.status ?? null,
        body.publicLive === undefined ? null : asBool(body.publicLive),body.publicParticipants === undefined ? null : asBool(body.publicParticipants),unixNow(),tournamentId).run();

      if (body.publicLive !== undefined) {
        const promoted = await setTournamentLandingPromotion(env, tournamentId, body.publicLive);
        if (!promoted && body.publicLive) {
          // Mantener D1 y manifest coherentes si todavía no existe estructura pública.
          await env.HUAU_DB.prepare(
            `UPDATE tournaments SET public_live=?,updated_at=? WHERE id=?`,
          ).bind(asBool(accessResult.tournament.publicLive),unixNow(),tournamentId).run();
          return json(
            { ok: false, code: "PUBLIC_LIVE_STRUCTURE_REQUIRED" },
            { status: 409 },
          );
        }
      }
      await invalidatePublicCatalogState(env, accessResult.tournament.slug);
      return json({ ok: true });
    }
    if (request.method === "DELETE") {
      const body: { confirmDelete?: boolean } = await readJson<{ confirmDelete?: boolean }>(request).catch(() => ({}));
      if (!body.confirmDelete) {
        return json({ ok: false, code: "TOURNAMENT_DELETE_CONFIRM_REQUIRED" }, { status: 409 });
      }
      await cleanupDeletedTournamentPublicArtifacts(
        env,
        tournamentId,
        accessResult.tournament.slug,
      );
      await audit(env, accessResult.tournament, accessResult.user.id, "tournament.delete", `Deleted tournament ${accessResult.tournament.name}`, "tournament", tournamentId);
      await env.HUAU_DB.prepare(`DELETE FROM tournaments WHERE id=?`).bind(tournamentId).run();
      await invalidatePublicCatalogState(env, accessResult.tournament.slug);
      return json({ ok: true });
    }
  }

  const importTournamentRoute = url.pathname.match(/^\/api\/admin\/organizations\/([^/]+)\/tournaments\/import$/);
  if (importTournamentRoute && request.method === "POST") {
    const organizationId = decodeURIComponent(importTournamentRoute[1]!);
    const user = await access.requireUser(request, env);
    if (!user) return json({ ok:false, code:"UNAUTHENTICATED" }, { status:401 });
    if (!(await access.isOrgAdmin(user.id, organizationId, env, request))) return json({ ok:false, code:"FORBIDDEN" }, { status:403 });
    const input = await readJson<unknown>(request);
    const idCache = new Map<string,string>();
    const idFactory = (kind:string, sourceKey:string) => {
      const key = `${kind}:${sourceKey}`;
      const existing = idCache.get(key);
      if (existing) return existing;
      const value = uuid(); idCache.set(key,value); return value;
    };
    try {
      const sourceName = (() => {
        if (!input || typeof input !== "object") return "legacy";
        const root = input as Record<string,unknown>;
        const state = root.state && typeof root.state === "object" ? root.state as Record<string,unknown> : root;
        const tournament = state.tournament && typeof state.tournament === "object" ? state.tournament as Record<string,unknown> : {};
        return String(tournament.name ?? "legacy");
      })();
      const bundle = importLegacyTournamentState(input, {
        organizationId, createdByUserId:user.id, tournamentId:uuid(), slug:`${slugify(sourceName)}-${uuid().slice(0,6)}`, idFactory,
      });
      await persistImportedBundle(env,bundle);
      await addLegacyProfilesAfterImport(env,bundle,input);
      await invalidatePublicCatalogState(env, bundle.tournament.slug);
      return json({ok:true,tournament:{id:bundle.tournament.id,name:bundle.tournament.name,slug:bundle.tournament.slug}},{status:201});
    } catch (error) {
      return json({ok:false,code:error instanceof Error ? error.message : "LEGACY_IMPORT_FAILED"},{status:400});
    }
  }

  const tournamentBackup = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/backup$/);
  if (tournamentBackup && request.method === "GET") {
    const tournamentId = decodeURIComponent(tournamentBackup[1]!);
    const accessResult = await tournamentForAccess(tournamentId,request,env,access);
    if (accessResult instanceof Response) return accessResult;
    try {
      const state = await legacyStateForTournament(env,tournamentId);
      return json({format:"huau-tournament-state",revision:accessResult.tournament.workingRevision,state,exportedAt:unixNow()});
    } catch (error) {
      return json({ok:false,code:error instanceof Error?error.message:"BACKUP_FAILED"},{status:500});
    }
  }

  const settingsRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/settings$/);
  if (settingsRoute && request.method === "PUT") {
    const tournamentId = decodeURIComponent(settingsRoute[1]!);
    const accessResult = await tournamentForAccess(tournamentId,request,env,access);
    if (accessResult instanceof Response) return accessResult;
    const body = await readJson<Partial<TournamentSettingsRow> & {startDate?:string;endDate?:string|null;courtCount?:number;currency?:string}>(request);
    // Explicit write route: repair a missing legacy settings row here, never on GET/read paths.
    await ensureTournamentSettings(env, tournamentId);
    const current = await readTournamentSettings(env,tournamentId);
    const dailyStart = /^\d{2}:\d{2}$/.test(body.dailyStart ?? "") ? body.dailyStart! : current.dailyStart;
    const dailyEnd = /^\d{2}:\d{2}$/.test(body.dailyEnd ?? "") ? body.dailyEnd! : current.dailyEnd;
    const minimumGroup = Math.max(2,Math.trunc(Number(body.minimumGroup ?? current.minimumGroup)));
    const preferredGroup = Math.max(minimumGroup,Math.trunc(Number(body.preferredGroup ?? current.preferredGroup)));
    const maximumGroup = Math.max(preferredGroup,Math.trunc(Number(body.maximumGroup ?? current.maximumGroup)));
    const nextRegulationsText = body.regulationsText === undefined ? current.regulationsText : String(body.regulationsText).trim();
    if (nextRegulationsText.length > 30000) return json({ok:false,code:"TOURNAMENT_REGULATIONS_TOO_LONG"},{status:400});
    const nextRegulationsVersion = nextRegulationsText === current.regulationsText ? current.regulationsVersion : current.regulationsVersion + 1;
    const nextDuprRequired = Object.prototype.hasOwnProperty.call(body,"duprRequired") ? (Number(body.duprRequired) ? 1 : 0) : current.duprRequired;
    const nextDuprMax = body.duprMax === undefined ? current.duprMax : body.duprMax;
    if (!isValidCategoryDuprMax(nextDuprMax)) return json({ok:false,code:"INVALID_DUPR_MAX"},{status:400});
    const nextDuprAsOfDate = Object.prototype.hasOwnProperty.call(body,"duprAsOfDate") ? (body.duprAsOfDate ? String(body.duprAsOfDate) : null) : current.duprAsOfDate;
    const nextAllowNoDupr = Object.prototype.hasOwnProperty.call(body,"allowNoDupr") ? (Number(body.allowNoDupr) ? 1 : 0) : current.allowNoDupr;
    if (nextDuprAsOfDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDuprAsOfDate)) return json({ok:false,code:"INVALID_DUPR_AS_OF_DATE"},{status:400});
    const nextCurrency = body.currency === undefined ? null : String(body.currency).trim().toUpperCase();
    if (nextCurrency !== null && !/^[A-Z]{3}$/.test(nextCurrency)) return json({ok:false,code:"INVALID_CURRENCY_CODE"},{status:400});
    const stamp = unixNow();
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `UPDATE tournament_settings SET club=?,city=?,location=?,description=?,contact=?,regulations_text=?,regulations_version=?,dupr_required=?,dupr_max=?,dupr_as_of_date=?,allow_no_dupr=?,daily_start=?,daily_end=?,default_match_minutes=?,payment_type=?,entry_fee_minor=?,base_fee_minor=?,extra_category_fee_minor=?,registration_close_at=?,max_categories_per_player=?,team_individual_fee_minor=?,team_full_fee_minor=?,team_additional_participation_mode=?,team_additional_fee_minor=?,allow_team_age_division_overlap=?,minimum_group=?,preferred_group=?,maximum_group=?,suggested_qualifiers_per_group=?,seeding_method=?,minimum_rest_slots=?,updated_at=? WHERE tournament_id=?`,
      ).bind(body.club ?? current.club,body.city ?? current.city,body.location ?? current.location,body.description ?? current.description,body.contact ?? current.contact,nextRegulationsText,nextRegulationsVersion,nextDuprRequired,nextDuprMax,nextDuprAsOfDate,nextAllowNoDupr,dailyStart,dailyEnd,
        Math.max(5,Math.trunc(Number(body.defaultMatchMinutes ?? current.defaultMatchMinutes))),body.paymentType ?? current.paymentType,
        Object.prototype.hasOwnProperty.call(body,"entryFeeMinor") ? body.entryFeeMinor ?? null : current.entryFeeMinor,
        Object.prototype.hasOwnProperty.call(body,"baseFeeMinor") ? body.baseFeeMinor ?? null : current.baseFeeMinor,
        Object.prototype.hasOwnProperty.call(body,"extraCategoryFeeMinor") ? body.extraCategoryFeeMinor ?? null : current.extraCategoryFeeMinor,
        Object.prototype.hasOwnProperty.call(body,"registrationCloseAt") ? body.registrationCloseAt ?? null : current.registrationCloseAt,
        Object.prototype.hasOwnProperty.call(body,"maxCategoriesPerPlayer") ? (body.maxCategoriesPerPlayer === null ? null : Math.max(1,Math.trunc(Number(body.maxCategoriesPerPlayer)))) : current.maxCategoriesPerPlayer,
        Object.prototype.hasOwnProperty.call(body,"teamIndividualFeeMinor") ? body.teamIndividualFeeMinor ?? null : current.teamIndividualFeeMinor,
        Object.prototype.hasOwnProperty.call(body,"teamFullFeeMinor") ? body.teamFullFeeMinor ?? null : current.teamFullFeeMinor,
        body.teamAdditionalParticipationMode ?? current.teamAdditionalParticipationMode,
        Object.prototype.hasOwnProperty.call(body,"teamAdditionalFeeMinor") ? body.teamAdditionalFeeMinor ?? null : current.teamAdditionalFeeMinor,
        Object.prototype.hasOwnProperty.call(body,"allowTeamAgeDivisionOverlap") ? (Number(body.allowTeamAgeDivisionOverlap) ? 1 : 0) : current.allowTeamAgeDivisionOverlap,
        minimumGroup,preferredGroup,maximumGroup,
        Math.max(0,Math.min(2,Math.trunc(Number(body.suggestedQualifiersPerGroup ?? current.suggestedQualifiersPerGroup)))),safeLegacySeeding(body.seedingMethod ?? current.seedingMethod),
        Math.max(0,Math.min(4,Math.trunc(Number(body.minimumRestSlots ?? current.minimumRestSlots)))),stamp,tournamentId),
      env.HUAU_DB.prepare(
        `UPDATE tournaments SET start_at=COALESCE(?,start_at),end_at=?,court_count=COALESCE(?,court_count),working_revision=working_revision+1,updated_at=? WHERE id=?`,
      ).bind(body.startDate ? unixFromLocal(body.startDate,dailyStart,accessResult.tournament.timezone) : null,body.endDate === undefined ? accessResult.tournament.endAt : body.endDate ? unixFromLocal(body.endDate,dailyEnd,accessResult.tournament.timezone) : null,
        body.courtCount ? Math.max(1,Math.trunc(Number(body.courtCount))) : null,stamp,tournamentId),
      ...(nextCurrency ? [
        env.HUAU_DB.prepare(
          `UPDATE tournament_categories SET currency=?,updated_at=?,version=version+1 WHERE tournament_id=? AND COALESCE(currency,\'\')<>?`,
        ).bind(nextCurrency,stamp,tournamentId,nextCurrency),
      ] : []),
    ]);
    const scheduleInputsChanged =
      body.startDate !== undefined ||
      body.courtCount !== undefined ||
      body.dailyStart !== undefined ||
      body.defaultMatchMinutes !== undefined ||
      body.minimumRestSlots !== undefined;
    if (scheduleInputsChanged) {
      const generated = await env.HUAU_DB.prepare(`SELECT 1 as ok FROM competitions c JOIN tournament_categories tc ON tc.id=c.category_id WHERE tc.tournament_id=? LIMIT 1`).bind(tournamentId).first<{ok:number}>();
      if (generated) await regenerateTournamentSchedule(env,{...accessResult.tournament,courtCount:body.courtCount ? Math.max(1,Math.trunc(Number(body.courtCount))) : accessResult.tournament.courtCount},accessResult.user.id,dailyStart);
    }
    await invalidatePublicCatalogState(env, accessResult.tournament.slug);
    return json({ok:true});
  }

  const tournamentPlayers = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/players$/);
  if (tournamentPlayers && request.method === "POST") {
    const tournamentId = decodeURIComponent(tournamentPlayers[1]!);
    const accessResult = await tournamentForAccess(tournamentId,request,env,access);
    if (accessResult instanceof Response) return accessResult;
    const body = await readJson<{sourceUserId?:string;displayName?:string;manualAge?:number;duprId?:unknown;club?:string;contact?:string;sportGender?:string;duprSingles?:number;duprDoubles?:number;paymentStatus?:string;playerStatus?:string;notes?:string;assignments?:PlayerAssignmentInput[];confirmImpact?:boolean}>(request);
    if ((body.duprSingles !== undefined && !isAdminDuprRating(body.duprSingles)) || (body.duprDoubles !== undefined && !isAdminDuprRating(body.duprDoubles))) return json({ok:false,code:"INVALID_DUPR_RATING"},{status:400});
    const sourceUserId = body.sourceUserId?.trim() || null;
    const parsedDupr = normalizeAdminDuprId(body.duprId === undefined ? "" : body.duprId);
    if (!parsedDupr.ok) return json({ok:false,code:"INVALID_DUPR_ID"},{status:400});
    const manualDuprId = sourceUserId ? null : parsedDupr.value;
    if (sourceUserId && parsedDupr.value!==null) return json({ok:false,code:"USE_ACCOUNT_DUPR_CORRECTION"},{status:409});
    if (manualDuprId!==null && await env.HUAU_DB.prepare(MANUAL_DUPR_CONFLICT_SQL).bind(tournamentId,"",manualDuprId,tournamentId,manualDuprId).first()) return json({ok:false,code:"DUPR_ID_IN_USE_OR_CHANGED"},{status:409});
    const sourceIdentity = sourceUserId ? await sourceUserIdentityForTournament(env,accessResult.tournament,sourceUserId) : null;
    if (sourceUserId && !sourceIdentity) return json({ok:false,code:"SOURCE_USER_NOT_ACTIVE_IN_TOURNAMENT"},{status:409});
    if (sourceIdentity) {
      const existingProfile = await env.HUAU_DB.prepare(`SELECT id FROM tournament_player_profiles WHERE tournament_id=? AND organization_person_id=?`).bind(tournamentId,sourceIdentity.personId).first();
      if (existingProfile) return json({ok:false,code:"DUPLICATE_PLAYER"},{status:409});
    }
    const displayName = body.displayName?.trim() || sourceIdentity?.displayName || "";
    if (!displayName) return json({ok:false,code:"PLAYER_NAME_REQUIRED"},{status:400});
    const duplicate = await env.HUAU_DB.prepare(`SELECT id FROM tournament_player_profiles WHERE tournament_id=? AND lower(display_name)=lower(?)`).bind(tournamentId,displayName).first();
    if (duplicate) return json({ok:false,code:"DUPLICATE_PLAYER"},{status:409});
    let assignments = (body.assignments ?? []).filter((value) => value.categoryId);
    if (sourceUserId) assignments = await restorePartnerLinksForSourceAssignments(env,tournamentId,sourceUserId,assignments);
    if (!sourceUserId) {
      const age = Number(body.manualAge);
      if (!Number.isInteger(age) || age < 1 || age > 110) return json({ok:false,code:"MANUAL_AGE_REQUIRED"},{status:400});
      if (!assignments.length) return json({ok:false,code:"MANUAL_CATEGORY_REQUIRED"},{status:400});
      const seen = new Set<string>();
      for (const a of assignments) {
        if (seen.has(a.categoryId)) return json({ok:false,code:"DUPLICATE_CATEGORY"},{status:409});
        seen.add(a.categoryId);
        const c = await env.HUAU_DB.prepare(`SELECT tournament_id as tournamentId,entry_type as entryType,competition_gender as gender,min_age as minAge,max_age as maxAge,max_entries as maxEntries,registration_status as registrationStatus,structure_locked as structureLocked FROM tournament_categories WHERE id=?`).bind(a.categoryId).first<{tournamentId:string;entryType:string;gender:string|null;minAge:number|null;maxAge:number|null;maxEntries:number|null;registrationStatus:string;structureLocked:number}>();
        if (!c || c.tournamentId !== tournamentId) return json({ok:false,code:"CATEGORY_NOT_FOUND"},{status:404});
        if (c.structureLocked) return json({ok:false,code:"COMPETITION_STRUCTURE_LOCKED"},{status:409});
        if (c.registrationStatus === "closed") return json({ok:false,code:"CATEGORY_REGISTRATION_CLOSED"},{status:409});
        if ((c.minAge !== null && age < c.minAge) || (c.maxAge !== null && age > c.maxAge)) return json({ok:false,code:"AGE_NOT_ELIGIBLE"},{status:409});
        if ((c.gender === "male" || c.gender === "female") && normalizedSportGender(body.sportGender) !== c.gender) return json({ok:false,code:"GENDER_NOT_ELIGIBLE"},{status:409});
        if (c.entryType === "individual" && c.maxEntries !== null) {
          const occupied = await env.HUAU_DB.prepare(`SELECT COUNT(*) as count FROM tournament_entries WHERE category_id=? AND status NOT IN ('withdrawn','rejected','waitlisted')`).bind(a.categoryId).first<{count:number}>();
          if (Number(occupied?.count??0) >= c.maxEntries) return json({ok:false,code:"CATEGORY_CAPACITY_REACHED"},{status:409});
        }
      }
      const existing = await env.HUAU_DB.prepare(`SELECT 1 AS used FROM tournament_registrations tr JOIN user u ON u.id=tr.user_id LEFT JOIN user_profiles up ON up.user_id=u.id WHERE tr.tournament_id=? AND tr.status NOT IN ('cancelled','rejected') AND (LOWER(TRIM(COALESCE(up.first_name,'')||' '||COALESCE(up.last_name,'')))=LOWER(?) OR LOWER(u.name)=LOWER(?)) LIMIT 1`).bind(tournamentId,displayName,displayName).first();
      if (existing) return json({ok:false,code:"PLAYER_ALREADY_REGISTERED_ONLINE"},{status:409});
    }
    const affectedIds = [...new Set(assignments.map((value)=>value.categoryId))];
    const locked = await lockedCategoriesAmong(env,affectedIds);
    if (locked.length && !body.confirmImpact) return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Agregar este jugador modifica categorías ya sorteadas. HUAU guardará snapshots e invalidará sólo esas categorías."},{status:409});
    if (locked.length) await snapshotAndInvalidateCategories(env,accessResult.tournament,accessResult.user,locked,"Before adding tournament player");
    const sportGender = sourceIdentity?.sportGender ?? normalizedSportGender(body.sportGender);
    const contact = body.contact?.trim() || sourceIdentity?.contact || "";
    const profileId = uuid(); const personId = sourceIdentity?.personId ?? await createOrUpdateOrganizationPerson(env,accessResult.tournament,null,displayName,contact,sportGender);
    const sort = await env.HUAU_DB.prepare(`SELECT COALESCE(MAX(sort_order),-1)+1 as nextSort FROM tournament_player_profiles WHERE tournament_id=?`).bind(tournamentId).first<{nextSort:number}>();
    const stamp=unixNow();
    const insertedProfile = await env.HUAU_DB.prepare(
      `INSERT INTO tournament_player_profiles (id,tournament_id,organization_person_id,display_name,club,contact,dupr_singles,dupr_doubles,dupr_id,payment_status,player_status,notes,sort_order,created_at,updated_at,version)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1 WHERE (? IS NULL OR NOT EXISTS (${MANUAL_DUPR_CONFLICT_SQL}))`,
    ).bind(profileId,tournamentId,personId,displayName,body.club?.trim()??"",contact,Number(body.duprSingles??0),Number(body.duprDoubles??0),manualDuprId,normalizedPaymentStatus(body.paymentStatus),normalizedPlayerStatus(body.playerStatus),body.notes?.trim()??"",sort?.nextSort??0,stamp,stamp,manualDuprId,tournamentId,"",manualDuprId,tournamentId,manualDuprId).run();
    if (Number(insertedProfile.meta?.changes??0)!==1) {
      // A concurrent ID assignment won the race. The new person has no profile/entry.
      if (!sourceUserId) await env.HUAU_DB.prepare(`DELETE FROM organization_people WHERE id=? AND user_id IS NULL AND NOT EXISTS (SELECT 1 FROM tournament_player_profiles WHERE organization_person_id=?) AND NOT EXISTS (SELECT 1 FROM entry_members WHERE organization_person_id=?)`).bind(personId,personId,personId).run().catch(()=>undefined);
      return json({ok:false,code:"DUPR_ID_IN_USE_OR_CHANGED"},{status:409});
    }
    if (!sourceUserId) await env.HUAU_DB.prepare(`UPDATE tournament_player_profiles SET manual_age=? WHERE id=?`).bind(Number(body.manualAge),profileId).run();
    try { await replacePlayerAssignments(env,profileId,assignments); } catch(error) { await env.HUAU_DB.prepare(`DELETE FROM tournament_player_profiles WHERE id=?`).bind(profileId).run(); return json({ok:false,code:error instanceof Error?error.message:"PLAYER_ASSIGNMENT_FAILED"},{status:409}); }
    await Promise.all(affectedIds.map((categoryId)=>syncDerivedEntriesForCategory(env,categoryId,accessResult.user.id)));
    await env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(stamp,tournamentId).run();
    await env.HUAU_ASSETS.delete(`public/tournaments/${tournamentId}/participants.json`).catch(()=>undefined);
    const paymentSyncPending = !sourceUserId && !(await syncManualProfileCharge(env,tournamentId,profileId));
    return json({ok:true,player:{id:profileId,displayName},paymentSyncPending},{status:201});
  }

  const tournamentRatingsRoute = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/players\/([^/]+)\/dupr-ratings$/);
  if (tournamentRatingsRoute && request.method === "PUT") {
    const tournamentId=decodeURIComponent(tournamentRatingsRoute[1]!);
    const profileId=decodeURIComponent(tournamentRatingsRoute[2]!);
    const accessResult=await tournamentForAccess(tournamentId,request,env,access);
    if(accessResult instanceof Response)return accessResult;
    const body=await readJson<unknown>(request).catch(()=>null);
    const result=await saveTournamentProfileRatings(env,tournamentId,profileId,body);
    if(!result.ok)return json({ok:false,code:result.code},{status:result.status});
    if(result.changed)await env.HUAU_ASSETS.delete(`public/tournaments/${tournamentId}/participants.json`).catch(()=>undefined);
    return json(result);
  }

  const manualPaymentSyncRoute = url.pathname.match(/^\/api\/admin\/tournament-players\/([^/]+)\/payment-sync$/);
  if (manualPaymentSyncRoute && request.method === "POST") {
    const profileId = decodeURIComponent(manualPaymentSyncRoute[1]!);
    const current = await loadPlayerProfile(env,profileId);
    if (!current) return json({ok:false,code:"PLAYER_NOT_FOUND"},{status:404});
    const accessResult = await tournamentForAccess(current.tournamentId,request,env,access);
    if (accessResult instanceof Response) return accessResult;
    if (current.userId) return json({ok:false,code:"USE_ACCOUNT_PAYMENT_RECONCILIATION"},{status:409});
    return json({ok:true,paymentSyncPending:!(await syncManualProfileCharge(env,current.tournamentId,profileId))});
  }

  const playerRoute = url.pathname.match(/^\/api\/admin\/tournament-players\/([^/]+)$/);
  if (playerRoute && (request.method === "PUT" || request.method === "DELETE")) {
    const profileId = decodeURIComponent(playerRoute[1]!);
    const current = await loadPlayerProfile(env,profileId);
    if (!current) return json({ok:false,code:"PLAYER_NOT_FOUND"},{status:404});
    const accessResult = await tournamentForAccess(current.tournamentId,request,env,access);
    if (accessResult instanceof Response) return accessResult;
    const previousAssignments = (await loadPlayerAssignments(env,current.tournamentId)).filter((row)=>row.playerProfileId===profileId);
    if (request.method === "DELETE") {
      const body: {confirmImpact?:boolean} = await readJson<{confirmImpact?:boolean}>(request).catch(()=>({}));
      const teamCategoryIds = await teamCategoryIdsForPerson(env,current.tournamentId,current.organizationPersonId);
      const affectedIds = [...new Set([...previousAssignments.map((row)=>row.categoryId),...teamCategoryIds])];
      const locked = await lockedCategoriesAmong(env,affectedIds);
      if ((locked.length || teamCategoryIds.length) && !body.confirmImpact) return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:teamCategoryIds.length?"Eliminar este jugador también lo quita de los rosters Team donde esté asignado. Si hay estructuras generadas HUAU guardará snapshots y las invalidará primero.":"Eliminar este jugador invalida categorías ya sorteadas. HUAU guardará snapshots primero."},{status:409});
      const financialHistory = await env.HUAU_DB.prepare(
        `SELECT COUNT(*) as count FROM payment_orders po WHERE po.payer_profile_id=? AND (
           po.status IN ('pending_review','paid','partially_refunded','refunded') OR EXISTS (
             SELECT 1 FROM payment_attempts pa WHERE pa.order_id=po.id AND pa.status IN ('pending','submitted','approved','refunded')
           )
         )`,
      ).bind(profileId).first<{count:number}>();
      if (Number(financialHistory?.count ?? 0) > 0) return json({ok:false,code:"PLAYER_HAS_PAYMENT_HISTORY",message:"Este jugador ya tiene actividad financiera. Conservá su ficha para mantener la auditoría y gestioná el cobro/devolución desde Pagos."},{status:409});
      if (locked.length) await snapshotAndInvalidateCategories(env,accessResult.tournament,accessResult.user,locked,"Before deleting tournament player");
      const grouped = await env.HUAU_DB.prepare(`SELECT 1 FROM entry_members em JOIN tournament_entries e ON e.id=em.entry_id WHERE em.organization_person_id=? AND em.status IN ('accepted','manual') AND e.entry_type IN ('pair','team') AND e.status NOT IN ('withdrawn','rejected') LIMIT 1`).bind(current.organizationPersonId).first();
      if (grouped) return json({ok:false,code:"MANUAL_GROUP_REMOVE_FIRST",message:"Primero desvinculá al jugador del equipo o pareja."},{status:409});
      if (teamCategoryIds.length) await removePersonFromTeamRosters(env,current.tournamentId,current.organizationPersonId);
      await env.HUAU_DB.batch([
        env.HUAU_DB.prepare(`DELETE FROM payment_orders WHERE payer_profile_id=? AND status IN ('draft','awaiting_payment','cancelled')`).bind(profileId),
        env.HUAU_DB.prepare(`DELETE FROM tournament_player_profiles WHERE id=?`).bind(profileId),
      ]);
      await Promise.all(affectedIds.map((categoryId)=>syncDerivedEntriesForCategory(env,categoryId,accessResult.user.id)));
      await env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(unixNow(),current.tournamentId).run();
      await env.HUAU_ASSETS.delete(`public/tournaments/${current.tournamentId}/participants.json`).catch(()=>undefined);
      return json({ok:true});
    }
    const body = await readJson<{displayName?:string;club?:string;contact?:string;sportGender?:string;duprSingles?:number;duprDoubles?:number;paymentStatus?:string;playerStatus?:string;notes?:string;assignments?:PlayerAssignmentInput[];confirmImpact?:boolean}>(request);
    if ((body.duprSingles !== undefined && !isAdminDuprRating(body.duprSingles)) || (body.duprDoubles !== undefined && !isAdminDuprRating(body.duprDoubles))) return json({ok:false,code:"INVALID_DUPR_RATING"},{status:400});
    const nextAssignments = body.assignments ?? previousAssignments.map((row)=>({categoryId:row.categoryId,partnerProfileId:row.partnerProfileId}));
    const nextCategoryIds = nextAssignments.map(row=>row.categoryId);
    const categoriesChanged = !sameStringSet(previousAssignments.map(row=>row.categoryId),nextCategoryIds);
    // Package pricing requires a separate, audited base-charge transfer. Do not bypass
    // the manual-category cancellation safety gate via an unchecked assignment here.
    if (!current.userId && nextCategoryIds.length && previousAssignments.some(row=>!nextCategoryIds.includes(row.categoryId))) {
      const packagePricing = await env.HUAU_DB.prepare(`SELECT 1 AS used FROM tournament_settings WHERE tournament_id=? AND payment_type='base_plus_extra'`).bind(current.tournamentId).first();
      if (packagePricing) return json({ok:false,code:"MANUAL_CANCELLATION_REVIEW_REQUIRED"},{status:409});
    }
    if (current.userId && body.assignments) {
      const previousCategoryIds = new Set(previousAssignments.map(row=>row.categoryId));
      const added = nextAssignments.filter(row=>!previousCategoryIds.has(row.categoryId));
      if (added.length) {
        const registrations = await env.HUAU_DB.prepare(`SELECT category_id as categoryId FROM tournament_registrations WHERE tournament_id=? AND user_id=? AND status NOT IN ('cancelled','rejected')`).bind(current.tournamentId,current.userId).all<{categoryId:string}>();
        const registered = new Set(registrations.results.map(row=>row.categoryId));
        if (added.some(row=>!registered.has(row.categoryId))) return json({ok:false,code:"ADMIN_REGISTRATION_REQUIRED",message:"Agregá la categoría desde Inscripciones, no desde Guardar ficha."},{status:409});
      }
    }
    const groupedManual = await env.HUAU_DB.prepare(`SELECT 1 FROM entry_members em JOIN tournament_entries e ON e.id=em.entry_id JOIN organization_people op ON op.id=em.organization_person_id WHERE em.organization_person_id=? AND op.user_id IS NULL AND e.entry_type IN ('pair','team') AND e.status NOT IN ('withdrawn','rejected') AND em.status IN ('accepted','manual') LIMIT 1`).bind(current.organizationPersonId).first();
    if (groupedManual && !sameStringSet(previousAssignments.map(row=>row.categoryId),nextAssignments.map(row=>row.categoryId))) return json({ok:false,code:"MANUAL_GROUP_EDIT_LOCKED",message:"No cambies categorías de una persona ya incorporada a pareja/equipo sin desvincularla."},{status:409});
    const nextSportGender = normalizedSportGender(body.sportGender ?? current.sportGender);
    const genderChanged = nextSportGender !== current.sportGender;
    const teamCategoryIds = genderChanged ? await teamCategoryIdsForPerson(env,current.tournamentId,current.organizationPersonId) : [];
    const structural = normalizedPlayerStatus(body.playerStatus ?? current.playerStatus) !== current.playerStatus ||
      !sameStringSet(previousAssignments.map((row)=>`${row.categoryId}:${row.partnerProfileId??""}`),nextAssignments.map((row)=>`${row.categoryId}:${row.partnerProfileId??""}`)) ||
      teamCategoryIds.length > 0;
    const affectedIds = [...new Set([...previousAssignments.map((row)=>row.categoryId),...nextAssignments.map((row)=>row.categoryId),...teamCategoryIds])];
    const locked = structural ? await lockedCategoriesAmong(env,affectedIds) : [];
    if (locked.length && !body.confirmImpact) return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Cambiar categorías, pareja, estado competitivo o género deportivo modifica estructuras ya generadas. HUAU guardará snapshots primero."},{status:409});
    if (locked.length) await snapshotAndInvalidateCategories(env,accessResult.tournament,accessResult.user,locked,"Before tournament player structural edit");
    const displayName = body.displayName?.trim() || current.displayName;
    const duplicate = await env.HUAU_DB.prepare(`SELECT id FROM tournament_player_profiles WHERE tournament_id=? AND lower(display_name)=lower(?) AND id<>?`).bind(current.tournamentId,displayName,profileId).first();
    if (duplicate) return json({ok:false,code:"DUPLICATE_PLAYER"},{status:409});
    const contact = body.contact?.trim() ?? current.contact;
    const personId = await createOrUpdateOrganizationPerson(env,accessResult.tournament,profileId,displayName,contact,nextSportGender);
    const stamp=unixNow();
    await env.HUAU_DB.prepare(
      `UPDATE tournament_player_profiles SET organization_person_id=?,display_name=?,club=?,contact=?,dupr_singles=?,dupr_doubles=?,payment_status=?,player_status=?,notes=?,updated_at=?,version=version+1 WHERE id=?`,
    ).bind(personId,displayName,body.club?.trim()??current.club,contact,Number(body.duprSingles??current.duprSingles),Number(body.duprDoubles??current.duprDoubles),normalizedPaymentStatus(body.paymentStatus??current.paymentStatus),normalizedPlayerStatus(body.playerStatus??current.playerStatus),body.notes?.trim()??current.notes,stamp,profileId).run();
    if (structural) {
      try { await replacePlayerAssignments(env,profileId,nextAssignments); } catch(error) { return json({ok:false,code:error instanceof Error?error.message:"PLAYER_ASSIGNMENT_FAILED"},{status:409}); }
    }
    await refreshDerivedDisplaysForCategories(env,affectedIds,accessResult.user.id);
    await env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(stamp,current.tournamentId).run();
    await env.HUAU_ASSETS.delete(`public/tournaments/${current.tournamentId}/participants.json`).catch(()=>undefined);
    const paymentRelevant = categoriesChanged || normalizedPlayerStatus(body.playerStatus ?? current.playerStatus) !== current.playerStatus || displayName !== current.displayName || contact !== current.contact || body.paymentStatus !== undefined;
    const paymentSyncPending = !current.userId && paymentRelevant && !(await syncManualProfileCharge(env,current.tournamentId,profileId));
    return json({ok:true,paymentSyncPending});
  }

  const categoryRoute = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)$/);
  if (categoryRoute && (request.method === "PUT" || request.method === "DELETE")) {
    const categoryId=decodeURIComponent(categoryRoute[1]!);
    const accessResult=await categoryForAccess(categoryId,request,env,access);
    if(accessResult instanceof Response)return accessResult;
    const body: {name?:string;entryType?:"individual"|"pair"|"team";competitionGender?:string|null;scheduledDate?:string|null;minAge?:number|null;maxAge?:number|null;duprMax?:number|null;maxEntries?:number|null;registrationStatus?:"closed"|"open"|"waitlist_only";priceScope?:"free"|"per_entry"|"per_person";priceMinor?:number|null;currency?:string|null;confirmImpact?:boolean} = await readJson<{name?:string;entryType?:"individual"|"pair"|"team";competitionGender?:string|null;scheduledDate?:string|null;minAge?:number|null;maxAge?:number|null;duprMax?:number|null;maxEntries?:number|null;registrationStatus?:"closed"|"open"|"waitlist_only";priceScope?:"free"|"per_entry"|"per_person";priceMinor?:number|null;currency?:string|null;confirmImpact?:boolean}>(request).catch(()=>({}));
    if(request.method==="DELETE"){
      if(accessResult.category.structureLocked&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Eliminar esta categoría borra su estructura competitiva. HUAU guardará un snapshot primero."},{status:409});
      // Category deletion is always destructive, even before a draw exists.
      // Keep a self-contained snapshot so Recovery can recreate it.
      await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,"Before deleting category");
      await env.HUAU_DB.prepare(`DELETE FROM tournament_categories WHERE id=?`).bind(categoryId).run();
      const settings=await readTournamentSettings(env,accessResult.tournament.id); await regenerateTournamentSchedule(env,accessResult.tournament,accessResult.user.id,settings.dailyStart);
      await invalidatePublicTournamentSnapshot(env, accessResult.tournament.slug);
      return json({ok:true});
    }
    const nextEntryType=body.entryType??accessResult.category.entryType;
    const nextCategoryDuprMax=body.duprMax===undefined?(accessResult.category.duprMax??null):body.duprMax;
    if(!isValidCategoryDuprMax(nextCategoryDuprMax))return json({ok:false,code:"INVALID_DUPR_MAX"},{status:400});
    if(nextCategoryDuprMax!==null&&!categoryDuprMode(nextEntryType))return json({ok:false,code:"CATEGORY_DUPR_TEAM_UNSUPPORTED"},{status:400});
    const structural=nextEntryType!==accessResult.category.entryType || (body.competitionGender!==undefined&&body.competitionGender!==accessResult.category.competitionGender);
    if(structural&&accessResult.category.structureLocked&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Cambiar modalidad o género invalida el sorteo y cronograma. HUAU guardará un snapshot primero."},{status:409});
    if(structural&&accessResult.category.structureLocked){await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,"Before category structural edit");await invalidateCategoryCompetition(env,categoryId);}
    const scheduledDate=body.scheduledDate===undefined?accessResult.category.scheduledDate:body.scheduledDate;
    const scheduledDateChanged=scheduledDate!==accessResult.category.scheduledDate;
    const minAge=body.minAge===undefined?accessResult.category.minAge:body.minAge; const maxAge=body.maxAge===undefined?accessResult.category.maxAge:body.maxAge; if(minAge!==null&&maxAge!==null&&minAge>maxAge)return json({ok:false,code:"INVALID_AGE_RANGE"},{status:400});
    const nextRegistrationStatus=body.registrationStatus??accessResult.category.registrationStatus;
    const registrationOpening=body.registrationStatus!==undefined&&body.registrationStatus!==accessResult.category.registrationStatus&&nextRegistrationStatus!=="closed";
    if(registrationOpening&&(accessResult.tournament.structureLocked||accessResult.category.structureLocked))return json({ok:false,code:"COMPETITION_STRUCTURE_LOCKED"},{status:409});
    const nextPriceScope=body.priceScope??accessResult.category.priceScope;
    const nextPriceMinor=body.priceMinor===undefined?accessResult.category.priceMinor:body.priceMinor;
    await env.HUAU_DB.prepare(`UPDATE tournament_categories SET name=COALESCE(?,name),entry_type=?,competition_gender=?,scheduled_date=?,min_age=?,max_age=?,dupr_max=?,max_entries=?,registration_status=?,price_scope=?,price_minor=?,currency=?,updated_at=?,version=version+1 WHERE id=?`).bind(body.name?.trim()||null,nextEntryType,body.competitionGender===undefined?accessResult.category.competitionGender:body.competitionGender,scheduledDate,minAge,maxAge,nextCategoryDuprMax,body.maxEntries===undefined?accessResult.category.maxEntries:body.maxEntries,nextRegistrationStatus,nextPriceScope,nextPriceMinor,body.currency===undefined?accessResult.category.currency:body.currency,unixNow(),categoryId).run();
    if(nextEntryType!==accessResult.category.entryType)await syncDerivedEntriesForCategory(env,categoryId,accessResult.user.id);
    if(structural||scheduledDateChanged){const settings=await readTournamentSettings(env,accessResult.tournament.id);await regenerateTournamentSchedule(env,accessResult.tournament,accessResult.user.id,settings.dailyStart);}
    await invalidatePublicTournamentSnapshot(env, accessResult.tournament.slug);
    return json({ok:true});
  }

  const categoryFormat = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/format$/);
  if (categoryFormat && request.method === "PUT") {
    const categoryId=decodeURIComponent(categoryFormat[1]!); const accessResult=await categoryForAccess(categoryId,request,env,access); if(accessResult instanceof Response)return accessResult;
    const body=await readJson<{config?:Record<string,unknown>;confirmImpact?:boolean}>(request); const config=body.config??{};
    if(accessResult.category.structureLocked&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Cambiar el formato de una categoría sorteada invalida grupos y cronograma. HUAU guardará un snapshot primero."},{status:409});
    if(accessResult.category.structureLocked){await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,"Before format change");await invalidateCategoryCompetition(env,categoryId);}
    const id=await saveCategoryFormatVersion(env,{...accessResult.category,structureLocked:0},accessResult.user.id,config,false);
    await invalidatePublicTournamentSnapshot(env, accessResult.tournament.slug);
    return json({ok:true,formatVersionId:id});
  }

  const formatSimulate = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/format\/simulate$/);
  if (formatSimulate && request.method === "POST") {
    const categoryId=decodeURIComponent(formatSimulate[1]!);const accessResult=await categoryForAccess(categoryId,request,env,access);if(accessResult instanceof Response)return accessResult;
    const entries=await loadEntryModels(env,categoryId);const settings=await readTournamentSettings(env,accessResult.tournament.id);
    const body=await readJson<Record<string,unknown>>(request);const availableMinutes=Math.max(0,Number(body.availableMinutes??0));
    const options=buildLegacyFormatOptions({entries:entries.length,courts:Math.max(1,Number(body.courts??accessResult.tournament.courtCount)),availableMinutes,matchMinutes:Math.max(5,Number(body.matchMinutes??settings.defaultMatchMinutes)),minimumGroup:Math.max(2,Number(body.minimumGroup??settings.minimumGroup)),preferredGroup:Math.max(2,Number(body.preferredGroup??settings.preferredGroup)),maximumGroup:Math.max(2,Number(body.maximumGroup??settings.maximumGroup)),finalDrawMethod:body.finalDrawMethod==="pots"?"pots":"performance",avoidGroupRematches:body.avoidGroupRematches!==false,bronzeMatch:body.bronzeMatch===true,medalBestOf:Number(body.medalBestOf)===3?3:1,medalSchedule:body.medalSchedule==="simultaneous"?"simultaneous":"sequential",standardPointTarget:Math.max(1,Number(body.standardPointTarget??15)),medalPointTarget:Math.max(1,Number(body.medalPointTarget??11)),groupRounds:Number(body.groupRounds)===2?2:1,crossGroupMethod:body.crossGroupMethod==="equalized"?"equalized":"normalized",playoffMode:["standard","top2_final","top3_step","top4_semis","league_only"].includes(String(body.playoffMode))?(String(body.playoffMode) as "standard"|"top2_final"|"top3_step"|"top4_semis"|"league_only"):"standard",consolationMode:body.consolationMode==="knockout"?"knockout":"none",minimumGuaranteedMatches:Math.max(0,Number(body.minimumGuaranteedMatches??0)),wildcardQualifiers:Math.max(0,Number(body.wildcardQualifiers??0)),requestedQualifiersPerGroup:Number(body.requestedQualifiersPerGroup)===1?1:Number(body.requestedQualifiersPerGroup)===2?2:0});
    return json({ok:true,options});
  }

  const groupsGenerate = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/groups$/);
  if(groupsGenerate&&request.method==="POST"){
    const categoryId=decodeURIComponent(groupsGenerate[1]!);const accessResult=await categoryForAccess(categoryId,request,env,access);if(accessResult instanceof Response)return accessResult;
    const body=await readJson<{seedingMethod?:LegacySeedingMethod;groupSizes?:number[];orderedEntryIds?:string[];config?:Record<string,unknown>;scheduledDate?:string;confirmImpact?:boolean}>(request);
    if(body.seedingMethod==="live")return json({ok:false,code:"USE_LIVE_DRAW"},{status:400});
    if(accessResult.category.structureLocked&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Regenerar grupos reemplaza estructura y cronograma. HUAU guardará un snapshot primero."},{status:409});
    if(accessResult.category.structureLocked)await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,"Before group regeneration");
    try{await buildAndPersistCategoryGroups(env,accessResult,body);return json({ok:true});}catch(error){return json({ok:false,code:error instanceof Error?error.message:"GROUP_GENERATION_FAILED"},{status:400});}
  }

  const drawRoute=url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/draw\/(start|next|reset|confirm)$/);
  if(drawRoute&&request.method==="POST"){
    const categoryId=decodeURIComponent(drawRoute[1]!);const action=drawRoute[2]!;const accessResult=await categoryForAccess(categoryId,request,env,access);if(accessResult instanceof Response)return accessResult;
    const body: {groupSizes?:number[];confirmImpact?:boolean} = await readJson<{groupSizes?:number[];confirmImpact?:boolean}>(request).catch(()=>({}));
    // Legacy V2.1 parity: starting/resetting a live draw is only a rehearsal.
    // It MUST NOT alter the currently confirmed competition. The structural
    // replacement happens exclusively when the operator confirms the completed draw.
    if(action==="start"||action==="reset"){
      await syncDerivedEntriesForCategory(env,categoryId,accessResult.user.id);
      const [entries,config]=await Promise.all([loadEntryModels(env,categoryId),savedCategoryConfig(env,accessResult.category)]);
      const sizes=(body.groupSizes?.length?body.groupSizes:Array.isArray(config.groupSizes)?config.groupSizes as number[]:balancedGroupSizes(entries.length,Math.max(1,Number(config.groupCount??1)))).map(Number);
      if(sizes.reduce((sum,value)=>sum+value,0)!==entries.length)return json({ok:false,code:"GROUP_SIZE_MISMATCH"},{status:400});
      const state=createLiveDrawState(entries.map((entry)=>entry.id),sizes);const stamp=unixNow();
      await env.HUAU_DB.prepare(`INSERT INTO tournament_draw_sessions (category_id,status,state_json,created_by_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(category_id) DO UPDATE SET status=excluded.status,state_json=excluded.state_json,created_by_user_id=excluded.created_by_user_id,updated_at=excluded.updated_at`).bind(categoryId,state.status,JSON.stringify(state),accessResult.user.id,stamp,stamp).run();
      return json({ok:true,state});
    }
    const row=await env.HUAU_DB.prepare(`SELECT state_json as stateJson FROM tournament_draw_sessions WHERE category_id=?`).bind(categoryId).first<{stateJson:string}>();if(!row)return json({ok:false,code:"DRAW_NOT_STARTED"},{status:409});
    let state=JSON.parse(row.stateJson) as LiveDrawState;
    if(action==="next"){
      state=advanceLiveDraw(state);await env.HUAU_DB.prepare(`UPDATE tournament_draw_sessions SET status=?,state_json=?,updated_at=? WHERE category_id=?`).bind(state.status,JSON.stringify(state),unixNow(),categoryId).run();return json({ok:true,state});
    }
    if(state.status!=="complete")return json({ok:false,code:"DRAW_NOT_COMPLETE"},{status:409});
    const config=await savedCategoryConfig(env,accessResult.category);
    const labels=Object.keys(state.assignments).sort();const groupSizes=labels.map((label)=>state.assignments[label]?.length??0);const order=labels.flatMap((label)=>state.assignments[label]??[]);
    const finalConfig={...config,groupSizes,groupCount:groupSizes.length,seedingMethod:"live"};
    if(accessResult.category.structureLocked&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Confirmar este sorteo reemplazará los grupos y el cronograma actuales. HUAU guardará un snapshot primero."},{status:409});
    if(accessResult.category.structureLocked)await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,"Before confirming live draw");
    try{await buildAndPersistCategoryGroups(env,accessResult,{seedingMethod:"manual",groupSizes,orderedEntryIds:order,config:finalConfig,scheduledDate:accessResult.category.scheduledDate??dateFromUnix(accessResult.tournament.startAt)});await env.HUAU_DB.prepare(`UPDATE tournament_draw_sessions SET status='confirmed',updated_at=? WHERE category_id=?`).bind(unixNow(),categoryId).run();return json({ok:true,state});}catch(error){return json({ok:false,code:error instanceof Error?error.message:"DRAW_CONFIRM_FAILED"},{status:400});}
  }

  const scheduleRegenerate=url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/schedule\/regenerate$/);
  if(scheduleRegenerate&&request.method==="POST"){
    const tournamentId=decodeURIComponent(scheduleRegenerate[1]!);const accessResult=await tournamentForAccess(tournamentId,request,env,access);if(accessResult instanceof Response)return accessResult;const settings=await readTournamentSettings(env,tournamentId);await regenerateTournamentSchedule(env,accessResult.tournament,accessResult.user.id,settings.dailyStart);return json({ok:true});
  }
  const resetCompetition=url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/reset-competition$/);
  if(resetCompetition&&request.method==="POST"){
    const tournamentId=decodeURIComponent(resetCompetition[1]!);
    const accessResult=await tournamentForAccess(tournamentId,request,env,access);if(accessResult instanceof Response)return accessResult;
    const body: {confirm?:boolean}=await readJson<{confirm?:boolean}>(request).catch(()=>({}));
    if(!body.confirm)return json({ok:false,code:"RESET_CONFIRM_REQUIRED",impact:"Elimina formatos activos, grupos, resultados y cronograma. Conserva jugadores, categorías y datos del torneo."},{status:409});
    const categoryRows=await env.HUAU_DB.prepare(`SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,scheduled_date as scheduledDate,sort_order as sortOrder,structure_locked as structureLocked,format_version_id as formatVersionId FROM tournament_categories WHERE tournament_id=? ORDER BY sort_order`).bind(tournamentId).all<CategoryRow>();
    for(const category of categoryRows.results){
      if(category.formatVersionId||category.structureLocked)await snapshotCategory(env,accessResult.tournament,category,accessResult.user.id,"Before competition reset");
    }
    const stamp=unixNow();
    await runBatches(env.HUAU_DB,[
      env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE tournament_id=?`).bind(tournamentId),
      env.HUAU_DB.prepare(`DELETE FROM tournament_draw_sessions WHERE category_id IN (SELECT id FROM tournament_categories WHERE tournament_id=?)`).bind(tournamentId),
      env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id IN (SELECT id FROM tournament_categories WHERE tournament_id=?)`).bind(tournamentId),
      env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=NULL,structure_locked=0,updated_at=?,version=version+1 WHERE tournament_id=?`).bind(stamp,tournamentId),
      env.HUAU_DB.prepare(`UPDATE tournaments SET status='draft',structure_locked=0,working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(stamp,tournamentId),
    ]);
    await audit(env,accessResult.tournament,accessResult.user.id,"tournament.competition.reset","Reset competition while preserving tournament data and players","tournament",tournamentId);
    await invalidatePublicCatalogState(env, accessResult.tournament.slug);
    return json({ok:true});
  }
  const categoryCreate = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/categories$/);
  if (categoryCreate && request.method === "POST") {
    const tournamentId = decodeURIComponent(categoryCreate[1]!);
    const accessResult = await tournamentForAccess(tournamentId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    const body = await readJson<{ name?: string; entryType?: string; competitionGender?: string | null; scheduledDate?: string | null; minAge?:number|null;maxAge?:number|null;duprMax?:number|null;maxEntries?:number|null;registrationStatus?:"closed"|"open"|"waitlist_only";priceScope?:"free"|"per_entry"|"per_person";priceMinor?:number|null;currency?:string|null }>(request);
    const name = body.name?.trim();
    if (!name || !["individual","pair","team"].includes(body.entryType ?? "")) return json({ ok: false, code: "INVALID_CATEGORY" }, { status: 400 });
    const categoryDuprMax=body.duprMax===undefined?null:body.duprMax;
    if(!isValidCategoryDuprMax(categoryDuprMax))return json({ok:false,code:"INVALID_DUPR_MAX"},{status:400});
    if(categoryDuprMax!==null&&!categoryDuprMode(body.entryType??""))return json({ok:false,code:"CATEGORY_DUPR_TEAM_UNSUPPORTED"},{status:400});
    const sortRow = await env.HUAU_DB.prepare(`SELECT COALESCE(MAX(sort_order),-1)+1 as nextSort FROM tournament_categories WHERE tournament_id=?`).bind(tournamentId).first<{ nextSort: number }>();
    const categoryId = uuid(); const stamp=unixNow();
    await env.HUAU_DB.prepare(
      `INSERT INTO tournament_categories (id,tournament_id,name,entry_type,competition_gender,min_age,max_age,dupr_max,max_entries,registration_status,price_scope,price_minor,currency,format_version_id,scheduled_date,sort_order,structure_locked,created_at,updated_at,version)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?, ?,0,?,?,1)`,
    ).bind(categoryId,tournamentId,name,body.entryType,body.competitionGender ?? null,body.minAge??null,body.maxAge??null,categoryDuprMax,body.maxEntries??null,body.registrationStatus??"closed",body.priceScope??"free",body.priceMinor??null,body.currency??"UYU",body.scheduledDate ?? null,sortRow?.nextSort ?? 0,stamp,stamp).run();
    await env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=?`).bind(stamp,tournamentId).run();
    await invalidatePublicTournamentSnapshot(env, accessResult.tournament.slug);
    return json({ ok:true, category:{ id:categoryId,name } },{status:201});
  }

  const addEntry = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/entries$/);
  if (addEntry && request.method === "POST") {
    const categoryId = decodeURIComponent(addEntry[1]!);
    const accessResult = await categoryForAccess(categoryId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    const body = await readJson<{ displayName?: string; members?: string[]; seedRating?: number; confirmImpact?: boolean }>(request);
    const members=(body.members ?? []).map((value)=>value.trim()).filter(Boolean);
    const expected = accessResult.category.entryType === "individual" ? 1 : accessResult.category.entryType === "pair" ? 2 : Math.max(1,members.length);
    if (members.length !== expected && accessResult.category.entryType !== "team") return json({ok:false,code:"INVALID_MEMBER_COUNT"},{status:400});
    if (!members.length) return json({ok:false,code:"MEMBERS_REQUIRED"},{status:400});
    if (accessResult.category.structureLocked && !body.confirmImpact) return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"The category draw and schedule will be invalidated. A snapshot will be created first."},{status:409});
    if (accessResult.category.structureLocked) {
      await snapshotCategory(env, accessResult.tournament, accessResult.category, accessResult.user.id, "Before participant structural change");
      await env.HUAU_DB.batch([
        env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=?`).bind(categoryId),
        env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id=?`).bind(categoryId),
        env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=NULL,structure_locked=0,updated_at=? WHERE id=?`).bind(unixNow(),categoryId),
      ]);
    }
    const entryId=uuid(); const stamp=unixNow(); const displayName=body.displayName?.trim() || members.join(" / ");
    const statements:D1PreparedStatement[]=[env.HUAU_DB.prepare(
      `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,created_at,updated_at,version)
       VALUES (?,?,?,?,NULL,'confirmed',NULL,?,?,1,?,?,1)`,
    ).bind(entryId,categoryId,accessResult.category.entryType,displayName,Number(body.seedRating||0),accessResult.user.id,stamp,stamp)];
    members.forEach((member,index)=>{
      const personId=uuid(); const parts=member.split(/\s+/); const first=parts.shift() || member; const last=parts.join(" ");
      statements.push(env.HUAU_DB.prepare(
        `INSERT INTO organization_people (id,organization_id,user_id,first_name,last_name,email,phone,sport_gender,source,status,created_at,updated_at)
         VALUES (?,?,NULL,?,?,NULL,NULL,NULL,'manual','active',?,?)`,
      ).bind(personId,accessResult.tournament.organizerOrganizationId,first,last,stamp,stamp));
      statements.push(env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?, ?,NULL,'manual',NULL,?,?,?)`,
      ).bind(uuid(),entryId,personId,index===0?"captain":"player",stamp,stamp,stamp));
    });
    statements.push(env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,structure_locked=0,updated_at=? WHERE id=?`).bind(stamp,accessResult.tournament.id));
    await runBatches(env.HUAU_DB,statements);
    await invalidatePublicTournamentSnapshot(env, accessResult.tournament.slug);
    return json({ok:true,entry:{id:entryId,displayName}},{status:201});
  }

  const reorderCategory = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/order$/);
  if (reorderCategory && request.method === "POST") {
    const categoryId = decodeURIComponent(reorderCategory[1]!);
    const accessResult = await categoryForAccess(categoryId, request, env, access);
    if (accessResult instanceof Response) return accessResult;
    const body = await readJson<{ direction?: "up" | "down" }>(request);
    if (body.direction !== "up" && body.direction !== "down") return json({ ok:false, code:"INVALID_DIRECTION" }, { status:400 });
    const rows = await env.HUAU_DB.prepare(
      `SELECT id,sort_order as sortOrder FROM tournament_categories WHERE tournament_id=? ORDER BY sort_order,name`,
    ).bind(accessResult.tournament.id).all<{ id:string; sortOrder:number }>();
    const index = rows.results.findIndex((row) => row.id === categoryId);
    const targetIndex = body.direction === "up" ? index - 1 : index + 1;
    if (index < 0 || targetIndex < 0 || targetIndex >= rows.results.length) return json({ ok:true });
    const current = rows.results[index]!;
    const target = rows.results[targetIndex]!;
    const targetCategory = await env.HUAU_DB.prepare(
      `SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,scheduled_date as scheduledDate,sort_order as sortOrder,structure_locked as structureLocked,format_version_id as formatVersionId FROM tournament_categories WHERE id=?`,
    ).bind(target.id).first<CategoryRow>();
    if (accessResult.category.formatVersionId) await snapshotCategory(env, accessResult.tournament, accessResult.category, accessResult.user.id, "Before category order change");
    if (targetCategory?.formatVersionId) await snapshotCategory(env, accessResult.tournament, targetCategory, accessResult.user.id, "Before category order change");
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(`UPDATE tournament_categories SET sort_order=?,updated_at=? WHERE id=?`).bind(target.sortOrder, unixNow(), current.id),
      env.HUAU_DB.prepare(`UPDATE tournament_categories SET sort_order=?,updated_at=? WHERE id=?`).bind(current.sortOrder, unixNow(), target.id),
    ]);
    const dailyStart = await tournamentDailyStart(env, accessResult.tournament.id);
    await regenerateTournamentSchedule(env, accessResult.tournament, accessResult.user.id, dailyStart);
    await audit(env, accessResult.tournament, accessResult.user.id, "category.order", "Changed category schedule order", "category", categoryId, { direction: body.direction });
    return json({ ok:true });
  }

  const generate = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/generate$/);
  if (generate && request.method === "POST") {
    const categoryId=decodeURIComponent(generate[1]!); const accessResult=await categoryForAccess(categoryId,request,env,access); if(accessResult instanceof Response)return accessResult;
    const body=await readJson<{ groupCount?:number; scheduledDate?:string; dailyStart?:string; matchMinutes?:number; format?:Partial<StandardCompetitionFormat>; confirmImpact?:boolean }>(request);
    const entries=await loadEntryModels(env,categoryId); if(entries.length<2)return json({ok:false,code:"NOT_ENOUGH_ENTRIES"},{status:400});
    const groupCount=Math.max(1,Math.min(entries.length,Math.trunc(body.groupCount||1))); const scheduledDate=body.scheduledDate || dateFromUnix(accessResult.tournament.startAt);
    if(accessResult.category.structureLocked && !body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Existing draw and schedule will be replaced. A category snapshot will be created first."},{status:409});
    await snapshotCategory(env,accessResult.tournament,accessResult.category,accessResult.user.id,accessResult.category.structureLocked?"Before category regeneration":"Before first category generation");
    const format=normalizeStandardFormat(body.format); const groups=distributeEntriesIntoGroups(entries,groupCount).map((group)=>({...group,id:uuid()}));
    const competition=buildCompetitionFromGroups({id:uuid(),categoryId,groups,format});
    const versionRow=await env.HUAU_DB.prepare(`SELECT COALESCE(MAX(version_number),0)+1 as nextVersion FROM competition_format_versions WHERE category_id=?`).bind(categoryId).first<{nextVersion:number}>();
    const formatId=uuid(); const stamp=unixNow(); const config={...format,matchMinutes:Math.max(5,Math.trunc(body.matchMinutes||15)),dailyStart:body.dailyStart||"09:00",groupCount};
    const statements:D1PreparedStatement[]=[
      env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=?`).bind(categoryId),
      env.HUAU_DB.prepare(`DELETE FROM competitions WHERE category_id=?`).bind(categoryId),
      env.HUAU_DB.prepare(`INSERT INTO competition_format_versions (id,category_id,version_number,format_kind,config_json,explanation_schema_version,created_by_user_id,created_at,locked_at) VALUES (?,?,?,'standard',?,1,?,?,?)`).bind(formatId,categoryId,versionRow?.nextVersion??1,JSON.stringify(config),accessResult.user.id,stamp,stamp),
      env.HUAU_DB.prepare(`INSERT INTO competitions (id,category_id,format_version_id,status,structure_revision,created_at,updated_at) VALUES (?,?,?,'groups_generated',1,?,?)`).bind(competition.id,categoryId,formatId,stamp,stamp),
    ];
    groups.forEach((group,groupIndex)=>{statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_groups (id,competition_id,name,sort_order) VALUES (?,?,?,?)`).bind(group.id,competition.id,group.name,groupIndex));group.entries.forEach((entry,entryIndex)=>statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_group_entries (group_id,entry_id,seed,sort_order) VALUES (?,?,?,?)`).bind(group.id,entry.id,entryIndex+1,entryIndex)));});
    competition.encounters.forEach((encounter)=>{statements.push(env.HUAU_DB.prepare(`INSERT INTO competition_encounters (id,competition_id,stage,group_id,round_label,round_number,leg_number,entry_a_id,entry_b_id,source_encounter_a_id,source_encounter_b_id,source_loser_a_id,source_loser_b_id,status,winner_entry_id,created_at,updated_at,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,?,?,1)`).bind(encounter.id,competition.id,encounter.stage,encounter.groupId,encounter.roundLabel,encounter.roundNumber,encounter.legNumber,encounter.entryA?.id??null,encounter.entryB?.id??null,encounter.sourceEncounterAId,encounter.sourceEncounterBId,encounter.sourceLoserAId,encounter.sourceLoserBId,stamp,stamp));statements.push(env.HUAU_DB.prepare(`INSERT INTO matches (id,encounter_id,rubber_key,rubber_order,mode,competition_gender,best_of,point_target,scoring_mode,status,side_a_label,side_b_label,winner_side,manual_override,created_at,updated_at,version) VALUES (?,?,NULL,1,?, ?,?,?,?,'pending',?,?,NULL,0,?,?,1)`).bind(uuid(),encounter.id,accessResult.category.entryType==="individual"?"singles":"doubles",accessResult.category.competitionGender,encounter.bestOf,encounter.pointTarget,standardScoringModeFor(competition.format,encounter.stage),encounter.entryA?.name??null,encounter.entryB?.name??null,stamp,stamp));});
    statements.push(env.HUAU_DB.prepare(`UPDATE tournament_categories SET format_version_id=?,scheduled_date=?,structure_locked=1,updated_at=?,version=version+1 WHERE id=?`).bind(formatId,scheduledDate,stamp,categoryId));
    await runBatches(env.HUAU_DB,statements);
    await regenerateTournamentSchedule(env, accessResult.tournament, accessResult.user.id, body.dailyStart || "09:00");
    await audit(env,accessResult.tournament,accessResult.user.id,"category.generate","Generated groups and tournament schedule","category",categoryId,{groupCount,entryCount:entries.length});
    return json({ok:true});
  }

  const finals = url.pathname.match(/^\/api\/admin\/categories\/([^/]+)\/finals$/);
  if(finals && request.method==="POST"){
    const categoryId=decodeURIComponent(finals[1]!);
    const accessResult=await categoryForAccess(categoryId,request,env,access);
    if(accessResult instanceof Response)return accessResult;
    try{
      await createFinalPhaseForCategory(env,accessResult,false);
      return json({ok:true});
    }catch(error){
      const code=error instanceof Error?error.message:"FINAL_PHASE_FAILED";
      return json({ok:false,code},{status:code==="GROUPS_INCOMPLETE"||code==="COMPETITION_NOT_GENERATED"?409:400});
    }
  }

  const matchResult=url.pathname.match(/^\/api\/admin\/matches\/([^/]+)\/result$/);
  if(matchResult && request.method==="POST"){
    const matchId=decodeURIComponent(matchResult[1]!);
    const lookup=await env.HUAU_DB.prepare(
      `SELECT tc.id as categoryId,tc.tournament_id as tournamentId,ce.id as encounterId,ce.stage,m.best_of as bestOf,
              CASE WHEN mr.match_id IS NULL THEN 0 ELSE 1 END as hadResult,c.id as competitionId
         FROM matches m JOIN competition_encounters ce ON ce.id=m.encounter_id JOIN competitions c ON c.id=ce.competition_id
         JOIN tournament_categories tc ON tc.id=c.category_id LEFT JOIN match_results mr ON mr.match_id=m.id WHERE m.id=?`,
    ).bind(matchId).first<{categoryId:string;tournamentId:string;encounterId:string;stage:string;bestOf:number;hadResult:number;competitionId:string}>();
    if(!lookup)return json({ok:false,code:"MATCH_NOT_FOUND"},{status:404});
    const accessResult=await tournamentForAccess(lookup.tournamentId,request,env,access);if(accessResult instanceof Response)return accessResult;
    const categoryAccess=await categoryForAccess(lookup.categoryId,request,env,access);if(categoryAccess instanceof Response)return categoryAccess;
    const body=await readJson<{scoreA?:number;scoreB?:number;sets?:Array<{scoreA:number;scoreB:number}>;confirmImpact?:boolean}>(request);

    let competition=await loadCompetition(env,lookup.categoryId);if(!competition)return json({ok:false,code:"COMPETITION_NOT_FOUND"},{status:404});
    if(lookup.stage==="group"&&lookup.hadResult&&competition.finalGenerated){
      const finishedFinal=competition.encounters.some((encounter)=>encounter.stage!=="group"&&encounter.status==="finished");
      if(finishedFinal&&!body.confirmImpact)return json({ok:false,code:"STRUCTURE_CHANGE_CONFIRM_REQUIRED",impact:"Corregir este resultado cambia los clasificados y la llave ya iniciada. HUAU guardará un snapshot y regenerará la fase final."},{status:409});
      await snapshotCategory(env,accessResult.tournament,categoryAccess.category,accessResult.user.id,"Before group result correction with final phase");
      await env.HUAU_DB.batch([
        env.HUAU_DB.prepare(`DELETE FROM schedule_items WHERE category_id=? AND stage!='group'`).bind(lookup.categoryId),
        env.HUAU_DB.prepare(`DELETE FROM competition_encounters WHERE competition_id=? AND stage!='group'`).bind(lookup.competitionId),
        env.HUAU_DB.prepare(`UPDATE competitions SET status='group_stage',updated_at=?,structure_revision=structure_revision+1 WHERE id=?`).bind(unixNow(),lookup.competitionId),
      ]);
      competition=(await loadCompetition(env,lookup.categoryId))!;
    }

    let updated:Competition;
    try{
      updated=lookup.bestOf===3
        ?withEncounterResult(competition,lookup.encounterId,{sets:body.sets??[]})
        :withEncounterResult(competition,lookup.encounterId,{scoreA:Number(body.scoreA),scoreB:Number(body.scoreB)});
    }catch(error){return json({ok:false,code:error instanceof Error?error.message:"INVALID_RESULT"},{status:400});}
    const target=updated.encounters.find((encounter)=>encounter.id===lookup.encounterId)!;
    const stamp=unixNow();
    const statements:D1PreparedStatement[]=[];
    for(const encounter of updated.encounters){
      const before=competition.encounters.find((candidate)=>candidate.id===encounter.id);if(!before)continue;
      const changed=before.entryA?.id!==encounter.entryA?.id||before.entryB?.id!==encounter.entryB?.id||before.status!==encounter.status||before.winnerEntryId!==encounter.winnerEntryId;
      if(!changed)continue;
      statements.push(env.HUAU_DB.prepare(
        `UPDATE competition_encounters SET entry_a_id=?,entry_b_id=?,status=?,winner_entry_id=?,updated_at=?,version=version+1 WHERE id=?`,
      ).bind(encounter.entryA?.id??null,encounter.entryB?.id??null,encounter.status,encounter.winnerEntryId,stamp,encounter.id));
      statements.push(env.HUAU_DB.prepare(
        `UPDATE matches SET side_a_label=?,side_b_label=?,status=CASE WHEN ? IN ('finished','bye','skipped') THEN 'finished' WHEN ?='ready' THEN 'ready' ELSE status END,updated_at=?,version=version+1 WHERE encounter_id=?`,
      ).bind(encounter.entryA?.name??null,encounter.entryB?.name??null,encounter.status,encounter.status,stamp,encounter.id));
    }
    const winnerSide=target.winnerEntryId===target.entryA?.id?"A":"B";
    statements.push(
      env.HUAU_DB.prepare(`UPDATE matches SET status='finished',winner_side=?,side_a_label=?,side_b_label=?,updated_at=?,version=version+1 WHERE id=?`).bind(winnerSide,target.entryA?.name??null,target.entryB?.name??null,stamp,matchId),
      env.HUAU_DB.prepare(
        `INSERT INTO match_results (match_id,score_a,score_b,winner_side,result_status,entered_by_user_id,entered_at,corrected_at,updated_at)
         VALUES (?,?,?,?, 'final',?,?,NULL,?)
         ON CONFLICT(match_id) DO UPDATE SET score_a=excluded.score_a,score_b=excluded.score_b,winner_side=excluded.winner_side,result_status='corrected',entered_by_user_id=excluded.entered_by_user_id,corrected_at=excluded.entered_at,updated_at=excluded.updated_at`,
      ).bind(matchId,target.scoreA,target.scoreB,winnerSide,accessResult.user.id,stamp,stamp),
      env.HUAU_DB.prepare(`DELETE FROM match_sets WHERE match_id=?`).bind(matchId),
    );
    target.sets.forEach((set,index)=>statements.push(env.HUAU_DB.prepare(`INSERT INTO match_sets (id,match_id,set_number,score_a,score_b,winner_side) VALUES (?,?,?,?,?,?)`).bind(uuid(),matchId,index+1,set.scoreA,set.scoreB,set.scoreA>set.scoreB?"A":"B")));
    statements.push(env.HUAU_DB.prepare(`UPDATE schedule_items SET status='completed',updated_at=?,version=version+1 WHERE match_id=?`).bind(stamp,matchId));
    await runBatches(env.HUAU_DB,statements);

    const after=await loadCompetition(env,lookup.categoryId);
    if(after&&lookup.stage==="group"&&!after.finalGenerated&&after.encounters.filter((encounter)=>encounter.stage==="group").every((encounter)=>encounter.status==="finished")){
      await createFinalPhaseForCategory(env,categoryAccess,true);
    }else if(after&&after.finalGenerated&&after.encounters.every((encounter)=>encounter.status==="finished"||encounter.status==="bye"||encounter.status==="skipped")){
      await env.HUAU_DB.batch([
        env.HUAU_DB.prepare(`UPDATE competitions SET status='completed',updated_at=? WHERE id=?`).bind(stamp,after.id),
        env.HUAU_DB.prepare(`UPDATE tournaments SET status=CASE WHEN NOT EXISTS (SELECT 1 FROM competitions c JOIN tournament_categories tc ON tc.id=c.category_id WHERE tc.tournament_id=? AND c.status!='completed') THEN 'completed' ELSE status END,updated_at=? WHERE id=?`).bind(lookup.tournamentId,stamp,lookup.tournamentId),
      ]);
    }
    await audit(env,accessResult.tournament,accessResult.user.id,lookup.hadResult?"match.result.corrected":"match.result","Saved match result","match",matchId,{encounterId:lookup.encounterId});
    return json({ok:true});
  }
  const restore=url.pathname.match(/^\/api\/admin\/tournament-snapshots\/([^/]+)\/restore$/); if(restore && request.method==="POST")return restoreSnapshot(env,decodeURIComponent(restore[1]!),request,access);
  return null;
}

import { categoryDuprViolation, hasDuprId, tournamentDuprViolation } from "../CategoryDuprPolicy";
import { redundantLegacyPairIds } from "../PairEntryIntegrity";
import { administrativeDuprOverrideAllowed, UNSAFE_MANUAL_ORDER_SQL, LEGACY_SINGLE_SAFE_SQL } from "../AdminRegistrationSafety";
import { normalizeAdminDuprId, MANUAL_DUPR_CONFLICT_SQL } from "../AdminProfileSafety";
import {
  capacityDecision,
  categoryLimitReached,
  evaluateRegistrationEligibility,
  parseTeamFormat,
  registrationPriceMinor,
  resolveRegistrationPricing,
  resolveTeamIndividualPrice,
  teamAgeDivisionOverlapBlocked,
  validateTeamRoster,
  type RegistrationCategoryRule,
  type TeamAdditionalParticipationMode,
  type TeamRosterMember,
} from "@huau/core";
import { sendTransactionalEmailOnce } from "./email";
import { hasTournamentOrganizerAccess } from "./tournament-organizer";
import { assistedCandidates, assistedRegistrationViews, createAssistedRequest, handleAssistedAdminApi } from "./assisted-manual";

type CurrentUser = { id: string; name: string; email: string };
type AccessHelpers = {
  requireUser: (request: Request, env: Env) => Promise<CurrentUser | null>;
  isOrgAdmin: (userId: string, organizationId: string, env: Env, request?: Request) => Promise<boolean>;
  refreshOrganizerCourtesyOrder?: (env: Env, tournamentId: string, userId: string) => Promise<void>;
  isPlatformAdmin?: (userId:string,email:string,env:Env)=>Promise<boolean>;
};

type TournamentRow = {
  id: string;
  organizerOrganizationId: string;
  name: string;
  slug: string;
  sport: string;
  status: string;
  visibility: string;
  startAt: number;
  endAt: number | null;
  timezone: string;
  courtCount: number;
  publicHeroR2Key: string | null;
  publicParticipants: number;
  structureLocked: number;
};

type CategoryRow = RegistrationCategoryRule & {
  id: string;
  tournamentId: string;
  name: string;
  duprMax?: number | null;
  structureLocked: number;
  formatVersionId: string | null;
};

type ProfileRow = {
  firstName: string;
  lastName: string;
  birthDate: string | null;
  sportGender: "male" | "female" | "unspecified";
  phone: string | null;
  duprSingles: number | null;
  duprDoubles: number | null;
  duprId: string | null;
};

type PricingSettingsRow = {
  paymentType: "per_category" | "base_plus_extra" | "free";
  entryFeeMinor: number | null;
  baseFeeMinor: number | null;
  extraCategoryFeeMinor: number | null;
  registrationCloseAt: number | null;
  regulationsText: string;
  regulationsVersion: number;
  duprRequired: number;
  duprMax: number | null;
  duprAsOfDate: string | null;
  allowNoDupr: number;
  maxCategoriesPerPlayer: number | null;
  teamIndividualFeeMinor: number | null;
  teamFullFeeMinor: number | null;
  teamAdditionalParticipationMode: TeamAdditionalParticipationMode;
  teamAdditionalFeeMinor: number | null;
  allowTeamAgeDivisionOverlap: number;
};

type RegistrationRow = {
  id: string;
  tournamentId: string;
  categoryId: string;
  entryId: string | null;
  userId: string;
  status: string;
  participantCount: number;
  priceScope: "free" | "per_entry" | "per_person";
  baseAmountMinor: number;
  discountMinor: number;
  finalAmountMinor: number;
  currency: string | null;
  waitlistPosition: number | null;
  registrationNumber: number;
  coveredByRegistrationId: string | null;
  paidAmountMinor: number;
  refundedAmountMinor: number;
};

type TeamPaymentMode = "individual" | "team_full";

type MatchInvitationRow = {
  id: string;
  tournamentId: string;
  categoryId: string;
  kind: "pair" | "team";
  inviterRegistrationId: string;
  inviteeRegistrationId: string;
  inviterUserId: string;
  inviteeUserId: string;
  teamEntryId: string | null;
  status: string;
  expiresAt: number;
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
const now = () => Math.floor(Date.now() / 1000);
const dateFromUnix = (value: number) => new Date((value < 10_000_000_000 ? value * 1000 : value)).toISOString().slice(0, 10);
const activeRegistrationSql = `status NOT IN ('cancelled','rejected')`;

function parseJsonOrNull(value: string | null): unknown | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

type RegistrationEmailItem = {
  registrationId: string;
  categoryName: string;
  status: string;
  waitlistPosition: number | null;
  finalAmountMinor: number;
  currency: string;
};

function registrationEmailStatus(item: RegistrationEmailItem) {
  if (item.status === "waitlisted") {
    return item.waitlistPosition
      ? `Lista de espera · posición ${item.waitlistPosition}`
      : "Lista de espera";
  }
  if (item.status === "awaiting_payment") {
    return `Pendiente de pago · ${registrationMoney(item.finalAmountMinor, item.currency)}`;
  }
  if (item.status === "confirmed") return "Confirmada";
  return item.status.replaceAll("_", " ");
}

function registrationMoney(minor: number, currency: string) {
  return `${(Math.max(0, Math.trunc(minor)) / 100).toFixed(2)} ${currency}`;
}

async function sendRegistrationCreatedEmail(
  env: Env,
  tournament: TournamentRow,
  user: CurrentUser,
  items: RegistrationEmailItem[],
) {
  if (!items.length) return;

  const hasWaitlist = items.some((item) => item.status === "waitlisted");
  const hasPendingPayment = items.some((item) => item.status === "awaiting_payment");
  const body = hasWaitlist
    ? "Recibimos tu inscripción. Una o más categorías quedaron en lista de espera."
    : hasPendingPayment
      ? "Recibimos tu inscripción. Tenés pagos pendientes para completar la confirmación."
      : "Tu inscripción quedó confirmada.";

  await sendTransactionalEmailOnce(env, {
    eventKey: `registration-created:${items.map((item) => item.registrationId).sort().join(":")}`,
    kind: "tournament_registration_created",
    email: {
      to: user.email,
      toName: user.name,
      subject: `Inscripción recibida · ${tournament.name}`,
      heading: "Recibimos tu inscripción",
      body,
      actionLabel: "Ver mis inscripciones",
      actionUrl: `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/app/registrations`,
      footer: "Podés consultar el estado actualizado de tu inscripción desde Mi HUAU.",
      tag: "huau-tournament-registration",
      details: [
        { label: "Torneo", value: tournament.name },
        ...items.map((item) => ({
          label: item.categoryName,
          value: registrationEmailStatus(item),
        })),
      ],
    },
  });
}

async function tournamentBySlug(env: Env, slug: string) {
  return env.HUAU_DB.prepare(
    `SELECT id,organizer_organization_id as organizerOrganizationId,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,timezone,court_count as courtCount,public_hero_r2_key as publicHeroR2Key,COALESCE(public_participants,0) as publicParticipants,structure_locked as structureLocked FROM tournaments WHERE slug=?`,
  ).bind(slug).first<TournamentRow>();
}

async function tournamentById(env: Env, id: string) {
  return env.HUAU_DB.prepare(
    `SELECT id,organizer_organization_id as organizerOrganizationId,name,slug,sport,status,visibility,start_at as startAt,end_at as endAt,timezone,court_count as courtCount,public_hero_r2_key as publicHeroR2Key,COALESCE(public_participants,0) as publicParticipants,structure_locked as structureLocked FROM tournaments WHERE id=?`,
  ).bind(id).first<TournamentRow>();
}

async function categoryById(env: Env, id: string) {
  return env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,name,entry_type as entryType,competition_gender as competitionGender,min_age as minAge,max_age as maxAge,dupr_max as duprMax,max_entries as maxEntries,registration_status as registrationStatus,price_scope as priceScope,price_minor as priceMinor,currency,structure_locked as structureLocked,format_version_id as formatVersionId FROM tournament_categories WHERE id=?`,
  ).bind(id).first<CategoryRow>();
}

async function profileForUser(env: Env, userId: string) {
  return env.HUAU_DB.prepare(
    `SELECT first_name as firstName,last_name as lastName,birth_date as birthDate,COALESCE(sport_gender,'unspecified') as sportGender,phone,dupr_singles as duprSingles,dupr_doubles as duprDoubles,dupr_id as duprId FROM user_profiles WHERE user_id=?`,
  ).bind(userId).first<ProfileRow>();
}

async function userById(env: Env, userId: string) {
  return env.HUAU_DB.prepare(`SELECT id,name,email FROM user WHERE id=?`).bind(userId).first<CurrentUser>();
}

async function registrationCloseAt(env: Env, tournamentId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT registration_close_at as registrationCloseAt FROM tournament_settings WHERE tournament_id=?`,
  ).bind(tournamentId).first<{ registrationCloseAt: number | null }>();
  return row?.registrationCloseAt ?? null;
}

type PublicTournamentInfoRow = {
  club: string;
  city: string;
  location: string;
  description: string;
  contact: string;
};

const platformSupportKey = "platform/support.json";

async function huauSupportWhatsapp(env: Env): Promise<string> {
  const object = await env.HUAU_ASSETS.get(platformSupportKey);
  if (!object) return "";
  try {
    const parsed = JSON.parse(await object.text()) as { whatsapp?: unknown };
    return typeof parsed.whatsapp === "string" ? parsed.whatsapp : "";
  } catch {
    return "";
  }
}

async function publicInfoForTournament(env: Env, tournamentId: string): Promise<PublicTournamentInfoRow> {
  const row = await env.HUAU_DB.prepare(
    `SELECT club,city,location,description,contact FROM tournament_settings WHERE tournament_id=?`,
  ).bind(tournamentId).first<PublicTournamentInfoRow>();
  return row ?? { club: "", city: "", location: "", description: "", contact: "" };
}

async function pricingSettingsForTournament(env: Env, tournamentId: string): Promise<PricingSettingsRow> {
  const row = await env.HUAU_DB.prepare(
    `SELECT payment_type as paymentType,entry_fee_minor as entryFeeMinor,base_fee_minor as baseFeeMinor,extra_category_fee_minor as extraCategoryFeeMinor,
            registration_close_at as registrationCloseAt,COALESCE(regulations_text,'') as regulationsText,COALESCE(regulations_version,0) as regulationsVersion,COALESCE(dupr_required,0) as duprRequired,dupr_max as duprMax,dupr_as_of_date as duprAsOfDate,COALESCE(allow_no_dupr,0) as allowNoDupr,
            max_categories_per_player as maxCategoriesPerPlayer,team_individual_fee_minor as teamIndividualFeeMinor,
            team_full_fee_minor as teamFullFeeMinor,COALESCE(team_additional_participation_mode,'full') as teamAdditionalParticipationMode,
            team_additional_fee_minor as teamAdditionalFeeMinor,COALESCE(allow_team_age_division_overlap,1) as allowTeamAgeDivisionOverlap
       FROM tournament_settings WHERE tournament_id=?`,
  ).bind(tournamentId).first<PricingSettingsRow>();
  return row ?? {
    paymentType: "free",
    entryFeeMinor: null,
    baseFeeMinor: null,
    extraCategoryFeeMinor: null,
    registrationCloseAt: null,
    regulationsText: "",
    regulationsVersion: 0,
    duprRequired: 0,
    duprMax: null,
    duprAsOfDate: null,
    allowNoDupr: 0,
    maxCategoriesPerPlayer: null,
    teamIndividualFeeMinor: null,
    teamFullFeeMinor: null,
    teamAdditionalParticipationMode: "full",
    teamAdditionalFeeMinor: null,
    allowTeamAgeDivisionOverlap: 1,
  };
}

async function priorActiveRegistrationCount(env: Env, tournamentId: string, userId: string, beforeRegistrationNumber?: number) {
  const beforeClause = beforeRegistrationNumber === undefined ? "" : "AND registration_number < ?";
  const values: Array<string | number> = [tournamentId, userId];
  if (beforeRegistrationNumber !== undefined) values.push(beforeRegistrationNumber);
  const row = await env.HUAU_DB.prepare(
    `SELECT COUNT(*) as count FROM tournament_registrations WHERE tournament_id=? AND user_id=? AND ${activeRegistrationSql} ${beforeClause}`,
  ).bind(...values).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function priorActiveTeamRegistrationCount(env: Env, tournamentId: string, userId: string, beforeRegistrationNumber?: number) {
  const beforeClause = beforeRegistrationNumber === undefined ? "" : "AND tr.registration_number < ?";
  const values: Array<string | number> = [tournamentId, userId];
  if (beforeRegistrationNumber !== undefined) values.push(beforeRegistrationNumber);
  const row = await env.HUAU_DB.prepare(
    `SELECT COUNT(*) as count
       FROM tournament_registrations tr JOIN tournament_categories tc ON tc.id=tr.category_id
      WHERE tr.tournament_id=? AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected') AND tc.entry_type='team' ${beforeClause}`,
  ).bind(...values).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function priorAgeTeamDivisionCount(env: Env, tournamentId: string, userId: string, excludeCategoryId?: string) {
  const values: string[] = [tournamentId, userId];
  const exclusion = excludeCategoryId ? "AND tc.id<>?" : "";
  if (excludeCategoryId) values.push(excludeCategoryId);
  const row = await env.HUAU_DB.prepare(
    `SELECT COUNT(DISTINCT tc.id) as count
       FROM tournament_registrations tr JOIN tournament_categories tc ON tc.id=tr.category_id
      WHERE tr.tournament_id=? AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected') AND tc.entry_type='team'
        AND (tc.min_age IS NOT NULL OR tc.max_age IS NOT NULL) ${exclusion}`,
  ).bind(...values).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function activeCategoryCountForUser(env: Env, tournamentId: string, userId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT COUNT(DISTINCT category_id) as count
       FROM tournament_registrations
      WHERE tournament_id=? AND user_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(tournamentId, userId).first<{ count: number }>();
  return Number(row?.count ?? 0);
}


async function viewerCategoryIdsForTournament(env: Env, tournamentId: string, userId: string) {
  const rows = await env.HUAU_DB.prepare(
    `SELECT category_id as categoryId
       FROM tournament_registrations
      WHERE tournament_id=? AND user_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(tournamentId, userId).all<{ categoryId: string }>();
  return new Set(rows.results.map((row) => row.categoryId));
}

async function viewerTeamRegistrationStats(env: Env, tournamentId: string, userId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT
       COUNT(DISTINCT CASE WHEN tc.entry_type='team' THEN tc.id END) as activeTeamCategoryCount,
       COUNT(DISTINCT CASE WHEN tc.entry_type='team' AND (tc.min_age IS NOT NULL OR tc.max_age IS NOT NULL) THEN tc.id END) as activeAgeTeamDivisionCount
       FROM tournament_registrations tr
       JOIN tournament_categories tc ON tc.id=tr.category_id
      WHERE tr.tournament_id=? AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected')`,
  ).bind(tournamentId, userId).first<{ activeTeamCategoryCount: number; activeAgeTeamDivisionCount: number }>();
  return {
    activeTeamCategoryCount: Number(row?.activeTeamCategoryCount ?? 0),
    activeAgeTeamDivisionCount: Number(row?.activeAgeTeamDivisionCount ?? 0),
  };
}

async function hasTournamentWildCard(env: Env, tournamentId: string, userId: string) {
  const row = await env.HUAU_DB.prepare(`SELECT 1 as ok FROM tournament_wild_cards WHERE tournament_id=? AND user_id=? LIMIT 1`).bind(tournamentId,userId).first<{ok:number}>();
  return Boolean(row);
}

function duprPolicyViolation(settings: PricingSettingsRow, profile: ProfileRow | null, hasWildCard: boolean): string | null {
  return tournamentDuprViolation(settings, profile, hasWildCard);
}

async function userAlreadyInCategory(env: Env, userId: string, categoryId: string) {
  const own = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_registrations WHERE user_id=? AND category_id=? AND status NOT IN ('cancelled','rejected') LIMIT 1`,
  ).bind(userId, categoryId).first<{ id: string }>();
  if (own) return true;
  const legacy = await env.HUAU_DB.prepare(
    `SELECT e.id FROM tournament_entries e
       JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
       JOIN organization_people op ON op.id=em.organization_person_id
      WHERE e.category_id=? AND op.user_id=? AND e.status NOT IN ('withdrawn','rejected') LIMIT 1`,
  ).bind(categoryId, userId).first<{ id: string }>();
  return Boolean(legacy);
}

async function effectivePersonalPricing(
  env: Env,
  tournamentId: string,
  userId: string,
  category: CategoryRow,
  options: { beforeRegistrationNumber?: number; teamPaymentMode?: TeamPaymentMode | null } = {},
) {
  const settings = await pricingSettingsForTournament(env, tournamentId);
  if (category.entryType === "team" && options.teamPaymentMode === "team_full") {
    if (settings.teamFullFeeMinor === null) throw new Error("TEAM_FULL_FEE_NOT_CONFIGURED");
    return { settings, priceScope: "per_entry" as const, priceMinor: Math.max(0, settings.teamFullFeeMinor), source: "team_full" as const };
  }

  if (category.priceMinor !== null) {
    return {
      settings,
      priceScope: category.priceScope,
      priceMinor: registrationPriceMinor({ priceScope: category.priceScope, priceMinor: category.priceMinor }, 1),
      source: "category" as const,
    };
  }

  if (category.entryType === "team" && settings.teamIndividualFeeMinor !== null) {
    const priorTeam = await priorActiveTeamRegistrationCount(env, tournamentId, userId, options.beforeRegistrationNumber);
    return {
      settings,
      priceScope: "per_person" as const,
      priceMinor: resolveTeamIndividualPrice({
        individualFeeMinor: settings.teamIndividualFeeMinor,
        additionalMode: settings.teamAdditionalParticipationMode,
        additionalFeeMinor: settings.teamAdditionalFeeMinor,
        priorTeamRegistrationCount: priorTeam,
      }),
      source: priorTeam > 0 ? "team_additional" as const : "team_individual" as const,
    };
  }

  const prior = await priorActiveRegistrationCount(env, tournamentId, userId, options.beforeRegistrationNumber);
  const resolution = resolveRegistrationPricing({
    categoryPriceScope: category.priceScope,
    categoryPriceMinor: category.priceMinor,
    tournamentPaymentType: settings.paymentType,
    tournamentEntryFeeMinor: settings.entryFeeMinor,
    tournamentBaseFeeMinor: settings.baseFeeMinor,
    tournamentExtraCategoryFeeMinor: settings.extraCategoryFeeMinor,
    priorActiveRegistrationCount: prior,
  });
  return {
    settings,
    priceScope: resolution.priceScope,
    priceMinor: registrationPriceMinor({ priceScope: resolution.priceScope, priceMinor: resolution.priceMinor }, 1),
    source: resolution.source === "category" ? "category" as const : "tournament" as const,
  };
}

async function ensureOrganizationPerson(env: Env, tournament: TournamentRow, user: CurrentUser, profile: ProfileRow): Promise<string> {
  const existing = await env.HUAU_DB.prepare(
    `SELECT id FROM organization_people WHERE organization_id=? AND user_id=?`,
  ).bind(tournament.organizerOrganizationId, user.id).first<{ id: string }>();
  const stamp = now();
  if (existing) {
    await env.HUAU_DB.prepare(
      `UPDATE organization_people SET first_name=?,last_name=?,email=?,phone=?,birth_date=?,sport_gender=?,status='active',updated_at=? WHERE id=?`,
    ).bind(profile.firstName, profile.lastName, user.email, profile.phone, profile.birthDate, profile.sportGender === "unspecified" ? null : profile.sportGender, stamp, existing.id).run();
    return existing.id;
  }
  const id = uuid();
  await env.HUAU_DB.prepare(
    `INSERT INTO organization_people (id,organization_id,user_id,first_name,last_name,email,phone,birth_date,sport_gender,source,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,'user','active',?,?)`,
  ).bind(id, tournament.organizerOrganizationId, user.id, profile.firstName, profile.lastName, user.email, profile.phone, profile.birthDate, profile.sportGender === "unspecified" ? null : profile.sportGender, stamp, stamp).run();
  return id;
}

async function ensureTournamentPlayerProfile(env: Env, tournament: TournamentRow, personId: string, profile: ProfileRow, user: CurrentUser): Promise<string> {
  const existing = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_player_profiles WHERE tournament_id=? AND organization_person_id=?`,
  ).bind(tournament.id, personId).first<{ id: string }>();
  if (existing) {
    if (hasDuprId(profile) || profile.duprSingles !== null || profile.duprDoubles !== null) {
      await env.HUAU_DB.prepare(`UPDATE tournament_player_profiles SET dupr_singles=COALESCE(?,dupr_singles),dupr_doubles=COALESCE(?,dupr_doubles),updated_at=?,version=version+1 WHERE id=?`)
        .bind(hasDuprId(profile) ? profile.duprSingles ?? 0 : profile.duprSingles, hasDuprId(profile) ? profile.duprDoubles ?? 0 : profile.duprDoubles, now(), existing.id).run();
    }
    return existing.id;
  }
  const id = uuid();
  const stamp = now();
  const sort = await env.HUAU_DB.prepare(
    `SELECT COALESCE(MAX(sort_order),-1)+1 as nextSort FROM tournament_player_profiles WHERE tournament_id=?`,
  ).bind(tournament.id).first<{ nextSort: number }>();
  await env.HUAU_DB.prepare(
    `INSERT INTO tournament_player_profiles (id,tournament_id,organization_person_id,display_name,club,contact,dupr_singles,dupr_doubles,payment_status,player_status,notes,sort_order,created_at,updated_at,version)
     VALUES (?,?,?,?, '', ?,?,?,'pending','confirmed','',?,?,?,1)`,
  ).bind(id, tournament.id, personId, `${profile.firstName} ${profile.lastName}`.trim() || user.name, user.email, profile.duprSingles ?? 0, profile.duprDoubles ?? 0, sort?.nextSort ?? 0, stamp, stamp).run();
  return id;
}

async function ensureIdentity(env: Env, tournament: TournamentRow, user: CurrentUser) {
  const profile = await profileForUser(env, user.id);
  if (!profile) throw new Error("PROFILE_REQUIRED");
  const personId = await ensureOrganizationPerson(env, tournament, user, profile);
  const playerProfileId = await ensureTournamentPlayerProfile(env, tournament, personId, profile, user);
  return { profile, personId, playerProfileId };
}

async function syncLegacyAssignment(env: Env, profileId: string, categoryId: string, partnerProfileId: string | null) {
  const stamp = now();
  await env.HUAU_DB.prepare(
    `INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at)
     VALUES (?,?,?,?,?) ON CONFLICT(player_profile_id,category_id) DO UPDATE SET partner_profile_id=excluded.partner_profile_id,updated_at=excluded.updated_at`,
  ).bind(profileId, categoryId, partnerProfileId, stamp, stamp).run();
}

async function categoryOccupied(env: Env, categoryId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT COUNT(*) as count FROM tournament_entries WHERE category_id=? AND status NOT IN ('waitlisted','withdrawn','rejected')`,
  ).bind(categoryId).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function nextWaitlist(env: Env, categoryId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT COALESCE(MAX(waitlist_position),0)+1 as nextPosition FROM tournament_entries WHERE category_id=? AND status='waitlisted'`,
  ).bind(categoryId).first<{ nextPosition: number }>();
  return Number(row?.nextPosition ?? 1);
}

async function nextRegistrationNumber(env: Env, tournamentId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT COALESCE(MAX(registration_number),0)+1 as nextNumber FROM tournament_registrations WHERE tournament_id=?`,
  ).bind(tournamentId).first<{ nextNumber: number }>();
  return Number(row?.nextNumber ?? 1);
}

async function acquireCategoryDecision(env: Env, category: CategoryRow): Promise<{ decision: "closed" | "confirmed_slot" | "waitlist"; waitlistPosition: number | null }> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const versionRow = await env.HUAU_DB.prepare(`SELECT version FROM tournament_categories WHERE id=?`).bind(category.id).first<{ version: number }>();
    if (!versionRow) throw new Error("CATEGORY_NOT_FOUND");
    const lock = await env.HUAU_DB.prepare(
      `UPDATE tournament_categories SET version=version+1,updated_at=? WHERE id=? AND version=?`,
    ).bind(now(), category.id, versionRow.version).run();
    const count = Number((lock as { meta?: { changes?: number } }).meta?.changes ?? 0);
    if (count !== 1) continue;
    const occupied = await categoryOccupied(env, category.id);
    const decision = capacityDecision({ maxEntries: category.maxEntries, occupiedEntries: occupied, registrationStatus: category.registrationStatus });
    return { decision, waitlistPosition: decision === "waitlist" ? await nextWaitlist(env, category.id) : null };
  }
  throw new Error("REGISTRATION_CAPACITY_BUSY");
}

async function registrationById(env: Env, registrationId: string) {
  return env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,category_id as categoryId,entry_id as entryId,user_id as userId,status,participant_count as participantCount,
            price_scope as priceScope,base_amount_minor as baseAmountMinor,discount_minor as discountMinor,final_amount_minor as finalAmountMinor,
            currency,waitlist_position as waitlistPosition,registration_number as registrationNumber,covered_by_registration_id as coveredByRegistrationId,
            paid_amount_minor as paidAmountMinor,refunded_amount_minor as refundedAmountMinor
       FROM tournament_registrations WHERE id=?`,
  ).bind(registrationId).first<RegistrationRow>();
}

async function teamPaymentModeForEntry(env: Env, entryId: string | null) {
  if (!entryId) return null;
  const row = await env.HUAU_DB.prepare(`SELECT team_payment_mode as teamPaymentMode FROM tournament_entries WHERE id=?`).bind(entryId).first<{ teamPaymentMode: TeamPaymentMode | null }>();
  return row?.teamPaymentMode ?? null;
}

async function recalcPersonalRegistration(env: Env, registrationId: string) {
  const reg = await registrationById(env, registrationId);
  if (!reg || ["cancelled", "rejected"].includes(reg.status)) return;
  const category = await categoryById(env, reg.categoryId);
  if (!category) return;
  const entryMode = category.entryType === "team" ? await teamPaymentModeForEntry(env, reg.entryId) : null;
  const entryCaptain = reg.entryId
    ? await env.HUAU_DB.prepare(`SELECT captain_user_id as captainUserId,status FROM tournament_entries WHERE id=?`).bind(reg.entryId).first<{ captainUserId: string | null; status: string }>()
    : null;

  // Pricing is locked when the registration is created. Team/pair mutations may
  // change grouping, coverage or status, but must not adopt a newer tournament price.
  const covered = Boolean(reg.coveredByRegistrationId);
  const teamFullCaptain =
    category.entryType === "team" &&
    entryMode === "team_full" &&
    entryCaptain?.captainUserId === reg.userId;

  const scope = teamFullCaptain ? "per_entry" as const : reg.priceScope;
  const final = covered
    ? 0
    : teamFullCaptain
      ? Math.max(0, reg.finalAmountMinor)
      : Math.max(0, reg.baseAmountMinor - reg.discountMinor);

  const netPaid = Math.max(0, reg.paidAmountMinor - reg.refundedAmountMinor);
  const status = entryCaptain?.status === "waitlisted"
    ? "waitlisted"
    : final > 0 && netPaid < final
      ? "awaiting_payment"
      : "confirmed";

  await env.HUAU_DB.prepare(
    `UPDATE tournament_registrations SET status=?,participant_count=1,price_scope=?,final_amount_minor=?,updated_at=?,version=version+1 WHERE id=?`,
  ).bind(status, scope, final, now(), reg.id).run();
}

async function registrationRosterMeta(env: Env, category: CategoryRow) {
  if (category.entryType !== "team") return { min: null as number | null, max: null as number | null };
  const formatRow = await env.HUAU_DB.prepare(
    `SELECT config_json as configJson FROM competition_format_versions WHERE category_id=? AND format_kind='team' ORDER BY version_number DESC LIMIT 1`,
  ).bind(category.id).first<{ configJson: string }>();
  if (!formatRow) return { min: null, max: null };
  try {
    const format = parseTeamFormat(JSON.parse(formatRow.configJson) as unknown);
    return { min: format.roster.min, max: format.roster.max };
  } catch {
    return { min: null, max: null };
  }
}

async function teamCandidateHardViolation(env: Env, category: CategoryRow, entryId: string, candidateUserId: string): Promise<string | null> {
  const formatRow = await env.HUAU_DB.prepare(
    `SELECT config_json as configJson FROM competition_format_versions WHERE category_id=? AND format_kind='team' ORDER BY version_number DESC LIMIT 1`,
  ).bind(category.id).first<{ configJson: string }>();
  if (!formatRow) return null;
  const candidate = await profileForUser(env, candidateUserId);
  if (!candidate) return "PROFILE_REQUIRED";
  try {
    const format = parseTeamFormat(JSON.parse(formatRow.configJson) as unknown);
    const current = await env.HUAU_DB.prepare(
      `SELECT em.organization_person_id as personId,TRIM(op.first_name||' '||op.last_name) as name,COALESCE(op.sport_gender,'unspecified') as sportGender,em.member_role as role
         FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id
        WHERE em.entry_id=? AND em.status IN ('accepted','manual') ORDER BY em.created_at`,
    ).bind(entryId).all<{ personId: string; name: string; sportGender: "male" | "female" | "unspecified"; role: "player" | "captain" | "substitute" }>();
    const roster: TeamRosterMember[] = [
      ...current.results,
      { personId: `candidate:${candidateUserId}`, name: candidate.firstName || candidateUserId, sportGender: candidate.sportGender, role: "player" },
    ];
    const hardCodes = new Set(["ROSTER_TOO_LARGE", "ROSTER_MALE_MAX", "ROSTER_FEMALE_MAX", "ROSTER_COMPOSITION_MALE", "ROSTER_COMPOSITION_FEMALE"]);
    return validateTeamRoster(format, roster).issues.find((issue) => hardCodes.has(issue.code))?.code ?? null;
  } catch {
    return null;
  }
}

export async function recalcCompetitiveEntry(env: Env, entryId: string) {
  const entry = await env.HUAU_DB.prepare(
    `SELECT id,category_id as categoryId,entry_type as entryType,status,waitlist_position as waitlistPosition,source_kind as sourceKind FROM tournament_entries WHERE id=?`,
  ).bind(entryId).first<{ id: string; categoryId: string; entryType: "individual" | "pair" | "team"; status: string; waitlistPosition: number | null; sourceKind: string | null }>();
  if (!entry || ["withdrawn", "rejected"].includes(entry.status)) return;
  const category = await categoryById(env, entry.categoryId);
  if (!category) return;
  const members = await env.HUAU_DB.prepare(
    `SELECT em.organization_person_id as personId,em.member_role as role,COALESCE(op.sport_gender,'unspecified') as sportGender,TRIM(op.first_name||' '||op.last_name) as name
       FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id
      WHERE em.entry_id=? AND em.status IN ('accepted','manual') ORDER BY em.created_at`,
  ).bind(entryId).all<{ personId: string; role: "player" | "captain" | "substitute"; sportGender: string; name: string }>();

  let ready = entry.entryType === "individual" ? members.results.length >= 1 : entry.entryType === "pair" ? members.results.length === 2 : false;
  if (entry.entryType === "pair" && category.competitionGender === "mixed" && ready) {
    ready = members.results.map((member) => member.sportGender).sort().join(",") === "female,male";
  }
  if (entry.entryType === "team") {
    const formatRow = await env.HUAU_DB.prepare(
      `SELECT config_json as configJson FROM competition_format_versions WHERE category_id=? AND format_kind='team' ORDER BY version_number DESC LIMIT 1`,
    ).bind(category.id).first<{ configJson: string }>();
    if (formatRow) {
      try {
        const format = parseTeamFormat(JSON.parse(formatRow.configJson) as unknown);
        const roster: TeamRosterMember[] = members.results.map((member) => ({
          personId: member.personId,
          name: member.name,
          sportGender: member.sportGender === "male" || member.sportGender === "female" ? member.sportGender : "unspecified",
          role: member.role,
        }));
        ready = validateTeamRoster(format, roster).valid;
      } catch {
        ready = false;
      }
    }
  }

  const registrations = await env.HUAU_DB.prepare(
    `SELECT status,final_amount_minor as finalAmountMinor FROM tournament_registrations WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(entryId).all<{ status: string; finalAmountMinor: number }>();
  if (
    entry.entryType === "team" &&
    entry.sourceKind === "online_registration" &&
    members.results.length === 0 &&
    registrations.results.length === 0
  ) {
    const stamp = now();
    await env.HUAU_DB.prepare(
      `UPDATE tournament_entries
          SET status='withdrawn',waitlist_position=NULL,updated_at=?,version=version+1
        WHERE id=?`,
    ).bind(stamp, entry.id).run();
    if (entry.status === "waitlisted" || entry.waitlistPosition) await compactWaitlist(env, entry.categoryId);
    return;
  }

  const paymentsReady = registrations.results.every((registration) => registration.finalAmountMinor === 0 || registration.status === "confirmed");
  const status = entry.status === "waitlisted"
    ? "waitlisted"
    : !ready
      ? "inviting"
      : paymentsReady
        ? "confirmed"
        : "pending_payment";
  const displayName = entry.entryType === "pair" && members.results.length
    ? members.results.map((member) => member.name).join(" / ")
    : null;
  await env.HUAU_DB.prepare(
    `UPDATE tournament_entries SET status=?,display_name=COALESCE(?,display_name),updated_at=?,version=version+1 WHERE id=?`,
  ).bind(status, displayName, now(), entryId).run();
}


export async function repairOnlineIndividualCompetitiveEntries(env: Env, tournamentId: string) {
  const rows = await env.HUAU_DB.prepare(
    `SELECT tr.id as registrationId,tr.status as registrationStatus,
            tr.final_amount_minor as finalAmountMinor,tr.paid_amount_minor as paidAmountMinor,
            tr.refunded_amount_minor as refundedAmountMinor,
            e.id as entryId,e.status as entryStatus,
            (SELECT COUNT(*) FROM entry_members em
              WHERE em.entry_id=e.id AND em.status IN ('accepted','manual')) as memberCount
       FROM tournament_registrations tr
       JOIN tournament_entries e ON e.id=tr.entry_id
       JOIN tournament_categories tc ON tc.id=e.category_id
      WHERE tr.tournament_id=?
        AND tc.entry_type='individual'
        AND tc.structure_locked=0
        AND e.entry_type='individual'
        AND e.source_kind='online_registration'
        AND e.status NOT IN ('waitlisted','withdrawn','rejected')
        AND tr.status NOT IN ('cancelled','rejected')`,
  ).bind(tournamentId).all<{
    registrationId: string;
    registrationStatus: string;
    finalAmountMinor: number;
    paidAmountMinor: number;
    refundedAmountMinor: number;
    entryId: string;
    entryStatus: string;
    memberCount: number;
  }>();

  let registrationStatusesRepaired = 0;
  const entryState = new Map<string, {
    status: string;
    memberCount: number;
    registrations: Array<{ id: string; desiredStatus: string }>;
  }>();

  for (const row of rows.results) {
    const netPaid = Math.max(0, Number(row.paidAmountMinor ?? 0) - Number(row.refundedAmountMinor ?? 0));
    const desiredRegistrationStatus =
      Number(row.finalAmountMinor ?? 0) === 0 || netPaid >= Number(row.finalAmountMinor ?? 0)
        ? "confirmed"
        : "awaiting_payment";

    if (row.registrationStatus !== desiredRegistrationStatus) {
      await env.HUAU_DB.prepare(
        `UPDATE tournament_registrations
            SET status=?,updated_at=?,version=version+1
          WHERE id=?`,
      ).bind(desiredRegistrationStatus, now(), row.registrationId).run();
      registrationStatusesRepaired += 1;
    }

    const current = entryState.get(row.entryId) ?? {
      status: row.entryStatus,
      memberCount: Number(row.memberCount ?? 0),
      registrations: [],
    };
    current.registrations.push({ id: row.registrationId, desiredStatus: desiredRegistrationStatus });
    entryState.set(row.entryId, current);
  }

  let competitiveEntriesRepaired = 0;
  for (const [entryId, state] of entryState) {
    const ready = state.memberCount >= 1;
    const paymentsReady = state.registrations.every((registration) => registration.desiredStatus === "confirmed");
    const desiredEntryStatus = !ready ? "inviting" : paymentsReady ? "confirmed" : "pending_payment";
    if (state.status === desiredEntryStatus) continue;
    await recalcCompetitiveEntry(env, entryId);
    competitiveEntriesRepaired += 1;
  }

  const duplicateRows = await env.HUAU_DB.prepare(
    `SELECT DISTINCT legacy.id
       FROM tournament_entries legacy
       JOIN tournament_categories tc ON tc.id=legacy.category_id
       JOIN entry_members legacy_member
         ON legacy_member.entry_id=legacy.id
        AND legacy_member.status IN ('accepted','manual')
       JOIN tournament_entries online
         ON online.category_id=legacy.category_id
        AND online.entry_type='individual'
        AND online.source_kind='online_registration'
        AND online.status NOT IN ('withdrawn','rejected')
       JOIN entry_members online_member
         ON online_member.entry_id=online.id
        AND online_member.status IN ('accepted','manual')
        AND online_member.organization_person_id=legacy_member.organization_person_id
      WHERE tc.tournament_id=?
        AND tc.entry_type='individual'
        AND tc.structure_locked=0
        AND legacy.entry_type='individual'
        AND legacy.source_kind='legacy_player'
        AND NOT EXISTS (
          SELECT 1 FROM tournament_registrations tr WHERE tr.entry_id=legacy.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM competition_group_entries ge WHERE ge.entry_id=legacy.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM competition_encounters ce
           WHERE ce.entry_a_id=legacy.id OR ce.entry_b_id=legacy.id
        )`,
  ).bind(tournamentId).all<{ id: string }>();

  const duplicateIds = [...new Set(duplicateRows.results.map((row) => row.id))];
  for (let index = 0; index < duplicateIds.length; index += 40) {
    const batch = duplicateIds.slice(index, index + 40);
    const placeholders = batch.map(() => "?").join(",");
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `DELETE FROM entry_members WHERE entry_id IN (${placeholders})`,
      ).bind(...batch),
      env.HUAU_DB.prepare(
        `DELETE FROM tournament_entries WHERE id IN (${placeholders})`,
      ).bind(...batch),
    ]);
  }

  return {
    registrationStatusesRepaired,
    competitiveEntriesRepaired,
    duplicatesRemoved: duplicateIds.length,
  };
}

async function validateRegistrationCommon(env: Env, tournament: TournamentRow, category: CategoryRow, user: CurrentUser) {
  if (category.tournamentId !== tournament.id) throw new Error("CATEGORY_NOT_FOUND");
  if (tournament.status !== "registration_open") throw new Error("TOURNAMENT_REGISTRATION_CLOSED");
  if (category.registrationStatus === "closed") throw new Error("CATEGORY_REGISTRATION_CLOSED");
  if (tournament.structureLocked || category.structureLocked) throw new Error("COMPETITION_STRUCTURE_LOCKED");
  const closeAt = await registrationCloseAt(env, tournament.id);
  if (closeAt && now() > closeAt) throw new Error("REGISTRATION_DEADLINE_PASSED");
  const profile = await profileForUser(env, user.id);
  if (!profile) throw new Error("PROFILE_REQUIRED");
  const eligibility = evaluateRegistrationEligibility(category, profile, dateFromUnix(tournament.startAt));
  if (!eligibility.eligible) throw new Error(eligibility.code);
  if (await userAlreadyInCategory(env, user.id, category.id)) throw new Error("ALREADY_REGISTERED_IN_CATEGORY");
  return profile;
}

async function createPersonalRegistration(
  env: Env,
  tournament: TournamentRow,
  category: CategoryRow,
  user: CurrentUser,
  selection: { teamChoice?: "free" | "create"; teamName?: string; teamPaymentMode?: TeamPaymentMode; regulationsVersionAccepted?: number | null },
) {
  const identity = await ensureIdentity(env, tournament, user);
  const registrationId = uuid();
  const number = await nextRegistrationNumber(env, tournament.id);
  const teamChoice = category.entryType === "team" ? selection.teamChoice ?? "free" : undefined;
  const teamPaymentMode: TeamPaymentMode | null = category.entryType === "team" && teamChoice === "create" ? selection.teamPaymentMode ?? "individual" : null;
  const pricing = await effectivePersonalPricing(env, tournament.id, user.id, category, { teamPaymentMode });
  const amount = pricing.priceMinor;
  const stamp = now();
  const regulationsVersionAccepted = selection.regulationsVersionAccepted ?? null;
  const regulationsAcceptedAt = regulationsVersionAccepted === null ? null : stamp;
  let status = amount > 0 ? "awaiting_payment" : "confirmed";
  let entryId: string | null = null;
  let waitlistPosition: number | null = null;

  if (category.entryType === "individual") {
    const capacity = await acquireCategoryDecision(env, category);
    if (capacity.decision === "closed") throw new Error("CATEGORY_REGISTRATION_CLOSED");
    entryId = uuid();
    waitlistPosition = capacity.waitlistPosition;
    status = capacity.decision === "waitlist" ? "waitlisted" : status;
    const entryStatus = capacity.decision === "waitlist" ? "waitlisted" : amount > 0 ? "pending_payment" : "confirmed";
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
         VALUES (?,?,?,?,?,?,?,?,?,0,'online_registration',?,?,?,1,NULL)`,
      ).bind(entryId, category.id, category.entryType, `${identity.profile.firstName} ${identity.profile.lastName}`.trim() || user.name, null, entryStatus, waitlistPosition, null, user.id, registrationId, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?,?,?,'accepted',?,?,?,?)`,
      ).bind(uuid(), entryId, identity.personId, "player", "1", user.id, stamp, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_registrations (id,tournament_id,category_id,entry_id,user_id,registration_number,status,participant_count,price_scope,base_amount_minor,discount_minor,final_amount_minor,currency,waitlist_position,created_at,updated_at,version,covered_by_registration_id,regulations_version_accepted,regulations_accepted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,1,NULL,?,?)`,
      ).bind(registrationId, tournament.id, category.id, entryId, user.id, number, status, 1, pricing.priceScope, amount, amount, category.currency ?? "UYU", waitlistPosition, stamp, stamp, regulationsVersionAccepted, regulationsAcceptedAt),
    ]);
    await syncLegacyAssignment(env, identity.playerProfileId, category.id, null);
    return { registrationId, entryId, status, waitlistPosition, finalAmountMinor: amount, currency: category.currency ?? "UYU" };
  }

  if (category.entryType === "team" && teamChoice === "create") {
    const capacity = await acquireCategoryDecision(env, category);
    if (capacity.decision === "closed") throw new Error("CATEGORY_REGISTRATION_CLOSED");
    entryId = uuid();
    waitlistPosition = capacity.waitlistPosition;
    status = capacity.decision === "waitlist" ? "waitlisted" : status;
    const teamName = selection.teamName?.trim() || `${identity.profile.firstName} Team`;
    const entryStatus = capacity.decision === "waitlist" ? "waitlisted" : "inviting";
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
         VALUES (?,?,?,?,?,?,?,?,?,0,'online_registration',?,?,?,1,?)`,
      ).bind(entryId, category.id, category.entryType, teamName, user.id, entryStatus, waitlistPosition, null, user.id, registrationId, stamp, stamp, teamPaymentMode),
      env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?,?,?,'accepted',?,?,?,?)`,
      ).bind(uuid(), entryId, identity.personId, "captain", "1", user.id, stamp, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_registrations (id,tournament_id,category_id,entry_id,user_id,registration_number,status,participant_count,price_scope,base_amount_minor,discount_minor,final_amount_minor,currency,waitlist_position,created_at,updated_at,version,covered_by_registration_id,regulations_version_accepted,regulations_accepted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,1,NULL,?,?)`,
      ).bind(registrationId, tournament.id, category.id, entryId, user.id, number, status, 1, pricing.priceScope, amount, amount, category.currency ?? "UYU", waitlistPosition, stamp, stamp, regulationsVersionAccepted, regulationsAcceptedAt),
    ]);
    await recalcCompetitiveEntry(env, entryId);
    return { registrationId, entryId, status, waitlistPosition, finalAmountMinor: amount, currency: category.currency ?? "UYU" };
  }

  await env.HUAU_DB.prepare(
    `INSERT INTO tournament_registrations (id,tournament_id,category_id,entry_id,user_id,registration_number,status,participant_count,price_scope,base_amount_minor,discount_minor,final_amount_minor,currency,waitlist_position,created_at,updated_at,version,covered_by_registration_id,regulations_version_accepted,regulations_accepted_at)
     VALUES (?,?,?,NULL,?,?,?,?,?,?,0,?,?,NULL,?,?,1,NULL,?,?)`,
  ).bind(registrationId, tournament.id, category.id, user.id, number, status, 1, pricing.priceScope, amount, amount, category.currency ?? "UYU", stamp, stamp, regulationsVersionAccepted, regulationsAcceptedAt).run();
  if (category.entryType === "pair") await syncLegacyAssignment(env, identity.playerProfileId, category.id, null);
  return { registrationId, entryId: null, status, waitlistPosition: null, finalAmountMinor: amount, currency: category.currency ?? "UYU" };
}

async function compactWaitlist(env: Env, categoryId: string) {
  const rows = await env.HUAU_DB.prepare(
    `SELECT id,entry_id as entryId FROM tournament_registrations WHERE category_id=? AND status='waitlisted' ORDER BY waitlist_position,created_at,id`,
  ).bind(categoryId).all<{ id: string; entryId: string | null }>();
  const statements: D1PreparedStatement[] = [];
  rows.results.forEach((row, index) => {
    statements.push(env.HUAU_DB.prepare(`UPDATE tournament_registrations SET waitlist_position=?,updated_at=? WHERE id=?`).bind(index + 1, now(), row.id));
    if (row.entryId) statements.push(env.HUAU_DB.prepare(`UPDATE tournament_entries SET waitlist_position=?,updated_at=? WHERE id=?`).bind(index + 1, now(), row.entryId));
  });
  if (statements.length) await env.HUAU_DB.batch(statements);
}

type PublicTournamentCoreCategory = CategoryRow & {
  scheduledDate: string | null;
  formatKind: string | null;
  formatConfigJson: string | null;
  explanationSchemaVersion: number | null;
};

type PublicTournamentCoreSnapshot = {
  version: 2;
  generatedAt: number;
  validUntil: number;
  tournament: TournamentRow;
  settings: PricingSettingsRow;
  publicInfo: PublicTournamentInfoRow;
  categories: PublicTournamentCoreCategory[];
};

const publicTournamentCoreKey = (slug: string) => `public/tournaments/${slug}/core.json`;

async function buildPublicTournamentCore(
  env: Env,
  slug: string,
): Promise<PublicTournamentCoreSnapshot | null> {
  const tournament = await tournamentBySlug(env, slug);
  if (!tournament || tournament.visibility !== "public") return null;

  const [settings, publicInfo, categories] = await Promise.all([
    pricingSettingsForTournament(env, tournament.id),
    publicInfoForTournament(env, tournament.id),
    env.HUAU_DB.prepare(
      `SELECT tc.id,tc.tournament_id as tournamentId,tc.name,tc.entry_type as entryType,tc.competition_gender as competitionGender,
              tc.min_age as minAge,tc.max_age as maxAge,tc.dupr_max as duprMax,tc.max_entries as maxEntries,tc.registration_status as registrationStatus,
              tc.price_scope as priceScope,tc.price_minor as priceMinor,tc.currency,tc.structure_locked as structureLocked,
              tc.format_version_id as formatVersionId,tc.scheduled_date as scheduledDate,
              fv.format_kind as formatKind,fv.config_json as formatConfigJson,
              fv.explanation_schema_version as explanationSchemaVersion
         FROM tournament_categories tc
         LEFT JOIN competition_format_versions fv ON fv.id=tc.format_version_id
        WHERE tc.tournament_id=?
        ORDER BY tc.sort_order,tc.name`,
    ).bind(tournament.id).all<PublicTournamentCoreCategory>(),
  ]);

  const generatedAt = now();
  const snapshot: PublicTournamentCoreSnapshot = {
    version: 2,
    generatedAt,
    validUntil: generatedAt + 300,
    tournament,
    settings,
    publicInfo,
    categories: categories.results,
  };

  await env.HUAU_ASSETS.put(publicTournamentCoreKey(slug), JSON.stringify(snapshot), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: {
      kind: "public-tournament-core",
      tournamentId: tournament.id,
      slug,
      generatedAt: String(generatedAt),
      validUntil: String(snapshot.validUntil),
    },
  }).catch(() => undefined);

  return snapshot;
}

async function publicTournamentCoreBySlug(
  env: Env,
  slug: string,
): Promise<{ core: PublicTournamentCoreSnapshot; source: "r2" | "d1-fill" } | null> {
  const key = publicTournamentCoreKey(slug);
  const cached = await env.HUAU_ASSETS.get(key);
  if (cached) {
    try {
      const snapshot = JSON.parse(await cached.text()) as PublicTournamentCoreSnapshot;
      if (
        snapshot.version === 2 &&
        snapshot.tournament?.slug === slug &&
        snapshot.tournament?.visibility === "public" &&
        Number(snapshot.validUntil) > now()
      ) {
        return { core: snapshot, source: "r2" };
      }
    } catch {
      // Disposable read model. D1 remains canonical.
    }
    await env.HUAU_ASSETS.delete(key).catch(() => undefined);
  }

  const core = await buildPublicTournamentCore(env, slug);
  return core ? { core, source: "d1-fill" } : null;
}

type PublicParticipantEntry = {
  entryType: "individual" | "pair" | "team";
  label: string | null;
  members: string[];
  seeking: "partner" | "team" | null;
  waitlisted: boolean;
};

type PublicParticipantsCategory = {
  categoryId: string;
  name: string;
  entryType: "individual" | "pair" | "team";
  participantCount: number;
  occupiedEntries: number;
  waitlistCount: number;
  entries: PublicParticipantEntry[];
};

type PublicParticipantsSnapshot = {
  version: 1;
  generatedAt: number;
  validUntil: number;
  tournamentId: string;
  totalPlayers: number;
  categories: PublicParticipantsCategory[];
};

const publicTournamentParticipantsKey = (tournamentId: string) =>
  `public/tournaments/${tournamentId}/participants.json`;

async function buildPublicParticipantsSnapshot(
  env: Env,
  tournamentId: string,
): Promise<PublicParticipantsSnapshot> {
  const [entryRows, freeRows] = await Promise.all([
    env.HUAU_DB.prepare(
      `SELECT tc.id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
              e.id as entryId,e.display_name as entryName,e.status as entryStatus,e.source_kind as sourceKind,
              em.organization_person_id as personId,
              op.user_id as memberUserId,
              TRIM(COALESCE(op.first_name,'')||' '||COALESCE(op.last_name,'')) as memberName
         FROM tournament_categories tc
         LEFT JOIN tournament_entries e
           ON e.category_id=tc.id
          AND e.status NOT IN ('withdrawn','rejected')
         LEFT JOIN entry_members em
           ON em.entry_id=e.id
          AND em.status IN ('accepted','manual')
         LEFT JOIN organization_people op ON op.id=em.organization_person_id
        WHERE tc.tournament_id=?
        ORDER BY tc.sort_order,tc.name,e.created_at,em.created_at`,
    ).bind(tournamentId).all<{
      categoryId: string;
      categoryName: string;
      entryType: "individual" | "pair" | "team";
      entryId: string | null;
      entryName: string | null;
      entryStatus: string | null;
      sourceKind: string | null;
      personId: string | null;
      memberUserId: string | null;
      memberName: string | null;
    }>(),
    env.HUAU_DB.prepare(
      `SELECT tc.id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
              tr.id as registrationId,tr.user_id as userId,tr.status,
              COALESCE(
                NULLIF(TRIM(COALESCE(up.first_name,'')||' '||COALESCE(up.last_name,'')),''),
                u.name
              ) as name
         FROM tournament_registrations tr
         JOIN tournament_categories tc ON tc.id=tr.category_id
         JOIN user u ON u.id=tr.user_id
         LEFT JOIN user_profiles up ON up.user_id=tr.user_id
        WHERE tr.tournament_id=?
          AND tr.entry_id IS NULL
          AND tr.status NOT IN ('cancelled','rejected')
        ORDER BY tc.sort_order,tc.name,tr.created_at`,
    ).bind(tournamentId).all<{
      categoryId: string;
      categoryName: string;
      entryType: "individual" | "pair" | "team";
      registrationId: string;
      userId: string;
      status: string;
      name: string;
    }>(),
  ]);

  // Include tournament-only assisted entrants, including free pair/team players.
  // Existing competitive entries already contain the others; deduplicate by person ID.
  const assistedPeople = await env.HUAU_DB.prepare(
    `SELECT pc.category_id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
            pp.display_name as name,pp.organization_person_id as personId
       FROM tournament_player_categories pc
       JOIN tournament_player_profiles pp ON pp.id=pc.player_profile_id
       JOIN organization_people op ON op.id=pp.organization_person_id
       JOIN tournament_categories tc ON tc.id=pc.category_id
      WHERE pp.tournament_id=? AND pp.player_status='confirmed' AND op.user_id IS NULL
      ORDER BY tc.sort_order,pp.display_name`,
  ).bind(tournamentId).all<{ categoryId:string; categoryName:string; entryType:"individual"|"pair"|"team"; name:string; personId:string }>();

  type InternalEntry = PublicParticipantEntry & {
    sourceKind?: string | undefined;
    identityKeys: Set<string>;
  };

  type InternalCategory = {
    categoryId: string;
    name: string;
    entryType: "individual" | "pair" | "team";
    participantIdentities: Set<string>;
    entriesByKey: Map<string, InternalEntry>;
    occupiedEntries: number;
    waitlistCount: number;
  };

  const categories = new Map<string, InternalCategory>();
  const globalPlayers = new Set<string>();

  const ensureCategory = (
    categoryId: string,
    name: string,
    entryType: "individual" | "pair" | "team",
  ) => {
    const existing = categories.get(categoryId);
    if (existing) return existing;
    const created: InternalCategory = {
      categoryId,
      name,
      entryType,
      participantIdentities: new Set<string>(),
      entriesByKey: new Map<string, InternalEntry>(),
      occupiedEntries: 0,
      waitlistCount: 0,
    };
    categories.set(categoryId, created);
    return created;
  };

  for (const row of entryRows.results) {
    const category = ensureCategory(row.categoryId, row.categoryName, row.entryType);

    if (!row.entryId) continue;

    let entry = category.entriesByKey.get(row.entryId);
    if (!entry) {
      entry = {
        entryType: row.entryType,
        label: row.entryName,
        members: [],
        seeking: null,
        waitlisted: row.entryStatus === "waitlisted",
        sourceKind: row.sourceKind ?? undefined,
        identityKeys: new Set<string>(),
      };
      category.entriesByKey.set(row.entryId, entry);

      if (row.entryStatus === "waitlisted") category.waitlistCount += 1;
      else category.occupiedEntries += 1;
    }

    const name = String(row.memberName ?? "").trim();
    if (!name || !row.personId) continue;

    const identity = row.memberUserId
      ? `user:${row.memberUserId}`
      : `person:${row.personId}`;

    if (!entry.identityKeys.has(identity)) {
      entry.identityKeys.add(identity);
      entry.members.push(name);
    }

    category.participantIdentities.add(identity);
    globalPlayers.add(identity);
  }

  // Suppress exact legacy/canonical duplicates without changing identity totals.
  // This is a read-model safeguard, not a substitute for repairing stored entries.
  for (const category of categories.values()) {
    if (category.entryType !== "pair") continue;
    const duplicates = redundantLegacyPairIds([...category.entriesByKey].map(([id, entry]) => ({
      id, sourceKind: entry.sourceKind, identities: entry.identityKeys,
    })));
    for (const id of duplicates) {
      const entry = category.entriesByKey.get(id);
      if (!entry) continue;
      if (entry.waitlisted) category.waitlistCount -= 1;
      else category.occupiedEntries -= 1;
      category.entriesByKey.delete(id);
    }
  }

  for (const row of freeRows.results) {
    const category = ensureCategory(row.categoryId, row.categoryName, row.entryType);
    const identity = `user:${row.userId}`;

    category.participantIdentities.add(identity);
    globalPlayers.add(identity);

    category.entriesByKey.set(`registration:${row.registrationId}`, {
      entryType: row.entryType,
      label: null,
      members: [row.name],
      seeking:
        row.entryType === "pair"
          ? "partner"
          : row.entryType === "team"
            ? "team"
            : null,
      waitlisted: row.status === "waitlisted",
      identityKeys: new Set([identity]),
    });
  }

  for (const row of assistedPeople.results) {
    const category = ensureCategory(row.categoryId,row.categoryName,row.entryType);
    const key = `person:${row.personId}`;
    if (category.participantIdentities.has(key)) continue;
    category.participantIdentities.add(key);
    globalPlayers.add(key);
    category.entriesByKey.set(`assisted:${row.categoryId}:${row.personId}`, {
      entryType: row.entryType,
      label: null,
      members: [row.name],
      seeking: row.entryType === "pair" ? "partner" : row.entryType === "team" ? "team" : null,
      waitlisted: false,
      identityKeys: new Set([key]),
    });
  }

  const generatedAt = now();

  return {
    version: 1,
    generatedAt,
    validUntil: generatedAt + 300,
    tournamentId,
    totalPlayers: globalPlayers.size,
    categories: [...categories.values()].map((category) => ({
      categoryId: category.categoryId,
      name: category.name,
      entryType: category.entryType,
      participantCount: category.participantIdentities.size,
      occupiedEntries: category.occupiedEntries,
      waitlistCount: category.waitlistCount,
      entries: [...category.entriesByKey.values()]
        .map((entry) => ({
          entryType: entry.entryType,
          label: entry.label,
          members: entry.members,
          seeking:
            entry.seeking ??
            (
              entry.entryType === "pair" && entry.members.length < 2
                ? "partner"
                : null
            ),
          waitlisted: entry.waitlisted,
        }))
        .sort((a, b) => {
          const left = a.label || a.members[0] || "";
          const right = b.label || b.members[0] || "";
          return left.localeCompare(right);
        }),
    })),
  };
}

async function publicParticipantsSnapshotForTournament(
  env: Env,
  tournamentId: string,
): Promise<PublicParticipantsSnapshot> {
  const key = publicTournamentParticipantsKey(tournamentId);
  const cached = await env.HUAU_ASSETS.get(key);

  if (cached) {
    try {
      const snapshot = JSON.parse(await cached.text()) as PublicParticipantsSnapshot;
      if (
        snapshot.version === 1 &&
        cached.customMetadata?.pairIntegrity === "v1" &&
        snapshot.tournamentId === tournamentId &&
        Number(snapshot.validUntil) > now()
      ) {
        return snapshot;
      }
    } catch {
      // Disposable read model.
    }

    await env.HUAU_ASSETS.delete(key).catch(() => undefined);
  }

  const snapshot = await buildPublicParticipantsSnapshot(env, tournamentId);

  await env.HUAU_ASSETS.put(key, JSON.stringify(snapshot), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: "public, max-age=30",
    },
    customMetadata: {
      kind: "public-tournament-participants",
      pairIntegrity: "v1",
      tournamentId,
      generatedAt: String(snapshot.generatedAt),
      validUntil: String(snapshot.validUntil),
    },
  }).catch(() => undefined);

  return snapshot;
}

async function invalidatePublicParticipantsSnapshot(
  env: Env,
  tournamentId: string,
): Promise<void> {
  await env.HUAU_ASSETS.delete(
    publicTournamentParticipantsKey(tournamentId),
  ).catch(() => undefined);
}

async function invalidatePublicParticipantsForRegistration(
  env: Env,
  registrationId: string,
): Promise<void> {
  const registration = await env.HUAU_DB.prepare(
    `SELECT tournament_id as tournamentId
       FROM tournament_registrations
      WHERE id=?`,
  ).bind(registrationId).first<{ tournamentId: string }>();

  if (registration?.tournamentId) {
    await invalidatePublicParticipantsSnapshot(env, registration.tournamentId);
  }
}

async function invalidatePublicParticipantsForInvitation(
  env: Env,
  invitationId: string,
): Promise<void> {
  const invitation = await env.HUAU_DB.prepare(
    `SELECT tournament_id as tournamentId
       FROM registration_match_invitations
      WHERE id=?`,
  ).bind(invitationId).first<{ tournamentId: string }>();

  if (invitation?.tournamentId) {
    await invalidatePublicParticipantsSnapshot(env, invitation.tournamentId);
  }
}

async function publicTournamentParticipants(slug: string, env: Env) {
  const loaded = await publicTournamentCoreBySlug(env, slug);
  if (!loaded) {
    return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });
  }

  const snapshot = await publicParticipantsSnapshotForTournament(
    env,
    loaded.core.tournament.id,
  );

  const canShowNames = Boolean(loaded.core.tournament.publicParticipants);

  const payload = {
    ok: true,
    public: canShowNames,
    version: snapshot.version,
    generatedAt: snapshot.generatedAt,
    validUntil: snapshot.validUntil,
    tournamentId: snapshot.tournamentId,
    totalPlayers: snapshot.totalPlayers,
    categories: canShowNames
      ? snapshot.categories
      : snapshot.categories.map((category) => ({
          ...category,
          entries: [],
        })),
  };

  return new Response(JSON.stringify(payload), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=20, stale-while-revalidate=40",
    },
  });
}

async function publicTournamentHero(slug: string, env: Env) {
  const loaded = await publicTournamentCoreBySlug(env, slug);
  const tournament = loaded?.core.tournament ?? null;
  if (!tournament || !tournament.publicHeroR2Key) {
    return json({ ok: false, code: "TOURNAMENT_HERO_NOT_FOUND" }, { status: 404 });
  }
  const object = await env.HUAU_ASSETS.get(tournament.publicHeroR2Key);
  if (!object) return json({ ok: false, code: "TOURNAMENT_HERO_NOT_FOUND" }, { status: 404 });
  return new Response(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "image/jpeg",
      "cache-control": "public, max-age=300",
      "x-huau-public-core-source": loaded?.source ?? "d1-fill",
    },
  });
}

async function publicTournament(slug: string, request: Request, env: Env, access: AccessHelpers) {
  const loaded = await publicTournamentCoreBySlug(env, slug);
  if (!loaded) return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });

  const { tournament, settings, publicInfo, categories } = loaded.core;
  const closeAt = settings.registrationCloseAt;
  const [participantSnapshot, currentUser, supportWhatsapp] = await Promise.all([
    publicParticipantsSnapshotForTournament(env, tournament.id),
    access.requireUser(request, env),
    huauSupportWhatsapp(env),
  ]);
  const participantByCategory = new Map(
    participantSnapshot.categories.map((category) => [category.categoryId, category] as const),
  );
  const capacityByCategory = new Map(
    participantSnapshot.categories.map((category) => [
      category.categoryId,
      {
        occupiedEntries: category.occupiedEntries,
        waitlistCount: category.waitlistCount,
      },
    ] as const),
  );

  const viewerState = currentUser
    ? await Promise.all([
        profileForUser(env, currentUser.id),
        viewerCategoryIdsForTournament(env, tournament.id, currentUser.id),
        viewerTeamRegistrationStats(env, tournament.id, currentUser.id),
        hasTournamentWildCard(env, tournament.id, currentUser.id),
      ])
    : null;
  const profile = viewerState?.[0] ?? null;
  const viewerCategoryIds = viewerState?.[1] ?? new Set<string>();
  const activeCategoryCount = viewerCategoryIds.size;
  const activeTeamCategoryCount = viewerState?.[2].activeTeamCategoryCount ?? 0;
  const activeAgeTeamDivisionCount = viewerState?.[2].activeAgeTeamDivisionCount ?? 0;
  const viewerHasWildCard = viewerState?.[3] ?? false;
  const tournamentDuprBlockedCode = currentUser ? duprPolicyViolation(settings, profile, viewerHasWildCard) : null;

  const publicCategories = categories.map((category) => {
    const duprBlockedCode = tournamentDuprBlockedCode ?? (currentUser ? categoryDuprViolation(category, profile, viewerHasWildCard) : null);
    const preview = category.priceMinor !== null
      ? {
          priceScope: category.priceScope,
          priceMinor: registrationPriceMinor({ priceScope: category.priceScope, priceMinor: category.priceMinor }, 1),
          source: "category" as const,
        }
      : category.entryType === "team" && settings.teamIndividualFeeMinor !== null
        ? {
            priceScope: "per_person" as const,
            priceMinor: resolveTeamIndividualPrice({
              individualFeeMinor: settings.teamIndividualFeeMinor,
              additionalMode: settings.teamAdditionalParticipationMode,
              additionalFeeMinor: settings.teamAdditionalFeeMinor,
              priorTeamRegistrationCount: activeTeamCategoryCount,
            }),
            source: activeTeamCategoryCount > 0 ? "team_additional" as const : "team_individual" as const,
          }
        : (() => {
            const resolution = resolveRegistrationPricing({
              categoryPriceScope: category.priceScope,
              categoryPriceMinor: category.priceMinor,
              tournamentPaymentType: settings.paymentType,
              tournamentEntryFeeMinor: settings.entryFeeMinor,
              tournamentBaseFeeMinor: settings.baseFeeMinor,
              tournamentExtraCategoryFeeMinor: settings.extraCategoryFeeMinor,
              priorActiveRegistrationCount: activeCategoryCount,
            });
            return {
              priceScope: resolution.priceScope,
              priceMinor: registrationPriceMinor({ priceScope: resolution.priceScope, priceMinor: resolution.priceMinor }, 1),
              source: resolution.source,
            };
          })();

    const alreadyRegistered = viewerCategoryIds.has(category.id);
    const overlapBlocked = currentUser && !alreadyRegistered && category.entryType === "team"
      ? teamAgeDivisionOverlapBlocked({
          allowOverlap: Boolean(settings.allowTeamAgeDivisionOverlap),
          priorAgeDivisionCount: activeAgeTeamDivisionCount,
          categoryHasAgeRule: category.minAge !== null || category.maxAge !== null,
        })
      : false;
    const blockedCode = category.registrationStatus === "closed"
      ? "CATEGORY_REGISTRATION_CLOSED"
      : tournament.status !== "registration_open"
        ? "TOURNAMENT_REGISTRATION_CLOSED"
        : tournament.structureLocked || category.structureLocked
          ? "COMPETITION_STRUCTURE_LOCKED"
          : closeAt && now() > closeAt
            ? "REGISTRATION_DEADLINE_PASSED"
            : alreadyRegistered
              ? "ALREADY_REGISTERED_IN_CATEGORY"
              : duprBlockedCode
                ? duprBlockedCode
                : categoryLimitReached(settings.maxCategoriesPerPlayer, activeCategoryCount)
                  ? "MAX_CATEGORIES_REACHED"
                  : overlapBlocked
                    ? "TEAM_AGE_DIVISION_OVERLAP_DISABLED"
                    : null;

    const participantCategory = participantByCategory.get(category.id);
    const capacity = capacityByCategory.get(category.id) ?? { occupiedEntries: 0, waitlistCount: 0 };
    const { formatConfigJson, ...categoryPublic } = category;
    return {
      ...categoryPublic,
      ...capacity,
      publicParticipantCount: participantCategory?.participantCount ?? 0,
      formatConfig: parseJsonOrNull(formatConfigJson),
      rawPriceScope: category.priceScope,
      rawPriceMinor: category.priceMinor,
      priceScope: preview.priceScope,
      priceMinor: preview.priceMinor,
      priceSource: preview.source,
      registrationBlockedCode: blockedCode,
      viewerAlreadyRegistered: alreadyRegistered,
    };
  });

  const {
    publicHeroR2Key,
    publicParticipants: _publicParticipants,
    organizerOrganizationId: _organizerOrganizationId,
    visibility: _visibility,
    ...publicTournamentData
  } = tournament;
  void _publicParticipants;
  void _organizerOrganizationId;
  void _visibility;

  return json({
    ok: true,
    tournament: {
      ...publicTournamentData,
      heroImageUrl: publicHeroR2Key ? `/api/public/tournaments/${encodeURIComponent(tournament.slug)}/hero` : null,
    },
    publicInfo,
    supportWhatsapp,
    regulations: { text: settings.regulationsText, version: settings.regulationsVersion },
    eligibilityPolicy: { duprRequired: Boolean(settings.duprRequired), duprMax: settings.duprMax, duprAsOfDate: settings.duprAsOfDate, allowNoDupr: Boolean(settings.allowNoDupr) },
    registrationCloseAt: closeAt,
    pricingPolicy: {
      paymentType: settings.paymentType,
      entryFeeMinor: settings.entryFeeMinor,
      baseFeeMinor: settings.baseFeeMinor,
      extraCategoryFeeMinor: settings.extraCategoryFeeMinor,
    },
    teamPricing: {
      individualFeeMinor: settings.teamIndividualFeeMinor,
      fullTeamFeeMinor: settings.teamFullFeeMinor,
      additionalParticipationMode: settings.teamAdditionalParticipationMode,
      additionalFeeMinor: settings.teamAdditionalFeeMinor,
      allowAgeDivisionOverlap: Boolean(settings.allowTeamAgeDivisionOverlap),
    },
    maxCategoriesPerPlayer: settings.maxCategoriesPerPlayer,
    activeCategoryCount,
    activeTeamCategoryCount,
    activeAgeTeamDivisionCount,
    totalPlayers: participantSnapshot.totalPlayers,
    publicParticipants: Boolean(tournament.publicParticipants),
    categories: publicCategories,
    viewer: currentUser ? { authenticated: true, profile, wildCard: viewerHasWildCard } : { authenticated: false, profile: null, wildCard: false },
  }, {
    headers: { "x-huau-public-core-source": loaded.source },
  });
}

type BatchSelection = {
  categoryId: string;
  teamChoice?: "free" | "create";
  teamName?: string;
  teamPaymentMode?: TeamPaymentMode;
};

async function batchRegistration(tournamentId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const tournament = await tournamentById(env, tournamentId);
  if (!tournament) return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });
  const body: { selections?: BatchSelection[]; regulationsVersionAccepted?: number | null } =
    await readJson<{ selections?: BatchSelection[]; regulationsVersionAccepted?: number | null }>(request).catch(() => ({ selections: [] }));
  const selections = Array.isArray(body.selections) ? body.selections.slice(0, 20) : [];
  if (!selections.length) return json({ ok: false, code: "NO_CATEGORIES_SELECTED" }, { status: 400 });
  const uniqueIds = new Set(selections.map((selection) => selection.categoryId));
  if (uniqueIds.size !== selections.length) return json({ ok: false, code: "DUPLICATE_CATEGORY_SELECTION" }, { status: 400 });

  const settings = await pricingSettingsForTournament(env, tournamentId);
  if (settings.regulationsText.trim()) {
    if (body.regulationsVersionAccepted === undefined || body.regulationsVersionAccepted === null) {
      return json({ ok: false, code: "REGULATIONS_ACCEPTANCE_REQUIRED" }, { status: 409 });
    }
    if (Number(body.regulationsVersionAccepted) !== settings.regulationsVersion) {
      return json({ ok: false, code: "REGULATIONS_VERSION_CHANGED", regulationsVersion: settings.regulationsVersion }, { status: 409 });
    }
  }
  const acceptedRegulationsVersion = settings.regulationsText.trim() ? settings.regulationsVersion : null;
  const [registrationProfile, registrationWildCard] = await Promise.all([profileForUser(env,user.id),hasTournamentWildCard(env,tournamentId,user.id)]);
  const duprCode = duprPolicyViolation(settings, registrationProfile, registrationWildCard);
  if (duprCode) return json({ok:false,code:duprCode,duprMax:settings.duprMax,duprAsOfDate:settings.duprAsOfDate},{status:409});
  const activeCount = await activeCategoryCountForUser(env, tournamentId, user.id);
  if (settings.maxCategoriesPerPlayer !== null && activeCount + selections.length > settings.maxCategoriesPerPlayer) {
    return json({ ok: false, code: "MAX_CATEGORIES_REACHED", maxCategoriesPerPlayer: settings.maxCategoriesPerPlayer, activeCategoryCount: activeCount }, { status: 409 });
  }

  let selectedAgeTeam = 0;
  const priorAgeTeam = await priorAgeTeamDivisionCount(env, tournamentId, user.id);
  const categories: CategoryRow[] = [];
  try {
    for (const selection of selections) {
      const category = await categoryById(env, selection.categoryId);
      if (!category) throw new Error("CATEGORY_NOT_FOUND");
      await validateRegistrationCommon(env, tournament, category, user);
      const categoryDuprCode = categoryDuprViolation(category, registrationProfile, registrationWildCard);
      if (categoryDuprCode) throw new Error(categoryDuprCode);
      if (category.entryType === "team" && (category.minAge !== null || category.maxAge !== null)) {
        if (teamAgeDivisionOverlapBlocked({
          allowOverlap: Boolean(settings.allowTeamAgeDivisionOverlap),
          priorAgeDivisionCount: priorAgeTeam + selectedAgeTeam,
          categoryHasAgeRule: true,
        })) throw new Error("TEAM_AGE_DIVISION_OVERLAP_DISABLED");
        selectedAgeTeam += 1;
      }
      if (category.entryType === "team" && selection.teamChoice === "create" && selection.teamPaymentMode === "team_full" && settings.teamFullFeeMinor === null) {
        throw new Error("TEAM_FULL_FEE_NOT_CONFIGURED");
      }
      categories.push(category);
    }
  } catch (error) {
    return json({ ok: false, code: error instanceof Error ? error.message : "REGISTRATION_FAILED" }, { status: 409 });
  }

  const created: Array<{
    registrationId: string;
    entryId: string | null;
    categoryId: string;
    status: string;
    waitlistPosition: number | null;
    finalAmountMinor: number;
    currency: string;
  }> = [];
  try {
    for (let index = 0; index < selections.length; index += 1) {
      const result = await createPersonalRegistration(env, tournament, categories[index]!, user, { ...selections[index]!, regulationsVersionAccepted: acceptedRegulationsVersion });
      created.push({ ...result, categoryId: categories[index]!.id });
    }
  } catch (error) {
    for (const item of created.reverse()) await cancelRegistrationInternal(env, item.registrationId, user.id, true);
    return json({ ok: false, code: error instanceof Error ? error.message : "REGISTRATION_FAILED" }, { status: 409 });
  }
  await sendRegistrationCreatedEmail(
    env,
    tournament,
    user,
    created.map((item, index) => ({
      registrationId: item.registrationId,
      categoryName: categories[index]!.name,
      status: item.status,
      waitlistPosition: item.waitlistPosition,
      finalAmountMinor: item.finalAmountMinor,
      currency: item.currency,
    })),
  );
  return json({ ok: true, registrations: created }, { status: 201 });
}

async function createRegistration(tournamentId: string, categoryId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const tournament = await tournamentById(env, tournamentId);
  const category = await categoryById(env, categoryId);
  if (!tournament || !category) return json({ ok: false, code: "CATEGORY_NOT_FOUND" }, { status: 404 });
  let body: { teamName?: string; regulationsVersionAccepted?: number | null } = {};
  try { body = await readJson<{ teamName?: string; regulationsVersionAccepted?: number | null }>(request); } catch { body = {}; }
  try {
    await validateRegistrationCommon(env, tournament, category, user);
    const settings = await pricingSettingsForTournament(env, tournamentId);
    if (settings.regulationsText.trim()) {
      if (body.regulationsVersionAccepted === undefined || body.regulationsVersionAccepted === null) throw new Error("REGULATIONS_ACCEPTANCE_REQUIRED");
      if (Number(body.regulationsVersionAccepted) !== settings.regulationsVersion) throw new Error("REGULATIONS_VERSION_CHANGED");
    }
    const acceptedRegulationsVersion = settings.regulationsText.trim() ? settings.regulationsVersion : null;
    const registrationProfile = await profileForUser(env,user.id);
    const registrationWildCard = await hasTournamentWildCard(env,tournamentId,user.id);
    const duprCode = duprPolicyViolation(settings,registrationProfile,registrationWildCard) ?? categoryDuprViolation(category,registrationProfile,registrationWildCard);
    if (duprCode) throw new Error(duprCode);
    const activeCount = await activeCategoryCountForUser(env, tournamentId, user.id);
    if (categoryLimitReached(settings.maxCategoriesPerPlayer, activeCount)) throw new Error("MAX_CATEGORIES_REACHED");
    const result = await createPersonalRegistration(env, tournament, category, user, {
      teamChoice: category.entryType === "team" && body.teamName ? "create" : "free",
      ...(body.teamName ? { teamName: body.teamName } : {}),
      teamPaymentMode: "individual",
      regulationsVersionAccepted: acceptedRegulationsVersion,
    });
    await sendRegistrationCreatedEmail(env, tournament, user, [{
      registrationId: result.registrationId,
      categoryName: category.name,
      status: result.status,
      waitlistPosition: result.waitlistPosition,
      finalAmountMinor: result.finalAmountMinor,
      currency: result.currency,
    }]);
    return json({ ok: true, ...result }, { status: 201 });
  } catch (error) {
    return json({ ok: false, code: error instanceof Error ? error.message : "REGISTRATION_FAILED" }, { status: 409 });
  }
}

async function createTeamForRegistration(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const reg = await registrationById(env, registrationId);
  if (!reg || reg.userId !== user.id) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const tournament = await tournamentById(env, reg.tournamentId);
  const category = await categoryById(env, reg.categoryId);
  if (!tournament || !category || category.entryType !== "team") return json({ ok: false, code: "TEAM_REGISTRATION_REQUIRED" }, { status: 409 });
  if (reg.entryId) return json({ ok: false, code: "ALREADY_ASSIGNED_TO_TEAM" }, { status: 409 });
  if (tournament.structureLocked || category.structureLocked) return json({ ok: false, code: "COMPETITION_STRUCTURE_LOCKED" }, { status: 409 });
  const body: { teamName?: string; paymentMode?: TeamPaymentMode } = await readJson<{ teamName?: string; paymentMode?: TeamPaymentMode }>(request).catch(() => ({}));
  const paymentMode: TeamPaymentMode = body.paymentMode === "team_full" ? "team_full" : "individual";
  const settings = await pricingSettingsForTournament(env, reg.tournamentId);
  if (paymentMode === "team_full" && settings.teamFullFeeMinor === null) return json({ ok: false, code: "TEAM_FULL_FEE_NOT_CONFIGURED" }, { status: 409 });
  const lockedTeamFullFinal = paymentMode === "team_full"
    ? Math.max(0, (settings.teamFullFeeMinor ?? 0) - reg.discountMinor)
    : null;
  const identity = await ensureIdentity(env, tournament, user);
  let capacity: { decision: "closed" | "confirmed_slot" | "waitlist"; waitlistPosition: number | null };
  try { capacity = await acquireCategoryDecision(env, category); } catch (error) { return json({ ok: false, code: error instanceof Error ? error.message : "REGISTRATION_CAPACITY_BUSY" }, { status: 409 }); }
  if (capacity.decision === "closed") return json({ ok: false, code: "CATEGORY_REGISTRATION_CLOSED" }, { status: 409 });
  const entryId = uuid();
  const stamp = now();
  const teamName = body.teamName?.trim() || `${identity.profile.firstName} Team`;
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(
      `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
       VALUES (?,?,'team',?,?,?,?,?, ?,0,'online_registration',?,?,?,1,?)`,
    ).bind(entryId, category.id, teamName, user.id, capacity.decision === "waitlist" ? "waitlisted" : "inviting", capacity.waitlistPosition, null, user.id, reg.id, stamp, stamp, paymentMode),
    env.HUAU_DB.prepare(
      `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
       VALUES (?,?,?,?,?,'accepted',?,?,?,?)`,
    ).bind(uuid(), entryId, identity.personId, "captain", "1", user.id, stamp, stamp, stamp),
    env.HUAU_DB.prepare(`UPDATE tournament_registrations
      SET entry_id=?,waitlist_position=?,status=?,covered_by_registration_id=NULL,
          price_scope=CASE WHEN ?='team_full' THEN 'per_entry' ELSE price_scope END,
          final_amount_minor=CASE WHEN ?='team_full' THEN ? ELSE final_amount_minor END,
          updated_at=?,version=version+1
      WHERE id=?`)
      .bind(
        entryId,
        capacity.waitlistPosition,
        capacity.decision === "waitlist" ? "waitlisted" : reg.status,
        paymentMode,
        paymentMode,
        lockedTeamFullFinal ?? reg.finalAmountMinor,
        stamp,
        reg.id,
      ),
  ]);
  await recalcPersonalRegistration(env, reg.id);
  await recalcCompetitiveEntry(env, entryId);
  return json({ ok: true, entryId });
}

async function pairCompatibility(env: Env, category: CategoryRow, sourceUserId: string, targetUserId: string) {
  if (category.competitionGender !== "mixed" && category.duprMax == null) return true;
  const [source, target] = await Promise.all([profileForUser(env, sourceUserId), profileForUser(env, targetUserId)]);
  if (!source || !target) return false;
  if (category.duprMax != null) {
    const [sourceWildCard, targetWildCard] = await Promise.all([
      Promise.all([hasTournamentWildCard(env, category.tournamentId, sourceUserId),hasRegistrationDuprException(env,category.id,sourceUserId)]).then(flags=>flags.some(Boolean)),
      Promise.all([hasTournamentWildCard(env, category.tournamentId, targetUserId),hasRegistrationDuprException(env,category.id,targetUserId)]).then(flags=>flags.some(Boolean)),
    ]);
    if (categoryDuprViolation(category, source, sourceWildCard) || categoryDuprViolation(category, target, targetWildCard)) return false;
  }
  return category.competitionGender !== "mixed" || [source.sportGender, target.sportGender].sort().join(",") === "female,male";
}

async function registrationCandidates(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const source = await registrationById(env, registrationId);
  if (!source || source.userId !== user.id) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const category = await categoryById(env, source.categoryId);
  if (!category || category.entryType === "individual") return json({ ok: false, code: "MATCHING_NOT_SUPPORTED" }, { status: 409 });
  if (category.entryType === "pair" && source.entryId) return json({ ok: false, code: "PAIR_ALREADY_COMPLETE" }, { status: 409 });
  if (category.entryType === "team") {
    if (!source.entryId) return json({ ok: false, code: "CREATE_TEAM_FIRST" }, { status: 409 });
    const entry = await env.HUAU_DB.prepare(`SELECT captain_user_id as captainUserId FROM tournament_entries WHERE id=?`)
      .bind(source.entryId).first<{ captainUserId: string | null }>();
    if (entry?.captainUserId !== user.id) return json({ ok: false, code: "CAPTAIN_REQUIRED" }, { status: 403 });
  }

  const candidates = await env.HUAU_DB.prepare(
    `SELECT tr.id as registrationId,tr.user_id as userId,tr.status,tr.final_amount_minor as finalAmountMinor,u.name,u.email,
            up.birth_date as birthDate,COALESCE(up.sport_gender,'unspecified') as sportGender,
            up.dupr_singles as duprSingles,up.dupr_doubles as duprDoubles,up.dupr_id as duprId,
            (EXISTS(SELECT 1 FROM tournament_wild_cards wc WHERE wc.tournament_id=tr.tournament_id AND wc.user_id=tr.user_id)
             OR EXISTS(SELECT 1 FROM critical_audit_events a WHERE a.tournament_id=tr.tournament_id AND a.entity_id=tr.id AND a.entity_type='registration' AND a.action='admin_registration_dupr_exception')) as hasWildCard,
            CASE WHEN up.user_id IS NULL THEN 0 ELSE 1 END as hasProfile,
            (SELECT rmi.status FROM registration_match_invitations rmi
              WHERE rmi.inviter_registration_id=? AND rmi.invitee_registration_id=tr.id
                AND rmi.status='pending' LIMIT 1) as invitationStatus
       FROM tournament_registrations tr
       JOIN user u ON u.id=tr.user_id
       LEFT JOIN user_profiles up ON up.user_id=tr.user_id
      WHERE tr.category_id=? AND tr.id<>? AND tr.user_id<>?
        AND tr.status NOT IN ('cancelled','rejected','waitlisted') AND tr.entry_id IS NULL
      ORDER BY u.name,tr.created_at`,
  ).bind(source.id, source.categoryId, source.id, source.userId).all<{
    registrationId: string;
    userId: string;
    status: string;
    finalAmountMinor: number;
    name: string;
    email: string;
    birthDate: string | null;
    sportGender: string;
    hasProfile: number;
    duprSingles: number | null;
    duprDoubles: number | null;
    duprId: string | null;
    hasWildCard: number;
    invitationStatus: string | null;
  }>();

  let filtered = candidates.results;
  if (category.entryType === "pair" && category.duprMax != null) {
    filtered = filtered.filter(candidate => !categoryDuprViolation(category,candidate,Boolean(candidate.hasWildCard)));
  }

  if (category.entryType === "pair" && category.competitionGender === "mixed") {
    const sourceProfile = await profileForUser(env, source.userId);
    if (!sourceProfile) {
      filtered = [];
    } else {
      filtered = filtered.filter((candidate) => {
        if (!candidate.hasProfile) return false;
        return [sourceProfile.sportGender, candidate.sportGender].sort().join(",") === "female,male";
      });
    }
  }

  if (category.entryType === "team" && source.entryId) {
    const [formatRow, current] = await Promise.all([
      env.HUAU_DB.prepare(
        `SELECT config_json as configJson
           FROM competition_format_versions
          WHERE category_id=? AND format_kind='team'
          ORDER BY version_number DESC LIMIT 1`,
      ).bind(category.id).first<{ configJson: string }>(),
      env.HUAU_DB.prepare(
        `SELECT em.organization_person_id as personId,TRIM(op.first_name||' '||op.last_name) as name,
                COALESCE(op.sport_gender,'unspecified') as sportGender,em.member_role as role
           FROM entry_members em
           JOIN organization_people op ON op.id=em.organization_person_id
          WHERE em.entry_id=? AND em.status IN ('accepted','manual')
          ORDER BY em.created_at`,
      ).bind(source.entryId).all<{
        personId: string;
        name: string;
        sportGender: "male" | "female" | "unspecified";
        role: "player" | "captain" | "substitute";
      }>(),
    ]);

    if (formatRow) {
      try {
        const format = parseTeamFormat(JSON.parse(formatRow.configJson) as unknown);
        const hardCodes = new Set([
          "ROSTER_TOO_LARGE",
          "ROSTER_MALE_MAX",
          "ROSTER_FEMALE_MAX",
          "ROSTER_COMPOSITION_MALE",
          "ROSTER_COMPOSITION_FEMALE",
        ]);
        filtered = filtered.filter((candidate) => {
          if (!candidate.hasProfile) return false;
          const sportGender: "male" | "female" | "unspecified" =
            candidate.sportGender === "male" || candidate.sportGender === "female"
              ? candidate.sportGender
              : "unspecified";
          const roster: TeamRosterMember[] = [
            ...current.results,
            {
              personId: `candidate:${candidate.userId}`,
              name: candidate.name,
              sportGender,
              role: "player",
            },
          ];
          return !validateTeamRoster(format, roster).issues.some((issue) => hardCodes.has(issue.code));
        });
      } catch {
        // Preserve previous behavior: invalid/missing format does not hide candidates.
      }
    }
  }

  const manualCandidates = await assistedCandidates(env,source.categoryId,category.entryType as "pair"|"team",source.userId,source.id,source.entryId);
  return json({
    ok: true,
    candidates: [
      ...filtered.map(({ hasProfile, duprSingles, duprDoubles, duprId, hasWildCard, ...candidate }) => {
        void hasProfile; void duprSingles; void duprDoubles; void duprId; void hasWildCard;
        return { ...candidate, paymentReady: candidate.finalAmountMinor === 0 || candidate.status === "confirmed" };
      }),
      ...manualCandidates,
    ],
  });
}

async function createMatchInvitation(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const source = await registrationById(env, registrationId);
  if (!source || source.userId !== user.id) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const category = await categoryById(env, source.categoryId);
  const tournament = await tournamentById(env, source.tournamentId);
  if (!category || !tournament || category.entryType === "individual") return json({ ok: false, code: "MATCHING_NOT_SUPPORTED" }, { status: 409 });
  if (tournament.structureLocked || category.structureLocked) return json({ ok: false, code: "COMPETITION_STRUCTURE_LOCKED" }, { status: 409 });
  const body: { targetRegistrationId?: string } = await readJson<{ targetRegistrationId?: string }>(request).catch(() => ({}));
  const targetId = String(body.targetRegistrationId ?? "");
  if (targetId.startsWith("manual:")) {
    return createAssistedRequest(env,source,category,user,targetId.slice("manual:".length));
  }
  const target = targetId ? await registrationById(env, targetId) : null;
  if (!target || target.categoryId !== source.categoryId || target.tournamentId !== source.tournamentId || target.userId === source.userId || target.entryId || ["cancelled", "rejected", "waitlisted"].includes(target.status)) {
    return json({ ok: false, code: "CANDIDATE_NOT_AVAILABLE" }, { status: 409 });
  }
  let kind: "pair" | "team";
  let teamEntryId: string | null = null;
  if (category.entryType === "pair") {
    kind = "pair";
    if (source.entryId) return json({ ok: false, code: "PAIR_ALREADY_COMPLETE" }, { status: 409 });
    if (!(await pairCompatibility(env, category, source.userId, target.userId))) return json({ ok: false, code: "PAIR_NOT_COMPATIBLE" }, { status: 409 });
  } else {
    kind = "team";
    if (!source.entryId) return json({ ok: false, code: "CREATE_TEAM_FIRST" }, { status: 409 });
    const entry = await env.HUAU_DB.prepare(`SELECT captain_user_id as captainUserId FROM tournament_entries WHERE id=?`).bind(source.entryId).first<{ captainUserId: string | null }>();
    if (entry?.captainUserId !== source.userId) return json({ ok: false, code: "CAPTAIN_REQUIRED" }, { status: 403 });
    const roster = await registrationRosterMeta(env, category);
    const current = await env.HUAU_DB.prepare(`SELECT COUNT(*) as count FROM entry_members WHERE entry_id=? AND status IN ('accepted','manual')`).bind(source.entryId).first<{ count: number }>();
    const pending = await env.HUAU_DB.prepare(`SELECT COUNT(*) as count FROM registration_match_invitations WHERE team_entry_id=? AND status='pending'`).bind(source.entryId).first<{ count: number }>();
    if (roster.max !== null && Number(current?.count ?? 0) + Number(pending?.count ?? 0) >= roster.max) return json({ ok: false, code: "TEAM_ROSTER_FULL" }, { status: 409 });
    const hardViolation = await teamCandidateHardViolation(env, category, source.entryId, target.userId);
    if (hardViolation) return json({ ok: false, code: hardViolation }, { status: 409 });
    teamEntryId = source.entryId;
  }
  const stamp = now();
  await env.HUAU_DB.prepare(
    `UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE inviter_registration_id=? AND invitee_registration_id=? AND status='pending'`,
  ).bind(stamp, source.id, target.id).run();
  await env.HUAU_DB.prepare(
    `INSERT INTO registration_match_invitations (id,tournament_id,category_id,kind,inviter_registration_id,invitee_registration_id,inviter_user_id,invitee_user_id,team_entry_id,status,expires_at,responded_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,'pending',?,NULL,?,?)`,
  ).bind(uuid(), source.tournamentId, source.categoryId, kind, source.id, target.id, source.userId, target.userId, teamEntryId, stamp + 7 * 86400, stamp, stamp).run();
  return json({ ok: true });
}

async function matchInvitationById(env: Env, invitationId: string) {
  return env.HUAU_DB.prepare(
    `SELECT id,tournament_id as tournamentId,category_id as categoryId,kind,inviter_registration_id as inviterRegistrationId,
            invitee_registration_id as inviteeRegistrationId,inviter_user_id as inviterUserId,invitee_user_id as inviteeUserId,
            team_entry_id as teamEntryId,status,expires_at as expiresAt
       FROM registration_match_invitations WHERE id=?`,
  ).bind(invitationId).first<MatchInvitationRow>();
}

async function cancelOtherPairInvitations(env: Env, sourceRegistrationId: string, targetRegistrationId: string, keepId: string) {
  await env.HUAU_DB.prepare(
    `UPDATE registration_match_invitations SET status='cancelled',updated_at=?
      WHERE id<>? AND status='pending' AND (
        inviter_registration_id IN (?,?) OR invitee_registration_id IN (?,?)
      )`,
  ).bind(now(), keepId, sourceRegistrationId, targetRegistrationId, sourceRegistrationId, targetRegistrationId).run();
}

async function respondMatchInvitation(invitationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const body: { response?: "accept" | "decline" } = await readJson<{ response?: "accept" | "decline" }>(request).catch(() => ({}));
  if (body.response !== "accept" && body.response !== "decline") return json({ ok: false, code: "INVALID_RESPONSE" }, { status: 400 });
  const invitation = await matchInvitationById(env, invitationId);
  if (!invitation) return json({ ok: false, code: "INVITATION_NOT_FOUND" }, { status: 404 });
  if (invitation.inviteeUserId !== user.id) return json({ ok: false, code: "INVITATION_NOT_FOR_USER" }, { status: 403 });
  if (invitation.status !== "pending") return json({ ok: false, code: "INVITATION_ALREADY_RESOLVED" }, { status: 409 });
  if (invitation.expiresAt < now()) return json({ ok: false, code: "INVITATION_EXPIRED" }, { status: 409 });
  if (body.response === "decline") {
    await env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='declined',responded_at=?,updated_at=? WHERE id=?`).bind(now(), now(), invitation.id).run();
    return json({ ok: true, status: "declined" });
  }
  const source = await registrationById(env, invitation.inviterRegistrationId);
  const target = await registrationById(env, invitation.inviteeRegistrationId);
  const tournament = await tournamentById(env, invitation.tournamentId);
  const category = await categoryById(env, invitation.categoryId);
  if (!source || !target || !tournament || !category) return json({ ok: false, code: "INVITATION_STALE" }, { status: 409 });
  if (target.userId !== user.id || target.entryId || ["cancelled", "rejected", "waitlisted"].includes(target.status)) return json({ ok: false, code: "CANDIDATE_NOT_AVAILABLE" }, { status: 409 });
  if (tournament.structureLocked || category.structureLocked) return json({ ok: false, code: "COMPETITION_STRUCTURE_LOCKED" }, { status: 409 });

  if (invitation.kind === "pair") {
    if (category.entryType !== "pair" || source.entryId) return json({ ok: false, code: "PAIR_ALREADY_COMPLETE" }, { status: 409 });
    if (!(await pairCompatibility(env, category, source.userId, target.userId))) return json({ ok: false, code: "PAIR_NOT_COMPATIBLE" }, { status: 409 });
    const capacity = await acquireCategoryDecision(env, category);
    if (capacity.decision === "closed") return json({ ok: false, code: "CATEGORY_REGISTRATION_CLOSED" }, { status: 409 });
    const sourceUser = await userById(env, source.userId);
    const targetUser = await userById(env, target.userId);
    if (!sourceUser || !targetUser) return json({ ok: false, code: "USER_NOT_FOUND" }, { status: 409 });
    const [sourceIdentity, targetIdentity] = await Promise.all([ensureIdentity(env, tournament, sourceUser), ensureIdentity(env, tournament, targetUser)]);
    const entryId = uuid();
    const stamp = now();
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
         VALUES (?,?,'pair',?,NULL,?,?,?,?,0,'registration_match',?,?,?,1,NULL)`,
      ).bind(entryId, category.id, `${sourceUser.name} / ${targetUser.name}`, capacity.decision === "waitlist" ? "waitlisted" : "inviting", capacity.waitlistPosition, null, source.userId, source.id, stamp, stamp),
      env.HUAU_DB.prepare(`INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at) VALUES (?,?,?,'player','1','accepted',?,?,?,?)`)
        .bind(uuid(), entryId, sourceIdentity.personId, source.userId, stamp, stamp, stamp),
      env.HUAU_DB.prepare(`INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at) VALUES (?,?,?,'player','2','accepted',?,?,?,?)`)
        .bind(uuid(), entryId, targetIdentity.personId, target.userId, stamp, stamp, stamp),
      env.HUAU_DB.prepare(`UPDATE tournament_registrations SET entry_id=?,waitlist_position=?,status=CASE WHEN ?='waitlist' THEN 'waitlisted' ELSE status END,updated_at=?,version=version+1 WHERE id IN (?,?)`)
        .bind(entryId, capacity.waitlistPosition, capacity.decision, stamp, source.id, target.id),
      env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='accepted',responded_at=?,updated_at=? WHERE id=?`).bind(stamp, stamp, invitation.id),
    ]);
    await cancelOtherPairInvitations(env, source.id, target.id, invitation.id);
    await syncLegacyAssignment(env, sourceIdentity.playerProfileId, category.id, targetIdentity.playerProfileId);
    await syncLegacyAssignment(env, targetIdentity.playerProfileId, category.id, sourceIdentity.playerProfileId);
    await recalcCompetitiveEntry(env, entryId);
    return json({ ok: true, status: "accepted", entryId });
  }

  if (category.entryType !== "team" || !source.entryId || source.entryId !== invitation.teamEntryId) return json({ ok: false, code: "TEAM_INVITATION_STALE" }, { status: 409 });
  const team = await env.HUAU_DB.prepare(
    `SELECT captain_user_id as captainUserId,team_payment_mode as teamPaymentMode,status FROM tournament_entries WHERE id=?`,
  ).bind(source.entryId).first<{ captainUserId: string | null; teamPaymentMode: TeamPaymentMode | null; status: string }>();
  if (!team || team.captainUserId !== source.userId) return json({ ok: false, code: "CAPTAIN_REQUIRED" }, { status: 409 });
  const roster = await registrationRosterMeta(env, category);
  const current = await env.HUAU_DB.prepare(`SELECT COUNT(*) as count FROM entry_members WHERE entry_id=? AND status IN ('accepted','manual')`).bind(source.entryId).first<{ count: number }>();
  if (roster.max !== null && Number(current?.count ?? 0) >= roster.max) return json({ ok: false, code: "TEAM_ROSTER_FULL" }, { status: 409 });
  const hardViolation = await teamCandidateHardViolation(env, category, source.entryId, target.userId);
  if (hardViolation) return json({ ok: false, code: hardViolation }, { status: 409 });
  const targetUser = await userById(env, target.userId);
  if (!targetUser) return json({ ok: false, code: "USER_NOT_FOUND" }, { status: 409 });
  const targetIdentity = await ensureIdentity(env, tournament, targetUser);
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(
      `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
       VALUES (?,?,?,'player',NULL,'accepted',?,?,?,?)`,
    ).bind(uuid(), source.entryId, targetIdentity.personId, target.userId, stamp, stamp, stamp),
    env.HUAU_DB.prepare(
      `UPDATE tournament_registrations SET entry_id=?,covered_by_registration_id=?,updated_at=?,version=version+1 WHERE id=?`,
    ).bind(source.entryId, team.teamPaymentMode === "team_full" ? source.id : null, stamp, target.id),
    env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='accepted',responded_at=?,updated_at=? WHERE id=?`).bind(stamp, stamp, invitation.id),
    env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE id<>? AND invitee_registration_id=? AND status='pending'`).bind(stamp, invitation.id, target.id),
  ]);
  await recalcPersonalRegistration(env, target.id);
  await recalcCompetitiveEntry(env, source.entryId);
  return json({ ok: true, status: "accepted", entryId: source.entryId });
}

async function cancelMatchInvitation(invitationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const invitation = await matchInvitationById(env, invitationId);
  if (!invitation) return json({ ok: false, code: "INVITATION_NOT_FOUND" }, { status: 404 });
  if (invitation.inviterUserId !== user.id) return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
  if (invitation.status !== "pending") return json({ ok: false, code: "INVITATION_ALREADY_RESOLVED" }, { status: 409 });
  await env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE id=?`).bind(now(), invitation.id).run();
  return json({ ok: true });
}

async function clearLegacyPairLinks(env: Env, categoryId: string, userIds: string[]) {
  if (!userIds.length) return;
  const placeholders = userIds.map(() => "?").join(",");
  const profiles = await env.HUAU_DB.prepare(
    `SELECT pp.id FROM tournament_player_profiles pp JOIN organization_people op ON op.id=pp.organization_person_id WHERE pp.tournament_id=(SELECT tournament_id FROM tournament_categories WHERE id=?) AND op.user_id IN (${placeholders})`,
  ).bind(categoryId, ...userIds).all<{ id: string }>();
  if (!profiles.results.length) return;
  const profilePlaceholders = profiles.results.map(() => "?").join(",");
  await env.HUAU_DB.prepare(
    `UPDATE tournament_player_categories SET partner_profile_id=NULL,updated_at=? WHERE category_id=? AND (player_profile_id IN (${profilePlaceholders}) OR partner_profile_id IN (${profilePlaceholders}))`,
  ).bind(now(), categoryId, ...profiles.results.map((row) => row.id), ...profiles.results.map((row) => row.id)).run();
}

async function detachPairEntry(env: Env, entryId: string, categoryId: string) {
  const registrations = await env.HUAU_DB.prepare(
    `SELECT id,user_id as userId FROM tournament_registrations WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(entryId).all<{ id: string; userId: string }>();
  const entry = await env.HUAU_DB.prepare(`SELECT status,waitlist_position as waitlistPosition FROM tournament_entries WHERE id=?`).bind(entryId).first<{ status: string; waitlistPosition: number | null }>();
  const stamp = now();
  const registrationIds = registrations.results.map((row) => row.id);
  const invitationCancel = registrationIds.length
    ? env.HUAU_DB.prepare(
        `UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE status='pending' AND (inviter_registration_id IN (${registrationIds.map(() => "?").join(",")}) OR invitee_registration_id IN (${registrationIds.map(() => "?").join(",")}))`,
      ).bind(stamp, ...registrationIds, ...registrationIds)
    : null;
  await env.HUAU_DB.batch([
    ...(invitationCancel ? [invitationCancel] : []),
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET entry_id=NULL,covered_by_registration_id=NULL,waitlist_position=NULL,updated_at=?,version=version+1 WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`).bind(stamp, entryId),
    env.HUAU_DB.prepare(`UPDATE entry_members SET status='removed',updated_at=? WHERE entry_id=? AND status IN ('accepted','manual')`).bind(stamp, entryId),
    env.HUAU_DB.prepare(`UPDATE tournament_entries SET status='withdrawn',waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(stamp, entryId),
  ]);
  await clearLegacyPairLinks(env, categoryId, registrations.results.map((row) => row.userId));
  for (const registration of registrations.results) await recalcPersonalRegistration(env, registration.id);
  if (entry?.status === "waitlisted" || entry?.waitlistPosition) await compactWaitlist(env, categoryId);
}

async function leaveTeamMember(env: Env, registration: RegistrationRow, userId: string) {
  if (!registration.entryId) return;
  const stamp = now();
  const person = await env.HUAU_DB.prepare(
    `SELECT id FROM organization_people WHERE user_id=? AND organization_id=(SELECT organizer_organization_id FROM tournaments WHERE id=?)`,
  ).bind(userId, registration.tournamentId).first<{ id: string }>();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET entry_id=NULL,covered_by_registration_id=NULL,waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(stamp, registration.id),
    ...(person ? [env.HUAU_DB.prepare(`UPDATE entry_members SET status='removed',updated_at=? WHERE entry_id=? AND organization_person_id=?`).bind(stamp, registration.entryId, person.id)] : []),
    env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE invitee_registration_id=? AND status='pending'`).bind(stamp, registration.id),
  ]);
  await recalcPersonalRegistration(env, registration.id);
  await recalcCompetitiveEntry(env, registration.entryId);
}

async function dissolveTeamEntry(env: Env, entryId: string) {
  const entry = await env.HUAU_DB.prepare(
    `SELECT category_id as categoryId,status,waitlist_position as waitlistPosition FROM tournament_entries WHERE id=?`,
  ).bind(entryId).first<{ categoryId: string; status: string; waitlistPosition: number | null }>();
  const registrations = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_registrations WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(entryId).all<{ id: string }>();
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE team_entry_id=? AND status='pending'`).bind(stamp, entryId),
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET entry_id=NULL,covered_by_registration_id=NULL,waitlist_position=NULL,updated_at=?,version=version+1 WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`).bind(stamp, entryId),
    env.HUAU_DB.prepare(`UPDATE entry_members SET status='removed',updated_at=? WHERE entry_id=? AND status IN ('accepted','manual')`).bind(stamp, entryId),
    env.HUAU_DB.prepare(`UPDATE tournament_entries SET status='withdrawn',waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(stamp, entryId),
  ]);
  for (const registration of registrations.results) await recalcPersonalRegistration(env, registration.id);
  if (entry && (entry.status === "waitlisted" || entry.waitlistPosition)) await compactWaitlist(env, entry.categoryId);
}

async function leaveGroup(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const reg = await registrationById(env, registrationId);
  if (!reg) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const category = await categoryById(env, reg.categoryId);
  if (!category || category.entryType === "individual" || !reg.entryId) return json({ ok: false, code: "NOT_ASSIGNED_TO_GROUP" }, { status: 409 });
  const tournament = await tournamentById(env, reg.tournamentId);
  if (tournament?.structureLocked || category.structureLocked) return json({ ok: false, code: "COMPETITION_STRUCTURE_LOCKED" }, { status: 409 });

  if (reg.userId === user.id) {
    if (category.entryType === "pair") await detachPairEntry(env, reg.entryId, category.id);
    else {
      const entry = await env.HUAU_DB.prepare(`SELECT captain_user_id as captainUserId FROM tournament_entries WHERE id=?`).bind(reg.entryId).first<{ captainUserId: string | null }>();
      if (entry?.captainUserId === user.id) await dissolveTeamEntry(env, reg.entryId);
      else await leaveTeamMember(env, reg, user.id);
    }
    return json({ ok: true });
  }

  // Compatibility for accepted members created by the older shared-registration flow.
  const legacyMember = await env.HUAU_DB.prepare(
    `SELECT em.id,op.user_id as userId FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id WHERE em.entry_id=? AND op.user_id=? AND em.status IN ('accepted','manual')`,
  ).bind(reg.entryId, user.id).first<{ id: string; userId: string }>();
  if (!legacyMember) return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
  await env.HUAU_DB.prepare(`UPDATE entry_members SET status='removed',updated_at=? WHERE id=?`).bind(now(), legacyMember.id).run();
  if (category.entryType === "pair") await clearLegacyPairLinks(env, category.id, [user.id, reg.userId]);
  await recalcCompetitiveEntry(env, reg.entryId);
  return json({ ok: true });
}

async function removeCancelledRegistrationFromCompetitiveProfile(env: Env, reg: RegistrationRow, category: CategoryRow) {
  if (category.entryType === "team") return;
  const linked = await env.HUAU_DB.prepare(
    `SELECT p.id as profileId,p.organization_person_id as personId
       FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
      WHERE p.tournament_id=? AND op.user_id=? LIMIT 1`,
  ).bind(reg.tournamentId,reg.userId).first<{ profileId: string; personId: string }>();
  if (!linked) return;
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE tournament_player_categories SET partner_profile_id=NULL,updated_at=? WHERE category_id=? AND partner_profile_id=?`).bind(stamp,category.id,linked.profileId),
    env.HUAU_DB.prepare(`DELETE FROM tournament_player_categories WHERE player_profile_id=? AND category_id=?`).bind(linked.profileId,category.id),
  ]);
  if (!category.structureLocked) {
    await env.HUAU_DB.prepare(
      `DELETE FROM tournament_entries
        WHERE category_id=? AND source_kind IN ('legacy_player','legacy_pair') AND id IN (
          SELECT em.entry_id FROM entry_members em WHERE em.organization_person_id=?
        )`,
    ).bind(category.id,linked.personId).run();
  }
}

async function cancelRegistrationInternal(env: Env, registrationId: string, userId: string, force = false) {
  const reg = await registrationById(env, registrationId);
  if (!reg || (!force && reg.userId !== userId)) return;
  const category = await categoryById(env, reg.categoryId);
  if (reg.entryId && category) {
    if (category.entryType === "pair") await detachPairEntry(env, reg.entryId, category.id);
    else if (category.entryType === "team") {
      const entry = await env.HUAU_DB.prepare(`SELECT captain_user_id as captainUserId FROM tournament_entries WHERE id=?`).bind(reg.entryId).first<{ captainUserId: string | null }>();
      if (entry?.captainUserId === reg.userId) await dissolveTeamEntry(env, reg.entryId);
      else await leaveTeamMember(env, reg, reg.userId);
    } else {
      await env.HUAU_DB.batch([
        env.HUAU_DB.prepare(`UPDATE tournament_entries SET status='withdrawn',waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(now(), reg.entryId),
        env.HUAU_DB.prepare(`UPDATE entry_members SET status='removed',updated_at=? WHERE entry_id=?`).bind(now(), reg.entryId),
      ]);
    }
  }
  if (category) await removeCancelledRegistrationFromCompetitiveProfile(env, reg, category);
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET status='cancelled',entry_id=NULL,covered_by_registration_id=NULL,waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(stamp, registrationId),
    env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE status='pending' AND (inviter_registration_id=? OR invitee_registration_id=?)`).bind(stamp, registrationId, registrationId),
  ]);
  if (reg.waitlistPosition) await compactWaitlist(env, reg.categoryId);
}

async function cancelOrRequestRegistration(env: Env, reg: RegistrationRow, requestedByUserId: string, reason: string | null) {
  if (["cancelled", "rejected"].includes(reg.status)) return { outcome: "already_cancelled" as const };
  const netPaid = Math.max(0, reg.paidAmountMinor - reg.refundedAmountMinor);
  if (netPaid > 0) {
    const existing = await env.HUAU_DB.prepare(
      `SELECT id FROM registration_cancellation_requests WHERE registration_id=? AND status='pending' LIMIT 1`,
    ).bind(reg.id).first<{ id: string }>();
    if (existing) return { outcome: "already_pending" as const, requestId: existing.id };
    const requestId = uuid();
    const stamp = now();
    await env.HUAU_DB.prepare(
      `INSERT INTO registration_cancellation_requests (id,registration_id,tournament_id,requested_by_user_id,status,reason,net_paid_minor,refund_amount_minor,admin_note,reviewed_by_user_id,reviewed_at,created_at,updated_at)
       VALUES (?,?,?,?,'pending',?,?,0,NULL,NULL,NULL,?,?)`,
    ).bind(requestId, reg.id, reg.tournamentId, requestedByUserId, reason, netPaid, stamp, stamp).run();
    return { outcome: "requested" as const, requestId };
  }
  await cancelRegistrationInternal(env, reg.id, reg.userId);
  return { outcome: "cancelled" as const };
}

async function cancelRegistration(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const reg = await registrationById(env, registrationId);
  if (!reg) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  if (reg.userId !== user.id) return json({ ok: false, code: "FORBIDDEN" }, { status: 403 });
  let body: { reason?: string } = {};
  try { body = await readJson<{ reason?: string }>(request); } catch { body = {}; }
  const result = await cancelOrRequestRegistration(env, reg, user.id, body.reason?.trim() || null);
  return json({
    ok: true,
    cancellationRequested: result.outcome === "requested" || result.outcome === "already_pending",
    requestId: "requestId" in result ? result.requestId : undefined,
  });
}

async function cancelAllTournamentRegistrations(tournamentId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const tournament = await env.HUAU_DB.prepare(`SELECT id FROM tournaments WHERE id=?`).bind(tournamentId).first<{ id: string }>();
  if (!tournament) return json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 });
  let body: { reason?: string } = {};
  try { body = await readJson<{ reason?: string }>(request); } catch { body = {}; }
  const rows = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_registrations WHERE tournament_id=? AND user_id=? AND status NOT IN ('cancelled','rejected') ORDER BY registration_number`,
  ).bind(tournamentId, user.id).all<{ id: string }>();
  let cancelledNow = 0;
  let requestsCreated = 0;
  let requestsAlreadyPending = 0;
  for (const row of rows.results) {
    const reg = await registrationById(env, row.id);
    if (!reg) continue;
    const result = await cancelOrRequestRegistration(env, reg, user.id, body.reason?.trim() || null);
    if (result.outcome === "cancelled") cancelledNow += 1;
    else if (result.outcome === "requested") requestsCreated += 1;
    else if (result.outcome === "already_pending") requestsAlreadyPending += 1;
  }
  return json({ ok: true, total: rows.results.length, cancelledNow, requestsCreated, requestsAlreadyPending });
}

async function cancellationPaymentTargets(env: Env, reg: RegistrationRow) {
  const registrationIds = [reg.id];
  const manualProfileIds: string[] = [];
  if (reg.entryId) {
    const rows = await env.HUAU_DB.prepare(`SELECT id FROM tournament_registrations WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`).bind(reg.entryId).all<{id:string}>();
    registrationIds.push(...rows.results.map(row => row.id));
    const profiles = await env.HUAU_DB.prepare(
      `SELECT DISTINCT p.id FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
       JOIN entry_members em ON em.organization_person_id=op.id
       JOIN tournament_entries e ON e.id=em.entry_id
       WHERE p.tournament_id=? AND e.id=? AND e.team_payment_mode='team_full' AND op.user_id IS NULL AND em.status IN ('accepted','manual')`,
    ).bind(reg.tournamentId,reg.entryId).all<{id:string}>();
    manualProfileIds.push(...profiles.results.map(row => row.id));
  }
  return { registrationIds:[...new Set(registrationIds)], manualProfileIds };
}

export async function cancelRegistrationForPaymentAdmin(env: Env, registrationId: string) {
  const reg = await registrationById(env, registrationId);
  if (!reg) throw new Error("REGISTRATION_NOT_FOUND");
  const targets = await cancellationPaymentTargets(env,reg);
  await cancelRegistrationInternal(env, registrationId, reg.userId, true);
  return targets;
}

type RegistrationViewerRow = {
  id: string;
  userId?: string | null;
  registrationNumber: number;
  status: string;
  participantCount: number;
  finalAmountMinor: number;
  currency: string | null;
  waitlistPosition: number | null;
  tournamentId: string;
  tournamentName: string;
  slug: string;
  categoryId: string;
  categoryName: string;
  entryType: "individual" | "pair" | "team";
  entryName: string | null;
  entryId: string | null;
  isOwner: number;
  viewerRole: string | null;
  coveredByRegistrationId: string | null;
  teamPaymentMode: TeamPaymentMode | null;
  formatKind: string | null;
  formatConfigJson: string | null;
  explanationSchemaVersion: number | null;
  createdAt: number;
};

type RegistrationMemberView = { personId: string; name: string; email: string | null; memberRole: string; status: string; userId: string | null };
type OutgoingInvitationView = { id: string; targetRegistrationId: string; targetName: string; status: string; expiresAt: number };

type BulkRegistrationMemberView = RegistrationMemberView & { entryId: string };
type BulkOutgoingInvitationView = OutgoingInvitationView & { inviterRegistrationId: string };
type BulkEntryCaptainView = { entryId: string; captainUserId: string | null };
type BulkCancellationView = { registrationId: string; id: string; reason: string | null; netPaidMinor: number; createdAt: number };
type BulkTeamPricingView = { tournamentId: string; teamFullFeeMinor: number | null };

const uniqueStrings = (values: Array<string | null | undefined>) => [...new Set(values.filter((value): value is string => Boolean(value)))];
const chunksOf = <T,>(values: T[], size = 80) => Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(",");

async function registrationDetailsBulk(env: Env, rows: RegistrationViewerRow[]) {
  if (!rows.length) return [];

  const entryIds = uniqueStrings(rows.map((row) => row.entryId));
  const registrationIds = uniqueStrings(rows.map((row) => row.id));
  const ownerRegistrationIds = uniqueStrings(rows.filter((row) => row.isOwner === 1).map((row) => row.id));
  const teamTournamentIds = uniqueStrings(rows.filter((row) => row.entryType === "team").map((row) => row.tournamentId));

  const [memberBatches, outgoingBatches, captainBatches, cancellationBatches, pricingBatches] = await Promise.all([
    Promise.all(chunksOf(entryIds).map((ids) =>
      env.HUAU_DB.prepare(
        `SELECT em.entry_id as entryId,op.id as personId,TRIM(op.first_name||' '||op.last_name) as name,op.email,
                em.member_role as memberRole,em.status,op.user_id as userId
           FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id
          WHERE em.entry_id IN (${placeholders(ids.length)}) AND em.status IN ('accepted','manual')
          ORDER BY em.entry_id,em.created_at`,
      ).bind(...ids).all<BulkRegistrationMemberView>(),
    )),
    Promise.all(chunksOf(registrationIds).map((ids) =>
      env.HUAU_DB.prepare(
        `SELECT rmi.inviter_registration_id as inviterRegistrationId,rmi.id,
                rmi.invitee_registration_id as targetRegistrationId,u.name as targetName,rmi.status,rmi.expires_at as expiresAt
           FROM registration_match_invitations rmi
           JOIN tournament_registrations tr ON tr.id=rmi.invitee_registration_id
           JOIN user u ON u.id=tr.user_id
          WHERE rmi.inviter_registration_id IN (${placeholders(ids.length)}) AND rmi.status='pending'
          ORDER BY rmi.inviter_registration_id,rmi.created_at`,
      ).bind(...ids).all<BulkOutgoingInvitationView>(),
    )),
    Promise.all(chunksOf(entryIds).map((ids) =>
      env.HUAU_DB.prepare(
        `SELECT id as entryId,captain_user_id as captainUserId
           FROM tournament_entries
          WHERE id IN (${placeholders(ids.length)})`,
      ).bind(...ids).all<BulkEntryCaptainView>(),
    )),
    Promise.all(chunksOf(ownerRegistrationIds).map((ids) =>
      env.HUAU_DB.prepare(
        `SELECT registration_id as registrationId,id,reason,net_paid_minor as netPaidMinor,created_at as createdAt
           FROM registration_cancellation_requests
          WHERE registration_id IN (${placeholders(ids.length)}) AND status='pending'
          ORDER BY registration_id,created_at DESC`,
      ).bind(...ids).all<BulkCancellationView>(),
    )),
    Promise.all(chunksOf(teamTournamentIds).map((ids) =>
      env.HUAU_DB.prepare(
        `SELECT tournament_id as tournamentId,team_full_fee_minor as teamFullFeeMinor
           FROM tournament_settings
          WHERE tournament_id IN (${placeholders(ids.length)})`,
      ).bind(...ids).all<BulkTeamPricingView>(),
    )),
  ]);

  const membersByEntry = new Map<string, RegistrationMemberView[]>();
  for (const member of memberBatches.flatMap((batch) => batch.results)) {
    const list = membersByEntry.get(member.entryId) ?? [];
    list.push(member);
    membersByEntry.set(member.entryId, list);
  }

  const outgoingByRegistration = new Map<string, OutgoingInvitationView[]>();
  for (const invitation of outgoingBatches.flatMap((batch) => batch.results)) {
    const list = outgoingByRegistration.get(invitation.inviterRegistrationId) ?? [];
    list.push(invitation);
    outgoingByRegistration.set(invitation.inviterRegistrationId, list);
  }

  const captainByEntry = new Map(
    captainBatches.flatMap((batch) => batch.results).map((entry) => [entry.entryId, entry.captainUserId] as const),
  );

  const cancellationByRegistration = new Map<string, Omit<BulkCancellationView, "registrationId">>();
  for (const cancellation of cancellationBatches.flatMap((batch) => batch.results)) {
    if (!cancellationByRegistration.has(cancellation.registrationId)) {
      const { registrationId: _registrationId, ...request } = cancellation;
      void _registrationId;
      cancellationByRegistration.set(cancellation.registrationId, request);
    }
  }

  const teamFullFeeByTournament = new Map(
    pricingBatches.flatMap((batch) => batch.results).map((pricing) => [pricing.tournamentId, pricing.teamFullFeeMinor] as const),
  );

  return rows.map((row) => {
    const members = row.entryId ? membersByEntry.get(row.entryId) ?? [] : [];
    const outgoing = outgoingByRegistration.get(row.id) ?? [];
    const captainUserId = row.entryId ? captainByEntry.get(row.entryId) ?? null : null;
    let roster: { min: number | null; max: number | null } = { min: null, max: null };
    if (row.entryType === "team" && row.formatKind === "team" && row.formatConfigJson) {
      try {
        const format = parseTeamFormat(JSON.parse(row.formatConfigJson) as unknown);
        roster = { min: format.roster.min, max: format.roster.max };
      } catch {
        roster = { min: null, max: null };
      }
    }
    const groupingState = row.entryType === "individual"
      ? "ready"
      : row.entryType === "pair"
        ? row.entryId && members.length >= 2 ? "paired" : "free"
        : !row.entryId
          ? "free"
          : row.viewerRole === "captain" && captainUserId
            ? "captain"
            : "member";
    const { formatConfigJson, ...baseRow } = row;
    return {
      ...baseRow,
      formatConfig: parseJsonOrNull(formatConfigJson),
      groupingState,
      members,
      outgoingInvitations: outgoing,
      rosterMin: roster.min,
      rosterMax: roster.max,
      teamFullFeeMinor: row.entryType === "team" ? teamFullFeeByTournament.get(row.tournamentId) ?? null : null,
      canSearch: row.isOwner === 1 && row.entryType === "pair"
        ? !row.entryId
        : row.isOwner === 1 && row.entryType === "team"
          ? Boolean(row.entryId && captainUserId)
          : false,
      covered: Boolean(row.coveredByRegistrationId),
      pendingCancellationRequest: cancellationByRegistration.get(row.id) ?? null,
    };
  });
}

async function myRegistrations(request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  const own = await env.HUAU_DB.prepare(
    `SELECT tr.id,tr.registration_number as registrationNumber,tr.status,tr.participant_count as participantCount,tr.final_amount_minor as finalAmountMinor,tr.currency,
            tr.waitlist_position as waitlistPosition,tr.created_at as createdAt,tr.covered_by_registration_id as coveredByRegistrationId,
            t.id as tournamentId,t.name as tournamentName,t.slug,tc.id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
            e.display_name as entryName,tr.entry_id as entryId,1 as isOwner,
            (SELECT em.member_role FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id WHERE em.entry_id=tr.entry_id AND op.user_id=? AND em.status IN ('accepted','manual') LIMIT 1) as viewerRole,
            e.team_payment_mode as teamPaymentMode,fv.format_kind as formatKind,fv.config_json as formatConfigJson,fv.explanation_schema_version as explanationSchemaVersion
       FROM tournament_registrations tr JOIN tournaments t ON t.id=tr.tournament_id JOIN tournament_categories tc ON tc.id=tr.category_id
       LEFT JOIN tournament_entries e ON e.id=tr.entry_id LEFT JOIN competition_format_versions fv ON fv.id=tc.format_version_id
      WHERE tr.user_id=? ORDER BY tr.created_at DESC`,
  ).bind(user.id, user.id).all<RegistrationViewerRow>();

  const legacy = await env.HUAU_DB.prepare(
    `SELECT tr.id,tr.registration_number as registrationNumber,tr.status,tr.participant_count as participantCount,tr.final_amount_minor as finalAmountMinor,tr.currency,
            tr.waitlist_position as waitlistPosition,tr.created_at as createdAt,tr.covered_by_registration_id as coveredByRegistrationId,
            t.id as tournamentId,t.name as tournamentName,t.slug,tc.id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
            e.display_name as entryName,tr.entry_id as entryId,0 as isOwner,
            em.member_role as viewerRole,e.team_payment_mode as teamPaymentMode,
            fv.format_kind as formatKind,fv.config_json as formatConfigJson,fv.explanation_schema_version as explanationSchemaVersion
       FROM tournament_registrations tr JOIN tournaments t ON t.id=tr.tournament_id JOIN tournament_categories tc ON tc.id=tr.category_id
       JOIN tournament_entries e ON e.id=tr.entry_id JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
       JOIN organization_people op ON op.id=em.organization_person_id LEFT JOIN competition_format_versions fv ON fv.id=tc.format_version_id
      WHERE op.user_id=? AND tr.user_id<>? AND NOT EXISTS (
        SELECT 1 FROM tournament_registrations mine WHERE mine.user_id=? AND mine.category_id=tr.category_id AND mine.status NOT IN ('cancelled','rejected')
      ) ORDER BY tr.created_at DESC`,
  ).bind(user.id, user.id, user.id).all<RegistrationViewerRow>();

  const rows = [...own.results, ...legacy.results].sort((a, b) => b.createdAt - a.createdAt);
  const detailed = await registrationDetailsBulk(env, rows);
  const invitations = await env.HUAU_DB.prepare(
    `SELECT rmi.id,rmi.kind,rmi.expires_at as expiresAt,rmi.inviter_registration_id as inviterRegistrationId,
            t.name as tournamentName,t.slug,tc.name as categoryName,tc.entry_type as entryType,tc.competition_gender as competitionGender,
            tc.min_age as minAge,tc.max_age as maxAge,u.name as inviterName,e.display_name as teamName
       FROM registration_match_invitations rmi
       JOIN tournaments t ON t.id=rmi.tournament_id JOIN tournament_categories tc ON tc.id=rmi.category_id
       JOIN user u ON u.id=rmi.inviter_user_id LEFT JOIN tournament_entries e ON e.id=rmi.team_entry_id
      WHERE rmi.invitee_user_id=? AND rmi.status='pending' ORDER BY rmi.created_at DESC`,
  ).bind(user.id).all();
  const profile = await profileForUser(env, user.id);
  return json({ ok: true, profile: profile ?? null, registrations: detailed, invitations: invitations.results });
}

async function adminAccess(tournamentId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return { response: json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 }) };
  const tournament = await tournamentById(env, tournamentId);
  if (!tournament) return { response: json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 }) };
  if (!(await access.isOrgAdmin(user.id, tournament.organizerOrganizationId, env, request))) return { response: json({ ok: false, code: "FORBIDDEN" }, { status: 403 }) };
  return { user, tournament };
}

/** Only an existing, linked registration can inherit its own audited exception. */
async function hasRegistrationDuprException(env: Env, categoryId: string, userId: string) {
  const row = await env.HUAU_DB.prepare(
    `SELECT 1 AS allowed FROM tournament_registrations tr JOIN critical_audit_events a
       ON a.tournament_id=tr.tournament_id AND a.entity_id=tr.id AND a.entity_type='registration'
       AND a.action='admin_registration_dupr_exception'
      WHERE tr.category_id=? AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected') LIMIT 1`,
  ).bind(categoryId, userId).first<{ allowed: number }>();
  return Boolean(row);
}

export async function syncAdministrativeUserPayment(env: Env, tournamentId: string, userId: string, access: AccessHelpers): Promise<boolean> {
  if (!access.refreshOrganizerCourtesyOrder) return false;
  try {
    // Never rewrite an open user order already involved in an attempted payment.
    const blocked = await env.HUAU_DB.prepare(
      `SELECT 1 AS blocked FROM payment_orders po WHERE po.tournament_id=? AND po.payer_user_id=?
         AND po.status IN ('draft','awaiting_payment') AND (po.amount_paid_minor<>0 OR po.amount_refunded_minor<>0
         OR EXISTS (SELECT 1 FROM payment_attempts a WHERE a.order_id=po.id AND a.status NOT IN ('cancelled','rejected'))
         OR EXISTS (SELECT 1 FROM payment_refunds f WHERE f.order_id=po.id)) LIMIT 1`,
    ).bind(tournamentId,userId).first();
    if (blocked) return false;
    // A conflicting manual charge must not be duplicated in the user order.
    const overlap = await env.HUAU_DB.prepare(
      `SELECT 1 AS blocked FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id
       JOIN tournament_player_profiles p ON p.id=i.player_profile_id JOIN organization_people op ON op.id=p.organization_person_id
       JOIN tournament_registrations tr ON tr.user_id=op.user_id AND tr.tournament_id=p.tournament_id AND tr.category_id=i.category_id
       WHERE p.tournament_id=? AND op.user_id=? AND po.status<>'cancelled'
         AND tr.status NOT IN ('cancelled','rejected') LIMIT 1`,
    ).bind(tournamentId,userId).first();
    if (overlap) return false;
    await access.refreshOrganizerCourtesyOrder(env,tournamentId,userId);
    return true;
  } catch (error) {
    console.error("Administrative registration payment reconciliation deferred", error);
    return false;
  }
}

async function adminRegisterLinkedPlayer(tournamentId: string, request: Request, env: Env, access: AccessHelpers): Promise<Response> {
  const allowed = await adminAccess(tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const {user: actor,tournament} = allowed;
  const body = await readJson<{ profileId?: string; categoryId?: string; reason?: string; action?: string }>(request).catch(()=>null);
  const fail = (code: string, status = 409) => json({ok:false,code},{status});
  if (!body || typeof body.profileId!=="string" || !body.profileId) return fail("INVALID_BODY",400);
  const profileId = body.profileId;
  const player = await env.HUAU_DB.prepare(
    `SELECT p.id,p.display_name as name,p.organization_person_id as personId,p.player_status as playerStatus,op.user_id as userId
       FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
      WHERE p.id=? AND p.tournament_id=? AND op.organization_id=? AND op.user_id IS NOT NULL`,
  ).bind(profileId,tournamentId,tournament.organizerOrganizationId).first<{id:string;name:string;personId:string;playerStatus:string;userId:string}>();
  if (!player) return fail("LINKED_PLAYER_NOT_FOUND",404);
  if (body.action==="sync_payment") {
    const synced = await syncAdministrativeUserPayment(env,tournamentId,player.userId,access);
    return json({ok:true,paymentSyncPending:!synced});
  }
  if (typeof body.categoryId!=="string" || !body.categoryId) return fail("CATEGORY_NOT_FOUND",404);
  const categoryId = body.categoryId;
  const reason = typeof body.reason==="string" ? body.reason.trim() : "";
  if (reason.length>500) return fail("INVALID_EXCEPTION_REASON",400);
  const category = await categoryById(env,categoryId);
  if (!category || category.tournamentId!==tournamentId || category.entryType==="team") return fail("CATEGORY_NOT_SUPPORTED",404);
  // Retry is idempotent, including after a response/network failure.
  const existing = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_registrations WHERE tournament_id=? AND user_id=? AND category_id=? AND status NOT IN ('cancelled','rejected') LIMIT 1`,
  ).bind(tournamentId,player.userId,categoryId).first<{id:string}>();
  if (existing) {
    const synced = await syncAdministrativeUserPayment(env,tournamentId,player.userId,access);
    return json({ok:true,registrationId:existing.id,alreadyRegistered:true,paymentSyncPending:!synced});
  }
  if (!access.refreshOrganizerCourtesyOrder) return fail("PAYMENT_SERVICE_UNAVAILABLE",503);
  if (player.playerStatus!=="confirmed") return fail("PLAYER_NOT_CONFIRMED");
  if (tournament.status!=="registration_open" || category.registrationStatus==="closed") return fail("REGISTRATION_CLOSED");
  if (tournament.structureLocked || category.structureLocked) return fail("COMPETITION_STRUCTURE_LOCKED");
  const [profile,settings,wildCard,draw,assignment,entries,manualOrders] = await Promise.all([
    profileForUser(env,player.userId),pricingSettingsForTournament(env,tournamentId),hasTournamentWildCard(env,tournamentId,player.userId),
    env.HUAU_DB.prepare(`SELECT 1 FROM tournament_draw_sessions WHERE category_id=? UNION ALL SELECT 1 FROM competitions WHERE category_id=? LIMIT 1`).bind(categoryId,categoryId).first(),
    env.HUAU_DB.prepare(`SELECT 1 FROM tournament_player_categories WHERE category_id=? AND ((player_profile_id=? AND partner_profile_id IS NOT NULL) OR partner_profile_id=?) LIMIT 1`).bind(categoryId,profileId,profileId).first(),
    env.HUAU_DB.prepare(`SELECT e.id,CASE WHEN ${LEGACY_SINGLE_SAFE_SQL} THEN 1 ELSE 0 END as safe FROM tournament_entries e
      JOIN entry_members m ON m.entry_id=e.id AND m.organization_person_id=? AND m.status IN ('accepted','manual')
      WHERE e.category_id=? AND e.status NOT IN ('withdrawn','rejected')`).bind(player.personId,categoryId).all<{id:string;safe:number}>(),
    env.HUAU_DB.prepare(`SELECT DISTINCT po.id,CASE WHEN po.payer_profile_id IS NOT ? OR ${UNSAFE_MANUAL_ORDER_SQL} THEN 1 ELSE 0 END as unsafe FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id
      WHERE i.player_profile_id=? AND i.category_id=? AND po.tournament_id=? AND po.status<>'cancelled'`).bind(profileId,profileId,categoryId,tournamentId).all<{id:string;unsafe:number}>(),
  ]);
  if (draw) return fail("COMPETITION_STRUCTURE_LOCKED");
  if (assignment) return fail("PLAYER_ALREADY_GROUPED");
  if (manualOrders.results.length>1 || manualOrders.results.some(row=>row.unsafe!==0)) return fail("MANUAL_PAYMENT_REVIEW_REQUIRED");
  const manualOrderId=manualOrders.results[0]?.id??null;
  if (!profile) return fail("PROFILE_REQUIRED");
  if (settings.registrationCloseAt && now()>settings.registrationCloseAt) return fail("REGISTRATION_DEADLINE_PASSED");
  const eligibility = evaluateRegistrationEligibility(category,profile,dateFromUnix(tournament.startAt));
  if (!eligibility.eligible) return fail(eligibility.code);
  const [activeCount,pricing] = await Promise.all([
    activeCategoryCountForUser(env,tournamentId,player.userId),effectivePersonalPricing(env,tournamentId,player.userId,category),
  ]);
  if (categoryLimitReached(settings.maxCategoriesPerPlayer,activeCount)) return fail("MAX_CATEGORIES_REACHED");
  const tournamentCode = duprPolicyViolation(settings,profile,wildCard);
  const categoryCode = categoryDuprViolation(category,profile,wildCard);
  const duprCode = tournamentCode ?? categoryCode;
  const exception = duprCode!==null;
  if (exception && (!administrativeDuprOverrideAllowed(duprCode,reason)
       || duprPolicyViolation(settings,profile,true) || categoryDuprViolation(category,profile,true))) return fail(duprCode);
  const adopted = entries.results[0];
  if (entries.results.length && (category.entryType!=="individual" || entries.results.length!==1 || adopted?.safe!==1)) return fail("EXISTING_ENTRY_REVIEW_REQUIRED");
  const adoptedId = adopted?.id ?? null;
  const individual = category.entryType==="individual";
  if (individual && !adoptedId) {
    const decision = capacityDecision({maxEntries:category.maxEntries,occupiedEntries:await categoryOccupied(env,categoryId),registrationStatus:category.registrationStatus});
    // An administrative exception for DUPR is not a capacity override.
    if (decision!=="confirmed_slot") return fail("ADMIN_CAPACITY_REVIEW_REQUIRED");
  }
  const stamp=now(), registrationId=uuid(), entryId=individual?(adoptedId??uuid()):null;
  const amount=pricing.priceMinor, status=amount>0?"awaiting_payment":"confirmed", entryStatus=amount>0?"pending_payment":"confirmed";
  const currency=category.currency??"UYU";
  const statements: D1PreparedStatement[] = [];
  // Insert the registration first (entry_id temporarily NULL within this atomic batch).
  // All subsequent statements depend on its unique id, so a stale preflight is a no-op.
  statements.push(env.HUAU_DB.prepare(
    `INSERT INTO tournament_registrations (id,tournament_id,category_id,entry_id,user_id,registration_number,status,participant_count,price_scope,base_amount_minor,discount_minor,final_amount_minor,currency,waitlist_position,created_at,updated_at,version,covered_by_registration_id,regulations_version_accepted,regulations_accepted_at)
     SELECT ?,?,?,NULL,?,(SELECT COALESCE(MAX(registration_number),0)+1 FROM tournament_registrations WHERE tournament_id=?),?,1,?,?,0,?,?,NULL,?,?,1,NULL,NULL,NULL
      WHERE EXISTS (SELECT 1 FROM tournament_categories c JOIN tournaments t ON t.id=c.tournament_id
         JOIN tournament_settings s ON s.tournament_id=t.id WHERE c.id=? AND t.id=? AND c.structure_locked=0 AND t.structure_locked=0
         AND t.status='registration_open' AND c.registration_status<>'closed' AND (s.registration_close_at IS NULL OR s.registration_close_at>=?)
         AND (SELECT COUNT(DISTINCT category_id) FROM tournament_registrations WHERE tournament_id=t.id AND user_id=? AND status NOT IN ('cancelled','rejected'))=?
         AND (s.max_categories_per_player IS NULL OR (SELECT COUNT(DISTINCT category_id) FROM tournament_registrations WHERE tournament_id=t.id AND user_id=? AND status NOT IN ('cancelled','rejected'))<s.max_categories_per_player)
         AND (c.entry_type<>'individual' OR ? IS NOT NULL OR (c.registration_status='open' AND (c.max_entries IS NULL OR (SELECT COUNT(*) FROM tournament_entries WHERE category_id=c.id AND status NOT IN ('waitlisted','withdrawn','rejected'))<c.max_entries))))
       AND EXISTS (SELECT 1 FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id WHERE p.id=? AND p.tournament_id=? AND p.player_status='confirmed' AND op.user_id=? AND op.id=?)
       AND NOT EXISTS (SELECT 1 FROM tournament_registrations WHERE tournament_id=? AND user_id=? AND category_id=? AND status NOT IN ('cancelled','rejected'))
       AND NOT EXISTS (SELECT 1 FROM tournament_draw_sessions WHERE category_id=?)
       AND NOT EXISTS (SELECT 1 FROM competitions WHERE category_id=?)
       AND NOT EXISTS (SELECT 1 FROM tournament_player_categories WHERE category_id=? AND ((player_profile_id=? AND partner_profile_id IS NOT NULL) OR partner_profile_id=?))
       AND NOT EXISTS (SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.category_id=? AND m.organization_person_id=? AND m.status IN ('accepted','manual') AND e.status NOT IN ('withdrawn','rejected') AND e.id<>COALESCE(?,''))
       AND (? IS NULL OR EXISTS (SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.id=? AND e.category_id=? AND m.organization_person_id=? AND m.status IN ('accepted','manual') AND ${LEGACY_SINGLE_SAFE_SQL}))
       AND NOT EXISTS (SELECT 1 FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id WHERE i.player_profile_id=? AND i.category_id=? AND po.tournament_id=? AND po.status<>'cancelled' AND (po.id<>COALESCE(?,'') OR po.payer_profile_id IS NOT ? OR ${UNSAFE_MANUAL_ORDER_SQL}))
       AND (? IS NULL OR EXISTS (SELECT 1 FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id WHERE i.player_profile_id=? AND i.category_id=? AND po.id=? AND po.status IN ('draft','awaiting_payment')))`,
  ).bind(registrationId,tournamentId,categoryId,player.userId,tournamentId,status,pricing.priceScope,amount,amount,currency,stamp,stamp,
    categoryId,tournamentId,stamp,player.userId,activeCount,player.userId,adoptedId,profileId,tournamentId,player.userId,player.personId,
    tournamentId,player.userId,categoryId,categoryId,categoryId,categoryId,profileId,profileId,categoryId,player.personId,adoptedId,
    adoptedId,adoptedId,categoryId,player.personId,profileId,categoryId,tournamentId,manualOrderId,profileId,manualOrderId,profileId,categoryId,manualOrderId));
  if (individual && entryId) {
    if (adoptedId) {
      statements.push(env.HUAU_DB.prepare(`UPDATE tournament_entries SET source_kind='online_registration',source_key=?,status=?,created_by_admin=1,updated_at=?,version=version+1 WHERE id=? AND EXISTS (SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(registrationId,entryStatus,stamp,entryId,registrationId));
    } else {
      statements.push(env.HUAU_DB.prepare(`INSERT INTO tournament_entries (id,category_id,entry_type,display_name,status,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version) SELECT ?,?,'individual',?,?,?,1,'online_registration',?,?,?,1 WHERE EXISTS (SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(entryId,categoryId,player.name,entryStatus,actor.id,registrationId,stamp,stamp,registrationId));
      statements.push(env.HUAU_DB.prepare(`INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at) SELECT ?,?,?,'player','1','accepted',?,?,?,? WHERE EXISTS (SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(uuid(),entryId,player.personId,player.userId,stamp,stamp,stamp,registrationId));
    }
    statements.push(env.HUAU_DB.prepare(`UPDATE tournament_registrations SET entry_id=? WHERE id=?`).bind(entryId,registrationId));
  }
  statements.push(env.HUAU_DB.prepare(`INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at) SELECT ?,?,NULL,?,? WHERE EXISTS (SELECT 1 FROM tournament_registrations WHERE id=?) ON CONFLICT(player_profile_id,category_id) DO NOTHING`).bind(profileId,categoryId,stamp,stamp,registrationId));
  // Move only the untouched unpaid manual line(s), not other categories or proofs.
  // Update order totals before deleting the old line, all inside the same D1 batch.
  if (manualOrderId) {
    statements.push(env.HUAU_DB.prepare(`UPDATE payment_orders SET subtotal_minor=subtotal_minor-(SELECT COALESCE(SUM(i.amount_minor),0) FROM payment_order_items i WHERE i.order_id=payment_orders.id AND i.player_profile_id=? AND i.category_id=?),total_amount_minor=total_amount_minor-(SELECT COALESCE(SUM(i.amount_minor),0) FROM payment_order_items i WHERE i.order_id=payment_orders.id AND i.player_profile_id=? AND i.category_id=?),updated_at=?,version=version+1 WHERE id=? AND EXISTS(SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(profileId,categoryId,profileId,categoryId,stamp,manualOrderId,registrationId));
    statements.push(env.HUAU_DB.prepare(`DELETE FROM payment_order_items WHERE player_profile_id=? AND category_id=? AND order_id=? AND EXISTS(SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(profileId,categoryId,manualOrderId,registrationId));
    statements.push(env.HUAU_DB.prepare(`UPDATE payment_orders SET status='cancelled' WHERE id=? AND total_amount_minor=0 AND NOT EXISTS(SELECT 1 FROM payment_order_items WHERE order_id=?) AND EXISTS(SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(manualOrderId,manualOrderId,registrationId));
  }
  statements.push(env.HUAU_DB.prepare(`INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at) SELECT ?,?,?,?,'user',?,'registration',?,?,?,? WHERE EXISTS(SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(uuid(),tournament.organizerOrganizationId,tournamentId,actor.id,exception?"admin_registration_dupr_exception":"admin_registration_created",registrationId,"Administrative registration for linked account",JSON.stringify({profileId,categoryId,userId:player.userId,reason:exception?reason:null,duprCode,adoptedId,manualOrderId,amountMinor:amount,currency}),stamp,registrationId));
  statements.push(env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM tournament_registrations WHERE id=?)`).bind(stamp,tournamentId,registrationId));
  try {
    const result = await env.HUAU_DB.batch(statements);
    if (Number(result[0]?.meta?.changes??0)!==1) return fail("REGISTRATION_STATE_CHANGED_RETRY");
  } catch (error) {
    console.error("Administrative registration transaction failed",error);
    return fail("ADMIN_REGISTRATION_WRITE_FAILED",503);
  }
  await invalidatePublicParticipantsSnapshot(env,tournamentId);
  const synced=await syncAdministrativeUserPayment(env,tournamentId,player.userId,access);
  return json({ok:true,registrationId,entryId,finalAmountMinor:amount,currency,paymentSyncPending:!synced}, {status:201});
}

/** Platform support correction, scoped to a participant of this tournament. */
async function adminCorrectDuprId(tournamentId: string, request: Request, env: Env, access: AccessHelpers): Promise<Response> {
  const allowed = await adminAccess(tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const { user: actor, tournament } = allowed;
  const fail = (code: string, status = 409) => json({ok:false,code},{status});
  const body = await readJson<{profileId?:string;duprId?:unknown;expectedDuprId?:unknown}>(request).catch(()=>null);
  if (!body || typeof body.profileId!=="string" || !(body.expectedDuprId===null || typeof body.expectedDuprId==="string")) return fail("INVALID_BODY",400);
  const normalized = normalizeAdminDuprId(body.duprId);
  if (!normalized.ok) return fail("INVALID_DUPR_ID",400);
  const next = normalized.value;
  const identity = await env.HUAU_DB.prepare(`SELECT op.user_id as userId,p.dupr_id as duprId FROM tournament_player_profiles p
    JOIN organization_people op ON op.id=p.organization_person_id WHERE p.id=? AND p.tournament_id=? AND op.organization_id=?`)
    .bind(body.profileId,tournamentId,tournament.organizerOrganizationId).first<{userId:string|null;duprId:string|null}>();
  if (!identity) return fail("PLAYER_NOT_FOUND",404);
  if (identity.userId===null) {
    if (identity.duprId!==body.expectedDuprId) return fail("DUPR_ID_CHANGED_REFRESH");
    if (identity.duprId===next) return json({ok:true,duprId:next});
    const eventId=uuid(),stamp=now();
    // The audit INSERT gates the update; D1 executes the batch atomically.
    const result=await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(`INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at)
        SELECT ?,?,?,?,'user','admin_manual_dupr_id_corrected','tournament_player_profile',?,'Manual player DUPR ID corrected',?,?
        WHERE EXISTS (SELECT 1 FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
          WHERE p.id=? AND p.tournament_id=? AND op.organization_id=? AND op.user_id IS NULL AND p.dupr_id IS ?)
        AND (? IS NULL OR NOT EXISTS (${MANUAL_DUPR_CONFLICT_SQL}))`)
        .bind(eventId,tournament.organizerOrganizationId,tournamentId,actor.id,body.profileId,JSON.stringify({previous:identity.duprId,next}),stamp,body.profileId,tournamentId,tournament.organizerOrganizationId,identity.duprId,next,tournamentId,body.profileId,next,tournamentId,next),
      env.HUAU_DB.prepare(`UPDATE tournament_player_profiles SET dupr_id=?,updated_at=?,version=version+1 WHERE id=? AND dupr_id IS ? AND EXISTS (SELECT 1 FROM critical_audit_events WHERE id=?)`)
        .bind(next,stamp,body.profileId,identity.duprId,eventId),
    ]);
    if (Number(result[0]?.meta?.changes??0)!==1) return fail("DUPR_ID_IN_USE_OR_CHANGED");
    return json({ok:true,duprId:next});
  }
  if (!access.isPlatformAdmin || !(await access.isPlatformAdmin(actor.id,actor.email,env))) return fail("PLATFORM_ADMIN_REQUIRED",403);
  const player = await env.HUAU_DB.prepare(`SELECT up.user_id as userId,up.dupr_id as duprId FROM tournament_player_profiles p
    JOIN organization_people op ON op.id=p.organization_person_id JOIN user_profiles up ON up.user_id=op.user_id
    WHERE p.id=? AND p.tournament_id=? AND op.organization_id=?`).bind(body.profileId,tournamentId,tournament.organizerOrganizationId).first<{userId:string;duprId:string|null}>();
  if (!player) return fail("LINKED_ACCOUNT_PROFILE_REQUIRED",404);
  if (player.duprId!==body.expectedDuprId) return fail("DUPR_ID_CHANGED_REFRESH");
  if (player.duprId===next) return json({ok:true,duprId:next});
  const eventId=uuid(), stamp=now();
  const results=await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at)
      SELECT ?,?,?,?,'platform_admin','admin_dupr_id_corrected','user_profile',?,'DUPR ID corrected by platform administrator',?,?
      WHERE EXISTS (SELECT 1 FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id JOIN user_profiles up ON up.user_id=op.user_id
        WHERE p.id=? AND p.tournament_id=? AND op.organization_id=? AND up.user_id=? AND up.dupr_id IS ?)
      AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM user_profiles up WHERE up.user_id<>? AND UPPER(TRIM(up.dupr_id))=UPPER(?)))
      AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM tournament_player_profiles m JOIN organization_people mop ON mop.id=m.organization_person_id
        WHERE mop.user_id IS NULL AND UPPER(TRIM(m.dupr_id))=UPPER(?) AND (EXISTS (SELECT 1 FROM tournament_player_profiles linked JOIN organization_people lop ON lop.id=linked.organization_person_id WHERE linked.tournament_id=m.tournament_id AND lop.user_id=?) OR EXISTS (SELECT 1 FROM tournament_registrations tr WHERE tr.tournament_id=m.tournament_id AND tr.user_id=? AND tr.status NOT IN ('cancelled','rejected')))))`)
      .bind(eventId,tournament.organizerOrganizationId,tournamentId,actor.id,player.userId,JSON.stringify({profileId:body.profileId,previous:player.duprId,next}),stamp,body.profileId,tournamentId,tournament.organizerOrganizationId,player.userId,player.duprId,next,player.userId,next,next,next,player.userId,player.userId),
    env.HUAU_DB.prepare(`UPDATE user_profiles SET dupr_id=?,updated_at=? WHERE user_id=? AND dupr_id IS ? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(next,stamp,player.userId,player.duprId,eventId),
  ]);
  if (Number(results[0]?.meta?.changes??0)!==1) return fail("DUPR_ID_IN_USE_OR_CHANGED");
  // This is account identity, not a competitive structure mutation. Do not run payment sync or regenerate entries.
  return json({ok:true,duprId:next});
}

/** Add one category without rewriting existing player assignments or pairs.
 * The audit row is the atomic gate; payment reconciliation is a separate request. */
export async function adminAddManualCategory(tournamentId: string, request: Request, env: Env, access: AccessHelpers): Promise<Response> {
  const allowed = await adminAccess(tournamentId,request,env,access);
  if ("response" in allowed) return allowed.response;
  const {user:actor,tournament} = allowed;
  const fail = (code:string,status=409) => json({ok:false,code},{status});
  const body = await readJson<{profileId?:string;categoryId?:string;reason?:string}>(request).catch(()=>null);
  if (!body || typeof body.profileId!=="string" || !body.profileId || typeof body.categoryId!=="string" || !body.categoryId) return fail("INVALID_BODY",400);
  const {profileId,categoryId} = body;
  const reason = typeof body.reason==="string" ? body.reason.trim() : "";
  if (reason.length>500) return fail("INVALID_EXCEPTION_REASON",400);
  const player = await env.HUAU_DB.prepare(`SELECT p.id,p.display_name as name,p.organization_person_id as personId,p.player_status as playerStatus,
      p.manual_age as age,p.dupr_singles as duprSingles,p.dupr_doubles as duprDoubles,p.dupr_id as duprId,p.version,
      COALESCE(op.sport_gender,'unspecified') as sportGender
    FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
    WHERE p.id=? AND p.tournament_id=? AND op.organization_id=? AND op.user_id IS NULL`)
    .bind(profileId,tournamentId,tournament.organizerOrganizationId).first<{id:string;name:string;personId:string;playerStatus:string;age:number|null;duprSingles:number;duprDoubles:number;duprId:string|null;version:number;sportGender:string}>();
  if (!player) return fail("MANUAL_PLAYER_NOT_FOUND",404);
  const category = await categoryById(env,categoryId);
  if (!category || category.tournamentId!==tournamentId || category.entryType==="team") return fail("CATEGORY_NOT_SUPPORTED",404);
  const settings = await pricingSettingsForTournament(env,tournamentId);
  const paymentSyncTargets = {registrationIds:[],manualProfileIds:[profileId]};
  // An already represented base-only package can absorb a free additional category
  // without moving its original charge, replacing line items or touching evidence.
  const stableOrder = settings.paymentType==="base_plus_extra" && (settings.extraCategoryFeeMinor??0)===0
    && (settings.baseFeeMinor??0)>0 && category.priceMinor===null ? await env.HUAU_DB.prepare(`
      SELECT po.id,po.version FROM payment_orders po JOIN payment_order_items i ON i.order_id=po.id
      JOIN tournament_player_categories pc ON pc.player_profile_id=i.player_profile_id AND pc.category_id=i.category_id
      WHERE po.tournament_id=? AND po.payer_kind='manual_profile' AND po.payer_profile_id=? AND i.player_profile_id=?
      AND po.status IN ('draft','awaiting_payment','pending_review','paid') AND po.total_amount_minor=? AND po.subtotal_minor=po.total_amount_minor
      AND po.discount_minor=0 AND po.amount_refunded_minor=0 AND i.amount_minor=po.total_amount_minor AND i.registration_id IS NULL
      AND ((po.status='paid' AND po.amount_paid_minor=po.total_amount_minor) OR (po.status<>'paid' AND po.amount_paid_minor=0))
      AND (? IS NULL OR po.currency=?)
      AND NOT EXISTS(SELECT 1 FROM payment_refunds WHERE order_id=po.id)
      AND (SELECT COUNT(*) FROM payment_order_items WHERE order_id=po.id)=1
      AND (SELECT COUNT(*) FROM payment_orders WHERE tournament_id=po.tournament_id AND payer_profile_id=po.payer_profile_id AND status<>'cancelled')=1
      AND NOT EXISTS(SELECT 1 FROM tournament_player_categories a JOIN tournament_categories c ON c.id=a.category_id WHERE a.player_profile_id=? AND (c.price_minor IS NOT NULL OR c.entry_type='team'))
      AND NOT EXISTS(SELECT 1 FROM payment_order_items x JOIN payment_orders o ON o.id=x.order_id WHERE x.player_profile_id=? AND o.tournament_id=po.tournament_id AND o.id<>po.id AND o.status<>'cancelled')
      LIMIT 1`).bind(tournamentId,profileId,profileId,settings.baseFeeMinor,category.currency,category.currency,profileId,profileId).first<{id:string;version:number}>() : null;
  const stablePackage = Boolean(stableOrder);
  const paymentResult = stablePackage ? {} : {paymentSyncTargets};
  const assigned = await env.HUAU_DB.prepare(`SELECT 1 FROM tournament_player_categories WHERE player_profile_id=? AND category_id=?`).bind(profileId,categoryId).first();
  if (assigned) return json({ok:true,alreadyRegistered:true,...paymentResult});
  if (player.playerStatus!=="confirmed") return fail("PLAYER_NOT_CONFIRMED");
  if (tournament.status!=="registration_open" || category.registrationStatus==="closed") return fail("REGISTRATION_CLOSED");
  if (tournament.structureLocked || category.structureLocked || category.formatVersionId) return fail("COMPETITION_STRUCTURE_LOCKED");
  if (settings.registrationCloseAt && now()>settings.registrationCloseAt) return fail("REGISTRATION_DEADLINE_PASSED");
  if (category.registrationStatus!=="open") return fail("ADMIN_CAPACITY_REVIEW_REQUIRED");
  if ((category.minAge!==null || category.maxAge!==null) && (player.age===null || !Number.isInteger(player.age))) return fail("MANUAL_AGE_REQUIRED");
  if (player.age!==null && ((category.minAge!==null && player.age<category.minAge) || (category.maxAge!==null && player.age>category.maxAge))) return fail("AGE_NOT_ELIGIBLE");
  if ((category.competitionGender==="male" || category.competitionGender==="female") && player.sportGender!==category.competitionGender) return fail("GENDER_NOT_ELIGIBLE");
  if (category.competitionGender==="mixed" && !["male","female"].includes(player.sportGender)) return fail("GENDER_NOT_ELIGIBLE");
  const duprCode = tournamentDuprViolation(settings,player) ?? categoryDuprViolation(category,player);
  if (duprCode && (!administrativeDuprOverrideAllowed(duprCode,reason) || tournamentDuprViolation(settings,player,true) || categoryDuprViolation(category,player,true))) return fail(duprCode);
  const individual = category.entryType==="individual";
  const [count,draw,entry,occupied] = await Promise.all([
    env.HUAU_DB.prepare(`SELECT COUNT(*) as count FROM tournament_player_categories WHERE player_profile_id=?`).bind(profileId).first<{count:number}>(),
    env.HUAU_DB.prepare(`SELECT 1 FROM tournament_draw_sessions WHERE category_id=? UNION ALL SELECT 1 FROM competitions WHERE category_id=? LIMIT 1`).bind(categoryId,categoryId).first(),
    env.HUAU_DB.prepare(`SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.category_id=? AND e.status NOT IN ('withdrawn','rejected') AND m.organization_person_id=? AND m.status IN ('accepted','manual') LIMIT 1`).bind(categoryId,player.personId).first(),
    category.maxEntries!==null ? categoryOccupied(env,categoryId) : Promise.resolve(0),
  ]);
  if (categoryLimitReached(settings.maxCategoriesPerPlayer,Number(count?.count??0))) return fail("MAX_CATEGORIES_REACHED");
  if (draw) return fail("COMPETITION_STRUCTURE_LOCKED");
  if (entry) return fail("EXISTING_ENTRY_REVIEW_REQUIRED");
  if (category.maxEntries!==null && occupied>=category.maxEntries) return fail("ADMIN_CAPACITY_REVIEW_REQUIRED");
  if (!stablePackage && await env.HUAU_DB.prepare(`SELECT 1 FROM payment_orders po
    WHERE po.tournament_id=? AND po.status<>'cancelled'
    AND (po.payer_profile_id=? OR EXISTS(SELECT 1 FROM payment_order_items i WHERE i.order_id=po.id AND i.player_profile_id=?))
    AND (po.payer_profile_id IS NOT ? OR ${UNSAFE_MANUAL_ORDER_SQL}) LIMIT 1`).bind(tournamentId,profileId,profileId,profileId).first()) return fail("MANUAL_ADDITION_PAYMENT_REVIEW_REQUIRED");
  const eventId=uuid(),entryId=uuid(),stamp=now();
  // Repeat mutable admission checks in the same D1 transaction as the insert.
  // Prior assignments are never deleted; duplicate/concurrent additions cannot pass this gate.
  const gate = env.HUAU_DB.prepare(`INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at)
    SELECT ?,?,?,?,'user',?,'manual_registration',?,'Manual category added',?,?
    FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id
    JOIN tournaments t ON t.id=p.tournament_id JOIN tournament_categories c ON c.tournament_id=t.id
    LEFT JOIN tournament_settings ts ON ts.tournament_id=t.id
    WHERE p.id=? AND t.id=? AND c.id=? AND op.organization_id=t.organizer_organization_id AND op.user_id IS NULL AND p.player_status='confirmed'
      AND p.version=? AND COALESCE(op.sport_gender,'unspecified')=? AND c.entry_type=? AND c.competition_gender IS ? AND c.min_age IS ? AND c.max_age IS ? AND c.dupr_max IS ?
      AND COALESCE(ts.dupr_required,0)=? AND ts.dupr_max IS ? AND COALESCE(ts.allow_no_dupr,0)=?
      AND c.price_minor IS ? AND c.price_scope=? AND c.currency IS ?
      AND COALESCE(ts.payment_type,'free')=? AND ts.base_fee_minor IS ? AND ts.extra_category_fee_minor IS ? AND ts.entry_fee_minor IS ?
      AND t.status='registration_open' AND t.structure_locked=0 AND c.structure_locked=0 AND c.format_version_id IS NULL AND c.registration_status='open'
      AND (ts.registration_close_at IS NULL OR ts.registration_close_at>=?)
      AND (ts.max_categories_per_player IS NULL OR (SELECT COUNT(*) FROM tournament_player_categories WHERE player_profile_id=p.id)<ts.max_categories_per_player)
      AND (SELECT COUNT(*) FROM tournament_player_categories WHERE player_profile_id=p.id)=?
      AND ((? IS NOT NULL AND EXISTS(SELECT 1 FROM payment_orders po WHERE po.id=? AND po.version=? AND po.payer_profile_id=p.id AND po.status IN ('draft','awaiting_payment','pending_review','paid')))
        OR (? IS NULL AND NOT EXISTS(SELECT 1 FROM payment_orders po WHERE po.tournament_id=t.id AND po.status<>'cancelled'
          AND (po.payer_profile_id=p.id OR EXISTS(SELECT 1 FROM payment_order_items i WHERE i.order_id=po.id AND i.player_profile_id=p.id))
          AND (po.payer_profile_id IS NOT p.id OR ${UNSAFE_MANUAL_ORDER_SQL}))))
      AND NOT EXISTS(SELECT 1 FROM tournament_player_categories WHERE player_profile_id=p.id AND category_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM tournament_draw_sessions WHERE category_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM competitions WHERE category_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.category_id=c.id AND m.organization_person_id=p.organization_person_id AND e.status NOT IN ('withdrawn','rejected') AND m.status IN ('accepted','manual'))
      AND (c.max_entries IS NULL OR (SELECT COUNT(*) FROM tournament_entries WHERE category_id=c.id AND status NOT IN ('waitlisted','withdrawn','rejected'))<c.max_entries)`)
    .bind(eventId,tournament.organizerOrganizationId,tournamentId,actor.id,duprCode?"admin_manual_category_dupr_exception":"admin_manual_category_added",profileId,
      JSON.stringify({profileId,categoryId,reason:duprCode?reason:null,duprCode}),stamp,profileId,tournamentId,categoryId,player.version,player.sportGender,category.entryType,category.competitionGender,category.minAge,category.maxAge,category.duprMax??null,settings.duprRequired,settings.duprMax,settings.allowNoDupr,category.priceMinor,category.priceScope,category.currency,settings.paymentType,settings.baseFeeMinor,settings.extraCategoryFeeMinor,settings.entryFeeMinor,stamp,Number(count?.count??0),stableOrder?.id??null,stableOrder?.id??null,stableOrder?.version??null,stableOrder?.id??null);
  const statements:D1PreparedStatement[]=[gate,
    env.HUAU_DB.prepare(`INSERT INTO tournament_player_categories (player_profile_id,category_id,partner_profile_id,created_at,updated_at) SELECT ?,?,NULL,?,? WHERE EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(profileId,categoryId,stamp,stamp,eventId)];
  if (individual) {
    statements.push(env.HUAU_DB.prepare(`INSERT INTO tournament_entries (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version)
      SELECT ?,?,'individual',?,NULL,'confirmed',NULL,?,?,1,'legacy_player',?,?,?,1 WHERE EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(entryId,categoryId,player.name,player.duprSingles,actor.id,profileId,stamp,stamp,eventId));
    statements.push(env.HUAU_DB.prepare(`INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
      SELECT ?,?,?,'captain',NULL,'manual',NULL,?,?,? WHERE EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(uuid(),entryId,player.personId,stamp,stamp,stamp,eventId));
  }
  statements.push(env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(stamp,tournamentId,eventId));
  const results = await env.HUAU_DB.batch(statements);
  if (Number(results[0]?.meta?.changes??0)!==1) return fail("MANUAL_CATEGORY_CHANGED_REFRESH");
  await invalidatePublicParticipantsSnapshot(env,tournamentId);
  return json({ok:true,...paymentResult},{status:201});
}

/** Cancel one ungrouped manual category, retaining the person and audit history.
 * Deliberately refuse any payment history or ambiguous base-package repricing. */
async function adminCancelManualCategory(tournamentId: string, request: Request, env: Env, access: AccessHelpers): Promise<Response> {
  const allowed=await adminAccess(tournamentId,request,env,access);
  if ("response" in allowed) return allowed.response;
  const {user:actor,tournament}=allowed;
  const fail=(code:string,status=409)=>json({ok:false,code},{status});
  const body=await readJson<{profileId?:string;categoryId?:string}>(request).catch(()=>null);
  if (!body || typeof body.profileId!=="string" || typeof body.categoryId!=="string") return fail("INVALID_BODY",400);
  const {profileId,categoryId}=body;
  const player=await env.HUAU_DB.prepare(`SELECT p.display_name as name,p.organization_person_id as personId,c.name as categoryName,c.entry_type as entryType,c.currency
    FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id JOIN tournament_player_categories pc ON pc.player_profile_id=p.id
    JOIN tournament_categories c ON c.id=pc.category_id WHERE p.id=? AND p.tournament_id=? AND c.id=? AND c.tournament_id=? AND op.organization_id=? AND op.user_id IS NULL AND p.player_status='confirmed'`)
    .bind(profileId,tournamentId,categoryId,tournamentId,tournament.organizerOrganizationId).first<{name:string;personId:string;categoryName:string;entryType:string;currency:string|null}>();
  if (!player) return fail("MANUAL_REGISTRATION_NOT_FOUND",404);
  if (player.entryType==="team") return fail("MANUAL_GROUP_REMOVE_FIRST");
  const [entries,orders]=await Promise.all([
    env.HUAU_DB.prepare(`SELECT DISTINCT e.id,CASE WHEN ${LEGACY_SINGLE_SAFE_SQL} THEN 1 ELSE 0 END as safe FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id
      WHERE e.category_id=? AND m.organization_person_id=? AND e.status NOT IN ('withdrawn','rejected') AND m.status IN ('accepted','manual')`).bind(categoryId,player.personId).all<{id:string;safe:number}>(),
    env.HUAU_DB.prepare(`SELECT DISTINCT po.id,CASE WHEN po.payer_profile_id IS NOT ? OR ${UNSAFE_MANUAL_ORDER_SQL} THEN 1 ELSE 0 END as unsafe FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id WHERE i.player_profile_id=? AND i.category_id=? AND po.tournament_id=? AND po.status<>'cancelled'`).bind(profileId,profileId,categoryId,tournamentId).all<{id:string;unsafe:number}>(),
  ]);
  if (entries.results.length>1 || entries.results.some(row=>row.safe!==1)) return fail("MANUAL_GROUP_OR_ENTRY_REVIEW_REQUIRED");
  if (orders.results.length>1 || orders.results.some(row=>row.unsafe!==0)) return fail("MANUAL_PAYMENT_REVIEW_REQUIRED");
  const entryId=entries.results[0]?.id??null, orderId=orders.results[0]?.id??null;
  const eventId=uuid(),stamp=now();
  // The audit row is the transaction gate; all subsequent writes depend on it.
  const statements:D1PreparedStatement[]=[env.HUAU_DB.prepare(`INSERT INTO critical_audit_events (id,organization_id,tournament_id,actor_user_id,actor_type,action,entity_type,entity_id,summary,metadata_json,created_at)
    SELECT ?,?,?,?,'user','admin_manual_category_cancelled','manual_registration',?,'Manual category cancelled',json_object('profileId',?,'categoryId',?,'categoryName',?,'entryType',?,'currency',?,'amountMinor',(SELECT COALESCE(SUM(i.amount_minor),0) FROM payment_order_items i WHERE i.order_id=? AND i.player_profile_id=? AND i.category_id=?)),?
    WHERE EXISTS (SELECT 1 FROM tournament_player_profiles p JOIN organization_people op ON op.id=p.organization_person_id JOIN tournament_player_categories pc ON pc.player_profile_id=p.id JOIN tournament_categories c ON c.id=pc.category_id JOIN tournaments t ON t.id=c.tournament_id
      WHERE p.id=? AND p.tournament_id=? AND op.organization_id=? AND op.user_id IS NULL AND op.id=? AND p.player_status='confirmed' AND c.id=? AND t.id=? AND c.entry_type IN ('individual','pair') AND c.structure_locked=0 AND t.structure_locked=0 AND pc.partner_profile_id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM tournament_player_categories WHERE category_id=? AND partner_profile_id=?)
    AND NOT EXISTS(SELECT 1 FROM competitions WHERE category_id=?) AND NOT EXISTS(SELECT 1 FROM tournament_draw_sessions WHERE category_id=?)
    AND NOT EXISTS(SELECT 1 FROM assisted_join_requests WHERE tournament_id=? AND category_id=? AND manual_profile_id=? AND status IN ('pending','approved'))
    AND NOT EXISTS(SELECT 1 FROM tournament_settings s WHERE s.tournament_id=? AND s.payment_type='base_plus_extra' AND EXISTS(SELECT 1 FROM tournament_player_categories WHERE player_profile_id=? AND category_id<>?))
    AND NOT EXISTS(SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.category_id=? AND m.organization_person_id=? AND e.status NOT IN ('withdrawn','rejected') AND m.status IN ('accepted','manual') AND e.id<>COALESCE(?,''))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM tournament_entries e JOIN entry_members m ON m.entry_id=e.id WHERE e.id=? AND e.category_id=? AND m.organization_person_id=? AND m.status IN ('accepted','manual') AND ${LEGACY_SINGLE_SAFE_SQL}))
    AND NOT EXISTS(SELECT 1 FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id WHERE i.player_profile_id=? AND i.category_id=? AND po.tournament_id=? AND po.status<>'cancelled' AND (po.id<>COALESCE(?,'') OR po.payer_profile_id IS NOT ? OR ${UNSAFE_MANUAL_ORDER_SQL}))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM payment_order_items i JOIN payment_orders po ON po.id=i.order_id WHERE i.player_profile_id=? AND i.category_id=? AND po.id=? AND po.status IN ('draft','awaiting_payment')))`).bind(
    eventId,tournament.organizerOrganizationId,tournamentId,actor.id,profileId,profileId,categoryId,player.categoryName,player.entryType,player.currency??"UYU",orderId,profileId,categoryId,stamp,
    profileId,tournamentId,tournament.organizerOrganizationId,player.personId,categoryId,tournamentId,categoryId,profileId,categoryId,categoryId,tournamentId,categoryId,profileId,tournamentId,profileId,categoryId,
    categoryId,player.personId,entryId,entryId,entryId,categoryId,player.personId,profileId,categoryId,tournamentId,orderId,profileId,orderId,profileId,categoryId,orderId)];
  if (entryId) statements.push(env.HUAU_DB.prepare(`DELETE FROM tournament_entries WHERE id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(entryId,eventId));
  statements.push(env.HUAU_DB.prepare(`DELETE FROM tournament_player_categories WHERE player_profile_id=? AND category_id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(profileId,categoryId,eventId));
  if (orderId) {
    statements.push(env.HUAU_DB.prepare(`UPDATE payment_orders SET subtotal_minor=subtotal_minor-(SELECT COALESCE(SUM(i.amount_minor),0) FROM payment_order_items i WHERE i.order_id=payment_orders.id AND i.player_profile_id=? AND i.category_id=?),total_amount_minor=total_amount_minor-(SELECT COALESCE(SUM(i.amount_minor),0) FROM payment_order_items i WHERE i.order_id=payment_orders.id AND i.player_profile_id=? AND i.category_id=?),updated_at=?,version=version+1 WHERE id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(profileId,categoryId,profileId,categoryId,stamp,orderId,eventId));
    statements.push(env.HUAU_DB.prepare(`DELETE FROM payment_order_items WHERE order_id=? AND player_profile_id=? AND category_id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(orderId,profileId,categoryId,eventId));
    statements.push(env.HUAU_DB.prepare(`UPDATE payment_orders SET status='cancelled' WHERE id=? AND total_amount_minor=0 AND NOT EXISTS(SELECT 1 FROM payment_order_items WHERE order_id=?) AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(orderId,orderId,eventId));
  }
  statements.push(env.HUAU_DB.prepare(`UPDATE tournament_player_profiles SET payment_status=CASE WHEN EXISTS(SELECT 1 FROM payment_orders WHERE payer_profile_id=? AND status IN ('draft','awaiting_payment','pending_review')) THEN 'pending' ELSE 'paid' END,updated_at=?,version=version+1 WHERE id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(profileId,stamp,profileId,eventId));
  statements.push(env.HUAU_DB.prepare(`UPDATE tournaments SET working_revision=working_revision+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM critical_audit_events WHERE id=?)`).bind(stamp,tournamentId,eventId));
  try {
    const result=await env.HUAU_DB.batch(statements);
    if (Number(result[0]?.meta?.changes??0)!==1) return fail("MANUAL_CANCELLATION_REVIEW_REQUIRED");
  } catch(error) {
    console.error("Manual cancellation transaction failed",error);
    return fail("MANUAL_CANCELLATION_WRITE_FAILED",503);
  }
  await invalidatePublicParticipantsSnapshot(env,tournamentId);
  return json({ok:true});
}

async function adminManualCancellationHistory(env:Env,tournamentId:string) {
  const rows=await env.HUAU_DB.prepare(`SELECT a.id,a.entity_id as profileId,p.display_name as name,p.contact,a.created_at as createdAt,
    json_extract(a.metadata_json,'$.categoryId') as categoryId,json_extract(a.metadata_json,'$.categoryName') as categoryName,
    json_extract(a.metadata_json,'$.entryType') as entryType,json_extract(a.metadata_json,'$.currency') as currency,json_extract(a.metadata_json,'$.amountMinor') as amountMinor
    FROM critical_audit_events a JOIN tournament_player_profiles p ON p.id=a.entity_id AND p.tournament_id=a.tournament_id
    WHERE a.tournament_id=? AND a.action='admin_manual_category_cancelled' AND a.entity_type='manual_registration' ORDER BY a.created_at DESC`).bind(tournamentId).all<{id:string;profileId:string;name:string;contact:string;createdAt:number;categoryId:string;categoryName:string;entryType:"individual"|"pair";currency:string;amountMinor:number}>();
  return rows.results.map(row=>({id:`manual-history:${row.id}`,userId:null,isManual:true,manualProfileId:row.profileId,registrationNumber:0,status:"cancelled",categoryId:row.categoryId,categoryName:row.categoryName,entryType:row.entryType,entryName:null,entryId:null,groupingState:"free",finalAmountMinor:row.amountMinor,baseAmountMinor:row.amountMinor,discountMinor:0,currency:row.currency,covered:false,paidAmountMinor:0,refundedAmountMinor:0,userName:row.name,userEmail:row.contact.includes('@')?row.contact:"",age:null,members:[],participantCount:1,priceScope:"per_person",waitlistPosition:null,createdAt:row.createdAt}));
}

async function organizerFinanceAccess(tournamentId: string, request: Request, env: Env, access: AccessHelpers) {
  const user = await access.requireUser(request, env);
  if (!user) return { response: json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 }) };
  const tournament = await tournamentById(env, tournamentId);
  if (!tournament) return { response: json({ ok: false, code: "TOURNAMENT_NOT_FOUND" }, { status: 404 }) };
  if (!(await hasTournamentOrganizerAccess(env, user.id, tournamentId, "finance"))) {
    return { response: json({ ok: false, code: "FORBIDDEN" }, { status: 403 }) };
  }
  return { user, tournament };
}

/** Minimal, read-only roster for an assigned organizer. Identity is never inferred from a name. */
async function organizerRosterRegistrations(tournamentId: string, request: Request, env: Env, access: AccessHelpers) {
  const allowed = await organizerFinanceAccess(tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const [online, profiles, members] = await Promise.all([
    env.HUAU_DB.prepare(`
      SELECT tr.id,tr.user_id AS userId,pp.id AS manualProfileId,op.id AS personId,
        u.name AS userName,u.email AS userEmail,tr.registration_number AS registrationNumber,
        tc.id AS categoryId,tc.name AS categoryName,tc.entry_type AS entryType,
        e.display_name AS entryName,e.status AS entryStatus,tr.status,tr.final_amount_minor AS finalAmountMinor,
        tr.base_amount_minor AS baseAmountMinor,tr.discount_minor AS discountMinor,
        tr.paid_amount_minor AS paidAmountMinor,tr.refunded_amount_minor AS refundedAmountMinor,
        tr.currency,tr.covered_by_registration_id AS coveredByRegistrationId
      FROM tournament_registrations tr
      JOIN tournament_categories tc ON tc.id=tr.category_id AND tc.tournament_id=tr.tournament_id
      JOIN "user" u ON u.id=tr.user_id
      LEFT JOIN tournament_entries e ON e.id=tr.entry_id AND e.category_id=tc.id
      LEFT JOIN organization_people op ON op.organization_id=? AND op.user_id=tr.user_id
      LEFT JOIN tournament_player_profiles pp ON pp.tournament_id=tr.tournament_id AND pp.organization_person_id=op.id
      WHERE tr.tournament_id=? AND tr.status NOT IN ('cancelled','rejected')
      ORDER BY tc.sort_order,tr.created_at`
    ).bind(allowed.tournament.organizerOrganizationId,tournamentId).all<{
      id:string; coveredByRegistrationId:string|null;
    }>(),
    env.HUAU_DB.prepare(`
      SELECT pp.id AS manualProfileId,op.id AS personId,op.user_id AS userId,
        pp.display_name AS userName,CASE WHEN instr(pp.contact,'@')>0 THEN pp.contact ELSE '' END AS userEmail,
        tc.id AS categoryId,tc.name AS categoryName,tc.entry_type AS entryType,tc.currency,
        NULL AS entryName,NULL AS entryStatus,pp.player_status AS playerStatus,
        pp.payment_status AS profilePaymentStatus,tc.price_scope AS priceScope
      FROM tournament_player_profiles pp
      JOIN tournament_player_categories pc ON pc.player_profile_id=pp.id
      JOIN tournament_categories tc ON tc.id=pc.category_id AND tc.tournament_id=pp.tournament_id
      LEFT JOIN organization_people op ON op.id=pp.organization_person_id AND op.organization_id=?
      WHERE pp.tournament_id=? AND pp.player_status='confirmed' ORDER BY tc.sort_order,pp.display_name`
    ).bind(allowed.tournament.organizerOrganizationId,tournamentId).all<{
      manualProfileId:string; categoryId:string;
    }>(),
    env.HUAU_DB.prepare(`
      SELECT op.id AS personId,op.user_id AS userId,pp.id AS manualProfileId,
        trim(op.first_name||' '||op.last_name) AS userName,op.email AS userEmail,
        tc.id AS categoryId,tc.name AS categoryName,tc.entry_type AS entryType,tc.currency,
        e.display_name AS entryName,e.status AS entryStatus
      FROM tournament_categories tc JOIN tournament_entries e ON e.category_id=tc.id
      JOIN entry_members em ON em.entry_id=e.id AND em.status IN ('accepted','manual')
      JOIN organization_people op ON op.id=em.organization_person_id AND op.organization_id=?
      LEFT JOIN tournament_player_profiles pp ON pp.organization_person_id=op.id AND pp.tournament_id=tc.tournament_id
      WHERE tc.tournament_id=? AND e.status NOT IN ('draft','withdrawn','rejected')
      ORDER BY tc.sort_order,e.created_at,em.id`
    ).bind(allowed.tournament.organizerOrganizationId,tournamentId).all<{
      personId:string; categoryId:string; entryStatus:string;
    }>(),
  ]);
  // Online row wins. Manual and accepted legacy roster rows are merged by explicit identity, not names.
  return json({ ok:true, publicUrl:`/tournaments/${allowed.tournament.slug}`, registrations:[
    ...online.results.map(row=>({...row,covered:Boolean(row.coveredByRegistrationId),source:"online"})),
    ...profiles.results.map(row=>({...row,id:`profile:${row.manualProfileId}:${row.categoryId}`,isManual:true,source:"profile",status:"manual"})),
    ...members.results.map(row=>({...row,id:`member:${row.personId}:${row.categoryId}`,isManual:true,source:"member",status:"accepted"})),
  ] });
}

async function adminRegistrations(tournamentId: string, request: Request, env: Env, access: AccessHelpers, organizerMode = false) {
  const allowed = organizerMode
    ? await organizerFinanceAccess(tournamentId, request, env, access)
    : await adminAccess(tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const rows = await env.HUAU_DB.prepare(
    `SELECT tr.id,tr.user_id as userId,tr.registration_number as registrationNumber,tr.status,tr.participant_count as participantCount,tr.price_scope as priceScope,
            tr.base_amount_minor as baseAmountMinor,tr.discount_minor as discountMinor,tr.final_amount_minor as finalAmountMinor,tr.currency,
            tr.waitlist_position as waitlistPosition,tr.created_at as createdAt,tr.covered_by_registration_id as coveredByRegistrationId,
            t.id as tournamentId,t.name as tournamentName,t.slug,tc.id as categoryId,tc.name as categoryName,tc.entry_type as entryType,
            e.display_name as entryName,tr.entry_id as entryId,1 as isOwner,
            (SELECT em.member_role FROM entry_members em JOIN organization_people op ON op.id=em.organization_person_id WHERE em.entry_id=tr.entry_id AND op.user_id=tr.user_id AND em.status IN ('accepted','manual') LIMIT 1) as viewerRole,
            e.team_payment_mode as teamPaymentMode,u.name as userName,u.email as userEmail,
            fv.format_kind as formatKind,fv.config_json as formatConfigJson,fv.explanation_schema_version as explanationSchemaVersion
       FROM tournament_registrations tr JOIN tournaments t ON t.id=tr.tournament_id JOIN tournament_categories tc ON tc.id=tr.category_id
       JOIN user u ON u.id=tr.user_id LEFT JOIN tournament_entries e ON e.id=tr.entry_id LEFT JOIN competition_format_versions fv ON fv.id=tc.format_version_id
      WHERE tr.tournament_id=? ORDER BY tc.sort_order,tr.created_at`,
  ).bind(tournamentId).all<RegistrationViewerRow & { priceScope: string; baseAmountMinor: number; discountMinor: number; userName: string; userEmail: string }>();
  const detailed = await registrationDetailsBulk(env, rows.results);
  const assisted = await assistedRegistrationViews(env,tournamentId);
  const manualHistory = organizerMode ? [] : await adminManualCancellationHistory(env,tournamentId);
  return json({ ok: true, registrations: [...detailed,...assisted,...manualHistory], publicUrl: `/tournaments/${allowed.tournament.slug}` });
}

async function adminCancelRegistration(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const reg = await registrationById(env, registrationId);
  if (!reg) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const allowed = await adminAccess(reg.tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  if (["cancelled", "rejected"].includes(reg.status)) return json({ ok: true, paymentSyncTargets: { registrationIds:[reg.id], manualProfileIds:[] } });

  const financialOrder = await env.HUAU_DB.prepare(
    `SELECT po.status
       FROM payment_order_items poi
       JOIN payment_orders po ON po.id=poi.order_id
      WHERE poi.registration_id=?
        AND po.status IN ('pending_review','paid','partially_refunded')
      ORDER BY po.updated_at DESC
      LIMIT 1`,
  ).bind(registrationId).first<{ status: string }>();

  if (financialOrder?.status === "pending_review") {
    return json({ ok: false, code: "PAYMENT_UNDER_REVIEW" }, { status: 409 });
  }
  if (financialOrder?.status === "paid" || financialOrder?.status === "partially_refunded") {
    return json({ ok: false, code: "REGISTRATION_HAS_PAYMENT" }, { status: 409 });
  }

  const paymentSyncTargets = await cancellationPaymentTargets(env,reg);
  await cancelRegistrationInternal(env, registrationId, reg.userId, true);
  return json({ ok: true, paymentSyncTargets });
}

async function adminPromote(registrationId: string, request: Request, env: Env, access: AccessHelpers) {
  const reg = await registrationById(env, registrationId);
  if (!reg) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const allowed = await adminAccess(reg.tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  if (reg.status !== "waitlisted") return json({ ok: false, code: "REGISTRATION_NOT_WAITLISTED" }, { status: 409 });
  if (!reg.entryId) {
    await env.HUAU_DB.prepare(`UPDATE tournament_registrations SET status='confirmed',waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(now(), reg.id).run();
    await recalcPersonalRegistration(env, reg.id);
    return json({ ok: true });
  }
  const category = await categoryById(env, reg.categoryId);
  if (!category) return json({ ok: false, code: "CATEGORY_NOT_FOUND" }, { status: 404 });
  const occupied = await categoryOccupied(env, reg.categoryId);
  if (category.maxEntries !== null && occupied >= category.maxEntries) return json({ ok: false, code: "CATEGORY_STILL_FULL" }, { status: 409 });
  const linked = await env.HUAU_DB.prepare(
    `SELECT id FROM tournament_registrations WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`,
  ).bind(reg.entryId).all<{ id: string }>();
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET waitlist_position=NULL,updated_at=?,version=version+1 WHERE entry_id=? AND status NOT IN ('cancelled','rejected')`).bind(stamp, reg.entryId),
    env.HUAU_DB.prepare(`UPDATE tournament_entries SET status='inviting',waitlist_position=NULL,updated_at=?,version=version+1 WHERE id=?`).bind(stamp, reg.entryId),
  ]);
  for (const item of linked.results) await recalcPersonalRegistration(env, item.id);
  await recalcCompetitiveEntry(env, reg.entryId);
  await compactWaitlist(env, reg.categoryId);
  return json({ ok: true });
}

async function adminAdjustment(registrationId: string, request: Request, env: Env, access: AccessHelpers, organizerMode = false) {
  // For an organizer, deny anonymous requests before even looking up an ID in D1.
  if (organizerMode && !(await access.requireUser(request, env))) {
    return json({ ok: false, code: "UNAUTHENTICATED" }, { status: 401 });
  }
  const reg = await registrationById(env, registrationId);
  if (!reg) return json({ ok: false, code: "REGISTRATION_NOT_FOUND" }, { status: 404 });
  const allowed = organizerMode
    ? await organizerFinanceAccess(reg.tournamentId, request, env, access)
    : await adminAccess(reg.tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const body = await readJson<{ kind?: "discount" | "courtesy" | "fixed_total"; amountMinor?: number; note?: string }>(request);
  if (organizerMode) {
    if (body.kind !== "courtesy") return json({ ok: false, code: "ORGANIZER_COURTESY_ONLY" }, { status: 403 });
    if (!access.refreshOrganizerCourtesyOrder) return json({ ok: false, code: "FINANCIAL_SYNC_UNAVAILABLE" }, { status: 503 });
    if (typeof body.note !== "string" || body.note.trim().length < 3 || body.note.trim().length > 300) {
      return json({ ok: false, code: "COURTESY_REASON_REQUIRED" }, { status: 400 });
    }
    // Paid / in-review / MP-in-progress fees require HUAU financial administration.
    if (reg.status !== "awaiting_payment" || reg.baseAmountMinor <= 0 || reg.finalAmountMinor <= 0 ||
        reg.paidAmountMinor > 0 || reg.refundedAmountMinor > 0 || reg.coveredByRegistrationId) {
      return json({ ok: false, code: "COURTESY_REQUIRES_UNPAID_REGISTRATION" }, { status: 409 });
    }
    const category = await categoryById(env, reg.categoryId);
    if (!category || category.entryType === "team") {
      return json({ ok: false, code: "TEAM_COURTESY_REQUIRES_HUAU" }, { status: 409 });
    }
    const locked = await env.HUAU_DB.prepare(
      `SELECT 1 as locked FROM payment_order_items poi
         JOIN payment_orders po ON po.id=poi.order_id
        WHERE poi.registration_id=?
          AND po.status IN ('pending_review','paid','partially_refunded','refunded') LIMIT 1`,
    ).bind(registrationId).first<{ locked: number }>();
    if (locked) return json({ ok: false, code: "COURTESY_ORDER_ALREADY_SETTLED" }, { status: 409 });
    const checkout = await env.HUAU_DB.prepare(
      `SELECT 1 as active FROM payment_order_items poi
         JOIN payment_attempts pa ON pa.order_id=poi.order_id
        WHERE poi.registration_id=? AND pa.method='mercado_pago'
          AND pa.status IN ('created','pending') AND pa.external_id IS NOT NULL LIMIT 1`,
    ).bind(registrationId).first<{ active: number }>();
    if (checkout) return json({ ok: false, code: "MERCADO_PAGO_CHECKOUT_ACTIVE" }, { status: 409 });
  }
  if (!body.kind || !["discount", "courtesy", "fixed_total"].includes(body.kind)) return json({ ok: false, code: "INVALID_ADJUSTMENT" }, { status: 400 });
  const amount = Math.max(0, Math.trunc(Number(body.amountMinor ?? 0)));
  let discount = 0;
  if (body.kind === "courtesy") discount = reg.baseAmountMinor;
  else if (body.kind === "discount") discount = Math.min(reg.baseAmountMinor, amount);
  else discount = Math.max(0, reg.baseAmountMinor - amount);
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(
      `INSERT INTO registration_adjustments (id,registration_id,kind,amount_minor,note,created_by_user_id,created_at) VALUES (?,?,?,?,?,?,?)`,
    ).bind(uuid(), registrationId, body.kind, organizerMode ? discount : amount, body.note?.trim() || null, allowed.user.id, stamp),
    env.HUAU_DB.prepare(`UPDATE tournament_registrations SET discount_minor=?,updated_at=?,version=version+1 WHERE id=?`).bind(discount, stamp, registrationId),
  ]);
  await recalcPersonalRegistration(env, registrationId);
  if (reg.entryId) await recalcCompetitiveEntry(env, reg.entryId);
  if (organizerMode && access.refreshOrganizerCourtesyOrder) {
    try {
      // Avoid leaving an open payment order with the old, now-exonerated amount.
      await access.refreshOrganizerCourtesyOrder(env, reg.tournamentId, reg.userId);
    } catch (error) {
      console.error("HUAU organizer courtesy: order sync deferred", error);
      return json({ ok: true, paymentSyncPending: true });
    }
  }
  return json({ ok: true, ...(organizerMode ? {} : { paymentSyncTargets: { registrationIds:[reg.id], manualProfileIds:[] } }) });
}

/** D.2 — Administrative grouping for existing online registrations.
 * No account creation, no new registration and no price recalculation at current tariffs.
 * Only organization administrators may use this endpoint.
 */
async function adminOnlineGrouping(
  tournamentId: string,
  request: Request,
  env: Env,
  access: AccessHelpers,
): Promise<Response> {
  const allowed = await adminAccess(tournamentId, request, env, access);
  if ("response" in allowed) return allowed.response;
  const { user: actor, tournament } = allowed;
  if (request.method !== "POST") return json({ ok: false, code: "METHOD_NOT_ALLOWED" }, { status: 405 });
  const body = await readJson<{
    action?: string;
    sourceRegistrationId?: string;
    targetRegistrationId?: string;
    categoryId?: string;
    entryId?: string;
    teamName?: string;
  }>(request).catch(() => null);
  if (!body) return json({ ok: false, code: "INVALID_BODY" }, { status: 400 });
  const action = String(body.action ?? "");
  const source = await registrationById(env, String(body.sourceRegistrationId ?? ""));
  if (!source || source.tournamentId !== tournamentId || source.categoryId !== body.categoryId) {
    return json({ ok: false, code: "SOURCE_REGISTRATION_NOT_FOUND" }, { status: 404 });
  }
  const category = await categoryById(env, source.categoryId);
  if (!category || category.tournamentId !== tournamentId || category.entryType === "individual") {
    return json({ ok: false, code: "GROUPING_CATEGORY_INVALID" }, { status: 409 });
  }
  if (tournament.structureLocked || category.structureLocked) {
    return json({ ok: false, code: "COMPETITION_STRUCTURE_LOCKED" }, { status: 409 });
  }
  if (["cancelled", "rejected", "waitlisted"].includes(source.status)) {
    return json({ ok: false, code: "SOURCE_REGISTRATION_NOT_ACTIVE" }, { status: 409 });
  }
  if (action === "pair_online") {
    if (category.entryType !== "pair" || source.entryId) {
      return json({ ok: false, code: "PAIR_NOT_AVAILABLE" }, { status: 409 });
    }
    const target = await registrationById(env, String(body.targetRegistrationId ?? ""));
    if (!target || target.id === source.id || target.userId === source.userId || target.tournamentId !== tournamentId || target.categoryId !== category.id || target.entryId || ["cancelled", "rejected", "waitlisted"].includes(target.status)) {
      return json({ ok: false, code: "ONLINE_PARTNER_NOT_FREE" }, { status: 409 });
    }
    if (!(await pairCompatibility(env, category, source.userId, target.userId))) {
      return json({ ok: false, code: "PAIR_NOT_COMPATIBLE" }, { status: 409 });
    }
    const capacity = await acquireCategoryDecision(env, category);
    if (capacity.decision === "closed") return json({ ok: false, code: "CATEGORY_REGISTRATION_CLOSED" }, { status: 409 });
    const [a, b] = await Promise.all([userById(env, source.userId), userById(env, target.userId)]);
    if (!a || !b) return json({ ok: false, code: "USER_NOT_FOUND" }, { status: 409 });
    const [first, second] = await Promise.all([
      ensureIdentity(env, tournament, a),
      ensureIdentity(env, tournament, b),
    ]);
    const existing = await env.HUAU_DB.prepare(
      `SELECT 1 AS used FROM entry_members em JOIN tournament_entries te ON te.id=em.entry_id
       WHERE te.category_id=? AND te.status NOT IN ('withdrawn','rejected') AND em.status IN ('accepted','manual')
       AND em.organization_person_id IN (?,?) LIMIT 1`,
    ).bind(category.id, first.personId, second.personId).first<{ used: number }>();
    if (existing) return json({ ok: false, code: "PAIR_ALREADY_LINKED" }, { status: 409 });
    const entryId = uuid();
    const stamp = now();
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries
          (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
          VALUES (?,?,'pair',?,NULL,?,?,NULL,?,1,'admin_online_pair',?,?,?,1,NULL)`,
      ).bind(entryId, category.id, `${a.name} / ${b.name}`, capacity.decision === "waitlist" ? "waitlisted" : "inviting", capacity.waitlistPosition, actor.id, source.id, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?,'player','1','accepted',?,?,?,?)`,
      ).bind(uuid(), entryId, first.personId, a.id, stamp, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?,'player','2','accepted',?,?,?,?)`,
      ).bind(uuid(), entryId, second.personId, b.id, stamp, stamp, stamp),
      env.HUAU_DB.prepare(
        `UPDATE tournament_registrations SET entry_id=?,waitlist_position=?,status=CASE WHEN ?='waitlist' THEN 'waitlisted' ELSE status END,updated_at=?,version=version+1
         WHERE id IN (?,?) AND entry_id IS NULL`,
      ).bind(entryId, capacity.waitlistPosition, capacity.decision, stamp, source.id, target.id),
      env.HUAU_DB.prepare(
        `UPDATE registration_match_invitations SET status='cancelled',updated_at=?
         WHERE status='pending' AND (inviter_registration_id IN (?,?) OR invitee_registration_id IN (?,?))`,
      ).bind(stamp, source.id, target.id, source.id, target.id),
    ]);
    await syncLegacyAssignment(env, first.playerProfileId, category.id, second.playerProfileId);
    await syncLegacyAssignment(env, second.playerProfileId, category.id, first.playerProfileId);
    await recalcCompetitiveEntry(env, entryId);
    await invalidatePublicParticipantsSnapshot(env, tournamentId);
    return json({ ok: true, entryId, action });
  }

  if (category.entryType !== "team") return json({ ok: false, code: "TEAM_CATEGORY_REQUIRED" }, { status: 409 });
  if (action === "create_team") {
    if (source.entryId) return json({ ok: false, code: "ALREADY_ASSIGNED_TO_TEAM" }, { status: 409 });
    const teamName = String(body.teamName ?? "").trim();
    if (teamName.length < 2 || teamName.length > 90) return json({ ok: false, code: "TEAM_NAME_INVALID" }, { status: 400 });
    const capacity = await acquireCategoryDecision(env, category);
    if (capacity.decision === "closed") return json({ ok: false, code: "CATEGORY_REGISTRATION_CLOSED" }, { status: 409 });
    const captain = await userById(env, source.userId);
    if (!captain) return json({ ok: false, code: "USER_NOT_FOUND" }, { status: 409 });
    const identity = await ensureIdentity(env, tournament, captain);
    const alreadyMember = await env.HUAU_DB.prepare(
      `SELECT 1 as used FROM entry_members em JOIN tournament_entries e ON e.id=em.entry_id
       WHERE e.category_id=? AND e.status NOT IN ('withdrawn','rejected') AND em.status IN ('accepted','manual') AND em.organization_person_id=? LIMIT 1`,
    ).bind(category.id, identity.personId).first<{ used: number }>();
    if (alreadyMember) return json({ ok: false, code: "PLAYER_ALREADY_IN_TEAM" }, { status: 409 });
    const entryId = uuid();
    const stamp = now();
    await env.HUAU_DB.batch([
      env.HUAU_DB.prepare(
        `INSERT INTO tournament_entries
        (id,category_id,entry_type,display_name,captain_user_id,status,waitlist_position,seed_rating,created_by_user_id,created_by_admin,source_kind,source_key,created_at,updated_at,version,team_payment_mode)
        VALUES (?,?,'team',?,?,?,?,NULL,?,1,'online_registration',?,?,?,1,'individual')`,
      ).bind(entryId, category.id, teamName, captain.id, capacity.decision === "waitlist" ? "waitlisted" : "inviting", capacity.waitlistPosition, actor.id, source.id, stamp, stamp),
      env.HUAU_DB.prepare(
        `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
         VALUES (?,?,?,'captain','1','accepted',?,?,?,?)`,
      ).bind(uuid(), entryId, identity.personId, captain.id, stamp, stamp, stamp),
      env.HUAU_DB.prepare(
        `UPDATE tournament_registrations SET entry_id=?,waitlist_position=?,status=CASE WHEN ?='waitlist' THEN 'waitlisted' ELSE status END,updated_at=?,version=version+1 WHERE id=? AND entry_id IS NULL`,
      ).bind(entryId, capacity.waitlistPosition, capacity.decision, stamp, source.id),
      env.HUAU_DB.prepare(`UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE status='pending' AND invitee_registration_id=?`).bind(stamp, source.id),
    ]);
    await recalcPersonalRegistration(env, source.id);
    await recalcCompetitiveEntry(env, entryId);
    await invalidatePublicParticipantsSnapshot(env, tournamentId);
    return json({ ok: true, entryId, action });
  }
  if (action !== "join_team") return json({ ok: false, code: "GROUPING_ACTION_INVALID" }, { status: 400 });
  if (source.entryId) return json({ ok: false, code: "ALREADY_ASSIGNED_TO_TEAM" }, { status: 409 });
  const entryId = String(body.entryId ?? "");
  const team = await env.HUAU_DB.prepare(
    `SELECT id,category_id as categoryId,entry_type as entryType,team_payment_mode as teamPaymentMode,captain_user_id as captainUserId,status
     FROM tournament_entries WHERE id=?`,
  ).bind(entryId).first<{ id: string;categoryId: string;entryType: string;teamPaymentMode: string | null;captainUserId: string | null;status: string }>();
  if (!team || team.categoryId !== category.id || team.entryType !== "team" || ["withdrawn", "rejected", "waitlisted"].includes(team.status)) {
    return json({ ok: false, code: "TEAM_NOT_AVAILABLE" }, { status: 409 });
  }
  const roster = await registrationRosterMeta(env, category);
  const current = await env.HUAU_DB.prepare(
    `SELECT COUNT(*) as total FROM entry_members WHERE entry_id=? AND status IN ('accepted','manual')`,
  ).bind(entryId).first<{ total: number }>();
  if (roster.max !== null && Number(current?.total ?? 0) >= roster.max) {
    return json({ ok: false, code: "TEAM_ROSTER_FULL" }, { status: 409 });
  }
  const violation = await teamCandidateHardViolation(env, category, entryId, source.userId);
  if (violation) return json({ ok: false, code: violation }, { status: 409 });
  const member = await userById(env, source.userId);
  if (!member) return json({ ok: false, code: "USER_NOT_FOUND" }, { status: 409 });
  const identity = await ensureIdentity(env, tournament, member);
  const used = await env.HUAU_DB.prepare(
    `SELECT 1 AS used FROM entry_members em JOIN tournament_entries e ON e.id=em.entry_id
     WHERE e.category_id=? AND e.status NOT IN ('withdrawn','rejected') AND em.status IN ('accepted','manual') AND em.organization_person_id=? LIMIT 1`,
  ).bind(category.id, identity.personId).first<{ used: number }>();
  if (used) return json({ ok: false, code: "PLAYER_ALREADY_IN_TEAM" }, { status: 409 });
  let coveredBy: string | null = null;
  if (team.teamPaymentMode === "team_full") {
    // Do not silently change a payment already collected from this member.
    const financial = await env.HUAU_DB.prepare(
      `SELECT po.status,po.amount_paid_minor as paid,po.amount_refunded_minor as refunded
       FROM payment_order_items poi JOIN payment_orders po ON po.id=poi.order_id
       WHERE poi.registration_id=? AND po.status IN ('pending_review','paid','partially_refunded','refunded') LIMIT 1`,
    ).bind(source.id).first<{ status: string; paid: number; refunded: number }>();
    if (Math.max(0, source.paidAmountMinor - source.refundedAmountMinor) > 0 ||
        financial?.status === "pending_review" ||
        (financial && Math.max(0, financial.paid - financial.refunded) > 0)) {
      return json({ ok: false, code: "PAID_MEMBER_REQUIRES_FINANCIAL_REVIEW" }, { status: 409 });
    }
    if (!team.captainUserId) return json({ ok: false, code: "TEAM_CAPTAIN_REQUIRED" }, { status: 409 });
    const captainRegistration = await env.HUAU_DB.prepare(
      `SELECT id FROM tournament_registrations WHERE category_id=? AND entry_id=? AND user_id=? AND status NOT IN ('cancelled','rejected') LIMIT 1`,
    ).bind(category.id, team.id, team.captainUserId).first<{ id: string }>();
    if (!captainRegistration) return json({ ok: false, code: "TEAM_CAPTAIN_REGISTRATION_MISSING" }, { status: 409 });
    coveredBy = captainRegistration.id;
  }
  const stamp = now();
  await env.HUAU_DB.batch([
    env.HUAU_DB.prepare(
      `INSERT INTO entry_members (id,entry_id,organization_person_id,member_role,roster_slot,status,invited_user_id,accepted_at,created_at,updated_at)
       VALUES (?,?,?,'player',NULL,'accepted',?,?,?,?)`,
    ).bind(uuid(), team.id, identity.personId, member.id, stamp, stamp, stamp),
    env.HUAU_DB.prepare(
      `UPDATE tournament_registrations SET entry_id=?,covered_by_registration_id=?,updated_at=?,version=version+1
       WHERE id=? AND entry_id IS NULL`,
    ).bind(team.id, coveredBy, stamp, source.id),
    env.HUAU_DB.prepare(
      `UPDATE registration_match_invitations SET status='cancelled',updated_at=? WHERE status='pending' AND (inviter_registration_id=? OR invitee_registration_id=?)`,
    ).bind(stamp, source.id, source.id),
  ]);
  await recalcPersonalRegistration(env, source.id);
  await recalcCompetitiveEntry(env, team.id);
  await invalidatePublicParticipantsSnapshot(env, tournamentId);
  return json({ ok: true, entryId: team.id, action, ...(coveredBy ? { paymentSyncTargets: { registrationIds:[source.id], manualProfileIds:[] } } : {}) });
}

export async function handleRegistrationApi(request: Request, env: Env, access: AccessHelpers): Promise<Response | null> {
  const url = new URL(request.url);
  const adminDupr = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/participant-dupr-id$/);
  if (adminDupr && request.method === "POST") return adminCorrectDuprId(decodeURIComponent(adminDupr[1]!),request,env,access);
  const manualAdd = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/manual-category-add$/);
  if (manualAdd && request.method === "POST") return adminAddManualCategory(decodeURIComponent(manualAdd[1]!),request,env,access);
  const manualCancel = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/manual-category-cancel$/);
  if (manualCancel && request.method === "POST") return adminCancelManualCategory(decodeURIComponent(manualCancel[1]!),request,env,access);
  const adminLinked = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/linked-registration$/);
  if (adminLinked && request.method === "POST") return adminRegisterLinkedPlayer(decodeURIComponent(adminLinked[1]!),request,env,access);
  const assistedAction = await handleAssistedAdminApi(request,env,access,recalcCompetitiveEntry);
  if (assistedAction) return assistedAction;
  const onlineGrouping = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/online-grouping$/);
  if (onlineGrouping) return adminOnlineGrouping(decodeURIComponent(onlineGrouping[1]!), request, env, access);
  const pubHero = url.pathname.match(/^\/api\/public\/tournaments\/([^/]+)\/hero$/);
  if (pubHero && request.method === "GET") return publicTournamentHero(decodeURIComponent(pubHero[1]!), env);

  const pubParticipants = url.pathname.match(/^\/api\/public\/tournaments\/([^/]+)\/participants$/);
  if (pubParticipants && request.method === "GET") return publicTournamentParticipants(decodeURIComponent(pubParticipants[1]!), env);

  const pub = url.pathname.match(/^\/api\/public\/tournaments\/([^/]+)$/);
  if (pub && request.method === "GET") return publicTournament(decodeURIComponent(pub[1]!), request, env, access);

  const batch = url.pathname.match(/^\/api\/tournaments\/([^/]+)\/registrations\/batch$/);
  if (batch && request.method === "POST") {
    const tournamentId = decodeURIComponent(batch[1]!);
    const response = await batchRegistration(tournamentId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsSnapshot(env, tournamentId);
    return response;
  }

  const create = url.pathname.match(/^\/api\/tournaments\/([^/]+)\/categories\/([^/]+)\/register$/);
  if (create && request.method === "POST") {
    const tournamentId = decodeURIComponent(create[1]!);
    const response = await createRegistration(tournamentId, decodeURIComponent(create[2]!), request, env, access);
    if (response.ok) await invalidatePublicParticipantsSnapshot(env, tournamentId);
    return response;
  }

  if (url.pathname === "/api/me/tournament-registrations" && request.method === "GET") return myRegistrations(request, env, access);

  const team = url.pathname.match(/^\/api\/tournament-registrations\/([^/]+)\/team$/);
  if (team && request.method === "POST") {
    const registrationId = decodeURIComponent(team[1]!);
    const response = await createTeamForRegistration(registrationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForRegistration(env, registrationId);
    return response;
  }

  const candidates = url.pathname.match(/^\/api\/tournament-registrations\/([^/]+)\/candidates$/);
  if (candidates && request.method === "GET") return registrationCandidates(decodeURIComponent(candidates[1]!), request, env, access);

  const matchInvite = url.pathname.match(/^\/api\/tournament-registrations\/([^/]+)\/match-invitations$/);
  if (matchInvite && request.method === "POST") return createMatchInvitation(decodeURIComponent(matchInvite[1]!), request, env, access);

  const respond = url.pathname.match(/^\/api\/registration-match-invitations\/([^/]+)\/respond$/);
  if (respond && request.method === "POST") {
    const invitationId = decodeURIComponent(respond[1]!);
    const response = await respondMatchInvitation(invitationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForInvitation(env, invitationId);
    return response;
  }

  const cancelInvite = url.pathname.match(/^\/api\/registration-match-invitations\/([^/]+)$/);
  if (cancelInvite && request.method === "DELETE") return cancelMatchInvitation(decodeURIComponent(cancelInvite[1]!), request, env, access);

  const leave = url.pathname.match(/^\/api\/tournament-registrations\/([^/]+)\/leave-group$/);
  if (leave && request.method === "POST") {
    const registrationId = decodeURIComponent(leave[1]!);
    const response = await leaveGroup(registrationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForRegistration(env, registrationId);
    return response;
  }

  const cancelAll = url.pathname.match(/^\/api\/tournaments\/([^/]+)\/registrations\/cancel-all$/);
  if (cancelAll && request.method === "POST") {
    const tournamentId = decodeURIComponent(cancelAll[1]!);
    const response = await cancelAllTournamentRegistrations(tournamentId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsSnapshot(env, tournamentId);
    return response;
  }

  const cancel = url.pathname.match(/^\/api\/tournament-registrations\/([^/]+)\/cancel$/);
  if (cancel && request.method === "POST") {
    const registrationId = decodeURIComponent(cancel[1]!);
    const response = await cancelRegistration(registrationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForRegistration(env, registrationId);
    return response;
  }

  const organizerRegistrations = url.pathname.match(/^\/api\/organizer\/tournaments\/([^/]+)\/registrations$/);
  if (organizerRegistrations && request.method === "GET") {
    return organizerRosterRegistrations(decodeURIComponent(organizerRegistrations[1]!), request, env, access);
  }

  const admin = url.pathname.match(/^\/api\/admin\/tournaments\/([^/]+)\/registrations$/);
  if (admin && request.method === "GET") return adminRegistrations(decodeURIComponent(admin[1]!), request, env, access);

  const adminCancel = url.pathname.match(/^\/api\/admin\/registrations\/([^/]+)\/cancel$/);
  if (adminCancel && request.method === "POST") {
    const registrationId = decodeURIComponent(adminCancel[1]!);
    const response = await adminCancelRegistration(registrationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForRegistration(env, registrationId);
    return response;
  }

  const promote = url.pathname.match(/^\/api\/admin\/registrations\/([^/]+)\/promote$/);
  if (promote && request.method === "POST") {
    const registrationId = decodeURIComponent(promote[1]!);
    const response = await adminPromote(registrationId, request, env, access);
    if (response.ok) await invalidatePublicParticipantsForRegistration(env, registrationId);
    return response;
  }

  const organizerCourtesy = url.pathname.match(/^\/api\/organizer\/registrations\/([^/]+)\/courtesy$/);
  if (organizerCourtesy && request.method === "POST") {
    return adminAdjustment(decodeURIComponent(organizerCourtesy[1]!), request, env, access, true);
  }

  const adjustment = url.pathname.match(/^\/api\/admin\/registrations\/([^/]+)\/adjustment$/);
  if (adjustment && request.method === "POST") return adminAdjustment(decodeURIComponent(adjustment[1]!), request, env, access);

  return null;
}

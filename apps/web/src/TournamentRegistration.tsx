import { AdminActionNotice, showActionNotice } from "./AdminActionNotice";
import { hasDuprId, isDuprNR, tournamentDuprViolation } from "./CategoryDuprPolicy";
import { DuprRatingField } from "./DuprRatingField";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { registrationPriceMinor, resolveRegistrationPricing, resolveTeamIndividualPrice } from "@huau/core";
import { FormatExplanationPanel, explanationForPersistedFormat } from "./FormatExplanationPanel";
import { BirthDateField } from "./BirthDateField";
import type { Locale } from "./i18n";
import { PlayerAvatar, PlayerPublicHeader } from "./PlayerPublicChrome";
import "./TournamentCommunityLink.css";

type Go = (path: string) => void;
const tr = (locale: Locale, es: string, en: string) => (locale === "es" ? es : en);

class RegistrationError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const payload = (await response.json()) as T & { code?: string };
  if (!response.ok) throw new RegistrationError(payload.code ?? `HTTP_${response.status}`);
  return payload;
}

const money = (minor: number, currency: string | null, locale: Locale = "es") =>
  minor === 0
    ? tr(locale, "Gratis", "Free")
    : new Intl.NumberFormat(locale === "es" ? "es-UY" : "en-US", {
        style: "currency",
        currency: currency || "UYU",
        maximumFractionDigits: 0,
      }).format(minor / 100);

const date = (unix: number) =>
  new Intl.DateTimeFormat("es-UY", { dateStyle: "medium" }).format(
    new Date(unix < 10_000_000_000 ? unix * 1000 : unix),
  );

function whatsappHref(raw: string, message: string): string | null {
  let digits = raw.replace(/\D/g, "");
  if (/^09\d{7}$/.test(digits)) digits = `598${digits.slice(1)}`;
  else if (/^9\d{7}$/.test(digits)) digits = `598${digits}`;
  if (digits.length < 8 || digits.length > 15) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

type PlayerProfile = {
  firstName: string;
  lastName: string;
  birthDate: string | null;
  sportGender: "male" | "female" | "unspecified";
  phone: string | null;
  duprSingles: number | null;
  duprDoubles: number | null;
  duprId: string | null;
};

type PricingPolicy = {
  paymentType: "per_category" | "base_plus_extra" | "free";
  entryFeeMinor: number | null;
  baseFeeMinor: number | null;
  extraCategoryFeeMinor: number | null;
};

type TeamPricingPolicy = {
  individualFeeMinor: number | null;
  fullTeamFeeMinor: number | null;
  additionalParticipationMode: "full" | "extra" | "free";
  additionalFeeMinor: number | null;
  allowAgeDivisionOverlap: boolean;
};

type PublicCategory = {
  id: string;
  name: string;
  entryType: "individual" | "pair" | "team";
  competitionGender: string | null;
  minAge: number | null;
  maxAge: number | null;
  maxEntries: number | null;
  registrationStatus: "closed" | "open" | "waitlist_only";
  rawPriceScope: "free" | "per_entry" | "per_person";
  rawPriceMinor: number | null;
  priceScope: "free" | "per_entry" | "per_person";
  priceMinor: number;
  priceSource: string;
  currency: string | null;
  scheduledDate: string | null;
  structureLocked: number;
  occupiedEntries: number;
  waitlistCount: number;
  formatKind: "standard" | "team" | null;
  formatConfig: unknown;
  explanationSchemaVersion: number | null;
  duprMax?: number | null;
  registrationBlockedCode: string | null;
  viewerAlreadyRegistered: boolean;
  publicParticipantCount: number;
};

type TournamentCommunityLinkConfig = { enabled: boolean; title: string; url: string };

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

type PublicParticipantsData = {
  ok: true;
  public: boolean;
  totalPlayers: number;
  categories: PublicParticipantsCategory[];
};

export type PublicTournamentData = {
  ok: true;
  tournament: {
    id: string;
    name: string;
    slug: string;
    sport: string;
    status: string;
    startAt: number;
    endAt: number | null;
    timezone: string;
    courtCount: number;
    heroImageUrl: string | null;
    structureLocked: number;
  };
  publicInfo: {
    club: string;
    city: string;
    location: string;
    description: string;
    contact: string;
  };
  supportWhatsapp: string;
  regulations: { text: string; version: number };
  eligibilityPolicy: { duprRequired: boolean; duprMax: number | null; duprAsOfDate: string | null; allowNoDupr: boolean };
  registrationCloseAt: number | null;
  pricingPolicy: PricingPolicy;
  teamPricing: TeamPricingPolicy;
  maxCategoriesPerPlayer: number | null;
  activeCategoryCount: number;
  activeTeamCategoryCount: number;
  activeAgeTeamDivisionCount: number;
  totalPlayers: number;
  publicParticipants: boolean;
  categories: PublicCategory[];
  viewer: { authenticated: boolean; profile: PlayerProfile | null; wildCard: boolean };
};

function codeCopy(locale: Locale, code: string) {
  const map: Record<string, [string, string]> = {
    PROFILE_REQUIRED: ["Completá tu perfil antes de inscribirte.", "Complete your profile before registering."],
    BIRTH_DATE_REQUIRED: ["Esta categoría necesita tu fecha de nacimiento.", "This category requires your birth date."],
    SPORT_GENDER_REQUIRED: ["Esta categoría necesita tu género deportivo.", "This category requires your sport gender."],
    BELOW_MIN_AGE: ["No alcanzás la edad mínima de esta categoría.", "You do not meet this category's minimum age."],
    ABOVE_MAX_AGE: ["Superás la edad máxima de esta categoría.", "You exceed this category's maximum age."],
    GENDER_NOT_ELIGIBLE: ["Tu género deportivo no coincide con esta categoría.", "Your sport gender is not eligible for this category."],
    ALREADY_REGISTERED_IN_CATEGORY: ["Ya estás inscripto en esta categoría.", "You are already registered in this category."],
    CATEGORY_REGISTRATION_CLOSED: ["Esta categoría está cerrada para inscripciones.", "This category is closed for registrations."],
    REGISTRATION_DEADLINE_PASSED: ["El período de inscripción ya cerró.", "Registration is closed."],
    TOURNAMENT_REGISTRATION_CLOSED: ["El torneo no está recibiendo inscripciones.", "The tournament is not accepting registrations."],
    COMPETITION_STRUCTURE_LOCKED: ["La competencia ya fue cerrada para nuevas inscripciones.", "The competition is already locked for new registrations."],
    MAX_CATEGORIES_REACHED: ["Ya alcanzaste el máximo de categorías permitido para este torneo.", "You already reached this tournament's maximum categories per player."],
    TEAM_AGE_DIVISION_OVERLAP_DISABLED: ["Este torneo no permite jugar más de una división de edad por equipos.", "This tournament does not allow more than one team age division."],
    TEAM_FULL_FEE_NOT_CONFIGURED: ["El organizador todavía no configuró el precio por equipo completo.", "The organizer has not configured the full-team fee yet."],
    CANDIDATE_NOT_AVAILABLE: ["Ese jugador ya no está libre en esta categoría.", "That player is no longer free in this category."],
    PAIR_NOT_COMPATIBLE: ["Esa combinación no cumple las reglas de la categoría.", "That pairing does not meet the category rules."],
    PAIR_ALREADY_COMPLETE: ["Ya tenés pareja asignada.", "You already have a partner."],
    TEAM_ROSTER_FULL: ["El equipo ya alcanzó el máximo de integrantes.", "The team roster is already full."],
    ROSTER_TOO_LARGE: ["El equipo ya alcanzó el máximo de integrantes.", "The team roster is already full."],
    ROSTER_MALE_MAX: ["Ese jugador supera el máximo masculino permitido para este roster.", "That player would exceed the male roster limit."],
    ROSTER_FEMALE_MAX: ["Esa jugadora supera el máximo femenino permitido para este roster.", "That player would exceed the female roster limit."],
    ROSTER_COMPOSITION_MALE: ["Este equipo admite únicamente jugadores masculinos.", "This team only accepts male players."],
    ROSTER_COMPOSITION_FEMALE: ["Este equipo admite únicamente jugadoras femeninas.", "This team only accepts female players."],
    CREATE_TEAM_FIRST: ["Primero creá tu equipo.", "Create your team first."],
    CAPTAIN_REQUIRED: ["Sólo el capitán puede invitar jugadores.", "Only the captain can invite players."],
    NO_CATEGORIES_SELECTED: ["Seleccioná al menos una categoría.", "Select at least one category."],
    DUPR_REQUIRED: ["Ingresá tu DUPR ID. Si todavía no tenés rating, marcá NR.", "Enter your DUPR ID. If not rated yet, mark NR."],
    DUPR_LIMIT_EXCEEDED: ["Tu DUPR supera el máximo configurado para este torneo. Necesitás una Wild Card de la organización.", "Your DUPR is above this tournament limit. You need an organizer Wild Card."],
    CATEGORY_DUPR_REQUIRED: ["Completá tu DUPR ID o el rating de esta modalidad para inscribirte.", "Enter your DUPR ID or the rating for this discipline to register."],
    CATEGORY_DUPR_LIMIT_EXCEEDED: ["Tu DUPR supera el máximo de esta categoría. Podés elegir una categoría superior o consultar a la organización.", "Your rating exceeds this category limit. Choose a higher division or contact the organizer."],
    INVALID_DUPR: ["Revisá los valores de DUPR ingresados.", "Check the DUPR values you entered."],
    INVALID_DUPR_ID: ["Revisá tu DUPR ID.", "Check your DUPR ID."],
    REGULATIONS_ACCEPTANCE_REQUIRED: ["Leé y aceptá el reglamento del torneo antes de confirmar.", "Read and accept the tournament regulations before confirming."],
    REGULATIONS_VERSION_CHANGED: ["El reglamento cambió mientras estabas inscribiéndote. Revisalo nuevamente antes de confirmar.", "The regulations changed while you were registering. Review them again before confirming."],
  };
  return map[code]?.[locale === "es" ? 0 : 1] ?? code;
}

function tournamentStatusCopy(locale: Locale, status: string) {
  const statuses: Record<string, [string, string]> = {
    draft: ["En preparación", "In setup"],
    registration_open: ["Inscripciones abiertas", "Registration open"],
    registration_closed: ["Inscripciones cerradas", "Registration closed"],
    draw_ready: ["Sorteo listo", "Draw ready"],
    scheduled: ["Cronograma publicado", "Schedule published"],
    live: ["En vivo", "Live"],
    completed: ["Finalizado", "Completed"],
    cancelled: ["Cancelado", "Cancelled"],
  };
  return statuses[status]?.[locale === "es" ? 0 : 1] ?? status.replaceAll("_", " ");
}

function blockedButtonCopy(locale: Locale, code: string) {
  if (code === "CATEGORY_DUPR_REQUIRED") return tr(locale, "Completá tu DUPR", "Add your DUPR");
  if (code === "CATEGORY_DUPR_LIMIT_EXCEEDED") return tr(locale, "Supera el DUPR máximo", "Above DUPR limit");
  if (code === "COMPETITION_STRUCTURE_LOCKED") return tr(locale, "Competencia cerrada", "Competition locked");
  if (code === "REGISTRATION_DEADLINE_PASSED") return tr(locale, "Inscripciones cerradas", "Registration closed");
  if (code === "TOURNAMENT_REGISTRATION_CLOSED") return tr(locale, "Torneo cerrado", "Tournament closed");
  if (code === "ALREADY_REGISTERED_IN_CATEGORY") return tr(locale, "Ya estás inscripto", "Already registered");
  if (code === "MAX_CATEGORIES_REACHED") return tr(locale, "Máximo alcanzado", "Limit reached");
  if (code === "TEAM_AGE_DIVISION_OVERLAP_DISABLED") return tr(locale, "División no disponible", "Division unavailable");
  return tr(locale, "Cerrada", "Closed");
}

function categoryEntryCopy(locale: Locale, entryType: PublicCategory["entryType"]) {
  if (entryType === "pair") return tr(locale, "Dobles", "Doubles");
  if (entryType === "team") return tr(locale, "Equipos", "Teams");
  return tr(locale, "Individual", "Individual");
}

function categoryGenderCopy(locale: Locale, gender: string | null) {
  if (gender === "male") return tr(locale, "Masculino", "Men");
  if (gender === "female") return tr(locale, "Femenino", "Women");
  if (gender === "mixed") return tr(locale, "Mixto", "Mixed");
  return "Open";
}

function categoryAgeCopy(locale: Locale, category: Pick<PublicCategory, "minAge" | "maxAge">) {
  const min = category.minAge !== null && category.minAge > 0 ? category.minAge : null;
  const max = category.maxAge !== null && category.maxAge < 99 ? category.maxAge : null;

  if (min !== null && max !== null) return `${min}–${max} ${tr(locale, "años", "years")}`;
  if (min !== null) return `+${min} ${tr(locale, "años", "years")}`;
  if (max !== null) return `${tr(locale, "Hasta", "Up to")} ${max} ${tr(locale, "años", "years")}`;
  return null;
}

function categoryCapacityCopy(locale: Locale, category: PublicCategory) {
  if (category.maxEntries === null) return tr(locale, "Sin límite de cupos", "No capacity limit");

  const noun = category.entryType === "pair"
    ? tr(locale, "parejas", "pairs")
    : category.entryType === "team"
      ? tr(locale, "equipos", "teams")
      : tr(locale, "jugadores", "players");

  return `${category.occupiedEntries}/${category.maxEntries} ${noun}`;
}

function categoryNeedsProfile(category: Pick<PublicCategory, "minAge" | "maxAge" | "competitionGender">, profile: PlayerProfile | null, requireDupr = false, allowNoDupr = false) {
  if (!profile) return true;
  const needsBirth = (category.minAge !== null || category.maxAge !== null) && !profile.birthDate;
  const gendered = ["male", "female", "mixed"].includes(category.competitionGender ?? "");
  const needsDupr = tournamentDuprViolation({duprRequired:requireDupr,duprMax:null,allowNoDupr},profile) === "DUPR_REQUIRED";
  return needsBirth || (gendered && profile.sportGender === "unspecified") || needsDupr;
}

function EligibilityProfileCard({
  locale,
  profile,
  busy,
  onSave,
  compact = false,
  allowNoDupr = false,
}: {
  locale: Locale;
  profile: PlayerProfile | null;
  busy: boolean;
  onSave: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  compact?: boolean;
  allowNoDupr?: boolean;
}) {
  const [noDupr, setNoDupr] = useState(Boolean(allowNoDupr && profile && !hasDuprId(profile) && isDuprNR(profile.duprSingles) && isDuprNR(profile.duprDoubles)));
  return (
    <section className="registration-profile-card">
      <div>
        <div className="eyebrow">PLAYER PROFILE</div>
        <h2>{tr(locale, "Completá tu elegibilidad", "Complete your eligibility profile")}</h2>
        <p>{tr(locale, compact ? "Estos datos pertenecen a tu perfil global HUAU." : "Tournament usa estos datos de tu perfil global sólo cuando una categoría necesita validar elegibilidad.", compact ? "These fields belong to your global HUAU profile." : "Tournament uses your global profile only when a category needs eligibility checks.")}</p>
      </div>
      <form onSubmit={(event) => void onSave(event)}>
        <label><span>{tr(locale, "Teléfono", "Phone")}</span><input name="phone" type="tel" defaultValue={profile?.phone ?? ""} /></label>
        <BirthDateField name="birthDate" label={tr(locale, "Fecha de nacimiento", "Birth date")} defaultValue={profile?.birthDate ?? ""} locale={locale} />
        <label><span>{tr(locale, "Género deportivo", "Sport gender")}</span><select name="sportGender" defaultValue={profile?.sportGender ?? "unspecified"}><option value="unspecified">{tr(locale, "Sin especificar", "Unspecified")}</option><option value="male">{tr(locale, "Masculino", "Male")}</option><option value="female">{tr(locale, "Femenino", "Female")}</option></select></label>
        {allowNoDupr && <label className="registration-no-dupr"><span>{tr(locale, "¿No tenés DUPR?", "Don't have DUPR?")}</span><span className="registration-no-dupr-choice"><input name="noDupr" type="checkbox" value="1" checked={noDupr} onChange={(event) => setNoDupr(event.target.checked)} /><span>{tr(locale, "No tengo DUPR", "I don't have DUPR")}</span></span></label>}
        <label><span>DUPR ID</span><input name="duprId" type="text" maxLength={80} disabled={noDupr} defaultValue={profile?.duprId ?? ""} placeholder={tr(locale, "Tu ID de jugador en DUPR", "Your DUPR player ID")} /></label>
        <div className="two"><DuprRatingField locale={locale} name="duprSingles" value={profile?.duprSingles} disabled={noDupr}/><DuprRatingField locale={locale} name="duprDoubles" value={profile?.duprDoubles} disabled={noDupr}/></div>
        <p className="muted">{tr(locale,"Si ya tenés una cuenta DUPR pero todavía no tenés rating, ingresá tu ID y marcá NR en cada modalidad que corresponda.","If you have a DUPR account but no rating yet, enter your ID and mark NR for each applicable discipline.")}</p>
        <button className="light" disabled={busy}>{busy ? "…" : tr(locale, "Guardar perfil", "Save profile")}</button>
      </form>
    </section>
  );
}

type TeamSelection = { choice: "free" | "create"; teamName: string; paymentMode: "individual" | "team_full" };

function estimateCategoryPrice(data: PublicTournamentData, category: PublicCategory, priorOverall: number, priorTeam: number, team: TeamSelection) {
  if (category.entryType === "team" && team.choice === "create" && team.paymentMode === "team_full") {
    return Math.max(0, data.teamPricing.fullTeamFeeMinor ?? 0);
  }
  if (category.rawPriceMinor !== null) {
    return registrationPriceMinor({ priceScope: category.rawPriceScope, priceMinor: category.rawPriceMinor }, 1);
  }
  if (category.entryType === "team" && data.teamPricing.individualFeeMinor !== null) {
    return resolveTeamIndividualPrice({
      individualFeeMinor: data.teamPricing.individualFeeMinor,
      additionalMode: data.teamPricing.additionalParticipationMode,
      additionalFeeMinor: data.teamPricing.additionalFeeMinor,
      priorTeamRegistrationCount: priorTeam,
    });
  }
  const resolution = resolveRegistrationPricing({
    categoryPriceScope: category.rawPriceScope,
    categoryPriceMinor: category.rawPriceMinor,
    tournamentPaymentType: data.pricingPolicy.paymentType,
    tournamentEntryFeeMinor: data.pricingPolicy.entryFeeMinor,
    tournamentBaseFeeMinor: data.pricingPolicy.baseFeeMinor,
    tournamentExtraCategoryFeeMinor: data.pricingPolicy.extraCategoryFeeMinor,
    priorActiveRegistrationCount: priorOverall,
  });
  return registrationPriceMinor({ priceScope: resolution.priceScope, priceMinor: resolution.priceMinor }, 1);
}

export function PublicTournamentRegistration({ slug, locale, go, authenticated = false, onSignOut, onProfileSaved }: { slug: string; locale: Locale; go: Go; authenticated?: boolean; onSignOut?: (() => void | Promise<void>) | undefined; onProfileSaved?: (() => Promise<void>) | undefined }) {
  const [data, setData] = useState<PublicTournamentData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [communityLink, setCommunityLink] = useState<TournamentCommunityLinkConfig | null>(null);
  const [selected, setSelected] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    api<{ ok: true; config: TournamentCommunityLinkConfig }>(
      `/api/public/tournaments/${encodeURIComponent(slug)}/community-link`,
    )
      .then((result) => {
        if (alive) setCommunityLink(result.config);
      })
      .catch(() => {
        if (alive) setCommunityLink(null);
      });
    return () => { alive = false; };
  }, [slug]);
  const [teamSelections, setTeamSelections] = useState<Record<string, TeamSelection>>({});
  const [explanationCategoryId, setExplanationCategoryId] = useState<string | null>(null);
  const [regulationsOpen, setRegulationsOpen] = useState(false);
  const [regulationsAccepted, setRegulationsAccepted] = useState(false);
  const [registrationSuccess, setRegistrationSuccess] = useState<{ waitlisted: number; total: number } | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [participantData, setParticipantData] = useState<PublicParticipantsData | null>(null);
  const [openParticipantCategory, setOpenParticipantCategory] = useState<string | null>(null);
  const [participantsBusy, setParticipantsBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<PublicTournamentData>(`/api/public/tournaments/${encodeURIComponent(slug)}`));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "LOAD_FAILED");
    }
  }, [slug]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!explanationCategoryId && !regulationsOpen && !reviewOpen && !registrationSuccess && !openParticipantCategory) return;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExplanationCategoryId(null);
        setRegulationsOpen(false);
        setReviewOpen(false);
        setRegistrationSuccess(null);
        setOpenParticipantCategory(null);
      }
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [explanationCategoryId, regulationsOpen, reviewOpen, registrationSuccess, openParticipantCategory]);
  useEffect(() => { setRegulationsAccepted(false); }, [data?.regulations.version]);

  const login = () => {
    sessionStorage.setItem("huau.afterAuth", `/tournaments/${slug}`);
    go("/login");
  };

  const toggleParticipantCategory = async (categoryId: string) => {
    if (openParticipantCategory === categoryId) {
      setOpenParticipantCategory(null);
      return;
    }

    setOpenParticipantCategory(categoryId);

    if (participantData) return;

    setParticipantsBusy(true);
    try {
      setParticipantData(
        await api<PublicParticipantsData>(
          `/api/public/tournaments/${encodeURIComponent(slug)}/participants`,
        ),
      );
    } catch {
      setParticipantData(null);
    } finally {
      setParticipantsBusy(false);
    }
  };

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy("profile");
    const form = new FormData(event.currentTarget);
    try {
      const noDupr = form.get("noDupr") === "1";
      await api("/api/me/profile", { method: "PUT", body: JSON.stringify({ phone: form.get("phone") || null, birthDate: form.get("birthDate") || null, sportGender: form.get("sportGender"), duprId: noDupr ? null : String(form.get("duprId")||"").trim()||null, duprSingles: noDupr ? null : String(form.get("duprSingles")||"").trim()?Number(form.get("duprSingles")):null, duprDoubles: noDupr ? null : String(form.get("duprDoubles")||"").trim()?Number(form.get("duprDoubles")):null }) });
      await Promise.all([load(), onProfileSaved?.() ?? Promise.resolve()]);
      setNotice(tr(locale, "Perfil actualizado.", "Profile updated."));
    } catch (err) {
      setError(codeCopy(locale, err instanceof RegistrationError ? err.code : "PROFILE_UPDATE_FAILED"));
    } finally {
      setBusy("");
    }
  };

  const teamChoice = (categoryId: string): TeamSelection => teamSelections[categoryId] ?? { choice: "free", teamName: "", paymentMode: "individual" };
  const updateTeamChoice = (categoryId: string, patch: Partial<TeamSelection>) => setTeamSelections((current) => ({ ...current, [categoryId]: { ...teamChoice(categoryId), ...patch } }));

  const basket = useMemo(() => {
    if (!data) return [] as Array<{ category: PublicCategory; price: number }>;
    let priorOverall = data.activeCategoryCount;
    let priorTeam = data.activeTeamCategoryCount;
    return selected.map((id) => data.categories.find((category) => category.id === id)).filter((category): category is PublicCategory => Boolean(category)).map((category) => {
      const price = estimateCategoryPrice(data, category, priorOverall, priorTeam, teamChoice(category.id));
      priorOverall += 1;
      if (category.entryType === "team") priorTeam += 1;
      return { category, price };
    });
  }, [data, selected, teamSelections]);

  const basketTotal = basket.reduce((sum, item) => sum + item.price, 0);
  const limitAfterSelection = data?.maxCategoriesPerPlayer === null || data?.maxCategoriesPerPlayer === undefined ? null : data.activeCategoryCount + selected.length;

  const toggle = (category: PublicCategory) => {
    if (selected.includes(category.id)) {
      setSelected((current) => current.filter((id) => id !== category.id));
      return;
    }
    if (data?.maxCategoriesPerPlayer !== null && data && data.activeCategoryCount + selected.length >= data.maxCategoriesPerPlayer) {
      setError(codeCopy(locale, "MAX_CATEGORIES_REACHED"));
      return;
    }
    if (data && category.entryType === "team" && !data.teamPricing.allowAgeDivisionOverlap && (category.minAge !== null || category.maxAge !== null)) {
      const selectedAgeTeams = selected.map((id) => data.categories.find((item) => item.id === id)).filter((item) => item?.entryType === "team" && (item.minAge !== null || item.maxAge !== null)).length;
      if ((data.activeAgeTeamDivisionCount ?? 0) + selectedAgeTeams > 0) {
        setError(codeCopy(locale, "TEAM_AGE_DIVISION_OVERLAP_DISABLED"));
        return;
      }
    }
    setError("");
    setSelected((current) => [...current, category.id]);
    if (category.entryType === "team" && !teamSelections[category.id]) setTeamSelections((current) => ({ ...current, [category.id]: { choice: "free", teamName: "", paymentMode: "individual" } }));
  };

  const confirmBasket = async () => {
    if (!data || !basket.length) return;
    if (data.regulations.text.trim() && !regulationsAccepted) {
      setError(codeCopy(locale, "REGULATIONS_ACCEPTANCE_REQUIRED"));
      setRegulationsOpen(true);
      return;
    }
    const invalidTeam = basket.find(({ category }) => category.entryType === "team" && teamChoice(category.id).choice === "create" && teamChoice(category.id).paymentMode === "team_full" && data.teamPricing.fullTeamFeeMinor === null);
    if (invalidTeam) {
      setError(codeCopy(locale, "TEAM_FULL_FEE_NOT_CONFIGURED"));
      return;
    }
    setBusy("basket");
    setError("");
    setNotice("");
    setRegistrationSuccess(null);
    try {
      const result = await api<{ registrations: Array<{ status: string }> }>(`/api/tournaments/${data.tournament.id}/registrations/batch`, {
        method: "POST",
        body: JSON.stringify({ regulationsVersionAccepted: data.regulations.text.trim() ? data.regulations.version : null, selections: basket.map(({ category }) => ({ categoryId: category.id, ...(category.entryType === "team" ? { teamChoice: teamChoice(category.id).choice, teamName: teamChoice(category.id).teamName, teamPaymentMode: teamChoice(category.id).paymentMode } : {}) })) }),
      });
      const waitlisted = result.registrations.filter((registration) => registration.status === "waitlisted").length;
      setSelected([]);
      setTeamSelections({});
      setRegulationsAccepted(false);
      setReviewOpen(false);
      await load();
      setNotice("");
      setRegistrationSuccess({ waitlisted, total: result.registrations.length });
    } catch (err) {
      const code = err instanceof RegistrationError ? err.code : "REGISTRATION_FAILED";
      if (code === "REGULATIONS_VERSION_CHANGED") {
        setRegulationsAccepted(false);
        await load();
        setRegulationsOpen(true);
      }
      setError(codeCopy(locale, code));
    } finally {
      setBusy("");
    }
  };

  if (!data) return <main className="public-tournament-page public-tournament-page-v3"><PlayerPublicHeader locale={locale} go={go} authenticated={authenticated} onLogin={login} onSignOut={onSignOut}/>{error ? <div className="registration-alert">{error}</div> : <div className="public-phase-loading">{tr(locale, "Cargando torneo…", "Loading tournament…")}</div>}</main>;

  const duprNeedsAttention = Boolean(tournamentDuprViolation(data.eligibilityPolicy,data.viewer.profile,data.viewer.wildCard));
  const profileNeededSomewhere = data.viewer.authenticated && (duprNeedsAttention || data.categories.some((category) => category.registrationBlockedCode === "CATEGORY_DUPR_REQUIRED" || (!category.registrationBlockedCode && categoryNeedsProfile(category, data.viewer.profile, data.eligibilityPolicy.duprRequired, data.eligibilityPolicy.allowNoDupr))));
  const explanationCategory = explanationCategoryId ? data.categories.find((category) => category.id === explanationCategoryId) ?? null : null;
  const modalExplanation = explanationCategory
    ? explanationForPersistedFormat(explanationCategory.formatKind, explanationCategory.formatConfig, locale)
    : null;
  const organizerWhatsappHref = whatsappHref(
    data.publicInfo.contact,
    tr(locale, `Hola, te contacto desde HUAU por el torneo "${data.tournament.name}".`, `Hi, I'm contacting you from HUAU about the tournament "${data.tournament.name}".`),
  );
  const supportWhatsappHref = whatsappHref(
    data.supportWhatsapp,
    tr(locale, `Hola, necesito ayuda con HUAU en el torneo "${data.tournament.name}".`, `Hi, I need help with HUAU for the tournament "${data.tournament.name}".`),
  );

  const registrationAvailable =
    data.tournament.status === "registration_open" &&
    !data.tournament.structureLocked &&
    (!data.registrationCloseAt || Math.floor(Date.now() / 1000) <= data.registrationCloseAt);
  const categoryCurrencies = [...new Set(data.categories.map((category) => category.currency || "UYU"))];
  const categoryPrices = data.categories.map((category) => category.priceMinor);
  const minCategoryPrice = categoryPrices.length ? Math.min(...categoryPrices) : 0;
  const maxCategoryPrice = categoryPrices.length ? Math.max(...categoryPrices) : 0;
  const categoryPriceLabel =
    !categoryPrices.length
      ? "—"
      : categoryCurrencies.length > 1
        ? tr(locale, "Según categoría", "By category")
        : minCategoryPrice === maxCategoryPrice
          ? money(minCategoryPrice, categoryCurrencies[0] || "UYU", locale)
          : `${money(minCategoryPrice, categoryCurrencies[0] || "UYU", locale)} – ${money(maxCategoryPrice, categoryCurrencies[0] || "UYU", locale)}`;
  const participantCategory = openParticipantCategory
    ? data.categories.find((category) => category.id === openParticipantCategory) ?? null
    : null;
  const publishedParticipantCategory = openParticipantCategory
    ? participantData?.categories.find((category) => category.categoryId === openParticipantCategory) ?? null
    : null;

  return (
    <main className="public-tournament-page public-tournament-page-v3">
      <PlayerPublicHeader
        locale={locale}
        go={go}
        authenticated={data.viewer.authenticated || authenticated}
        onLogin={login}
        onSignOut={onSignOut}
      />
      <section
        className={`public-tournament-hero public-tournament-hero-v3 ${data.tournament.heroImageUrl ? "has-cover" : ""}`}
        style={data.tournament.heroImageUrl ? {
          backgroundImage: `linear-gradient(90deg, rgba(3,3,3,.86) 0%, rgba(3,3,3,.48) 54%, rgba(3,3,3,.30) 100%), url("${data.tournament.heroImageUrl}")`,
        } : undefined}
      >
        <div className="public-tournament-hero-content">
          <div className="public-v3-hero-topline">
            <span className={`registration-open-pill ${data.tournament.status}`}>
              {tournamentStatusCopy(locale, data.tournament.status)}
            </span>
            {data.publicParticipants && (
              <div className="public-v3-player-count">
                <strong>{data.totalPlayers}</strong>
                <span>{tr(locale, data.totalPlayers === 1 ? "jugador inscripto" : "jugadores inscriptos", data.totalPlayers === 1 ? "registered player" : "registered players")}</span>
              </div>
            )}
          </div>

          <div className="public-tournament-hero-copy">
            <h1>{data.tournament.name}</h1>
            <div className="public-tournament-hero-meta">
              <span>{date(data.tournament.startAt)}{data.tournament.endAt ? ` → ${date(data.tournament.endAt)}` : ""}</span>
              {(data.publicInfo.location || data.publicInfo.club || data.publicInfo.city) && (
                <span>{data.publicInfo.location || data.publicInfo.club || data.publicInfo.city}</span>
              )}
              <span>{data.tournament.courtCount} {tr(locale, "canchas", "courts")}</span>
            </div>
          </div>

          <div className="public-v3-hero-actions">
            <button
              className="public-v3-primary-action"
              onClick={() => document.getElementById("registration-categories")?.scrollIntoView({ behavior: "smooth", block: "start" })}
            >
              {registrationAvailable
                ? data.viewer.authenticated
                  ? tr(locale, "Elegir categorías", "Choose categories")
                  : tr(locale, "Ver categorías", "View categories")
                : tr(locale, "Ver categorías e inscriptos", "View categories and players")}
              <span aria-hidden="true">↓</span>
            </button>
            {data.viewer.authenticated && (
              <button className="public-v3-secondary-action" onClick={() => go("/app/registrations")}>
                {tr(locale, "Mis inscripciones", "My registrations")}
              </button>
            )}
          </div>
        </div>
      </section>

      <nav className="public-tournament-section-nav public-v3-section-nav" aria-label={tr(locale,"Secciones del torneo","Tournament sections")}>
        <button type="button" onClick={() => document.getElementById("tournament-info")?.scrollIntoView({ behavior:"smooth", block:"start" })}>
          {tr(locale,"Resumen","Overview")}
        </button>
        <button type="button" onClick={() => document.getElementById("registration-categories")?.scrollIntoView({ behavior:"smooth", block:"start" })}>
          {tr(locale,"Categorías","Categories")}
        </button>
        {data.regulations.text.trim() && (
          <button type="button" onClick={() => setRegulationsOpen(true)}>
            {tr(locale,"Reglamento","Regulations")}
          </button>
        )}
      </nav>

      <section className="public-v3-info" id="tournament-info">
        <div className="public-v3-info-intro">
          <h2>{tr(locale, "Sobre el torneo", "About the tournament")}</h2>
          <p>
            {data.publicInfo.description || tr(locale, "Revisá la información principal y elegí las categorías en las que querés competir.", "Review the main information and choose the categories you want to compete in.")}
          </p>
        </div>

        <div className="public-v3-facts">
          <div><span>{tr(locale, "Fecha", "Date")}</span><strong>{date(data.tournament.startAt)}{data.tournament.endAt ? ` – ${date(data.tournament.endAt)}` : ""}</strong></div>
          <div><span>{tr(locale, "Sede", "Venue")}</span><strong>{data.publicInfo.location || data.publicInfo.club || data.publicInfo.city || tr(locale, "A confirmar", "TBC")}</strong></div>
          <div><span>{tr(locale, "Inscripción", "Registration")}</span><strong>{data.registrationCloseAt ? `${tr(locale, "Hasta", "Until")} ${date(data.registrationCloseAt)}` : tournamentStatusCopy(locale, data.tournament.status)}</strong></div>
          <div><span>{tr(locale, "Entrada", "Entry")}</span><strong>{categoryPriceLabel}</strong></div>
          <div><span>{tr(locale, "Categorías", "Categories")}</span><strong>{data.categories.length}</strong></div>
        </div>

        <div className="public-v3-info-links">
          {data.publicInfo.contact && (
            organizerWhatsappHref ? (
              <a href={organizerWhatsappHref} target="_blank" rel="noreferrer">
                <span>{tr(locale, "Organizador", "Organizer")}</span>
                <strong>{tr(locale, "Contactar por WhatsApp", "Contact on WhatsApp")} ↗</strong>
              </a>
            ) : (
              <div><span>{tr(locale, "Organizador", "Organizer")}</span><strong>{data.publicInfo.contact}</strong></div>
            )
          )}
          {supportWhatsappHref && (
            <a href={supportWhatsappHref} target="_blank" rel="noreferrer">
              <span>HUAU</span>
              <strong>{tr(locale, "Soporte", "Support")} ↗</strong>
            </a>
          )}
          {communityLink?.enabled && communityLink.url && (
            <a href={communityLink.url} target="_blank" rel="noreferrer">
              <span>{tr(locale, "Comunidad", "Community")}</span>
              <strong>{communityLink.title || tr(locale, "Encontrar equipo o jugadores", "Find a team or players")} ↗</strong>
            </a>
          )}
          {data.regulations.text.trim() && (
            <button type="button" onClick={() => setRegulationsOpen(true)}>
              <span>{tr(locale, "Reglamento", "Regulations")}</span>
              <strong>{tr(locale, "Ver reglamento", "View regulations")} ↗</strong>
            </button>
          )}
        </div>
      </section>

      <AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={notice}/>
      <div className="public-v3-context-notes">
        {data.eligibilityPolicy.duprRequired && <div className="registration-limit-note">{tr(locale, `DUPR ${data.eligibilityPolicy.duprMax == null ? "requerido" : `máximo ${data.eligibilityPolicy.duprMax.toFixed(3)}`}${data.eligibilityPolicy.duprAsOfDate ? ` · referencia ${data.eligibilityPolicy.duprAsOfDate}` : ""}${data.viewer.wildCard ? " · Wild Card autorizada" : ""}`, `DUPR ${data.eligibilityPolicy.duprMax == null ? "required" : `max ${data.eligibilityPolicy.duprMax.toFixed(3)}`}${data.eligibilityPolicy.duprAsOfDate ? ` · as of ${data.eligibilityPolicy.duprAsOfDate}` : ""}${data.viewer.wildCard ? " · Wild Card authorized" : ""}`)}</div>}
        {data.viewer.authenticated && data.maxCategoriesPerPlayer !== null && <div className="registration-limit-note">{tr(locale, `Categorías: ${data.activeCategoryCount + selected.length}/${data.maxCategoriesPerPlayer}`, `Categories: ${data.activeCategoryCount + selected.length}/${data.maxCategoriesPerPlayer}`)}</div>}
      </div>
      {profileNeededSomewhere && <EligibilityProfileCard locale={locale} profile={data.viewer.profile} busy={busy === "profile"} onSave={saveProfile} allowNoDupr={data.eligibilityPolicy.allowNoDupr} />}

      <section className="public-v3-registration" id="registration-categories">
        <header className="public-v3-section-heading">
          <div>
            <h2>{tr(locale, "Categorías", "Categories")}</h2>
            <p>{tr(locale, "Elegí una o más categorías. Podés revisar cupos, formato e inscriptos antes de continuar.", "Choose one or more categories. Review capacity, format and players before continuing.")}</p>
          </div>
          <span>{data.categories.length} {tr(locale, data.categories.length === 1 ? "categoría" : "categorías", data.categories.length === 1 ? "category" : "categories")}</span>
        </header>

        <div className="public-v3-shop">
          <div className="public-v3-category-list">
            {data.categories.map((category, index) => {
              const full = category.maxEntries !== null && category.occupiedEntries >= category.maxEntries;
              const needsProfile = categoryNeedsProfile(category, data.viewer.profile, data.eligibilityPolicy.duprRequired, data.eligibilityPolicy.allowNoDupr);
              const isSelected = selected.includes(category.id);
              const explanation = explanationForPersistedFormat(category.formatKind, category.formatConfig, locale);
              const ageLabel = categoryAgeCopy(locale, category);
              return (
                <article className={`public-v3-category-row ${isSelected ? "is-selected" : ""}`} key={category.id}>
                  <span className="public-v3-category-index">{String(index + 1).padStart(2, "0")}</span>
                  <div className="public-v3-category-copy">
                    <div className="public-v3-category-titleline">
                      <h3>{category.name}</h3>
                      <div className="public-v3-category-meta">
                        <span>{categoryEntryCopy(locale, category.entryType)}</span>
                        <span>{categoryGenderCopy(locale, category.competitionGender)}</span>
                        {ageLabel && <span>{ageLabel}</span>}
                        {category.duprMax != null && <span>{tr(locale, `DUPR ${category.entryType === "individual" ? "Singles" : "Doubles"} máx. ${category.duprMax.toFixed(3)}`, `Max ${category.entryType === "individual" ? "Singles" : "Doubles"} DUPR ${category.duprMax.toFixed(3)}`)}</span>}
                      </div>
                    </div>
                    <div className="public-v3-category-detail">
                      <span>{categoryCapacityCopy(locale, category)}</span>
                      <span>{category.publicParticipantCount} {tr(locale, category.publicParticipantCount === 1 ? "inscripto" : "inscriptos", category.publicParticipantCount === 1 ? "player" : "players")}</span>
                      {category.waitlistCount > 0 && <span>{category.waitlistCount} {tr(locale,"en espera","waitlisted")}</span>}
                    </div>
                    {(category.entryType === "pair" || category.entryType === "team") && (
                      <p>{category.entryType === "pair"
                        ? tr(locale, "La pareja se puede completar después de inscribirte.", "You can complete the pair after registering.")
                        : tr(locale, "Podés quedar libre o crear un equipo como capitán.", "You can stay free or create a team as captain.")}
                      </p>
                    )}
                    <div className="public-v3-category-links">
                      {data.publicParticipants && (
                        <button type="button" onClick={() => void toggleParticipantCategory(category.id)}>
                          {tr(locale, "Ver inscriptos", "View players")} <span aria-hidden="true">↗</span>
                        </button>
                      )}
                      {explanation && (
                        <button type="button" onClick={() => setExplanationCategoryId(category.id)}>
                          {tr(locale, "Cómo se juega", "How it works")} <span aria-hidden="true">↗</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="public-v3-category-buy">
                    <strong>{money(category.priceMinor, category.currency, locale)}</strong>
                    {category.registrationBlockedCode ? (
                      <div className="public-v3-blocked">
                        <button disabled>{blockedButtonCopy(locale, category.registrationBlockedCode)}</button>
                        <small>{codeCopy(locale, category.registrationBlockedCode)}</small>
                      </div>
                    ) : !data.viewer.authenticated ? (
                      <button onClick={login}>{tr(locale, "Iniciar sesión", "Sign in")}</button>
                    ) : (
                      <button
                        className={isSelected ? "selected" : ""}
                        disabled={needsProfile}
                        onClick={() => toggle(category)}
                      >
                        {needsProfile
                          ? tr(locale, "Completá tu perfil", "Complete your profile")
                          : isSelected
                            ? tr(locale, "Seleccionada ✓", "Selected ✓")
                            : full
                              ? tr(locale, "Sumarme a espera", "Join waitlist")
                              : tr(locale, "Agregar", "Add")}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          <aside className="registration-basket public-v3-basket" id="registration-summary">
            <div className="registration-basket-head">
              <div><h2>{tr(locale, "Tu inscripción", "Your registration")}</h2></div>
              <span>{basket.length}</span>
            </div>
            {!basket.length ? (
              <div className="registration-basket-empty">{tr(locale, "Elegí una o más categorías para armar tu inscripción.", "Choose one or more categories to build your registration.")}</div>
            ) : (
              <div className="registration-basket-items">
                {basket.map(({ category, price }) => {
                  const team = teamChoice(category.id);
                  return <div className="registration-basket-item" key={category.id}>
                    <div className="registration-basket-line"><div><strong>{category.name}</strong><small>{category.entryType === "pair" ? tr(locale, "Pareja después", "Pair later") : category.entryType === "team" ? tr(locale, "Equipo", "Team") : tr(locale, "Individual", "Individual")}</small></div><strong>{money(price, category.currency, locale)}</strong></div>
                    {category.entryType === "team" && <div className="team-basket-config"><label><span>{tr(locale, "Al confirmar", "On confirmation")}</span><select value={team.choice} onChange={(event) => updateTeamChoice(category.id, { choice: event.target.value as "free" | "create" })}><option value="free">{tr(locale, "Quedar libre / esperar equipo", "Stay free / wait for team")}</option><option value="create">{tr(locale, "Crear equipo · ser capitán", "Create team · become captain")}</option></select></label>{team.choice === "create" && <><label><span>{tr(locale, "Nombre del equipo", "Team name")}</span><input value={team.teamName} onChange={(event) => updateTeamChoice(category.id, { teamName: event.target.value })} placeholder={tr(locale, "Ej. Horneros +50", "e.g. Horneros +50")} /></label><label><span>{tr(locale, "Quién paga", "Who pays")}</span><select value={team.paymentMode} onChange={(event) => updateTeamChoice(category.id, { paymentMode: event.target.value as "individual" | "team_full" })}><option value="individual">{tr(locale, "Cada jugador paga su inscripción", "Each player pays individually")}</option><option value="team_full" disabled={data.teamPricing.fullTeamFeeMinor === null}>{data.teamPricing.fullTeamFeeMinor === null ? tr(locale, "Equipo completo · precio no configurado", "Full team · fee not configured") : tr(locale, `Capitán paga equipo completo · ${money(data.teamPricing.fullTeamFeeMinor, category.currency, locale)}`, `Captain pays full team · ${money(data.teamPricing.fullTeamFeeMinor, category.currency, locale)}`)}</option></select></label></>}</div>}
                    <button className="text-button" onClick={() => toggle(category)}>{tr(locale, "Quitar", "Remove")}</button>
                  </div>;
                })}
              </div>
            )}
            <div className="registration-basket-total"><span>{tr(locale, "Total", "Total")}</span><strong>{basket.length ? money(basketTotal, basket[0]?.category.currency ?? "UYU", locale) : "$0"}</strong></div>
            {data.pricingPolicy.paymentType === "base_plus_extra" && <p className="muted">{tr(locale, "El total contempla automáticamente la tarifa base y las categorías extra.", "The total automatically includes base and extra-category pricing.")}</p>}
            <button type="button" className="registration-review-trigger" disabled={!basket.length || busy === "basket"} onClick={() => { setError(""); setReviewOpen(true); }}>
              {tr(locale, "Continuar", "Continue")} <span aria-hidden="true">→</span>
            </button>
            {limitAfterSelection !== null && data.maxCategoriesPerPlayer !== null && <small>{tr(locale, `${limitAfterSelection}/${data.maxCategoriesPerPlayer} categorías`, `${limitAfterSelection}/${data.maxCategoriesPerPlayer} categories`)}</small>}
          </aside>
        </div>
      </section>

      {openParticipantCategory && participantCategory && (
        <div
          className="public-v3-participant-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setOpenParticipantCategory(null);
          }}
        >
          <section className="public-v3-participant-sheet" role="dialog" aria-modal="true" aria-labelledby="public-v3-participant-title">
            <header>
              <div>
                <span>{tr(locale, "Inscriptos", "Players")}</span>
                <h2 id="public-v3-participant-title">{participantCategory.name}</h2>
                <p>{participantCategory.publicParticipantCount} {tr(locale, participantCategory.publicParticipantCount === 1 ? "jugador" : "jugadores", participantCategory.publicParticipantCount === 1 ? "player" : "players")}</p>
              </div>
              <button type="button" aria-label={tr(locale,"Cerrar","Close")} onClick={() => setOpenParticipantCategory(null)}>×</button>
            </header>
            <div className="public-v3-participant-scroll">
              {participantsBusy && !participantData ? (
                <div className="public-participant-empty">{tr(locale,"Cargando inscriptos…","Loading players…")}</div>
              ) : publishedParticipantCategory?.entries.length ? (
                publishedParticipantCategory.entries.map((entry, index) => (
                  <article className={`public-v3-participant-entry${entry.entryType === "pair" ? " is-pair" : ""}`} key={`${participantCategory.id}-${index}`}>
                    {entry.entryType === "team" && entry.label && <small>{entry.label}</small>}
                    {entry.entryType === "pair" && (
                      <small className="public-v3-pair-label">
                        {entry.waitlisted
                          ? tr(locale, "Pareja en lista de espera", "Waitlisted pair")
                          : entry.members.length === 2 && !entry.seeking
                            ? tr(locale, "Pareja formada", "Paired entry")
                            : tr(locale, "Pareja en formación", "Pair in progress")}
                      </small>
                    )}
                    <div className="public-v3-participant-members">
                      {entry.members.map((name, memberIndex) => (
                        <div className="public-v3-participant-member" key={`${name}-${memberIndex}`}>
                          <PlayerAvatar name={name} size="sm" />
                          <strong>{name}</strong>
                        </div>
                      ))}
                      {entry.seeking && (
                        <div className="public-v3-participant-member is-seeking">
                          <span className="public-v3-seeking-mark">+</span>
                          <strong>{entry.seeking === "partner" ? tr(locale,"Buscando pareja","Looking for partner") : tr(locale,"Buscando equipo","Looking for team")}</strong>
                        </div>
                      )}
                    </div>
                  </article>
                ))
              ) : (
                <div className="public-participant-empty">{tr(locale,"Todavía no hay inscriptos para mostrar.","No players to show yet.")}</div>
              )}
            </div>
          </section>
        </div>
      )}

      {basket.length > 0 && !reviewOpen && !regulationsOpen && !explanationCategoryId && !openParticipantCategory && (
        <button
          type="button"
          className="registration-mobile-selection"
          onClick={() => basket.some(({ category }) => category.entryType === "team") ? document.getElementById("registration-summary")?.scrollIntoView({ behavior:"smooth", block:"center" }) : setReviewOpen(true)}
        >
          <span>{basket.length} {tr(locale,basket.length===1?"categoría":"categorías",basket.length===1?"category":"categories")}</span>
          <strong>{money(basketTotal, basket[0]?.category.currency ?? "UYU", locale)}</strong>
          <b>{tr(locale,"Continuar","Continue")} →</b>
        </button>
      )}

      {explanationCategory && modalExplanation && (
        <div
          className="public-format-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setExplanationCategoryId(null);
          }}
        >
          <section
            className="public-format-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="public-format-modal-title"
          >
            <header className="public-format-modal-header">
              <div>
                <div className="eyebrow">{tr(locale, "FORMATO DE COMPETENCIA", "COMPETITION FORMAT")}</div>
                <h2 id="public-format-modal-title">{explanationCategory.name}</h2>
                <p>{tr(locale, "Así se juega esta categoría según la configuración oficial del torneo.", "This is how the category is played according to the tournament's official configuration.")}</p>
              </div>
              <button
                type="button"
                className="public-format-modal-close"
                aria-label={tr(locale, "Cerrar explicación", "Close explanation")}
                onClick={() => setExplanationCategoryId(null)}
              >
                ×
              </button>
            </header>
            <div className="public-format-modal-scroll">
              <FormatExplanationPanel
                explanation={modalExplanation}
                locale={locale}
                title={tr(locale, "Formato oficial", "Official format")}
              />
            </div>
          </section>
        </div>
      )}

      {reviewOpen && basket.length > 0 && (
        <div
          className="launch-registration-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setReviewOpen(false);
          }}
        >
          <section
            className="launch-registration-modal launch-review-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="launch-review-title"
          >
            <button
              type="button"
              className="launch-registration-close"
              aria-label={tr(locale, "Cerrar revisión", "Close review")}
              onClick={() => setReviewOpen(false)}
            >
              ×
            </button>
                        <h2 id="launch-review-title">
              {tr(locale, "Confirmá tu inscripción", "Confirm your registration")}
            </h2>
            <p>
              {tr(
                locale,
                "Revisá las categorías elegidas antes de generar la inscripción.",
                "Review the selected categories before creating the registration.",
              )}
            </p>

            <div className="launch-review-list">
              {basket.map(({ category, price }) => (
                <div className="launch-review-item" key={category.id}>
                  <div>
                    <strong>{category.name}</strong>
                    <small>
                      {category.entryType === "pair"
                        ? tr(locale, "Pareja · vínculo después", "Pair · link later")
                        : category.entryType === "team"
                          ? tr(locale, "Equipo", "Team")
                          : tr(locale, "Individual", "Individual")}
                    </small>
                  </div>
                  <strong>{money(price, category.currency, locale)}</strong>
                </div>
              ))}
            </div>

            <div className="launch-review-total">
              <span>{tr(locale, "Total previsto", "Estimated total")}</span>
              <strong>{money(basketTotal, basket[0]?.category.currency ?? "UYU", locale)}</strong>
            </div>

            {data.regulations.text.trim() && (
              <div className="launch-review-regulations">
                <label>
                  <input
                    type="checkbox"
                    checked={regulationsAccepted}
                    onChange={(event) => setRegulationsAccepted(event.target.checked)}
                  />
                  <span>{tr(locale, "Leí y acepto el reglamento del torneo.", "I have read and accept the tournament regulations.")}</span>
                </label>
                <button type="button" className="text-button" onClick={() => setRegulationsOpen(true)}>
                  {tr(locale, "Ver reglamento", "View regulations")}
                </button>
              </div>
            )}

            {error && (
              <div className="launch-review-error" role="alert" aria-live="assertive">
                <strong>{tr(locale, "No pudimos confirmar tu inscripción", "We could not confirm your registration")}</strong>
                <span>{error}</span>
              </div>
            )}
            <div className="launch-review-actions">
              <button type="button" className="ghost" onClick={() => setReviewOpen(false)}>
                {tr(locale, "Volver", "Back")}
              </button>
              <button
                type="button"
                className="light"
                disabled={busy === "basket" || (Boolean(data.regulations.text.trim()) && !regulationsAccepted)}
                aria-busy={busy === "basket"}
                onClick={() => void confirmBasket()}
              >
                <span className="huau-public-button-feedback" role="status">
                  {busy === "basket" ? <><span className="huau-public-spinner" aria-hidden="true" />{tr(locale, "Registrando inscripción…", "Submitting registration…")}</> : tr(locale, "Confirmar inscripción", "Confirm registration")}
                </span>
              </button>
            </div>
          </section>
        </div>
      )}

      {registrationSuccess && (
        <div
          className="launch-registration-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRegistrationSuccess(null);
          }}
        >
          <section
            className="launch-registration-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="launch-registration-title"
          >
            <button
              type="button"
              className="launch-registration-close"
              aria-label={tr(locale, "Cerrar confirmación", "Close confirmation")}
              onClick={() => setRegistrationSuccess(null)}
            >
              ×
            </button>
            <div className="launch-registration-check" aria-hidden="true">✓</div>
            <div className="eyebrow">HUAU TOURNAMENT</div>
            <h2 id="launch-registration-title">
              {tr(locale, "Listo, estás inscripto.", "You’re registered.")}
            </h2>
            <p>
              {registrationSuccess.waitlisted > 0
                ? tr(
                    locale,
                    `Tu inscripción quedó registrada correctamente. ${registrationSuccess.waitlisted} selección(es) quedaron en lista de espera. Desde Mis inscripciones podés seguir el estado y continuar con el pago cuando corresponda.`,
                    `Your registration was saved successfully. ${registrationSuccess.waitlisted} selection(s) joined the waitlist. Use My registrations to follow the status and continue with payment when applicable.`,
                  )
                : tr(
                    locale,
                    "Tu inscripción quedó registrada correctamente. Desde Mis inscripciones podés continuar con el pago y seguir el estado de tus categorías, pareja o equipo.",
                    "Your registration was saved successfully. Use My registrations to continue with payment and follow your categories, pair or team status.",
                  )}
            </p>
            <button
              type="button"
              className="light"
              onClick={() => {
                setRegistrationSuccess(null);
                go("/app/registrations");
              }}
            >
              {registrationSuccess.waitlisted < registrationSuccess.total
                ? tr(locale, "Continuar al pago", "Continue to payment")
                : tr(locale, "Ver Mis inscripciones", "View My registrations")}
            </button>
          </section>
        </div>
      )}

      {regulationsOpen && data.regulations.text.trim() && (
        <div
          className="public-format-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRegulationsOpen(false);
          }}
        >
          <section
            className="public-format-modal public-regulations-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="public-regulations-modal-title"
          >
            <header className="public-format-modal-header">
              <div>
                <div className="eyebrow">{tr(locale, "DOCUMENTO OFICIAL", "OFFICIAL DOCUMENT")}</div>
                <h2 id="public-regulations-modal-title">{tr(locale, "Reglamento del torneo", "Tournament regulations")}</h2>
                <p>{data.tournament.name}</p>
              </div>
              <button
                type="button"
                className="public-format-modal-close"
                aria-label={tr(locale, "Cerrar reglamento", "Close regulations")}
                onClick={() => setRegulationsOpen(false)}
              >
                ×
              </button>
            </header>
            <div className="public-format-modal-scroll">
              <div className="public-regulations-text">{data.regulations.text}</div>
            </div>
            {basket.length > 0 && data.viewer.authenticated && (
              <footer className="public-regulations-modal-footer">
                <label><input type="checkbox" checked={regulationsAccepted} onChange={(event) => setRegulationsAccepted(event.target.checked)}/><span>{tr(locale,"Leí y acepto este reglamento.","I have read and accept these regulations.")}</span></label>
                <button type="button" className="light" onClick={() => setRegulationsOpen(false)}>{tr(locale,"Continuar","Continue")}</button>
              </footer>
            )}
          </section>
        </div>
      )}
    </main>
  );
}

type Invitation = {
  id: string;
  kind: "pair" | "team";
  expiresAt: number;
  tournamentId: string;
  tournamentName: string;
  slug: string;
  categoryName: string;
  entryType: "pair" | "team";
  competitionGender: string | null;
  minAge: number | null;
  maxAge: number | null;
  inviterName: string;
  teamName: string | null;
};

type RegistrationMember = { personId: string; name: string; email: string | null; memberRole: string; status: string; userId: string | null };
type OutgoingInvitation = { id: string; targetRegistrationId: string; targetName: string; status: string; expiresAt: number };
type Candidate = { registrationId: string; userId: string; status: string; finalAmountMinor: number; name: string; email: string; invitationStatus: string | null; paymentReady: boolean; isManual?: boolean };

type ManagedRegistration = {
  id: string;
  registrationNumber: number;
  status: string;
  participantCount: number;
  finalAmountMinor: number;
  currency: string | null;
  waitlistPosition: number | null;
  tournamentId: string;
  tournamentName: string;
  slug: string;
  categoryName: string;
  categoryId: string;
  entryType: "individual" | "pair" | "team";
  entryName: string | null;
  entryId: string | null;
  isOwner: number;
  viewerRole: string | null;
  groupingState: "ready" | "free" | "paired" | "captain" | "member";
  members: RegistrationMember[];
  outgoingInvitations: OutgoingInvitation[];
  rosterMin: number | null;
  rosterMax: number | null;
  teamPaymentMode: "individual" | "team_full" | null;
  teamFullFeeMinor: number | null;
  coveredByRegistrationId: string | null;
  covered: boolean;
  canSearch: boolean;
  formatKind: "standard" | "team" | null;
  formatConfig: unknown;
  explanationSchemaVersion: number | null;
  pendingCancellationRequest: { id: string; reason: string | null; netPaidMinor: number; createdAt: number } | null;
};

type MyData = { ok: true; profile: PlayerProfile | null; registrations: ManagedRegistration[]; invitations: Invitation[] };

function registrationStatusCopy(locale: Locale, status: string) {
  const values: Record<string, [string, string]> = {
    confirmed: ["Confirmada", "Confirmed"],
    awaiting_payment: ["Pago pendiente", "Payment pending"],
    waitlisted: ["Lista de espera", "Waitlisted"],
    cancelled: ["Cancelada", "Cancelled"],
    rejected: ["Rechazada", "Rejected"],
  };
  return values[status]?.[locale === "es" ? 0 : 1] ?? status.replaceAll("_", " ");
}

export function MyTournamentRegistrations({ locale, go, onProfileSaved }: { locale: Locale; go: Go; onProfileSaved?: () => Promise<void> }) {
  const [data, setData] = useState<MyData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [profileNeeded, setProfileNeeded] = useState(false);
  const [candidates, setCandidates] = useState<Record<string, Candidate[]>>({});
  const [teamBuilderId, setTeamBuilderId] = useState("");
  const [teamName, setTeamName] = useState("");
  const [teamPaymentMode, setTeamPaymentMode] = useState<"individual" | "team_full">("individual");

  const load = useCallback(async () => {
    try { setData(await api<MyData>("/api/me/tournament-registrations")); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : "LOAD_FAILED"); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const invitationNeedsMissingProfile = useMemo(() => Boolean(data?.invitations.some((invitation) => categoryNeedsProfile(invitation, data.profile))), [data]);

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setBusy("profile"); const form = new FormData(event.currentTarget);
    try { await api("/api/me/profile", { method: "PUT", body: JSON.stringify({ phone: form.get("phone") || null, birthDate: form.get("birthDate") || null, sportGender: form.get("sportGender"), duprId: String(form.get("duprId")||"").trim()||null, duprSingles: String(form.get("duprSingles")||"").trim()?Number(form.get("duprSingles")):null, duprDoubles: String(form.get("duprDoubles")||"").trim()?Number(form.get("duprDoubles")):null }) }); setProfileNeeded(false); showActionNotice(locale,"success",tr(locale,"Perfil guardado.","Profile saved.")); await Promise.all([load(), onProfileSaved?.() ?? Promise.resolve()]); }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "PROFILE_UPDATE_FAILED")); }
    finally { setBusy(""); }
  };

  const respond = async (id: string, response: "accept" | "decline") => {
    setBusy(id); setError("");
    try { await api(`/api/registration-match-invitations/${id}/respond`, { method: "POST", body: JSON.stringify({ response }) }); setProfileNeeded(false); showActionNotice(locale,"success",tr(locale,"Respuesta registrada.","Response recorded.")); await load(); }
    catch (e) { const code = e instanceof RegistrationError ? e.code : "INVITATION_FAILED"; setError(codeCopy(locale, code)); if (["PROFILE_REQUIRED", "BIRTH_DATE_REQUIRED", "SPORT_GENDER_REQUIRED"].includes(code)) setProfileNeeded(true); }
    finally { setBusy(""); }
  };

  const cancel = async (id: string) => {
    if (!window.confirm(tr(locale, "¿Cancelar esta inscripción? Si ya existe un pago, se enviará una solicitud al organizador y la participación seguirá activa hasta que la resuelva.", "Cancel this registration? If a payment already exists, a request will be sent to the organizer and participation stays active until reviewed."))) return;
    const reason = window.prompt(tr(locale, "Motivo de cancelación (opcional)", "Cancellation reason (optional)"));
    if (reason === null) return;
    setBusy(id);
    try {
      const result = await api<{ ok: true; cancellationRequested?: boolean }>(`/api/tournament-registrations/${id}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
      if (result.cancellationRequested) showActionNotice(locale,"warning",tr(locale, "Solicitud enviada. El organizador debe resolver la cancelación y, si corresponde, la devolución.", "Request sent. The organizer must review the cancellation and any applicable refund."));
      else showActionNotice(locale,"success",tr(locale,"Inscripción cancelada.","Registration cancelled."));
      await load();
    }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "CANCEL_FAILED")); }
    finally { setBusy(""); }
  };
  const cancelAll = async (tournamentId: string, tournamentName: string, count: number) => {
    if (!window.confirm(tr(locale, `¿Cancelar tus ${count} inscripciones activas en ${tournamentName}? Las categorías pagadas quedarán activas hasta que el organizador resuelva la solicitud y la devolución que corresponda.`, `Cancel your ${count} active registrations in ${tournamentName}? Paid categories remain active until the organizer reviews the request and any applicable refund.`))) return;
    const reason = window.prompt(tr(locale, "Motivo de cancelación total (opcional)", "Reason for cancelling all registrations (optional)"));
    if (reason === null) return;
    setBusy(`cancel-all-${tournamentId}`);
    try {
      const result = await api<{ ok: true; total: number; cancelledNow: number; requestsCreated: number; requestsAlreadyPending: number }>(`/api/tournaments/${tournamentId}/registrations/cancel-all`, { method: "POST", body: JSON.stringify({ reason }) });
      if (result.requestsCreated + result.requestsAlreadyPending > 0) showActionNotice(locale,"warning",tr(locale, `Se cancelaron ${result.cancelledNow} inscripción(es) sin saldo y ${result.requestsCreated + result.requestsAlreadyPending} quedaron solicitadas para revisión del organizador.`, `${result.cancelledNow} unpaid registration(s) were cancelled and ${result.requestsCreated + result.requestsAlreadyPending} were sent for organizer review.`));
      else showActionNotice(locale,"success",tr(locale,"Inscripciones canceladas.","Registrations cancelled."));
      await load();
    }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "CANCEL_FAILED")); }
    finally { setBusy(""); }
  };

  const leaveGroup = async (registration: ManagedRegistration) => {
    const message = registration.entryType === "pair" ? tr(locale, "¿Desvincular esta pareja? Ambos seguirán inscriptos y quedarán libres para buscar otra pareja.", "Unlink this pair? Both players remain registered and become free again.") : registration.groupingState === "captain" ? tr(locale, "¿Disolver el equipo? Los integrantes seguirán inscriptos y quedarán libres.", "Dissolve this team? Members remain registered and become free.") : tr(locale, "¿Salir del equipo? Tu inscripción seguirá activa y quedarás libre.", "Leave the team? Your registration stays active and you become free.");
    if (!window.confirm(message)) return;
    setBusy(`leave-${registration.id}`);
    try { await api(`/api/tournament-registrations/${registration.id}/leave-group`, { method: "POST", body: "{}" }); showActionNotice(locale,"success",tr(locale,"Vínculo actualizado.","Grouping updated.")); await load(); }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "LEAVE_FAILED")); }
    finally { setBusy(""); }
  };

  const search = async (registration: ManagedRegistration) => {
    if (candidates[registration.id]) { setCandidates((current) => { const next = { ...current }; delete next[registration.id]; return next; }); return; }
    setBusy(`search-${registration.id}`);
    try { const result = await api<{ candidates: Candidate[] }>(`/api/tournament-registrations/${registration.id}/candidates`); setCandidates((current) => ({ ...current, [registration.id]: result.candidates })); }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "MATCHING_FAILED")); }
    finally { setBusy(""); }
  };

  const invite = async (registrationId: string, targetRegistrationId: string) => {
    setBusy(`invite-${targetRegistrationId}`);
    try { await api(`/api/tournament-registrations/${registrationId}/match-invitations`, { method: "POST", body: JSON.stringify({ targetRegistrationId }) }); showActionNotice(locale,"success",tr(locale,"Invitación enviada.","Invitation sent.")); const result = await api<{ candidates: Candidate[] }>(`/api/tournament-registrations/${registrationId}/candidates`); setCandidates((current) => ({ ...current, [registrationId]: result.candidates })); await load(); }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "INVITATION_FAILED")); }
    finally { setBusy(""); }
  };

  const cancelInvite = async (registrationId: string, invitationId: string) => {
    setBusy(`cancel-invite-${invitationId}`);
    try { await api(`/api/registration-match-invitations/${invitationId}`, { method: "DELETE" }); showActionNotice(locale,"success",tr(locale,"Invitación cancelada.","Invitation cancelled.")); await load(); if (candidates[registrationId]) { const result = await api<{ candidates: Candidate[] }>(`/api/tournament-registrations/${registrationId}/candidates`); setCandidates((current) => ({ ...current, [registrationId]: result.candidates })); } }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "INVITATION_FAILED")); }
    finally { setBusy(""); }
  };

  const createTeam = async (registrationId: string) => {
    if (!teamName.trim()) { setError(tr(locale, "Poné un nombre para el equipo.", "Enter a team name.")); return; }
    setBusy(`team-${registrationId}`);
    try { await api(`/api/tournament-registrations/${registrationId}/team`, { method: "POST", body: JSON.stringify({ teamName, paymentMode: teamPaymentMode }) }); setTeamBuilderId(""); setTeamName(""); setTeamPaymentMode("individual"); showActionNotice(locale,"success",tr(locale,"Equipo creado.","Team created.")); await load(); }
    catch (e) { setError(codeCopy(locale, e instanceof RegistrationError ? e.code : "TEAM_CREATE_FAILED")); }
    finally { setBusy(""); }
  };

  const currentRegistrations = data?.registrations.filter((registration) => !["cancelled", "rejected"].includes(registration.status)) ?? [];
  const registrationHistory = data?.registrations.filter((registration) => ["cancelled", "rejected"].includes(registration.status)) ?? [];
  const cancellableTournamentGroups = [...new Map(currentRegistrations.filter((registration) => registration.isOwner === 1).map((registration) => [registration.tournamentId, registration])).values()].map((seed) => ({
    tournamentId: seed.tournamentId,
    tournamentName: seed.tournamentName,
    count: currentRegistrations.filter((registration) => registration.isOwner === 1 && registration.tournamentId === seed.tournamentId).length,
  })).filter((group) => group.count > 1);

  const currentTournamentGroups = currentRegistrations.reduce<Array<{
    tournamentId: string;
    tournamentName: string;
    slug: string;
    registrations: ManagedRegistration[];
  }>>((groups, registration) => {
    const existing = groups.find((group) => group.tournamentId === registration.tournamentId);
    if (existing) {
      existing.registrations.push(registration);
    } else {
      groups.push({
        tournamentId: registration.tournamentId,
        tournamentName: registration.tournamentName,
        slug: registration.slug,
        registrations: [registration],
      });
    }
    return groups;
  }, []);

  return (
    <main className="dashboard my-registrations-page my-registrations-page-v3">
      <section className="dashboard-head"><div><h1>{tr(locale, "Mis inscripciones", "My registrations")}</h1><p className="muted">{tr(locale, "Tus torneos, categorías, pagos y vínculos en un mismo lugar.", "Your tournaments, categories, payments and pairings in one place.")}</p></div></section>
      <AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={""}/>
      {(profileNeeded || invitationNeedsMissingProfile) && <EligibilityProfileCard locale={locale} profile={data?.profile ?? null} busy={busy === "profile"} onSave={saveProfile} compact />}

      {data?.invitations.length ? <section className="panel"><div className="panel-title"><div><h2>{tr(locale, "Invitaciones pendientes", "Pending invitations")}</h2><p className="muted">{tr(locale, "Aceptar vincula tu inscripción existente; no crea una inscripción nueva.", "Accepting links your existing registration; it does not create a new one.")}</p></div><span>{data.invitations.length}</span></div><div className="registration-list">{data.invitations.map((invitation) => <article className="registration-row" key={invitation.id}><div><span className="pill">{invitation.kind}</span><strong>{invitation.kind === "pair" ? tr(locale, `${invitation.inviterName} quiere formar pareja contigo`, `${invitation.inviterName} wants to pair with you`) : tr(locale, `${invitation.inviterName} te invita a ${invitation.teamName || "su equipo"}`, `${invitation.inviterName} invites you to ${invitation.teamName || "their team"}`)}</strong><small>{invitation.tournamentName} · {invitation.categoryName}</small></div><div className="form-actions"><button className="ghost small" disabled={busy === invitation.id} onClick={() => void respond(invitation.id, "decline")}>{tr(locale, "Rechazar", "Decline")}</button><button className="light small" disabled={busy === invitation.id} onClick={() => void respond(invitation.id, "accept")}>{tr(locale, "Aceptar", "Accept")}</button></div></article>)}</div></section> : null}

      <section className="panel"><div className="panel-title"><div><h2>{tr(locale, "Inscripciones actuales", "Current registrations")}</h2><p className="muted">{tr(locale, "Sólo aparecen acá tus participaciones vigentes. Las canceladas quedan guardadas aparte como historial.", "Only current participation appears here. Cancelled registrations are kept separately as history.")}</p></div><span>{currentRegistrations.length}</span></div>{cancellableTournamentGroups.length > 0 && <div className="registration-cancel-all-list">{cancellableTournamentGroups.map((group) => <div key={group.tournamentId}><div><strong>{group.tournamentName}</strong><span>{group.count} {tr(locale, "inscripciones activas", "active registrations")}</span></div><button className="ghost small" disabled={busy === `cancel-all-${group.tournamentId}`} onClick={() => void cancelAll(group.tournamentId, group.tournamentName, group.count)}>{tr(locale, "Cancelar todas", "Cancel all")}</button></div>)}</div>}<div className="my-tournament-groups">{currentRegistrations.length ? currentTournamentGroups.map((group) => <section className="my-tournament-group" key={group.tournamentId}><header className="my-tournament-group-head"><div><h2>{group.tournamentName}</h2><span>{group.registrations.length} {tr(locale, group.registrations.length === 1 ? "categoría" : "categorías", group.registrations.length === 1 ? "category" : "categories")}</span></div><button className="ghost small" onClick={() => go(`/tournaments/${group.slug}`)}>{tr(locale,"Ver torneo","View tournament")}</button></header><div className="registration-list">{group.registrations.map((registration) => {
        const active = !["cancelled", "rejected"].includes(registration.status);
        const registrationCandidates = candidates[registration.id];
        const explanation = explanationForPersistedFormat(registration.formatKind, registration.formatConfig, locale);
        return <article className="registration-card" key={`${registration.id}-${registration.isOwner}`}>
          <div className="registration-card-head"><button className="registration-main" onClick={() => go(`/tournaments/${registration.slug}`)}><span className={`pill status-${registration.status}`}>#{registration.registrationNumber} · {registrationStatusCopy(locale, registration.status)}</span><strong>{registration.categoryName}</strong><small>{registration.entryType === "pair" ? registration.groupingState === "paired" ? tr(locale, "Pareja asignada", "Partner assigned") : tr(locale, "Buscando pareja", "Looking for partner") : registration.entryType === "team" ? registration.groupingState === "free" ? tr(locale, "Libre / sin equipo", "Free agent / no team") : `${registration.entryName || tr(locale, "Equipo", "Team")} · ${registration.groupingState}` : tr(locale, "Individual", "Individual")} · {money(registration.finalAmountMinor, registration.currency, locale)}</small></button><div className="form-actions">{registration.isOwner === 1 && active && (registration.pendingCancellationRequest ? <span className="pill">{tr(locale, "Cancelación solicitada", "Cancellation requested")}</span> : <button className="ghost small" disabled={busy === registration.id} onClick={() => void cancel(registration.id)}>{tr(locale, "Cancelar inscripción", "Cancel registration")}</button>)}{registration.isOwner === 0 && active && registration.entryType !== "individual" && <button className="ghost small" disabled={busy === `leave-${registration.id}`} onClick={() => void leaveGroup(registration)}>{tr(locale, "Salir", "Leave")}</button>}</div></div>

          {registration.entryType !== "individual" && registration.members.length > 0 && <div className="registration-entry-manager"><div className="registration-member-grid">{registration.members.map((member) => <div className="registration-member" key={member.personId}><span className="pill">{member.memberRole}</span><strong>{member.name}</strong><small>{member.email || tr(locale, "Cuenta HUAU", "HUAU account")}</small></div>)}</div></div>}

          {registration.isOwner === 1 && active && registration.entryType === "pair" && registration.groupingState === "free" && <div className="registration-group-actions"><div><strong>{tr(locale, "Buscando pareja", "Looking for partner")}</strong><p className="muted">{tr(locale, "HUAU muestra sólo jugadores inscriptos en esta misma categoría que todavía están libres.", "HUAU only shows registered players in this category who are still free.")}</p></div><button className="light small" disabled={busy === `search-${registration.id}`} onClick={() => void search(registration)}>{candidates[registration.id] ? tr(locale, "Cerrar búsqueda", "Close search") : tr(locale, "Buscar pareja", "Find partner")}</button></div>}

          {registration.isOwner === 1 && active && registration.entryType === "team" && registration.groupingState === "free" && <div className="registration-group-actions"><div><strong>{tr(locale, "Libre / sin equipo", "Free agent / no team")}</strong><p className="muted">{tr(locale, "Podés esperar una invitación o crear un equipo y pasar a ser capitán.", "Wait for an invitation or create a team and become captain.")}</p></div><button className="light small" onClick={() => setTeamBuilderId(teamBuilderId === registration.id ? "" : registration.id)}>{tr(locale, "Crear equipo", "Create team")}</button></div>}

          {teamBuilderId === registration.id && <div className="registration-team-builder"><label><span>{tr(locale, "Nombre del equipo", "Team name")}</span><input value={teamName} onChange={(event) => setTeamName(event.target.value)} /></label><label><span>{tr(locale, "Modalidad de pago", "Payment mode")}</span><select value={teamPaymentMode} onChange={(event) => setTeamPaymentMode(event.target.value as "individual" | "team_full")}><option value="individual">{tr(locale, "Cada jugador paga individual", "Each player pays individually")}</option><option value="team_full" disabled={registration.teamFullFeeMinor === null}>{registration.teamFullFeeMinor === null ? tr(locale, "Equipo completo · precio no configurado", "Full team · fee not configured") : tr(locale, `Capitán paga equipo completo · ${money(registration.teamFullFeeMinor, registration.currency, locale)}`, `Captain pays full team · ${money(registration.teamFullFeeMinor, registration.currency, locale)}`)}</option></select></label><button className="light small" disabled={busy === `team-${registration.id}`} onClick={() => void createTeam(registration.id)}>{tr(locale, "Crear", "Create")}</button></div>}

          {registration.isOwner === 1 && active && registration.entryType === "team" && registration.groupingState === "captain" && <div className="registration-group-actions"><div><strong>{registration.entryName}</strong><p className="muted">{tr(locale, `Capitán · ${registration.teamPaymentMode === "team_full" ? "pagás el equipo completo" : "cada integrante paga lo suyo"}`, `Captain · ${registration.teamPaymentMode === "team_full" ? "you cover the full team" : "each member pays individually"}`)}{registration.rosterMin !== null ? ` · ${registration.members.length}/${registration.rosterMin} min` : ""}</p></div><div className="form-actions"><button className="light small" disabled={busy === `search-${registration.id}`} onClick={() => void search(registration)}>{candidates[registration.id] ? tr(locale, "Cerrar jugadores", "Close players") : tr(locale, "Buscar jugadores", "Find players")}</button><button className="ghost small" disabled={busy === `leave-${registration.id}`} onClick={() => void leaveGroup(registration)}>{tr(locale, "Disolver equipo", "Dissolve team")}</button></div></div>}

          {registration.isOwner === 1 && active && registration.entryType === "pair" && registration.groupingState === "paired" && <div className="registration-group-actions"><div><strong>{tr(locale, "Pareja confirmada", "Pair linked")}</strong><p className="muted">{registration.members.map((member) => member.name).join(" · ")}</p></div><button className="ghost small" disabled={busy === `leave-${registration.id}`} onClick={() => void leaveGroup(registration)}>{tr(locale, "Desvincular pareja", "Unlink pair")}</button></div>}

          {registration.isOwner === 1 && active && registration.entryType === "team" && registration.groupingState === "member" && <div className="registration-group-actions"><div><strong>{registration.entryName}</strong><p className="muted">{tr(locale, "Integrante del equipo", "Team member")}</p></div><button className="ghost small" disabled={busy === `leave-${registration.id}`} onClick={() => void leaveGroup(registration)}>{tr(locale, "Salir del equipo", "Leave team")}</button></div>}

          {registrationCandidates && <div className="registration-candidate-list">{registrationCandidates.length ? registrationCandidates.map((candidate) => <div className="registration-candidate" key={candidate.registrationId}><div><strong>{candidate.name}</strong><small>{candidate.status === "awaiting_payment" ? tr(locale, "Pago pendiente", "Payment pending") : tr(locale, "Inscripción activa", "Active registration")}</small></div><button className={candidate.invitationStatus === "pending" ? "ghost small" : "light small"} disabled={candidate.invitationStatus === "pending" || busy === `invite-${candidate.registrationId}`} onClick={() => void invite(registration.id, candidate.registrationId)}>{candidate.invitationStatus === "pending" ? tr(locale, candidate.isManual?"Solicitud a administrador enviada":"Invitación enviada", candidate.isManual?"Admin request sent":"Invitation sent") : tr(locale, candidate.isManual?"Solicitar al administrador":"Invitar", candidate.isManual?"Request admin approval":"Invite")}</button></div>) : <div className="empty-state compact">{tr(locale, "No hay jugadores libres por ahora.", "No free players yet.")}</div>}</div>}

          {registration.outgoingInvitations.length > 0 && <div className="registration-outgoing"><span className="muted">{tr(locale, "Invitaciones enviadas", "Sent invitations")}</span>{registration.outgoingInvitations.map((invitation) => <div key={invitation.id}><span>{invitation.targetName}</span><button className="text-button" disabled={busy === `cancel-invite-${invitation.id}`} onClick={() => void cancelInvite(registration.id, invitation.id)}>{tr(locale, "Cancelar", "Cancel")}</button></div>)}</div>}

          {registration.covered && <div className="registration-payment-note covered"><strong>{tr(locale, "Cubierto por el capitán", "Covered by captain")}</strong><span>{tr(locale, "Tu participación está asociada a un equipo con pago completo.", "Your participation is covered by a full-team payment.")}</span></div>}
          {!registration.covered && registration.status === "awaiting_payment" && <div className="registration-payment-note"><strong>{tr(locale, "Pago pendiente", "Payment pending")}</strong><span>{tr(locale, "La inscripción ya existe. El pago se confirma cuando el organizador o el medio habilitado lo aprueba.", "Your registration already exists. Payment is confirmed when the organizer or enabled payment method approves it.")}</span></div>}
          {explanation && <details className="registration-format-explanation"><summary>{tr(locale, "Cómo se juega esta categoría", "How this category works")}</summary><FormatExplanationPanel explanation={explanation} locale={locale} compact title={registration.categoryName}/></details>}
        </article>;
      })}</div></section>) : <div className="empty-state">{tr(locale, "No tenés inscripciones vigentes.", "You do not have current registrations.")}</div>}</div></section>

      {registrationHistory.length > 0 && <section className="panel registration-history-panel"><div className="panel-title"><div><h2>{tr(locale, "Cancelaciones e historial", "Cancellations & history")}</h2><p className="muted">{tr(locale, "Se conserva para trazabilidad. No cuenta como participación activa ni aparece en la operación del torneo.", "Kept for traceability. It does not count as active participation or appear in tournament operations.")}</p></div><span>{registrationHistory.length}</span></div><div className="registration-history-list">{registrationHistory.map((registration) => <article className="registration-history-row" key={`history-${registration.id}-${registration.isOwner}`}><div><span className={`pill status-${registration.status}`}>#{registration.registrationNumber} · {registrationStatusCopy(locale, registration.status)}</span><strong>{registration.tournamentName} · {registration.categoryName}</strong><small>{money(registration.finalAmountMinor, registration.currency, locale)}</small></div><span className="history-state">{registration.status === "cancelled" ? tr(locale, "Cancelada", "Cancelled") : tr(locale, "Rechazada", "Rejected")}</span></article>)}</div></section>}
    </main>
  );
}

type AdminRegistration = ManagedRegistration & { priceScope: string; baseAmountMinor: number; discountMinor: number; createdAt: number; userName: string; userEmail: string; isManual?: boolean };
type AdminData = { ok: true; publicUrl: string; registrations: AdminRegistration[] };

type AdminRegistrationTableProps = {
  rows: AdminRegistration[];
  locale: Locale;
  busy: string;
  allowActions: boolean;
  promote: (id: string) => Promise<void>;
  discount: (id: string) => Promise<void>;
  courtesy: (id: string) => Promise<void>;
  restoreCharge: (registration: AdminRegistration) => Promise<void>;
};

function adminGroupingCopy(registration: AdminRegistration, locale: Locale) {
  if (registration.entryType === "pair") return registration.groupingState === "paired" ? registration.members.map((member) => member.name).join(" / ") : tr(locale, "Libre · buscando pareja", "Free · looking for partner");
  if (registration.entryType === "team") return registration.entryName ? `${registration.entryName} · ${registration.groupingState}` : tr(locale, "Libre · sin equipo", "Free · no team");
  return tr(locale, "Individual", "Individual");
}

function AdminRegistrationTable({ rows, locale, busy, allowActions, promote, discount, courtesy, restoreCharge }: AdminRegistrationTableProps) {
  if (!rows.length) return <div className="empty-state compact">{tr(locale, "No hay registros en este apartado.", "No records in this section.")}</div>;
  return <div className="registration-admin-table"><div className="registration-admin-head"><span>#</span><span>{tr(locale, "Jugador", "Player")}</span><span>{tr(locale, "Categoría / vínculo", "Category / group")}</span><span>{tr(locale, "Estado", "Status")}</span><span>{tr(locale, "Importe", "Amount")}</span><span></span></div>{rows.map((registration) => <div className={`registration-admin-row${allowActions ? "" : " history"}`} key={registration.id}><span>{registration.isManual?tr(locale,"Manual","Manual"):registration.registrationNumber}</span><div><strong>{registration.userName}</strong><small>{registration.userEmail}</small></div><div><strong>{registration.categoryName}</strong><small>{adminGroupingCopy(registration, locale)}</small></div><span><b className={`pill status-${registration.status}`}>{registration.status}</b>{registration.covered && <small>{tr(locale, "cubierto", "covered")}</small>}</span><span>{money(registration.finalAmountMinor, registration.currency, locale)}{registration.discountMinor > 0 && <small> − {money(registration.discountMinor, registration.currency, locale)}</small>}</span><div className="form-actions">{allowActions && !registration.isManual && <>{registration.status === "waitlisted" && <button className="light small" disabled={busy === registration.id} onClick={() => void promote(registration.id)}>{tr(locale, "Promover", "Promote")}</button>}<button className="ghost small" disabled={busy === registration.id} onClick={() => void discount(registration.id)}>{tr(locale, "Descuento", "Discount")}</button><button className="ghost small" disabled={busy === registration.id} onClick={() => void courtesy(registration.id)}>{tr(locale, "Cortesía", "Courtesy")}</button>{registration.discountMinor > 0 && <button className="ghost small" disabled={busy === registration.id} onClick={() => void restoreCharge(registration)}>{tr(locale, "Restaurar cobro", "Restore charge")}</button>}</>}</div></div>)}</div>;
}

export function TournamentRegistrationAdmin({ tournamentId, locale }: { tournamentId: string; locale: Locale }) {
  const [data, setData] = useState<AdminData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => { try { setData(await api<AdminData>(`/api/admin/tournaments/${tournamentId}/registrations`)); setError(""); } catch (e) { setError(e instanceof Error ? e.message : "LOAD_FAILED"); } }, [tournamentId]);
  useEffect(() => { void load(); }, [load]);
  const promote = async (id: string) => { setBusy(id); try { await api(`/api/admin/registrations/${id}/promote`, { method: "POST", body: "{}" }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "PROMOTE_FAILED"); } finally { setBusy(""); } };
  const courtesy = async (id: string) => { const note = window.prompt(tr(locale, "Motivo de cortesía (opcional)", "Courtesy reason (optional)")); if (note === null) return; setBusy(id); try { await api(`/api/admin/registrations/${id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "courtesy", amountMinor: 0, note }) }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "ADJUSTMENT_FAILED"); } finally { setBusy(""); } };
  const restoreCharge = async (registration: AdminRegistration) => { if (!window.confirm(tr(locale, "¿Restaurar el importe original? La inscripción volverá a pago pendiente si corresponde.", "Restore the original amount? The registration will return to awaiting payment when applicable."))) return; setBusy(registration.id); try { await api(`/api/admin/registrations/${registration.id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "fixed_total", amountMinor: registration.baseAmountMinor, note: tr(locale, "Cortesía/descuento revertido por administrador", "Courtesy/discount reverted by administrator") }) }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "ADJUSTMENT_FAILED"); } finally { setBusy(""); } };
  const discount = async (id: string) => { const value = window.prompt(tr(locale, "Descuento en pesos (ej. 200)", "Discount amount (e.g. 200)")); if (value === null) return; setBusy(id); try { await api(`/api/admin/registrations/${id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "discount", amountMinor: Math.round(Number(value) * 100) }) }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "ADJUSTMENT_FAILED"); } finally { setBusy(""); } };
  const copyLink = async () => { if (data) await navigator.clipboard.writeText(`${window.location.origin}${data.publicUrl}`); };
  const active = data?.registrations.filter((registration) => registration.status === "confirmed") ?? [];
  const pending = data?.registrations.filter((registration) => !["confirmed", "cancelled", "rejected"].includes(registration.status)) ?? [];
  const history = data?.registrations.filter((registration) => ["cancelled", "rejected"].includes(registration.status)) ?? [];

  return <section className="tpw-stack"><article className="panel"><div className="panel-title"><div><div className="eyebrow">ONLINE REGISTRATION</div><h2>{tr(locale, "Inscripciones del torneo", "Tournament registrations")}</h2><p>{tr(locale, "La operación vigente queda separada del historial. Cancelaciones y rechazos se conservan sin mezclarse con los jugadores efectivos.", "Current operations are separated from history. Cancellations and rejections are preserved without mixing with effective players.")}</p></div><button className="ghost small" onClick={() => void copyLink()}>{tr(locale, "Copiar link público", "Copy public link")}</button></div><AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={""}/></article>
    <article className="panel registration-admin-section"><div className="panel-title"><div><h2>{tr(locale, "Jugadores efectivos", "Effective players")}</h2><p className="muted">{tr(locale, "Inscripciones confirmadas que forman parte de la operación actual del torneo.", "Confirmed registrations that are part of current tournament operations.")}</p></div><span>{active.length}</span></div><AdminRegistrationTable rows={active} locale={locale} busy={busy} allowActions promote={promote} discount={discount} courtesy={courtesy} restoreCharge={restoreCharge}/></article>
    <article className="panel registration-admin-section"><div className="panel-title"><div><h2>{tr(locale, "En proceso", "In progress")}</h2><p className="muted">{tr(locale, "Pago pendiente, búsqueda de pareja/equipo o lista de espera. Requieren seguimiento pero todavía no son bajas.", "Awaiting payment, pairing/team formation, or waitlist. They need follow-up but are not cancellations.")}</p></div><span>{pending.length}</span></div><AdminRegistrationTable rows={pending} locale={locale} busy={busy} allowActions promote={promote} discount={discount} courtesy={courtesy} restoreCharge={restoreCharge}/></article>
    <article className="panel registration-admin-section registration-history-panel"><div className="panel-title"><div><h2>{tr(locale, "Cancelaciones e historial", "Cancellations & history")}</h2><p className="muted">{tr(locale, "Historial no operativo. Se conserva para auditoría y para que Phase 7 pueda asociar solicitudes de cancelación y reembolsos sin perder trazabilidad.", "Non-operational history. It is preserved for audit and so Phase 7 can attach cancellation requests and refunds without losing traceability.")}</p></div><span>{history.length}</span></div><AdminRegistrationTable rows={history} locale={locale} busy={busy} allowActions={false} promote={promote} discount={discount} courtesy={courtesy} restoreCharge={restoreCharge}/></article>
  </section>;
}

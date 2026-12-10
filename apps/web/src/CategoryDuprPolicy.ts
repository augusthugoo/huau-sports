/** DUPR account identity and modality ratings are independent. */
export type CategoryDuprRule = { entryType: string; duprMax?: number | null };
export type DeclaredDupr = { duprSingles: number | null; duprDoubles: number | null; duprId?: string | null };
export type CategoryDuprViolation = "CATEGORY_DUPR_REQUIRED" | "CATEGORY_DUPR_LIMIT_EXCEEDED";
export type TournamentDuprRule = { duprRequired: number | boolean; duprMax: number | null; allowNoDupr: number | boolean };
export type TournamentDuprViolation = "DUPR_REQUIRED" | "DUPR_LIMIT_EXCEEDED";

export function categoryDuprMode(entryType: string): "duprSingles" | "duprDoubles" | null {
  return entryType === "individual" ? "duprSingles" : entryType === "pair" ? "duprDoubles" : null;
}

export function isValidCategoryDuprMax(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8 && Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-8);
}

export function hasDuprId(profile: DeclaredDupr | null): boolean {
  return typeof profile?.duprId === "string" && profile.duprId.trim().length > 0 && profile.duprId.trim().length <= 80;
}

/** Null and legacy zero both mean NR, never a fabricated numeric rating. */
export function isDuprNR(value: unknown): boolean {
  return value === null || value === undefined || value === 0;
}

function validRating(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8;
}

/** The maximum always applies to a known rating. Wild cards bypass maxima only. */
export function tournamentDuprViolation(settings: TournamentDuprRule, profile: DeclaredDupr | null, wildCard = false): TournamentDuprViolation | null {
  if (!settings.duprRequired) return null;
  const ratings = [profile?.duprSingles, profile?.duprDoubles];
  if (ratings.some(value => !isDuprNR(value) && !validRating(value))) return "DUPR_REQUIRED";
  if (!hasDuprId(profile) && !(settings.allowNoDupr && ratings.every(isDuprNR))) return "DUPR_REQUIRED";
  if (!wildCard && settings.duprMax != null && ratings.some(value => validRating(value) && value > settings.duprMax!)) return "DUPR_LIMIT_EXCEEDED";
  return null;
}

/** Existing capped-category rules continue to accept a declared positive rating;
 * with an ID, an unrated player is also eligible. No ID + NR remains ineligible
 * in a capped category, independently of the tournament-wide opt-out.
 */
export function categoryDuprViolation(category: CategoryDuprRule, profile: DeclaredDupr | null, wildCard = false): CategoryDuprViolation | null {
  if (category.duprMax == null) return null;
  const mode = categoryDuprMode(category.entryType);
  if (!mode || !profile) return "CATEGORY_DUPR_REQUIRED";
  const rating = profile[mode];
  if (isDuprNR(rating)) return hasDuprId(profile) ? null : "CATEGORY_DUPR_REQUIRED";
  if (!validRating(rating)) return "CATEGORY_DUPR_REQUIRED";
  if (!wildCard && rating > category.duprMax) return "CATEGORY_DUPR_LIMIT_EXCEEDED";
  return null;
}

/** Category-level rating policy. Tournament-wide policy remains independently enforced. */
export type CategoryDuprRule = { entryType: string; duprMax?: number | null };
export type DeclaredDupr = { duprSingles: number | null; duprDoubles: number | null };
export type CategoryDuprViolation = "CATEGORY_DUPR_REQUIRED" | "CATEGORY_DUPR_LIMIT_EXCEEDED";

export function categoryDuprMode(entryType: string): keyof DeclaredDupr | null {
  return entryType === "individual" ? "duprSingles" : entryType === "pair" ? "duprDoubles" : null;
}

export function isValidCategoryDuprMax(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8 && Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-8);
}

/** Missing is not zero. Wild Cards bypass the maximum, not the requirement for a rating. */
export function categoryDuprViolation(category: CategoryDuprRule, profile: DeclaredDupr | null, wildCard = false): CategoryDuprViolation | null {
  if (category.duprMax == null) return null;
  const mode = categoryDuprMode(category.entryType);
  const rating = mode ? profile?.[mode] : null;
  if (typeof rating !== "number" || !Number.isFinite(rating) || rating <= 0 || rating > 8) return "CATEGORY_DUPR_REQUIRED";
  if (!wildCard && rating > category.duprMax) return "CATEGORY_DUPR_LIMIT_EXCEEDED";
  return null;
}

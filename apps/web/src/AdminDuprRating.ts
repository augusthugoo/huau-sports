/** Administrative DUPR inputs accept either decimal separator and keep thousandths.
 * A blank input or zero is the existing tournament-profile NR representation. */
export function isAdminDuprRating(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8 &&
    Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-8;
}

export function parseAdminDuprRating(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!input) return 0;
  if (!/^[0-8](?:[.,][0-9]{1,3})?$/.test(input)) return null;
  const result = Number(input.replace(",", "."));
  return isAdminDuprRating(result) ? result : null;
}

export function formatAdminDuprRating(value: number | undefined): string {
  if (value === undefined || value === 0) return "";
  // An unexpected legacy value must not be silently rounded when editing another field.
  return isAdminDuprRating(value) ? value.toFixed(3) : String(value);
}

/** Unlike a player's rating, an empty maximum means unlimited; zero is invalid.
 * Distinguish a blank limit from malformed input instead of silently clearing it. */
export function parseAdminDuprMax(value: unknown): {ok:true;value:number|null}|{ok:false} {
  if (typeof value !== "string") return {ok:false};
  if (!value.trim()) return {ok:true,value:null};
  const parsed = parseAdminDuprRating(value);
  return parsed !== null && parsed > 0 ? {ok:true,value:parsed} : {ok:false};
}

export function formatAdminDuprMax(value: number | null | undefined): string {
  if (value == null) return "";
  return isAdminDuprRating(value) && value > 0 ? value.toFixed(3) : String(value);
}

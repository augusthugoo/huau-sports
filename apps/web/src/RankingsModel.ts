/** Manual rankings are independent of tournament results and rating engines. */
export type RankingEntry = { name: string; points: number };
export type RankingDivision = { id: string; name: string; entries: RankingEntry[] };
export type RankingSeries = { id: string; name: string; season: string; divisions: RankingDivision[]; coverId?: string; notes?: string };
export type RankingCatalog = { series: RankingSeries[] };
export type RankedEntry = RankingEntry & { position: number };

export const MAX_RANKING_SERIES = 20;
export const MAX_RANKING_DIVISIONS = 40;
export const MAX_RANKING_ENTRIES = 500;
export const MAX_RANKING_BYTES = 512 * 1024;
export const MAX_RANKING_COVER_BYTES = 5 * 1024 * 1024;
export const MAX_RANKING_NOTES_LENGTH = 6000;
export const RANKING_COVER_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const validRankingCoverId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const rankingCoverUrl = (seriesId: string, coverId: string, admin = false) =>
  `/api/${admin ? "platform" : "public"}/rankings/${encodeURIComponent(seriesId)}/cover/${encodeURIComponent(coverId)}`;
export const emptyRankingCatalog = (): RankingCatalog => ({ series: [] });

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const clean = (value: unknown, max: number): string | null => {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  const text = value.trim().replace(/\s+/gu, " ").normalize("NFC");
  return text.length > 0 && text.length <= max ? text : null;
};
const normalized = (value: string) => value.normalize("NFKC").toLocaleLowerCase("es");
const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

export type RankingIssueCode =
  "CATALOG" | "SERIES_LIMIT" | "SERIES_ID" | "SERIES_NAME" | "SEASON" | "SERIES_DUPLICATE" |
  "DIVISIONS" | "DIVISION_ID" | "DIVISION_NAME" | "DIVISION_DUPLICATE" |
  "ENTRIES" | "ENTRY_NAME" | "ENTRY_POINTS" | "ENTRY_DUPLICATE" | "COVER_ID" | "NOTES" | "CATALOG_SIZE" |
  "PASTE_EMPTY" | "PASTE_COLUMNS" | "PASTE_POINTS";
export type RankingIssue = { code: RankingIssueCode; series?: number; division?: number; row?: number; previousRow?: number };
type Checked<T> = { ok: true; value: T } | { ok: false; issue: RankingIssue };
const invalid = (code: RankingIssueCode, position: Omit<RankingIssue, "code"> = {}): Checked<never> =>
  ({ ok: false, issue: { code, ...position } });

function checkRankingEntries(raw: unknown): Checked<RankingEntry[]> {
  if (!Array.isArray(raw) || raw.length > MAX_RANKING_ENTRIES) return invalid("ENTRIES");
  const names = new Map<string, number>();
  const entries: RankingEntry[] = [];
  for (let rowIndex = 0; rowIndex < raw.length; rowIndex++) {
    const row: unknown = raw[rowIndex];
    if (!record(row)) return invalid("ENTRY_NAME", { row: rowIndex });
    const name = clean(row.name, 120);
    const points = row.points;
    if (!name) return invalid("ENTRY_NAME", { row: rowIndex });
    if (typeof points !== "number" || !Number.isFinite(points) || points < 0 || points > 100_000_000 || Math.abs(Math.round(points * 1000) - points * 1000) > 0.0001) return invalid("ENTRY_POINTS", { row: rowIndex });
    const keyName = normalized(name);
    const previousRow = names.get(keyName);
    if (previousRow !== undefined) return invalid("ENTRY_DUPLICATE", { row: rowIndex, previousRow });
    names.set(keyName, rowIndex);
    entries.push({ name, points });
  }
  return { ok: true, value: entries };
}

export function validateRankingEntries(raw: unknown): RankingEntry[] | null {
  const result = checkRankingEntries(raw);
  return result.ok ? result.value : null;
}

/** One shared validation source for UI and authenticated server. Position indices are zero-based and never include private field values. */
export function checkRankingCatalog(raw: unknown): Checked<RankingCatalog> {
  if (!record(raw) || !Array.isArray(raw.series)) return invalid("CATALOG");
  if (raw.series.length > MAX_RANKING_SERIES) return invalid("SERIES_LIMIT");
  const ids = new Set<string>();
  const labels = new Set<string>();
  const series: RankingSeries[] = [];
  for (let seriesIndex = 0; seriesIndex < raw.series.length; seriesIndex++) {
    const item: unknown = raw.series[seriesIndex];
    const pos = { series: seriesIndex };
    if (!record(item) || !validId(item.id) || ids.has(item.id)) return invalid("SERIES_ID", pos);
    const name = clean(item.name, 120), season = clean(item.season, 60);
    if (!name) return invalid("SERIES_NAME", pos);
    if (!season) return invalid("SEASON", pos);
    if (!Array.isArray(item.divisions) || item.divisions.length > MAX_RANKING_DIVISIONS) return invalid("DIVISIONS", pos);
    const key = normalized(name) + "\u0000" + normalized(season);
    if (labels.has(key)) return invalid("SERIES_DUPLICATE", pos);
    ids.add(item.id);
    labels.add(key);
    const divisions: RankingDivision[] = [];
    const divisionIds = new Set<string>(), divisionNames = new Set<string>();
    for (let divisionIndex = 0; divisionIndex < item.divisions.length; divisionIndex++) {
      const division: unknown = item.divisions[divisionIndex];
      const divisionPos = { ...pos, division: divisionIndex };
      if (!record(division) || !validId(division.id) || divisionIds.has(division.id)) return invalid("DIVISION_ID", divisionPos);
      const divisionName = clean(division.name, 120);
      if (!divisionName) return invalid("DIVISION_NAME", divisionPos);
      if (divisionNames.has(normalized(divisionName))) return invalid("DIVISION_DUPLICATE", divisionPos);
      const entries = checkRankingEntries(division.entries);
      if (!entries.ok) return { ok: false, issue: { ...entries.issue, ...divisionPos } };
      divisionIds.add(division.id);
      divisionNames.add(normalized(divisionName));
      divisions.push({ id: division.id, name: divisionName, entries: entries.value });
    }
    // Missing optional fields preserve legacy snapshot shapes exactly.
    if (item.coverId !== undefined && !validRankingCoverId(item.coverId)) return invalid("COVER_ID", pos);
    let notes: string | undefined;
    if (item.notes !== undefined) {
      if (typeof item.notes !== "string" || item.notes.length > MAX_RANKING_NOTES_LENGTH ||
          /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(item.notes)) return invalid("NOTES", pos);
      notes = item.notes.replace(/\r\n?/gu, "\n").trim().normalize("NFC");
      if (notes.length > MAX_RANKING_NOTES_LENGTH) return invalid("NOTES", pos);
    }
    series.push({ id: item.id, name, season, divisions,
      ...(item.coverId !== undefined ? { coverId: item.coverId } : {}),
      ...(notes ? { notes } : {}),
    });
  }
  const result = { series };
  return new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_RANKING_BYTES
    ? { ok: true, value: result } : invalid("CATALOG_SIZE");
}

/** Explicitly whitelist ONLY publication fields; refuse invalid or duplicate series/division/row identities. */
export function validateRankingCatalog(raw: unknown): RankingCatalog | null {
  const result = checkRankingCatalog(raw);
  return result.ok ? result.value : null;
}

/** Equal points have equal position. Alphabetical order is display-only, not a competitive tie-break. */
export function sortRankingEntries(entries: readonly RankingEntry[]): RankedEntry[] {
  const sorted = [...entries].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name, "es", { sensitivity: "base" }));
  let position = 0;
  return sorted.map((entry, index) => {
    if (index === 0 || sorted[index - 1]?.points !== entry.points) position = index + 1;
    return { ...entry, position };
  });
}

/** Paste two columns from a spreadsheet. All rows must be valid; no partial import. */
export function checkRankingPaste(text: string): Checked<RankingEntry[]> {
  const rows = text.trim().split(/\r?\n/u).filter((line) => line.trim());
  if (!rows.length) return invalid("PASTE_EMPTY");
  if (rows.length > MAX_RANKING_ENTRIES) return invalid("ENTRIES");
  const entries: RankingEntry[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const parts = rows[rowIndex]!.split("\t");
    if (parts.length !== 2) return invalid("PASTE_COLUMNS", { row: rowIndex });
    const points = parts[1]?.trim().replace(",", ".");
    if (!points || !/^\d+(?:\.\d{1,3})?$/u.test(points)) return invalid("PASTE_POINTS", { row: rowIndex });
    entries.push({ name: parts[0] ?? "", points: Number(points) });
  }
  return checkRankingEntries(entries);
}

export function parseRankingPaste(text: string): RankingEntry[] | null {
  const result = checkRankingPaste(text);
  return result.ok ? result.value : null;
}

/** Public catalog excludes empty divisions/series; keep manual drafts independent. */
export function publicRankingCatalog(catalog: RankingCatalog): RankingCatalog {
  return { series: catalog.series.map(item => ({
    ...item, divisions: item.divisions.filter(division => division.entries.length > 0),
  })).filter(item => item.divisions.length > 0) };
}

/** Publication order is not a scoring or draft-change criterion. */
export function rankingCatalogsEqual(a: RankingCatalog, b: RankingCatalog): boolean {
  if (a.series.length !== b.series.length) return false;
  return a.series.every(item => JSON.stringify(item) === JSON.stringify(b.series.find(other => other.id === item.id)));
}

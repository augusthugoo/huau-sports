/** Manual rankings are independent of tournament results and rating engines. */
export type RankingEntry = { name: string; points: number };
export type RankingDivision = { id: string; name: string; entries: RankingEntry[] };
export type RankingSeries = { id: string; name: string; season: string; divisions: RankingDivision[] };
export type RankingCatalog = { series: RankingSeries[] };
export type RankedEntry = RankingEntry & { position: number };

export const MAX_RANKING_SERIES = 20;
export const MAX_RANKING_DIVISIONS = 40;
export const MAX_RANKING_ENTRIES = 500;
export const MAX_RANKING_BYTES = 512 * 1024;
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

export function validateRankingEntries(raw: unknown): RankingEntry[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_RANKING_ENTRIES) return null;
  const names = new Set<string>();
  const entries: RankingEntry[] = [];
  for (const row of raw) {
    if (!record(row)) return null;
    const name = clean(row.name, 120);
    const points = row.points;
    if (!name || typeof points !== "number" || !Number.isFinite(points) || points < 0 || points > 100_000_000 || Math.abs(Math.round(points * 1000) - points * 1000) > 0.0001) return null;
    const keyName = normalized(name);
    if (names.has(keyName)) return null;
    names.add(keyName);
    entries.push({ name, points });
  }
  return entries;
}

/** Explicitly whitelist ONLY publication fields; refuse invalid or duplicate series/division/row identities. */
export function validateRankingCatalog(raw: unknown): RankingCatalog | null {
  if (!record(raw) || !Array.isArray(raw.series) || raw.series.length > MAX_RANKING_SERIES) return null;
  const ids = new Set<string>();
  const labels = new Set<string>();
  const series: RankingSeries[] = [];
  for (const item of raw.series) {
    if (!record(item) || !validId(item.id)) return null;
    const name = clean(item.name, 120), season = clean(item.season, 60);
    if (!name || !season || !Array.isArray(item.divisions) || item.divisions.length > MAX_RANKING_DIVISIONS) return null;
    const key = normalized(name) + "\u0000" + normalized(season);
    if (ids.has(item.id) || labels.has(key)) return null;
    ids.add(item.id);
    labels.add(key);
    const divisions: RankingDivision[] = [];
    const divisionIds = new Set<string>(), divisionNames = new Set<string>();
    for (const division of item.divisions) {
      if (!record(division) || !validId(division.id)) return null;
      const divisionName = clean(division.name, 120);
      const entries = validateRankingEntries(division.entries);
      if (!divisionName || !entries || divisionIds.has(division.id) || divisionNames.has(normalized(divisionName))) return null;
      divisionIds.add(division.id);
      divisionNames.add(normalized(divisionName));
      divisions.push({ id: division.id, name: divisionName, entries });
    }
    series.push({ id: item.id, name, season, divisions });
  }
  const result = { series };
  return new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_RANKING_BYTES ? result : null;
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
export function parseRankingPaste(text: string): RankingEntry[] | null {
  const rows = text.trim().split(/\r?\n/u).filter((line) => line.trim());
  if (!rows.length || rows.length > MAX_RANKING_ENTRIES) return null;
  const entries: RankingEntry[] = [];
  for (const row of rows) {
    const parts = row.split("\t");
    if (parts.length !== 2) return null;
    const points = parts[1]?.trim().replace(",", ".");
    if (!points || !/^\d+(?:\.\d{1,3})?$/u.test(points)) return null;
    entries.push({ name: parts[0] ?? "", points: Number(points) });
  }
  return validateRankingEntries(entries);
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

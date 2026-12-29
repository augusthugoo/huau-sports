import { describe, expect, it } from "vitest";
import { emptyRankingCatalog, parseRankingPaste, publicRankingCatalog, rankingCatalogsEqual, sortRankingEntries, validateRankingCatalog, validateRankingEntries } from "./RankingsModel";
const fixture = () => ({
  series: [{ id: "a", name: "Circuito de prueba", season: "2027", divisions: [
    { id: "a1", name: "A", entries: [{ name: "Zeta", points: 15 }, { name: "Alfa", points: 15 }, { name: "Beta", points: 2.5 }] },
    { id: "a2", name: "B", entries: [] },
  ] }, { id: "b", name: "Otro", season: "2027", divisions: [] }],
});

describe("manual rankings model", () => {
  it("orders descending and shares position for ties, without changing input", () => {
    const entries = fixture().series[0]!.divisions[0]!.entries;
    expect(sortRankingEntries(entries)).toEqual([
      { name: "Alfa", points: 15, position: 1 },
      { name: "Zeta", points: 15, position: 1 },
      { name: "Beta", points: 2.5, position: 3 },
    ]);
    expect(entries[0]?.name).toBe("Zeta");
  });
  it("supports a season and multiple divisions; empty publication is filtered", () => {
    expect(validateRankingCatalog(fixture())).toEqual(fixture());
    expect(publicRankingCatalog(fixture()).series).toHaveLength(1);
    expect(publicRankingCatalog(fixture()).series[0]?.divisions).toHaveLength(1);
    expect(validateRankingCatalog(emptyRankingCatalog())).toEqual({ series: [] });
  });
  it("normalizes names and drops extra private properties", () => {
    const value = fixture();
    const entries = [{ name: "  Ana   Prueba  ", points: 0, email: "fake@example.invalid" }];
    const result = validateRankingCatalog({ series: [{ ...value.series[0], divisions: [{ id: "d", name: "A", entries }] }] });
    expect(result?.series[0]?.divisions[0]?.entries).toEqual([{ name: "Ana Prueba", points: 0 }]);
  });
  it("rejects invalid names/scores, duplicate entries and duplicate series", () => {
    for (const points of [-1, NaN, Infinity, 1.0001, 100_000_001, "3"]) expect(validateRankingEntries([{ name: "Ana", points }])).toBeNull();
    expect(validateRankingEntries([{ name: "", points: 1 }])).toBeNull();
    expect(validateRankingEntries([{ name: "Ana", points: 1 }, { name: " ana ", points: 2 }])).toBeNull();
    const item = fixture().series[0]!;
    expect(validateRankingCatalog({ series: [item, { ...item, id: "b" }] })).toBeNull();
  });
  it("pastes two columns atomically, with comma decimals and without header", () => {
    expect(parseRankingPaste("Ana\t5,5\nJuan\t10")).toEqual([{ name: "Ana", points: 5.5 }, { name: "Juan", points: 10 }]);
    expect(parseRankingPaste("Ana\t1\nana\t2")).toBeNull();
    expect(parseRankingPaste("Ana\t5\nJuan\tnada")).toBeNull();
  });
  it("detects changes independently of publication order", () => {
    const value = fixture();
    expect(rankingCatalogsEqual(value, { series: [...value.series].reverse() })).toBe(true);
    expect(rankingCatalogsEqual(value, { series: [] })).toBe(false);
  });
});

describe("optional ranking presentation", () => {
  it("keeps legacy catalog shape exactly unchanged and preserves multiline text", () => {
    const old = fixture();
    expect(validateRankingCatalog(old)).toEqual(old);
    const coverId = "a".repeat(64);
    const notes = "Reglamento:\r\n1. Primera fecha\r\n\r\n2. Segunda fecha <b>texto</b>";
    const validated = validateRankingCatalog({ series: [{ ...old.series[0]!, coverId, notes }] })!;
    expect(validated.series[0]).toMatchObject({ coverId, notes: notes.replaceAll("\r\n","\n") });
    expect(publicRankingCatalog(validated).series[0]).toMatchObject({ coverId, notes: notes.replaceAll("\r\n","\n") });
    expect(rankingCatalogsEqual(validated, { series: [old.series[0]!] })).toBe(false);
  });
  it("omits blank notes and rejects bad cover IDs, overlong or control-code notes", () => {
    const item = fixture().series[0]!;
    expect(validateRankingCatalog({ series: [{ ...item, notes: "  \n " }] })).toEqual({ series: [item] });
    for (const coverId of ["https://external.invalid/x", "../object", "", "g".repeat(64)]) expect(validateRankingCatalog({ series: [{ ...item, coverId }] })).toBeNull();
    for (const notes of ["a".repeat(6001), "line\u0000bad", {}, 42]) expect(validateRankingCatalog({ series: [{ ...item, notes }] })).toBeNull();
  });
});

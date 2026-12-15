import { describe, expect, it } from "vitest";
import { blocksLegacyPair, pairIdentityKey, redundantLegacyPairIds } from "./PairEntryIntegrity";

describe("pair entry integrity", () => {
  it("uses two distinct stable identities irrespective of order", () => {
    expect(pairIdentityKey(["a", "b"])).toBe(pairIdentityKey(["b", "a"]));
    expect(pairIdentityKey(["a", "a"])).toBeNull();
    expect(pairIdentityKey(["a", "b", "c"])).toBeNull();
  });
  it("blocks a second pair when either person belongs to a canonical entry", () => {
    const people = new Set(["a", "b"]);
    expect(blocksLegacyPair(["b", "a"], people)).toBe(true);
    expect(blocksLegacyPair(["a", "c"], people)).toBe(true);
    expect(blocksLegacyPair(["c", "d"], people)).toBe(false);
  });
  it("suppresses legacy duplicates in favor of canonical pending or confirmed pairs", () => {
    const entries = [
      {id: "legacy", sourceKind: "legacy_pair", identities: ["b", "a"]},
      {id: "online", sourceKind: "registration_match", identities: ["a", "b"]},
      {id: "manual", sourceKind: "legacy_pair", identities: ["c", "d"]},
      {id: "different", sourceKind: "legacy_pair", identities: ["a", "x"]},
      {id: "free", identities: ["a"]},
      {id: "other-online", sourceKind: "admin_online_pair", identities: ["a", "b"]},
    ];
    expect(redundantLegacyPairIds(entries)).toEqual(["legacy"]);
    expect(redundantLegacyPairIds(entries.slice().reverse())).toEqual(["legacy"]);
  });
  it("does not remove manual-only pairs, incomplete pairs or canonical entries", () => {
    expect(redundantLegacyPairIds([
      {id: "manual", sourceKind: "legacy_pair", identities: ["a", "b"]},
      {id: "incomplete", sourceKind: "assisted_pair", identities: ["a"]},
      {id: "manual2", sourceKind: "legacy_pair", identities: ["b", "a"]},
    ])).toEqual([]);
  });
});

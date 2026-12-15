import { describe, expect, it } from "vitest";
import { normalizeAdminDuprId } from "./AdminProfileSafety";

describe("admin DUPR ID correction", () => {
  it("trims outer whitespace without inventing or changing the ID", () => {
    expect(normalizeAdminDuprId("  AB12cd  ")).toEqual({ok:true,value:"AB12cd"});
  });
  it("clears explicitly and rejects omitted input", () => {
    expect(normalizeAdminDuprId(" ")).toEqual({ok:true,value:null});
    expect(normalizeAdminDuprId(undefined)).toEqual({ok:false});
    expect(normalizeAdminDuprId(null)).toEqual({ok:false});
  });
  it("rejects URLs, embedded whitespace and oversized values", () => {
    for (const value of ["https://dupr.com/player/ABC", "AB CD", "a".repeat(81), "AB\nCD", 123]) expect(normalizeAdminDuprId(value)).toEqual({ok:false});
  });
});

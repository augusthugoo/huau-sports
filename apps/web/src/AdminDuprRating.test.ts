import { describe, expect, it } from "vitest";
import { formatAdminDuprMax, formatAdminDuprRating, isAdminDuprRating, parseAdminDuprMax, parseAdminDuprRating } from "./AdminDuprRating";

describe("administrative tournament DUPR", () => {
  it("preserves thousandths and accepts both decimal separators", () => {
    expect(parseAdminDuprRating("3,415")).toBe(3.415);
    expect(parseAdminDuprRating("3.145")).toBe(3.145);
    expect(parseAdminDuprRating("3,145")).toBe(3.145);
    expect(parseAdminDuprRating("3.11")).toBe(3.11);
    expect(formatAdminDuprRating(3.11)).toBe("3.110");
    expect(formatAdminDuprRating(3.145)).toBe("3.145");
    expect(parseAdminDuprRating(formatAdminDuprRating(3.145))).toBe(3.145);
  });
  it("preserves the NR convention and rejects malformed or out-of-range values", () => {
    expect(parseAdminDuprRating("")).toBe(0);
    expect(parseAdminDuprRating("0")).toBe(0);
    expect(parseAdminDuprRating("8,000")).toBe(8);
    for (const value of [null, NaN, "3.1451", "3,1.45", "3e0", "3,", "9", "8.001", "-1", "NR"]) expect(parseAdminDuprRating(value)).toBeNull();
    for (const value of [NaN, Infinity, null, "3.145", 8.001, 3.1451, -1]) expect(isAdminDuprRating(value)).toBe(false);
    for (const value of [0, 3.145, 3.415, 8]) expect(isAdminDuprRating(value)).toBe(true);
    expect(formatAdminDuprRating(3.1451)).toBe("3.1451");
  });
});


describe("administrative DUPR maxima", () => {
  it("stores exact limits without rounding or truncating", () => {
    for (const value of ["3.30", "3.300", "3,30", "3,300"]) expect(parseAdminDuprMax(value)).toEqual({ok:true,value:3.3});
    expect(parseAdminDuprMax("3.298")).toEqual({ok:true,value:3.298});
    expect(formatAdminDuprMax(3.3)).toBe("3.300");
    expect(parseAdminDuprMax(formatAdminDuprMax(3.3))).toEqual({ok:true,value:3.3});
  });
  it("keeps unlimited distinct from invalid limits", () => {
    expect(parseAdminDuprMax("")).toEqual({ok:true,value:null});
    expect(parseAdminDuprMax("  ")).toEqual({ok:true,value:null});
    expect(formatAdminDuprMax(null)).toBe("");
    for (const value of ["0", "0.000", "3.3001", "8.001", "3,3.0", "3e0", null, undefined]) {
      expect(parseAdminDuprMax(value)).toEqual({ok:false});
    }
    expect(parseAdminDuprMax("0.001")).toEqual({ok:true,value:0.001});
    expect(parseAdminDuprMax("8")).toEqual({ok:true,value:8});
    expect(formatAdminDuprMax(3.3001)).toBe("3.3001");
  });
});

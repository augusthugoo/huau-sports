import { describe, expect, it } from "vitest";
import { formatAdminDuprRating, isAdminDuprRating, parseAdminDuprRating } from "./AdminDuprRating";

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

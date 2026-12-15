import { describe, expect, it } from "vitest";
import { administrativeDuprOverrideAllowed } from "./AdminRegistrationSafety";

describe("administrative registration exceptions", () => {
  it("allows the maximum of the requested modality or tournament with an explicit reason", () => {
    expect(administrativeDuprOverrideAllowed("CATEGORY_DUPR_LIMIT_EXCEEDED", "Authorized by director")).toBe(true);
    expect(administrativeDuprOverrideAllowed("DUPR_LIMIT_EXCEEDED", "Director approval")).toBe(true);
  });
  it("does not bypass identity, age, gender or other policies", () => {
    for (const code of ["CATEGORY_DUPR_REQUIRED", "DUPR_REQUIRED", "GENDER_NOT_ELIGIBLE", "BELOW_MIN_AGE", "ALREADY_REGISTERED_IN_CATEGORY", null]) {
      expect(administrativeDuprOverrideAllowed(code, "Director approval")).toBe(false);
    }
  });
  it("rejects missing or excessive reasons", () => {
    expect(administrativeDuprOverrideAllowed("CATEGORY_DUPR_LIMIT_EXCEEDED", "  ")).toBe(false);
    expect(administrativeDuprOverrideAllowed("CATEGORY_DUPR_LIMIT_EXCEEDED", "x".repeat(501))).toBe(false);
  });
});

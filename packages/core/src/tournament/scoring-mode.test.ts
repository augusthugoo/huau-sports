import { describe, expect, it } from "vitest";
import { normalizeStandardFormat, standardScoringModeFor } from "./defaults";

describe("standard scoring mode metadata", () => {
  it("round-trips both independent phase modes through versioned format JSON", () => {
    const format=normalizeStandardFormat({groupScoringMode:"rally",finalScoringMode:"sideout",medal:{bestOf:3,pointTarget:11}});
    const restored=normalizeStandardFormat(JSON.parse(JSON.stringify(format)));
    expect(standardScoringModeFor(restored,"group")).toBe("rally");
    for(const stage of ["playoff","consolation","bronze","final"]) expect(standardScoringModeFor(restored,stage)).toBe("sideout");
    expect(standardScoringModeFor(restored,"unknown")).toBeNull();
    expect(restored.preliminary).toEqual({bestOf:1,pointTarget:15});
    expect(restored.medal).toEqual({bestOf:3,pointTarget:11});
  });
  it("does not guess missing or invalid legacy scoring", () => {
    expect(standardScoringModeFor(normalizeStandardFormat(),"group")).toBeNull();
    expect(standardScoringModeFor(normalizeStandardFormat({groupScoringMode:null}),"group")).toBeNull();
    expect(standardScoringModeFor({groupScoringMode:"bogus"},"group")).toBeNull();
  });
});

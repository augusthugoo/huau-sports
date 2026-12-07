import { describe, expect, it } from "vitest";
import { categoryDuprMode, categoryDuprViolation, isValidCategoryDuprMax } from "./CategoryDuprPolicy";

describe("category DUPR eligibility", () => {
  const singles = {entryType:"individual",duprMax:3.6};
  const doubles = {entryType:"pair",duprMax:3.7};
  const profile = {duprSingles:3.85,duprDoubles:3.45};
  it("selects the corresponding discipline, including mixed pairs",()=>{
    expect(categoryDuprMode("individual")).toBe("duprSingles");
    expect(categoryDuprMode("pair")).toBe("duprDoubles");
    expect(categoryDuprMode("team")).toBeNull();
    expect(categoryDuprViolation(singles,profile)).toBe("CATEGORY_DUPR_LIMIT_EXCEEDED");
    expect(categoryDuprViolation(doubles,profile)).toBeNull();
    expect(categoryDuprViolation(singles,{duprSingles:3.4,duprDoubles:4.2})).toBeNull();
    expect(categoryDuprViolation(doubles,{duprSingles:3.4,duprDoubles:4.2})).toBe("CATEGORY_DUPR_LIMIT_EXCEEDED");
  });
  it("allows the inclusive boundary but rejects the next thousandth",()=>{
    expect(categoryDuprViolation(singles,{...profile,duprSingles:3.6})).toBeNull();
    expect(categoryDuprViolation(singles,{...profile,duprSingles:3.601})).toBe("CATEGORY_DUPR_LIMIT_EXCEEDED");
    expect(categoryDuprViolation(doubles,{...profile,duprDoubles:3.7})).toBeNull();
    expect(categoryDuprViolation(doubles,{...profile,duprDoubles:3.701})).toBe("CATEGORY_DUPR_LIMIT_EXCEEDED");
  });
  it("does not impose minimums, including in existing or uncapped categories",()=>{
    expect(categoryDuprViolation({entryType:"individual"},profile)).toBeNull();
    expect(categoryDuprViolation({entryType:"pair",duprMax:null},null)).toBeNull();
    expect(categoryDuprViolation(doubles,{duprSingles:null,duprDoubles:2.5})).toBeNull();
    expect(categoryDuprViolation({entryType:"team",duprMax:null},null)).toBeNull();
  });
  it("requires only the relevant rating on capped categories",()=>{
    expect(categoryDuprViolation(doubles,{duprSingles:null,duprDoubles:3.5})).toBeNull();
    expect(categoryDuprViolation(singles,{duprSingles:3.5,duprDoubles:null})).toBeNull();
    expect(categoryDuprViolation(singles,{duprSingles:null,duprDoubles:3.5})).toBe("CATEGORY_DUPR_REQUIRED");
    expect(categoryDuprViolation(doubles,null)).toBe("CATEGORY_DUPR_REQUIRED");
    expect(categoryDuprViolation(doubles,{duprSingles:3.5,duprDoubles:0})).toBe("CATEGORY_DUPR_REQUIRED");
  });
  it("preserves the individual tournament Wild Card exception",()=>{
    expect(categoryDuprViolation(singles,profile,true)).toBeNull();
    expect(categoryDuprViolation(singles,null,true)).toBe("CATEGORY_DUPR_REQUIRED");
    expect(categoryDuprViolation(doubles,{duprSingles:3.1,duprDoubles:3.8},false)).toBe("CATEGORY_DUPR_LIMIT_EXCEEDED");
  });
  it("rejects invalid administrative input",()=>{
    for(const value of [0,-1,8.001,3.7001,NaN,Infinity,"3.7",true,{},undefined]) expect(isValidCategoryDuprMax(value)).toBe(false);
    for(const value of [null,0.001,2,3.6,3.7,3.701,8]) expect(isValidCategoryDuprMax(value)).toBe(true);
  });
});

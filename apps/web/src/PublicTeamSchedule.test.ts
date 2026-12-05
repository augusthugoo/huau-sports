import { describe, expect, it } from "vitest";
import { publicBlockMatchesCourt, publicCourtLabel, publicEncounterStatus, publicParallelCourtPeak } from "./PublicTeamSchedule";
const t=1796457600;
const rows=[{court:"Cancha 3",startAt:t,endAt:t+900},{court:"Cancha 2",startAt:t,endAt:t+900},{court:"Cancha 3",startAt:t+900,endAt:t+1800},{court:"Cancha 2",startAt:t+900,endAt:t+1800},{court:"Cancha 3",startAt:t+1800,endAt:t+2700}];
describe("public Team schedule display",()=>{
  it("shows every assigned court, sorted and localized",()=>{
    expect(publicCourtLabel(rows,"es")).toBe("Canchas 2 y 3");
    expect(publicCourtLabel(rows,"en")).toBe("Courts 2 & 3");
    expect(publicCourtLabel([rows[0]!],"es")).toBe("Cancha 3");
    expect(publicCourtLabel([{court:"Central"}],"es")).toBe("Central");
  });
  it("matches either court without discarding any rubbers",()=>{
    expect(publicBlockMatchesCourt(rows,"2")).toBe(true);
    expect(publicBlockMatchesCourt(rows,"3")).toBe(true);
    expect(publicBlockMatchesCourt(rows,"1")).toBe(false);
    expect(rows).toHaveLength(5);
  });
  it("distinguishes simultaneous courts from successive court changes",()=>{
    expect(publicParallelCourtPeak(rows)).toBe(2);
    expect(publicParallelCourtPeak([{court:"Cancha 1",startAt:t,endAt:t+900},{court:"Cancha 2",startAt:t+900,endAt:t+1800}])).toBe(1);
    expect(publicParallelCourtPeak(rows.map(r=>({...r,status:"cancelled"})))).toBe(0);
  });
  it("never marks a partially played encounter finished",()=>{
    expect(publicEncounterStatus([{status:"completed"},{status:"bound"}])).toBe("");
    expect(publicEncounterStatus([{status:"completed"},{status:"cancelled"}])).toBe("completed");
    expect(publicEncounterStatus([{status:"cancelled"}])).toBe("cancelled");
  });
});

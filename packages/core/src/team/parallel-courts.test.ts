import { describe, expect, it } from "vitest";
import { createSeniorTeamCupFormat } from "./defaults";
import { scoreTeamEncounter, teamRubberWaves } from "./encounter";
import { parseTeamFormat, validateTeamFormat } from "./validation";
import { generateGlobalTournamentSchedule, type GlobalScheduleUnit } from "../tournament/global-schedule";
import type { TeamRubberResult } from "./types";
const format=()=>{const f=createSeniorTeamCupFormat();f.encounter.courtsPerEncounter=2;return f;};
const result=(rubberKey:string,winnerSide:"A"|"B"):TeamRubberResult=>({rubberKey,winnerSide,pointsA:winnerSide==="A"?15:9,pointsB:winnerSide==="B"?15:9});
const score=(results:TeamRubberResult[])=>scoreTeamEncounter({format:format(),entryAId:"A",entryBId:"B",results});
const settings={dailyStart:"09:00",dailyEnd:"10:00",courtCount:2,defaultMatchMinutes:20,minimumRestSlots:0};
const series:GlobalScheduleUnit={id:"team",categoryId:"team",kind:"team",date:"2026-12-05",stage:"group",participants:["a","b"],durationMinutes:0,courtSpan:2,rubbers:["md","wd","ms","ws","xd"].map((id,i)=>({id,label:id,durationMinutes:20,wave:Math.floor(i/2)}))};
const single:GlobalScheduleUnit={id:"single",categoryId:"standard",kind:"standard",date:series.date,stage:"group",participants:["other"],durationMinutes:20,notBefore:"09:40"};
describe("two-court Team waves",()=>{
  it("round-trips explicit mode and preserves legacy default",()=>{
    expect(parseTeamFormat(format()).encounter.courtsPerEncounter).toBe(2);
    expect(teamRubberWaves(createSeniorTeamCupFormat()).map(w=>w.length)).toEqual([1,1,1,1,1]);
    expect(teamRubberWaves(format()).map(w=>w.length)).toEqual([2,2,1]);
    const generic=format();generic.encounter.rubbers[1]!.gender="male";expect(validateTeamFormat(generic).valid).toBe(true);
    const invalid=format();invalid.encounter.winnerRule="first_to";invalid.encounter.targetWins=4;invalid.encounter.playRemainingAfterClinched=false;
    expect(validateTeamFormat(invalid).valid).toBe(false);
  });
  it("accepts either result order in each wave but gates the next wave and XD",()=>{
    expect(score([]).rubbers.filter(r=>r.status==="ready").map(r=>r.definition.key)).toEqual(["md","wd"]);
    expect(score([result("wd","B")]).rubbers.map(r=>r.status)).toEqual(["ready","finished","pending","pending","pending"]);
    expect(()=>score([result("wd","B"),result("ms","A")])).toThrow("OUT_OF_ORDER_RUBBER_RESULT");
    const four=[result("wd","B"),result("md","A"),result("ws","B"),result("ms","A")];
    expect(score(four).rubbers[4]!.status).toBe("ready");
    expect(score([...four,result("xd","A")]).winnerEntryId).toBe("A");
    expect(score(["wd","md","ws","ms"].map(key=>result(key,"A"))).rubbers[4]!.status).toBe("skipped");
  });
  it("uses two courts atomically, releases the second during mixed, and respects court limits",()=>{
    const plan=generateGlobalTournamentSchedule({settings,units:[series,single]});
    expect(plan.complete).toBe(true);
    const a=plan.assignments.find(x=>x.unitId==="team")!, b=plan.assignments.find(x=>x.unitId==="single")!;
    expect(a.endAt-a.startAt).toBe(60*60000);
    expect(a.courts).toHaveLength(2);
    expect(a.rubbers[0]!.startAt).toBe(a.rubbers[1]!.startAt);
    expect(a.rubbers[2]!.startAt).toBe(a.rubbers[3]!.startAt);
    expect(b.startAt).toBe(a.rubbers[4]!.startAt);expect(b.court).not.toBe(a.rubbers[4]!.court);
    expect(generateGlobalTournamentSchedule({settings:{...settings,courtCount:1},units:[series]}).complete).toBe(false);
    expect(generateGlobalTournamentSchedule({settings,units:[{...series,maxConcurrentCourts:1}]}).complete).toBe(false);
  });
  it("counts both courts against strict reservations and locks",()=>{
    const strict={...series,reservationKey:"T",reservationMode:"strict" as const,reservedCourts:2,reservationBlock:1,reservationOrder:1,reservationAdaptive:true};
    const p=generateGlobalTournamentSchedule({settings,units:[strict]});expect(p.complete).toBe(true);
    const a=p.assignments[0]!;
    const locked=generateGlobalTournamentSchedule({settings,units:[strict],locks:[{unitId:a.unitId,court:a.court,courts:a.courts!,startAt:a.startAt,endAt:a.endAt}]});
    expect(locked.complete).toBe(true);expect(locked.assignments[0]!.courts).toEqual(a.courts);
    expect(generateGlobalTournamentSchedule({settings,units:[{...strict,reservedCourts:1}]}).complete).toBe(false);
  });
});


describe("generic two-court Team formats",()=>{
  it("accepts the actual +40 format and preserves conditional mixed scoring",()=>{
    const f=format();
    f.encounter.rubbers=f.encounter.rubbers.map((r,i)=>i===2||i===3?{...r,key:`mixed${i}`,mode:"doubles" as const,gender:"mixed" as const}:r);
    expect(validateTeamFormat(f).valid).toBe(true);
    const parsed=parseTeamFormat(f);
    expect(teamRubberWaves(parsed).map(w=>w.map(r=>r.key))).toEqual([["md","wd"],["mixed2","mixed3"],["xd"]]);
    const evaluate=(results:TeamRubberResult[])=>scoreTeamEncounter({format:parsed,entryAId:"A",entryBId:"B",results});
    const first=[result("wd","B"),result("md","A")];
    expect(evaluate(first).rubbers.filter(r=>r.status==="ready").map(r=>r.definition.key)).toEqual(["mixed2","mixed3"]);
    expect(evaluate([...first,result("mixed3","B")]).rubbers[4]!.status).toBe("pending");
    const tied=[...first,result("mixed3","B"),result("mixed2","A")];
    expect(evaluate(tied).rubbers[4]!.status).toBe("ready");
    expect(evaluate([...tied,result("xd","A")]).winnerEntryId).toBe("A");
    expect(evaluate(["md","wd","mixed2","mixed3"].map(key=>result(key,"A"))).rubbers[4]!.status).toBe("skipped");
  });
  it("pairs arbitrary unconditional rubbers and isolates conditionals even in the middle",()=>{
    const f=format();
    f.encounter.rubbers[0]!.mode="singles";
    f.encounter.rubbers[1]!.gender="open";
    f.encounter.rubbers[2]!.play="if_tied";
    f.encounter.rubbers[4]!.play="always";
    f.encounter.rubbers[4]!.isTiebreaker=false;
    expect(teamRubberWaves(f).map(w=>w.map(r=>r.key))).toEqual([["md","wd"],["ms"],["ws","xd"]]);
    f.encounter.rubbers=f.encounter.rubbers.slice(0,3);
    expect(teamRubberWaves(f).map(w=>w.length)).toEqual([2,1]);
  });
  it("starts two separate encounters simultaneously using all four courts",()=>{
    const second={...series,id:"team2",participants:["c","d"]};
    const plan=generateGlobalTournamentSchedule({settings:{...settings,courtCount:4},units:[series,second]});
    expect(plan.complete).toBe(true);
    const [a,b]=plan.assignments;
    expect(a!.startAt).toBe(b!.startAt);
    expect(new Set([...a!.courts!,...b!.courts!]).size).toBe(4);
    for(const x of [a!,b!]){
      expect(x.rubbers[0]!.court).toBe(x.rubbers[2]!.court);
      expect(x.rubbers[1]!.court).toBe(x.rubbers[3]!.court);
      expect(x.rubbers[2]!.startAt).toBe(x.rubbers[3]!.startAt);
    }
  });
});

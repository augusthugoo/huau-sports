import { expect,it } from "vitest";
import type { TournamentDayReformSnapshot } from "./TournamentDayReformEngine";
import { summarizeGeneratedSchedule } from "./TournamentDayScheduleSummary";

const at=(clock:string,date="2026-12-18")=>new Date(`${date}T${clock}:00`).getTime()/1000;
function row(id:string,categoryId:string,start:string,end:string,a:string|null,b:string|null,extra:Record<string,unknown>={}){
  return {id,scheduleUnitId:id,categoryId,categoryEntryType:"individual",stage:"group",courtLabel:"Cancha 1",startAt:at(start),endAt:at(end),entryAId:a,entryBId:b,...extra};
}
function fixture(){
  const players=["p","q","r","s","t","u"].map(id=>({id,userId:`user-${id}`,organizationPersonId:`org-${id}`}));
  return {
    workspace:{
      core:{settings:{defaultMatchMinutes:20,schedulePlanRevision:1,scheduleGeneratedPlanRevision:1,schedulePolicy:{categories:{A:{groupMatchMinutes:20,finalMatchMinutes:15},B:{groupMatchMinutes:20}}}},categories:[{id:"A",name:"Dobles A"},{id:"B",name:"Singles B"}]},
      participants:{players},
      standard:{entries:players.map(({id,userId,organizationPersonId})=>({id:`entry-${id}`,localProfileIds:[id],participantIds:`${userId}|${organizationPersonId}`,sourceKey:`entry-key-${id}`}))},
      schedule:{schedule:[
        row("a1","A","09:00","09:20","entry-p","entry-q"),
        row("b1","B","09:20","09:40","entry-p","entry-r"),
        row("a2","A","10:00","10:20","entry-p","entry-s"),
        row("a3","A","11:05","11:20","entry-p","entry-t",{stage:"final",courtLabel:"Cancha 2"}),
        row("unknown","A","12:00","12:15",null,null,{stage:"final",provisional:true,status:"reserved"}),
        row("team","B","13:00","13:20","entry-p","entry-u",{categoryEntryType:"team"}),
      ]},
    },
    localMeta:{schedule:{lastConflicts:[{unitId:"missing",code:"SCHEDULE_EXCEEDS_DAILY_END"},{unitId:"a2",code:"SCHEDULE_LOCK_CONFLICT"}]}},
  } as unknown as TournamentDayReformSnapshot;
}
it("summarizes actual rows, unique conflicts, canonical known player waits and unresolved finals",()=>{
  const snapshot=fixture();
  const before=structuredClone(snapshot);
  const summary=summarizeGeneratedSchedule(snapshot);
  expect(summary.scheduledUnits).toBe(6);
  expect(summary.conflicts).toBe(2);
  expect(summary.unscheduled).toBe(1);
  expect(summary.days).toEqual([{day:"2026-12-18",units:6,courts:2,rows:6,endAt:at("13:20")*1000,provisional:1}]);
  // p waits 40 minutes after a1; 20 spent in B -> one idle round.
  // p waits 45 minutes after a2; final duration 15 -> three idle rounds.
  expect(summary.waits.short).toBe(1);
  expect(summary.waits.two).toBe(0);
  expect(summary.waits.long).toBe(1);
  expect(summary.waits.knownPlayers).toBe(5);
  expect(summary.waits.knownMatches).toBe(4);
  expect(snapshot).toEqual(before);
});
it("does not compare waits using settings newer than the generated plan",()=>{
  const snapshot=fixture();
  (snapshot.workspace.core.settings as any).schedulePlanRevision=2;
  const summary=summarizeGeneratedSchedule(snapshot);
  expect(summary.stale).toBe(true);
  expect(summary.days[0]!.units).toBe(6);
  expect(summary.waits.knownMatches).toBe(0);
  expect(summary.waits.short+summary.waits.two+summary.waits.long).toBe(0);
});
it("does not count overnight intervals and counts separate Team rubbers as one block",()=>{
  const snapshot=fixture();
  const rows=snapshot.workspace.schedule.schedule as any[];
  rows.push(row("next-day","A","09:00","09:20","entry-p","entry-u",{startAt:at("09:00","2026-12-19"),endAt:at("09:20","2026-12-19")}));
  rows.push(row("team-rubber","B","13:20","13:40","entry-p","entry-u",{categoryEntryType:"team",scheduleUnitId:"team"}));
  const summary=summarizeGeneratedSchedule(snapshot);
  expect(summary.days[0]!.units).toBe(6);
  expect(summary.days[0]!.rows).toBe(7);
  expect(summary.days[1]!.units).toBe(1);
  expect(summary.waits.short+summary.waits.two+summary.waits.long).toBe(2);
});

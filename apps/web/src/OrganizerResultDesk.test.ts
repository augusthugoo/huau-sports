import { describe,expect,it } from "vitest";
import { buildOrganizerDeskRows, deskTime, organizerDeskWaves, organizerPublicationKeys, organizerRecoveryMode, searchOrganizerDesk } from "./OrganizerResultDesk";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import { printMatchCode,standardPrintKey,teamPrintKey } from "./TournamentDayPrintModel";
const day1=Date.UTC(2027,0,16,22,15)/1000;
const day2=day1+86400;
const match=(id:string,sideA:string,status="ready")=>({categoryId:"s",categoryName:"Singles A",encounterId:id,entryAId:"a",entryBId:"b",sideA,sideB:"Franco",status,scheduleStart:day1-3600,courtLabel:"Old"});
const snapshot={workspace:{standard:{matches:[match("e1","Álvaro"),match("e2","Ana"),match("e3","Sofía","finished"),match("e4","Beto","in_progress"),{...match("bye","Nobody","bye"),entryBId:null}]},schedule:{schedule:[
  {categoryId:"s",encounterId:"e1",startAt:day1,courtLabel:"Cancha 2"},
  {categoryId:"s",encounterId:"e2",startAt:day1,courtLabel:"Cancha 1"},
  {categoryId:"s",encounterId:"e3",startAt:day2,courtLabel:"Cancha 2"},
  {categoryId:"s",encounterId:"e4",startAt:day2,courtLabel:"Cancha 1"},
  {categoryId:"t",encounterId:"et",matchId:"tm",rubberKey:"md",startAt:day2+3600,courtLabel:"Cancha 4"},
]}},team:{categories:[{id:"t",name:"Team",entries:[{id:"a",roster:[{name:"José Pérez"}]}],encounters:[{id:"et",entryAId:"a",entryBId:"b",sideA:"Equipo Sol",sideB:"Equipo Luna",matches:[{id:"tm",status:"ready",rubberKey:"md"}]}]}]}} as unknown as TournamentDaySnapshot;
describe("Organizer results desk",()=>{
  it("uses current scoped court/instant instead of stale match info; omits bye",()=>{
    const rows=buildOrganizerDeskRows(snapshot);expect(rows).toHaveLength(5);
    expect(rows[0]?.court).toBe("Cancha 1");expect(rows[1]?.start).toBe(day1);
    expect(rows.find(r=>r.code===printMatchCode(standardPrintKey("s","e1")))?.court).toBe("Cancha 2");
  });
  it("searches accents, names, printed code, category and court across dates including finished",()=>{
    const rows=buildOrganizerDeskRows(snapshot);
    expect(searchOrganizerDesk(rows,"alvaro cancha 2 singles","all")).toHaveLength(1);
    expect(searchOrganizerDesk(rows,printMatchCode(standardPrintKey("s","e3")).toLowerCase(),"finished")).toHaveLength(1);
    expect(searchOrganizerDesk(rows,"sofia","pending")).toHaveLength(0);
    expect(searchOrganizerDesk(rows,"josé pérez team","pending")[0]?.code).toBe(printMatchCode(teamPrintKey("t","et","tm")));
  });
  it("separates equal clock times on different days and prioritizes explicit live wave without losing overdue or later rows",()=>{
    const rows=buildOrganizerDeskRows(snapshot);const waves=organizerDeskWaves(rows,day2);
    expect(waves.current?.start).toBe(day2);expect(waves.overdue[0]?.rows).toHaveLength(2);
    expect(waves.next?.start).toBe(day2+3600);expect(waves.finished).toHaveLength(1);
    expect(deskTime(day1,"es")).not.toBe(deskTime(day2,"es"));
    expect(deskTime(day1,"en")).not.toBe(deskTime(day2,"en"));
  });
  it("deduplicates backup-only and new local result keys",()=>{
    expect(organizerPublicationKeys(["a","b"],["a","c"])).toEqual(["a","b","c"]);
    expect(organizerPublicationKeys(undefined,[])).toEqual([]);
  });
  it("keeps stale dirty results readable but loads latest automatically if clean",()=>{
    expect(organizerRecoveryMode({publishedRevision:2,dirty:true},3)).toBe("conflict");
    expect(organizerRecoveryMode({publishedRevision:2,dirty:false},3)).toBe("remote");
    expect(organizerRecoveryMode({publishedRevision:3,dirty:true},3)).toBe("cached");
    expect(organizerRecoveryMode(null,3)).toBe("remote");
  });
});

import { describe, expect, it } from "vitest";
import { buildPrintEvent, printMatchCode, standardPrintKey, teamPrintKey } from "./TournamentDayPrintModel";
import { printDocument } from "./TournamentDayPrintDocument";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
const t=(day:number,h=9)=>new Date(2027,0,day,h).getTime()/1000;
function fixture(): TournamentDaySnapshot {
  return {schemaVersion:1,tournamentId:"test",baseRevision:1,createdAt:0,workspace:{
    core:{tournament:{name:"Fictitious <script>alert(1)</script>",courtCount:4},settings:{club:"QA venue"},categories:[{id:"s",name:"Singles"},{id:"d",name:"Doubles"},{id:"t",name:"Teams"}]},
    standard:{matches:[{categoryId:"s",encounterId:"e",sideA:"Ana",sideB:"Beto",status:"finished",bestOf:1,scoreA:21,scoreB:9},{categoryId:"d",encounterId:"e",sideA:"New Partner / A",sideB:"B / C",bestOf:3,sets:[{scoreA:11,scoreB:5},{scoreA:9,scoreB:11}],status:"ready"},{categoryId:"s",encounterId:"wo",status:"finished",sideA:"WO A",sideB:"WO B",walkover:true,scoreA:3,scoreB:0}],competitions:[{categoryId:"s",format:{medal:{bestOf:3}}}]},
    schedule:{schedule:[
      {categoryId:"s",encounterId:"e",courtLabel:"Cancha 1",startAt:t(2),stage:"group",groupName:"A",sideA:"Stale",sideB:"Stale"},
      {categoryId:"d",encounterId:"e",courtLabel:"Cancha 2",startAt:t(2),stage:"group",sideA:"Old Partner / A"},
      {categoryId:"t",encounterId:"e",matchId:"r1",categoryEntryType:"team",courtLabel:"Cancha 3",startAt:t(2),rubberCode:"MD",conditional:true},
      {categoryId:"s",encounterId:"final",courtLabel:"Cancha 1",startAt:t(3),stage:"final",status:"reserved"},
      {categoryId:"s",encounterId:"wo",courtLabel:"Cancha 2",startAt:t(3),stage:"group"},
    ]}},team:{categories:[{id:"t",entries:[{id:"A",roster:[{personId:"p1",name:"Actual A"}]},{id:"B",roster:[{personId:"p2",name:"Actual B"}]}],encounters:[{id:"e",sideA:"Team A",sideB:"Team B",entryAId:"A",entryBId:"B",matches:[{id:"r1",bestOf:1,resultStatus:"local",status:"finished",participants:{sideAPlayerIds:["p1"],sideBPlayerIds:["p2"]},sets:[{scoreA:11,scoreB:7}]}]}]}]}};
}
const options={locale:"es" as const,date:"",court:"",revision:5,dirty:true,qa:true,generatedAt:new Date(2027,0,1),origin:"https://localhost"};
describe("read-only tournament printouts",()=>{
  it("uses current match names and scores, not stale schedule, without mutating snapshot",()=>{const input=fixture(); const before=JSON.stringify(input); const e=buildPrintEvent(input,"es");expect(e.matches[0]?.sideA).toBe("Ana");expect(e.matches[0]?.scores).toEqual([{a:21,b:9}]);expect(e.matches[1]?.sideA).toBe("New Partner / A");expect(JSON.stringify(input)).toBe(before);});
  it("keeps same codes despite timing/court/replacement; distinct category and rubber ids",()=>{const input=fixture();const original=buildPrintEvent(input,"es");const r=input.workspace.schedule.schedule[0];r.startAt=t(3,10);r.courtLabel="Cancha 4";r.sideA="Other";const after=buildPrintEvent(input,"es");expect(after.matches.find(m=>m.key===original.matches[0]?.key)?.code).toBe(original.matches[0]?.code);expect(new Set(original.matches.map(m=>m.code)).size).toBe(5);expect(printMatchCode(standardPrintKey("s","e"))).toBe(original.matches[0]?.code);expect(printMatchCode(teamPrintKey("t","e","r1"))).toBe(original.matches[2]?.code);});
  it("keeps future reservations and correct final best-of, marks actual WO",()=>{const data=buildPrintEvent(fixture(),"es");expect(data.matches.find(m=>m.key===standardPrintKey("s","final"))).toMatchObject({sideA:"Cruce por definir",bestOf:3,status:"reserved"});expect(data.matches.find(m=>m.key===standardPrintKey("s","wo"))?.status).toBe("walkover");});
  it("includes actual team lineups and conditional tie rubber, not planned players",()=>{const data=buildPrintEvent(fixture(),"es");expect(data.matches[2]).toMatchObject({team:true,conditional:true,playersA:["Actual A"],playersB:["Actual B"]});const input=fixture();input.team.categories[0].encounters[0].matches[0].resultStatus=null;expect(buildPrintEvent(input,"es").matches[2]?.playersA).toEqual([]);});
  it("shows configured empty court and two local dates",()=>{const data=buildPrintEvent(fixture(),"es");expect(data.days).toEqual(["2027-01-02","2027-01-03"]);expect(data.courts).toEqual(["Cancha 1","Cancha 2","Cancha 3","Cancha 4"]);});
  it("warns on duplicate or missing sporting IDs without fabricating matches",()=>{const input=fixture();input.workspace.schedule.schedule.push({...input.workspace.schedule.schedule[0]},{courtLabel:"Cancha 4",startAt:t(2)});const data=buildPrintEvent(input,"es");expect(data.warnings).toHaveLength(2);expect(data.matches).toHaveLength(6);});
  it("prints legacy reserved rows with temporary codes instead of inventing sporting ids",()=>{const input=fixture();input.workspace.schedule.schedule.push({id:"legacy",categoryId:"s",encounterId:null,courtLabel:"Cancha 4",startAt:t(3),status:"reserved"});const data=buildPrintEvent(input,"es");expect(data.matches.find(m=>m.code.startsWith("R-"))).toMatchObject({sideA:"Cruce por definir",status:"reserved"});expect(data.warnings[0]).toContain("reservas provisionales antiguas");});
  it("prints every code across three formats, escapes untrusted text and warns local",()=>{const data=buildPrintEvent(fixture(),"es");for(const kind of ["schedule","court","desk"] as const){const doc=printDocument(data,{...options,kind});for(const m of data.matches)expect(doc).toContain(m.code);expect(doc).toContain("&lt;script&gt;");expect(doc).not.toContain("<script>");expect(doc).toContain("CAMBIOS SIN PUBLICAR");expect(doc).toContain("DATOS DE PRUEBA");expect(doc).toContain("Revisión publicada 5");expect(doc).toContain("NO JUGAR / WO");}});
  it("honours court and date filters and correct A4 orientation",()=>{const data=buildPrintEvent(fixture(),"es");const doc=printDocument(data,{...options,kind:"court",date:"2027-01-02",court:"Cancha 2"});expect(doc).toContain(data.matches[1]!.code);expect(doc).not.toContain(data.matches[0]!.code);expect(doc).toContain("A4 portrait");expect(doc).toContain("Firma lado A");expect(doc).toContain("Firma lado B");expect(printDocument(data,{...options,kind:"schedule"})).toContain("A4 landscape");});
  it("lets Chromium fit portrait rows by their actual height, repeating headings without fixed-count chunks",()=>{
    const data=buildPrintEvent(fixture(),"es");
    const example=data.matches[1]!;
    const longName="Alejandra Valentina Fernández de la Cruz / Maximiliano Alejandro Rodríguez Pereira";
    const matches=Array.from({length:20},(_,i)=>({
      ...example,key:standardPrintKey("d",i),code:printMatchCode(standardPrintKey("d",i)),
      day:"2027-01-02",court:"Cancha 2",startAt:t(2)+i*900,
      sideA:longName,sideB:"María Victoria González de los Santos / Sebastián Nicolás Martínez de Oliveira",
      bestOf:i===0?3:1,scores:[],
    }));
    const expanded={...data,days:["2027-01-02"],matches};
    const court=printDocument(expanded,{...options,kind:"court"});
    const desk=printDocument(expanded,{...options,kind:"desk"});
    for(const doc of [court,desk]){
      expect(doc.match(/<section class="sheet">/g)).toHaveLength(1);
      expect(doc).toContain('thead{display:table-header-group');
      expect(doc).toContain('tfoot{display:table-footer-group');
      expect(doc).toContain('tr{break-inside:avoid');
      expect(doc).toContain('class="page-heading"');
      expect(doc).toContain('class="page-footer"');
      expect(doc).toContain("Alejandra Valentina Fernández de la Cruz<br>Maximiliano Alejandro Rodríguez Pereira");
      expect(doc.match(/class="scoreline"/g)).toHaveLength(22);
      for(const match of matches)expect(doc.split(match.code)).toHaveLength(2);
    }
    expect(court.match(/class="match-row"/g)).toHaveLength(20);
    expect(court.match(/Firma lado A/g)).toHaveLength(20);
    expect(court.match(/Firma lado B/g)).toHaveLength(20);
    expect(desk.match(/class="checkbox"/g)).toHaveLength(20);
  });

});

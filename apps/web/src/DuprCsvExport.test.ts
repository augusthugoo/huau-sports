import { describe, expect, it } from "vitest";
import { buildDuprCsv, collectDuprMatches, DUPR_CSV_HEADERS, validDuprDate, type DuprPlayer } from "./DuprCsvExport";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";

const players:DuprPlayer[]=[
  {id:"p1",organizationPersonId:"o1",userId:"u1",displayName:"Jane, Doe",duprId:"AB12C3"},
  {id:"p2",organizationPersonId:"o2",displayName:"Alex Smith",duprId:"DE45F6"},
  {id:"p3",organizationPersonId:"o3",displayName:"Sam Lee",duprId:"GH78I9"},
  {id:"p4",organizationPersonId:"o4",displayName:"Chris Park",duprId:"JK01L2"},
];
const scheduled=Date.parse("2025-01-15T12:00:00-03:00")/1000;
const options={event:"Tuesday Night League",clubId:"12345",location:"Club, Montevideo",dates:{},rallyConfirmed:false};
function fixture():TournamentDaySnapshot{
  return {schemaVersion:1,tournamentId:"t1",baseRevision:1,createdAt:scheduled,
    workspace:{core:{tournament:{name:"Event",timezone:"America/Montevideo"},categories:[{id:"s",name:"Singles",entryType:"individual"},{id:"d",name:"Doubles",entryType:"pair"}]},
      participants:{players:[],playerCategories:[]},schedule:{schedule:[]},
      standard:{entries:[{id:"s1",categoryId:"s",participantIds:"o1"},{id:"s2",categoryId:"s",participantIds:"o2"},{id:"d1",categoryId:"d",participantIds:"o1|o2"},{id:"d2",categoryId:"d",participantIds:"o3|o4"}],competitions:[],matches:[
        {categoryId:"s",encounterId:"e1",matchId:"m1",entryAId:"s1",entryBId:"s2",sideA:"Jane",sideB:"Alex",status:"finished",resultStatus:"local",bestOf:1,scoreA:11,scoreB:0,winnerEntryId:"s1",scheduleStart:scheduled,sets:[]},
        {categoryId:"d",encounterId:"e2",matchId:"m2",entryAId:"d1",entryBId:"d2",status:"finished",resultStatus:"final",bestOf:3,scoreA:2,scoreB:1,winnerEntryId:"d1",scheduleStart:scheduled,sets:[{setNumber:1,scoreA:11,scoreB:8},{setNumber:2,scoreA:9,scoreB:11},{setNumber:3,scoreA:11,scoreB:7}]},
      ]}},
    team:{categories:[{id:"team",name:"Team",format:{encounter:{rubbers:[{key:"r",mode:"doubles",scoringMode:null}]}},encounters:[{id:"te",sideA:"Team A",sideB:"Team B",matches:[
      {id:"tm",rubberKey:"r",mode:"doubles",status:"finished",resultStatus:"corrected",bestOf:3,scoreA:31,scoreB:26,winnerSide:"A",scheduleStart:scheduled,sets:[{scoreA:11,scoreB:8},{scoreA:9,scoreB:11},{scoreA:11,scoreB:7}],participants:{sideAPlayerIds:["o1","o2"],sideBPlayerIds:["o3","o4"]}},
    ]}]}]}};
}
describe("DUPR CSV bulk import",()=>{
  it("exports a tournament-scoped DUPR ID for a manual participant without a HUAU account",()=>{
    const manual=players.map((p,i)=>i===1?{...p,userId:null,duprId:"MANUAL123"}:p);
    const matches=collectDuprMatches(fixture(),manual).matches;
    expect(matches).toHaveLength(3);
    const csv=buildDuprCsv(matches.map(match=>({...match,scoreType:"SIDEOUT" as const})),options);
    expect(csv).toContain("Alex Smith,MANUAL123");
  });
  it("exports singles, doubles and each completed team rubber with actual players",()=>{
    const result=collectDuprMatches(fixture(),players);
    expect(result.matches).toHaveLength(3);
    expect(result.matches.map(match=>match.matchType)).toEqual(["S","D","D"]);
    expect(result.matches[2]?.games).toEqual([{scoreA:11,scoreB:8},{scoreA:9,scoreB:11},{scoreA:11,scoreB:7}]);
    const csv=buildDuprCsv(result.matches.map(match=>({...match,scoreType:"SIDEOUT" as const})),options);
    expect(DUPR_CSV_HEADERS).toHaveLength(28);
    expect(csv.split("\r\n")[0]).toBe(DUPR_CSV_HEADERS.join(","));
    expect(csv).toContain('S,Tuesday Night League,2025-01-15,"Jane, Doe",AB12C3,,,,,Alex Smith,DE45F6');
    expect(csv).toContain(',"Club, Montevideo",SIDEOUT');
  });
  it("never guesses a scoring method for legacy matches and blocks export until defined",()=>{
    const result=collectDuprMatches(fixture(),players);
    expect(result.matches.map(match=>match.scoreType)).toEqual([null,null,null]);
    expect(()=>buildDuprCsv(result.matches,options)).toThrow("DUPR_EXPORT_SCORING_REQUIRED");
    const rally=result.matches.map(match=>({...match,scoreType:"RALLY" as const}));
    expect(()=>buildDuprCsv(rally,options)).toThrow("DUPR_EXPORT_RALLY_UNCONFIRMED");
    const csv=buildDuprCsv(rally,{...options,rallyConfirmed:true});
    expect(csv.trim().split("\r\n").slice(1).every(row=>row.endsWith(",RALLY"))).toBe(true);
  });
  it("supports mixed scoring types and preserves explicit recorded methods",()=>{
    const snapshot=fixture();
    snapshot.workspace.standard.matches[0].scoringMode="sideout";
    snapshot.workspace.standard.matches[1].scoringMode="rally";
    const result=collectDuprMatches(snapshot,players);
    expect(result.matches.map(match=>match.scoreType)).toEqual(["SIDEOUT","RALLY",null]);
    const csv=buildDuprCsv([result.matches[0]!,result.matches[1]!],{...options,rallyConfirmed:true});
    expect(csv.trim().split("\r\n").slice(1).map(row=>row.split(",").at(-1))).toEqual(["SIDEOUT","RALLY"]);
  });
  it("inherits group and post-group modes from the saved format without overriding actual match mode",()=>{
    const snapshot=fixture();
    const [single,double]=snapshot.workspace.standard.matches;
    single.stage="group";
    double.stage="playoff";
    snapshot.workspace.standard.competitions=[{categoryId:"s",format:{groupScoringMode:"rally",finalScoringMode:"sideout"},encounters:[]}];
    snapshot.workspace.core.categories[1].configJson=JSON.stringify({groupScoringMode:"rally",finalScoringMode:"sideout"});
    snapshot.team.categories[0].encounters[0].stage="final";
    let rows=collectDuprMatches(snapshot,players).matches;
    expect(rows.map(row=>[row.categoryId,row.phase,row.scoreType])).toEqual([["s","group","RALLY"],["d","final","SIDEOUT"],["team","final",null]]);
    double.scoringMode="rally";
    rows=collectDuprMatches(snapshot,players).matches;
    expect(rows[1]?.scoreType).toBe("RALLY");
    delete double.scoringMode;
    double.stage="unknown";
    expect(collectDuprMatches(snapshot,players).matches[1]?.scoreType).toBeNull();
  });
  it("excludes a marked WO, a pending match and a team result without actual players",()=>{
    const snapshot=fixture();
    snapshot.workspace.standard.matches[0].walkover=true;
    snapshot.workspace.standard.matches[1].status="pending";
    delete snapshot.team.categories[0].encounters[0].matches[0].participants;
    const result=collectDuprMatches(snapshot,players);
    expect(result.matches).toHaveLength(0);
    expect(result.unfinished).toBe(1);
    expect(result.omitted.map(row=>row.reason)).toEqual(["ADMINISTRATIVE_RESULT","PARTICIPANTS_UNRESOLVED"]);
  });
  it("rejects missing IDs, duplicate IDs, and duplicate match identity",()=>{
    expect(collectDuprMatches(fixture(),players.map((p,i)=>i===0?{...p,duprId:null}:p)).matches).toHaveLength(0);
    expect(collectDuprMatches(fixture(),players.map((p,i)=>i===1?{...p,duprId:"AB12C3"}:p)).matches).toHaveLength(0);
    const snapshot=fixture();
    snapshot.workspace.standard.matches.push({...snapshot.workspace.standard.matches[0]});
    expect(collectDuprMatches(snapshot,players).matches).toHaveLength(2);
  });
  it("does not treat an aggregate best of three score as actual games",()=>{
    const snapshot=fixture();
    snapshot.workspace.standard.matches[1].sets=[];
    snapshot.team.categories[0].encounters[0].matches[0].sets=[];
    expect(collectDuprMatches(snapshot,players).matches).toHaveLength(1);
  });
  it("uses real dates, no fictitious fallback, and requires rally confirmation",()=>{
    const snapshot=fixture();
    snapshot.workspace.standard.matches[0].scheduleStart=null;
    snapshot.team.categories[0].format.encounter.rubbers[0].scoringMode="rally-win-by-2-cap-21";
    const result=collectDuprMatches(snapshot,players);
    expect(validDuprDate("2025-02-30")).toBe(false);
    expect(result.matches[0]?.date).toBe("");
    expect(()=>buildDuprCsv([result.matches[0]!],options)).toThrow("DUPR_EXPORT_DATE_REQUIRED");
    expect(()=>buildDuprCsv([result.matches[2]!],options)).toThrow("DUPR_EXPORT_RALLY_UNCONFIRMED");
    expect(buildDuprCsv([result.matches[2]!],{...options,rallyConfirmed:true})).toContain(",RALLY");
  });
});

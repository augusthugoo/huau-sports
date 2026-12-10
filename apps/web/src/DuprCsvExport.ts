/* eslint-disable @typescript-eslint/no-explicit-any */
import { standardScoringModeFor } from "@huau/core";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";

export const DUPR_CSV_HEADERS = ["matchType", "event", "date", "playerA1", "playerA1DuprId", "playerA1ExternalId", "playerA2", "playerA2DuprId", "playerA2ExternalId", "playerB1", "playerB1DuprId", "playerB1ExternalId", "playerB2", "playerB2DuprId", "playerB2ExternalId", "teamAGame1", "teamBGame1", "teamAGame2", "teamBGame2", "teamAGame3", "teamBGame3", "teamAGame4", "teamBGame4", "teamAGame5", "teamBGame5", "clubId", "location", "scoreType"] as const;
export type DuprPlayer = {id:string; organizationPersonId?:string|null; userId?:string|null; displayName:string; duprId?:string|null};
export type DuprGame = {scoreA:number;scoreB:number};
export type DuprScoreType = "SIDEOUT"|"RALLY";
export type DuprCandidate = {key:string;category:string;categoryId:string;phase:"group"|"final"|"unknown";label:string;matchType:"S"|"D";date:string;scoreType:DuprScoreType|null;a:DuprPlayer[];b:DuprPlayer[];games:DuprGame[]};
export type DuprOmission = {key:string;label:string;reason:string};
export type DuprReview = {matches:DuprCandidate[];omitted:DuprOmission[];unfinished:number};

function array(value:unknown):any[] {return Array.isArray(value)?value:[];}
function nonempty(value:unknown):string {return typeof value==="string"?value.trim():"";}
function ids(value:unknown):string[] {
  if(typeof value==="string")return value.split("|").map(x=>x.trim()).filter(Boolean);
  return array(value).map(nonempty).filter(Boolean);
}
function safeCell(value:string):boolean {
  return !/^[\s]*[=+\-@]/.test(value) && !/[\u0000-\u001f\u007f]/.test(value);
}
function playerId(player:DuprPlayer):string {return nonempty(player.duprId);}
function validPlayer(player:DuprPlayer):boolean {
  const id=playerId(player);
  return Boolean(id && id.length<=80 && safeCell(id) && !/\s/.test(id) && nonempty(player.displayName) && safeCell(player.displayName));
}
function dateFromTimestamp(value:unknown,timezone:string):string {
  if(typeof value!=="number"||!Number.isFinite(value)||value<=0)return "";
  try{
    const parts=new Intl.DateTimeFormat("en-CA",{timeZone:timezone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(value<1e12?value*1000:value));
    const get=(type:string)=>parts.find(part=>part.type===type)?.value??"";
    return `${get("year")}-${get("month")}-${get("day")}`;
  }catch{return "";}
}
export function validDuprDate(value:string):boolean {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const date=new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value;
}
function isAdministrative(match:any):boolean {
  const tags=[match.status,match.resultStatus,match.resultType,match.resultReason,match.outcome,match.reason,match.scheduleStatus]
    .map(value=>String(value??"").toLowerCase().replace(/[\s_-]/g,""));
  return [match.walkover,match.isWalkover,match.forfeit,match.isForfeit,match.noShow,match.isBye].some(value=>value===true||value===1)
    ||tags.some(value=>["wo","w/o","walkover","forfeit","noshow","bye","skipped","cancelled","canceled","withdrawn","retired","abandoned"].includes(value));
}
function gamesFor(match:any,team:boolean):DuprGame[]|null {
  const bestOf=match.bestOf;
  if(bestOf!==1&&bestOf!==3&&bestOf!==5)return null;
  const sets=array(match.sets);
  const raw=sets.length?sets:bestOf===1&&!team?[{scoreA:match.scoreA,scoreB:match.scoreB}]:[];
  // Set numbers in stored matches are one-based; never fill a missing game with zero.
  if(raw.some((set,index)=>set.setNumber!=null&&set.setNumber!==index+1))return null;
  if(raw.length>bestOf||raw.length===0||raw.some(set=>!Number.isInteger(set.scoreA)||!Number.isInteger(set.scoreB)||set.scoreA<0||set.scoreB<0||set.scoreA===set.scoreB))return null;
  const games=raw.map(set=>({scoreA:set.scoreA as number,scoreB:set.scoreB as number}));
  const need=Math.floor(bestOf/2)+1;
  let a=0,b=0;
  for(let i=0;i<games.length;i++){
    if(a===need||b===need)return null;
    const game=games[i]!;
    if(game.scoreA>game.scoreB)a++;else b++;
  }
  if(a!==need&&b!==need)return null;
  if(team){
    if(match.scoreA!==games.reduce((sum,game)=>sum+game.scoreA,0)||match.scoreB!==games.reduce((sum,game)=>sum+game.scoreB,0))return null;
  }else if(bestOf>1&&(match.scoreA!==a||match.scoreB!==b))return null;
  else if(bestOf===1&&(match.scoreA!==games[0]!.scoreA||match.scoreB!==games[0]!.scoreB))return null;
  if(match.winnerSide!=null&&match.winnerSide!==(a>b?"A":"B"))return null;
  if(match.winnerEntryId!=null&&match.winnerEntryId!==(a>b?match.entryAId:match.entryBId))return null;
  return games;
}
function scoring(value:unknown):DuprScoreType|null {
  if(value==="sideout"||value==="SIDEOUT")return "SIDEOUT";
  if(value==="rally-win-by-2-cap-21"||value==="RALLY"||value==="rally")return "RALLY";
  return null;
}
function entryIds(entry:any):string[] {
  if(!entry)return [];
  const canonical=ids(entry.participantIds);
  if(canonical.length)return canonical;
  const local=ids(entry.localProfileIds);
  if(local.length)return local;
  if(entry.sourceKind==="legacy_player"&&nonempty(entry.sourceKey))return [entry.sourceKey];
  if(entry.sourceKind==="legacy_pair"&&nonempty(entry.sourceKey))return entry.sourceKey.split(":").filter(Boolean);
  return [];
}
export function collectDuprMatches(snapshot:TournamentDaySnapshot,players:DuprPlayer[]):DuprReview {
  const matches:DuprCandidate[]=[],omitted:DuprOmission[]=[];
  let unfinished=0;
  const byId=new Map<string,DuprPlayer|null>();
  const idOwners=new Map<string,Set<string>>();
  for(const player of players){
    for(const key of [player.id,player.organizationPersonId,player.userId]){
      if(!key)continue;
      if(!byId.has(key))byId.set(key,player);
      else if(byId.get(key)?.id!==player.id)byId.set(key,null);
    }
    const id=playerId(player).toUpperCase();
    if(id){const owners=idOwners.get(id)??new Set<string>();owners.add(player.id);idOwners.set(id,owners);}
  }
  const categories=new Map(array(snapshot.workspace.core.categories).map(category=>[String(category.id),category]));
  const entries=new Map(array(snapshot.workspace.standard.entries).map(entry=>[`${entry.categoryId}:${entry.id}`,entry]));
  const competitionMatches=new Map<string,any>();
  const competitionFormats=new Map<string,unknown>();
  for(const competition of array(snapshot.workspace.standard.competitions)){
    if(competition.format)competitionFormats.set(String(competition.categoryId),competition.format);
    for(const encounter of array(competition.encounters))competitionMatches.set(`${competition.categoryId}:${encounter.id}`,encounter);
  }
  const timezone=nonempty(snapshot.workspace.core.tournament?.timezone)||"America/Montevideo";
  const schedule=new Map<string,number>();
  for(const row of array(snapshot.workspace.schedule?.schedule)){
    const key=nonempty(row.matchId)||nonempty(row.encounterId);
    if(key&&typeof row.startAt==="number")schedule.set(key,row.startAt);
  }
  const seen=new Set<string>(),duplicate=new Set<string>();
  const phaseFor=(stage:unknown):DuprCandidate["phase"]=>stage==="group"?"group":["playoff","consolation","bronze","final"].includes(String(stage))?"final":"unknown";
  const add=(key:string,categoryId:string,category:string,label:string,match:any,mode:unknown,aIds:string[],bIds:string[],scoreMode:unknown,stage:unknown)=>{
    if(key.endsWith(":undefined")||key.endsWith(":null")||key.endsWith(":")){omitted.push({key,label,reason:"MATCH_ID_MISSING"});return;}
    if(seen.has(key)){duplicate.add(key);omitted.push({key,label,reason:"DUPLICATE_MATCH"});return;}
    seen.add(key);
    if(isAdministrative(match)){omitted.push({key,label,reason:"ADMINISTRATIVE_RESULT"});return;}
    if(match.status!=="finished"){unfinished++;return;}
    if(!["local","final","corrected"].includes(match.resultStatus)){
      omitted.push({key,label,reason:"NO_RECORDED_RESULT"});return;
    }
    const fail=(reason:string)=>omitted.push({key,label,reason});
    const n=mode==="individual"||mode==="singles"?1:mode==="pair"||mode==="doubles"?2:0;
    if(!n||aIds.length!==n||bIds.length!==n){fail("PARTICIPANTS_UNRESOLVED");return;}
    const people=[...aIds,...bIds].map(id=>byId.get(id));
    if(people.some(player=>!player)){fail("PARTICIPANTS_UNRESOLVED");return;}
    const resolved=people as DuprPlayer[];
    if(resolved.some(player=>!validPlayer(player))){fail("MISSING_OR_INVALID_DUPR_ID");return;}
    const codes=resolved.map(player=>playerId(player).toUpperCase());
    if(new Set(codes).size!==2*n||codes.some(code=>idOwners.get(code)?.size!==1)){
      fail("DUPLICATE_DUPR_ID");return;
    }
    const games=gamesFor(match,key.startsWith("t:"));
    if(!games){fail("INVALID_OR_INCOMPLETE_SCORE");return;}
    const scoreType=scoring(scoreMode);
    // Unknown or legacy scoring is reviewable, but never silently exported.
    const date=dateFromTimestamp(match.scheduleStart??schedule.get(nonempty(match.matchId)||nonempty(match.id))??schedule.get(nonempty(match.encounterId)),timezone);
    matches.push({key,categoryId,category,phase:phaseFor(stage),label,matchType:n===1?"S":"D",date,scoreType,a:resolved.slice(0,n),b:resolved.slice(n),games});
  };
  for(const match of array(snapshot.workspace.standard.matches)){
    const cid=String(match.categoryId),category=categories.get(cid);
    const original=competitionMatches.get(`${cid}:${match.encounterId}`);
    const entryA=original?.entryA?.id===match.entryAId&&entryIds(original.entryA).length?original.entryA:entries.get(`${cid}:${match.entryAId}`);
    const entryB=original?.entryB?.id===match.entryBId&&entryIds(original.entryB).length?original.entryB:entries.get(`${cid}:${match.entryBId}`);
    const key=`s:${cid}:${String(match.matchId??match.encounterId)}`;
    const label=`${match.sideA??entryA?.name??"?"} / ${match.sideB??entryB?.name??"?"}`;
    const stage=match.stage??original?.stage;
    let format=competitionFormats.get(cid);
    if(!format&&typeof category?.configJson==="string"){
      try{format=JSON.parse(category.configJson);}catch{/* Legacy or damaged config: remain unknown. */}
    }
    const recorded=match.scoringMode??original?.scoringMode;
    const scoreMode=recorded==null||recorded===""?standardScoringModeFor(format,stage):recorded;
    add(key,cid,String(category?.name??match.categoryName??cid),label,match,category?.entryType,entryIds(entryA),entryIds(entryB),scoreMode,stage);
  }
  for(const category of array(snapshot.team.categories)){
    for(const encounter of array(category.encounters)){
      for(const match of array(encounter.matches)){
        const def=array(category.format?.encounter?.rubbers).find(row=>row.key===match.rubberKey);
        const label=`${encounter.sideA??"?"} / ${encounter.sideB??"?"} · ${def?.label??match.rubberKey??""}`;
        // Team Results V2 records actual people. A planned roster/lineup is never used.
        const a=ids(match.participants?.sideAPlayerIds),b=ids(match.participants?.sideBPlayerIds);
        add(`t:${category.id}:${String(match.id)}`,String(category.id),String(category.name??category.id),label,match,def?.mode??match.mode,a,b,match.scoringMode??def?.scoringMode,encounter.stage);
      }
    }
  }
  return {matches:matches.filter(match=>!duplicate.has(match.key)),omitted,unfinished};
}
function csvCell(value:string|number):string {
  const text=String(value);
  return /[",\r\n]/.test(text)?`"${text.replace(/"/g,'""')}"`:text;
}
export function buildDuprCsv(matches:DuprCandidate[], options:{event:string;clubId:string;location:string;dates:Record<string,string>;rallyConfirmed:boolean}):string {
  const event=options.event.trim(),clubId=options.clubId.trim(),location=options.location.trim();
  if(!event||!clubId||!location||![event,clubId,location].every(safeCell))throw new Error("DUPR_EXPORT_METADATA_REQUIRED");
  if(!matches.length)throw new Error("DUPR_EXPORT_EMPTY");
  const seen=new Set<string>();
  const rows=matches.map(match=>{
    if(seen.has(match.key))throw new Error("DUPR_EXPORT_DUPLICATE_MATCH");
    seen.add(match.key);
    const date=options.dates[match.key]??match.date;
    if(!validDuprDate(date))throw new Error("DUPR_EXPORT_DATE_REQUIRED");
    if(match.scoreType!=="SIDEOUT"&&match.scoreType!=="RALLY")throw new Error("DUPR_EXPORT_SCORING_REQUIRED");
    if(match.scoreType==="RALLY"&&!options.rallyConfirmed)throw new Error("DUPR_EXPORT_RALLY_UNCONFIRMED");
    const n=match.matchType==="S"?1:2;
    if(match.a.length!==n||match.b.length!==n||[...match.a,...match.b].some(player=>!validPlayer(player)))throw new Error("DUPR_EXPORT_INVALID_PLAYER");
    const codes=[...match.a,...match.b].map(player=>playerId(player).toUpperCase());
    if(new Set(codes).size!==n*2)throw new Error("DUPR_EXPORT_DUPLICATE_PLAYER");
    const people=[match.a[0],match.a[1],match.b[0],match.b[1]];
    const row:(string|number)[]=[match.matchType,event,date];
    for(const player of people)row.push(player?nonempty(player.displayName):"",player?playerId(player):"","");
    if(!match.games.length||match.games.length>5)throw new Error("DUPR_EXPORT_INVALID_SCORE");
    for(let i=0;i<5;i++){const game=match.games[i];row.push(game?.scoreA??"",game?.scoreB??"");}
    row.push(clubId,location,match.scoreType);
    if(row.length!==DUPR_CSV_HEADERS.length)throw new Error("DUPR_EXPORT_COLUMN_COUNT");
    return row.map(csvCell).join(",");
  });
  return [DUPR_CSV_HEADERS.join(","),...rows].join("\r\n")+"\r\n";
}

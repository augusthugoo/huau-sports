/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Locale } from "./i18n";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import { printMatchCode, standardPrintKey, teamPrintKey } from "./TournamentDayPrintModel";
const arr = (value: unknown): any[] => Array.isArray(value) ? value : [];
const str = (value: unknown) => value == null ? "" : String(value);
const positive = (value: unknown) => Number.isFinite(Number(value)) && Number(value)>0 ? Number(value) : 0;
export type OrganizerDeskRow = {
  key: string; code: string; category: string; court: string; start: number; status: string;
  finished: boolean; search: string;
  match: any; kind: "standard" | "team"; teamCategory?: any; encounter?: any;
};
const clean = (value:string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
export const deskTime = (value: number, locale: Locale) => value
  ? new Date(value*1000).toLocaleString(locale==="es"?"es-UY":"en-GB",{weekday:"short",day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"})
  : locale==="es"?"Sin horario":"Unscheduled";

export function buildOrganizerDeskRows(snapshot:TournamentDaySnapshot):OrganizerDeskRow[] {
  const schedule=new Map<string,any>();
  for(const row of arr(snapshot.workspace.schedule.schedule)){
    if(!positive(row.startAt))continue;
    const key=row.categoryEntryType==="team"||row.rubberKey||str(row.scheduleUnitId).startsWith("team:")
      ?teamPrintKey(row.categoryId,row.encounterId,row.matchId)
      :standardPrintKey(row.categoryId,row.encounterId);
    if(!schedule.has(key)||positive(row.startAt)<positive(schedule.get(key).startAt))schedule.set(key,row);
  }
  const output:OrganizerDeskRow[]=[];
  const add=(key:string,category:string,match:any,sideA:string,sideB:string,kind:OrganizerDeskRow["kind"],teamCategory?:any,encounter?:any)=>{
    const slot=schedule.get(key);const start=positive(slot?.startAt??match.scheduleStart);
    const court=str(slot?.courtLabel??match.courtLabel);const code=printMatchCode(key);
    const status=str(match.status);const finished=status==="finished"||Boolean(match.resultStatus && (kind==="team"));
    const roster=kind==="team"?arr(teamCategory?.entries).filter(e=>[encounter?.entryAId,encounter?.entryBId].includes(e.id)).flatMap(e=>arr(e.roster).map(m=>str(m.name))):[];
    output.push({key,code,category,court,start,status,finished,kind,match,teamCategory,encounter,
      search:clean([code,category,court,sideA,sideB,match.groupName,match.roundLabel,encounter?.roundLabel,match.rubberKey,...roster,start?deskTime(start,"es"):"",start?deskTime(start,"en"):""].map(str).join(" "))});
  };
  for(const match of arr(snapshot.workspace.standard.matches)){
    if(!match.entryAId||!match.entryBId||["bye","skipped","cancelled"].includes(str(match.status)))continue;
    add(standardPrintKey(match.categoryId,match.encounterId),str(match.categoryName),match,str(match.sideA),str(match.sideB),"standard");
  }
  for(const category of arr(snapshot.team.categories))for(const encounter of arr(category.encounters)){
    if(!encounter.entryAId||!encounter.entryBId||["bye","skipped","cancelled"].includes(str(encounter.status)))continue;
    for(const match of arr(encounter.matches)){
      if(["bye","skipped","cancelled"].includes(str(match.status)))continue;
      add(teamPrintKey(category.id,encounter.id,match.id),str(category.name),match,str(encounter.sideA),str(encounter.sideB),"team",category,encounter);
    }
  }
  return output.sort((a,b)=>(a.start||Infinity)-(b.start||Infinity)||a.court.localeCompare(b.court,undefined,{numeric:true})||a.code.localeCompare(b.code));
}
export function searchOrganizerDesk(rows:OrganizerDeskRow[],query:string,status:"all"|"pending"|"finished"):OrganizerDeskRow[]{
  const terms=clean(query).trim().split(/\s+/).filter(Boolean);
  return rows.filter(r=>(status==="all"||r.finished===(status==="finished"))&&terms.every(term=>r.search.includes(term)));
}
export function organizerDeskWaves(rows:OrganizerDeskRow[],now:number) {
  const map=new Map<number,OrganizerDeskRow[]>();
  for(const row of rows)if(!row.finished&&row.start){const wave=map.get(row.start)??[];wave.push(row);map.set(row.start,wave);}
  const waves=[...map.entries()].sort(([a],[b])=>a-b).map(([start,rows])=>({start,rows}));
  const current=waves.find(w=>w.rows.some(r=>r.status==="in_progress"))??waves.find(w=>w.start<=now)??null;
  const next=waves.find(w=>w.start>(current?.start??now))??null;
  return {current,next,overdue:current?waves.filter(w=>w.start<current.start):[],later:waves.filter(w=>w.start>(next?.start??current?.start??now)),unscheduled:rows.filter(r=>!r.finished&&!r.start),finished:rows.filter(r=>r.finished).reverse()};
}
export function organizerPublicationKeys(backedUp:string[]|undefined,local:string[]):string[]{
  return [...new Set([...(backedUp??[]),...local])];
}
/** A dirty, older local snapshot remains readable but must not overwrite the newer one. */
export function organizerRecoveryMode(cached:{publishedRevision:number;dirty:boolean}|null,revision:number):"cached"|"conflict"|"remote" {
  if(cached?.publishedRevision===revision)return "cached";
  return cached?.dirty?"conflict":"remote";
}

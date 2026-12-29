/* eslint-disable @typescript-eslint/no-explicit-any */
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import { actualTeamPlayerIds } from "./TeamResultParticipants";
import type { Locale } from "./i18n";

export type PrintKind = "schedule" | "court" | "desk";
export type PrintMatch = {
  key: string; code: string; day: string; startAt: number; court: string;
  category: string; phase: string; sideA: string; sideB: string;
  status: string; bestOf: number; scores: {a: number; b: number}[];
  team: boolean; playersA: string[]; playersB: string[]; slots: number; conditional: boolean;
};
export type PrintEvent = { name: string; venue: string; days: string[]; courts: string[]; matches: PrintMatch[]; warnings: string[] };
const str = (value: unknown) => value == null ? "" : String(value);
const arr = (value: unknown): any[] => Array.isArray(value) ? value : [];
const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
export const standardPrintKey = (category: unknown, encounter: unknown) => JSON.stringify(["standard",str(category),str(encounter)]);
export const teamPrintKey = (category: unknown, encounter: unknown, match: unknown) => JSON.stringify(["team",str(category),str(encounter),str(match)]);
// Stable across reordering/reprinting and provisional final binding. Never derive from time or names.
export function printMatchCode(key: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(key)) hash = BigInt.asUintN(64,(hash ^ BigInt(byte))*0x100000001b3n);
  return (key.startsWith('["team"') ? "T-" : key.startsWith('["reservation"') ? "R-" : "M-") + (hash % (36n**10n)).toString(36).toUpperCase().padStart(10,"0");
}
export const printDayKey = (seconds: number): string => {
  const d = new Date(seconds*1000);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
};
const compareCourt = (a:string,b:string) => a.localeCompare(b,undefined,{numeric:true,sensitivity:"base"});
function labels(row:any, match:any, locale:Locale): string {
  const groups = str(match?.groupName ?? row.groupName);
  const stage = str(match?.stage ?? row.stage);
  const label = str(match?.roundLabel ?? row.roundLabel);
  const phase = stage === "group" ? (groups ? (/^(grupo|group)\b/i.test(groups)?groups:tr(locale,"Grupo ","Group ")+groups) : tr(locale,"Grupos","Groups")) : ({
    quarterfinal:tr(locale,"Cuartos","Quarterfinal"), semifinal:tr(locale,"Semifinal","Semifinal"),
    final:"Final", round_of_16:tr(locale,"Octavos","Round of 16"),
    bronze:tr(locale,"Tercer puesto","Third place")
  } as Record<string,string>)[stage] || label || stage;
  return [phase, row.rubberCode ?? row.rubberKey].filter(Boolean).join(" · ");
}
function scores(match:any): {a:number;b:number}[] {
  if (!match) return [];
  const sets = arr(match.sets);
  return (sets.length ? sets : [match]).flatMap(s =>
    s.scoreA != null && s.scoreB != null && Number.isFinite(Number(s.scoreA)) && Number.isFinite(Number(s.scoreB))
      ? [{a:Number(s.scoreA),b:Number(s.scoreB)}] : []);
}
export function buildPrintEvent(snapshot: TournamentDaySnapshot, locale: Locale): PrintEvent {
  const core = snapshot.workspace.core;
  const standard = new Map(arr(snapshot.workspace.standard.matches).map(m => [standardPrintKey(m.categoryId,m.encounterId),m]));
  const team = new Map<string,{category:any;encounter:any;match:any}>();
  const competition = new Map(arr(snapshot.workspace.standard.competitions).map(c=>[str(c.categoryId),c]));
  const categories = new Map(arr(core.categories).map(c=>[str(c.id),c]));
  for (const category of arr(snapshot.team?.categories)) for (const encounter of arr(category.encounters)) for (const match of arr(encounter.matches)) {
    team.set(teamPrintKey(category.id,encounter.id,match.id),{category,encounter,match});
  }
  const warnings = new Set<string>();
  if(Number(core.settings?.schedulePlanRevision??0)!==Number(core.settings?.scheduleGeneratedPlanRevision??0))
    warnings.add(tr(locale,"El cronograma visible no refleja el último plan operativo. Revisar antes de imprimir.","The visible schedule does not reflect the latest operations plan. Review before printing."));
  const matches: PrintMatch[] = [];
  const codeKeys = new Map<string,string>();
  const seenKeys = new Set<string>();
  for (const row of arr(snapshot.workspace.schedule.schedule)) {
    const startAt = Number(row.startAt);
    if (!Number.isFinite(startAt) || startAt <= 0 || Number.isNaN(new Date(startAt*1000).getTime()) || !str(row.courtLabel)) {
      warnings.add(tr(locale,"Hay bloques sin fecha o cancha: no se imprimen.","Some blocks have no date or court and are omitted.")); continue;
    }
    const isTeam = row.categoryEntryType === "team" || Boolean(row.rubberKey) || str(row.scheduleUnitId).startsWith("team:");
    const noSportId = !row.categoryId || !row.encounterId || (isTeam && !row.matchId);
    if (noSportId && !row.id) {
      warnings.add(tr(locale,"Hay bloques sin identificador deportivo: no se imprimen.","Some blocks lack a sport identifier and are omitted.")); continue;
    }
    if(noSportId) warnings.add(tr(locale,"Los códigos R- son reservas provisionales antiguas; confirmar el cruce antes de cargar un resultado.","R- codes are legacy provisional reservations; verify the actual match before entering a result."));
    const key = noSportId ? JSON.stringify(["reservation",str(row.id)]) : isTeam ? teamPrintKey(row.categoryId,row.encounterId,row.matchId) : standardPrintKey(row.categoryId,row.encounterId);
    const code = printMatchCode(key);
    if (codeKeys.has(code) && codeKeys.get(code)!==key) throw new Error(tr(locale,"Conflicto de códigos. No imprimir: revisar identificadores.","Code collision. Do not print: review identifiers."));
    codeKeys.set(code,key);
    if (seenKeys.has(key)) warnings.add(tr(locale,"El cronograma contiene partidos repetidos. Revisar antes de usar la impresión.","The schedule contains repeated matches. Review before printing."));
    seenKeys.add(key);
    const entry = isTeam ? team.get(key) : null;
    const match = isTeam ? entry?.match : standard.get(key);
    const encounter = entry?.encounter;
    const unknown = tr(locale,"Cruce por definir","Match TBD");
    const bestOf = Number(match?.bestOf ?? (!isTeam ? competition.get(str(row.categoryId))?.format?.[row.stage==="group"?"preliminary":"medal"]?.bestOf : undefined)) === 3 ? 3 : 1;
    // Latest result participants/side names win over stale schedule copies; no contact/payment details.
    const players = (side:"A"|"B") => {
      if (!entry) return [];
      const id = side === "A" ? encounter.entryAId : encounter.entryBId;
      const roster = arr(arr(entry.category.entries).find(e=>str(e.id)===str(id))?.roster);
      return actualTeamPlayerIds(encounter,match,side).map(id=>str(roster.find(m=>str(m.personId)===id)?.name)).filter(Boolean);
    };
    const isWo = [match?.walkover,match?.isWalkover,match?.forfeit,match?.isForfeit,match?.noShow].some(v=>v===true||v===1)||[match?.resultType,match?.resultReason,match?.resultStatus,match?.status].some(v=>["wo","w/o","walkover","forfeit","noshow"].includes(str(v).toLowerCase().replace(/[\s_-]/g,"")));
    const status = isWo ? "walkover" : ["cancelled","skipped","bye"].includes(str(row.status)) ? str(row.status) : str(match?.status ?? row.status);
    const slots = entry && (entry.category.format?.encounter?.rubbers?.find((r:any)=>str(r.key)===str(match.rubberKey))?.mode ?? match.mode)==="singles" ? 1 : 2;
    matches.push({key,code,startAt,day:printDayKey(startAt),court:str(row.courtLabel),
      category:str(categories.get(str(row.categoryId))?.name ?? row.categoryName),
      phase:labels(row,isTeam?encounter:match,locale),
      sideA:str(isTeam?(encounter?encounter.sideA:row.sideA):(match?match.sideA:row.sideA))||unknown,
      sideB:str(isTeam?(encounter?encounter.sideB:row.sideB):(match?match.sideB:row.sideB))||unknown,
      status,bestOf,scores:scores(match),team:isTeam,playersA:players("A"),playersB:players("B"),slots,
      conditional:Boolean(row.conditional)
    });
  }
  matches.sort((a,b)=>a.startAt-b.startAt || compareCourt(a.court,b.court) || a.code.localeCompare(b.code));
  const courts = [...new Set(matches.map(m=>m.court))].sort(compareCourt);
  // Standard scheduler court naming: include unused configured courts in schedule grid.
  const count = Math.min(64, Math.max(0,Number(core.tournament?.courtCount)||0));
  if (courts.every(c=>/^Cancha \d+$/.test(c))) for(let i=1;i<=count;i++) if(!courts.includes(`Cancha ${i}`)) courts.push(`Cancha ${i}`);
  courts.sort(compareCourt);
  return {name:str(core.tournament?.name)||"HUAU",venue:str(core.settings?.club ?? core.settings?.location),days:[...new Set(matches.map(m=>m.day))],courts,matches,warnings:[...warnings]};
}

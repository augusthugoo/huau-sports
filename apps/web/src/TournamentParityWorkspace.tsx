import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AdminActionNotice, showActionNotice } from "./AdminActionNotice";
import type { FormEvent, ReactNode } from "react";
import { formatAdminDuprMax, parseAdminDuprMax } from "./AdminDuprRating";
import {
  LEGACY_CATEGORY_PRESETS,
  buildLegacyFormatOptions,
  calculateGroupStandings,
  crossGroupStatsForEntry,
  generateFinalPhase,
  withEncounterResult,
} from "@huau/core";
import type {
  Competition as CoreCompetition,
  LegacyFormatOption,
  LegacySeedingMethod,
} from "@huau/core";
import type { Locale } from "./i18n";
import { TournamentManagerNav, parseManagerSection } from "./TournamentManagerNav";
import { TeamCompetitionPanel, TeamResultsPanel, TeamTVPanel, TeamTournamentPanel, preloadTeamSnapshot } from "./TeamTournamentPanel";
import { TournamentPaymentsAdmin } from "./TournamentPayments";
import "./TournamentCommunityLink.css";
import { TournamentParticipantsAdmin } from "./TournamentParticipants";
import { FormatExplanationPanel, explanationForPersistedFormat } from "./FormatExplanationPanel";
import { clearTournamentWorkspaceDraft, loadTournamentWorkspaceDraft, saveTournamentWorkspaceDraft } from "./TournamentWorkspaceStorage";

type Props = { organizationId: string; tournamentId: string; locale: Locale; go: (path: string) => void; mode?: "full" | "admin" };
type Tab = "overview"|"participants"|"categories"|"payments"|"teams"|"format"|"draw"|"competition"|"schedule"|"results"|"tv"|"settings"|"recovery";
type Settings = {
  club:string;city:string;location:string;description:string;contact:string;regulationsText:string;regulationsVersion:number;duprRequired:number;duprMax:number|null;duprAsOfDate:string|null;allowNoDupr:number;dailyStart:string;dailyEnd:string;defaultMatchMinutes:number;
  paymentType:"per_category"|"base_plus_extra"|"free";entryFeeMinor:number|null;baseFeeMinor:number|null;extraCategoryFeeMinor:number|null;registrationCloseAt:number|null;maxCategoriesPerPlayer:number|null;teamIndividualFeeMinor:number|null;teamFullFeeMinor:number|null;teamAdditionalParticipationMode:"full"|"extra"|"free";teamAdditionalFeeMinor:number|null;allowTeamAgeDivisionOverlap:number;
  minimumGroup:number;preferredGroup:number;maximumGroup:number;suggestedQualifiersPerGroup:number;seedingMethod:LegacySeedingMethod;minimumRestSlots:number;
};
type Category = {id:string;name:string;entryType:"individual"|"pair"|"team";competitionGender:string|null;minAge:number|null;maxAge:number|null;duprMax?:number|null;maxEntries:number|null;registrationStatus:"closed"|"open"|"waitlist_only";priceScope:"free"|"per_entry"|"per_person";priceMinor:number|null;currency:string|null;scheduledDate:string|null;sortOrder:number;structureLocked:number;formatVersionId:string|null;entryCount:number;competitionStatus:string|null;groupMatchCount:number;finishedGroupMatchCount:number;finalMatchCount:number;configJson:string|null};
type Entry = {id:string;categoryId:string;displayName:string;entryType:string;status:string;seedRating:number;sourceKind?:string|null;sourceKey?:string|null;members:string|null};
type Player = {id:string;organizationPersonId:string|null;userId:string|null;displayName:string;club:string;contact:string;sportGender:"male"|"female"|"unspecified";duprSingles:number;duprDoubles:number;duprId?:string|null;paymentStatus:"pending"|"paid";playerStatus:"pending"|"confirmed";notes:string;sortOrder:number};
type Assignment = {playerProfileId:string;categoryId:string;partnerProfileId:string|null};
type GroupRow = {id:string;name:string;categoryId:string;entryId:string|null;entryName:string|null;sortOrder:number|null;seed?:number|null};
type Match = {encounterId:string;categoryId:string;categoryName:string;stage:string;groupId:string|null;groupName:string|null;roundLabel:string|null;roundNumber?:number|null;legNumber:number;entryAId:string|null;sideA:string|null;entryBId:string|null;sideB:string|null;status:string;winnerEntryId:string|null;matchId:string|null;bestOf:number;pointTarget:number|null;scoreA:number|null;scoreB:number|null;resultStatus:string|null;scheduleStart?:number|null;scheduleEnd?:number|null;courtLabel?:string|null;sets?:Array<{setNumber:number;scoreA:number;scoreB:number;winnerSide:string}>};
type ScheduleRow = {id:string;categoryId:string;categoryName:string;categoryEntryType:"individual"|"pair"|"team";encounterId:string|null;matchId:string|null;stage:string;roundLabel:string|null;courtLabel:string;startAt:number;endAt:number;status:string;groupId:string|null;groupName:string|null;legNumber:number|null;entryAId:string|null;sideA:string|null;entryBId:string|null;sideB:string|null;rubberKey:string|null;rubberOrder:number|null;matchMode:string|null;matchGender:string|null;bestOf:number|null};
type Standing = {categoryId:string;groupId:string;groupName:string;rows:Array<{position:number;entryId:string;name:string;played:number;wins:number;losses:number;scored:number;conceded:number;diff:number;rating:number}>};
type CrossRow = {categoryId:string;groupId:string;groupName:string;position:number;entryId:string;name:string;played:number;wins:number;winRate:number;diff:number;diffPerMatch:number;scored:number;scoredPerMatch:number;method:string;ignoredEncounterIds:string[]};
type DrawSession = {categoryId:string;status:string;stateJson:string;updatedAt:number};
type LiveDrawState = {entryOrder:string[];assignments:Record<string,string[]>;revealIndex:number;lastEntryId:string|null;lastGroup:string|null;status:string};
type LiveDrawResponse = {ok:true;state:LiveDrawState};
type Snapshot = {id:string;scopeType:string;scopeId:string|null;reason:string;revision:number;createdAt:number;categoryName:string|null};
type RefreshMode = "background"|"blocking"|"none";
type ActionRunner = <T=unknown>(fn:()=>Promise<T>, afterMutation?:(result:T)=>void, refreshMode?:RefreshMode)=>Promise<T|undefined>;

type WorkspaceSummary = {playerCount:number;completedStandardMatches:number;pairIssueCount:number};
type Detail = {
  tournament:{id:string;name:string;slug:string;sport:string;status:string;visibility:string;startAt:number;endAt:number|null;timezone:string;courtCount:number;publicParticipants:number;publicLive:number;publicHeroR2Key:string|null;structureLocked:number;publishedRevision:number;workingRevision:number};
  settings:Settings;summary:WorkspaceSummary;categories:Category[];entries:Entry[];players:Player[];playerCategories:Assignment[];groups:GroupRow[];matches:Match[];schedule:ScheduleRow[];standings:Standing[];crossGroup:CrossRow[];drawSessions:DrawSession[];snapshots:Snapshot[];
};

class ApiError extends Error { code:string; impact:string|undefined; constructor(code:string,impact?:string){super(code);this.code=code;this.impact=impact;} }
const text=(locale:Locale,es:string,en:string)=>locale==="es"?es:en;
const toMs=(value:number)=>value<10_000_000_000?value*1000:value;
const date=(value:number)=>new Intl.DateTimeFormat("es-UY",{dateStyle:"medium"}).format(new Date(toMs(value)));
const dt=(value:number)=>new Intl.DateTimeFormat("es-UY",{dateStyle:"short",timeStyle:"short"}).format(new Date(toMs(value)));
const time=(value:number)=>new Intl.DateTimeFormat("es-UY",{hour:"2-digit",minute:"2-digit"}).format(new Date(toMs(value)));
const iso=(value:number)=>new Date(toMs(value)).toISOString().slice(0,10);
const dateTimeLocal=(value:number|null)=>{if(!value)return "";const d=new Date(toMs(value));const pad=(n:number)=>String(n).padStart(2,"0");return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;};
// Dynamic category config mirrors the persisted legacy JSON shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const configOf=(category:Category):Record<string,any>=>{try{return category.configJson?JSON.parse(category.configJson):{};}catch{return {};}};
const categoryPriceMode=(category:Category):"inherit"|"free"|"per_entry"|"per_person"=>category.priceMinor===null?"inherit":category.priceScope;
const currencyCode=(value:unknown)=>{const code=String(value??"").trim().toUpperCase();return /^[A-Z]{3}$/.test(code)?code:"UYU";};
const registrationPricingSummary=(settings:Settings,locale:Locale,currency:string)=>{
  if(settings.paymentType==="free")return text(locale,"Configuración del torneo: gratuito.","Tournament settings: free.");
  if(settings.paymentType==="per_category")return text(locale,`Configuración del torneo: ${minorMoney(settings.entryFeeMinor)||"—"} ${currency} por categoría.`,`Tournament settings: ${minorMoney(settings.entryFeeMinor)||"—"} ${currency} per category.`);
  return text(locale,`Configuración del torneo: base ${minorMoney(settings.baseFeeMinor)||"—"} ${currency} + ${minorMoney(settings.extraCategoryFeeMinor)||"—"} ${currency} por categoría extra.`,`Tournament settings: base ${minorMoney(settings.baseFeeMinor)||"—"} ${currency} + ${minorMoney(settings.extraCategoryFeeMinor)||"—"} ${currency} per extra category.`);
};

// API responses are intentionally generic at this boundary; callers narrow them when they consume data.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function request<T=any>(path:string,init?:RequestInit):Promise<T>{
  const response=await fetch(path,{...init,headers:{"content-type":"application/json",...init?.headers}});
  let payload:T&{code?:string;impact?:string};
  try{payload=await response.json() as typeof payload;}catch{throw new ApiError(`HTTP_${response.status}_NON_JSON`);}
  if(!response.ok)throw new ApiError(payload.code||`HTTP_${response.status}`,payload.impact);
  return payload;
}
async function withImpact<T>(locale:Locale,path:string,body:Record<string,unknown>):Promise<T>{
  try{return await request<T>(path,{method:"POST",body:JSON.stringify(body)});}catch(error){
    if(error instanceof ApiError&&error.code==="STRUCTURE_CHANGE_CONFIRM_REQUIRED"){
      if(!window.confirm(error.impact||text(locale,"Este cambio modifica la estructura competitiva. ¿Continuar?","This change modifies the competition structure. Continue?")))throw error;
      return request<T>(path,{method:"POST",body:JSON.stringify({...body,confirmImpact:true})});
    }
    throw error;
  }
}
async function withImpactMethod<T>(locale:Locale,path:string,method:"PUT"|"DELETE",body:Record<string,unknown>):Promise<T>{
  try{return await request<T>(path,{method,body:JSON.stringify(body)});}catch(error){
    if(error instanceof ApiError&&error.code==="STRUCTURE_CHANGE_CONFIRM_REQUIRED"){
      if(!window.confirm(error.impact||text(locale,"Este cambio modifica la estructura competitiva. ¿Continuar?","This change modifies the competition structure. Continue?")))throw error;
      return request<T>(path,{method,body:JSON.stringify({...body,confirmImpact:true})});
    }
    throw error;
  }
}


type StandardResultInput =
  | { scoreA: number; scoreB: number }
  | { sets: Array<{ scoreA: number; scoreB: number }> };

type WorkspaceOperation = {
  kind: "standard_result";
  matchId: string;
  result: StandardResultInput;
};

type WorkspaceBootstrap = {
  ok: true;
  baseRevision: number;
  core: {
    tournament: Detail["tournament"];
    settings: Settings;
    categories: Category[];
    summary: WorkspaceSummary;
  };
  participants: {
    workingRevision: number;
    players: Player[];
    playerCategories: Assignment[];
  };
  standard: {
    workingRevision: number;
    entries: Entry[];
    groups: GroupRow[];
    matches: Match[];
    drawSessions: DrawSession[];
    standings: Standing[];
    crossGroup: CrossRow[];
    categoryProgress: Array<
      Pick<
        Category,
        "id" | "formatVersionId" | "configJson" | "competitionStatus" |
        "groupMatchCount" | "finishedGroupMatchCount" | "finalMatchCount"
      >
    >;
    competitions: CoreCompetition[];
  };
  schedule: {
    workingRevision: number;
    schedule: ScheduleRow[];
  };
  recovery: {
    workingRevision: number;
    snapshots: Snapshot[];
  };
};

function detailFromWorkspace(bundle: WorkspaceBootstrap): Detail {
  const progress = new Map(bundle.standard.categoryProgress.map((row) => [row.id, row] as const));
  const categories = bundle.core.categories.map((category) => ({
    ...category,
    ...(progress.get(category.id) ?? {}),
  }));
  return {
    tournament: bundle.core.tournament,
    settings: bundle.core.settings,
    summary: bundle.core.summary,
    categories,
    entries: bundle.standard.entries,
    players: bundle.participants.players,
    playerCategories: bundle.participants.playerCategories,
    groups: bundle.standard.groups,
    matches: bundle.standard.matches,
    schedule: bundle.schedule.schedule,
    standings: bundle.standard.standings,
    crossGroup: bundle.standard.crossGroup,
    drawSessions: bundle.standard.drawSessions,
    snapshots: bundle.recovery.snapshots,
  };
}

function rebuildStandardViews(
  detail: Detail,
  competition: CoreCompetition,
  targetMatchId: string,
): Detail {
  const category = detail.categories.find((candidate) => candidate.id === competition.categoryId);
  const previousByEncounter = new Map(
    detail.matches
      .filter((match) => match.categoryId === competition.categoryId)
      .map((match) => [match.encounterId, match] as const),
  );

  const categoryMatches: Match[] = competition.encounters.map((encounter) => {
    const previous = previousByEncounter.get(encounter.id);
    const sets = encounter.sets.map((set, index) => ({
      setNumber: index + 1,
      scoreA: set.scoreA,
      scoreB: set.scoreB,
      winnerSide: set.scoreA > set.scoreB ? "A" : "B",
    }));
    if (previous) {
      return {
        ...previous,
        entryAId: encounter.entryA?.id ?? null,
        sideA: encounter.entryA?.name ?? null,
        entryBId: encounter.entryB?.id ?? null,
        sideB: encounter.entryB?.name ?? null,
        status: encounter.status,
        winnerEntryId: encounter.winnerEntryId,
        scoreA: encounter.scoreA,
        scoreB: encounter.scoreB,
        resultStatus:
          previous.matchId === targetMatchId
            ? previous.resultStatus ? "corrected" : "final"
            : previous.resultStatus,
        sets,
      };
    }
    return {
      encounterId: encounter.id,
      categoryId: competition.categoryId,
      categoryName: category?.name ?? "",
      stage: encounter.stage,
      groupId: encounter.groupId,
      groupName: encounter.groupName,
      roundLabel: encounter.roundLabel,
      roundNumber: encounter.roundNumber,
      legNumber: encounter.legNumber,
      entryAId: encounter.entryA?.id ?? null,
      sideA: encounter.entryA?.name ?? null,
      entryBId: encounter.entryB?.id ?? null,
      sideB: encounter.entryB?.name ?? null,
      status: encounter.status,
      winnerEntryId: encounter.winnerEntryId,
      matchId: null,
      bestOf: encounter.bestOf,
      pointTarget: encounter.pointTarget,
      scoreA: encounter.scoreA,
      scoreB: encounter.scoreB,
      resultStatus: null,
      scheduleStart: null,
      scheduleEnd: null,
      courtLabel: null,
      sets,
    };
  });

  const matches = [
    ...detail.matches.filter((match) => match.categoryId !== competition.categoryId),
    ...categoryMatches,
  ];
  const matchById = new Map(
    matches.filter((match) => match.matchId).map((match) => [match.matchId!, match] as const),
  );
  const schedule = detail.schedule.map((row) => {
    if (row.categoryId !== competition.categoryId || !row.matchId) return row;
    const match = matchById.get(row.matchId);
    if (!match) return row;
    return {
      ...row,
      sideA: match.sideA,
      sideB: match.sideB,
      status: match.status === "finished" ? "completed" : row.status,
    };
  });

  const standings: Standing[] = detail.standings.filter(
    (row) => row.categoryId !== competition.categoryId,
  );
  const crossGroup: CrossRow[] = detail.crossGroup.filter(
    (row) => row.categoryId !== competition.categoryId,
  );

  for (const group of competition.groups) {
    const rows = calculateGroupStandings(competition, group.id);
    standings.push({
      categoryId: competition.categoryId,
      groupId: group.id,
      groupName: group.name,
      rows: rows.map((standing, index) => ({
        position: index + 1,
        entryId: standing.entry.id,
        name: standing.entry.name,
        played: standing.played,
        wins: standing.wins,
        losses: standing.losses,
        scored: standing.scored,
        conceded: standing.conceded,
        diff: standing.diff,
        rating: standing.entry.rating,
      })),
    });

    rows.forEach((standing, index) => {
      const stats = crossGroupStatsForEntry(competition, group.id, standing.entry.id);
      if (!stats) return;
      crossGroup.push({
        categoryId: competition.categoryId,
        groupId: group.id,
        groupName: group.name,
        position: index + 1,
        entryId: standing.entry.id,
        name: standing.entry.name,
        played: stats.played,
        wins: stats.wins,
        winRate: stats.winRate,
        diff: stats.diff,
        diffPerMatch: stats.diffPerMatch,
        scored: stats.scored,
        scoredPerMatch: stats.scoredPerMatch,
        method: stats.method,
        ignoredEncounterIds: stats.ignoredEncounterIds,
      });
    });
  }

  const groupMatchCount = competition.encounters.filter(
    (encounter) => encounter.stage === "group",
  ).length;
  const finishedGroupMatchCount = competition.encounters.filter(
    (encounter) => encounter.stage === "group" && encounter.status === "finished",
  ).length;
  const finalMatchCount = competition.encounters.filter(
    (encounter) => encounter.stage !== "group",
  ).length;

  const categories = detail.categories.map((candidate) =>
    candidate.id === competition.categoryId
      ? { ...candidate, groupMatchCount, finishedGroupMatchCount, finalMatchCount }
      : candidate,
  );

  return {
    ...detail,
    categories,
    matches,
    schedule,
    standings,
    crossGroup,
    summary: {
      ...detail.summary,
      completedStandardMatches: matches.filter((match) => match.status === "finished").length,
    },
  };
}

export function TournamentParityWorkspace({organizationId,tournamentId,locale,go,mode="full"}:Props){
  const [detail,setDetail]=useState<Detail|null>(null);
  const [pendingOperations,setPendingOperations]=useState<WorkspaceOperation[]>([]);
  const [baseRevision,setBaseRevision]=useState(0);
  const [tab,setTab]=useState<Tab>(() => mode === "admin" ? (parseManagerSection(window.location.search, "admin") as Tab) : "overview");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [staleDraft,setStaleDraft]=useState(false);

  const detailRef=useRef<Detail|null>(null);
  const competitionsRef=useRef<CoreCompetition[]>([]);
  const operationsRef=useRef<WorkspaceOperation[]>([]);
  const baseRevisionRef=useRef(0);
  const cleanRef=useRef<{detail:Detail;competitions:CoreCompetition[];baseRevision:number}|null>(null);
  const ratingsRefreshPending=useRef(false);
  const ratingsSaving=useRef(false);
  const ratingsNavigating=useRef(false);

  const installState=useCallback((
    nextDetail:Detail,
    nextCompetitions:CoreCompetition[],
    nextOperations:WorkspaceOperation[],
    revision:number,
  )=>{
    detailRef.current=nextDetail;
    competitionsRef.current=nextCompetitions;
    operationsRef.current=nextOperations;
    baseRevisionRef.current=revision;
    setDetail(nextDetail);
    setPendingOperations(nextOperations);
    setBaseRevision(revision);
  },[]);

  const persistDraft=useCallback((
    nextDetail:Detail,
    nextCompetitions:CoreCompetition[],
    nextOperations:WorkspaceOperation[],
    revision:number,
  )=>{
    if(!nextOperations.length){
      void clearTournamentWorkspaceDraft(tournamentId);
      return;
    }
    void saveTournamentWorkspaceDraft({
      schemaVersion:1,
      tournamentId,
      baseRevision:revision,
      snapshot:{detail:nextDetail,competitions:nextCompetitions},
      operations:nextOperations,
      savedAt:Date.now(),
    }).catch(()=>setError(text(
      locale,
      "No se pudo guardar el borrador local en este navegador.",
      "The local browser draft could not be saved.",
    )));
  },[locale,tournamentId]);

  const installServerBundle=useCallback(async(bundle:WorkspaceBootstrap,recoverDraft:boolean)=>{
    const serverDetail=detailFromWorkspace(bundle);
    cleanRef.current={
      detail:serverDetail,
      competitions:bundle.standard.competitions,
      baseRevision:bundle.baseRevision,
    };
    setStaleDraft(false);

    if(recoverDraft){
      const draft=await loadTournamentWorkspaceDraft<Detail,CoreCompetition,WorkspaceOperation>(tournamentId).catch(()=>null);
      if(draft?.operations.length){
        if(draft.baseRevision===bundle.baseRevision){
          installState(
            draft.snapshot.detail,
            draft.snapshot.competitions,
            draft.operations,
            draft.baseRevision,
          );
          setNotice(text(
            locale,
            `Recuperamos ${draft.operations.length} cambio(s) local(es) que todavía no se habían guardado.`,
            `Recovered ${draft.operations.length} local change(s) that had not been saved yet.`,
          ));
          return;
        }
        setStaleDraft(true);
        setNotice(text(
          locale,
          "Hay un borrador local de una revisión anterior. No se aplicó automáticamente para evitar pisar cambios del servidor.",
          "There is a local draft from an older revision. It was not applied automatically to avoid overwriting server changes.",
        ));
      }
    }else{
      await clearTournamentWorkspaceDraft(tournamentId).catch(()=>undefined);
    }

    installState(
      serverDetail,
      bundle.standard.competitions,
      [],
      bundle.baseRevision,
    );
  },[installState,locale,tournamentId]);

  const loadWorkspace=useCallback(async(recoverDraft=true,refreshTeam=false)=>{
    setError("");
    try{
      const bundle=await request<WorkspaceBootstrap>(
        `/api/admin/tournaments/${tournamentId}/workspace`,
      );
      if(mode!=="admin"&&bundle.core.categories.some(category=>category.entryType==="team")){
        await preloadTeamSnapshot(tournamentId,refreshTeam);
      }
      await installServerBundle(bundle,recoverDraft);
      return true;
    }catch(e){
      setError(e instanceof Error?e.message:"WORKSPACE_LOAD_FAILED");
      return false;
    }
  },[installServerBundle,mode,tournamentId]);

  useEffect(()=>{void loadWorkspace(true,false);},[loadWorkspace]);

  const stageStandardResult=useCallback(async(matchId:string,result:StandardResultInput)=>{
    const currentDetail=detailRef.current;
    const currentCompetitions=competitionsRef.current;
    if(!currentDetail)return false;

    const match=currentDetail.matches.find(candidate=>candidate.matchId===matchId);
    if(!match){
      setError("MATCH_NOT_FOUND");
      return false;
    }
    const competitionIndex=currentCompetitions.findIndex(
      candidate=>candidate.categoryId===match.categoryId,
    );
    if(competitionIndex<0){
      setError("COMPETITION_NOT_FOUND");
      return false;
    }

    try{
      const currentCompetition=currentCompetitions[competitionIndex]!;
      const baseCompetition=
        match.stage==="group" &&
        match.status==="finished" &&
        currentCompetition.finalGenerated
          ?{
              ...currentCompetition,
              encounters:currentCompetition.encounters.filter(
                encounter=>encounter.stage==="group",
              ),
              finalGenerated:false,
            }
          :currentCompetition;

      let nextCompetition="sets" in result
        ?withEncounterResult(baseCompetition,match.encounterId,{sets:result.sets})
        :withEncounterResult(
            baseCompetition,
            match.encounterId,
            {scoreA:result.scoreA,scoreB:result.scoreB},
          );

      const groupEncounters=nextCompetition.encounters.filter(
        encounter=>encounter.stage==="group",
      );
      if(
        groupEncounters.length>0 &&
        !nextCompetition.finalGenerated &&
        nextCompetition.format.playoffMode!=="league_only" &&
        groupEncounters.every(encounter=>encounter.status==="finished")
      ){
        nextCompetition=generateFinalPhase(nextCompetition);
      }

      const nextCompetitions=currentCompetitions.map(
        (candidate,index)=>index===competitionIndex?nextCompetition:candidate,
      );
      const nextDetail=rebuildStandardViews(currentDetail,nextCompetition,matchId);
      const operation:WorkspaceOperation={kind:"standard_result",matchId,result};
      const nextOperations=[
        ...operationsRef.current.filter(
          candidate=>!(candidate.kind==="standard_result"&&candidate.matchId===matchId),
        ),
        operation,
      ];
      installState(
        nextDetail,
        nextCompetitions,
        nextOperations,
        baseRevisionRef.current,
      );
      persistDraft(
        nextDetail,
        nextCompetitions,
        nextOperations,
        baseRevisionRef.current,
      );
      setError("");
      setNotice(text(
        locale,
        "Resultado guardado localmente. Todavía no se escribió en D1.",
        "Result saved locally. It has not been written to D1 yet.",
      ));
      return true;
    }catch(e){
      setError(e instanceof Error?e.message:"INVALID_RESULT");
      return false;
    }
  },[installState,locale,persistDraft]);

  const commitWorkspace=useCallback(async()=>{
    const operations=operationsRef.current;
    if(!operations.length)return;
    setBusy(true);
    setError("");
    setNotice("");

    const send=(confirmImpact:boolean)=>request<WorkspaceBootstrap>(
      `/api/admin/tournaments/${tournamentId}/workspace/commit`,
      {
        method:"POST",
        body:JSON.stringify({
          baseRevision:baseRevisionRef.current,
          operations,
          confirmImpact,
        }),
      },
    );

    try{
      let bundle:WorkspaceBootstrap;
      try{
        bundle=await send(false);
      }catch(e){
        if(e instanceof ApiError&&e.code==="STRUCTURE_CHANGE_CONFIRM_REQUIRED"){
          const proceed=window.confirm(
            e.impact||
            text(
              locale,
              "Guardar estos cambios obliga a regenerar parte de la competencia. ¿Continuar?",
              "Saving these changes requires regenerating part of the competition. Continue?",
            ),
          );
          if(!proceed)return;
          bundle=await send(true);
        }else{
          throw e;
        }
      }
      await installServerBundle(bundle,false);
      setNotice(text(
        locale,
        `${operations.length} cambio(s) guardado(s) en el torneo.`,
        `${operations.length} change(s) saved to the tournament.`,
      ));
    }catch(e){
      if(e instanceof ApiError&&e.code==="WORKSPACE_REVISION_CONFLICT"){
        setError(
          e.impact||
          text(
            locale,
            "El torneo cambió en otro dispositivo. No se guardó nada: recargá el workspace antes de continuar.",
            "The tournament changed on another device. Nothing was saved: reload the workspace before continuing.",
          ),
        );
      }else{
        setError(e instanceof Error?e.message:"WORKSPACE_COMMIT_FAILED");
      }
    }finally{
      setBusy(false);
    }
  },[installServerBundle,locale,tournamentId]);

  const discardLocal=useCallback(()=>{
    const clean=cleanRef.current;
    if(!clean)return;
    if(
      operationsRef.current.length &&
      !window.confirm(text(
        locale,
        "¿Descartar todos los cambios locales sin guardar?",
        "Discard all unsaved local changes?",
      ))
    )return;
    installState(clean.detail,clean.competitions,[],clean.baseRevision);
    setStaleDraft(false);
    setNotice(text(locale,"Cambios locales descartados.","Local changes discarded."));
    void clearTournamentWorkspaceDraft(tournamentId);
  },[installState,locale,tournamentId]);

  const reloadServer=useCallback(async()=>{
    if(operationsRef.current.length){
      setError(text(
        locale,
        "Tenés cambios locales sin guardar. Guardalos o descartalos antes de recargar desde el servidor.",
        "You have unsaved local changes. Save or discard them before reloading from the server.",
      ));
      return;
    }
    await loadWorkspace(false,true);
  },[loadWorkspace,locale]);

  const onRatingsSaved=useCallback((profileId:string,ratings:{duprSingles:number;duprDoubles:number})=>{
    const current=detailRef.current;
    if(!current)return;
    const next={...current,players:current.players.map(player=>player.id===profileId?{...player,...ratings}:player)};
    // Update the participant card without loading the tournament after each edit.
    // Keep the authoritative revision and competitive data pending until navigation.
    detailRef.current=next;
    setDetail(next);
    ratingsRefreshPending.current=true;
  },[]);
  const onDuprIdSaved=useCallback((profileId:string,duprId:string|null)=>{
    const current=detailRef.current;
    if(!current)return;
    const next={...current,players:current.players.map(player=>player.id===profileId?{...player,duprId}:player)};
    detailRef.current=next;
    setDetail(next);
    ratingsRefreshPending.current=true;
  },[]);
  const onRatingsSaving=useCallback((saving:boolean)=>{
    if(saving&&(operationsRef.current.length||ratingsNavigating.current)){
      setError(text(locale,"Guardá o descartá los cambios locales antes de editar el DUPR.","Save or discard local changes before editing DUPR."));
      return false;
    }
    ratingsSaving.current=saving;
    return true;
  },[locale]);

  const act:ActionRunner=async(fn,afterMutation,refreshMode="background")=>{
    if(operationsRef.current.length){
      setError(text(
        locale,
        "Guardá o descartá los resultados locales antes de hacer una modificación estructural.",
        "Save or discard local results before making a structural change.",
      ));
      return undefined;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try{
      const result=await fn();
      if(result!==null&&typeof result==="object"&&"ok" in result&&result.ok===true&&!("paymentSyncPending" in result&&result.paymentSyncPending)) setNotice(text(locale,"Operación completada.","Operation completed."));
      afterMutation?.(result);
      if(refreshMode!=="none")await loadWorkspace(false,true);
      return result;
    }catch(e){
      setError(e instanceof Error?e.message:"error");
      return undefined;
    }finally{
      setBusy(false);
    }
  };

  if(!detail){
    return <main className="tpw"><div className="tpw-loading">{error||"Loading workspace…"}</div></main>;
  }

  const tabs:Array<[Tab,string]>=mode==="admin"?[
    ["overview",text(locale,"Resumen","Overview")],
    ["participants",text(locale,"Participantes","Participants")],
    ["payments",text(locale,"Pagos","Payments")],
    ["categories",text(locale,"Categorías","Categories")],
    ["settings",text(locale,"Configuración","Settings")],
    ["recovery",text(locale,"Recuperación","Recovery")],
  ]:[
    ["overview",text(locale,"Resumen","Overview")],
    ["participants",text(locale,"Participantes","Participants")],
    ["categories",text(locale,"Categorías","Categories")],
    ["payments",text(locale,"Pagos","Payments")],
    ["teams",text(locale,"Equipos","Teams")],
    ["format",text(locale,"Formato","Format")],
    ["draw",text(locale,"Sorteo","Draw")],
    ["competition",text(locale,"Competencia","Competition")],
    ["schedule",text(locale,"Cronograma","Schedule")],
    ["results",text(locale,"Resultados","Results")],
    ["tv","Modo TV"],
    ["settings",text(locale,"Configuración","Settings")],
    ["recovery",text(locale,"Recuperación","Recovery")],
  ];
  const pendingCount=pendingOperations.length;
  const serverMutationTabs=new Set<Tab>([
    "participants","categories","payments","teams","format","draw","settings","recovery",
  ]);
  const openTab=(target:Tab)=>{
    if(ratingsSaving.current||ratingsNavigating.current){
      setError(text(locale,"Esperá a que termine de guardarse el DUPR.","Wait until the DUPR has been saved."));
      return;
    }
    if(pendingCount>0&&serverMutationTabs.has(target)){
      setError(text(
        locale,
        "Guardá o descartá los resultados locales antes de abrir una sección que puede modificar el servidor.",
        "Save or discard local results before opening a section that can modify the server.",
      ));
      return;
    }
    const select=()=>{
      setTab(target);
      if(mode==="admin"){
        const url=new URL(window.location.href);
        url.searchParams.set("section",target);
        window.history.replaceState({},"",url.toString());
      }
    };
    if(target!=="participants"&&ratingsRefreshPending.current){
      ratingsNavigating.current=true;
      setBusy(true);
      void loadWorkspace(false,true).then(ok=>{if(ok){ratingsRefreshPending.current=false;select();}}).finally(()=>{ratingsNavigating.current=false;setBusy(false);});
      return;
    }
    select();
  };

  return <main className="tpw">
    <button
      className="section-back"
      onClick={()=>go(mode==="admin"?`/admin/organizations/${organizationId}/tournaments/${tournamentId}`:`/admin/organizations/${organizationId}/tournaments`)}
    >
      ← {mode==="admin"?"Tournament Hub":"HUAU Tournament"}
    </button>

    <header className="tpw-hero">
      <div>
        <div className="eyebrow">
          {detail.tournament.sport.toUpperCase()} · {detail.tournament.status.replaceAll("_"," ")}
        </div>
        <h1>{detail.tournament.name}</h1>
        <p>
          {date(detail.tournament.startAt)} · {detail.tournament.courtCount} {text(locale,"canchas","courts")} · rev. {baseRevision}
          {pendingCount?` + ${pendingCount} local`:""}
        </p>
      </div>
      <div className="tpw-badges">
        <span className="pill">
          {detail.tournament.structureLocked
            ?text(locale,"ESTRUCTURA BLOQUEADA","STRUCTURE LOCKED")
            :text(locale,"EN PREPARACIÓN","IN SETUP")}
        </span>
        {mode!=="admin"&&<button className="light small" onClick={()=>openTab("tv")}>Modo TV</button>}
      </div>
    </header>

    {mode!=="admin"&&<section className={`tpw-workspace-bar ${pendingCount?"dirty":"clean"} ${staleDraft?"stale":""}`}>
      <div className="tpw-workspace-state">
        <span className="eyebrow">LOCAL WORKSPACE</span>
        <strong>
          {staleDraft
            ?text(locale,"Borrador anterior pendiente de resolver","Older local draft needs attention")
            :pendingCount
              ?text(locale,`${pendingCount} cambio(s) sin guardar`,`${pendingCount} unsaved change(s)`)
              :text(locale,"Workspace sincronizado","Workspace synced")}
        </strong>
        <small>
          {pendingCount
            ?text(
                locale,
                "Resultados, tablas, cuadro y TV Standard usan esta copia local. D1 se actualiza recién con Guardar cambios.",
                "Standard results, standings, bracket and TV use this local copy. D1 updates only with Save changes.",
              )
            :text(
                locale,
                "Sin polling Standard: si no hacés nada, Tournament queda quieto después de la carga inicial.",
                "No Standard polling: if you do nothing, Tournament stays idle after the initial load.",
              )}
        </small>
      </div>
      <div className="tpw-workspace-actions">
        {staleDraft&&
          <button className="ghost small" disabled={busy} onClick={discardLocal}>
            {text(locale,"Descartar borrador anterior","Discard older draft")}
          </button>}
        {pendingCount>0&&
          <button className="ghost small" disabled={busy} onClick={discardLocal}>
            {text(locale,"Descartar cambios","Discard changes")}
          </button>}
        {pendingCount>0&&
          <button className="light small" disabled={busy} onClick={()=>void commitWorkspace()}>
            {busy?"…":text(locale,"Guardar cambios","Save changes")}
          </button>}
      </div>
    </section>}

    <div className="h3-layout">
      {mode === "admin" ? (
        <TournamentManagerNav
          locale={locale}
          organizationId={organizationId}
          tournamentId={tournamentId}
          area="admin"
          active={tab}
          onSelect={(section) => {
            const target=section as Tab;
            openTab(target);
          }}
          go={(path) => {
            if (pendingCount>0) {
              setError(text(locale,"Guardá o descartá los resultados locales antes de salir.","Save or discard local results before leaving."));
              return;
            }
            go(path);
          }}
        />
      ) : (
    <nav className="tpw-tabs">
      {tabs.map(([key,label])=>
        <button
          key={key}
          className={tab===key?"active":""}
          disabled={pendingCount>0&&serverMutationTabs.has(key)}
          onClick={()=>openTab(key)}
        >
          {label}
        </button>
      )}
    </nav>
      )}
      <div className="h3-pane">

    <AdminActionNotice locale={locale} busy={busy} error={error} notice={notice} onDismiss={()=>{setError("");setNotice("");}}/>

    {tab==="overview"&&(mode==="admin"
      ?<AdminOverview detail={detail} locale={locale} setTab={openTab} go={go} organizationId={organizationId}/>
      :<Overview detail={detail} locale={locale} setTab={openTab}/>)}
    {tab==="participants"&&
      <TournamentParticipantsAdmin
        tournamentId={detail.tournament.id}
        locale={locale}
        players={detail.players}
        categories={detail.categories}
        playerCategories={detail.playerCategories}
        onCompetitionChanged={reloadServer}
        onRatingsSaved={onRatingsSaved}
        onDuprIdSaved={onDuprIdSaved}
        onRatingsSaving={onRatingsSaving}
        openPayments={()=>openTab("payments")}
        manualRefreshOnly
      />}
    {tab==="categories"&&<Categories detail={detail} locale={locale} busy={busy} act={act}/>}
    {tab==="payments"&&
      <TournamentPaymentsAdmin
        tournamentId={detail.tournament.id}
        locale={locale}
        manualRefreshOnly
      />}
    {tab==="teams"&&<TeamTournamentPanel tournamentId={detail.tournament.id} locale={locale} adminOnly={mode==="admin"}/>}
    {tab==="format"&&<Formats detail={detail} locale={locale} busy={busy} act={act}/>}
    {tab==="draw"&&<Draw detail={detail} locale={locale} busy={busy} act={act}/>}
    {tab==="competition"&&<Competition detail={detail} locale={locale}/>}
    {tab==="schedule"&&<Schedule detail={detail} locale={locale} busy={busy} act={act}/>}
    {tab==="results"&&
      <Results
        detail={detail}
        locale={locale}
        busy={busy}
        stageResult={stageStandardResult}
      />}
    {tab==="tv"&&<TV detail={detail} locale={locale}/>}
    {tab==="settings"&&
      <SettingsPanel
        detail={detail}
        locale={locale}
        organizationId={organizationId}
        busy={busy}
        act={act}
        go={go}
      />}
    {tab==="recovery"&&<Recovery detail={detail} locale={locale} busy={busy} act={act}/>}
      </div>
    </div>
  </main>;
}

function AdminOverview({
  detail,
  locale,
  setTab,
  go,
  organizationId,
}:{
  detail:Detail;
  locale:Locale;
  setTab:(tab:Tab)=>void;
  go:(path:string)=>void;
  organizationId:string;
}){
  return <section className="tpw-grid">
    <article className="panel wide">
      <div className="eyebrow">{text(locale,"ADMINISTRACIÓN ONLINE","ONLINE ADMINISTRATION")}</div>
      <h2>{text(locale,"Preparación e inscripciones","Setup & registrations")}</h2>
      <div className="tpw-kpis">
        <Kpi n={detail.summary.playerCount} label={text(locale,"fichas","players")}/>
        <Kpi n={detail.categories.length} label={text(locale,"categorías","categories")}/>
        <Kpi n={detail.summary.pairIssueCount} label={text(locale,"parejas a revisar","pair issues")}/>
        <Kpi n={detail.tournament.workingRevision} label={text(locale,"revisión D1","D1 revision")}/>
      </div>
      <p className="muted">{text(locale,
        "Esta zona conserva lo que depende de inscripciones, pagos y publicación. La operación competitiva vive en Tournament Day y no escribe D1 resultado por resultado.",
        "This area keeps registration, payment and publishing work online. Competitive operation lives in Tournament Day and does not write D1 result by result."
      )}</p>
    </article>
    <article className="panel">
      <h2>{text(locale,"Gestión","Management")}</h2>
      <div className="tpw-flow">
        <button onClick={()=>setTab("participants")}>1 · {text(locale,"Participantes","Participants")}</button>
        <button onClick={()=>setTab("payments")}>2 · {text(locale,"Pagos","Payments")}</button>
        <button onClick={()=>setTab("categories")}>3 · {text(locale,"Categorías e inscripción","Categories & registration")}</button>
        <button onClick={()=>setTab("settings")}>4 · {text(locale,"Configuración pública","Public settings")}</button>
        <button onClick={()=>go(`/tournaments/${detail.tournament.slug}`)}>{text(locale,"Página pública ↗","Public page ↗")}</button>
        <button onClick={()=>go(`/admin/organizations/${organizationId}/tournaments/${detail.tournament.id}/day`)}>Tournament Day →</button>
      </div>
    </article>
  </section>;
}

function Overview({detail,locale,setTab}:{detail:Detail;locale:Locale;setTab:(tab:Tab)=>void}){
  const incompletePairs=detail.summary.pairIssueCount;
  const generated=detail.categories.filter(c=>c.competitionStatus).length;const completed=detail.summary.completedStandardMatches;const hasTeam=detail.categories.some(c=>c.entryType==="team");const hasStandard=detail.categories.some(c=>c.entryType!=="team");
  let step=3;
  return <section className="tpw-grid"><article className="panel wide"><div className="eyebrow">{text(locale,"PREPARACIÓN","SETUP")}</div><h2>{text(locale,"Estado operativo","Operational status")}</h2><div className="tpw-kpis"><Kpi n={detail.summary.playerCount} label={text(locale,"fichas competitivas","competition profiles")}/><Kpi n={detail.categories.length} label={text(locale,"categorías","categories")}/><Kpi n={generated} label={text(locale,"estructuras","structures")}/><Kpi n={detail.schedule.length} label={text(locale,"bloques","slots")}/><Kpi n={completed} label={text(locale,"resultados estándar","standard results")}/></div>{incompletePairs>0&&<p className="warning-line">{incompletePairs} {text(locale,"vínculos de pareja incompletos. Revisalos antes del sorteo.","incomplete partner links. Review them before the draw.")}</p>}</article><article className="panel"><h2>{text(locale,"Flujo recomendado","Recommended flow")}</h2><div className="tpw-flow"><button onClick={()=>setTab("participants")}>1 · {text(locale,"Participantes","Participants")}</button><button onClick={()=>setTab("categories")}>2 · {text(locale,"Categorías","Categories")}</button>{hasStandard&&<><button onClick={()=>setTab("format")}>{step++} · {text(locale,"Formato estándar","Standard format")}</button><button onClick={()=>setTab("draw")}>{step++} · {text(locale,"Sorteo estándar","Standard draw")}</button></>}{hasTeam&&<button onClick={()=>setTab("teams")}>{step++} · {text(locale,"Equipos y alineaciones","Teams & lineups")}</button>}<button onClick={()=>setTab("schedule")}>{step++} · {text(locale,"Cronograma","Schedule")}</button><button onClick={()=>setTab("results")}>{step} · {text(locale,"Resultados","Results")}</button></div></article></section>;
}
function Kpi({n,label}:{n:number;label:string}){return <div><strong>{n}</strong><span>{label}</span></div>}

function pairIssues(detail:Detail,category:Category){const assignments=detail.playerCategories.filter(a=>a.categoryId===category.id);return assignments.filter(a=>!a.partnerProfileId||!assignments.some(b=>b.playerProfileId===a.partnerProfileId&&b.partnerProfileId===a.playerProfileId));}

function inferCategory(name:string){const n=name.toLowerCase();return {entryType:n.includes("single")?"individual":"pair",competitionGender:n.includes("mixto")?"mixed":n.includes("femen")?"female":n.includes("mascul")?"male":"open"};}
function Categories({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){
  const [preset,setPreset]=useState<string>(LEGACY_CATEGORY_PRESETS[0]);
  const [customEntryType,setCustomEntryType]=useState<"individual"|"pair"|"team">("individual");
  const [duprCreateRevision,setDuprCreateRevision]=useState(0);
  const createEntryType=preset==="custom"?customEntryType:inferCategory(preset).entryType;
  const create=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const f=new FormData(e.currentTarget);
    const custom=String(f.get("custom")||"").trim();
    const name=preset==="custom"?custom:preset;
    if(!name)return;
    const inferred=inferCategory(name);
    const entryType=(preset==="custom"
      ?String(f.get("entryType")||"individual")
      :inferred.entryType) as "individual"|"pair"|"team";
    const competitionGender=(preset==="custom"
      ?String(f.get("competitionGender")||"open")
      :inferred.competitionGender) as "male"|"female"|"mixed"|"open";
    const scheduledDate=String(f.get("scheduledDate")||"");
    await act(()=>request(`/api/admin/tournaments/${detail.tournament.id}/categories`,{
      method:"POST",
      body:JSON.stringify({
        name,
        entryType,
        competitionGender,
        scheduledDate:scheduledDate||null,
        duprMax:entryType==="team"?null:readAdminDuprMax(f,locale),
        currency:currencyCode(detail.categories.find((category)=>category.currency)?.currency),
      }),
    }),()=>setDuprCreateRevision(revision=>revision+1));
  };
  return <section className="tpw-stack">
    <article className="panel">
      <div className="panel-title">
        <div>
          <div className="eyebrow">ONLINE REGISTRATION</div>
          <h2>{text(locale,"Categorías de inscripción","Registration categories")}</h2>
          <p className="muted">{text(
            locale,
            "Acá definís qué puede elegir una persona al inscribirse. Individual, Pareja y Equipo son modalidades de una categoría; equipos, rosters y formato competitivo se resuelven después en Tournament Day.",
            "Define what a player can choose while registering. Individual, Pair and Team are category modes; teams, rosters and competition format are handled later in Tournament Day."
          )}</p>
        </div>
      </div>
      <form className="inline-admin-form" onSubmit={create}>
        <label>
          <span>{text(locale,"Preset","Preset")}</span>
          <select value={preset} onChange={e=>setPreset(e.target.value)}>
            {LEGACY_CATEGORY_PRESETS.map(v=><option key={v}>{v}</option>)}
            <option value="custom">{text(locale,"Personalizada…","Custom…")}</option>
          </select>
        </label>
        {preset==="custom"&&<>
          <Field n="custom" l={text(locale,"Nombre","Name")} required/>
          <label><span>{text(locale,"Modalidad","Mode")}</span><select name="entryType" value={customEntryType} onChange={e=>setCustomEntryType(e.target.value as "individual"|"pair"|"team")}>
            <option value="individual">{text(locale,"Individual","Individual")}</option>
            <option value="pair">{text(locale,"Pareja","Pair")}</option>
            <option value="team">{text(locale,"Equipo","Team")}</option>
          </select></label>
          <Select n="competitionGender" l={text(locale,"Género","Gender")} value="open" options={[
            ["open","Open"],
            ["male",text(locale,"Masculino","Male")],
            ["female",text(locale,"Femenino","Female")],
            ["mixed",text(locale,"Mixto","Mixed")],
          ]}/>
        </>}
        <Field n="scheduledDate" l={text(locale,"Jornada","Day")} type="date" value={iso(detail.tournament.startAt)}/>
        {createEntryType!=="team"&&<CategoryDuprField key={`${preset}:${createEntryType}:${duprCreateRevision}`} locale={locale} entryType={createEntryType}/>}
        <button className="light" disabled={busy}>{text(locale,"Agregar","Add")}</button>
      </form>
    </article>
    <div className="tpw-category-list">
      {detail.categories.map((category,index)=>
        <CategoryCard key={category.id} category={category} index={index} detail={detail} locale={locale} busy={busy} act={act}/>
      )}
    </div>
  </section>;
}

function readAdminDuprMax(form:FormData,locale:Locale):number|null{
  const parsed=parseAdminDuprMax(form.get("duprMax"));
  if(!parsed.ok)throw new Error(text(locale,"Ingresá un máximo DUPR entre 0,001 y 8 con hasta tres decimales, o dejalo vacío para no poner límite.","Enter a DUPR maximum between 0.001 and 8 with up to three decimals, or leave blank for no limit."));
  return parsed.value;
}

function AdminDuprMaxField({locale,label,value}:{locale:Locale;label:string;value?:number|null}){
  return <label><span>{label}</span><input key={`duprMax:${value??""}`} name="duprMax" type="text" inputMode="decimal" defaultValue={formatAdminDuprMax(value)} placeholder={text(locale,"Sin límite","No limit")}/></label>;
}

function CategoryDuprField({locale,entryType,value}:{locale:Locale;entryType:string;value?:number|null}){
  const label=entryType==="individual"?"Singles":"Doubles";
  return <AdminDuprMaxField locale={locale} label={text(locale,`DUPR máximo ${label} (vacío = sin límite)`,`Maximum ${label} DUPR (blank = unlimited)`)} value={value??null}/>;
}

function CategoryCard({category,index,detail,locale,busy,act}:{category:Category;index:number;detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){
  const issues=category.entryType==="pair"?pairIssues(detail,category):[];
  const assigned=detail.playerCategories.filter(a=>a.categoryId===category.id).length;
  const registrationLocked=Boolean(detail.tournament.structureLocked||category.structureLocked);
  const save=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const f=new FormData(e.currentTarget);
    const priceMode=String(f.get("priceMode")||"inherit") as "inherit"|"free"|"per_entry"|"per_person";
    const priceMinor=priceMode==="inherit"?null:priceMode==="free"?0:Math.round(Number(f.get("price")||0)*100);
    const priceScope=priceMode==="inherit"||priceMode==="free"?"free":priceMode;
    await act(()=>withImpactMethod(locale,`/api/admin/categories/${category.id}`,"PUT",{
      name:f.get("name"),entryType:f.get("entryType"),competitionGender:f.get("competitionGender"),scheduledDate:f.get("scheduledDate")||null,
      minAge:f.get("minAge")?Number(f.get("minAge")):null,maxAge:f.get("maxAge")?Number(f.get("maxAge")):null,maxEntries:f.get("maxEntries")?Number(f.get("maxEntries")):null,
      duprMax:category.entryType==="team"?null:readAdminDuprMax(f,locale),
      registrationStatus:f.get("registrationStatus"),priceScope,priceMinor,currency:currencyCode(f.get("currency")),
    }));
  };
  const move=(direction:"up"|"down")=>act(()=>request(`/api/admin/categories/${category.id}/order`,{method:"POST",body:JSON.stringify({direction})}));
  return <article className="category-card">
    <header><div><span className="pill">{index+1}</span><strong>{category.name}</strong><small>{assigned} {text(locale,"jugadores asignados","assigned players")} · {category.entryCount} {text(locale,"entradas válidas","valid entries")}</small></div><div className="order-buttons"><button disabled={busy||index===0} onClick={()=>void move("up")}>↑</button><button disabled={busy||index===detail.categories.length-1} onClick={()=>void move("down")}>↓</button></div></header>
    {issues.length>0&&<p className="warning-line">{issues.length} {text(locale,"jugadores sin pareja recíproca; no entrarán al sorteo.","players without reciprocal partner; they will not enter the draw.")}</p>}
    <details><summary>{text(locale,"Editar categoría","Edit category")}</summary><form className="tpw-form" onSubmit={save}>
      <div className="four"><Field n="name" l={text(locale,"Nombre","Name")} value={category.name} required/><Select n="entryType" l={text(locale,"Modalidad","Mode")} value={category.entryType} options={category.entryType==="team"?[["team",text(locale,"Equipo","Team")]]:[["individual",text(locale,"Individual","Individual")],["pair",text(locale,"Pareja","Pair")]]}/><Select n="competitionGender" l={text(locale,"Género","Gender")} value={category.competitionGender||"open"} options={[["open","Open"],["male",text(locale,"Masculino","Male")],["female",text(locale,"Femenino","Female")],["mixed",text(locale,"Mixto","Mixed")]]}/><Field n="scheduledDate" l={text(locale,"Jornada","Day")} type="date" value={category.scheduledDate||iso(detail.tournament.startAt)}/></div>
      <div className="registration-category-settings"><div className="eyebrow">ONLINE REGISTRATION</div>
        {category.entryType!=="team"&&<div className="two"><CategoryDuprField locale={locale} entryType={category.entryType} value={category.duprMax??null}/><p className="muted">{text(locale,"El límite es inclusivo y se aplica a cada jugador según la modalidad guardada. Podés jugar en categorías superiores sin límite.","The limit is inclusive and applies to each player according to the saved mode. Players may enter higher, unrestricted categories.")}</p></div>}
        <div className="four"><label><span>{text(locale,"Inscripción","Registration")}</span><select name="registrationStatus" defaultValue={category.registrationStatus||"closed"}><option value="closed">{text(locale,"Cerrada","Closed")}</option><option value="open" disabled={registrationLocked}>{text(locale,"Abierta","Open")}</option><option value="waitlist_only" disabled={registrationLocked}>Waitlist only</option></select></label><Field n="maxEntries" l={text(locale,"Cupo (vacío = sin límite)","Capacity (blank = unlimited)")} type="number" value={category.maxEntries===null?"":String(category.maxEntries)}/><Field n="minAge" l={text(locale,"Edad mínima","Minimum age")} type="number" value={category.minAge===null?"":String(category.minAge)}/><Field n="maxAge" l={text(locale,"Edad máxima","Maximum age")} type="number" value={category.maxAge===null?"":String(category.maxAge)}/></div>
        <div className="three"><Select n="priceMode" l={text(locale,"Precio","Price")} value={categoryPriceMode(category)} options={[["inherit",text(locale,"Usar configuración del torneo","Use tournament settings")],["free",text(locale,"Gratis (solo esta categoría)","Free (this category only)")],["per_entry",text(locale,"Por inscripción","Per entry")],["per_person",text(locale,"Por persona","Per person")]]}/><Field n="price" l={text(locale,"Importe de override","Override amount")} type="number" step="0.01" value={category.priceMinor===null||category.priceScope==="free"?"":String(category.priceMinor/100)}/><Field n="currency" l={text(locale,"Moneda","Currency")} value={category.currency||"UYU"}/></div>
        {registrationLocked&&<p className="warning-line">{text(locale,"La estructura competitiva está bloqueada: podés cerrar inscripciones, pero no abrirlas de nuevo sin reiniciar la competencia.","The competition structure is locked: registrations can be closed, but cannot be reopened without resetting the competition.")}</p>}<p className="muted">{registrationPricingSummary(detail.settings,locale,currencyCode(detail.categories.find((item)=>item.currency)?.currency))} {text(locale,"Elegí un override sólo si esta categoría debe cobrar distinto.","Choose an override only if this category should charge differently.")}</p>
        <p className="muted">{text(locale,"Para +40 / +50 / +60 usá Edad mínima explícita. HUAU calcula la edad a la fecha de inicio del torneo.","For +40 / +50 / +60 use an explicit minimum age. HUAU calculates age at tournament start.")}</p>
      </div>
      <div className="form-actions"><button className="light small" disabled={busy}>{text(locale,"Guardar","Save")}</button><button className="danger small" type="button" disabled={busy} onClick={()=>{if(window.confirm(text(locale,"¿Eliminar esta categoría?","Delete this category?")))void act(()=>withImpactMethod(locale,`/api/admin/categories/${category.id}`,"DELETE",{}));}}>{text(locale,"Eliminar","Delete")}</button></div>
    </form></details>
  </article>;
}

function Formats({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){return <section className="tpw-stack"><FreeFormatSimulator detail={detail} locale={locale}/>{detail.categories.filter(category=>category.entryType!=="team").map(category=><FormatSimulator key={category.id} detail={detail} category={category} locale={locale} busy={busy} act={act}/>)}</section>}
function FreeFormatSimulator({detail,locale}:{detail:Detail;locale:Locale}){
  const [options,setOptions]=useState<LegacyFormatOption[]>([]);
  const simulate=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();const f=new FormData(e.currentTarget);const entries=Math.max(2,Number(f.get("entries")||2));const courts=Math.max(1,Number(f.get("courts")||detail.tournament.courtCount));const matchMinutes=Math.max(5,Number(f.get("matchMinutes")||detail.settings.defaultMatchMinutes));const availableMinutes=Math.max(0,Number(f.get("availableMinutes")||minsBetween(detail.settings.dailyStart,detail.settings.dailyEnd)));setOptions(buildLegacyFormatOptions({entries,courts,availableMinutes,matchMinutes,minimumGroup:detail.settings.minimumGroup,preferredGroup:detail.settings.preferredGroup,maximumGroup:detail.settings.maximumGroup,finalDrawMethod:"performance",avoidGroupRematches:true,bronzeMatch:true,medalBestOf:3,medalSchedule:"sequential",standardPointTarget:15,medalPointTarget:11,groupRounds:1,crossGroupMethod:"normalized",playoffMode:"standard",consolationMode:"none",minimumGuaranteedMatches:0,wildcardQualifiers:0,requestedQualifiersPerGroup:detail.settings.suggestedQualifiersPerGroup as 0|1|2}));};
  return <article className="panel format-simulator"><div className="panel-title"><div><div className="eyebrow">{text(locale,"SIMULADOR LIBRE","FREE SIMULATOR")}</div><h2>{text(locale,"Probar un formato sin modificar categorías","Test a format without changing categories")}</h2><p>{text(locale,"Replica el simulador libre del Tournament original; ninguna opción se guarda hasta aplicarla dentro de una categoría.","Mirrors the legacy free simulator; nothing is saved until applied inside a category.")}</p></div></div><form className="inline-admin-form" onSubmit={simulate}><Field n="entries" l={text(locale,"Participantes / parejas","Players / pairs")} type="number" value="12"/><Field n="courts" l={text(locale,"Canchas","Courts")} type="number" value={String(detail.tournament.courtCount)}/><Field n="matchMinutes" l={text(locale,"Min/partido","Min/match")} type="number" value={String(detail.settings.defaultMatchMinutes)}/><Field n="availableMinutes" l={text(locale,"Min disponibles","Available min")} type="number" value={String(minsBetween(detail.settings.dailyStart,detail.settings.dailyEnd))}/><button className="ghost">{text(locale,"Simular","Simulate")}</button></form>{options.length>0&&<div className="format-options compact-options">{options.map(o=><FormatOptionCard key={o.label} option={o} locale={locale}/>)}</div>}</article>
}
function minsBetween(a:string,b:string){const [ah=0,am=0]=a.split(":").map(Number);const [bh=0,bm=0]=b.split(":").map(Number);return Math.max(0,(bh*60+bm)-(ah*60+am));}
function FormatSimulator({detail,category,locale,busy,act}:{detail:Detail;category:Category;locale:Locale;busy:boolean;act:ActionRunner}){
  const saved=configOf(category);
  const [groupScoringMode,setGroupScoringMode]=useState(String(saved.groupScoringMode??""));
  const [finalScoringMode,setFinalScoringMode]=useState(String(saved.finalScoringMode??""));
  const [options,setOptions]=useState<LegacyFormatOption[]>([]);
  const explanation=category.formatVersionId?explanationForPersistedFormat("standard",saved,locale):null;
  const simulate=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const f=new FormData(e.currentTarget);
    const payload=formatFormPayload(f,detail,category);
    const r=await request<{options:LegacyFormatOption[]}>(`/api/admin/categories/${category.id}/format/simulate`,{method:"POST",body:JSON.stringify(payload)});
    setOptions(r.options);
  };
  const apply=async(option:LegacyFormatOption)=>{
    const config={...option,groupScoringMode:groupScoringMode||null,finalScoringMode:finalScoringMode||null,groupCount:option.groups,groupSizes:option.sizes,matchMinutes:option.matchMinutes,seedingMethod:saved.seedingMethod||detail.settings.seedingMethod,preferredRestSlots:Number(saved.preferredRestSlots??detail.settings.minimumRestSlots),dailyStart:detail.settings.dailyStart};
    await act(()=>withImpactMethod(locale,`/api/admin/categories/${category.id}/format`,"PUT",{config}));
    setOptions([]);
  };
  return <article className="panel format-simulator">
    <div className="panel-title"><div><div className="eyebrow">{text(locale,"SIMULADOR DE FORMATO","FORMAT SIMULATOR")}</div><h2>{category.name}</h2><p>{category.entryCount} {text(locale,"entradas válidas","valid entries")}</p></div>{category.formatVersionId&&<span className="pill strong">{text(locale,"FORMATO GUARDADO","SAVED")}</span>}</div>
    <form className="tpw-form" onSubmit={simulate}>
      <div className="four"><label><span>{text(locale,"Puntuación · grupos","Scoring · groups")}</span><select value={groupScoringMode} onChange={e=>setGroupScoringMode(e.target.value)}><option value="">{text(locale,"Sin definir","Not set")}</option><option value="sideout">Sideout</option><option value="rally">Rally</option></select></label><label><span>{text(locale,"Puntuación · fase final","Scoring · final phase")}</span><select value={finalScoringMode} onChange={e=>setFinalScoringMode(e.target.value)}><option value="">{text(locale,"Sin definir","Not set")}</option><option value="sideout">Sideout</option><option value="rally">Rally</option></select></label></div>
      <div className="four"><Field n="matchMinutes" l={text(locale,"Min/partido","Min/match")} type="number" value={String(saved.matchMinutes??detail.settings.defaultMatchMinutes)}/><Field n="minimumGuaranteedMatches" l={text(locale,"Mín. partidos garantizados","Min guaranteed matches")} type="number" value={String(saved.minimumGuaranteedMatches??0)}/><Select n="groupRounds" l={text(locale,"Vueltas","Rounds")} value={String(saved.groupRounds??1)} options={[["1","1"],["2","2"]]}/><Select n="requestedQualifiersPerGroup" l={text(locale,"Clasificados/grupo","Qualifiers/group")} value={String(saved.qualifiersPerGroup??0)} options={[["0","Auto"],["1","1"],["2","2"]]}/></div>
      <div className="four"><Field n="wildcardQualifiers" l="Wildcards" type="number" value={String(saved.wildcardQualifiers??0)}/><Select n="crossGroupMethod" l={text(locale,"Comparación entre grupos","Cross-group comparison")} value={String(saved.crossGroupMethod??"normalized")} options={[["normalized",text(locale,"Normalizada","Normalized")],["equalized",text(locale,"Equiparada","Equalized")]]}/><Select n="playoffMode" l={text(locale,"Fase posterior","Post-group phase")} value={String(saved.playoffMode??"standard")} options={[["standard",text(locale,"Cuadro estándar","Standard bracket")],["top2_final","Top 2 → Final"],["top4_semis","Top 4 → Semis"],["top3_step","Top 3 step ladder"],["league_only",text(locale,"Campeón por tabla","Table champion")]]}/><Select n="consolationMode" l={text(locale,"Consuelo","Consolation")} value={String(saved.consolationMode??"none")} options={[["none",text(locale,"Sin consuelo","None")],["knockout",text(locale,"Cuadro consuelo","Consolation bracket")]]}/></div>
      <details className="advanced"><summary>{text(locale,"Opciones avanzadas","Advanced options")}</summary><div className="four"><Select n="finalDrawMethod" l={text(locale,"Cruce fase final","Final draw")} value={String(saved.finalDrawMethod??"performance")} options={[["performance",text(locale,"Por rendimiento","Performance")],["pots",text(locale,"Bombos","Pots")]]}/><Select n="avoidGroupRematches" l={text(locale,"Revancha inmediata","Immediate rematch")} value={saved.avoidGroupRematches===false?"no":"yes"} options={[["yes",text(locale,"Evitar si es posible","Avoid if possible")],["no",text(locale,"Permitir","Allow")]]}/><Select n="bronzeMatch" l={text(locale,"Partido por bronce","Bronze match")} value={saved.bronzeMatch?"yes":"no"} options={[["no",text(locale,"No","No")],["yes",text(locale,"Sí","Yes")]]}/><Select n="medalSchedule" l={text(locale,"Orden medallas","Medal order")} value={String(saved.medalSchedule??"sequential")} options={[["sequential",text(locale,"Bronce y luego final","Bronze then final")],["simultaneous",text(locale,"Simultáneos","Simultaneous")]]}/></div><div className="four"><Select n="medalBestOf" l="BO final / bronce" value={String(saved.medalBestOf??saved.medal?.bestOf??3)} options={[["1","BO1"],["3","BO3"]]}/><Field n="standardPointTarget" l={text(locale,"Puntos fase grupos","Group points")} type="number" value={String(saved.standardPointTarget??saved.preliminary?.pointTarget??15)}/><Field n="medalPointTarget" l={text(locale,"Puntos medallas","Medal points")} type="number" value={String(saved.medalPointTarget??saved.medal?.pointTarget??11)}/><Field n="preferredRestSlots" l={text(locale,"Descanso preferido (bloques)","Preferred rest (slots)")} type="number" value={String(saved.preferredRestSlots??detail.settings.minimumRestSlots)}/></div></details>
      <div className="simulator-context"><span>{detail.tournament.courtCount} {text(locale,"canchas","courts")}</span><span>{detail.settings.dailyStart}–{detail.settings.dailyEnd}</span><span>{minsBetween(detail.settings.dailyStart,detail.settings.dailyEnd)} min</span><span>{text(locale,"Grupos objetivo","Group target")}: {detail.settings.minimumGroup}/{detail.settings.preferredGroup}/{detail.settings.maximumGroup}</span></div>
      <button className="ghost" disabled={busy||category.entryCount<2}>{text(locale,"Simular opciones","Simulate options")}</button>
    </form>
    {options.length>0&&<div className="format-options">{options.map(option=><FormatOptionCard key={option.label} option={option} locale={locale} action={<button className="light" disabled={busy} onClick={()=>void apply(option)}>{text(locale,"Usar este formato","Use this format")}</button>}/>)}</div>}
    {explanation&&<FormatExplanationPanel explanation={explanation} locale={locale} title={text(locale,"Explicación oficial del formato guardado","Official explanation of the saved format")}/>} 
  </article>;
}
function FormatOptionCard({option,locale,action}:{option:LegacyFormatOption;locale:Locale;action?:ReactNode}){
  const groupNames=option.sizes.map((size,index)=>`${text(locale,"Grupo","Group")} ${String.fromCharCode(65+index)}: ${size}`).join(" · ");
  const duration=`${Math.floor(option.elapsedMinutes/60)} h ${String(option.elapsedMinutes%60).padStart(2,"0")} min`;
  const playoffLabel=option.playoffMode==="standard"?text(locale,"Cuadro estándar","Standard bracket"):option.playoffMode==="top2_final"?"Top 2 → Final":option.playoffMode==="top4_semis"?"Top 4 → Semis":option.playoffMode==="top3_step"?"Top 3 step ladder":text(locale,"Campeón por tabla","Table champion");
  return <article className={`format-option-card ${option.label==="Recomendada"?"recommended":""}`}>
    <header className="format-option-head"><span className="format-option-label">{option.label}</span><span className={`format-fit ${option.fits?"good":"bad"}`}>{option.fits?text(locale,"Entra en horario","Fits schedule"):text(locale,"Excede horario","Over schedule")}</span></header>
    <h3>{option.groups} {text(locale,"grupos","groups")}</h3><p className="format-group-sizes">{groupNames}</p>
    <div className="format-stat-grid"><div><strong>{option.guaranteed}</strong><span>{text(locale,"partidos mínimos","minimum matches")}</span></div><div><strong>{option.totalMatches}</strong><span>{text(locale,"partidos totales","total matches")}</span></div><div><strong>{duration}</strong><span>{text(locale,"duración estimada","estimated duration")}</span></div><div><strong>{option.qualified}</strong><span>{text(locale,"clasificación","qualification")}</span></div></div>
    <div className="format-detail-list"><span>{option.groupRounds} {option.groupRounds===1?text(locale,"vuelta en grupos","group round"):text(locale,"vueltas en grupos","group rounds")}</span><span>{text(locale,"Fase de grupos","Group stage")}: {option.groupMatches}</span><span>{text(locale,"Fase principal","Main phase")}: {option.finalMatches}</span><span>{text(locale,"Clasifican","Qualify")} {option.qualifiersPerGroup} {text(locale,"por grupo","per group")}{option.wildcardQualifiers?` + ${option.wildcardQualifiers} wildcard`:""}</span><span>{text(locale,"Comparación","Comparison")} {option.crossGroupMethod==="equalized"?text(locale,"equiparada","equalized"):text(locale,"normalizada","normalized")}</span><span>{text(locale,"Fase previa","Group scoring")}: 1 set a {option.standardPointTarget} {text(locale,"puntos","points")}</span><span>{text(locale,"Final y bronce","Final & bronze")}: {option.medalBestOf===3?text(locale,"mejor de 3","best of 3"):text(locale,"un partido","single match")} a {option.medalPointTarget}</span></div>
    <div className="format-explanation"><strong>{playoffLabel}</strong><p>{text(locale,"Los clasificados se ordenan por posición de grupo y rendimiento. HUAU aplica los cruces, byes, revancha de grupo y medallas según las reglas elegidas.","Qualified entries are ordered by group position and performance. HUAU applies pairings, byes, group-rematch rules and medal matches from the selected rules.")}</p></div>
    {action&&<div className="format-option-action">{action}</div>}
  </article>;
}

function formatFormPayload(f:FormData,detail:Detail,category:Category){return {courts:detail.tournament.courtCount,availableMinutes:minsBetween(detail.settings.dailyStart,detail.settings.dailyEnd),matchMinutes:Number(f.get("matchMinutes")),minimumGroup:detail.settings.minimumGroup,preferredGroup:detail.settings.preferredGroup,maximumGroup:detail.settings.maximumGroup,minimumGuaranteedMatches:Number(f.get("minimumGuaranteedMatches")),groupRounds:Number(f.get("groupRounds")),requestedQualifiersPerGroup:Number(f.get("requestedQualifiersPerGroup")),wildcardQualifiers:Number(f.get("wildcardQualifiers")),crossGroupMethod:f.get("crossGroupMethod"),playoffMode:f.get("playoffMode"),consolationMode:f.get("consolationMode"),finalDrawMethod:f.get("finalDrawMethod"),avoidGroupRematches:f.get("avoidGroupRematches")==="yes",bronzeMatch:f.get("bronzeMatch")==="yes",medalSchedule:f.get("medalSchedule"),medalBestOf:Number(f.get("medalBestOf")),standardPointTarget:Number(f.get("standardPointTarget")),medalPointTarget:Number(f.get("medalPointTarget")),preferredRestSlots:Number(f.get("preferredRestSlots")),categoryId:category.id};}

function Draw({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){
  const standardCategories=detail.categories.filter(category=>category.entryType!=="team");
  const batch=()=>act(async()=>{for(const category of standardCategories){const config=configOf(category);if(!category.formatVersionId||category.entryCount<2)continue;const method=(config.seedingMethod||detail.settings.seedingMethod) as LegacySeedingMethod;if(method==="manual"||method==="live")continue;const sizes=(Array.isArray(config.groupSizes)?config.groupSizes:[category.entryCount]).map(Number);await withImpact(locale,`/api/admin/categories/${category.id}/groups`,{seedingMethod:method,groupSizes:sizes,config:{...config,seedingMethod:method,groupSizes:sizes},scheduledDate:category.scheduledDate||iso(detail.tournament.startAt)});}});
  const ready=standardCategories.filter(c=>c.formatVersionId&&c.entryCount>=2&&!["manual","live"].includes(String(configOf(c).seedingMethod||detail.settings.seedingMethod))).length;
  return <section className="tpw-stack"><article className="panel"><div className="panel-title"><div><div className="eyebrow">{text(locale,"GENERACIÓN MASIVA","BATCH GENERATION")}</div><h2>{text(locale,"Generar todas las categorías listas","Generate all ready categories")}</h2><p>{text(locale,"Respeta el método guardado. Manual y Sorteo en Vivo se confirman individualmente.","Uses each saved method. Manual and Live Draw are confirmed individually.")}</p></div><button className="light small" disabled={busy||ready===0} onClick={()=>void batch()}>{text(locale,`Generar ${ready} listas`,`Generate ${ready} ready`)}</button></div></article>{standardCategories.map(category=><DrawCategory key={category.id} detail={detail} category={category} locale={locale} busy={busy} act={act}/>)}</section>
}
function DrawCategory({detail,category,locale,busy,act}:{detail:Detail;category:Category;locale:Locale;busy:boolean;act:ActionRunner}){const config=configOf(category);const entries=detail.entries.filter(e=>e.categoryId===category.id);const sizes=(Array.isArray(config.groupSizes)?config.groupSizes:[category.entryCount]).map(Number);const [method,setMethod]=useState<LegacySeedingMethod>(config.seedingMethod||detail.settings.seedingMethod||"snake");const [manual,setManual]=useState<string[]>(()=>manualSuggestion(entries,sizes));useEffect(()=>setManual(manualSuggestion(entries,sizes)),[category.entryCount,category.formatVersionId]);const generate=async()=>{if(method==="live")return;await act(()=>withImpact(locale,`/api/admin/categories/${category.id}/groups`,{seedingMethod:method,groupSizes:sizes,orderedEntryIds:method==="manual"?manual:undefined,config:{...config,seedingMethod:method,groupSizes:sizes},scheduledDate:category.scheduledDate||iso(detail.tournament.startAt)}));};const session=detail.drawSessions.find(s=>s.categoryId===category.id);return <article className="panel"><div className="panel-title"><div><div className="eyebrow">{text(locale,"SIEMBRA Y SORTEO","SEEDING & DRAW")}</div><h2>{category.name}</h2><p>{entries.length} {text(locale,"entradas","entries")} · {sizes.length} {text(locale,"grupos","groups")} · {sizes.join(" / ")}</p></div>{category.structureLocked&&<span className="pill strong">{text(locale,"BLOQUEADO","LOCKED")}</span>}</div>{!category.formatVersionId?<div className="empty-state">{text(locale,"Primero guardá un formato desde la pestaña Formato.","Save a format first in the Format tab.")}</div>:<><div className="draw-methods"><button className={method==="snake"?"active":""} onClick={()=>setMethod("snake")}>{text(locale,"DUPR serpentina","DUPR snake")}</button><button className={method==="random"?"active":""} onClick={()=>setMethod("random")}>{text(locale,"Aleatorio","Random")}</button><button className={method==="manual"?"active":""} onClick={()=>setMethod("manual")}>{text(locale,"Manual","Manual")}</button><button className={method==="live"?"active":""} onClick={()=>setMethod("live")}>{text(locale,"Sorteo en vivo","Live draw")}</button></div>{method==="manual"&&<ManualGroups entries={entries} sizes={sizes} order={manual} setOrder={setManual} locale={locale}/>} {method==="live"?<LiveDraw category={category} sizes={sizes} session={session} entries={entries} locale={locale} busy={busy} act={act}/>:<button className="light" disabled={busy||entries.length<2||sizes.reduce((a,b)=>a+b,0)!==entries.length} onClick={()=>void generate()}>{category.structureLocked?text(locale,"Regenerar con snapshot","Regenerate with snapshot"):text(locale,"Confirmar grupos","Confirm groups")}</button>}</>}</article>}
function manualSuggestion(entries:Entry[],sizes:number[]){const sorted=[...entries].sort((a,b)=>b.seedRating-a.seedRating||a.displayName.localeCompare(b.displayName));const groups=sizes.map(()=>[] as Entry[]);let i=0,row=0;while(i<sorted.length){const indices=row%2===0?groups.map((_,x)=>x):groups.map((_,x)=>groups.length-1-x);for(const gi of indices){if(i>=sorted.length)break;if(groups[gi]!.length>=sizes[gi]!)continue;groups[gi]!.push(sorted[i++]!);}row++;if(row>sorted.length*3)break;}return groups.flat().map(e=>e.id);}
function ManualGroups({entries,sizes,order,setOrder,locale}:{entries:Entry[];sizes:number[];order:string[];setOrder:(v:string[])=>void;locale:Locale}){let cursor=0;return <div className="manual-groups">{sizes.map((size,gi)=>{const start=cursor;cursor+=size;return <div key={gi}><h4>{text(locale,"Grupo","Group")} {String.fromCharCode(65+gi)}</h4>{Array.from({length:size},(_,slot)=>{const idx=start+slot;return <select key={slot} value={order[idx]||""} onChange={e=>{const value=e.target.value;const next=[...order];const existing=next.indexOf(value);if(existing>=0)[next[idx],next[existing]]=[next[existing]!,next[idx]!];else next[idx]=value;setOrder(next);}}><option value="">—</option>{entries.map(entry=><option key={entry.id} value={entry.id}>{entry.displayName} · {entry.seedRating.toFixed(2)}</option>)}</select>})}</div>})}<button className="ghost small" type="button" onClick={()=>setOrder(manualSuggestion(entries,sizes))}>{text(locale,"Sugerencia automática","Automatic suggestion")}</button></div>}
function LiveDraw({category,sizes,session,entries,locale,busy,act}:{category:Category;sizes:number[];session:DrawSession|undefined;entries:Entry[];locale:Locale;busy:boolean;act:ActionRunner}){
  const parsedSession=useMemo(()=>{try{return session?JSON.parse(session.stateJson) as LiveDrawState:null}catch{return null}},[session]);
  const [state,setState]=useState<LiveDrawState|null>(parsedSession);const [auto,setAuto]=useState(false);
  useEffect(()=>{if(parsedSession)setState(parsedSession);},[parsedSession?.revealIndex,parsedSession?.status,session?.updatedAt]);
  const runLocal=(path:string,body:string)=>act(()=>request<LiveDrawResponse>(path,{method:"POST",body}),result=>setState(result.state),"none");
  useEffect(()=>{if(!auto||!state||state.status==="complete")return;const timer=window.setTimeout(()=>void runLocal(`/api/admin/categories/${category.id}/draw/next`,"{}"),1350);return()=>window.clearTimeout(timer)},[auto,state?.revealIndex,state?.status,category.id]);
  const entryName=(id:string)=>entries.find(e=>e.id===id)?.displayName||id;
  const start=()=>runLocal(`/api/admin/categories/${category.id}/draw/start`,JSON.stringify({groupSizes:sizes}));
  const next=()=>runLocal(`/api/admin/categories/${category.id}/draw/next`,"{}");
  const reset=()=>runLocal(`/api/admin/categories/${category.id}/draw/reset`,JSON.stringify({groupSizes:sizes}));
  return <div className="live-draw">{!state?<button className="light" disabled={busy} onClick={()=>void start()}>{text(locale,"Iniciar sorteo en vivo","Start live draw")}</button>:<><div className="draw-reveal"><span>{state.lastGroup?`${text(locale,"Grupo","Group")} ${state.lastGroup}`:text(locale,"Listo para comenzar","Ready")}</span><strong>{state.lastEntryId?entryName(state.lastEntryId):"HUAU"}</strong><small>{state.revealIndex}/{state.entryOrder.length}</small></div><div className="draw-groups">{(Object.entries(state.assignments) as Array<[string,string[]]>).map(([label,ids])=><div key={label}><b>{text(locale,"Grupo","Group")} {label}</b>{ids.map(id=><span key={id}>{entryName(id)}</span>)}</div>)}</div><div className="form-actions"><button className="light small" disabled={busy||state.status==="complete"} onClick={()=>void next()}>{text(locale,"Sacar siguiente","Draw next")}</button><button className="ghost small" disabled={state.status==="complete"} onClick={()=>setAuto(v=>!v)}>{auto?text(locale,"Pausar","Pause"):text(locale,"Automático","Auto")}</button><button className="ghost small" disabled={busy} onClick={()=>void reset()}>{text(locale,"Mezclar / reiniciar","Reshuffle / reset")}</button>{state.status==="complete"&&<button className="light small" disabled={busy} onClick={()=>void act(()=>withImpact(locale,`/api/admin/categories/${category.id}/draw/confirm`,{}))}>{text(locale,"Confirmar grupos","Confirm groups")}</button>}</div></>}</div>
}

function Competition({detail,locale}:{detail:Detail;locale:Locale}){return <section className="tpw-stack">{detail.categories.filter(category=>category.entryType!=="team").map(category=>{const groups=grouped(detail,category.id);const finals=detail.matches.filter(m=>m.categoryId===category.id&&m.stage!=="group");return <article className="panel" key={category.id}><div className="panel-title"><div><div className="eyebrow">{text(locale,"COMPETENCIA","COMPETITION")}</div><h2>{category.name}</h2></div><span>{groups.length} {text(locale,"grupos","groups")}</span></div>{groups.length===0?<div className="empty-state">{text(locale,"Todavía no hay grupos confirmados.","No confirmed groups yet.")}</div>:<div className="competition-groups">{groups.map(group=><StandingsCard key={group.id} detail={detail} categoryId={category.id} groupId={group.id} groupName={group.name} entries={group.entries} locale={locale}/>)}</div>}{groups.length>1&&<CrossTable detail={detail} categoryId={category.id} locale={locale}/>} {finals.length>0&&<div className="bracket"><h3>{text(locale,"Fase final","Final phase")}</h3>{finals.map(m=><div className="bracket-row" key={m.encounterId}><span>{m.roundLabel||m.stage}</span><strong>{m.sideA||text(locale,"Por definir","TBD")} <em>vs</em> {m.sideB||text(locale,"Por definir","TBD")}</strong><small>{m.status}</small></div>)}</div>}</article>})}<TeamCompetitionPanel tournamentId={detail.tournament.id} locale={locale}/></section>}
function grouped(detail:Detail,categoryId:string){const map=new Map<string,{id:string;name:string;entries:string[]}>();detail.groups.filter(g=>g.categoryId===categoryId).forEach(row=>{const group=map.get(row.id)||{id:row.id,name:row.name,entries:[]};if(row.entryName)group.entries.push(row.entryName);map.set(row.id,group)});return [...map.values()]}
function StandingsCard({detail,categoryId,groupId,groupName,entries,locale}:{detail:Detail;categoryId:string;groupId:string;groupName:string;entries:string[];locale:Locale}){const standing=detail.standings.find(s=>s.categoryId===categoryId&&s.groupId===groupId);return <div className="standings-card"><h3>{text(locale,"Grupo","Group")} {groupName}</h3>{standing?.rows?.length?<table><thead><tr><th>#</th><th>{text(locale,"Entrada","Entry")}</th><th>PJ</th><th>PG</th><th>PP</th><th>PF</th><th>PC</th><th>DIF</th></tr></thead><tbody>{standing.rows.map(r=><tr key={r.entryId}><td>{r.position}</td><td>{r.name}</td><td>{r.played}</td><td>{r.wins}</td><td>{r.losses}</td><td>{r.scored}</td><td>{r.conceded}</td><td>{r.diff>0?`+${r.diff}`:r.diff}</td></tr>)}</tbody></table>:<div className="simple-entry-list">{entries.map(e=><span key={e}>{e}</span>)}</div>}</div>}
function CrossTable({detail,categoryId,locale}:{detail:Detail;categoryId:string;locale:Locale}){const rows=detail.crossGroup.filter(r=>r.categoryId===categoryId).sort((a,b)=>a.position-b.position||b.winRate-a.winRate||b.diffPerMatch-a.diffPerMatch);if(!rows.length)return null;return <details className="cross-table"><summary>{text(locale,"Comparación entre grupos","Cross-group comparison")}</summary><table><thead><tr><th>{text(locale,"Entrada","Entry")}</th><th>G</th><th>Pos</th><th>PJ</th><th>%</th><th>Dif/P</th><th>PF/P</th></tr></thead><tbody>{rows.map(r=><tr key={`${r.groupId}:${r.entryId}`}><td>{r.name}</td><td>{r.groupName}</td><td>{r.position}</td><td>{r.played}</td><td>{Math.round(r.winRate*100)}%</td><td>{r.diffPerMatch.toFixed(2)}</td><td>{r.scoredPerMatch.toFixed(2)}</td></tr>)}</tbody></table><p>{rows[0]?.method==="equalized"?text(locale,"Equiparada: para comparar grupos de distinto tamaño se excluyen únicamente de la comparación cruzada los partidos extra.","Equalized: extra matches are excluded only from cross-group comparison."):text(locale,"Normalizada: se comparan porcentaje de victorias, diferencia y puntos por partido.","Normalized: win rate, point differential and points per match are compared.")}</p></details>}

function Schedule({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){
  const byCategory=detail.categories.map(c=>({category:c,rows:detail.schedule.filter(s=>s.categoryId===c.id)})).filter(x=>x.rows.length);
  const saveRest=(value:number)=>act(()=>request(`/api/admin/tournaments/${detail.tournament.id}/settings`,{method:"PUT",body:JSON.stringify({minimumRestSlots:value})}));
  return <section className="tpw-stack"><article className="panel"><div className="panel-title"><div><h2>{text(locale,"Cronograma operativo","Operational schedule")}</h2><p>{text(locale,"Partidos reales, reservas de fase final, horarios y canchas en orden cronológico. El descanso es global, como en Tournament V2.4.2.","Real matches, final reservations, times and courts in chronological order. Rest is tournament-wide, as in Tournament V2.4.2.")}</p></div><div className="form-actions"><label className="compact-select"><span>{text(locale,"Descanso","Rest")}</span><select value={String(detail.settings.minimumRestSlots)} onChange={e=>void saveRest(Number(e.target.value))} disabled={busy}><option value="0">0</option><option value="1">1</option><option value="2">2</option></select></label><button className="ghost small" disabled={busy} onClick={()=>void act(()=>request(`/api/admin/tournaments/${detail.tournament.id}/schedule/regenerate`,{method:"POST",body:"{}"}))}>{text(locale,"Regenerar","Regenerate")}</button></div></div></article>{byCategory.map(({category,rows})=><article className="panel schedule-category" key={category.id}><div className="panel-title"><div><h2>{category.name}</h2><span>{rows.length} {text(locale,"bloques","slots")}</span></div><div className="form-actions"><strong>{dt(rows[0]!.startAt)} → {time(rows[rows.length-1]!.endAt)}</strong><button className="ghost small" onClick={()=>downloadScheduleImages(detail,locale,category.id)}>{text(locale,"Imagen","Image")}</button></div></div><div className="schedule-list">{rows.map(row=><div className={`schedule-row ${row.status==="reserved"?"reserved":""} ${row.categoryEntryType==="team"?"team-schedule-row":""}`} key={row.id}><time>{dt(row.startAt)}</time><b>{row.courtLabel}</b><div><strong>{row.sideA&&row.sideB?`${row.sideA} — ${row.sideB}`:text(locale,"Reserva de fase","Stage reservation")}</strong><span>{row.categoryEntryType==="team"?`TEAM · ${row.groupName?`${text(locale,"Grupo","Group")} ${row.groupName} · `:""}${row.roundLabel||row.rubberKey||"Rubber"}${row.bestOf?` · BO${row.bestOf}`:""}`:`${row.groupName?`${text(locale,"Grupo","Group")} ${row.groupName}`:row.roundLabel||row.stage}${row.legNumber&&row.legNumber>1?` · V${row.legNumber}`:""}`}</span></div><small>{row.status}</small></div>)}</div></article>)}{!byCategory.length&&<div className="empty-state">{text(locale,"Generá grupos para construir el cronograma.","Generate groups to build the schedule.")}</div>}</section>
}


function Results({
  detail,
  locale,
  busy,
  stageResult,
}:{
  detail:Detail;
  locale:Locale;
  busy:boolean;
  stageResult:(matchId:string,result:StandardResultInput)=>Promise<boolean>;
}){
  const playable=detail.matches.filter(
    match=>match.matchId&&match.sideA&&match.sideB&&match.status!=="bye",
  );
  const pending=playable.filter(match=>match.status!=="finished");
  const completed=playable
    .filter(match=>match.status==="finished")
    .sort((a,b)=>Number(b.scheduleStart??0)-Number(a.scheduleStart??0));
  const hasTeam=detail.categories.some(category=>category.entryType==="team");

  return <section className="tpw-stack">
    <article className="panel">
      <div className="panel-title">
        <div>
          <h2>{text(locale,"Resultados por cronograma","Results by schedule")}</h2>
          <p>
            {text(
              locale,
              "Los resultados Standard se guardan primero en el workspace local. Tablas, cuadro y TV cambian al instante; D1 se actualiza cuando usás Guardar cambios.",
              "Standard results are saved to the local workspace first. Standings, bracket and TV update instantly; D1 updates when you use Save changes.",
            )}
          </p>
        </div>
        <span>{completed.length}/{playable.length}</span>
      </div>

      <div className="results-section">
        <h3>{text(locale,"Pendientes estándar","Standard pending")}</h3>
        {pending.length
          ?pending.map((match,index)=>
            <ScoreRow
              key={match.encounterId}
              match={match}
              next={index===0}
              locale={locale}
              busy={busy}
              stageResult={stageResult}
            />)
          :<div className="empty-state">
            {text(locale,"No quedan partidos estándar pendientes.","No pending standard matches.")}
          </div>}
      </div>

      {completed.length>0&&
        <details className="completed-results">
          <summary>
            {text(locale,"Resultados estándar cargados","Completed standard results")} · {completed.length}
          </summary>
          {completed.map(match=>
            <ScoreRow
              key={match.encounterId}
              match={match}
              locale={locale}
              busy={busy}
              stageResult={stageResult}
            />)}
        </details>}
    </article>

    {hasTeam&&<TeamResultsPanel tournamentId={detail.tournament.id} locale={locale}/>}

    {detail.categories
      .filter(category=>category.entryType!=="team")
      .map(category=>{
        const groups=grouped(detail,category.id);
        return groups.length
          ?<article className="panel" key={category.id}>
            <h2>{category.name} · {text(locale,"Tablas en vivo","Live standings")}</h2>
            <div className="competition-groups">
              {groups.map(group=>
                <StandingsCard
                  key={group.id}
                  detail={detail}
                  categoryId={category.id}
                  groupId={group.id}
                  groupName={group.name}
                  entries={group.entries}
                  locale={locale}
                />)}
            </div>
            {groups.length>1&&<CrossTable detail={detail} categoryId={category.id} locale={locale}/>}
          </article>
          :null;
      })}
  </section>;
}

function ScoreRow({
  match,
  next=false,
  locale,
  busy,
  stageResult,
}:{
  match:Match;
  next?:boolean;
  locale:Locale;
  busy:boolean;
  stageResult:(matchId:string,result:StandardResultInput)=>Promise<boolean>;
}){
  const [a,setA]=useState(match.scoreA===null?"":String(match.scoreA));
  const [b,setB]=useState(match.scoreB===null?"":String(match.scoreB));
  const [sets,setSets]=useState(()=>[0,1,2].map(index=>({
    a:match.sets?.[index]?.scoreA===undefined?"":String(match.sets[index]!.scoreA),
    b:match.sets?.[index]?.scoreB===undefined?"":String(match.sets[index]!.scoreB),
  })));

  useEffect(()=>{
    setA(match.scoreA===null?"":String(match.scoreA));
    setB(match.scoreB===null?"":String(match.scoreB));
    setSets([0,1,2].map(index=>({
      a:match.sets?.[index]?.scoreA===undefined?"":String(match.sets[index]!.scoreA),
      b:match.sets?.[index]?.scoreB===undefined?"":String(match.sets[index]!.scoreB),
    })));
  },[match.scoreA,match.scoreB,match.sets]);

  const save=async(event:FormEvent)=>{
    event.preventDefault();
    if(!match.matchId)return;
    const result:StandardResultInput=match.bestOf===3
      ?{
          sets:sets
            .filter(set=>set.a!==""&&set.b!=="")
            .map(set=>({scoreA:Number(set.a),scoreB:Number(set.b)})),
        }
      :{scoreA:Number(a),scoreB:Number(b)};
    await stageResult(match.matchId,result);
  };

  return <form className={`score-row ${next?"next":""}`} onSubmit={save}>
    <div className="match-meta">
      {next&&<span className="next-label">{text(locale,"SIGUIENTE","NEXT")}</span>}
      <strong>{match.scheduleStart?dt(match.scheduleStart):match.categoryName}</strong>
      <span>
        {match.courtLabel||""} · {match.groupName
          ?`${text(locale,"Grupo","Group")} ${match.groupName}`
          :match.roundLabel||match.stage}
      </span>
    </div>

    <div className="score-sides">
      <b>{match.sideA}</b>
      {match.bestOf===3
        ?<div className="set-inline">
          {sets.map((set,index)=>
            <span key={index}>
              <small>S{index+1}</small>
              <input
                type="number"
                min="0"
                value={set.a}
                onChange={event=>setSets(current=>current.map(
                  (candidate,candidateIndex)=>
                    candidateIndex===index?{...candidate,a:event.target.value}:candidate,
                ))}
              />
              <i>—</i>
              <input
                type="number"
                min="0"
                value={set.b}
                onChange={event=>setSets(current=>current.map(
                  (candidate,candidateIndex)=>
                    candidateIndex===index?{...candidate,b:event.target.value}:candidate,
                ))}
              />
            </span>)}
        </div>
        :<div className="score-pair">
          <input type="number" min="0" value={a} onChange={event=>setA(event.target.value)}/>
          <i>—</i>
          <input type="number" min="0" value={b} onChange={event=>setB(event.target.value)}/>
        </div>}
      <b>{match.sideB}</b>
    </div>

    <button className={match.status==="finished"?"ghost small":"light small"} disabled={busy}>
      {match.status==="finished"
        ?text(locale,"Corregir local","Correct locally")
        :text(locale,"Guardar local","Save locally")}
    </button>
  </form>;
}


function TV({detail,locale}:{detail:Detail;locale:Locale}){
  const categories=detail.categories;
  const categoryIncomplete=(category:Category)=>
    Number(category.finishedGroupMatchCount)<Number(category.groupMatchCount)||
    detail.matches.some(
      match=>
        match.categoryId===category.id&&
        match.status!=="finished"&&
        match.status!=="bye"&&
        match.status!=="skipped",
    );
  const incomplete=categories.find(categoryIncomplete)||categories[0];
  const [categoryId,setCategoryId]=useState(incomplete?.id||"");
  const [teamRefreshToken,setTeamRefreshToken]=useState(0);
  const tvRootRef=useRef<HTMLElement|null>(null);
  const enterTvFullscreen=useCallback(()=>{
    const node=tvRootRef.current;
    if(node?.requestFullscreen)void node.requestFullscreen();
  },[]);

  useEffect(()=>{
    const selected=categories.find(category=>category.id===categoryId);
    if(!selected||!categoryIncomplete(selected)){
      const next=categories.find(categoryIncomplete)||categories[categories.length-1];
      if(next&&next.id!==categoryId)setCategoryId(next.id);
    }
  },[categoryId,categories,detail.matches]);

  const category=categories.find(candidate=>candidate.id===categoryId)||incomplete;

  if(category?.entryType==="team"){
    return <section ref={tvRootRef} className="tpw-stack tv-fullscreen-root">
      <article className="panel tv-team-selector">
        <div className="form-actions">
          <select value={category.id} onChange={event=>setCategoryId(event.target.value)}>
            {categories.map(candidate=>
              <option key={candidate.id} value={candidate.id}>
                {candidate.entryType==="team"?"TEAM · ":""}{candidate.name}
              </option>)}
          </select>
          <span className="pill">TEAM · SERVER</span>
          <button onClick={()=>setTeamRefreshToken(value=>value+1)}>
            {text(locale,"Actualizar","Refresh")}
          </button>
          <button onClick={enterTvFullscreen}>⛶</button>
        </div>
      </article>
      <TeamTVPanel
        tournamentId={detail.tournament.id}
        categoryId={category.id}
        locale={locale}
        tournamentName={detail.tournament.name}
        refreshToken={teamRefreshToken}
      />
    </section>;
  }

  const upcoming=detail.schedule
    .filter(
      row=>
        row.categoryId===category?.id&&
        row.matchId&&
        detail.matches.find(match=>match.matchId===row.matchId)?.status!=="finished",
    )
    .slice(0,5);
  const recent=detail.matches
    .filter(match=>match.categoryId===category?.id&&match.status==="finished")
    .sort((a,b)=>Number(b.scheduleStart??0)-Number(a.scheduleStart??0))
    .slice(0,5);
  const finals=detail.matches.filter(
    match=>match.categoryId===category?.id&&match.stage!=="group",
  );
  const groupsComplete=category
    ?Number(category.groupMatchCount)>0&&
      Number(category.finishedGroupMatchCount)>=Number(category.groupMatchCount)
    :false;

  return <section ref={tvRootRef} className="tv-shell tv-fullscreen-root">
    <header>
      <div>
        <span>HUAU TOURNAMENT</span>
        <h2>{detail.tournament.name}</h2>
      </div>
      <div className="form-actions">
        <select value={category?.id||""} onChange={event=>setCategoryId(event.target.value)}>
          {categories.map(candidate=>
            <option key={candidate.id} value={candidate.id}>
              {candidate.entryType==="team"?"TEAM · ":""}{candidate.name}
            </option>)}
        </select>
        <span className="pill strong">LOCAL</span>
        <button onClick={enterTvFullscreen}>⛶</button>
      </div>
    </header>

    <div className="tv-category">
      <div>
        <span>
          {groupsComplete&&finals.length
            ?text(locale,"FASE FINAL","FINAL PHASE")
            :category?.competitionStatus||""}
        </span>
        <h1>{category?.name||"—"}</h1>
      </div>
      <strong>
        {new Date().toLocaleTimeString("es-UY",{hour:"2-digit",minute:"2-digit"})}
      </strong>
    </div>

    <div className="tv-grid">
      <div className="tv-main">
        {groupsComplete&&finals.length
          ?<div className="bracket tv-bracket">
            <h3>{text(locale,"Fase final","Final phase")}</h3>
            {finals.map(match=>
              <div className="bracket-row" key={match.encounterId}>
                <span>{match.roundLabel||match.stage}</span>
                <strong>
                  {match.sideA||"TBD"} <em>vs</em> {match.sideB||"TBD"}
                </strong>
                <small>{match.status}</small>
              </div>)}
          </div>
          :<div className="competition-groups">
            {grouped(detail,category?.id||"").map(group=>
              <StandingsCard
                key={group.id}
                detail={detail}
                categoryId={category?.id||""}
                groupId={group.id}
                groupName={group.name}
                entries={group.entries}
                locale={locale}
              />)}
          </div>}
      </div>

      <aside>
        <h3>{text(locale,"Próximos partidos","Upcoming matches")}</h3>
        {upcoming.map(row=>
          <div className="tv-match" key={row.id}>
            <b>{time(row.startAt)} · {row.courtLabel}</b>
            <span>{row.sideA} — {row.sideB}</span>
          </div>)}
        <h3>{text(locale,"Últimos resultados","Latest results")}</h3>
        {recent.map(match=>
          <div className="tv-match" key={match.encounterId}>
            <b>{match.scoreA} — {match.scoreB}</b>
            <span>{match.sideA} / {match.sideB}</span>
          </div>)}
      </aside>
    </div>
  </section>;
}

type TournamentCommunityLinkConfig = {
  enabled: boolean;
  title: string;
  url: string;
};

const DEFAULT_COMMUNITY_LINK_TITLE = "¿No tenés equipo o te faltan jugadores para completar?";

function TournamentCommunityLinkAdmin({
  tournamentId,
  locale,
}: {
  tournamentId: string;
  locale: Locale;
}) {
  const [config, setConfig] = useState<TournamentCommunityLinkConfig>({
    enabled: false,
    title: DEFAULT_COMMUNITY_LINK_TITLE,
    url: "",
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setLoading(true);
    request<{ ok: true; config: TournamentCommunityLinkConfig }>(
      `/api/admin/tournaments/${tournamentId}/community-link`,
    )
      .then((result) => {
        if (!alive) return;
        setConfig({
          enabled: Boolean(result.config?.enabled),
          title: result.config?.title?.trim() || DEFAULT_COMMUNITY_LINK_TITLE,
          url: result.config?.url?.trim() || "",
        });
      })
      .catch((reason) => alive && setError(reason instanceof Error ? reason.message : "COMMUNITY_LINK_LOAD_FAILED"))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [tournamentId]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const result = await request<{ ok: true; config: TournamentCommunityLinkConfig }>(
        `/api/admin/tournaments/${tournamentId}/community-link`,
        { method: "PUT", body: JSON.stringify(config) },
      );
      setConfig(result.config);
      setMessage(text(locale, "Enlace público guardado.", "Public link saved."));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "COMMUNITY_LINK_SAVE_FAILED");
    } finally {
      setSaving(false);
    }
  };

  return <article className="panel tournament-community-admin">
    <div className="panel-title">
      <div>
        <div className="eyebrow">{text(locale,"COMUNIDAD / AVISOS","COMMUNITY / NOTICES")}</div>
        <h2>{text(locale,"Enlace auxiliar en la inscripción pública","Auxiliary link on public registration")}</h2>
        <p className="muted">{text(locale,"Ideal para un grupo de WhatsApp donde jugadores buscan equipo, completan roster o reciben avisos. También puede apuntar a cualquier enlace https del torneo.","Ideal for a WhatsApp group where players find teams, complete rosters or receive notices. It can also point to any tournament https link.")}</p>
      </div>
      <button type="button" className={config.enabled ? "light small" : "ghost small"} disabled={loading || saving} onClick={() => setConfig((current) => ({ ...current, enabled: !current.enabled }))}>
        {config.enabled ? "ON" : "OFF"}
      </button>
    </div>
    <form onSubmit={(event)=>void save(event)}>
      <div className="tournament-community-admin-grid">
        <label><span>{text(locale,"Título público","Public title")}</span><input maxLength={180} value={config.title} onChange={(event)=>setConfig((current)=>({...current,title:event.target.value}))} placeholder={DEFAULT_COMMUNITY_LINK_TITLE}/></label>
        <label><span>{text(locale,"Enlace (WhatsApp u otro https)","Link (WhatsApp or other https)")}</span><input type="url" value={config.url} onChange={(event)=>setConfig((current)=>({...current,url:event.target.value}))} placeholder="https://chat.whatsapp.com/..." /></label>
      </div>
      <div className="community-preview">
        <small>{text(locale,"Vista previa del título","Title preview")}</small>
        <strong>{config.title.trim() || DEFAULT_COMMUNITY_LINK_TITLE}</strong>
        <span className="muted">{config.enabled ? text(locale,"Visible en la inscripción pública cuando haya un enlace válido.","Visible on public registration when a valid link exists.") : text(locale,"Oculto en la inscripción pública.","Hidden on public registration.")}</span>
      </div>
      <div className="form-actions">
        <button className="light" disabled={loading || saving}>{saving ? "…" : text(locale,"Guardar enlace","Save link")}</button>
        <AdminActionNotice locale={locale} busy={Boolean(saving)} error={error} notice={message}/>
      </div>
    </form>
  </article>;
}

function SettingsPanel({detail,locale,organizationId,busy,act,go}:{detail:Detail;locale:Locale;organizationId:string;busy:boolean;act:ActionRunner;go:(p:string)=>void}){
  const currentCurrency=currencyCode(detail.categories.find((category)=>category.currency)?.currency);
  const save=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const f=new FormData(e.currentTarget);
    const close=String(f.get("registrationClose")||"");
    await act(()=>request(`/api/admin/tournaments/${detail.tournament.id}/settings`,{
      method:"PUT",
      body:JSON.stringify({
        club:f.get("club"),
        city:f.get("city"),
        location:f.get("location"),
        description:f.get("description"),
        contact:f.get("contact"),
        regulationsText:f.get("regulationsText"),
        duprRequired:Number(f.get("duprRequired")),
        duprMax:readAdminDuprMax(f,locale),
        duprAsOfDate:f.get("duprAsOfDate")||null,
        allowNoDupr:Number(f.get("allowNoDupr")),
        startDate:f.get("startDate"),
        endDate:f.get("endDate")||null,
        paymentType:f.get("paymentType"),
        currency:currencyCode(f.get("currency")),
        entryFeeMinor:moneyMinor(f.get("entryFee")),
        baseFeeMinor:moneyMinor(f.get("baseFee")),
        extraCategoryFeeMinor:moneyMinor(f.get("extraCategoryFee")),
        registrationCloseAt:close?Math.floor(new Date(close).getTime()/1000):null,
        maxCategoriesPerPlayer:String(f.get("maxCategoriesPerPlayer")||"").trim()?Number(f.get("maxCategoriesPerPlayer")):null,
        teamIndividualFeeMinor:moneyMinor(f.get("teamIndividualFee")),
        teamFullFeeMinor:f.get("teamFullPaymentEnabled")==="1"?moneyMinor(f.get("teamFullFee")):null,
        teamAdditionalParticipationMode:f.get("teamAdditionalParticipationMode"),
        teamAdditionalFeeMinor:moneyMinor(f.get("teamAdditionalFee")),
        allowTeamAgeDivisionOverlap:Number(f.get("allowTeamAgeDivisionOverlap")),
      }),
    }));
  };
  const heroMutation=async(method:"PUT"|"DELETE",file?:File)=>{const init:RequestInit={method};if(file){const form=new FormData();form.append("file",file);init.body=form;}const response=await fetch(`/api/admin/tournaments/${detail.tournament.id}/public-hero`,init);const payload=await response.json() as {ok?:boolean;code?:string};if(!response.ok)throw new ApiError(payload.code||`HTTP_${response.status}`);return payload;};
  const uploadHero=async(e:React.ChangeEvent<HTMLInputElement>)=>{const input=e.currentTarget;const file=input.files?.[0];if(!file)return;await act(()=>heroMutation("PUT",file));input.value="";};
  const removeHero=()=>{if(!window.confirm(text(locale,"¿Quitar la portada pública de este torneo?","Remove this tournament's public cover image?")))return;void act(()=>heroMutation("DELETE"));};
  const grantWildCard=async()=>{const email=window.prompt(text(locale,"Email de la cuenta HUAU que recibirá la Wild Card","HUAU account email that will receive the Wild Card"));if(!email?.trim())return;const note=window.prompt(text(locale,"Motivo / nota de la Wild Card (opcional)","Wild Card reason / note (optional)"));if(note===null)return;try{const result=await request<{wildCard:{name:string;email:string}}>(`/api/admin/tournaments/${detail.tournament.id}/wild-cards`,{method:"POST",body:JSON.stringify({email:email.trim(),note:note.trim()||null})});showActionNotice(locale,"success",text(locale,`Wild Card otorgada a ${result.wildCard.name} (${result.wildCard.email}).`,`Wild Card granted to ${result.wildCard.name} (${result.wildCard.email}).`));}catch(error){showActionNotice(locale,"error",error instanceof Error?error.message:"WILD_CARD_FAILED");}};
  const backup=async()=>{try{const data=await request(`/api/admin/tournaments/${detail.tournament.id}/backup`);downloadJson(`${detail.tournament.slug}-backup.json`,data);showActionNotice(locale,"success",text(locale,"Descarga del backup solicitada.","Backup download requested."));}catch(e){showActionNotice(locale,"error",e instanceof Error?e.message:"BACKUP_FAILED");}};
  const importFile=async(e:React.ChangeEvent<HTMLInputElement>)=>{const file=e.target.files?.[0];if(!file)return;try{const data=JSON.parse(await file.text());const result=await request<{tournament:{id:string}}>(`/api/admin/organizations/${organizationId}/tournaments/import`,{method:"POST",body:JSON.stringify(data)});go(`/admin/organizations/${organizationId}/tournaments/${result.tournament.id}`);}catch(error){showActionNotice(locale,"error",error instanceof Error?error.message:"Import error");}};
  const reset=()=>{if(!window.confirm(text(locale,"¿Eliminar formatos activos, grupos, resultados y cronograma? Se conservarán participantes, categorías y datos del torneo. HUAU guardará snapshots antes.","Remove active formats, groups, results and schedule? Participants, categories and tournament data will remain. HUAU will snapshot first.")))return;void act(()=>request(`/api/admin/tournaments/${detail.tournament.id}/reset-competition`,{method:"POST",body:JSON.stringify({confirm:true})}));};
  const removeTournament=()=>{const typed=window.prompt(text(locale,`Esta acción elimina TODO el torneo y no se puede deshacer. Escribí exactamente: ${detail.tournament.name}`,`This deletes the ENTIRE tournament and cannot be undone. Type exactly: ${detail.tournament.name}`));if(typed!==detail.tournament.name)return;void act(async()=>{await request(`/api/admin/tournaments/${detail.tournament.id}`,{method:"DELETE",body:JSON.stringify({confirmDelete:true})});go(`/admin/organizations/${organizationId}/tournaments`);},undefined,"none");};
  return <section className="tpw-stack"><article className="panel"><div className="panel-title"><div><div className="eyebrow">{text(locale,"ADMINISTRACIÓN ONLINE","ONLINE ADMINISTRATION")}</div><h2>{text(locale,"Información pública e inscripciones","Public information & registration")}</h2></div></div><form className="tpw-form" onSubmit={save}><div className="three"><Field n="club" l="Club" value={detail.settings.club}/><Field n="city" l={text(locale,"Ciudad","City")} value={detail.settings.city}/><Field n="location" l={text(locale,"Lugar / dirección","Venue / address")} value={detail.settings.location}/></div><div className="three"><Field n="contact" l={text(locale,"WhatsApp organizador (+código país)","Organizer WhatsApp (+country code)")} type="tel" value={detail.settings.contact}/><Field n="startDate" l={text(locale,"Inicio","Start")} type="date" value={iso(detail.tournament.startAt)} required/><Field n="endDate" l={text(locale,"Fin","End")} type="date" value={detail.tournament.endAt?iso(detail.tournament.endAt):""}/></div><label><span>{text(locale,"Descripción","Description")}</span><textarea name="description" rows={3} defaultValue={detail.settings.description}/></label><div className="tournament-regulations-admin"><div><div className="eyebrow">{text(locale,"REGLAMENTO PÚBLICO","PUBLIC REGULATIONS")}</div><strong>{text(locale,"Reglamento del torneo","Tournament regulations")}</strong><p className="muted">{text(locale,"Pegá el reglamento oficial tal cual lo recibió el organizador. Se publica como texto, conserva párrafos y el jugador debe aceptarlo antes de confirmar la inscripción.","Paste the official regulations exactly as supplied by the organizer. It is published as plain text, keeps paragraphs, and players must accept it before registering.")}</p></div><label><span>{text(locale,"Texto del reglamento","Regulations text")}</span><textarea name="regulationsText" rows={10} defaultValue={detail.settings.regulationsText} placeholder={text(locale,"Pegá aquí el reglamento completo…","Paste the full regulations here…")}/><small>{text(locale,`Versión interna ${detail.settings.regulationsVersion} · máximo 30.000 caracteres`,`Internal version ${detail.settings.regulationsVersion} · maximum 30,000 characters`)}</small></label></div><div className="tournament-regulations-admin"><div><div className="eyebrow">{text(locale,"ELEGIBILIDAD DUPR","DUPR ELIGIBILITY")}</div><strong>{text(locale,"Control de nivel para inscripción","Registration level control")}</strong><p className="muted">{text(locale,"HUAU solicita DUPR Singles y Dobles en el perfil cuando este control está activo. Un jugador que supere el máximo sólo puede inscribirse con una Wild Card otorgada por la organización.","HUAU requires Singles and Doubles DUPR in the profile when this control is enabled. A player above the maximum can only register with an organizer Wild Card.")}</p></div><div className="three"><Select n="duprRequired" l={text(locale,"Solicitar DUPR","Require DUPR")} value={String(detail.settings.duprRequired)} options={[["1",text(locale,"Sí","Yes")],["0",text(locale,"No","No")]]}/><AdminDuprMaxField locale={locale} label={text(locale,"DUPR máximo individual (vacío = sin límite)","Individual DUPR max (blank = unlimited)")} value={detail.settings.duprMax}/><Field n="duprAsOfDate" l={text(locale,"DUPR tomado al","DUPR as of")} type="date" value={detail.settings.duprAsOfDate??""}/></div><div className="two"><Select n="allowNoDupr" l={text(locale,"Permitir jugadores sin DUPR","Allow players without DUPR")} value={String(detail.settings.allowNoDupr)} options={[["1",text(locale,"Sí","Yes")],["0",text(locale,"No","No")]]}/><div className="muted">{text(locale,"Si está habilitado, quien no tenga DUPR puede indicarlo y continuar. Si declara DUPR, el máximo configurado sigue aplicándose normalmente.","When enabled, players without DUPR can declare it and continue. If they provide DUPR, the configured maximum still applies.")}</div></div><div className="form-actions"><button className="ghost" type="button" onClick={()=>void grantWildCard()}>{text(locale,"Otorgar Wild Card por email","Grant Wild Card by email")}</button><span className="muted">{text(locale,"La cuenta debe existir en HUAU.","The account must already exist in HUAU.")}</span></div><p className="muted">{text(locale,"La Wild Card sólo saltea el límite DUPR de este torneo. Edad, género, cupos y demás reglas continúan aplicando.","The Wild Card only bypasses this tournament DUPR ceiling. Age, gender, capacity and all other rules still apply.")}</p></div><div className="two"><Select n="paymentType" l={text(locale,"Tipo de pago","Payment type")} value={detail.settings.paymentType} options={[["per_category",text(locale,"Pago por categoría","Per category")],["base_plus_extra",text(locale,"Base + categoría extra","Base + extra category")],["free",text(locale,"Gratuito","Free")]]}/><Field n="registrationClose" l={text(locale,"Cierre de inscripciones","Registration close")} type="datetime-local" value={dateTimeLocal(detail.settings.registrationCloseAt)}/></div><div className="pricing-admin-grid"><Field n="currency" l={text(locale,"Moneda","Currency")} value={currentCurrency} required/><Field n="entryFee" l={text(locale,"Precio/categoría","Fee/category")} type="number" step="0.01" value={minorMoney(detail.settings.entryFeeMinor)}/><Field n="baseFee" l={text(locale,"Precio base","Base fee")} type="number" step="0.01" value={minorMoney(detail.settings.baseFeeMinor)}/><Field n="extraCategoryFee" l={text(locale,"Categoría extra","Extra category")} type="number" step="0.01" value={minorMoney(detail.settings.extraCategoryFeeMinor)}/><Field n="maxCategoriesPerPlayer" l={text(locale,"Máx. categorías / jugador","Max categories / player")} type="number" value={detail.settings.maxCategoriesPerPlayer===null?"":String(detail.settings.maxCategoriesPerPlayer)}/></div><p className="muted">{text(locale,"Dejá el máximo vacío para no limitar categorías por jugador. El límite se evalúa al confirmar la inscripción personal; vincular una pareja o equipo no suma otra categoría.","Leave the maximum blank for no player category limit. The limit is checked when the personal registration is confirmed; linking a pair or team does not add another category.")}</p><div className="registration-category-settings"><div className="eyebrow">{text(locale,"PRICING POR EQUIPOS","TEAM PRICING")}</div><div className="two"><Select n="teamFullPaymentEnabled" l={text(locale,"Pago de equipo completo","Full-team payment")} value={detail.settings.teamFullFeeMinor===null?"0":"1"} options={[["1",text(locale,"Habilitado","Enabled")],["0",text(locale,"Deshabilitado","Disabled")]]}/><div className="muted">{text(locale,"Al deshabilitarlo, el capitán no podrá elegir pagar el equipo completo. Para reactivarlo cargá nuevamente el costo de equipo completo.","When disabled, the captain cannot choose full-team payment. Enter the full-team fee again when re-enabling it.")}</div></div><div className="four"><Field n="teamIndividualFee" l={text(locale,"Costo individual equipo","Team individual fee")} type="number" step="0.01" value={minorMoney(detail.settings.teamIndividualFeeMinor)}/><Field n="teamFullFee" l={text(locale,"Costo equipo completo","Full-team fee")} type="number" step="0.01" value={minorMoney(detail.settings.teamFullFeeMinor)}/><Select n="teamAdditionalParticipationMode" l={text(locale,"Participación adicional","Additional participation")} value={detail.settings.teamAdditionalParticipationMode} options={[["full",text(locale,"Precio completo","Full price")],["extra",text(locale,"Precio extra","Extra fee")],["free",text(locale,"Gratis","Free")]]}/><Field n="teamAdditionalFee" l={text(locale,"Costo adicional","Additional fee")} type="number" step="0.01" value={minorMoney(detail.settings.teamAdditionalFeeMinor)}/></div><div className="two"><Select n="allowTeamAgeDivisionOverlap" l={text(locale,"Jugar múltiples divisiones de edad","Play multiple age divisions")} value={String(detail.settings.allowTeamAgeDivisionOverlap)} options={[["1",text(locale,"Permitido","Allowed")],["0",text(locale,"No permitido","Not allowed")]]}/><div className="muted">{text(locale,"Ej.: un jugador +50 puede participar también en +40 si cumple elegibilidad y el máximo de categorías.","Example: a +50 player may also play +40 when eligible and within the category limit.")}</div></div></div><button className="light" disabled={busy}>{text(locale,"Guardar configuración","Save settings")}</button></form></article><TournamentCommunityLinkAdmin tournamentId={detail.tournament.id} locale={locale}/><article className="panel"><h2>{text(locale,"Backup, importación e imágenes","Backup, import & images")}</h2><p>{text(locale,"Exporta el estado operativo y permite importar un backup/V2.4.2 como una copia nueva, sin pisar silenciosamente el torneo activo.","Exports operational state and imports backup/V2.4.2 as a new copy without silently overwriting the active tournament.")}</p><div className="tournament-hero-admin"><div className="tournament-hero-admin-copy"><div className="eyebrow">{text(locale,"PORTADA PÚBLICA","PUBLIC COVER")}</div><strong>{text(locale,"Imagen de portada del torneo","Tournament cover image")}</strong><p className="muted">{text(locale,"JPG, PNG o WEBP de hasta 8 MB. Se usa en la mini landing pública y queda asociada a este torneo para reutilizarla desde Club más adelante.","JPG, PNG or WEBP up to 8 MB. It is used by the public mini landing and stays attached to this tournament for future Club reuse.")}</p></div>{detail.tournament.publicHeroR2Key&&detail.tournament.visibility==="public"?<img className="tournament-hero-preview" src={`/api/public/tournaments/${encodeURIComponent(detail.tournament.slug)}/hero?asset=${encodeURIComponent(detail.tournament.publicHeroR2Key)}`} alt={text(locale,"Portada pública del torneo","Public tournament cover")}/>:<div className="tournament-hero-placeholder">{detail.tournament.publicHeroR2Key?text(locale,"Portada cargada · la vista previa pública aparece cuando el torneo es público.","Cover uploaded · public preview appears when the tournament is public."):text(locale,"Todavía no hay portada cargada.","No cover image uploaded yet.")}</div>}<div className="asset-actions"><label className="light file-button">{detail.tournament.publicHeroR2Key?text(locale,"Cambiar portada","Change cover"):text(locale,"Subir portada","Upload cover")}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={e=>void uploadHero(e)}/></label>{detail.tournament.publicHeroR2Key&&<button className="ghost" type="button" disabled={busy} onClick={removeHero}>{text(locale,"Quitar portada","Remove cover")}</button>}</div></div><div className="asset-actions"><button className="ghost" onClick={()=>void backup()}>{text(locale,"Exportar backup JSON","Export JSON backup")}</button><label className="light file-button">{text(locale,"Importar backup / V2.4.2","Import backup / V2.4.2")}<input type="file" accept="application/json,.json" onChange={e=>void importFile(e)}/></label><button className="ghost" onClick={()=>downloadGroupImages(detail,locale)}>{text(locale,"Imágenes de grupos","Groups images")}</button><button className="ghost" onClick={()=>downloadPromoImage(detail,locale)}>{text(locale,"Placa del torneo","Tournament promo")}</button></div></article><PublishControls detail={detail} locale={locale} busy={busy} act={act}/><article className="panel danger-zone"><div><div className="eyebrow">{text(locale,"ZONA DE RIESGO","DANGER ZONE")}</div><h2>{text(locale,"Reiniciar competencia","Reset competition")}</h2><p>{text(locale,"Elimina formatos activos, grupos, resultados y cronograma; conserva participantes, categorías y datos del torneo. La nueva HUAU crea snapshots antes de hacerlo.","Removes active formats, groups, results and schedule; keeps participants, categories and tournament data. New HUAU snapshots first.")}</p></div><div className="danger-actions"><button className="danger" disabled={busy} onClick={reset}>{text(locale,"Reiniciar competencia","Reset competition")}</button><button className="danger destructive" disabled={busy} onClick={removeTournament}>{text(locale,"Eliminar torneo completo","Delete entire tournament")}</button></div></article></section>
}

function PublishControls({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){
  const update=(payload:Record<string,unknown>)=>act(()=>request(`/api/admin/tournaments/${detail.tournament.id}`,{method:"PUT",body:JSON.stringify(payload)}));
  const promoted=Boolean(detail.tournament.publicLive);
  return <article className="panel">
    <h2>{text(locale,"Estado y visibilidad","Status & visibility")}</h2>
    <div className="status-actions">{["draft","registration_open","registration_closed","draw_ready","scheduled","live","completed"].map(s=><button key={s} className={detail.tournament.status===s?"light small":"ghost small"} disabled={busy} onClick={()=>void update({status:s})}>{s.replaceAll("_"," ")}</button>)}</div>
    <div className="toggle-row"><span>{text(locale,"Participantes públicos","Public participants")}</span><button className={detail.tournament.publicParticipants?"light small":"ghost small"} onClick={()=>void update({publicParticipants:!detail.tournament.publicParticipants})}>{detail.tournament.publicParticipants?"ON":"OFF"}</button></div>
    <div className="toggle-row">
      <span>{text(locale,"Mostrar Live en portada","Show Live on home")}</span>
      <button className={promoted?"light small":"ghost small"} disabled={busy} onClick={()=>void update({publicLive:!promoted})}>{promoted?"ON":"OFF"}</button>
    </div>
    <p className="muted">{text(locale,"Publicar la página Live no la agrega automáticamente a huau.app. Este control decide de forma explícita si el torneo aparece en la franja superior de la portada.","Publishing the Live page does not automatically add it to huau.app. This control explicitly decides whether the tournament appears in the home-page ticker.")}</p>
  </article>;
}
function Recovery({detail,locale,busy,act}:{detail:Detail;locale:Locale;busy:boolean;act:ActionRunner}){return <section className="panel"><div className="panel-title"><div><h2>{text(locale,"Snapshots y recuperación","Snapshots & recovery")}</h2><p>{text(locale,"Cambios estructurales críticos guardan el estado anterior antes de modificarlo.","Critical structural changes save the previous state first.")}</p></div><span>{detail.snapshots.length}</span></div><div className="snapshot-list">{detail.snapshots.map(s=><article key={s.id}><div><strong>{s.categoryName||text(locale,"Torneo","Tournament")}</strong><span>{s.reason}</span><small>{dt(s.createdAt)} · rev. {s.revision}</small></div>{s.scopeType==="category"&&<button className="ghost small" disabled={busy} onClick={()=>{if(window.confirm(text(locale,"¿Restaurar este snapshot? Se guardará primero el estado actual.","Restore this snapshot? The current state will be saved first.")))void act(()=>request(`/api/admin/tournament-snapshots/${s.id}/restore`,{method:"POST",body:"{}"}));}}>{text(locale,"Restaurar","Restore")}</button>}</article>)}</div></section>}

function Field({n,l,type="text",value="",required=false,step}:{n:string;l:string;type?:string;value?:string;required?:boolean;step?:string}){return <label><span>{l}</span><input name={n} type={type} defaultValue={value} required={required} step={step} min={type==="number"?"0":undefined}/></label>}
function Select({n,l,options,value}:{n:string;l:string;options:Array<[string,string]>;value?:string}){return <label><span>{l}</span><select name={n} defaultValue={value??options[0]?.[0]}>{options.map(([v,label])=><option value={v} key={v}>{label}</option>)}</select></label>}
function moneyMinor(v:FormDataEntryValue|null){const n=Number(v);return Number.isFinite(n)&&n>0?Math.round(n*100):null}function minorMoney(v:number|null){return v===null?"":String(v/100)}
function downloadJson(name:string,data:unknown){const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;a.click();URL.revokeObjectURL(a.href)}
function canvasDownload(name:string,width:number,height:number,draw:(ctx:CanvasRenderingContext2D)=>void){const canvas=document.createElement("canvas");canvas.width=width;canvas.height=height;const ctx=canvas.getContext("2d");if(!ctx)return;draw(ctx);canvas.toBlob(blob=>{if(!blob)return;const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;a.click();URL.revokeObjectURL(a.href)},"image/png")}
function wrap(ctx:CanvasRenderingContext2D,value:string,max:number){const words=value.split(" ");const lines:string[]=[];let line="";for(const w of words){const test=line?`${line} ${w}`:w;if(ctx.measureText(test).width>max&&line){lines.push(line);line=w}else line=test}if(line)lines.push(line);return lines}
function imageBase(ctx:CanvasRenderingContext2D,title:string,subtitle:string){ctx.fillStyle="#090909";ctx.fillRect(0,0,1080,1920);ctx.fillStyle="#fff";ctx.font="700 64px Arial";ctx.fillText("HUAU",70,110);ctx.font="700 48px Arial";wrap(ctx,title,900).slice(0,2).forEach((line,i)=>ctx.fillText(line,70,230+i*58));ctx.fillStyle="#aaa";ctx.font="28px Arial";ctx.fillText(subtitle,70,360)}
function downloadScheduleImages(detail:Detail,locale:Locale,categoryId?:string){
  const category=categoryId?detail.categories.find(c=>c.id===categoryId):null;const rows=detail.schedule.filter(r=>!categoryId||r.categoryId===categoryId);const chunks:ScheduleRow[][]=[];for(let i=0;i<rows.length;i+=18)chunks.push(rows.slice(i,i+18));chunks.forEach((pageRows,page)=>canvasDownload(`${detail.tournament.slug}-${category?slugAsset(category.name):"cronograma"}-${page+1}.png`,1080,1920,ctx=>{imageBase(ctx,category?.name||detail.tournament.name,text(locale,"CRONOGRAMA","SCHEDULE"));let y=440;pageRows.forEach(row=>{ctx.fillStyle="#777";ctx.font="24px Arial";ctx.fillText(`${dt(row.startAt)} · ${row.courtLabel}${category?"":` · ${row.categoryName}`}`,70,y);ctx.fillStyle="#fff";ctx.font="700 30px Arial";const title=row.sideA&&row.sideB?`${row.sideA} — ${row.sideB}`:text(locale,"Reserva de fase","Stage reservation");wrap(ctx,title,900).slice(0,2).forEach((line,i)=>ctx.fillText(line,70,y+42+i*34));ctx.fillStyle="#888";ctx.font="22px Arial";ctx.fillText(row.categoryEntryType==="team"?`TEAM · ${row.groupName?`${text(locale,"Grupo","Group")} ${row.groupName} · `:""}${row.roundLabel||row.rubberKey||"Rubber"}`:(row.groupName?`${text(locale,"Grupo","Group")} ${row.groupName}`:row.roundLabel||row.stage),70,y+106);y+=132});ctx.fillStyle="#777";ctx.font="22px Arial";ctx.fillText(`${page+1}/${chunks.length}`,940,1840)}));
}
function downloadGroupImages(detail:Detail,locale:Locale){
  detail.categories.forEach(category=>{const groups=grouped(detail,category.id);if(!groups.length)return;const pages:Array<typeof groups>=[];let current:typeof groups=[];let units=0;for(const group of groups){const need=2+group.entries.length;if(current.length&&units+need>24){pages.push(current);current=[];units=0}current.push(group);units+=need}if(current.length)pages.push(current);pages.forEach((pageGroups,page)=>canvasDownload(`${detail.tournament.slug}-${slugAsset(category.name)}-grupos-${page+1}.png`,1080,1920,ctx=>{imageBase(ctx,category.name,text(locale,"GRUPOS","GROUPS"));let y=440;pageGroups.forEach(group=>{ctx.fillStyle="#fff";ctx.font="700 34px Arial";ctx.fillText(`${text(locale,"Grupo","Group")} ${group.name}`,70,y);y+=48;ctx.font="28px Arial";group.entries.forEach(entry=>{ctx.fillStyle="#bbb";ctx.fillText(entry,90,y);y+=40});y+=34});ctx.fillStyle="#777";ctx.font="22px Arial";ctx.fillText(`${page+1}/${pages.length}`,940,1840)}))});
}
function downloadPromoImage(detail:Detail,locale:Locale){canvasDownload(`${detail.tournament.slug}-promo.png`,1080,1920,ctx=>{imageBase(ctx,detail.tournament.name,text(locale,"HUAU TOURNAMENT","HUAU TOURNAMENT"));let y=590;const line=(label:string,value:string)=>{ctx.fillStyle="#777";ctx.font="24px Arial";ctx.fillText(label.toUpperCase(),70,y);ctx.fillStyle="#fff";ctx.font="700 34px Arial";wrap(ctx,value||"—",900).slice(0,2).forEach((v,i)=>ctx.fillText(v,70,y+42+i*38));y+=118};line(text(locale,"Cuándo","When"),detail.tournament.endAt?`${date(detail.tournament.startAt)} — ${date(detail.tournament.endAt)}`:date(detail.tournament.startAt));line(text(locale,"Dónde","Where"),[detail.settings.city,detail.settings.location].filter(Boolean).join(" · "));line(text(locale,"Organiza","Organizer"),detail.settings.club||detail.tournament.name);line(text(locale,"Operación","Operation"),`${detail.tournament.courtCount} ${text(locale,"canchas","courts")} · ${detail.settings.dailyStart}–${detail.settings.dailyEnd}`);line(text(locale,"Categorías","Categories"),detail.categories.map(c=>c.name).join(" · "));const cost=detail.settings.paymentType==="free"?text(locale,"Gratuito","Free"):detail.settings.paymentType==="per_category"?(detail.settings.entryFeeMinor?`${minorMoney(detail.settings.entryFeeMinor)} UYU / ${text(locale,"categoría","category")}`:text(locale,"A definir","TBD")):`${detail.settings.baseFeeMinor?minorMoney(detail.settings.baseFeeMinor):"—"} UYU + ${detail.settings.extraCategoryFeeMinor?minorMoney(detail.settings.extraCategoryFeeMinor):"—"} UYU ${text(locale,"extra","extra")}`;line(text(locale,"Costo","Fee"),cost);if(detail.settings.registrationCloseAt)line(text(locale,"Cierre de inscripciones","Registration close"),dt(detail.settings.registrationCloseAt));line(text(locale,"Contacto","Contact"),detail.settings.contact);ctx.fillStyle="#fff";ctx.font="700 34px Arial";ctx.fillText("Powered by HUAU",70,1810)})}
function slugAsset(value:string){return value.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")}


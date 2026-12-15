import { AdminActionNotice, showActionNotice } from "./AdminActionNotice";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useState } from "react";
import type { Locale } from "./i18n";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import { buildDuprCsv, collectDuprMatches, validDuprDate, type DuprPlayer, type DuprReview, type DuprScoreType } from "./DuprCsvExport";

const tr=(locale:Locale,es:string,en:string)=>locale==="en"?en:es;
const explanations:Record<string,[string,string]>={
  ADMINISTRATIVE_RESULT:["WO / resultado administrativo","WO / administrative result"],
  NO_RECORDED_RESULT:["Sin resultado deportivo registrado","No recorded match result"],
  PARTICIPANTS_UNRESOLVED:["No se pudieron identificar todos los participantes reales","Actual participants could not be resolved"],
  MISSING_OR_INVALID_DUPR_ID:["Falta DUPR ID o el dato no es válido","Missing or invalid DUPR ID"],
  DUPLICATE_DUPR_ID:["DUPR ID repetido entre jugadores","Duplicate DUPR ID across players"],
  DUPLICATE_MATCH:["Partido duplicado en el snapshot","Duplicate match in snapshot"],
  INVALID_OR_INCOMPLETE_SCORE:["Marcador incompleto o inconsistente","Incomplete or inconsistent score"],
  UNKNOWN_SCORING_MODE:["Modalidad de puntuación no reconocida","Unrecognized scoring mode"],
  MATCH_ID_MISSING:["Sin identificador de partido","Missing match identity"],
};
type ReviewState={snapshot:TournamentDaySnapshot;review:DuprReview};
export function DuprExportPanel({locale,snapshot}:{locale:Locale;snapshot:TournamentDaySnapshot}){
  const [review,setReview]=useState<ReviewState|null>(null);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  const [selected,setSelected]=useState<Record<string,boolean>>({});
  const [dates,setDates]=useState<Record<string,string>>({});
  const [scoring,setScoring]=useState<Record<string,DuprScoreType|null>>({});
  const [rallyConfirmed,setRallyConfirmed]=useState(false);
  const [event,setEvent]=useState(String(snapshot.workspace.core.tournament?.name??""));
  const [clubId,setClubId]=useState("");
  const [location,setLocation]=useState(String(snapshot.workspace.core.settings?.location??""));
  const [category,setCategory]=useState("");
  const [phase,setPhase]=useState("");
  const [confirmed,setConfirmed]=useState(false);
  const fresh=review?.snapshot===snapshot;
  const rows=review?.review.matches??[];
  const categories=[...new Map(rows.map(row=>[row.categoryId,row.category] as const))];
  const filtered=rows.filter(row=>(!category||row.categoryId===category)&&(!phase||row.phase===phase));
  const scoreFor=(row:DuprReview["matches"][number])=>Object.prototype.hasOwnProperty.call(scoring,row.key)?scoring[row.key]??null:row.scoreType;
  const chosen=rows.filter(row=>selected[row.key]).map(row=>({...row,scoreType:scoreFor(row)}));
  const setVisibleScoring=(value:DuprScoreType)=>{
    setScoring(prior=>({...prior,...Object.fromEntries(filtered.map(row=>[row.key,value]))}));
    setConfirmed(false);
  };
  const changeSelection=(key:string,value:boolean)=>{
    setSelected(prior=>({...prior,[key]:value}));setConfirmed(false);
  };
  async function load(){
    setLoading(true);setError("");setReview(null);setSelected({});setDates({});setScoring({});setRallyConfirmed(false);setConfirmed(false);setCategory("");setPhase("");
    try{
      // One authenticated tournament-scoped read. IDs stay in this panel, never in the
      // local Day snapshot, IndexedDB, operator-token snapshot or public models.
      const response=await fetch(`/api/admin/tournaments/${encodeURIComponent(snapshot.tournamentId)}/participants-core`,{cache:"no-store"});
      const body=await response.json() as {ok?:boolean;players?:DuprPlayer[];code?:string};
      if(!response.ok||!body.ok||!Array.isArray(body.players))throw new Error(body.code??`HTTP_${response.status}`);
      setReview({snapshot,review:collectDuprMatches(snapshot,body.players)});
      showActionNotice(locale,"success",tr(locale,"Revisión CSV preparada.","CSV review prepared."));
    }catch(e){setError(e instanceof Error?e.message:"DUPR_EXPORT_LOAD_FAILED");}
    finally{setLoading(false);}
  }
  const datesValid=chosen.every(row=>validDuprDate(dates[row.key]??row.date));
  const canDownload=Boolean(fresh&&chosen.length&&datesValid&&event.trim()&&clubId.trim()&&location.trim()&&confirmed&&chosen.every(row=>row.scoreType==="SIDEOUT"||(row.scoreType==="RALLY"&&rallyConfirmed)));
  const download=()=>{
    if(!canDownload)return;
    try{
      const csv=buildDuprCsv(chosen,{event,clubId,location,dates,rallyConfirmed});
      const url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
      const anchor=document.createElement("a");
      anchor.href=url;anchor.download=`huau-dupr-${snapshot.tournamentId}.csv`;anchor.click();
      showActionNotice(locale,"success",tr(locale,"Descarga CSV solicitada. No se enviaron resultados a DUPR.","CSV download requested. No results sent to DUPR."));
      window.setTimeout(()=>URL.revokeObjectURL(url),1000);
      setError("");
    }catch(e){setError(e instanceof Error?e.message:"DUPR_EXPORT_FAILED");}
  };
  return <article className="panel wide">
    <div className="eyebrow">DUPR · BULK UPLOAD</div>
    <h2>{tr(locale,"Exportar resultados a DUPR","Export results to DUPR")}</h2>
    <p className="muted">{tr(locale,"Solo partidos finalizados y con participantes identificados. La revisión usa la copia local de Jornada y los IDs actuales de Administración. No sube resultados ni modifica HUAU.","Only completed matches with identified players. Review uses the local Day snapshot and current Administration IDs. It does not upload results or change HUAU.")}</p>
    <div className="form-actions"><button className="light" disabled={loading} onClick={()=>void load()}>{loading?"…":tr(locale,"Preparar y revisar CSV","Prepare and review CSV")}</button></div>
    <AdminActionNotice locale={locale} busy={Boolean(loading)} error={error} notice={""}/>
    {review&&!fresh&&<p role="alert">{tr(locale,"La copia local cambió. Volvé a preparar el CSV antes de exportar.","The local snapshot changed. Prepare the CSV again before exporting.")}</p>}
    {review&&fresh&&<>
      <div className="td-recovery-meta">
        <span><strong>{rows.length}</strong><small>{tr(locale,"Para revisar","To review")}</small></span>
        <span><strong>{chosen.length}</strong><small>{tr(locale,"Seleccionados","Selected")}</small></span>
        <span><strong>{review.review.omitted.length}</strong><small>{tr(locale,"Omitidos","Excluded")}</small></span>
        <span><strong>{review.review.unfinished}</strong><small>{tr(locale,"Sin finalizar","Unfinished")}</small></span>
      </div>
      <div className="two">
        <label><span>{tr(locale,"Evento","Event")}</span><input value={event} onChange={e=>{setEvent(e.target.value);setConfirmed(false);}}/></label>
        <label><span>Club ID (DUPR)</span><input value={clubId} onChange={e=>{setClubId(e.target.value);setConfirmed(false);}} placeholder={tr(locale,"ID del club en DUPR","DUPR club ID")}/></label>
      </div>
      <label><span>{tr(locale,"Lugar","Location")}</span><input value={location} onChange={e=>{setLocation(e.target.value);setConfirmed(false);}}/></label>
      {chosen.some(row=>row.scoreType==="RALLY")&&<label><input type="checkbox" checked={rallyConfirmed} onChange={e=>{setRallyConfirmed(e.target.checked);setConfirmed(false);}}/>{tr(locale,"Verifiqué en Column Reference de DUPR que RALLY es el valor válido para rally scoring.","I verified in DUPR Column Reference that RALLY is the valid value for rally scoring.")}</label>}
      {rows.length>0&&<>
        <p className="muted">{tr(locale,"Confirmá fecha real, marcador y jugadores. Los WO cargados antiguamente como marcadores normales no pueden detectarse solos: dejalos sin seleccionar. No vuelvas a seleccionar partidos que ya subiste a DUPR.","Confirm actual date, score and players. Old walkovers entered as normal scores cannot be auto-detected: leave them unselected. Do not select matches previously uploaded to DUPR.")}</p>
        <label><span>{tr(locale,"Categoría","Category")}</span><select value={category} onChange={e=>setCategory(e.target.value)}><option value="">{tr(locale,"Todas","All")}</option>{categories.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
        <label><span>{tr(locale,"Fase","Phase")}</span><select value={phase} onChange={e=>setPhase(e.target.value)}><option value="">{tr(locale,"Todas","All")}</option><option value="group">{tr(locale,"Grupos","Groups")}</option><option value="final">{tr(locale,"Fase final","Final phase")}</option><option value="unknown">{tr(locale,"Sin fase registrada","Unknown phase")}</option></select></label>
        <p className="muted">{tr(locale,"Definí cómo se jugó cada partido. Los resultados sin modalidad registrada requieren una elección explícita. Las acciones siguientes aplican a todos los partidos visibles, incluso si todavía no están seleccionados.","Choose the actual scoring method. Matches without a recorded method require an explicit choice. The actions below apply to all visible matches, even if not selected yet.")}</p>
        <div className="form-actions">
          <button type="button" className="ghost small" onClick={()=>setVisibleScoring("RALLY")}>{tr(locale,"Aplicar Rally a visibles","Set visible to Rally")}</button>
          <button type="button" className="ghost small" onClick={()=>setVisibleScoring("SIDEOUT")}>{tr(locale,"Aplicar Sideout a visibles","Set visible to Sideout")}</button>
        </div>
        {chosen.some(row=>!row.scoreType)&&<p role="alert">{tr(locale,"Hay partidos seleccionados sin modalidad de puntuación.","Selected matches still need a scoring method.")}</p>}
        <div className="form-actions">
          <button className="ghost small" onClick={()=>{
            if(!window.confirm(tr(locale,"¿Confirmás que revisaste todos los partidos visibles, que fueron jugados y que ninguno fue subido ya a DUPR?","Confirm you reviewed all visible matches, they were played and none were already uploaded to DUPR?")))return;
            setSelected(prior=>({...prior,...Object.fromEntries(filtered.map(row=>[row.key,true]))}));setConfirmed(false);
          }}>{tr(locale,"Marcar visibles revisados","Select reviewed visible matches")}</button>
          <button className="ghost small" onClick={()=>{setSelected({});setConfirmed(false);}}>{tr(locale,"Quitar selección","Clear selection")}</button>
        </div>
        <div style={{maxHeight:"32rem",overflowY:"auto"}}>
          {filtered.map(row=><div key={row.key} className="panel" style={{marginTop:"0.5rem"}}>
            <label><input type="checkbox" checked={Boolean(selected[row.key])} onChange={e=>changeSelection(row.key,e.target.checked)}/><strong>{row.category} · {row.label}</strong></label>
            <p className="muted">{row.a.map(p=>`${p.displayName} (${p.duprId})`).join(" / ")} vs {row.b.map(p=>`${p.displayName} (${p.duprId})`).join(" / ")}</p>
            <p className="muted">{row.phase==="group"?tr(locale,"Grupos","Groups"):row.phase==="final"?tr(locale,"Fase final","Final phase"):tr(locale,"Sin fase registrada","Unknown phase")}</p>
            <p>{row.games.map(game=>`${game.scoreA}–${game.scoreB}`).join(" · ")}</p>
            <label><span>{tr(locale,"Modalidad de puntuación","Scoring method")}</span><select value={scoreFor(row)??""} onChange={e=>{const value=e.target.value;setScoring(prior=>({...prior,[row.key]:value==="RALLY"||value==="SIDEOUT"?value:null}));setConfirmed(false);}}><option value="">{tr(locale,"Sin definir","Not set")}</option><option value="SIDEOUT">{tr(locale,"Sideout (tradicional)","Sideout (traditional)")}</option><option value="RALLY">Rally</option></select></label>
            <label><span>{tr(locale,"Fecha real del partido (verificar sugerencia)","Actual match date (verify suggestion)")}</span><input type="date" value={dates[row.key]??row.date} onChange={e=>{setDates(prior=>({...prior,[row.key]:e.target.value}));setConfirmed(false);}}/></label>
          </div>)}
        </div>
      </>}
      {review.review.omitted.length>0&&<details><summary>{tr(locale,"Detalle de partidos omitidos","Excluded match details")} · {review.review.omitted.length}</summary>{review.review.omitted.map((row,index)=><p key={`${row.key}:${index}`}>{row.label} — {explanations[row.reason]?.[locale==="en"?1:0]??row.reason}</p>)}</details>}
      <label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>{tr(locale,"Confirmo que los seleccionados se jugaron realmente, las fechas y modalidades son correctas y no los cargué antes en DUPR.","I confirm the selected matches were played, dates and scoring types are correct, and I have not already uploaded them to DUPR.")}</label>
      <button className="light" disabled={!canDownload} onClick={download}>{tr(locale,"Descargar CSV DUPR","Download DUPR CSV")} · {chosen.length}</button>
    </>}
  </article>;
}

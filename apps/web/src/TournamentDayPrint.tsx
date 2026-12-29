import { useMemo, useState } from "react";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import type { Locale } from "./i18n";
import { buildPrintEvent, type PrintKind } from "./TournamentDayPrintModel";
import { printDocument } from "./TournamentDayPrintDocument";
const tr = (locale:Locale,es:string,en:string) => locale === "es" ? es : en;
// Resolve self-hosted assets in the original tab (browser cache), not the isolated
// about:blank preview. This also supports printing while the local session is offline.
async function inlineAsset(path:string):Promise<string|undefined>{
  const abort=new AbortController();const timer=window.setTimeout(()=>abort.abort(),3000);
  try{
    const response=await fetch(path,{cache:"force-cache",signal:abort.signal});
    if(!response.ok)return undefined;
    const blob=await response.blob();
    return await new Promise<string|undefined>(resolve=>{
      const reader=new FileReader();reader.onload=()=>resolve(typeof reader.result==="string"?reader.result:undefined);reader.onerror=()=>resolve(undefined);reader.readAsDataURL(blob);
    });
  }catch{return undefined;}finally{window.clearTimeout(timer);}
}
let assets:Promise<[string|undefined,string|undefined]>|undefined;
export function TournamentDayPrint({snapshot,locale,revision,dirty,qa=false}:{snapshot:TournamentDaySnapshot;locale:Locale;revision:number;dirty:boolean;qa?:boolean}) {
  const [date,setDate] = useState("");
  const [court,setCourt] = useState("");
  const [error,setError] = useState("");
  const {event,modelError}=useMemo(()=>{try{return {event:buildPrintEvent(snapshot,locale),modelError:""}}catch(e){return{event:null,modelError:e instanceof Error?e.message:String(e)}}},[snapshot,locale]);
  const open = async (kind:PrintKind) => {
    if(!event)return;
    setError("");
    const dateFilter=event.days.includes(date)?date:"";
    const courtFilter=event.courts.includes(court)?court:"";
    const filtered=event.matches.filter(m=>(!dateFilter||m.day===dateFilter)&&(kind!=="court"||!courtFilter||m.court===courtFilter));
    if(!filtered.length){setError(tr(locale,"No hay partidos para esta selección.","No matches in this selection."));return;}
    const popup=window.open("","_blank");
    if(!popup){setError(tr(locale,"Permití las ventanas emergentes para ver e imprimir el documento.","Allow pop-ups to preview and print the document."));return;}
    popup.opener=null;
    try {
      popup.document.title="HUAU";
      popup.document.body.textContent=tr(locale,"Preparando documento…","Preparing document…");
      assets ??= Promise.all([inlineAsset("/huau-logo.png"),inlineAsset("/fonts/montserrat-variable.ttf")]);
      const [logoSrc,fontSrc]=await assets;
      if(!logoSrc||!fontSrc)assets=undefined;
      if(popup.closed)return;
      popup.document.open();
      popup.document.write(printDocument(event,{kind,locale,date:dateFilter,court:courtFilter,revision,dirty,qa,generatedAt:new Date(),origin:window.location.origin,logoSrc,fontSrc}));
      popup.document.close();
      const button=popup.document.getElementById("huau-print-action");
      button?.addEventListener("click",()=>{popup.focus();popup.print();});
    }catch(e){popup.close();setError(e instanceof Error?e.message:String(e));}
  };
  return <article className="panel">
    <div className="panel-title"><div><div className="eyebrow">HUAU · A4</div><h3>{tr(locale,"Imprimibles de jornada","Event printouts")}</h3></div></div>
    <p className="muted">{tr(locale,"Usan el cronograma y los resultados visibles en esta computadora. Abrí la vista previa y elegí imprimir o guardar como PDF.","Uses the schedule and scores visible on this computer. Open the preview and choose print or save as PDF.")}</p>
    {dirty&&<p role="status">{tr(locale,"Atención: cambios locales sin publicar.","Warning: unpublished local changes.")}</p>}
    {modelError&&<p role="alert">{modelError}</p>}
    {event?.warnings.map(w=><p key={w} role="status">{w}</p>)}
    {event?.matches.length ? <>
      <div className="two">
        <label>{tr(locale,"Fecha","Date")}<select aria-label={tr(locale,"Fecha","Date")} value={event.days.includes(date)?date:""} onChange={e=>setDate(e.target.value)}><option value="">{tr(locale,"Todas","All")}</option>{event.days.map(d=><option key={d}>{d}</option>)}</select></label>
        <label>{tr(locale,"Cancha (solo planilla de cancha)","Court (court sheet only)")}<select aria-label={tr(locale,"Cancha (solo planilla de cancha)","Court (court sheet only)")} value={event.courts.includes(court)?court:""} onChange={e=>setCourt(e.target.value)}><option value="">{tr(locale,"Todas","All")}</option>{event.courts.map(c=><option key={c}>{c}</option>)}</select></label>
      </div>
      <div className="form-actions">
      {(["schedule","court","desk"] as const).map((kind)=><button type="button" key={kind} className="ghost" onClick={()=>void open(kind)}>{kind==="schedule"?tr(locale,"Cronograma A4 horizontal","Landscape A4 schedule"):kind==="court"?tr(locale,"Planilla de cancha","Court sheet"):tr(locale,"Planilla de mesa","Desk sheet")}</button>)}
      </div>
    </>:<p>{tr(locale,"No hay cronograma imprimible.","No printable schedule.")}</p>}
    {error&&<p role="alert">{error}</p>}
  </article>;
}

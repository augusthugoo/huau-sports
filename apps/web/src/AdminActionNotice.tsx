import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { detectLocale, type Locale } from "./i18n";
import { noticeContent, noticeKind, noticePalette, type ActionKind } from "./ActionNoticeModel";

type Item = { id:string; kind:ActionKind; locale:Locale; message:string; dismiss:(()=>void)|undefined; sequence:number };
const items = new Map<string,Item>();
const timers = new Map<string,ReturnType<typeof setTimeout>>();
const listeners = new Set<()=>void>();
let sequence=0;
const empty: readonly Item[] = [];
let snapshot: readonly Item[]=empty;
const subscribe=(fn:()=>void)=>{listeners.add(fn);return ()=>{listeners.delete(fn);};};
const getSnapshot=()=>snapshot;
const getServerSnapshot=()=>empty;
function publish(){snapshot=[...items.values()].sort((a,b)=>b.sequence-a.sequence);listeners.forEach(fn=>fn());}
function remove(id:string){const timer=timers.get(id);if(timer!==undefined)clearTimeout(timer);timers.delete(id);if(items.delete(id))publish();}
function put(id:string,locale:Locale,kind:ActionKind,message:string,dismiss?:()=>void){
  const timer=timers.get(id);if(timer!==undefined)clearTimeout(timer);timers.delete(id);
  const item={id,locale,kind,message,dismiss,sequence:++sequence};items.set(id,item);publish();
  if(kind==="success")timers.set(id,setTimeout(()=>{if(items.get(id)===item)remove(id);},5000));
}
/** Explicit feedback only, after an actual operation resolves or rejects. */
export function showActionNotice(locale:Locale,kind:Exclude<ActionKind,"busy">,message:string){put("action",locale,kind,message);}
/** Existing pages report their own state. The root host owns the viewport and expiry. */
export function AdminActionNotice({locale,busy,error,notice,warning="",onDismiss}:{locale:Locale;busy:boolean;error:string;notice:string;warning?:string;onDismiss?:()=>void}){
  const id=useId();const dismiss=useRef(onDismiss);dismiss.current=onDismiss;
  useEffect(()=>{
    const kind=noticeKind({busy,error,notice,warning});
    if(!kind){const previous=items.get(id);if(previous?.kind!=="error"&&previous?.kind!=="warning")remove(id);return;}
    put(id,locale,kind,kind==="error"?error:kind==="warning"?warning:kind==="success"?notice:"",()=>dismiss.current?.());
  },[id,locale,busy,error,notice,warning]);
  useEffect(()=>()=>remove(id),[id]);
  return null;
}
export function ActionNoticeHost(){
  const current=useSyncExternalStore(subscribe,getSnapshot,getServerSnapshot);
  useEffect(()=>{
    // Native constraint validation still focuses the invalid field. A single extra
    // visible notice explains why a submit was blocked, including on mobile Safari.
    let pending=false;
    const invalid=(event:Event)=>{
      if(pending)return;const field=event.target;
      if(!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement))return;
      pending=true;queueMicrotask(()=>{pending=false;});
      let locale:Locale="es";try{locale=detectLocale();}catch{/* Storage unavailable. */}
      const message=field.validationMessage || (locale==="es"?"Revisá los campos obligatorios.":"Check the required fields.");
      put("native-validation",locale,"error",message);
    };
    const clearValidation=()=>remove("native-validation");
    document.addEventListener("invalid",invalid,true);document.addEventListener("input",clearValidation,true);
    return ()=>{document.removeEventListener("invalid",invalid,true);document.removeEventListener("input",clearValidation,true);remove("native-validation");};
  },[]);
  if(typeof document==="undefined"||!document.body||!current.length)return null;
  // Keep errors and warnings visible before transient success, without overlapping boxes.
  const priority=(kind:ActionKind)=>kind==="error"?4:kind==="warning"?3:kind==="busy"?2:1;
  const visible=[...current].sort((a,b)=>priority(b.kind)-priority(a.kind)||b.sequence-a.sequence).slice(0,2);
  return createPortal(<div data-huau-action-notices="true" style={{position:"fixed",top:"max(12px, env(safe-area-inset-top))",left:"max(12px, env(safe-area-inset-left))",right:"max(12px, env(safe-area-inset-right))",maxWidth:520,marginLeft:"auto",zIndex:2147483000,pointerEvents:"none",display:"grid",gap:8,fontFamily:'Montserrat, system-ui, sans-serif',fontSize:14,lineHeight:1.4,opacity:1,filter:"none",visibility:"visible"}}>
    {visible.map(item=>{const content=noticeContent(item.locale,item.kind,item.message);const color=noticePalette[item.kind];return <div key={item.id} role={item.kind==="error"?"alert":"status"} aria-live={item.kind==="error"?"assertive":"polite"} aria-atomic="true" style={{background:color,color:"#ffffff",opacity:1,filter:"none",boxShadow:"0 8px 28px rgba(0,0,0,.42)",border:"1px solid rgba(255,255,255,.35)",borderRadius:12,padding:"12px 14px",display:"flex",alignItems:"flex-start",gap:10,pointerEvents:"auto",maxHeight:"min(38vh,320px)",overflow:"auto",boxSizing:"border-box"}}>
      <span aria-hidden="true" style={{color:"#ffffff",fontWeight:800,fontSize:20,lineHeight:1.2}}>{item.kind==="busy"?"…":item.kind==="success"?"✓":item.kind==="warning"?"!":"×"}</span>
      <div style={{flex:1,minWidth:0,color:"#ffffff",overflowWrap:"anywhere"}}><strong style={{display:"block",color:"#ffffff",fontSize:14,fontWeight:700}}>{content.title}</strong>{content.detail&&<span style={{display:"block",color:"#ffffff",marginTop:3,fontSize:13,fontWeight:500}}>{content.detail}</span>}</div>
      {item.kind!=="busy"&&<button type="button" onClick={()=>{remove(item.id);item.dismiss?.();}} aria-label={item.locale==="es"?"Cerrar aviso":"Dismiss notice"} style={{background:"transparent",color:"#ffffff",border:"1px solid rgba(255,255,255,.5)",borderRadius:7,padding:0,width:36,height:36,minWidth:36,flexShrink:0,fontSize:23,lineHeight:1,cursor:"pointer",boxShadow:"none",opacity:1}}>×</button>}
    </div>;})}
  </div>,document.body);
}

import { useEffect, useState } from "react";
import type { Locale } from "./i18n";

/** Shared viewport notice for the principal administration screens. Errors remain
 * until dismissed; processing is never hidden; success expires after 5 seconds. */
export function AdminActionNotice({locale,busy,error,notice,onDismiss}:{locale:Locale;busy:boolean;error:string;notice:string;onDismiss?:()=>void}) {
  const [hidden,setHidden]=useState(false);
  useEffect(()=>{setHidden(false);if(!busy&&!error&&notice){const timer=window.setTimeout(()=>setHidden(true),5000);return ()=>window.clearTimeout(timer);}},[busy,error,notice]);
  if ((!busy&&!error&&!notice)||(!busy&&hidden)) return null;
  return <div role={error&&!busy?"alert":"status"} aria-live={error&&!busy?"assertive":"polite"} style={{position:"fixed",top:"max(12px, env(safe-area-inset-top))",right:12,left:12,maxWidth:520,marginLeft:"auto",zIndex:1000,pointerEvents:"none"}}>
    <div className={error&&!busy?"error-box":"notice-box"} style={{pointerEvents:"auto",boxShadow:"0 6px 24px #0003",padding:12,display:"flex",alignItems:"center",gap:12}}><span style={{flex:1}}>{busy?(locale==="es"?"Procesando…":"Processing…"):error||notice}</span>{!busy&&<button type="button" className="ghost small" onClick={()=>{setHidden(true);onDismiss?.();}} aria-label={locale==="es"?"Cerrar aviso":"Dismiss notice"}>×</button>}</div>
  </div>;
}

import type { Locale } from "./i18n";
import type { PrintEvent, PrintKind, PrintMatch } from "./TournamentDayPrintModel";
type Options = {kind:PrintKind;locale:Locale;date:string;court:string;revision:number;dirty:boolean;qa:boolean;generatedAt:Date;origin:string;logoSrc?:string|undefined;fontSrc?:string|undefined};
const esc = (value: unknown):string => String(value ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const chunk = <T,>(items:T[], size:number):T[][] => Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));
const tr = (o:Options,es:string,en:string) => o.locale==="es"?es:en;
const hour = (m:PrintMatch,o:Options) => new Date(m.startAt*1000).toLocaleTimeString(o.locale==="es"?"es-UY":"en-GB",{hour:"2-digit",minute:"2-digit",hour12:false});
const dayLabel = (d:string,o:Options) => new Date(d+"T12:00:00").toLocaleDateString(o.locale==="es"?"es-UY":"en-GB",{weekday:"long",day:"numeric",month:"long",year:"numeric"});
const terminal = (m:PrintMatch) => ["finished","completed","skipped","bye","cancelled","walkover","forfeit"].includes(m.status);
const noPlay = (m:PrintMatch) => ["skipped","bye","cancelled","walkover","forfeit"].includes(m.status);
const status = (m:PrintMatch,o:Options) => [m.conditional?tr(o,"Solo si hay empate","Only if tied"):"",noPlay(m)?tr(o,"NO JUGAR / WO","DO NOT PLAY / WO"):terminal(m)?tr(o,"Finalizado","Finished"):""].filter(Boolean).join(" · ");
const name = (value:string) => esc(value).replace(/\s+\/\s+/g,"<br>");
function marker(m:PrintMatch,o:Options) {
  return `<div class="marker">${Array.from({length:m.bestOf},(_,i)=>`<div class="scoreline">${m.bestOf>1?`<small>S${i+1}</small>`:""}<span class="score">${esc(m.scores[i]?.a??"")}</span><b>:</b><span class="score">${esc(m.scores[i]?.b??"")}</span></div>`).join("")}</div>`;
}
function lineup(m:PrintMatch,side:"A"|"B",o:Options){
  const selected=side==="A"?m.playersA:m.playersB;
  if(!m.team)return "";
  if(selected.length)return `<div class="lineup">${selected.map(name).join("<br>")}</div>`;
  return `<div class="lineup">${tr(o,"Jugadores","Players")}:${Array.from({length:m.slots},()=>'<span class="write-line"></span>').join("")}</div>`;
}
function matchInfo(m:PrintMatch,o:Options){
  return `<strong class="code">${esc(m.code)}</strong> <b>${esc(m.category)}</b><small>${esc(m.phase)}</small>${status(m,o)?`<small class="state">${esc(status(m,o))}</small>`:""}`;
}
function scheduleTable(rows:PrintMatch[],courts:string[],timeSlots:number[],o:Options){
  return `<table class="schedule"><colgroup><col class="time-col">${courts.map(()=>"<col>").join("")}</colgroup><thead><tr><th>${tr(o,"Hora","Time")}</th>${courts.map(c=>`<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${timeSlots.map(t=>`<tr><th>${hour({startAt:t} as PrintMatch,o)}</th>${courts.map(c=>`<td>${rows.filter(m=>m.startAt===t&&m.court===c).map(m=>`<div class="slot">${matchInfo(m,o)}<div>${name(m.sideA)}</div><div><small>vs</small> ${name(m.sideB)}</div></div>`).join("")}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
function courtCard(m:PrintMatch,o:Options){
  return `<article class="court-card"><div class="court-top"><span>${hour(m,o)} · ${esc(m.court)}</span>${matchInfo(m,o)}</div><div class="court-body"><div class="side"><small>${tr(o,"Lado A","Side A")}</small><strong>${name(m.sideA)}</strong>${lineup(m,"A",o)}</div>${marker(m,o)}<div class="side"><small>${tr(o,"Lado B","Side B")}</small><strong>${name(m.sideB)}</strong>${lineup(m,"B",o)}</div></div><div class="signatures"><div>${tr(o,"Firma lado A","Side A signature")} <span></span></div><div>${tr(o,"Firma lado B","Side B signature")} <span></span></div></div></article>`;
}
function deskTable(rows:PrintMatch[],o:Options,heading="",footer=""){
  return `<table class="desk"><colgroup><col style="width:14%"><col style="width:11%"><col style="width:17%"><col style="width:18%"><col style="width:17%"><col style="width:18%"><col style="width:5%"></colgroup><thead>${heading}<tr><th>${tr(o,"Cód.","Code")}</th><th>${tr(o,"Hora / C.","Time / Court")}</th><th>${tr(o,"Categoría / fase","Category / stage")}</th><th>${tr(o,"Lado A","Side A")}</th><th>${tr(o,"Marcador","Score")}</th><th>${tr(o,"Lado B","Side B")}</th><th class="loaded">${tr(o,"Cargado","Saved")}</th></tr></thead><tbody>${rows.map(m=>`<tr><td class="code">${esc(m.code)}</td><td><b>${hour(m,o)}</b><small>${esc(m.court)}</small></td><td><b>${esc(m.category)}</b><small>${esc(m.phase)}</small><small>${esc(status(m,o))}</small></td><td>${name(m.sideA)}${lineup(m,"A",o)}</td><td>${marker(m,o)}</td><td>${name(m.sideB)}${lineup(m,"B",o)}</td><td class="loaded"><span class="checkbox">${terminal(m)&&!noPlay(m)?"✓":""}</span></td></tr>`).join("")}</tbody>${footer}</table>`;
}
function printLandscapeDocument(event:PrintEvent,o:Options):string {
  const matches=event.matches.filter(m=>(!o.date||m.day===o.date)&&(o.kind!=="court"||!o.court||m.court===o.court));
  const days=event.days.filter(d=>!o.date||d===o.date);
  const pages:{day:string;subtitle:string;content:string}[]=[];
  for(const day of days){
    const rows=matches.filter(m=>m.day===day);
    if(!rows.length)continue;
    // At most four court columns, preserve configured court labels and empty cells.
    for(const courts of chunk(event.courts,4)){
      const section=rows.filter(m=>courts.includes(m.court));
      if(!section.length)continue;
      const times=[...new Set(section.map(m=>m.startAt))];
      for(const group of chunk(times,section.some(m=>m.sideA.length>60||m.sideB.length>60)?4:6)) pages.push({day,subtitle:courts.join(" · "),content:scheduleTable(section,courts,group,o)});
    }
  }
  const title=o.kind==="schedule"?tr(o,"Cronograma de partidos","Match schedule"):o.kind==="court"?tr(o,"Planilla de cancha","Court sheet"):tr(o,"Planilla de organización","Organization score sheet");
  // Origin comes from the app itself, never from a snapshot or participant.
  const origin=new URL(o.origin).origin;
  const logoSrc=o.logoSrc ?? origin+"/huau-logo.png";
  const fontSrc=o.fontSrc ?? origin+"/fonts/montserrat-variable.ttf";
  const generated=o.generatedAt.toLocaleString(o.locale==="es"?"es-UY":"en-GB");
  const alert=[o.qa?tr(o,"DATOS DE PRUEBA","TEST DATA"):"",o.dirty?tr(o,"COPIA LOCAL · CAMBIOS SIN PUBLICAR","LOCAL COPY · UNPUBLISHED CHANGES"):"",...event.warnings].filter(Boolean).join(" · ");
  return `<!doctype html><html lang="${o.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · ${esc(event.name)}</title><style>
@font-face{font-family:Montserrat;src:url("${esc(fontSrc)}") format("truetype");font-weight:100 900;font-display:swap}
@page{size:A4 ${o.kind==="schedule"?"landscape":"portrait"};margin:8mm}
*{box-sizing:border-box}body{margin:0;background:#e7e7e7;color:#181818;font-family:Montserrat,Arial,sans-serif;font-size:9pt;line-height:1.2}small{display:block;font-size:7.2pt;line-height:1.25}b,strong{font-weight:750}h1{font-size:20pt;margin:3mm 0 1mm;font-weight:850;letter-spacing:-.03em}p{margin:1mm 0}button{font:inherit;padding:12px 18px;background:#111;color:#fff;border-radius:8px;border:0;cursor:pointer}header.preview{padding:15px;text-align:center;position:sticky;top:0;background:white;z-index:2;border-bottom:1px solid #ddd}.sheet{background:white;margin:10mm auto;padding:8mm;width:${o.kind==="schedule"?"297mm":"210mm"};min-height:${o.kind==="schedule"?"210mm":"297mm"};overflow-wrap:anywhere;display:flex;flex-direction:column;gap:2mm}.band{background:#20242a;color:white;padding:2mm 4mm;display:flex;align-items:center;justify-content:space-between;gap:4mm;min-height:10mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}.band img{width:25mm;height:7mm;object-fit:contain;object-position:left center;filter:brightness(0) invert(1)}.band span{font-size:8pt;font-weight:700;text-transform:uppercase}.sub{font-size:9pt;font-weight:700}.warning{border:1px solid #333;padding:2mm;font-size:8pt;font-weight:700}.foot{margin-top:auto;border-top:1px solid #bbb;padding-top:2mm;font-size:7pt;color:#333;display:flex;justify-content:space-between;gap:4mm}.code{font-family:Montserrat,Arial,sans-serif;font-size:6.6pt;font-weight:800;letter-spacing:-.025em}.state{font-weight:750}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{border:1px solid #aaa;padding:1.5mm;text-align:left;vertical-align:top}thead{display:table-header-group}thead th{background:#ddd;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-size:8pt;font-weight:800}tr{break-inside:avoid;page-break-inside:avoid}.schedule .time-col{width:17mm}.schedule tbody th{font-size:9pt;background:#eee;-webkit-print-color-adjust:exact;print-color-adjust:exact}.slot{font-size:8pt;padding:1mm 0;break-inside:avoid}.slot .code{display:block}.slot+.slot{border-top:1px dashed #555;margin-top:1mm}.slot small{display:inline;font-size:6.8pt}.slot>small{display:block}.slot>div{font-size:7.7pt}.court-card{border:1px solid #777;break-inside:avoid;page-break-inside:avoid;margin:1mm 0;padding:3mm;min-height:65mm;display:flex;flex-direction:column;justify-content:space-between}.court-top{display:flex;align-items:baseline;flex-wrap:wrap;gap:1mm 3mm;border-bottom:1px solid #ddd;padding-bottom:2mm}.court-top>span{font-weight:800}.court-body{display:grid;grid-template-columns:minmax(0,1fr) 59mm minmax(0,1fr);gap:3mm;align-items:center;text-align:center;margin:3mm 0}.side strong{display:block;font-size:11pt}.side small{margin-bottom:1mm}.marker{display:grid;gap:1mm}.scoreline{display:flex;justify-content:center;align-items:center;gap:1mm}.score{border:1px solid #555;display:grid;place-items:center;min-width:6mm;min-height:7mm;flex:1;max-width:18mm;font-size:10pt;font-weight:800;background:white}.court-card .score{min-height:13mm;max-width:23mm;font-size:17pt}.court-card .scoreline small{font-size:8pt}.signatures{display:grid;grid-template-columns:1fr 1fr;gap:10mm;color:#222;font-size:8pt}.signatures div{display:flex;gap:2mm;align-items:end;white-space:nowrap}.signatures span{display:block;border-bottom:1px solid #555;flex:1;height:8mm}.lineup{font-size:7.5pt;margin-top:2mm}.write-line{display:block;border-bottom:1px dotted #555;height:6mm}.desk td{font-size:7.7pt;vertical-align:middle}.desk td small{font-size:6.7pt}.desk th.loaded{writing-mode:vertical-rl;text-orientation:mixed;font-size:7pt}.desk td.loaded{text-align:center}.checkbox{display:inline-grid;border:1px solid #777;width:4mm;height:4mm;place-items:center;font-size:9pt}.desk .scoreline small{font-size:6pt}.desk .score{font-size:9pt;min-height:8mm}.desk .scoreline{min-width:0}.desk td.code{font-size:6.5pt;white-space:nowrap}
@media print{html,body{background:white!important;margin:0;padding:0}header.preview{display:none!important}.sheet{width:auto;min-height:0;margin:0;padding:0;break-after:page;page-break-after:always;display:block}.sheet:last-child{break-after:auto;page-break-after:auto}.foot{margin-top:4mm}.band{break-after:avoid}.sheet h1{break-after:avoid}.court-card{margin:2mm 0}}
</style></head><body><header class="preview"><button id="huau-print-action">${tr(o,"Imprimir / Guardar como PDF","Print / Save as PDF")}</button><p>${tr(o,"A4 · elegí Guardar como PDF en el diálogo de impresión. Desactivá encabezados y pies del navegador.","A4 · choose Save as PDF in the print dialog. Disable browser headers and footers.")}</p></header>${pages.map((p,i)=>`<section class="sheet"><div class="band"><img src="${esc(logoSrc)}" alt="HUAU"><span>${esc(event.name)}</span><span>${i+1}/${pages.length}</span></div><h1>${title}</h1><p class="sub">${esc(dayLabel(p.day,o))} · ${esc(p.subtitle)}</p>${alert?`<p class="warning">${esc(alert)}</p>`:""}<p>${o.kind==="desk"?tr(o,"Verificá el código, cargá el marcador en HUAU y marcá Cargado.","Verify the code, enter the score in HUAU and tick Saved."):o.kind==="court"?tr(o,"Anotá el marcador por set y una firma por lado.","Enter each set score and one signature per side."):tr(o,"Horas de inicio previstas · cruces sujetos al avance de la competencia.","Planned start times · matchups depend on competition progress.")}</p>${p.content}<footer class="foot"><span>${esc(event.venue)} · ${tr(o,"Revisión publicada","Published revision")} ${esc(o.revision)} · ${esc(generated)}</span><span>${tr(o,"Mismo código en cancha, mesa y resultados.","Same code on court, desk and result cards.")}</span></footer></section>`).join("")}</body></html>`;
}

/**
 * Portrait sheets are paginated by the print engine, not by a fixed match
 * count. A repeatable table header/footer keeps each physical page identified,
 * while an indivisible row expands for doubles, long names or best-of-three.
 */
function printPortraitDocument(event:PrintEvent,o:Options):string {
  const matches=event.matches.filter(m=>(!o.date||m.day===o.date)&&(o.kind!=="court"||!o.court||m.court===o.court));
  const days=event.days.filter(d=>!o.date||d===o.date);
  const title=o.kind==="court"?tr(o,"Planilla de cancha","Court sheet"):tr(o,"Planilla de organización","Organization score sheet");
  const origin=new URL(o.origin).origin;
  const logoSrc=o.logoSrc??origin+"/huau-logo.png";
  const fontSrc=o.fontSrc??origin+"/fonts/montserrat-variable.ttf";
  const generated=o.generatedAt.toLocaleString(o.locale==="es"?"es-UY":"en-GB");
  const alert=[o.qa?tr(o,"DATOS DE PRUEBA","TEST DATA"):"",o.dirty?tr(o,"COPIA LOCAL · CAMBIOS SIN PUBLICAR","LOCAL COPY · UNPUBLISHED CHANGES"):"",...event.warnings].filter(Boolean).join(" · ");
  const instruction=o.kind==="court"?tr(o,"Anotá el marcador por set y una firma por lado.","Enter each set score and one signature per side."):tr(o,"Verificá el código, cargá el marcador en HUAU y marcá Cargado.","Verify the code, enter the score in HUAU and tick Saved.");
  const head=(day:string,subtitle:string,columns:number)=>`<tr class="page-heading"><td colspan="${columns}"><div class="band"><img src="${esc(logoSrc)}" alt="HUAU"><span>${esc(event.name)}</span></div><h1>${title}</h1><p class="sub">${esc(dayLabel(day,o))} · ${esc(subtitle)}</p>${alert?`<p class="warning">${esc(alert)}</p>`:""}<p class="instruction">${instruction}</p></td></tr>`;
  const foot=(columns:number)=>`<tfoot><tr class="page-footer"><td colspan="${columns}"><footer class="foot"><span>${esc(event.venue)} · ${tr(o,"Revisión publicada","Published revision")} ${esc(o.revision)} · ${esc(generated)}</span><span>${tr(o,"Mismo código en cancha, mesa y resultados.","Same code on court, desk and result cards.")}</span></footer></td></tr></tfoot>`;
  const sections:string[]=[];
  for(const day of days) {
    const rows=matches.filter(m=>m.day===day);
    if(o.kind==="court") {
      for(const court of event.courts) {
        const section=rows.filter(m=>m.court===court);
        if(!section.length)continue;
        sections.push(`<section class="sheet"><table class="court-pages"><thead>${head(day,court,1)}</thead><tbody>${section.map(m=>`<tr class="match-row"><td>${courtCard(m,o)}</td></tr>`).join("")}</tbody>${foot(1)}</table></section>`);
      }
    } else if(rows.length) {
      sections.push(`<section class="sheet">${deskTable(rows,o,head(day,tr(o,"Por hora de inicio","By start time"),7),foot(7))}</section>`);
    }
  }
  return `<!doctype html><html lang="${o.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · ${esc(event.name)}</title><style>
@font-face{font-family:Montserrat;src:url("${esc(fontSrc)}") format("truetype");font-weight:100 900;font-display:swap}
@page{size:A4 portrait;margin:8mm}
*{box-sizing:border-box}
body{margin:0;background:#e7e7e7;color:#181818;font-family:Montserrat,Arial,sans-serif;font-size:9pt;line-height:1.2}
small{display:block;font-size:7pt;line-height:1.2}
b,strong{font-weight:750}
h1{font-size:16pt;line-height:1.15;margin:1.6mm 0 .8mm;font-weight:850;letter-spacing:-.025em}
p{margin:.6mm 0}
button{font:inherit;padding:12px 18px;background:#111;color:white;border-radius:8px;border:0;cursor:pointer}
header.preview{padding:15px;text-align:center;position:sticky;top:0;background:white;z-index:2;border-bottom:1px solid #ddd}
.sheet{background:white;margin:10mm auto;padding:8mm;width:210mm;overflow-wrap:anywhere}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{display:table-header-group;break-inside:avoid;page-break-inside:avoid}
tfoot{display:table-footer-group;break-inside:avoid;page-break-inside:avoid}
tr{break-inside:avoid;page-break-inside:avoid}
.page-heading>td,.page-footer>td{border:0!important;padding:0!important;height:auto!important;vertical-align:top!important}
.band{background:#20242a;color:white;padding:1.5mm 3mm;display:flex;align-items:center;justify-content:space-between;gap:3mm;min-height:9mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.band img{width:25mm;height:6mm;object-fit:contain;object-position:left center;filter:brightness(0) invert(1)}
.band span{font-size:8pt;font-weight:700;text-transform:uppercase}
.sub{font-size:9pt;font-weight:750}
.instruction{font-size:8pt;margin:1mm 0 1.8mm}
.warning{border:1px solid #555;padding:1mm;font-size:7.5pt;font-weight:700}
.foot{border-top:1px solid #bbb;padding:1.5mm 0 0;margin-top:1.5mm;font-size:7pt;color:#333;display:flex;justify-content:space-between;gap:3mm}
.code{font-size:7pt;font-weight:800;letter-spacing:-.025em}.state{font-weight:750}
.court-pages{border-collapse:separate;border-spacing:0}
.court-pages .match-row>td{padding:0 0 1.2mm;border:0}
.court-card{border:1px solid #777;break-inside:avoid;page-break-inside:avoid;padding:2mm;min-height:36mm;display:flex;flex-direction:column;justify-content:space-between}
.court-top{display:flex;align-items:baseline;flex-wrap:wrap;gap:.6mm 2mm;border-bottom:1px solid #ddd;padding-bottom:1mm}
.court-top>span{font-weight:800}.court-top small{display:inline;font-size:7.4pt}.court-top .code{font-size:7.5pt;white-space:nowrap}
.court-body{display:grid;grid-template-columns:minmax(0,1fr) 48mm minmax(0,1fr);gap:2mm;align-items:center;text-align:center;margin:1.5mm 0}
.side strong{display:block;font-size:10pt;line-height:1.17}.side small{margin-bottom:.4mm;font-size:7pt}
.marker{display:grid;gap:.7mm;min-width:0}.scoreline{display:flex;justify-content:center;align-items:center;gap:.8mm;min-width:0}
.score{border:1px solid #555;display:grid;place-items:center;min-width:8mm;min-height:9.5mm;flex:1;max-width:15mm;font-size:10pt;font-weight:800;background:white}
.court-card .score{min-height:11mm;max-width:19mm;font-size:16pt}.court-card .scoreline small{font-size:7pt}
.signatures{display:grid;grid-template-columns:1fr 1fr;gap:7mm;color:#222;font-size:7.8pt}
.signatures div{display:flex;gap:1.5mm;align-items:end;white-space:nowrap}
.signatures span{display:block;border-bottom:1px solid #555;flex:1;height:5.5mm}
.lineup{font-size:7.5pt;margin-top:1mm;line-height:1.15}.write-line{display:block;border-bottom:1px dotted #555;height:4.5mm}
.desk th,.desk td{border:1px solid #aaa;padding:1mm;text-align:left;vertical-align:middle}
.desk thead th{background:#ddd;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-size:7.5pt;font-weight:800}
.desk tbody td{font-size:8.5pt;line-height:1.17;height:16mm}
.desk tbody td small{font-size:7pt}.desk tbody td small:empty{display:none}
.desk th.loaded{writing-mode:vertical-rl;text-orientation:mixed;font-size:7pt}
.desk td.loaded{text-align:center}.checkbox{display:inline-grid;border:1px solid #777;width:5mm;height:5mm;place-items:center;font-size:9pt}
.desk .score{min-height:10.5mm;font-size:11pt}.desk .scoreline small{font-size:6.5pt}.desk td.code{font-size:7.5pt;white-space:nowrap}
@media print{html,body{background:white!important;margin:0;padding:0}header.preview{display:none!important}.sheet{width:auto;min-height:0;margin:0;padding:0;break-after:page;page-break-after:always}.sheet:last-child{break-after:auto;page-break-after:auto}}
</style></head><body><header class="preview"><button id="huau-print-action">${tr(o,"Imprimir / Guardar como PDF","Print / Save as PDF")}</button><p>${tr(o,"A4 · elegí Guardar como PDF en el diálogo de impresión. Desactivá encabezados y pies del navegador.","A4 · choose Save as PDF in the print dialog. Disable browser headers and footers.")}</p></header>${sections.join("")}</body></html>`;
}

export function printDocument(event:PrintEvent,o:Options):string {
  // Keep the established landscape layout unchanged.
  return o.kind==="schedule"?printLandscapeDocument(event,o):printPortraitDocument(event,o);
}

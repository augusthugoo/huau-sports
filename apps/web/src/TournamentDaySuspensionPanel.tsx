import { useState, type FormEvent } from "react";
import type { Locale } from "./i18n";
import { applyDaySuspension, previewDaySuspension, type DaySuspensionPreview, type TournamentDayReformSnapshot } from "./TournamentDayReformEngine";

type Mutate = (fn: (snapshot: TournamentDayReformSnapshot) => void, message?: string, kind?: "structure" | "live" | "neutral") => Promise<void>;
const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;

const messages: Record<string, [string,string]> = {
  SUSPENSION_CONFIRM_STOPPED_AND_RESULTS: ["Confirmá que se detuvo todo el juego y se cargaron los resultados anteriores.","Confirm all play stopped and prior results were recorded."],
  SUSPENSION_PLAN_NOT_GENERATED: ["El plan operativo cambió. No hay un cronograma vigente para suspender.","The operational plan changed. No current schedule can be suspended."],
  SUSPENSION_TEAM_UNSUPPORTED: ["Esta operación todavía no está disponible para torneos con series por equipos.","This operation does not yet support team encounters."],
  SUSPENSION_IN_PROGRESS: ["Hay un partido en curso. No se puede alterar su horario desde esta operación.","A match is in progress. This operation cannot change its time."],
  SUSPENSION_EARLIER_RESULT_MISSING: ["Faltan resultados de partidos programados antes de la suspensión. Verificá cuáles se jugaron; no se reprograman automáticamente.","Earlier scheduled matches are missing results. Verify which were played; they are not automatically moved."],
  SUSPENSION_COMPLETED_AFTER_STOP: ["Hay un resultado posterior a la hora de suspensión indicada. Revisá la hora real de detención.","There is a result after the stated stop time. Check the actual suspension time."],
  SUSPENSION_UNRECOGNIZED_OR_DUPLICATE_ROW: ["Hay una fila no reconocida o duplicada; se conserva todo el cronograma.","A row is unrecognized or duplicated; the entire schedule is preserved."],
  SUSPENSION_SCHEDULE_INCOMPLETE: ["El cronograma está incompleto. No se aplicará ningún cambio.","The schedule is incomplete. No changes will be applied."],
  SUSPENSION_TIMEZONE_OR_DATE_MISMATCH: ["Revisá fecha y zona horaria de la computadora. Deben coincidir con el torneo.","Check the computer date and time zone. They must match the event."],
  SUSPENSION_UNAFFECTED_LOCK_INSIDE_REST_WINDOW: ["Una fila no afectada invade el intervalo seguro de reinicio. Podés previsualizar todos los pendientes del día, sin alterar fechas posteriores.","An unaffected row is inside the safe restart window. You can preview all remaining matches on the same day, preserving later dates."],
  SUSPENSION_INVALID_TIME: ["Ingresá horas válidas del mismo día; el reinicio debe ser posterior a la suspensión.","Enter valid times on the same day; restart must follow the stop."],
  SUSPENSION_NO_AFFECTED_MATCHES: ["No hay partidos pendientes en el alcance seleccionado.","No pending matches in the selected scope."],
  SUSPENSION_RESTART_NEXT_DAY_REQUIRED: ["El reinicio seguro queda fuera de la ventana elegida. Elegí otra fecha prevista o una ventana válida.","The safe restart lies outside the selected window. Pick another planned date or a valid window."],
  SUSPENSION_CROSS_DAY_SCOPE: ["Para trasladar a otro día, elegí todos los pendientes restantes de la fecha suspendida y una fecha posterior.","For a later day, choose all remaining pending matches on the suspended date and a later date."],
  SUSPENSION_DESTINATION_WINDOW_INVALID: ["La fecha de destino requiere ventana horaria válida dentro de su plan y canchas habilitadas explícitas.","The destination needs a valid time window inside its plan and explicit available courts."],
  SUSPENSION_DESTINATION_DAY_NOT_PLANNED: ["La fecha de destino no existe en el cronograma ni en el plan operativo.","The destination date is not in the schedule or operational plan."],
  SUSPENSION_DESTINATION_COURT_CONFLICT: ["Las canchas elegidas son incompatibles con restricciones de algún partido.","The selected courts conflict with a match's existing restrictions."],
  SUSPENSION_POLICY_SEQUENCE_CONFLICT: ["La reprogramación rompería el orden de fases/rondas de un partido conservado.","The reschedule would break the phase or round order of a preserved match."],
  SUSPENSION_PREVIEW_STALE: ["Cambió la jornada desde la previsualización. Volvé a calcular.","The event changed since preview. Recalculate."],
  SUSPENSION_PLAN_CONFLICT: ["El plan no cabe respetando los partidos conservados. No se aplica. Podés ampliar explícitamente a los pendientes del día.","The plan cannot fit while preserving fixed matches. It cannot be applied. You may explicitly include all remaining matches on that day."],
  SUSPENSION_AFFECTED_LOCKED: ["Un partido afectado está bloqueado. No se moverá sin desbloqueo explícito.","An affected match is locked. It will not be moved without an explicit unlock."],
};

function conflictText(locale: Locale, conflict: string) {
  const key = conflict.split(":")[0]!;
  const pair = messages[key];
  if (!pair) return conflict;
  const detail = conflict.slice(key.length + 1).trim();
  return tr(locale,pair[0],pair[1]) + (detail ? ` · ${detail}` : "");
}

export function TournamentDaySuspensionPanel({ locale, snapshot, mutate, onDownloadBackup }: {
  locale: Locale;
  snapshot: TournamentDayReformSnapshot;
  mutate: Mutate;
  onDownloadBackup: () => void;
}) {
  const [crossDay,setCrossDay] = useState(false);
  const [preview, setPreview] = useState<DaySuspensionPreview | null>(null);
  const [backedUp, setBackedUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const time = (value: number) => value > 0
    ? new Date(value * 1000).toLocaleString(locale === "es" ? "es-UY" : "en-US", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    : "—";
  const stale = !!preview && preview.source !== JSON.stringify(snapshot);
  const calculate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBackedUp(false);
    const form = new FormData(event.currentTarget);
    setPreview(previewDaySuspension(snapshot,{
      date: String(form.get("suspensionDate") ?? ""),
      stoppedAt: String(form.get("suspensionStop") ?? ""),
      resumeAt: String(form.get("suspensionRestart") ?? ""),
      ...(crossDay ? {resumeDate:String(form.get("suspensionDestination") ?? ""),
        resumeEnd:String(form.get("suspensionDestinationEnd") ?? ""),
        targetCourts:form.getAll("suspensionCourt").map(Number)} : {}),
      scope: form.get("suspensionScope") === "remaining_day" ? "remaining_day" : "overlap",
      confirmedStopped: form.get("confirmedStopped") === "on",
    }));
  };
  const apply = async () => {
    if (!preview?.canApply || stale || !backedUp || busy) return;
    if (!window.confirm(tr(locale,
      `¿Aplicar este cambio local de ${preview.moves.length} partido(s)? Se conservan los resultados. No se publica automáticamente.`,
      `Apply this local change to ${preview.moves.length} match(es)? Results are preserved. Nothing is published automatically.`,
    ))) return;
    setBusy(true);
    try {
      await mutate(next=>applyDaySuspension(next,preview),tr(locale,"Suspensión aplicada localmente. Revisá y publicá el cronograma cuando corresponda.","Suspension applied locally. Review and publish the schedule when appropriate."));
      setPreview(null);setBackedUp(false);
    } finally { setBusy(false); }
  };
  return <article className="panel td-schedule-constraints">
    <div className="panel-title"><div>
      <div className="eyebrow">{tr(locale,"CONTINGENCIA · SIN PUBLICAR","CONTINGENCY · UNPUBLISHED")}</div>
      <h2>{tr(locale,"Suspensión de la jornada","Event suspension")}</h2>
    </div></div>
    <p className="muted">{tr(locale,
      "Para una detención general de todas las canchas en torneos Standard. Reinicio en el día o traslado de los pendientes a otra fecha ya prevista, conservando su cronograma. No usar para impuntualidad ni series por equipos.",
      "For a general stop of all courts in Standard tournaments. Restart on the same day or carry pending matches to another planned date while preserving its schedule. Not for lateness or team encounters.",
    )}</p>
    <form className="td-inline-form td-inline-dense" onSubmit={calculate} onChange={()=>{setPreview(null);setBackedUp(false);}}>
      <label><span>{tr(locale,"Fecha","Date")}</span><input name="suspensionDate" type="date" required/></label>
      <label><span>{tr(locale,"Hora en que se detuvo todo el juego","All play stopped at")}</span><input name="suspensionStop" type="time" required/></label>
      <label className="check"><input type="checkbox" checked={crossDay} onChange={e=>setCrossDay(e.target.checked)}/><span>{tr(locale,"Trasladar a otra fecha prevista","Carry over to another planned date")}</span></label>
      {crossDay ? <>
        <label><span>{tr(locale,"Fecha de destino","Destination date")}</span><input name="suspensionDestination" type="date" required/></label>
        <label><span>{tr(locale,"Fin de ventana de destino","Destination window end")}</span><input name="suspensionDestinationEnd" type="time" required/></label>
        <fieldset><legend>{tr(locale,"Canchas permitidas para partidos trasladados","Courts allowed for moved matches")}</legend>{Array.from({length:Math.max(1,Number(snapshot.workspace.core.tournament.courtCount ?? 1))},(_,i)=><label className="check" key={i}><input type="checkbox" name="suspensionCourt" value={i+1}/><span>{i+1}</span></label>)}</fieldset>
      </> : null}
      <label><span>{tr(locale,"Reinicio no antes de","Restart no earlier than")}</span><input name="suspensionRestart" type="time" required/></label>
      <label><span>{tr(locale,"Alcance","Scope")}</span><select name="suspensionScope" key={String(crossDay)} defaultValue={crossDay?"remaining_day":"overlap"}>
        {!crossDay ? <option value="overlap">{tr(locale,"Sólo pendientes durante la suspensión","Only pending during suspension")}</option> : null}
        <option value="remaining_day">{tr(locale,"Todos los pendientes restantes de este día","All remaining pending matches that day")}</option>
      </select></label>
      <label className="check"><input type="checkbox" name="confirmedStopped" required/><span>{tr(locale,"Todo el juego se detuvo a la hora indicada. No hay partidos en curso y los ya disputados quedaron con resultado cargado.","All play stopped at the stated time. No matches are in progress, and played results are recorded.")}</span></label>
      <button type="submit" className="light small" disabled={busy}>{tr(locale,"Previsualizar sin cambiar nada","Preview without changing anything")}</button>
    </form>
    {preview ? <div className="td-stack" aria-live="polite">
      {stale ? <strong className="warning-line">{conflictText(locale,"SUSPENSION_PREVIEW_STALE")}</strong> : null}
      {preview.conflicts.map((conflict,index)=><p className="warning-line" key={index}>{conflictText(locale,conflict)}</p>)}
      {preview.canApply ? <>
        <p>{tr(locale,"Partidos afectados","Affected matches")}: {preview.affectedCount} · {tr(locale,"Movidos","Moved")}: {preview.moves.length} · {tr(locale,"Filas conservadas","Preserved rows")}: {preview.frozenCount} · {tr(locale,"Reinicio seguro","Safe restart")}: {time(preview.earliestResume)}</p>
        <ul>{preview.moves.map(move=><li key={move.rowId}><b>{move.category}</b> · {move.name}: {move.oldCourt} {time(move.oldStartAt)}–{time(move.oldEndAt)} → {move.court} {time(move.startAt)}–{time(move.endAt)}</li>)}</ul>
        <button className="ghost small" type="button" disabled={stale || busy} onClick={onDownloadBackup}>{tr(locale,"Descargar respaldo local antes de aplicar","Download local backup before applying")}</button>
        <label className="check"><input type="checkbox" checked={backedUp} disabled={stale||busy} onChange={e=>setBackedUp(e.target.checked)}/><span>{tr(locale,"Confirmo que guardé el respaldo y revisé todos los cambios.","I confirm I saved the backup and reviewed all changes.")}</span></label>
        <button className="light small" type="button" disabled={stale||!backedUp||busy} onClick={()=>void apply()}>{tr(locale,"Aplicar sólo estos cambios localmente","Apply only these changes locally")}</button>
      </> : null}
    </div> : null}
  </article>;
}

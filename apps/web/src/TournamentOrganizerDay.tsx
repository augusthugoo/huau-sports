import { TournamentDayPrint } from "./TournamentDayPrint";
import { AdminActionNotice } from "./AdminActionNotice";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { TeamResultPlayerFields } from "./TeamResultPlayerFields";
import { teamResultParticipantsFromForm } from "./TeamResultParticipants";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Locale } from "./i18n";
import type { TournamentDaySnapshot } from "./TournamentDayEngine";
import { cloneDay } from "./TournamentDayEngine";
import { applyOrganizerResultOperations, organizerResultKey, type OrganizerResultOperation } from "./TournamentOrganizerDayOps";
import { buildOrganizerDeskRows, deskTime, organizerDeskWaves, organizerPublicationKeys, organizerRecoveryMode, searchOrganizerDesk, type OrganizerDeskRow } from "./OrganizerResultDesk";
import { noticeContent } from "./ActionNoticeModel";
import "./TournamentDayIntegral.css";
import { initializeReformSnapshot, type TournamentDayReformSnapshot } from "./TournamentDayReformEngine";
import { loadTournamentDaySession, saveTournamentDaySession, type TournamentDaySession } from "./TournamentDayStorage";
import { EpicTournamentDayTV } from "./TournamentDayEpicPanels";
import "./TournamentDay.css";
import "./TournamentDayEpic.css";
import "./TournamentOrganizerDay.css";

type Tab = "participants" | "groups" | "schedule" | "results";
type OrganizerSession = TournamentDaySession<TournamentDaySnapshot> & { baseSnapshot?: TournamentDaySnapshot; pendingOps?: OrganizerResultOperation[]; pendingPublicKeys?: string[] };
type PublishResponse = { ok: true; revision: number; publishedAt: number };
type DayState = { ok: true; userId: string; publishedRevision: number; hasPublishedSnapshot: boolean; publishedAt: number | null };
type DayBootstrap = { ok: true; snapshot: TournamentDaySnapshot; publishedRevision: number; finalizedAt: number | null; syncStatus: "idle" | "syncing" | "synced" | "failed"; syncError: string | null };
const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
const text = (x: unknown, fallback = "") => x === null || x === undefined ? fallback : String(x);
const num = (x: unknown) => Number(x ?? 0) || 0;
const rows = (x: unknown) => Array.isArray(x) ? x as any[] : [];
const hour = (value: number, locale: Locale) => value ? new Date(value * 1000).toLocaleTimeString(locale === "es" ? "es-UY" : "en-US", { hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const localDayKey = (value: number) => { const d = new Date(value * 1000); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const payload = await response.json() as T & { code?: string };
  if (!response.ok) throw new Error(payload.code ?? `HTTP_${response.status}`);
  return payload;
}

/** Scoped organizer console; each result is local until an explicit publish. */
export function TournamentOrganizerDay({ locale, tournamentId }: { locale: Locale; tournamentId: string }) {
  const tvOnly = new URLSearchParams(window.location.search).get("view") === "tv";
  const [tab, setTab] = useState<Tab>("results");
  const [session, setSession] = useState<OrganizerSession | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [empty, setEmpty] = useState(false);
  const [conflict,setConflict]=useState(false);
  const [mode, setMode] = useState<"grid" | "list">("grid");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [search, setSearch] = useState("");
  const [refreshIndex, setRefreshIndex] = useState(0);

  useEffect(() => {
    let active = true;
    setBusy(true); setError(""); setNotice(""); setEmpty(false); setConflict(false); setSession(null);
    const run = async () => {
      // Recheck scoped permission before reading cached data. Revoked assignments fail closed.
      const prefix = `/api/organizer/tournaments/${encodeURIComponent(tournamentId)}`;
      const state = await api<DayState>(`${prefix}/day-state`);
      if (!active) return;
      if (!state.hasPublishedSnapshot) { setEmpty(true); return; }
      const storageKey = `organizer:${state.userId}:${tournamentId}`;
      const cached = await loadTournamentDaySession<TournamentDaySnapshot>(storageKey);
      if (!active) return;
      const recoveryMode=organizerRecoveryMode(cached,state.publishedRevision);
      if(cached && recoveryMode!=="remote"){
        setSession(cached as OrganizerSession);
        if(recoveryMode==="conflict")setConflict(true);
        return;
      }
      const remote = await api<DayBootstrap>(`${prefix}/day-bootstrap`);
      if (!active) return;
      const next: OrganizerSession = {
        schemaVersion: 1,
        storageKey,
        tournamentId,
        source: "organizer",
        dirty: false,
        updatedAt: Date.now(),
        publishedRevision: remote.publishedRevision,
        finalizedAt: remote.finalizedAt,
        syncStatus: remote.syncStatus,
        syncError: remote.syncError,
        snapshot: remote.snapshot,
        baseSnapshot: remote.snapshot,
        pendingOps: [],
      };
      await saveTournamentDaySession(next);
      if (active) {setSession(next);if(cached)setNotice(tr(locale,"Último respaldo recuperado automáticamente; no había cambios locales pendientes.","Latest backup recovered automatically; there were no pending local changes."));}
    };
    void run().catch((e: unknown) => {
      if (active) setError(e instanceof Error ? e.message : "ORGANIZER_DAY_LOAD_FAILED");
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [tournamentId, refreshIndex]);

  const prefix = `/api/organizer/tournaments/${encodeURIComponent(tournamentId)}`;
  const persist = async (next: OrganizerSession) => {
    await saveTournamentDaySession(next);
    setSession(next);
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(`organizer-day:${next.storageKey}`);
      channel.postMessage({ type: "update", storageKey: next.storageKey });
      channel.close();
    }
  };
  // TV in another tab follows local result changes, without D1 reads per result.
  useEffect(() => {
    if (!session?.storageKey || typeof BroadcastChannel === "undefined") return;
    const key = session.storageKey;
    const channel = new BroadcastChannel(`organizer-day:${key}`);
    channel.onmessage = () => {
      void loadTournamentDaySession<TournamentDaySnapshot>(key).then((local) => {
        if (local && local.updatedAt >= (session.updatedAt ?? 0)) setSession(local as OrganizerSession);
      });
    };
    return () => channel.close();
  }, [session?.storageKey, session?.updatedAt]);

  const submitResult = async (op: OrganizerResultOperation) => {
    if (!session || busyRef.current || conflict) return;
    busyRef.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const ops = [...(session.pendingOps ?? [])];
      const index = ops.findIndex((o) => organizerResultKey(o) === organizerResultKey(op));
      if (index >= 0) ops[index] = op;
      else ops.push(op);
      // Ordinary new results are O(1) replay; editing an unpublished result rebuilds from the base.
      const nextSnapshot = index >= 0
        ? applyOrganizerResultOperations(session.baseSnapshot ?? session.snapshot, ops)
        : applyOrganizerResultOperations(session.snapshot, [op]);
      await persist({ ...session, snapshot: nextSnapshot, pendingOps: ops,
        baseSnapshot: session.baseSnapshot ?? cloneDay(session.snapshot), dirty: true, updatedAt: Date.now() });
      setNotice(tr(locale, "Resultado guardado en esta computadora. Publicá los resultados cuando termines.", "Result saved locally. Publish results when ready."));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "ORGANIZER_DAY_RESULT_FAILED"); }
    finally { busyRef.current = false; setBusy(false); }
  };

  const checkpoint = async (current: OrganizerSession): Promise<{ revision: number; next: OrganizerSession }> => {
    if (!current.dirty || !(current.pendingOps ?? []).length) return { revision: current.publishedRevision, next: current };
    const result = await api<PublishResponse>(`${prefix}/day-publish`, {
      method: "PUT", body: JSON.stringify({ basePublishedRevision: current.publishedRevision, operations: current.pendingOps }),
    });
    // Fetch the server's canonical result (including deterministic bracket generation).
    const remote = await api<DayBootstrap>(`${prefix}/day-bootstrap`);
    if (remote.publishedRevision !== result.revision) throw new Error("ORGANIZER_DAY_POST_PUBLISH_REVISION_CHANGED");
    const next: OrganizerSession = { ...current, snapshot: remote.snapshot, baseSnapshot: remote.snapshot,
      pendingOps: [], pendingPublicKeys: organizerPublicationKeys(current.pendingPublicKeys, (current.pendingOps ?? []).map(organizerResultKey)), dirty: false, updatedAt: Date.now(), publishedRevision: result.revision,
      finalizedAt: remote.finalizedAt, syncStatus: remote.syncStatus, syncError: remote.syncError };
    await persist(next);
    return { revision: result.revision, next };
  };
  const publish = async (withPublic: boolean) => {
    if (!session || busyRef.current || conflict) return;
    busyRef.current = true; setBusy(true); setError(""); setNotice("");
    try {
      const published = await checkpoint(session);
      if (withPublic) {
        await api(`${prefix}/day-public`, { method: "PUT", body: JSON.stringify({ basePublishedRevision: published.revision }) });
        await persist({ ...published.next, pendingPublicKeys: [], updatedAt: Date.now() });
      }
      setNotice(withPublic
        ? tr(locale,"Resultados publicados en la web y respaldo guardado.","Public results published and backup saved.")
        : tr(locale,"Respaldo guardado. Esta acción no publica resultados en la web.","Backup saved. This action does not publish results to the public page."));
    } catch (cause) { const code=cause instanceof Error?cause.message:"ORGANIZER_DAY_PUBLISH_FAILED"; setError(code);
      if(["TOURNAMENT_DAY_PUBLISH_CONFLICT","ORGANIZER_DAY_POST_PUBLISH_REVISION_CHANGED"].includes(code))setConflict(true);
    }
    finally { setBusy(false); busyRef.current = false; }
  };
  const recover = async () => {
    if (busyRef.current) return;
    if (!window.confirm(tr(locale,"Se descartarán los resultados LOCALES sin respaldo para cargar el último respaldo. ¿Continuar?","Discard LOCAL results not backed up and load the latest backup?"))) return;
    busyRef.current=true; setBusy(true); setError(""); setNotice("");
    try {
      const state = await api<DayState>(`${prefix}/day-state`);
      const remote = await api<DayBootstrap>(`${prefix}/day-bootstrap`);
      const next: OrganizerSession = { schemaVersion: 1, storageKey: `organizer:${state.userId}:${tournamentId}`,
        tournamentId, source: "organizer", dirty: false, updatedAt: Date.now(), publishedRevision: remote.publishedRevision,
        finalizedAt: remote.finalizedAt, syncStatus: remote.syncStatus, syncError: remote.syncError,
        snapshot: remote.snapshot, baseSnapshot: remote.snapshot, pendingOps: [], pendingPublicKeys: session && session.publishedRevision===remote.publishedRevision ? session.pendingPublicKeys ?? [] : [] };
      await persist(next);
      setConflict(false); setNotice(tr(locale,"Último respaldo recuperado.","Latest backup recovered."));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "ORGANIZER_DAY_RECOVER_FAILED"); }
    finally { busyRef.current=false; setBusy(false); }
  };

  const snapshot = useMemo(() => session ? initializeReformSnapshot(structuredClone(session.snapshot) as TournamentDayReformSnapshot) : null, [session]);
  const resultDeskRows = useMemo(() => snapshot ? buildOrganizerDeskRows(snapshot) : [], [snapshot]);
  const pendingPublicationCount = organizerPublicationKeys(session?.pendingPublicKeys,(session?.pendingOps??[]).map(organizerResultKey)).length;
  const categories = rows(snapshot?.workspace.core.categories);
  const standardEntries = rows(snapshot?.workspace.standard.entries);
  const standardMatches = rows(snapshot?.workspace.standard.matches);
  const standardStandings = rows(snapshot?.workspace.standard.standings);
  const teamCategories = rows(snapshot?.team.categories);
  const scheduled = rows(snapshot?.workspace.schedule.schedule).filter((r) => num(r.startAt) > 0).sort((a,b) => num(a.startAt) - num(b.startAt) || text(a.courtLabel).localeCompare(text(b.courtLabel)));
  const selectedCategories = categories.filter((c) => !categoryFilter || text(c.id) === categoryFilter);
  const searchMatch = (value: unknown) => text(value).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  const byDay = useMemo(() => {
    const map = new Map<string, any[]>();
    for (const r of scheduled) { const key = localDayKey(num(r.startAt)); const list = map.get(key) ?? []; list.push(r); map.set(key,list); }
    return [...map.entries()];
  }, [snapshot]);

  if (busy && !session) return <section className="panel"><p>{tr(locale,"Comprobando acceso y recuperando jornada local…","Checking access and recovering local event…")}</p></section>;
  if (error && !session) return <section className="panel"><p role="alert" className="h3-error">{error === "FORBIDDEN" ? tr(locale,"No tenés permiso para operar esta jornada.","You don't have day permissions for this event.") : noticeContent(locale,"error",error).detail}</p><p className="muted">{tr(locale,"No se muestra una copia local sin verificar el permiso de esta cuenta.","Cached data is not displayed without verifying this account's permission.")}</p><button className="ghost" onClick={() => setRefreshIndex((n)=>n+1)}>{tr(locale,"Reintentar","Retry")}</button>{error==="ORGANIZER_DAY_REMOTE_REVISION_CHANGED" && <button className="light" onClick={() => void recover()}>{tr(locale,"Descartar cambios locales y recuperar checkpoint nuevo","Discard local changes and recover new checkpoint")}</button>}</section>;
  if (empty) return <section className="panel"><h3>{tr(locale,"Aún no hay respaldo","No backup published yet")}</h3><p>{tr(locale,"El administrador debe guardar el primer respaldo desde Día de torneo para habilitar la operación.","An administrator must publish the first Tournament Day checkpoint to enable local sporting views.")}</p><button className="ghost" onClick={() => setRefreshIndex((n)=>n+1)}>{tr(locale,"Volver a comprobar","Check again")}</button></section>;
  if (!snapshot || !session) return <section className="panel">{tr(locale,"Sin datos de jornada.","No event data.")}</section>;

  if (tvOnly && conflict) return <section className="panel" role="alert">{tr(locale,"La copia local no coincide con el respaldo actual. Consultá al operador antes de mostrar esta TV.","The local copy does not match the current backup. Check with the operator before displaying this TV.")}</section>;
  if (tvOnly) return <EpicTournamentDayTV snapshot={snapshot} locale={locale} />;

  const openTv = () => { const url = new URL(window.location.href); url.searchParams.set("view", "tv"); window.open(url.toString(), "_blank", "noopener,noreferrer"); };
  return <section className="organizer-day">
    <header className="organizer-day-header">
      <div><div className="eyebrow">TOURNAMENT DAY · LOCAL FIRST</div><h2>{tr(locale,"Operación deportiva","Sport operations")}</h2></div>
      <div className="organizer-day-header-actions"><span className="pill">{tr(locale,"Local · revisión","Local · revision")} {session.publishedRevision}</span><button className="light small" type="button" onClick={openTv}>{tr(locale,"Abrir TV","Open TV")}</button></div>
    </header>
      <AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={notice} onDismiss={()=>{setError("");setNotice("");}}/>
    {conflict&&<div className="panel organizer-desk-conflict" role="alert"><strong>{tr(locale,"Hay un respaldo más reciente","A newer backup exists")}</strong><p>{tr(locale,"Los marcadores locales guardados siguen visibles, pero no se pueden editar ni publicar. Anotá tus resultados pendientes antes de recuperar el respaldo más nuevo. Si no hay cambios locales pendientes, Buscar respaldo nuevo lo recupera sin perder datos.","Saved local scores remain visible, but cannot be edited or published. Write down pending results before recovering the newer backup. If no local changes are pending, Check for updates retrieves the new backup without data loss.")}</p><button type="button" className="ghost" disabled={busy} onClick={()=>setRefreshIndex(n=>n+1)}>{tr(locale,"Buscar respaldo nuevo","Check for updates")}</button> <button type="button" className="ghost" disabled={busy} onClick={()=>void recover()}>{tr(locale,"Recuperar respaldo","Recover backup")}</button></div>}
    <div className="organizer-day-publish-actions panel">
      <div className="organizer-day-publish-main">
        <div><strong role="status">{pendingPublicationCount} {tr(locale,"resultado(s) de este dispositivo por publicar","result(s) from this device to publish")}</strong>
          <p className="muted">{tr(locale,"Publicar también guarda un respaldo. Si solo guardaste un respaldo, la web aún puede estar desactualizada.","Publishing also saves a backup. If you only saved a backup, the public page may still be out of date.")}</p></div>
        <button className="light organizer-day-primary" disabled={busy||conflict} onClick={() => void publish(true)}>{tr(locale,"Publicar resultados en la web","Publish public results")}</button>
      </div>
      <details className="organizer-day-backup"><summary>{tr(locale,"Respaldo y recuperación","Backup and recovery")}</summary><div>
        <button className="ghost small" disabled={busy||conflict} onClick={() => void publish(false)}>{tr(locale,"Guardar respaldo sin publicar","Save backup only")}</button>
        <button className="ghost small" disabled={busy} onClick={() => void recover()}>{tr(locale,"Recuperar respaldo (descarta cambios locales)","Recover backup (discards local changes)")}</button>
        <button className="ghost small" disabled={busy} onClick={() => setRefreshIndex((n)=>n+1)}>{tr(locale,"Buscar respaldo nuevo","Check for updates")}</button>
      </div></details>
    </div>
    <div className="admin-module-strip" role="tablist" aria-label={tr(locale,"Vistas deportivas","Sport views")}>
      {(["participants","groups","schedule","results"] as const).map((key) => <button key={key} type="button" role="tab" aria-selected={tab===key} className={tab===key?"active":""} onClick={() => setTab(key)}>{key==="participants"?tr(locale,"Participantes","Participants"):key==="groups"?tr(locale,"Grupos y cuadros","Groups & brackets"):key==="schedule"?tr(locale,"Cronograma","Schedule"):tr(locale,"Resultados","Results")}</button>)}
    </div>
    {tab === "participants" && <div className="organizer-day-stack">
      <div className="organizer-day-tools"><label>{tr(locale,"Buscar nombre","Search name")}<input type="search" value={search} onChange={(e)=>setSearch(e.target.value)}/></label><label>{tr(locale,"Categoría","Category")}<select value={categoryFilter} onChange={(e)=>setCategoryFilter(e.target.value)}><option value="">{tr(locale,"Todas","All")}</option>{categories.map((c)=><option key={text(c.id)} value={text(c.id)}>{text(c.name)}</option>)}</select></label></div>
      {selectedCategories.map((cat) => { const entries = standardEntries.filter((e)=>text(e.categoryId)===text(cat.id) && searchMatch(e.displayName ?? e.members)); const team = teamCategories.find((t)=>text(t.id)===text(cat.id) || text(t.categoryId)===text(cat.id)); const teams = rows(team?.entries ?? team?.teams).filter((e)=>searchMatch(e.displayName ?? e.name)); return <article className="panel" key={text(cat.id)}><div className="panel-title"><h3>{text(cat.name)}</h3><span>{entries.length + teams.length}</span></div><div className="organizer-day-entry-list">{entries.map((e)=><div key={text(e.id)}><strong>{text(e.displayName, text(e.members))}</strong>{e.members && e.members !== e.displayName && <small>{text(e.members)}</small>}</div>)}{teams.map((e)=><div key={text(e.id)}><strong>{text(e.displayName ?? e.name)}</strong></div>)}{!entries.length && !teams.length && <p className="muted">{tr(locale,"Sin entradas registradas para este filtro.","No entries for this filter.")}</p>}</div></article>; })}
    </div>}
    {tab === "groups" && <div className="organizer-day-stack">
      {categories.map((cat) => { const standing = standardStandings.filter((r)=>text(r.categoryId)===text(cat.id)); const matches = standardMatches.filter((m)=>text(m.categoryId)===text(cat.id) && text(m.stage)!=="group"); const team = teamCategories.find((t)=>text(t.categoryId ?? t.id)===text(cat.id)); const teamStandings=rows(team?.standings); const teamMatches=rows(team?.encounters).filter((m)=>text(m.stage)!=="group"); return <article className="panel" key={text(cat.id)}><h3>{text(cat.name)}</h3>
        {!standing.length && !matches.length && !teamStandings.length && !teamMatches.length && <p className="muted">{tr(locale,"Aún no hay grupos ni cuadros generados.","No groups or brackets yet.")}</p>}
        <div className="organizer-day-standing-grid">{[...standing,...teamStandings].map((s,index)=><div className="organizer-day-standing" key={text(s.groupId,index.toString())+":"+index}><h4>{text(s.groupName,"Grupo")}</h4><div className="organizer-day-standing-head"><span>#</span><span>{tr(locale,"Jugador / pareja","Player / pair")}</span><span>PG</span><span>PP</span><span>Dif</span></div>{rows(s.rows).map((r,j)=><div className="organizer-day-standing-row" key={text(r.entryId ?? r.id,j.toString())}><span>{num(r.position)||j+1}</span><span>{text(r.name ?? r.entryName)}</span><span>{num(r.wins)}</span><span>{num(r.losses)}</span><span>{num(r.diff ?? r.pointDiff)}</span></div>)}</div>)}</div>
        {!!(matches.length+teamMatches.length) && <div className="organizer-day-bracket"><h4>{tr(locale,"Fase final","Final stage")}</h4>{[...matches,...teamMatches].map((m,i)=><div key={text(m.matchId ?? m.encounterId ?? m.id,i.toString())}><small>{text(m.roundLabel ?? m.stage)} · {text(m.status)}</small><strong>{text(m.sideA)} {m.scoreA!==undefined&&m.scoreA!==null?text(m.scoreA):""} — {m.scoreB!==undefined&&m.scoreB!==null?text(m.scoreB):""} {text(m.sideB)}</strong></div>)}</div>}
      </article>; })}
    </div>}
    {tab === "schedule" && <div className="organizer-day-stack">
      <TournamentDayPrint snapshot={snapshot} locale={locale} revision={session.publishedRevision} dirty={session.dirty}/>
      <div className="organizer-day-tools"><h3>{tr(locale,"Cronograma por cancha y hora","Court-by-time schedule")}</h3><div className="td-segmented"><button type="button" className={mode==="grid"?"active":""} onClick={()=>setMode("grid")}>{tr(locale,"Grilla","Grid")}</button><button type="button" className={mode==="list"?"active":""} onClick={()=>setMode("list")}>{tr(locale,"Por horario","By time")}</button></div></div>
      {!scheduled.length && <article className="panel"><p>{tr(locale,"Todavía no se publicó un cronograma.","No schedule has been published yet.")}</p></article>}
      {byDay.map(([day, dayRows]) => { const courts = [...new Set(dayRows.map((r)=>text(r.courtLabel)).filter(Boolean))].sort((a,b)=>{ const na=Number(a.match(/\d+/)?.[0]??0),nb=Number(b.match(/\d+/)?.[0]??0); return na-nb||a.localeCompare(b); }); const times=[...new Set(dayRows.map((r)=>num(r.startAt)))].sort((a,b)=>a-b);return <article className="panel" key={day}><h3>{new Date(`${day}T12:00:00`).toLocaleDateString(locale==="es"?"es-UY":"en-US",{weekday:"long",day:"numeric",month:"long"})}</h3>
        {mode==="grid" && <div className="organizer-day-grid"><div className="organizer-day-grid-row" style={{gridTemplateColumns:`70px repeat(${courts.length}, minmax(0, 1fr))`}}><b>{tr(locale,"Hora","Time")}</b>{courts.map((c)=><b key={c}>{c}</b>)}</div>{times.map((time)=><div className="organizer-day-grid-row" key={time} style={{gridTemplateColumns:`70px repeat(${courts.length}, minmax(0, 1fr))`}}><time>{hour(time,locale)}</time>{courts.map((court)=><div className="organizer-day-grid-cell" key={court}>{dayRows.filter((r)=>num(r.startAt)===time&&text(r.courtLabel)===court).map((r,i)=><div className="organizer-day-match" key={text(r.id,i.toString())}><strong>{text(r.sideA, text(r.roundLabel ?? r.categoryName))} {r.sideB?` vs ${text(r.sideB)}`:""}</strong><small>{text(r.categoryName)} · {text(r.roundLabel)} · {text(r.status)}</small></div>)}</div>)}</div>)}</div>}
        <div className={mode==="grid"?"organizer-day-mobile-list":"organizer-day-list"}>{dayRows.map((r,i)=><div className="organizer-day-list-row" key={text(r.id,i.toString())}><time>{hour(num(r.startAt),locale)} · {text(r.courtLabel)}</time><strong>{text(r.sideA,text(r.roundLabel ?? r.categoryName))} {r.sideB?` vs ${text(r.sideB)}`:""}</strong><small>{text(r.categoryName)} · {text(r.roundLabel)}</small></div>)}</div>
      </article>; })}
    </div>}
    {tab === "results" && <div className="organizer-day-stack">
      <article className="organizer-desk-help"><h3>{tr(locale,"Mesa de control","Results desk")}</h3><p className="muted">{tr(locale,"Guardá cada partido antes de cambiar de vista o buscar. Publicá cuando quieras compartir los resultados. Para un WO, consultá al administrador; no cargues un marcador ficticio.","Save each match before changing view or searching. Publish when you want to share results. For a walkover, contact the administrator; never enter a fictional score.")}</p></article>
      <OrganizerResultsDesk locale={locale} rows={resultDeskRows} disabled={busy||conflict} onSave={submitResult}/>

    </div>}
    <p className="muted organizer-day-footer">{tr(locale,"Respaldo compartido","Shared backup")}: {session.publishedRevision} · {tr(locale,"Guardado en este navegador","Saved in this browser")}: {new Date(session.updatedAt).toLocaleString(locale==="es"?"es-UY":"en-US")}. {tr(locale,"Los resultados se guardan localmente. La estructura no se puede editar.","Results are local until published. Structure cannot be edited.")}</p>
  </section>;
}

function scoreInput(form: FormData, prefix: string, number: number): Array<{ scoreA: number; scoreB: number }> {
  const list: Array<{ scoreA: number; scoreB: number }> = [];
  let blank=false;
  for (let i = 0; i < number; i++) {
    const a = String(form.get(`${prefix}-a-${i}`) ?? "");
    const b = String(form.get(`${prefix}-b-${i}`) ?? "");
    if (a === "" && b === "") { blank=true; continue; }
    if (blank) throw new Error("RESULT_INCOMPLETE_SET");
    if (a === "" || b === "") throw new Error("RESULT_INCOMPLETE_SET");
    const scoreA = Number(a); const scoreB = Number(b);
    if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) || scoreA < 0 || scoreB < 0 || scoreA > 999 || scoreB > 999 || scoreA === scoreB) throw new Error("RESULT_INVALID_SET");
    list.push({ scoreA, scoreB });
  }
  if (!list.length) throw new Error("RESULT_MISSING_SETS");
  return list;
}
const deskAlignSlots = ["header","lineup","names","scores","feedback","save","note"] as const;
/** Fallback for browsers without CSS subgrid (including older Safari).
 * Measure only visible cards, per physical grid row, and do not truncate content.
 */
function OrganizerDeskCards({items,locale,disabled,onSave}:{items:OrganizerDeskRow[];locale:Locale;disabled:boolean;onSave:(op:OrganizerResultOperation)=>Promise<void>}) {
  const containerRef=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const grid=containerRef.current;
    if(!grid||window.CSS?.supports?.("grid-template-rows","subgrid"))return;
    let frame=0, disposed=false;
    const align=()=>{
      if(!grid.clientWidth)return;
      const cells=Array.from(grid.children).filter((el):el is HTMLDivElement=>el instanceof HTMLDivElement);
      for(const cell of cells)for(const slot of deskAlignSlots)cell.style.removeProperty(`--desk-${slot}`);
      const byTop=new Map<number,HTMLDivElement[]>();
      for(const cell of cells){
        const top=Math.round(cell.getBoundingClientRect().top);
        const row=byTop.get(top)??[];row.push(cell);byTop.set(top,row);
      }
      for(const row of byTop.values()){
        if(row.length<2)continue;
        const heights=deskAlignSlots.map(slot=>Math.max(0,...row.map(cell=>cell.querySelector(`[data-desk-slot="${slot}"]`)?.getBoundingClientRect().height??0)));
        for(const cell of row)for(const [i,slot] of deskAlignSlots.entries())cell.style.setProperty(`--desk-${slot}`,`${Math.ceil(heights[i]??0)}px`);
      }
    };
    const schedule=()=>{if(disposed)return;window.cancelAnimationFrame(frame);frame=window.requestAnimationFrame(align);};
    align();
    const observer=typeof ResizeObserver!=="undefined"?new ResizeObserver(schedule):null;
    observer?.observe(grid);
    window.addEventListener("resize",schedule);
    grid.closest("details")?.addEventListener("toggle",schedule);
    // Font loading and a form's inline validation can alter the intrinsic height.
    const mutation=new MutationObserver(schedule);
    mutation.observe(grid,{subtree:true,childList:true,characterData:true});
    void document.fonts?.ready.then(schedule);
    return ()=>{disposed=true;observer?.disconnect();mutation.disconnect();window.cancelAnimationFrame(frame);window.removeEventListener("resize",schedule);grid.closest("details")?.removeEventListener("toggle",schedule);};
  },[items]);
  return <div className="organizer-desk-cards" ref={containerRef}>{items.map(row=><div key={row.key} className="organizer-desk-cell">
    {row.kind==="standard"?<OrganizerStandardForm match={row.match} locale={locale} disabled={disabled} onSave={onSave} row={row}/>:<OrganizerTeamForm category={row.teamCategory} encounter={row.encounter} match={row.match} locale={locale} disabled={disabled} onSave={onSave} row={row}/>}
  </div>)}</div>;
}
function OrganizerResultsDesk({locale,rows,disabled,onSave}:{locale:Locale;rows:OrganizerDeskRow[];disabled:boolean;onSave:(op:OrganizerResultOperation)=>Promise<void>}) {
  const [query,setQuery]=useState("");
  const [status,setStatus]=useState<"all"|"pending"|"finished">("all");
  const [now,setNow]=useState(()=>Math.floor(Date.now()/1000));
  useEffect(()=>{const timer=window.setInterval(()=>setNow(Math.floor(Date.now()/1000)),60000);return ()=>window.clearInterval(timer);},[]);
  const {current,next,overdue,later,unscheduled,finished}=organizerDeskWaves(rows,now);
  const filtered=searchOrganizerDesk(rows,query,status);
  const renderRows=(items:OrganizerDeskRow[])=><OrganizerDeskCards items={items} locale={locale} disabled={disabled} onSave={onSave}/>;
  const wave=(title:string,value:typeof current)=><article className="panel organizer-desk-wave"><h3>{title}</h3>{value?<><p className="organizer-desk-time">{deskTime(value.start,locale)}</p>{renderRows(value.rows)}</>:<p className="muted">{tr(locale,"Sin turno.","No wave.")}</p>}</article>;
  return <section className="organizer-day-stack">
    <div className="organizer-day-tools">
      <label>{tr(locale,"Buscar en todos los partidos","Search all matches")}<input type="search" placeholder={tr(locale,"Jugador, código, categoría, cancha…","Player, code, category, court…")} value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <label>{tr(locale,"Estado","Status")}<select value={status} onChange={e=>setStatus(e.target.value as typeof status)}><option value="all">{tr(locale,"Todos","All")}</option><option value="pending">{tr(locale,"Pendientes","Pending")}</option><option value="finished">{tr(locale,"Terminados","Finished")}</option></select></label>
      <span className="pill">{rows.length-finished.length} {tr(locale,"pendientes","pending")} · {finished.length} {tr(locale,"terminados","finished")}</span>
    </div>
    {query.trim()||status!=="all"?<article className="panel organizer-desk-wave"><h3>{filtered.length} {tr(locale,"partido(s) encontrados","matches found")}</h3>{filtered.length?renderRows(filtered):<p className="muted">{tr(locale,"Sin coincidencias.","No matches found.")}</p>}</article>:<>
      {wave(tr(locale,"Turno actual","Current wave"),current)}
      {!!overdue.length&&<article className="panel"><h3>{tr(locale,"Atrasados · revisar","Overdue · review")}</h3>{overdue.map(w=><details key={w.start} open><summary>{deskTime(w.start,locale)} · {w.rows.length}</summary>{renderRows(w.rows)}</details>)}</article>}
      {wave(tr(locale,"Siguiente turno","Next wave"),next)}
      {!!later.length&&<article className="panel"><h3>{tr(locale,"Después","Later")}</h3>{later.map(w=><details key={w.start}><summary>{deskTime(w.start,locale)} · {w.rows.length}</summary>{renderRows(w.rows)}</details>)}</article>}
      <details className="panel" open={!current && !next}><summary>{tr(locale,"Sin programar","Unscheduled")} · {unscheduled.length}</summary>{renderRows(unscheduled)}</details>
      <details className="panel"><summary>{tr(locale,"Terminados","Finished")} · {finished.length}</summary>{renderRows(finished)}</details>
    </>}
  </section>;
}
function OrganizerScoreFields({ bestOf, sets, single, locale, sideA, sideB, disabled }: { bestOf: number; sets?: any[]; single?: { scoreA: number | null; scoreB: number | null }; locale:Locale; sideA:string; sideB:string; disabled:boolean }) {
  const count = bestOf === 3 ? 3 : 1;
  return <div className="organizer-day-score-fields"><div className="organizer-score-sides" data-desk-slot="names"><strong>{sideA}</strong><span>vs</span><strong>{sideB}</strong></div><div className="organizer-score-sets" data-desk-slot="scores">{Array.from({length: count}, (_,i) => {
    const set = sets?.[i] ?? (i===0 && single ? single : null);
    return <div className="organizer-score-set" key={i}><small>{count===1?tr(locale,"Marcador","Score"):`Set ${i+1}`}</small><div><input aria-label={`${sideA} · set ${i+1}`} name={`score-a-${i}`} type="number" disabled={disabled} inputMode="numeric" min="0" max="999" step="1" defaultValue={set?.scoreA ?? ""} /><span>—</span><input aria-label={`${sideB} · set ${i+1}`} name={`score-b-${i}`} type="number" disabled={disabled} inputMode="numeric" min="0" max="999" step="1" defaultValue={set?.scoreB ?? ""} /></div></div>;
  })}</div></div>;
}
function DeskMatchHeader({row,locale}:{row:OrganizerDeskRow;locale:Locale}){
  return <div className="organizer-desk-match-header" data-desk-slot="header"><div><strong>{row.court||tr(locale,"Sin cancha","Unassigned court")}</strong><span className="pill">{row.finished?tr(locale,"Terminado","Finished"):tr(locale,"Pendiente","Pending")}</span></div><small className="organizer-desk-match-meta"><span>{deskTime(row.start,locale)}</span><span className="organizer-desk-code">{row.code}</span></small><small>{row.category} · {text(row.match.groupName??row.match.roundLabel??row.encounter?.roundLabel??row.match.stage)}{row.kind==="team"?` · ${text(row.match.rubberKey)}`:""}</small></div>;
}
function OrganizerStandardForm({ match, locale, disabled, onSave,row }: { match: any; locale: Locale; disabled: boolean; row:OrganizerDeskRow; onSave: (op: OrganizerResultOperation) => Promise<void> }) {
  const [error, setError] = useState("");
  const bestOf = Number(match.bestOf) === 3 ? 3 : 1;
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setError("");
    try {
      const sets = scoreInput(new FormData(event.currentTarget),"score",bestOf);
      const result = bestOf === 3 ? { sets } : sets.length === 1 ? { scoreA: sets[0]!.scoreA, scoreB: sets[0]!.scoreB } : null;
      if (!result) throw new Error("RESULT_INVALID_SET");
      if (row.finished && !window.confirm(tr(locale,"¿Confirmás corregir este resultado ya terminado?","Confirm correction of this finished result?"))) return;
      void onSave({ kind:"standard", categoryId: String(match.categoryId), encounterId: String(match.encounterId), result });
    } catch (e) { setError(e instanceof Error ? e.message : "RESULT_INVALID_SET"); }
  };
  return <form className="panel organizer-day-result-form" onSubmit={save}>
    <DeskMatchHeader row={row} locale={locale}/>
    <div className="organizer-desk-lineup-slot" data-desk-slot="lineup"/>
    <OrganizerScoreFields key={`${text(match.encounterId)}:${text(match.scoreA)}:${text(match.scoreB)}:${JSON.stringify(rows(match.sets))}`} bestOf={bestOf} locale={locale} sideA={text(match.sideA)} sideB={text(match.sideB)} disabled={disabled} {...(bestOf === 3 ? { sets: rows(match.sets) } : { single: { scoreA: match.scoreA ?? null, scoreB: match.scoreB ?? null } })}/>
    <div className="organizer-desk-feedback" data-desk-slot="feedback">{error&&<p className="organizer-desk-error" role="alert">{noticeContent(locale,"error",error).detail}</p>}</div>
    <button disabled={disabled} className="light organizer-desk-save" data-desk-slot="save">{row.finished?tr(locale,"Confirmar corrección","Confirm correction"):tr(locale,"Guardar resultado","Save result")}</button>
    <div className="organizer-desk-note" data-desk-slot="note"/>
  </form>;
}
function OrganizerTeamForm({ category, encounter, match, locale, disabled, onSave,row }: { category:any; encounter:any; match:any; locale:Locale; disabled:boolean; row:OrganizerDeskRow; onSave:(op:OrganizerResultOperation)=>Promise<void> }) {
  const [error,setError]=useState("");
  const bestOf=Number(match.bestOf)===3?3:1;
  const ready = Boolean(encounter.entryAId && encounter.entryBId) && !["pending","skipped","bye"].includes(text(match.status));
  const save=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();setError("");
    try { const sets=scoreInput(new FormData(event.currentTarget),"score",bestOf);
      if(row.finished&&!window.confirm(tr(locale,"¿Confirmás corregir este resultado ya terminado?","Confirm correction of this finished result?")))return;
      void onSave({kind:"team",categoryId:text(category.id),encounterId:text(encounter.id),matchId:text(match.id),sets,...teamResultParticipantsFromForm(new FormData(event.currentTarget))});
    } catch(e){setError(e instanceof Error?e.message:"RESULT_INVALID_SET");}
  };
  return <form className="panel organizer-day-result-form" onSubmit={save}>
    <DeskMatchHeader row={row} locale={locale}/>
    <div className="organizer-desk-lineup-slot" data-desk-slot="lineup"><fieldset disabled={disabled || !ready} className="organizer-desk-lineup"><TeamResultPlayerFields locale={locale} category={category} encounter={encounter} match={match}/></fieldset></div>
    <OrganizerScoreFields key={`${text(match.id)}:${text(match.scoreA)}:${text(match.scoreB)}:${JSON.stringify(rows(match.sets))}`} bestOf={bestOf} locale={locale} sideA={text(encounter.sideA)} sideB={text(encounter.sideB)} disabled={disabled || !ready} sets={rows(match.sets)}/>
    <div className="organizer-desk-feedback" data-desk-slot="feedback">{error&&<p className="organizer-desk-error" role="alert">{noticeContent(locale,"error",error).detail}</p>}</div>
    <button disabled={disabled || !ready} className="light organizer-desk-save" data-desk-slot="save">{row.finished?tr(locale,"Confirmar corrección","Confirm correction"):tr(locale,"Guardar resultado","Save result")}</button>
    <div className="organizer-desk-note" data-desk-slot="note">{!ready && <small className="muted">{tr(locale,"Partido aún no habilitado.","Match not ready yet.")}</small>}</div>
  </form>;
}

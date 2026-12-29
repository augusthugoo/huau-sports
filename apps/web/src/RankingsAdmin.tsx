import { useEffect, useState } from "react";
import type { Locale } from "./i18n";
import { AdminActionNotice } from "./AdminActionNotice";
import { MAX_RANKING_DIVISIONS, MAX_RANKING_ENTRIES, MAX_RANKING_SERIES, parseRankingPaste, publicRankingCatalog, rankingCatalogsEqual, sortRankingEntries, validateRankingCatalog, type RankingCatalog, type RankingDivision, type RankingSeries } from "./RankingsModel";
import "./Rankings.css";

const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
type Revision = string | null;
type State = { ok: true; draft: RankingCatalog; draftRevision: Revision; publishedRevision: Revision; publishedAt: number; publishedCatalog: RankingCatalog; hasUnpublishedChanges: boolean };
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const data = await response.json() as T & { code?: string };
  if (!response.ok) throw new Error(data.code ?? "RANKINGS_UNAVAILABLE");
  return data;
}
const newId = () => crypto.randomUUID();

export function RankingsAdmin({ locale, go }: { locale: Locale; go: (path: string) => void }) {
  const [state, setState] = useState<State | null>(null);
  const [catalog, setCatalog] = useState<RankingCatalog | null>(null);
  const [seriesId, setSeriesId] = useState("");
  const [divisionId, setDivisionId] = useState("");
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);
  const series = catalog?.series.find(item => item.id === seriesId) ?? catalog?.series[0];
  const division = series?.divisions.find(item => item.id === divisionId) ?? series?.divisions[0];
  const published = state?.publishedCatalog.series.find(item => item.id === series?.id);
  const savedSeries = state ? publicRankingCatalog(state.draft).series.find(item => item.id === series?.id) : undefined;
  const seriesHasUnpublishedChanges = JSON.stringify(savedSeries) !== JSON.stringify(published);
  const dirty = catalog !== null && state !== null && JSON.stringify(catalog) !== JSON.stringify(state.draft);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const update = (next: RankingCatalog) => { setCatalog(next); setNotice(""); setError(""); };
  const changeSeries = (next: RankingSeries) => {
    if (catalog) update({ series: catalog.series.map(item => item.id === next.id ? next : item) });
  };
  const changeDivision = (next: RankingDivision) => {
    if (series) changeSeries({ ...series, divisions: series.divisions.map(item => item.id === next.id ? next : item) });
  };
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError(""); setNotice("");
    void api<State>("/api/platform/rankings", { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setState(result); setCatalog(result.draft); }
    }).catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "RANKINGS_UNAVAILABLE"); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [attempt]);

  const errorText = error === "RANKINGS_STALE"
    ? tr(locale, "El ranking cambió en otra sesión. Recargá cuando hayas conservado tus cambios locales.", "Rankings changed in another session. Reload after preserving your local changes.")
    : error === "RANKINGS_INVALID"
      ? tr(locale, "Revisá los nombres, categorías y puntos (usá nombres completos distinguibles, sin duplicados ni valores negativos).", "Check names, divisions and points (use distinguishable full names; duplicates and negative values are not allowed).")
      : error === "RANKINGS_EMPTY" ? tr(locale, "Agregá al menos un jugador antes de publicar.", "Add at least one player before publishing.")
      : error === "RANKINGS_PASTE_INVALID"
        ? tr(locale, "Pegá dos columnas sin encabezado: nombre y puntos. Revisá los duplicados y valores.", "Paste two columns without headers: name and points. Check duplicates and values.")
        : error;
  const reload = () => {
    if (dirty && !window.confirm(tr(locale, "¿Descartar cambios sin guardar y recargar?", "Discard unsaved changes and reload?"))) return;
    setAttempt(value => value + 1);
  };
  const save = async () => {
    if (!state || !catalog || busy) return;
    const validated = validateRankingCatalog(catalog);
    if (!validated) { setError("RANKINGS_INVALID"); return; }
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await api<{ catalog: RankingCatalog; draftRevision: Revision }>("/api/platform/rankings/draft", {
        method: "PUT", body: JSON.stringify({ draftRevision: state.draftRevision, catalog: validated }),
      });
      setState({ ...state, draft: result.catalog, draftRevision: result.draftRevision, hasUnpublishedChanges: !rankingCatalogsEqual(publicRankingCatalog(result.catalog), state.publishedCatalog) });
      setCatalog(result.catalog);
      setNotice(tr(locale, "Borrador guardado. La web pública no cambió.", "Draft saved. The public page is unchanged."));
    } catch (err) { setError(err instanceof Error ? err.message : "RANKINGS_UNAVAILABLE"); }
    finally { setBusy(false); }
  };
  const publish = async (action: "publish" | "unpublish") => {
    if (!state || !series || dirty || busy) return;
    if (!window.confirm(action === "publish"
      ? tr(locale, `¿Publicar ${series.name}? Solo se publicará este ranking y sus categorías no vacías.`, `Publish ${series.name}? Only this ranking and its non-empty divisions will be published.`)
      : tr(locale, `¿Retirar ${series.name} de la web pública? El borrador se conserva.`, `Unpublish ${series.name}? The draft will be preserved.`))) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await api<{ publishedRevision: Revision; publishedAt: number; publishedCatalog: RankingCatalog }>("/api/platform/rankings/publish", {
        method: "POST", body: JSON.stringify({ draftRevision: state.draftRevision, publishedRevision: state.publishedRevision, seriesId: series.id, action }),
      });
      setState({ ...state, ...result, hasUnpublishedChanges: !rankingCatalogsEqual(publicRankingCatalog(state.draft), result.publishedCatalog) });
      setNotice(action === "publish" ? tr(locale, "Ranking publicado.", "Ranking published.") : tr(locale, "Ranking retirado. Se conservó el borrador.", "Ranking unpublished. Draft preserved."));
    } catch (err) { setError(err instanceof Error ? err.message : "RANKINGS_UNAVAILABLE"); }
    finally { setBusy(false); }
  };
  const addSeries = () => {
    if (!catalog || catalog.series.length >= MAX_RANKING_SERIES) return;
    const id = newId();
    update({ series: [...catalog.series, { id, name: "", season: String(new Date().getFullYear()), divisions: [] }] });
    setSeriesId(id); setDivisionId(""); setPaste("");
  };
  const addDivision = () => {
    if (!series || series.divisions.length >= MAX_RANKING_DIVISIONS) return;
    const id = newId();
    changeSeries({ ...series, divisions: [...series.divisions, { id, name: "", entries: [] }] });
    setDivisionId(id); setPaste("");
  };
  const replacePaste = () => {
    const entries = parseRankingPaste(paste);
    if (!entries || !division) { setError("RANKINGS_PASTE_INVALID"); return; }
    if (division.entries.length > 0 && !window.confirm(tr(locale,"¿Reemplazar la lista de jugadores de esta categoría en el borrador?","Replace the player list in this draft division?"))) return;
    changeDivision({ ...division, entries }); setPaste("");
  };

  return <section className="panel hr-admin">
    <div className="panel-title"><div><div className="eyebrow">HUAU · RANKINGS</div><h2>{tr(locale, "Rankings manuales", "Manual rankings")}</h2><p className="muted">{tr(locale,"Ingresá los nombres y puntos de cada categoría. Se ordenan automáticamente; no se calculan a partir del torneo.","Enter each division’s player names and points. Rows sort automatically; tournament results do not calculate them.")}</p></div></div>
    <AdminActionNotice locale={locale} busy={busy} error={errorText} notice={notice} onDismiss={() => { setError(""); setNotice(""); }}/>
    {!state || !catalog ? <div>{busy ? <p role="status">{tr(locale,"Cargando…","Loading…")}</p> : <button type="button" onClick={reload}>{tr(locale, "Reintentar", "Retry")}</button>}</div> : <>
      <div className="hr-admin-status"><strong>{dirty ? tr(locale,"Cambios sin guardar","Unsaved changes") : state.hasUnpublishedChanges ? tr(locale,"Borrador sin publicar","Unpublished draft") : tr(locale,"Sin cambios pendientes","No pending changes")}</strong><span>{state.publishedAt ? new Date(state.publishedAt).toLocaleString(locale === "es" ? "es-UY" : "en-US") : tr(locale,"Nunca publicado","Never published")}</span></div>
      <fieldset disabled={busy} className="hr-fieldset">
        {state.publishedCatalog.series.filter(item => !catalog.series.some(draft => draft.id === item.id)).map(item => <div key={item.id} className="hr-admin-controls">
          <p className="muted">{tr(locale, `${item.name} está publicado pero no figura en el borrador.`, `${item.name} is published but missing from the draft.`)}</p>
          <button type="button" className="ghost" onClick={() => { update({ series: [...catalog.series, item] }); setSeriesId(item.id); setDivisionId(""); setPaste(""); }}>{tr(locale,"Recuperar en borrador","Restore to draft")}</button>
        </div>)}
        <div className="hr-admin-controls"><label><span>{tr(locale,"Circuito / ranking","Circuit / ranking")}</span><select value={series?.id ?? ""} onChange={event => { setSeriesId(event.target.value); setDivisionId(""); setPaste(""); }}>{!series && <option value="">{tr(locale,"Sin rankings","No rankings")}</option>}{catalog.series.map(item => <option key={item.id} value={item.id}>{item.name || tr(locale,"Nuevo ranking","New ranking")} · {item.season}</option>)}</select></label><button type="button" className="light" disabled={catalog.series.length >= MAX_RANKING_SERIES} onClick={addSeries}>+ {tr(locale,"Ranking","Ranking")}</button></div>
        {series && <>
          <p className="muted">{published ? tr(locale,"Ranking publicado","Published ranking") : tr(locale,"Ranking privado","Private ranking")}{seriesHasUnpublishedChanges && savedSeries ? tr(locale," · cambios guardados por publicar"," · saved changes to publish") : ""}</p>
          <div className="hr-admin-controls"><label><span>{tr(locale,"Nombre público","Public name")}</span><input value={series.name} maxLength={120} onChange={event => changeSeries({ ...series, name: event.target.value })}/></label><label><span>{tr(locale,"Temporada","Season")}</span><input value={series.season} maxLength={60} onChange={event => changeSeries({ ...series, season: event.target.value })}/></label><button type="button" className="ghost" onClick={() => go(`/rankings/${encodeURIComponent(series.id)}`)} disabled={dirty || !published}>{tr(locale,"Ver página pública","View public page")}</button><button type="button" className="ghost" disabled={Boolean(published)} onClick={() => { if (window.confirm(tr(locale,"¿Quitar este ranking del borrador? La publicación no cambia hasta publicar de nuevo.","Remove this ranking from the draft? The public page remains until republished."))) { update({ series: catalog.series.filter(item => item.id !== series.id) }); setSeriesId(""); setDivisionId(""); setPaste(""); } }}>{tr(locale,"Quitar ranking","Remove ranking")}</button></div>
          <div className="hr-admin-controls"><label><span>{tr(locale,"Categoría / división","Division")}</span><select value={division?.id ?? ""} onChange={event => {setDivisionId(event.target.value);setPaste("");}}>{!division && <option value="">{tr(locale,"Sin categorías","No divisions")}</option>}{series.divisions.map(item => <option key={item.id} value={item.id}>{item.name || tr(locale,"Nueva categoría","New division")}</option>)}</select></label><button type="button" className="light" disabled={series.divisions.length >= MAX_RANKING_DIVISIONS} onClick={addDivision}>+ {tr(locale,"Categoría","Division")}</button></div>
          {division && <>
            <div className="hr-admin-controls"><label><span>{tr(locale,"Nombre de categoría","Division name")}</span><input value={division.name} maxLength={120} onChange={event => changeDivision({ ...division, name: event.target.value })}/></label><button type="button" className="ghost" onClick={() => { if(window.confirm(tr(locale,"¿Quitar esta categoría del borrador?","Remove this division from the draft?"))) { changeSeries({ ...series, divisions: series.divisions.filter(item => item.id !== division.id) }); setDivisionId(""); setPaste(""); } }}>{tr(locale,"Quitar categoría","Remove division")}</button></div>
            <div className="hr-admin-rows">{division.entries.map((entry, index) => <div className="hr-admin-row" key={index}>
              <input aria-label={tr(locale,`Nombre ${index+1}`,`Name ${index+1}`)} placeholder={tr(locale,"Nombre","Name")} maxLength={120} value={entry.name} onChange={event => changeDivision({ ...division, entries: division.entries.map((row, i) => i === index ? {...row, name: event.target.value} : row) })}/>
              <input aria-label={tr(locale,`Puntos ${index+1}`,`Points ${index+1}`)} type="number" min="0" max="100000000" step="0.001" placeholder="0" value={Number.isFinite(entry.points) ? entry.points : ""} onChange={event => changeDivision({ ...division, entries: division.entries.map((row, i) => i === index ? {...row, points: event.target.value === "" ? NaN : Number(event.target.value)} : row) })}/>
              <button type="button" className="ghost" onClick={() => changeDivision({ ...division, entries: division.entries.filter((_, i) => i !== index) })} aria-label={tr(locale,`Quitar jugador ${index+1}`,`Remove player ${index+1}`)}>×</button>
            </div>)}</div>
            <button type="button" className="light" disabled={division.entries.length >= MAX_RANKING_ENTRIES} onClick={() => changeDivision({ ...division, entries: [...division.entries, { name: "", points: 0 }] })}>+ {tr(locale,"Jugador","Player")}</button>
            <details className="hr-admin-paste"><summary>{tr(locale,"Pegar desde Excel","Paste from Excel")}</summary><p className="muted">{tr(locale,"Dos columnas sin encabezado: nombre y puntos. Reemplaza esta categoría en el borrador.","Two columns without headers: name and points. Replaces this draft division.")}</p><textarea aria-label={tr(locale,"Pegar nombres y puntos","Paste names and points")} rows={4} value={paste} onChange={event => setPaste(event.target.value)}/><button type="button" className="light" disabled={!paste.trim()} onClick={replacePaste}>{tr(locale,"Importar filas","Import rows")}</button></details>
            <details className="hr-admin-preview"><summary>{tr(locale,"Vista previa ordenada","Sorted preview")} · {division.entries.length}</summary><ol>{sortRankingEntries(division.entries.filter(entry => entry.name.trim() && Number.isFinite(entry.points))).map((entry,index) => <li key={index}><span>{entry.position}. {entry.name}</span><strong>{entry.points}</strong></li>)}</ol></details>
          </>}
        </>}
        <p className="muted">{tr(locale,"Publicá únicamente nombres y resultados deportivos autorizados; no incluyas datos de contacto ni información privada. Guardar no publica.","Publish only authorized sporting names and standings; do not include contact details or private information. Saving does not publish.")}</p>
        <div className="hr-admin-actions"><button type="button" className="ghost" onClick={reload}>{tr(locale,"Recargar","Reload")}</button><button type="button" className="light" disabled={!dirty} onClick={() => void save()}>{tr(locale,"Guardar borrador","Save draft")}</button><button type="button" className="light" disabled={dirty || !savedSeries || !seriesHasUnpublishedChanges} onClick={() => void publish("publish")}>{tr(locale,"Publicar este ranking","Publish this ranking")}</button><button type="button" className="ghost" disabled={dirty || !published} onClick={() => void publish("unpublish")}>{tr(locale,"Retirar de la web","Unpublish")}</button></div>
      </fieldset>
    </>}
  </section>;
}

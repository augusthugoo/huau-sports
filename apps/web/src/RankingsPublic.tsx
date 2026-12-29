import { useEffect, useState } from "react";
import type { Locale } from "./i18n";
import { PlayerPublicHeader } from "./PlayerPublicChrome";
import { rankingCoverUrl, sortRankingEntries, type RankingSeries } from "./RankingsModel";
import "./Rankings.css";

const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
export type PublicRankingCard = { id: string; name: string; season: string; divisionCount: number; coverId?: string };
type Go = (path: string) => void;

async function fetchRanking<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.json() as Promise<T>;
}

export function RankingCards({ locale, go }: { locale: Locale; go: Go }) {
  const [series, setSeries] = useState<PublicRankingCard[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    setSeries(null);
    void fetchRanking<{ series: PublicRankingCard[] }>("/api/public/rankings", controller.signal).then(data => {
      if (!controller.signal.aborted) setSeries(data.series);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [attempt]);

  if (error) return <div className="lv2-empty"><p>{tr(locale, "No pudimos cargar los rankings.", "Could not load rankings.")}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>{tr(locale, "Reintentar", "Retry")}</button></div>;
  if (series === null) return <div className="lv2-empty" role="status">{tr(locale, "Cargando rankings…", "Loading rankings…")}</div>;
  if (!series.length) return <div className="lv2-empty">{tr(locale, "Todavía no hay rankings publicados.", "No rankings are published yet.")}</div>;
  return <div className="lv2-tournament-track hr-ranking-track">{series.map(item =>
    <article className="lv2-tournament-card" key={item.id}>
      <div className="lv2-tournament-fallback"><img src="/huau-logo.png" alt="" /></div>
      {item.coverId && <img key={item.coverId} className="hr-ranking-card-cover" src={rankingCoverUrl(item.id,item.coverId)} alt="" loading="lazy" decoding="async" onError={event => {event.currentTarget.style.display="none";}}/>}
      <div className="lv2-tournament-overlay" />
      <a href={`/rankings/${encodeURIComponent(item.id)}`} className="hr-ranking-card-link" onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) { event.preventDefault(); go(`/rankings/${encodeURIComponent(item.id)}`); } }} aria-label={tr(locale, `Ver ranking ${item.name} ${item.season}`, `View ranking ${item.name} ${item.season}`)}>
        <span className="lv2-card-open" aria-hidden="true">→</span>
        <div className="lv2-tournament-copy">
          <div className="lv2-tournament-meta"><span>{item.season}</span><strong>{tr(locale, "Ranking", "Ranking")}</strong></div>
          <h3>{item.name}</h3>
          <p>{item.divisionCount} {tr(locale, "categorías", "divisions")}</p>
        </div>
      </a>
    </article>)}</div>;
}

export function RankingPublicPage({ id, locale, go, authenticated, onSignOut }: {
  id: string; locale: Locale; go: Go; authenticated: boolean; onSignOut: () => Promise<void>;
}) {
  const [data, setData] = useState<{ series: RankingSeries; publishedAt: number } | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [divisionId, setDivisionId] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError(""); setDivisionId("");
    void fetchRanking<{ series: RankingSeries; publishedAt: number }>(`/api/public/rankings/${encodeURIComponent(id)}`, controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "error"); });
    return () => controller.abort();
  }, [id, attempt]);
  const division = data?.series.divisions.find(item => item.id === divisionId) ?? data?.series.divisions[0];
  const format = new Intl.NumberFormat(locale === "es" ? "es-UY" : "en-US", { maximumFractionDigits: 3 });
  return <div className="hr-public-page">
    <PlayerPublicHeader locale={locale} go={go} authenticated={authenticated} onSignOut={onSignOut}/>
    <main className="hr-public-main">
      <button type="button" className="hr-back" onClick={() => go("/")}>← {tr(locale, "Inicio", "Home")}</button>
      {error ? <div role="alert"><p>{error === "404" ? tr(locale, "Este ranking no está publicado.", "This ranking is not published.") : tr(locale, "No pudimos cargar el ranking.", "Could not load the ranking.")}</p>{error !== "404" && <button type="button" onClick={() => setAttempt(value => value + 1)}>{tr(locale,"Reintentar","Retry")}</button>}</div> : !data ? <p role="status">{tr(locale,"Cargando ranking…","Loading ranking…")}</p> : <>
        <div className="hr-public-title"><span>HUAU · RANKINGS · {data.series.season}</span><h1>{data.series.name}</h1><p>{tr(locale,"Actualizado","Updated")}: {new Date(data.publishedAt).toLocaleDateString(locale === "es" ? "es-UY" : "en-US", { timeZone: "America/Montevideo" })}</p></div>
        {data.series.coverId && <img key={data.series.coverId} className="hr-public-cover" src={rankingCoverUrl(data.series.id,data.series.coverId)} alt="" decoding="async" onError={event => {event.currentTarget.style.display="none";}}/>}
        {data.series.notes && <section className="hr-public-notes"><h2>{tr(locale,"Información y reglamento","Information and rules")}</h2><p>{data.series.notes}</p></section>}
        <label className="hr-division-select"><span>{tr(locale, "Categoría", "Division")}</span><select value={division?.id ?? ""} onChange={event => setDivisionId(event.target.value)}>{data.series.divisions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        {division && <div className="hr-table-wrap"><table className="hr-public-table"><caption>{division.name}</caption><thead><tr><th scope="col">{tr(locale,"Pos.","Pos.")}</th><th scope="col">{tr(locale,"Jugador","Player")}</th><th scope="col">{tr(locale,"Puntos","Points")}</th></tr></thead><tbody>{sortRankingEntries(division.entries).map(entry => <tr key={entry.name}><td>{entry.position}</td><td>{entry.name}</td><td>{format.format(entry.points)}</td></tr>)}</tbody></table></div>}
        <p className="hr-note">{tr(locale,"Los jugadores con el mismo puntaje comparten posición.","Players with equal points share the same position.")}</p>
      </>}
    </main>
  </div>;
}

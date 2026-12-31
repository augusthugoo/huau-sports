import { AdminActionNotice } from "./AdminActionNotice";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Locale } from "./i18n";
import { TournamentOrganizerDay } from "./TournamentOrganizerDay";
import "./TournamentOrganizerConsole.css";
import { groupOrganizerRoster,isRegistered,type OrganizerRegistration as Registration,type OrganizerOrder as Order,type PaymentState } from "./OrganizerRoster";

export type OrganizerTournament = {
  id: string; name: string; slug: string; status: string; startAt: number;
  endAt: number | null; organizationName: string;
  canManageRegistrationsAndPayments: boolean; canOperateDay: boolean;
};
type Summary = { expectedMinor: number; paidMinor: number; pendingMinor: number; reviewMinor: number; refundedMinor: number };
type RegistrationResponse = { ok: true; registrations: Registration[]; publicUrl: string };
type PaymentsResponse = { ok: true; orders: Order[]; summary: Summary|null; summaryByCurrency: Record<string,Summary> };
type ListResponse = { ok: true; tournaments: OrganizerTournament[] };
const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
export const formatOrganizerMoney = (minor: number, currency: string | null) =>
  `${new Intl.NumberFormat("es-UY", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100)} ${currency || "UYU"}`;
export const canOfferOrganizerCourtesy = (registration: Pick<Registration, "entryType" | "status" | "finalAmountMinor" | "paidAmountMinor" | "refundedAmountMinor" | "covered" | "isManual">) =>
  registration.entryType !== "team" && !registration.covered && !registration.isManual &&
  !["cancelled", "rejected"].includes(registration.status) &&
  (registration.finalAmountMinor??0) > 0 && registration.status !== "confirmed" &&
  (registration.paidAmountMinor ?? 0) === 0 && (registration.refundedAmountMinor ?? 0) === 0;
export const canMarkOrganizerPaid = (order: Pick<Order, "status" | "totalAmountMinor">) =>
  ["draft", "awaiting_payment", "pending_review"].includes(order.status) && order.totalAmountMinor > 0;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const result = await response.json().catch(()=>null) as (T & { code?: string; ok?:boolean }) | null;
  if (!response.ok || !result || result.ok===false) throw new Error(result?.code || `HTTP_${response.status}`);
  return result;
}

const money = formatOrganizerMoney;
const date = (value: number, locale: Locale) => new Intl.DateTimeFormat(locale === "es" ? "es-UY" : "en-US", { day: "numeric", month: "short", year: "numeric" }).format(new Date(value < 10000000000 ? value * 1000 : value));
const paymentLabels:Record<PaymentState,[string,string]>={paid:["Pagado","Paid"],pending:["Pendiente de pago","Payment due"],review:["Comprobante en revisión","Proof under review"],refunded:["Devuelto","Refunded"],"partial-refund":["Devuelto parcial","Partially refunded"],covered:["Cubierto por otra inscripción","Covered by another registration"],courtesy:["Cortesía","Courtesy"],free:["Sin cargo","Free"],unknown:["A verificar","To verify"]};

export function TournamentOrganizerConsole(props:{locale:Locale;go:(path:string)=>void;tournamentId?:string}){
  return <ScopedOrganizerConsole key={props.tournamentId??"list"} {...props}/>;
}
function ScopedOrganizerConsole({ locale, go, tournamentId }: {
  locale: Locale; go: (path: string) => void; tournamentId?: string;
}) {
  const [tournaments, setTournaments] = useState<OrganizerTournament[] | null>(null);
  const [section, setSection] = useState<"registrations" | "payments" | "published" | "day">(() => new URLSearchParams(window.location.search).get("view") === "tv" ? "day" : "registrations");
  const [registrations, setRegistrations] = useState<RegistrationResponse | null>(null);
  const [payments, setPayments] = useState<PaymentsResponse | null>(null);
  const [listError, setListError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");
  const [busy, setBusy] = useState("");
  const mutationInFlight=useRef(false);
  const registrationRequest=useRef(0), paymentRequest=useRef(0);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [courtesyId, setCourtesyId] = useState("");
  const [courtesyReason, setCourtesyReason] = useState("");
  const [manualOrderId, setManualOrderId] = useState("");
  const [manualMethod, setManualMethod] = useState<"cash" | "bank_transfer">("bank_transfer");
  const [manualNote, setManualNote] = useState("");
  const [reviewId, setReviewId] = useState("");
  const [reviewNote, setReviewNote] = useState("");

  useEffect(() => {
    let active = true;
    void request<ListResponse>("/api/me/organizer-tournaments").then((data) => {
      if (active) setTournaments(data.tournaments);
    }).catch((cause: unknown) => {
      if (active) setListError(cause instanceof Error ? cause.message : "ORGANIZER_LIST_FAILED");
    });
    return () => { active = false; };
  }, []);

  const selected = useMemo(() => tournaments?.find((item) => item.id === tournamentId) ?? null, [tournaments, tournamentId]);
  const loadRegistrations = useCallback(async () => {
    if (!tournamentId) return;
    const seq=++registrationRequest.current;
    try {
      const data = await request<RegistrationResponse>(`/api/organizer/tournaments/${encodeURIComponent(tournamentId)}/registrations`);
      if(seq===registrationRequest.current)setRegistrations(data);
    } catch (cause) { if(seq===registrationRequest.current){setRegistrations(null);setError(cause instanceof Error ? cause.message : "ORGANIZER_REGISTRATIONS_FAILED");} }
  }, [tournamentId]);
  const loadPayments = useCallback(async () => {
    if (!tournamentId) return;
    const seq=++paymentRequest.current;
    try {
      const data = await request<PaymentsResponse>(`/api/organizer/tournaments/${encodeURIComponent(tournamentId)}/payments`);
      if(seq===paymentRequest.current)setPayments(data);
    } catch (cause) { if(seq===paymentRequest.current){setPayments(null);setError(cause instanceof Error ? cause.message : "ORGANIZER_PAYMENTS_FAILED");} }
  }, [tournamentId]);

  useEffect(() => {
    if (!selected) return;
    if (section === "registrations") { void loadRegistrations(); void loadPayments(); }
    if (section === "payments") void loadPayments();
  }, [selected, section, loadRegistrations, loadPayments]);

  const mutate = async (key: string, url: string, payload: object) => {
    if (mutationInFlight.current) return;
    mutationInFlight.current=true;setBusy(key); setNotice(""); setError(""); setWarning("");
    try {
      const result=await request<{ok?:boolean;paymentSyncPending?:boolean}>(url, { method: "POST", body: JSON.stringify(payload) });
      if (result.paymentSyncPending) setWarning(tr(locale,"Cambio guardado; cobro pendiente de reconciliar. Avisá a administración.","Change saved; payment reconciliation pending. Contact administration."));
      else setNotice(tr(locale, "Cambio registrado correctamente.", "Change recorded successfully."));
      setCourtesyId(""); setCourtesyReason(""); setManualOrderId(""); setManualNote(""); setReviewId(""); setReviewNote("");
      // Never run the expensive administrative sync; reload only the currently viewed resources.
      if (section === "payments") await loadPayments();
      else if (section === "registrations") await Promise.all([loadRegistrations(),loadPayments()]);
      if (section === "payments") setRegistrations(null);

    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "ORGANIZER_OPERATION_FAILED");
    } finally { mutationInFlight.current=false;setBusy(""); }
  };

  const roster=useMemo(()=>groupOrganizerRoster(registrations?.registrations??[],payments?.orders??[]),[registrations,payments]);
  const registeredCount=roster.filter(person=>person.categories.some(isRegistered)).length;
  const activeRegistrations=useMemo(()=>{
    const term=search.trim().toLowerCase();
    return roster.map(person=>({...person,categories:person.categories.filter(({registration:r})=>category==="all"||r.categoryId===category)}))
      .filter(person=>person.categories.length&&(!term||[person.name,person.email,...person.categories.map(c=>c.registration.categoryName)].join(" ").toLowerCase().includes(term)));
  },[roster,category,search]);
  const categories = useMemo(() => {
    const rows = new Map<string, string>();
    (registrations?.registrations ?? []).forEach((r) => rows.set(r.categoryId, r.categoryName));
    return [...rows.entries()];
  }, [registrations]);

  if (!tournamentId) {
    return <main className="dashboard tournament-list-page organizer-console">
      <section className="dashboard-head"><div><div className="eyebrow">HUAU / ORGANIZADOR</div><h1>{tr(locale, "Mis torneos asignados", "My assigned tournaments")}</h1><p>{tr(locale, "Administrá las inscripciones y cobros de tus eventos, sin acceder a otros torneos del complejo.", "Manage registrations and payments for your events, without access to other venue tournaments.")}</p></div></section>
      {listError && <p role="alert" className="h3-error">{listError}</p>}
      {!tournaments && !listError && <section className="panel"><p>{tr(locale, "Cargando torneos…", "Loading tournaments…")}</p></section>}
      {tournaments?.length === 0 && <section className="panel"><p>{tr(locale, "No tenés torneos asignados todavía. La asignación se realiza desde HUAU por email verificado.", "You have no assigned tournaments yet. HUAU assigns them to verified email accounts.")}</p></section>}
      <div className="tournament-card-list">{tournaments?.map((tournament) => <button className="tournament-card organizer-tournament-card" key={tournament.id} onClick={() => go(`/organizer/tournaments/${encodeURIComponent(tournament.id)}`)}><div><span className="pill">{tournament.organizationName}</span><h3>{tournament.name}</h3><p>{date(tournament.startAt, locale)} · {tournament.status.replaceAll("_", " ")}</p></div><div className="tournament-card-meta"><strong>{tr(locale, "Administrar", "Manage")}</strong><span>{tournament.canOperateDay ? tr(locale, "Jornada habilitada", "Day access enabled") : tr(locale, "Administración previa", "Pre-event administration")}</span></div></button>)}</div>
    </main>;
  }
  if (listError) return <main className={`dashboard organizer-console${section==="day"?" organizer-operating":""}`}><p role="alert" className="h3-error">{listError}</p></main>;
  if (!tournaments) return <main className={`dashboard organizer-console${section==="day"?" organizer-operating":""}`}><section className="panel">{tr(locale, "Comprobando acceso…", "Checking access…")}</section></main>;
  if (!selected) return <main className={`dashboard organizer-console${section==="day"?" organizer-operating":""}`}><section className="panel"><h2>{tr(locale, "Torneo no asignado", "Tournament not assigned")}</h2><p>{tr(locale, "Este torneo no figura entre tus asignaciones activas.", "This tournament is not among your active assignments.")}</p><button className="ghost" onClick={() => go("/organizer")}>{tr(locale, "Volver a mis torneos", "Back to my tournaments")}</button></section></main>;

  if (new URLSearchParams(window.location.search).get("view") === "tv" && selected.canOperateDay) return <TournamentOrganizerDay locale={locale} tournamentId={selected.id} />;
  const submitted = payments?.orders.filter((order) => order.attempts.some((attempt) => attempt.status === "submitted")) ?? [];
  return <main className={`dashboard organizer-console${section==="day"?" organizer-operating":""}`}>
    <button className="section-back" onClick={() => go("/organizer")}>← {tr(locale, "Mis torneos", "My tournaments")}</button>
    <section className="dashboard-head organizer-heading"><div><div className="eyebrow">HUAU / {selected.organizationName}</div><h1>{selected.name}</h1><p>{date(selected.startAt, locale)} · {selected.status.replaceAll("_", " ")}</p></div><a href={`/tournaments/${encodeURIComponent(selected.slug)}`} target="_blank" rel="noreferrer" className="ghost organizer-public-link">{tr(locale, "Ver página pública", "View public page")}</a></section>
    <div className="admin-module-strip" role="tablist" aria-label={tr(locale, "Secciones del organizador", "Organizer sections")}>
      {(["registrations", "payments", "published", ...(selected.canOperateDay ? ["day" as const] : [])] as const).map((tab) => <button type="button" role="tab" aria-selected={section === tab} className={section === tab ? "active" : ""} key={tab} onClick={() => { setSection(tab); setError(""); setNotice(""); setWarning(""); if(tab === "day" && section !== "day") window.scrollTo({ top:0, left:0, behavior:"auto" }); }}>
        {tab === "registrations" ? tr(locale, "Inscripciones", "Registrations") : tab === "payments" ? tr(locale, "Pagos y comprobantes", "Payments & proofs") : tab === "published" ? tr(locale, "Información publicada", "Published information") : tr(locale, "Día de torneo", "Tournament day")}
      </button>)}
    </div>
    <AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={notice} warning={warning} onDismiss={()=>{setError("");setNotice("");setWarning("");}}/>
    {section === "registrations" && <section className="organizer-stack">
      <div className="organizer-section-head"><div><h2>{tr(locale, "Inscripciones del torneo", "Tournament registrations")}</h2><p className="muted">{tr(locale, "Una persona por ficha. Inscripción, estado deportivo y pago se muestran por separado.", "One card per person. Registration, sporting status and payment are separate.")}</p></div><button className="ghost" disabled={!!busy} onClick={() => void Promise.all([loadRegistrations(),loadPayments()])}>{tr(locale, "Actualizar", "Refresh")}</button></div>
      <div className="organizer-filter-row"><label>{tr(locale, "Buscar", "Search")}<input type="search" placeholder={tr(locale, "Nombre o email…", "Name or email…")} value={search} onChange={(e) => setSearch(e.target.value)}/></label><label>{tr(locale, "Categoría", "Category")}<select value={category} onChange={(e) => setCategory(e.target.value)}><option value="all">{tr(locale, "Todas", "All")}</option>{categories.map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label></div>
      {!registrations && !error && <article className="panel">{tr(locale, "Cargando inscripciones…", "Loading registrations…")}</article>}
      {registrations && activeRegistrations.length === 0 && <article className="panel"><p>{tr(locale, "No hay inscripciones para este filtro.", "No registrations match this filter.")}</p></article>}
      {registrations&&<div className="payment-kpis organizer-kpis"><div><span>{tr(locale,"Personas inscritas (sin espera/borradores)","Registered people (excluding waitlist/draft)")}</span><strong>{registeredCount}</strong></div><div><span>{tr(locale,"Fichas visibles","Visible people")}</span><strong>{activeRegistrations.length}</strong></div></div>}
      <div className="organizer-card-stack">{activeRegistrations.map(person=><article className="panel organizer-person-card" key={person.key}>
        <div><strong>{person.name}</strong>{person.email&&<div className="muted">{person.email}</div>}</div>
        {person.categories.map(({registration,payment,orders})=><div key={registration.categoryId} className="organizer-category">
        <div className="payment-order-head"><div><strong>{registration.categoryName}</strong><span>{registration.entryName??"—"}</span><span>{tr(locale,"Inscripción","Registration")}: {registration.status.replaceAll("_"," ")}</span><span>{tr(locale,"Estado deportivo","Sporting status")}: {registration.entryStatus?.replaceAll("_"," ")??tr(locale,"Sin cuadro","Not assigned")}</span></div>
        <div><span className="payment-status">{payments?paymentLabels[payment][locale==="es"?0:1]:tr(locale,"Cargando pago…","Loading payment…")}</span>{registration.finalAmountMinor!==undefined&&<strong>{money(registration.finalAmountMinor,registration.currency)}</strong>}</div></div>
        {orders.flatMap(order=>order.attempts.filter(a=>a.proofId).map(a=><a className="ghost small" key={`${order.id}:${a.proofId}`} href={`/api/payment-proofs/${encodeURIComponent(a.proofId!)}`} target="_blank" rel="noreferrer">{tr(locale,"Comprobante","Proof")}: {a.proofName??a.method} · {a.status}</a>))}
        <div className="organizer-card-actions">{canOfferOrganizerCourtesy(registration) && payments && !orders.some(o=>["pending_review","paid","partially_refunded","refunded"].includes(o.status)||o.attempts.some(a=>a.method==="mercado_pago"&&["created","pending"].includes(a.status))) && <button className="ghost small" disabled={!!busy} onClick={() => { setCourtesyId(registration.id); setCourtesyReason(""); }}>{tr(locale, "Exonerar por cortesía", "Grant courtesy")}</button>}</div>
        {courtesyId === registration.id && <form className="organizer-inline-form" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void mutate(registration.id, `/api/organizer/registrations/${encodeURIComponent(registration.id)}/courtesy`, { kind: "courtesy", note: courtesyReason.trim() }); }}><label>{tr(locale, "Motivo de la cortesía", "Courtesy reason")}<textarea required minLength={3} value={courtesyReason} onChange={(event) => setCourtesyReason(event.target.value)} placeholder={tr(locale, "Ej.: invitación de la organización", "E.g. organizer invitation")}/></label><div className="organizer-card-actions"><button type="submit" className="light small" disabled={!!busy || courtesyReason.trim().length < 3}>{tr(locale, "Confirmar cortesía", "Confirm courtesy")}</button><button type="button" className="ghost small" onClick={() => setCourtesyId("")}>{tr(locale, "Cancelar", "Cancel")}</button></div></form>}
        </div>)}
      </article>)}</div>
    </section>}
    {section === "payments" && <section className="organizer-stack">
      <div className="organizer-section-head"><div><h2>{tr(locale, "Pagos y comprobantes", "Payments & proofs")}</h2><p className="muted">{tr(locale, "Confirmá cobros recibidos y revisá comprobantes sin modificar la configuración del torneo.", "Confirm received payments and review proofs without changing tournament settings.")}</p></div><button className="ghost" disabled={!!busy} onClick={() => void loadPayments()}>{tr(locale, "Actualizar", "Refresh")}</button></div>
      {payments && Object.entries(payments.summaryByCurrency).map(([currency,summary])=><div key={currency} className="payment-kpis organizer-kpis"><div><span>{tr(locale,"Esperado","Expected")}</span><strong>{money(summary.expectedMinor,currency)}</strong></div><div><span>{tr(locale,"Cobrado","Paid")}</span><strong>{money(summary.paidMinor,currency)}</strong></div><div><span>{tr(locale,"Pendiente","Pending")}</span><strong>{money(summary.pendingMinor,currency)}</strong></div><div><span>{tr(locale,"En revisión","Review")}</span><strong>{money(summary.reviewMinor,currency)}</strong></div></div>)}
      {!payments && !error && <article className="panel">{tr(locale, "Cargando pagos…", "Loading payments…")}</article>}
      {payments && payments.orders.length === 0 && <article className="panel"><p>{tr(locale, "No hay cobros para mostrar.", "No payment orders to show.")}</p></article>}
      {payments && submitted.length > 0 && <p className="muted">{submitted.length} {tr(locale, "órdenes con comprobantes enviados", "orders with submitted proofs")}</p>}
      <div className="organizer-card-stack">{payments?.orders.map((order) => <article className="panel organizer-person-card" key={order.id}>
        <div className="payment-order-head"><div><strong>{order.payerName}</strong><span>{order.payerEmail || "—"}</span><span>{order.items.map((item) => item.label).join(" · ")}</span></div><div><span className={`payment-status status-${order.status}`}>{order.status.replaceAll("_", " ")}</span><strong>{money(order.totalAmountMinor, order.currency)}</strong></div></div>
        <div className="organizer-card-actions">{canMarkOrganizerPaid(order) && order.selectedMethod!=="mercado_pago" && !order.attempts.some(a=>a.method==="mercado_pago"&&["created","pending"].includes(a.status)) && <button className="ghost small" disabled={!!busy} onClick={() => { setManualOrderId(order.id); setManualNote(""); }}>{tr(locale, "Registrar pago recibido", "Record received payment")}</button>}</div>
        {order.attempts.filter((attempt) => attempt.status === "submitted").map((attempt) => <div className="organizer-proof" key={attempt.id}><span>{tr(locale, "Comprobante", "Proof")}: {attempt.proofName || attempt.method}</span><div className="organizer-card-actions">{attempt.proofId && <a className="ghost small" href={`/api/payment-proofs/${encodeURIComponent(attempt.proofId)}`} target="_blank" rel="noreferrer">{tr(locale, "Ver comprobante", "View proof")}</a>}<button className="light small" disabled={!!busy} onClick={() => { if (window.confirm(tr(locale, "¿Confirmar este cobro tras revisar el comprobante?", "Confirm this payment after reviewing its proof?"))) void mutate(attempt.id, `/api/organizer/payment-attempts/${encodeURIComponent(attempt.id)}/review`, { decision: "approve" }); }}>{tr(locale, "Aprobar", "Approve")}</button><button className="ghost small" disabled={!!busy} onClick={() => { setReviewId(attempt.id); setReviewNote(""); }}>{tr(locale, "Rechazar", "Reject")}</button></div>{reviewId === attempt.id && <form className="organizer-inline-form" onSubmit={(event) => { event.preventDefault(); void mutate(attempt.id, `/api/organizer/payment-attempts/${encodeURIComponent(attempt.id)}/review`, { decision: "reject", note: reviewNote.trim() }); }}><label>{tr(locale, "Motivo del rechazo", "Reason for rejection")}<textarea required value={reviewNote} onChange={(event) => setReviewNote(event.target.value)}/></label><div className="organizer-card-actions"><button className="light small" disabled={!!busy || !reviewNote.trim()}>{tr(locale, "Confirmar rechazo", "Confirm rejection")}</button><button className="ghost small" type="button" onClick={() => setReviewId("")}>{tr(locale, "Cancelar", "Cancel")}</button></div></form>}</div>)}
        {manualOrderId === order.id && <form className="organizer-inline-form" onSubmit={(event) => { event.preventDefault(); void mutate(order.id, `/api/organizer/payment-orders/${encodeURIComponent(order.id)}/mark-paid`, { method: manualMethod, note: manualNote.trim() }); }}><label>{tr(locale, "Medio recibido", "Received method")}<select value={manualMethod} onChange={(event) => setManualMethod(event.target.value as "cash" | "bank_transfer")}><option value="bank_transfer">{tr(locale, "Transferencia", "Bank transfer")}</option><option value="cash">{tr(locale, "Efectivo", "Cash")}</option></select></label><label>{tr(locale, "Observación (opcional)", "Note (optional)")}<input value={manualNote} onChange={(event) => setManualNote(event.target.value)} /></label><div className="organizer-card-actions"><button className="light small" disabled={!!busy}>{tr(locale, "Confirmar cobro", "Confirm payment")}</button><button type="button" className="ghost small" onClick={() => setManualOrderId("")}>{tr(locale, "Cancelar", "Cancel")}</button></div></form>}
      </article>)}</div>
    </section>}
    {section === "day" && selected.canOperateDay && <TournamentOrganizerDay locale={locale} tournamentId={selected.id} />}
    {section === "published" && <section className="organizer-stack"><article className="panel"><div className="eyebrow">HUAU / PUBLIC</div><h2>{tr(locale, "Grupos, cuadros y cronograma", "Groups, brackets & schedule")}</h2><p>{tr(locale, "Ves la misma información publicada que los jugadores. No podés cambiar grupos, formatos ni cronogramas desde este panel.", "You see the same published information as players. Groups, formats and schedules cannot be edited here.")}</p><a className="ghost organizer-public-link" href={`/tournaments/${encodeURIComponent(selected.slug)}`} target="_blank" rel="noreferrer">{tr(locale, "Abrir vista pública", "Open public view")}</a></article><article className="panel"><h2>{tr(locale, "Día de torneo", "Tournament day")}</h2><p>{selected.canOperateDay ? tr(locale, "HUAU habilitó tu permiso de jornada. Podés consultar cronograma y cuadros, cargar marcadores y publicar resultados desde Día de torneo.", "HUAU enabled your day permission. You can view the schedule and brackets, enter scores and publish results from Tournament Day.") : tr(locale, "La carga de resultados todavía no está habilitada para esta cuenta.", "Result entry is not yet enabled for this account.")}</p></article></section>}
  </main>;
}

import { AdminActionNotice, showActionNotice } from "./AdminActionNotice";
import { paymentTargetsFromResult, reconcilePaymentTargets } from "./PaymentSyncProtocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { Locale } from "./i18n";
import { formatAdminDuprRating, parseAdminDuprRating } from "./AdminDuprRating";
import { ManualGroupingPanel } from "./ManualGroupingPanel";
import { OnlineGroupingPanel } from "./OnlineGroupingPanel";

type Category = {
  id: string;
  name: string;
  entryType: "individual" | "pair" | "team";
};

type Player = {
  id: string;
  organizationPersonId: string | null;
  userId: string | null;
  displayName: string;
  club: string;
  contact: string;
  sportGender: "male" | "female" | "unspecified";
  duprSingles: number;
  duprDoubles: number;
  duprId?: string | null;
  accountEmail?: string | null;
  phone?: string | null;
  playerStatus: "pending" | "confirmed";
  notes: string;
};

type Assignment = { playerProfileId: string; categoryId: string; partnerProfileId: string | null };

type RegistrationMember = { personId: string; name: string; email: string | null; memberRole: string; status: string; userId: string | null };
type AdminRegistration = {
  id: string;
  userId: string | null;
  isManual?: boolean;
  manualProfileId?: string;
  registrationNumber: number;
  status: string;
  categoryId: string;
  categoryName: string;
  entryType: "individual" | "pair" | "team";
  entryName: string | null;
  groupingState: "ready" | "free" | "paired" | "captain" | "member";
  finalAmountMinor: number;
  baseAmountMinor: number;
  discountMinor: number;
  currency: string | null;
  covered: boolean;
  userName: string;
  userEmail: string;
  members: RegistrationMember[];
};

type PaymentOrder = {
  id: string;
  payerKind: "user" | "manual_profile";
  payerUserId: string | null;
  payerProfileId: string | null;
  payerName: string;
  payerEmail: string | null;
  currency: string;
  totalAmountMinor: number;
  amountPaidMinor: number;
  amountRefundedMinor: number;
  status: "draft" | "awaiting_payment" | "pending_review" | "paid" | "cancelled" | "partially_refunded" | "refunded";
  selectedMethod: "mercado_pago" | "bank_transfer" | "cash" | null;
  items: Array<{ id: string; registrationId: string | null; playerProfileId: string | null; categoryId: string | null; label: string; amountMinor: number }>;
};

type Participant = {
  key: string;
  userId: string | null;
  player: Player | null;
  name: string;
  email: string;
  registrations: AdminRegistration[];
  orders: PaymentOrder[];
};

type Props = {
  tournamentId: string;
  locale: Locale;
  players: Player[];
  categories: Category[];
  playerCategories: Assignment[];
  onCompetitionChanged: () => Promise<void>;
  onRatingsSaved: (profileId:string,ratings:{duprSingles:number;duprDoubles:number}) => void;
  onDuprIdSaved: (profileId:string,duprId:string|null) => void;
  onRatingsSaving: (saving:boolean) => boolean;
  openPayments: () => void;
  manualRefreshOnly?: boolean;
};

class ParticipantApiError extends Error {
  constructor(public code: string, public impact?: string) { super(code); }
}
const tr = (locale: Locale, es: string, en: string) => locale === "es" ? es : en;
const money = (minor: number, currency: string | null) => new Intl.NumberFormat("es-UY", { style: "currency", currency: currency || "UYU", maximumFractionDigits: 0 }).format(Math.max(0, minor) / 100);

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  let payload: T & { code?: string; impact?: string; message?: string };
  try { payload = await response.json() as typeof payload; }
  catch { throw new ParticipantApiError(`HTTP_${response.status}_NON_JSON`); }
  if (!response.ok) throw new ParticipantApiError(payload.message || payload.code || `HTTP_${response.status}`, payload.impact);
  return payload;
}

async function withImpact<T>(locale: Locale, path: string, method: "POST" | "PUT" | "DELETE", body: Record<string, unknown>): Promise<T> {
  try {
    return await api<T>(path, { method, body: JSON.stringify(body) });
  } catch (error) {
    if (error instanceof ParticipantApiError && error.code === "STRUCTURE_CHANGE_CONFIRM_REQUIRED") {
      const fallback = tr(locale, "Este cambio modifica el armado competitivo. HUAU guardará el estado necesario antes de continuar. ¿Confirmar?", "This changes the competition setup. HUAU will preserve the required state before continuing. Confirm?");
      if (!window.confirm(error.impact || fallback)) throw error;
      return api<T>(path, { method, body: JSON.stringify({ ...body, confirmImpact: true }) });
    }
    throw error;
  }
}

function registrationLabel(rows: AdminRegistration[], locale: Locale) {
  if (!rows.length) return tr(locale, "Manual", "Manual");
  const current = rows.filter((row) => !["cancelled", "rejected"].includes(row.status));
  if (current.some((row) => row.status === "confirmed")) return tr(locale, "Confirmada", "Confirmed");
  if (current.length) return tr(locale, "En proceso", "In progress");
  return tr(locale, "Historial", "History");
}
function registrationTone(rows: AdminRegistration[]) {
  if (!rows.length) return "neutral";
  const current = rows.filter((row) => !["cancelled", "rejected"].includes(row.status));
  if (current.some((row) => row.status === "confirmed")) return "strong";
  if (current.length) return "pending";
  return "history";
}
function paymentLabel(orders: PaymentOrder[], locale: Locale) {
  if (!orders.length) return tr(locale, "Sin cobro", "No charge");
  if (orders.some((order) => order.status === "pending_review")) return tr(locale, "En revisión", "Under review");
  if (orders.some((order) => ["draft", "awaiting_payment"].includes(order.status))) return tr(locale, "Pendiente", "Pending");
  if (orders.some((order) => order.status === "paid")) return tr(locale, "Pagado", "Paid");
  if (orders.some((order) => order.status === "partially_refunded")) return tr(locale, "Devuelto parcial", "Partially refunded");
  if (orders.every((order) => order.status === "refunded")) return tr(locale, "Devuelto", "Refunded");
  return orders[0]?.status.replaceAll("_", " ") || tr(locale, "Sin cobro", "No charge");
}
function paymentTone(orders: PaymentOrder[]) {
  if (orders.some((order) => order.status === "pending_review")) return "pending";
  if (orders.some((order) => ["draft", "awaiting_payment"].includes(order.status))) return "pending";
  if (orders.some((order) => order.status === "paid")) return "strong";
  if (orders.some((order) => ["refunded", "partially_refunded"].includes(order.status))) return "history";
  return "neutral";
}
function groupingLabel(registration: AdminRegistration, locale: Locale) {
  if (registration.entryType === "individual") return tr(locale, "Individual", "Individual");
  if (registration.entryType === "pair") {
    return registration.groupingState === "paired" ? registration.members.map((member) => member.name).join(" / ") : tr(locale, "Libre · buscando pareja", "Free · looking for partner");
  }
  return registration.entryName ? `${registration.entryName} · ${registration.groupingState}` : tr(locale, "Libre · sin equipo", "Free · no team");
}

export function TournamentParticipantsAdmin({ tournamentId, locale, players, categories, playerCategories, onCompetitionChanged, onRatingsSaved, onDuprIdSaved, onRatingsSaving, openPayments, manualRefreshOnly = false }: Props) {
  const [registrations, setRegistrations] = useState<AdminRegistration[]>([]);
  const [orders, setOrders] = useState<PaymentOrder[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "current" | "pending" | "history">("all");
  const [showCreate, setShowCreate] = useState(false);
  const [publicUrl, setPublicUrl] = useState("");

  const load = useCallback(async (afterAction = false) => {
    try {
      const registrationData = await api<{ ok: true; registrations: AdminRegistration[]; publicUrl: string }>(`/api/admin/tournaments/${tournamentId}/registrations`);
      setRegistrations(registrationData.registrations);
      setPublicUrl(registrationData.publicUrl);
      const paymentData = await api<{ ok: true; orders: PaymentOrder[] }>(`/api/admin/tournaments/${tournamentId}/payments`);
      setOrders(paymentData.orders);
      setError("");
    } catch (e) {
      if (afterAction) setWarning(current => current || tr(locale,"Operación guardada. No se pudo actualizar el listado; actualizá antes de repetir.","Action saved. Could not refresh the list; refresh before repeating."));
      else setError(e instanceof Error ? e.message : "PARTICIPANTS_LOAD_FAILED");
    }
  }, [tournamentId,locale]);
  useEffect(() => { if (!manualRefreshOnly) void load(); }, [load, manualRefreshOnly]);

  const refreshTimer = useRef<number | null>(null);
  const competitionRefreshPending = useRef(false);
  const actionInFlight = useRef(false);
  const scheduleRefresh = useCallback((competitionChanged = false) => {
    if (competitionChanged) competitionRefreshPending.current = true;
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      const refreshCompetition = competitionRefreshPending.current;
      competitionRefreshPending.current = false;
      if (refreshCompetition) void onCompetitionChanged();
      void load(true);
    }, 180);
  }, [load, onCompetitionChanged]);
  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
  }, []);

  const participants = useMemo(() => {
    const map = new Map<string, Participant>();
    const ensure = (key: string, seed: Omit<Participant, "key" | "registrations" | "orders">) => {
      const current = map.get(key);
      if (current) return current;
      const next: Participant = { key, ...seed, registrations: [], orders: [] };
      map.set(key, next);
      return next;
    };

    players.forEach((player) => {
      const key = player.userId ? `user:${player.userId}` : `profile:${player.id}`;
      ensure(key, { userId: player.userId, player, name: player.displayName, email: player.contact });
    });
    registrations.forEach((registration) => {
      const key = registration.isManual && registration.manualProfileId ? `profile:${registration.manualProfileId}` : `user:${registration.userId}`;
      const row = ensure(key, { userId: registration.userId, player: registration.manualProfileId ? players.find((candidate)=>candidate.id===registration.manualProfileId)??null : players.find((candidate) => candidate.userId === registration.userId) ?? null, name: registration.userName, email: registration.userEmail });
      row.registrations.push(registration);
      if (!row.name) row.name = registration.userName;
      if (!row.email) row.email = registration.userEmail;
    });
    orders.forEach((order) => {
      const key = order.payerKind === "user" && order.payerUserId ? `user:${order.payerUserId}` : order.payerProfileId ? `profile:${order.payerProfileId}` : `payment:${order.id}`;
      const linkedPlayer = order.payerProfileId ? players.find((candidate) => candidate.id === order.payerProfileId) ?? null : order.payerUserId ? players.find((candidate) => candidate.userId === order.payerUserId) ?? null : null;
      const row = ensure(key, { userId: order.payerUserId, player: linkedPlayer, name: linkedPlayer?.displayName || order.payerName, email: linkedPlayer?.contact || order.payerEmail || "" });
      row.orders.push(order);
    });
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, locale === "es" ? "es" : "en"));
  }, [locale, orders, players, registrations]);

  const filtered = useMemo(() => participants.filter((participant) => {
    const currentRegs = participant.registrations.filter((row) => !["cancelled", "rejected"].includes(row.status));
    const pending = currentRegs.some((row) => row.status !== "confirmed") || participant.orders.some((order) => ["draft", "awaiting_payment", "pending_review"].includes(order.status));
    const historical = !participant.player && currentRegs.length === 0 && (participant.registrations.length > 0 || participant.orders.some((order) => ["cancelled", "partially_refunded", "refunded"].includes(order.status)));
    if (filter === "all" && historical) return false;
    if (filter === "current" && !(participant.player || currentRegs.length > 0)) return false;
    if (filter === "pending" && !pending) return false;
    if (filter === "history" && !historical) return false;
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    const haystack = [participant.name, participant.email, participant.player?.club ?? "", ...participant.registrations.map((row) => row.categoryName), ...participant.orders.flatMap((order) => order.items.map((item) => item.label))].join(" ").toLowerCase();
    return haystack.includes(needle);
  }), [filter, participants, query]);

  const counts = useMemo(() => ({
    all: participants.filter((participant) => {
      const currentRegs = participant.registrations.filter((row) => !["cancelled", "rejected"].includes(row.status));
      const historical = !participant.player && currentRegs.length === 0 && (participant.registrations.length > 0 || participant.orders.some((order) => ["cancelled", "partially_refunded", "refunded"].includes(order.status)));
      return !historical;
    }).length,
    current: participants.filter((participant) => participant.player || participant.registrations.some((row) => !["cancelled", "rejected"].includes(row.status))).length,
    pending: participants.filter((participant) => participant.registrations.some((row) => !["confirmed", "cancelled", "rejected"].includes(row.status)) || participant.orders.some((order) => ["draft", "awaiting_payment", "pending_review"].includes(order.status))).length,
    history: participants.filter((participant) => !participant.player && !participant.registrations.some((row) => !["cancelled", "rejected"].includes(row.status)) && (participant.registrations.length > 0 || participant.orders.some((order) => ["cancelled", "partially_refunded", "refunded"].includes(order.status)))).length,
  }), [participants]);

  const act = async (key: string, fn: () => Promise<unknown>, message = "", competitionChanged = false, refresh = true) => {
    if (actionInFlight.current) return false;
    actionInFlight.current = true;
    setBusy(key); setError(""); setNotice(""); setWarning("");
    try {
      const result = await fn();
      const targets = paymentTargetsFromResult(result);
      const targetPending = targets ? !(await reconcilePaymentTargets(targets)) : false;
      const paymentPending = targetPending || (result !== null && typeof result === "object" && "paymentSyncPending" in result && result.paymentSyncPending === true);
      if (paymentPending) setWarning(tr(locale,"Inscripción conservada. No se pudo reconciliar el cobro con seguridad. Revisá Pagos y usá Reconciliar cobros de esta persona.","Registration preserved. Payment could not be safely reconciled. Review Payments and use Reconcile this person's charges."));
      else if (message) setNotice(message);
      if (refresh) scheduleRefresh(competitionChanged);
      return true;
    } catch (e) {
      const code=e instanceof Error ? e.message : "PARTICIPANT_ACTION_FAILED";
      const explanations:Record<string,string>={
        PLATFORM_ADMIN_REQUIRED:tr(locale,"Solo administración de plataforma puede modificar la identidad DUPR global.","Only platform administrators may edit the global DUPR identity."),
        DUPR_RATING_CHANGED_REFRESH:tr(locale,"El DUPR cambió desde que abriste la ficha. Recargá la página antes de volver a guardar.","The DUPR changed since the profile opened. Reload before saving again."),
        DUPR_ID_CHANGED_REFRESH:tr(locale,"El ID cambió desde que abriste la ficha. Actualizá antes de volver a guardar.","The ID changed since the profile opened. Refresh before saving again."),
        DUPR_ID_IN_USE_OR_CHANGED:tr(locale,"Ese DUPR ID ya está asignado a otro participante o cuenta, o la ficha cambió. Verificá y actualizá.","That DUPR ID is assigned to another participant or account, or the profile changed. Verify and refresh."),
        INVALID_DUPR_RATING:tr(locale,"Ingresá el DUPR exacto, de 0 a 8 y hasta tres decimales (ej. 3,145). Dejá vacío si es NR.","Enter the exact DUPR, from 0 to 8 with up to three decimals (e.g. 3.145). Leave blank for NR."),
        INVALID_DUPR_ID:tr(locale,"Ingresá solamente el código DUPR, sin URL ni espacios internos.","Enter only the DUPR code, without a URL or internal spaces."),
        MANUAL_ADDITION_PAYMENT_REVIEW_REQUIRED:tr(locale,"No se agregó la categoría: hay actividad financiera protegida. Revisá el cobro antes de ampliar la inscripción.","Category not added: protected payment activity requires review before expanding the registration."),
        MANUAL_CATEGORY_CHANGED_REFRESH:tr(locale,"La ficha o categoría cambió durante el alta. Actualizá y volvé a intentar.","Profile or category changed during registration. Refresh and try again."),
        MAX_CATEGORIES_REACHED:tr(locale,"Alcanzó el máximo de categorías del torneo.","Tournament category limit reached."),
        COMPETITION_STRUCTURE_LOCKED:tr(locale,"La categoría o torneo tiene una estructura competitiva bloqueada.","The category or tournament has a locked competition structure."),
        MANUAL_PAYMENT_REVIEW_REQUIRED:tr(locale,"Hay actividad de pago: revisá Pagos antes de cancelar.","Payment activity exists: review Payments before cancelling."),
        MANUAL_GROUP_OR_ENTRY_REVIEW_REQUIRED:tr(locale,"Primero resolvé la pareja o entrada competitiva existente.","Resolve the existing pair or competition entry first."),
        MANUAL_CANCELLATION_REVIEW_REQUIRED:tr(locale,"No se canceló: revisá estructura, pareja, invitaciones y tarifa base de las demás categorías.","Not cancelled: review the structure, partner, invitations and base pricing of other categories."),
      };
      setError(explanations[code]??code);return false;
    }
    finally { actionInFlight.current=false; setBusy(""); }
  };

  const linkedRegistration = (participant: Participant, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!participant.player || actionInFlight.current) return;
    const form=new FormData(event.currentTarget);
    const categoryId=String(form.get("adminCategoryId")||"");
    const reason=String(form.get("adminDuprReason")||"").trim();
    const category=categories.find(row=>row.id===categoryId);
    if (!category) return;
    const prompt = participant.userId
      ? tr(locale,`¿Inscribir a ${participant.name} en ${category.name}? Se aplicará el precio reglamentario actual; si ya tenía un cobro manual impago y sin actividad, se reemplazará por el cobro de su cuenta.`,`Register ${participant.name} in ${category.name}? Current pricing applies; an untouched unpaid manual charge will be replaced by the account charge.`)
      : tr(locale,`¿Inscribir a ${participant.name} en ${category.name}? Se conservarán las otras categorías y parejas; se aplicará la tarifa vigente.`,`Register ${participant.name} in ${category.name}? Existing categories and partners are preserved; current pricing applies.`);
    if (!window.confirm(prompt)) return;
    const endpoint = participant.userId ? "linked-registration" : "manual-category-add";
    void act(`register-${participant.player.id}`,()=>api(`/api/admin/tournaments/${tournamentId}/${endpoint}`,{method:"POST",body:JSON.stringify({profileId:participant.player!.id,categoryId,reason})}),tr(locale,"Inscripción administrativa registrada y cobro reconciliado.","Administrative registration saved and payment reconciled."),true);
  };
  const reconcileLinkedPayment = (participant: Participant) => {
    if (!participant.player || !participant.userId) return;
    void act(`payment-${participant.player.id}`,()=>api(`/api/admin/tournaments/${tournamentId}/linked-registration`,{method:"POST",body:JSON.stringify({profileId:participant.player!.id,action:"sync_payment"})}),tr(locale,"Cobros de esta persona reconciliados.","This person's charges reconciled."),false);
  };

  const correctDuprId = (participant: Participant, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!participant.player || actionInFlight.current) return;
    const value=String(new FormData(event.currentTarget).get("correctedDuprId")??"").trim();
    const previous=participant.player.duprId??null;
    if ((value||null)===previous) return;
    const scope=participant.userId?tr(locale,"su cuenta HUAU global","their global HUAU account"):tr(locale,"su ficha de este torneo","their profile in this tournament");
    if (!window.confirm(tr(locale,`¿Cambiar el DUPR ID de ${participant.name} de ${previous||"sin ID"} a ${value||"sin ID"}? Se modifica ${scope}, no sus ratings ni pagos.`,`Change ${participant.name}'s DUPR ID from ${previous||"no ID"} to ${value||"no ID"}? This changes ${scope}, not ratings or payments.`))) return;
    if(!onRatingsSaving(true))return;
    const profileId=participant.player.id;
    void act(`dupr-${profileId}`,async()=>{
      const result=await api<{ok:true;duprId:string|null}>(`/api/admin/tournaments/${tournamentId}/participant-dupr-id`,{method:"POST",body:JSON.stringify({profileId,duprId:value,expectedDuprId:previous})});
      onDuprIdSaved(profileId,result.duprId);
      return result;
    },tr(locale,"DUPR ID actualizado.","DUPR ID updated."),false,false).finally(()=>onRatingsSaving(false));
  };

  const reconcileManualPayment = (participant: Participant) => {
    if (!participant.player || participant.userId) return;
    void act(`payment-${participant.player.id}`,()=>api(`/api/admin/tournament-players/${participant.player!.id}/payment-sync`,{method:"POST",body:"{}"}),tr(locale,"Cobros de esta persona reconciliados.","This person's charges reconciled."),false);
  };

  const readDuprRatings = (form: FormData) => {
    const duprSingles = parseAdminDuprRating(form.get("duprSingles"));
    const duprDoubles = parseAdminDuprRating(form.get("duprDoubles"));
    if (duprSingles === null || duprDoubles === null) {
      setNotice(""); setWarning("");
      setError(tr(locale,"Ingresá un DUPR de 0 a 8 con hasta tres decimales (ej. 3,145) o dejá el campo vacío si es NR.","Enter DUPR from 0 to 8 with up to three decimals (e.g. 3.145), or leave blank for NR."));
      return null;
    }
    return { duprSingles, duprDoubles };
  };

  const assignmentPayload = (form: FormData) => categories.filter((category) => form.get(`cat:${category.id}`) === "on").map((category) => ({
    categoryId: category.id,
    partnerProfileId: category.entryType === "pair" ? String(form.get(`partner:${category.id}`) || "") || null : null,
  }));

  const createManual = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const ratings = readDuprRatings(form); if (!ratings) return;
    const body = {
      displayName: [String(form.get("firstName")||"").trim(),String(form.get("lastName")||"").trim()].join(" ").trim(),
      manualAge: Number(form.get("manualAge")),
      duprId: String(form.get("manualDuprId") || "").trim(),
      club: String(form.get("club") || ""), contact: String(form.get("contact") || ""),
      sportGender: String(form.get("sportGender") || "unspecified"), ...ratings,
      playerStatus: "confirmed", notes: String(form.get("notes") || ""), assignments: assignmentPayload(form),
    };
    void (async () => {
      const ok = await act("create", () => withImpact(locale, `/api/admin/tournaments/${tournamentId}/players`, "POST", body), tr(locale, "Participante agregado al torneo.", "Participant added to the tournament."), true);
      if (ok) { formElement.reset(); setShowCreate(false); }
    })();
  };

  const saveRatings = (participant: Participant, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const player = participant.player;
    if (!player || actionInFlight.current) return;
    const ratings = readDuprRatings(new FormData(event.currentTarget)); if (!ratings) return;
    if (ratings.duprSingles===player.duprSingles && ratings.duprDoubles===player.duprDoubles) return;
    if(!onRatingsSaving(true))return;
    void act(`ratings-${player.id}`,async()=>{
      const result=await api<{ok:true;ratings:{duprSingles:number;duprDoubles:number};changed:boolean}>(`/api/admin/tournaments/${tournamentId}/players/${player.id}/dupr-ratings`,{method:"PUT",body:JSON.stringify({...ratings,expectedSingles:player.duprSingles,expectedDoubles:player.duprDoubles})});
      onRatingsSaved(player.id,result.ratings);
      return result;
    },tr(locale,"DUPR del torneo guardado.","Tournament DUPR saved."),false,false).finally(()=>onRatingsSaving(false));
  };

  const savePlayer = (participant: Participant, event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!participant.player) return;
    const form = new FormData(event.currentTarget);
    const body = {
      displayName: String(form.get("displayName") || ""), club: String(form.get("club") || ""), contact: String(form.get("contact") || ""),
      sportGender: String(form.get("sportGender") || "unspecified"),
      playerStatus: String(form.get("playerStatus") || "confirmed"), notes: String(form.get("notes") || ""), assignments: assignmentPayload(form),
    };
    void act(`save-${participant.player.id}`, () => withImpact(locale, `/api/admin/tournament-players/${participant.player!.id}`, "PUT", body), tr(locale, "Ficha competitiva actualizada.", "Competition profile updated."), true);
  };

  const removeFromSetup = (participant: Participant) => {
    if (!participant.player) return;
    const activeCount = participant.registrations.filter((row) => !["cancelled", "rejected"].includes(row.status)).length;
    const warning = tr(locale,
      `¿Quitar a ${participant.name} del armado competitivo?${activeCount ? ` Tiene ${activeCount} inscripción(es) activa(s), que NO se cancelarán.` : ""} Pagos, comprobantes e historial se conservan.`,
      `Remove ${participant.name} from competition setup?${activeCount ? ` They have ${activeCount} active registration(s), which will NOT be cancelled.` : ""} Payments, proofs and history are preserved.`);
    if (!window.confirm(warning)) return;
    void act(`remove-${participant.player.id}`, () => withImpact(locale, `/api/admin/tournament-players/${participant.player!.id}`, "DELETE", {}), tr(locale, "Ficha competitiva quitada. Inscripciones y pagos no cambiaron.", "Competition profile removed. Registrations and payments were not changed."), true);
  };

  const addOnlineToSetup = (participant: Participant) => {
    if (!participant.userId || participant.player) return;
    const activeAssignments = participant.registrations.filter((row) => !["cancelled", "rejected"].includes(row.status) && row.entryType !== "team").map((row) => ({ categoryId: row.categoryId, partnerProfileId: null }));
    const body = { sourceUserId: participant.userId, displayName: participant.name, contact: participant.email, assignments: activeAssignments, playerStatus: "confirmed" };
    void act(`setup-${participant.userId}`, () => withImpact(locale, `/api/admin/tournaments/${tournamentId}/players`, "POST", body), tr(locale, "Ficha competitiva recreada desde la cuenta HUAU.", "Competition profile recreated from the HUAU account."), true);
  };

  const cancelRegistration = (registration: AdminRegistration) => {
    if (registration.isManual) {
      if (!registration.manualProfileId || !window.confirm(tr(locale,`¿Cancelar solamente ${registration.categoryName} de ${registration.userName}? Se conserva la ficha y el historial. Si hay pagos, grupos o tarifas de paquete ambiguas, HUAU bloqueará la operación.`,`Cancel only ${registration.categoryName} for ${registration.userName}? The profile and history remain. Payments, groups or ambiguous package pricing will block the operation.`))) return;
      void act(registration.id,()=>api(`/api/admin/tournaments/${tournamentId}/manual-category-cancel`,{method:"POST",body:JSON.stringify({profileId:registration.manualProfileId,categoryId:registration.categoryId})}),tr(locale,"Inscripción manual cancelada; historial conservado.","Manual registration cancelled; history preserved."),true);
      return;
    }
    const confirmed = window.confirm(tr(
      locale,
      `¿Cancelar la inscripción #${registration.registrationNumber} de ${registration.categoryName}? Esto la quitará de esa categoría y actualizará el cobro pendiente. Si el pago ya está en revisión o cobrado, HUAU no borrará el registro financiero.`,
      `Cancel registration #${registration.registrationNumber} for ${registration.categoryName}? This removes it from that category and updates the pending charge. If payment is already under review or paid, HUAU will keep the financial record.`,
    ));
    if (!confirmed) return;
    void act(registration.id, async () => {
      try {
        return await api(`/api/admin/registrations/${registration.id}/cancel`, { method: "POST", body: "{}" });
      } catch (error) {
        if (error instanceof ParticipantApiError && error.code === "PAYMENT_UNDER_REVIEW") {
          throw new Error(tr(locale, "Ese pago está en revisión. Primero rechazá o resolvé el comprobante desde Pagos.", "That payment is under review. Reject or resolve the proof in Payments first."));
        }
        if (error instanceof ParticipantApiError && error.code === "REGISTRATION_HAS_PAYMENT") {
          throw new Error(tr(locale, "Esa inscripción ya tiene dinero cobrado. Gestioná primero la devolución o reversa desde Pagos para conservar la trazabilidad.", "This registration already has a recorded payment. Handle the refund or reversal in Payments first to preserve the audit trail."));
        }
        throw error;
      }
    }, tr(locale, "Inscripción cancelada. El cobro pendiente fue actualizado.", "Registration cancelled. The pending charge was updated."), true);
  };

  const promote = (registration: AdminRegistration) => void act(registration.id, () => api(`/api/admin/registrations/${registration.id}/promote`, { method: "POST", body: "{}" }), tr(locale, "Jugador promovido.", "Player promoted."), true);
  const discount = (registration: AdminRegistration) => {
    const value = window.prompt(tr(locale, "Descuento en pesos (ej. 200)", "Discount amount (e.g. 200)")); if (value === null) return;
    void act(registration.id, () => api(`/api/admin/registrations/${registration.id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "discount", amountMinor: Math.round(Number(value.replace(",", ".")) * 100) }) }), tr(locale, "Descuento actualizado.", "Discount updated."), true);
  };
  const courtesy = (registration: AdminRegistration) => {
    const note = window.prompt(tr(locale, "Motivo de cortesía (opcional)", "Courtesy reason (optional)")); if (note === null) return;
    void act(registration.id, () => api(`/api/admin/registrations/${registration.id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "courtesy", amountMinor: 0, note }) }), tr(locale, "Cortesía aplicada.", "Courtesy applied."), true);
  };
  const restoreCharge = (registration: AdminRegistration) => {
    if (!window.confirm(tr(locale, "¿Restaurar el importe original?", "Restore the original amount?"))) return;
    void act(registration.id, () => api(`/api/admin/registrations/${registration.id}/adjustment`, { method: "POST", body: JSON.stringify({ kind: "fixed_total", amountMinor: registration.baseAmountMinor, note: tr(locale, "Cortesía/descuento revertido por administrador", "Courtesy/discount reverted by administrator") }) }), tr(locale, "Cobro restaurado.", "Charge restored."), true);
  };

  return <section className="participant-admin">
    <article className="panel participant-admin-hero">
      <div className="participant-admin-title"><div><div className="eyebrow">TOURNAMENT PEOPLE</div><h2>{tr(locale, "Participantes", "Participants")}</h2><p className="muted">{tr(locale, "Una sola vista por persona. Inscripción, armado competitivo y pago siguen siendo estados separados, pero ya no tenés que perseguir al jugador por tres pestañas.", "One person-centric view. Registration, competition setup and payment remain separate states without making you chase a player across three tabs.")}</p></div><div className="form-actions">{manualRefreshOnly && <button className="ghost small" disabled={busy !== ""} onClick={() => void load()}>{tr(locale, "Actualizar inscripciones", "Refresh registrations")}</button>}<button className="ghost small" disabled={!publicUrl} onClick={() => { if (publicUrl) void navigator.clipboard.writeText(`${window.location.origin}${publicUrl}`).then(()=>showActionNotice(locale,"success",tr(locale,"Enlace copiado.","Link copied."))).catch(()=>showActionNotice(locale,"error",tr(locale,"No se pudo copiar el enlace.","Could not copy the link."))); }}>{tr(locale, "Copiar link de inscripción", "Copy registration link")}</button><button className="ghost small" onClick={openPayments}>{tr(locale, "Abrir bandeja de Pagos", "Open Payments queue")}</button><button className="light small" onClick={() => setShowCreate((value) => !value)}>{showCreate ? tr(locale, "Cerrar alta", "Close form") : tr(locale, "+ Agregar participante", "+ Add participant")}</button></div></div>
      {showCreate && <form className="participant-create-form" onSubmit={createManual}>
        <div className="participant-form-grid four"><ParticipantField name="firstName" label={tr(locale,"Nombre","First name")} required/><ParticipantField name="lastName" label={tr(locale,"Apellido","Last name")} required/><ParticipantField name="manualAge" label={tr(locale,"Edad al torneo","Age at event")} type="number" step="1" required/><ParticipantField name="contact" label={tr(locale, "Contacto (opcional)", "Contact (optional)")}/><ParticipantSelect name="sportGender" label={tr(locale, "Género deportivo", "Sport gender")} value="unspecified" options={[["unspecified",tr(locale,"Sin especificar","Unspecified")],["male",tr(locale,"Masculino","Male")],["female",tr(locale,"Femenino","Female")]]}/></div>
        <div className="participant-form-grid three"><ParticipantField name="manualDuprId" label="DUPR ID (opcional / optional)"/><AdminDuprField name="duprSingles" label="DUPR Singles"/><AdminDuprField name="duprDoubles" label="DUPR Doubles"/><ParticipantField name="notes" label={tr(locale,"Notas","Notes")}/></div>
        <ParticipantAssignments locale={locale} categories={categories} players={players} allowTeams/>
        <p className="muted">{tr(locale,"Inscripción excepcional, sin crear cuenta. Las categorías seleccionadas también cuentan en la página pública y generan cobros manuales.","Admin-assisted entry without an account; assigned categories count publicly and create manual payment orders.")}</p>
        <button className="light" disabled={busy === "create"}>{busy === "create" ? "…" : tr(locale,"Agregar participante","Add participant")}</button>
      </form>}
    </article>

    <AdminActionNotice locale={locale} busy={Boolean(busy)} error={error} notice={notice} warning={warning} onDismiss={()=>{setError("");setNotice("");setWarning("");}}/>

    <div className="participant-kpis"><button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}><strong>{counts.all}</strong><span>{tr(locale,"Todos","All")}</span></button><button className={filter === "current" ? "active" : ""} onClick={() => setFilter("current")}><strong>{counts.current}</strong><span>{tr(locale,"Vigentes","Current")}</span></button><button className={filter === "pending" ? "active" : ""} onClick={() => setFilter("pending")}><strong>{counts.pending}</strong><span>{tr(locale,"En proceso","In progress")}</span></button><button className={filter === "history" ? "active" : ""} onClick={() => setFilter("history")}><strong>{counts.history}</strong><span>{tr(locale,"Historial","History")}</span></button></div>
    <div className="participant-toolbar"><input value={query} onChange={(event: { target: { value: string } }) => setQuery(event.target.value)} placeholder={tr(locale,"Buscar por nombre, email, club o categoría…","Search name, email, club or category…")}/><span>{filtered.length} / {participants.length}</span></div>

    <div className="participant-list">{filtered.length ? filtered.map((participant) => <ParticipantCard key={participant.key} participant={participant} locale={locale} tournamentId={tournamentId} categories={categories} players={players} playerCategories={playerCategories} refreshAfterAssisted={() => scheduleRefresh(true)} busy={busy} savePlayer={savePlayer} saveRatings={saveRatings} correctDuprId={correctDuprId} linkedRegistration={linkedRegistration} reconcileLinkedPayment={reconcileLinkedPayment} reconcileManualPayment={reconcileManualPayment} removeFromSetup={removeFromSetup} addOnlineToSetup={addOnlineToSetup} cancelRegistration={cancelRegistration} promote={promote} discount={discount} courtesy={courtesy} restoreCharge={restoreCharge} openPayments={openPayments}/>) : <div className="empty-state">{tr(locale,"No hay participantes para este filtro.","No participants match this filter.")}</div>}</div>
  </section>;
}

function ParticipantCard({ participant, locale, tournamentId, categories, players, playerCategories, refreshAfterAssisted, busy, savePlayer, saveRatings, correctDuprId, linkedRegistration, reconcileLinkedPayment, reconcileManualPayment, removeFromSetup, addOnlineToSetup, cancelRegistration, promote, discount, courtesy, restoreCharge, openPayments }: {
  participant: Participant; locale: Locale; tournamentId: string; categories: Category[]; players: Player[]; playerCategories: Assignment[]; refreshAfterAssisted: () => void; busy: string;
  correctDuprId: (participant: Participant, event: FormEvent<HTMLFormElement>) => void;
  linkedRegistration: (participant: Participant, event: FormEvent<HTMLFormElement>) => void; reconcileLinkedPayment: (participant: Participant) => void;
  reconcileManualPayment: (participant: Participant) => void;
  saveRatings: (participant: Participant, event: FormEvent<HTMLFormElement>) => void;
  savePlayer: (participant: Participant, event: FormEvent<HTMLFormElement>) => void; removeFromSetup: (participant: Participant) => void; addOnlineToSetup: (participant: Participant) => void;
  cancelRegistration: (registration: AdminRegistration) => void; promote: (registration: AdminRegistration) => void; discount: (registration: AdminRegistration) => void; courtesy: (registration: AdminRegistration) => void; restoreCharge: (registration: AdminRegistration) => void; openPayments: () => void;
}) {
  const assignments = participant.player ? new Map(playerCategories.filter((row) => row.playerProfileId === participant.player!.id).map((row) => [row.categoryId, row.partnerProfileId])) : new Map<string, string | null>();
  const currentRegistrations = participant.registrations.filter((row) => !["cancelled", "rejected"].includes(row.status));
  const historyRegistrations = participant.registrations.filter((row) => ["cancelled", "rejected"].includes(row.status));
  const registeredIds = new Set(currentRegistrations.map(row=>row.categoryId));
  const adminCategories = categories.filter(row=>row.entryType!=="team" && !registeredIds.has(row.id) && (participant.userId || !assignments.has(row.id)));
  const setupCategories = categories.filter(row=>assignments.has(row.id)||registeredIds.has(row.id)||(!participant.userId && row.entryType==="team"));
  const categoryNames = [...new Set([
    ...[...assignments.keys()].map((id) => categories.find((category) => category.id === id)?.name).filter((name): name is string => Boolean(name)),
    ...currentRegistrations.map((row) => row.categoryName),
  ])];
  const total = participant.orders.reduce((sum, order) => sum + order.totalAmountMinor, 0);
  const paid = participant.orders.reduce((sum, order) => sum + order.amountPaidMinor - order.amountRefundedMinor, 0);

  return <article className="participant-card">
    <header className="participant-card-head"><div className="participant-identity"><strong>{participant.name}</strong><span>{tr(locale,"Correo","Email")}: {participant.player?.accountEmail || (participant.email.includes("@") ? participant.email : tr(locale,"Sin correo","No email"))}</span><span>{tr(locale,"Teléfono","Phone")}: {participant.player?.phone || tr(locale,"No registrado","Not recorded")}</span></div><div className="participant-state-grid"><ParticipantState label={tr(locale,"Inscripción","Registration")} value={registrationLabel(participant.registrations, locale)} tone={registrationTone(participant.registrations)}/><ParticipantState label={tr(locale,"Competencia","Competition")} value={participant.player ? tr(locale,"Ficha activa","Active profile") : tr(locale,"Sin ficha","No profile")} tone={participant.player ? "strong" : "neutral"}/><ParticipantState label={tr(locale,"Pago","Payment")} value={paymentLabel(participant.orders, locale)} tone={paymentTone(participant.orders)}/></div></header>
    {participant.player && <div className="participant-tags"><span>DUPR ID: {participant.player.duprId || tr(locale,"Sin ID","No ID")}</span></div>}
    {categoryNames.length > 0 && <div className="participant-tags">{categoryNames.map((name) => <span key={name}>{name}</span>)}</div>}
    <details className="participant-manage"><summary>{tr(locale,"Administrar participante","Manage participant")}</summary>
      <div className="participant-manage-grid">
        {participant.player && <section className="participant-subpanel"><div className="participant-subpanel-title"><h3>{tr(locale,"Identidad DUPR","DUPR identity")}</h3></div>
          <form className="participant-edit-form" key={`${participant.player.id}:${participant.player.duprId??""}`} onSubmit={(event:FormEvent<HTMLFormElement>)=>correctDuprId(participant,event)}>
            <label><span>DUPR ID</span><input name="correctedDuprId" defaultValue={participant.player.duprId??""} maxLength={80} autoComplete="off"/></label>
            <small className="muted">{participant.userId?tr(locale,"Solo administración de plataforma. Corrige el ID global de la cuenta, no los ratings. Dejar vacío elimina el ID tras confirmar.","Platform administrators only. Corrects the global account ID, not ratings. Blank clears the ID after confirmation."):tr(locale,"ID de este torneo, sin crear cuenta HUAU. Dejar vacío elimina el ID tras confirmar.","Tournament-scoped ID, no HUAU account needed. Blank clears the ID after confirmation.")}</small>
            <button className="light small" disabled={busy!==""}>{tr(locale,"Guardar DUPR ID","Save DUPR ID")}</button>
          </form>
        </section>}
        <section className="participant-subpanel"><div className="participant-subpanel-title"><div><span className="eyebrow">REGISTRATION</span><h3>{tr(locale,"Inscripciones","Registrations")}</h3></div><strong>{currentRegistrations.length}</strong></div>
          {currentRegistrations.length ? <div className="participant-registration-list">{currentRegistrations.map((registration) => <div className="participant-registration-row" key={registration.id}><div><span className={`pill status-${registration.status}`}>{registration.isManual?tr(locale,"Manual","Manual"):`#${registration.registrationNumber}`} · {registration.status}</span><strong>{registration.categoryName}</strong><small>{groupingLabel(registration, locale)} · {money(registration.finalAmountMinor, registration.currency)}</small></div><div className="form-actions">{!registration.isManual && registration.status === "waitlisted" && <button className="light small" disabled={busy === registration.id} onClick={() => promote(registration)}>{tr(locale,"Promover","Promote")}</button>}{!registration.isManual && <button className="ghost small" disabled={busy === registration.id} onClick={() => discount(registration)}>{tr(locale, "Descuento", "Discount")}</button>}{!registration.isManual && <button className="ghost small" disabled={busy === registration.id} onClick={() => courtesy(registration)}>{tr(locale, "Cortesía", "Courtesy")}</button>}{!registration.isManual && registration.discountMinor > 0 && <button className="ghost small" disabled={busy === registration.id} onClick={() => restoreCharge(registration)}>{tr(locale,"Restaurar cobro","Restore charge")}</button>}{<button className="danger small" disabled={busy !== "" || (registration.isManual && (registration.entryType==="team" || registration.groupingState==="paired"))} onClick={() => cancelRegistration(registration)}>{tr(locale, "Cancelar inscripción", "Cancel registration")}</button>}</div></div>)}</div> : participant.registrations.length > 0 ? <p className="muted">{tr(locale,"No tiene inscripciones activas. Las canceladas quedaron guardadas únicamente en Historial.","There are no active registrations. Cancelled registrations are kept only in History.")}</p> : <p className="muted">{tr(locale,"Alta manual: no tiene una inscripción online separada. Su participación competitiva se gestiona en la ficha de abajo.","Manual entry: there is no separate online registration. Competition participation is managed in the profile below.")}</p>}
          {participant.player && <div className="participant-empty-action">
            {adminCategories.length>0 && <form className="participant-edit-form" onSubmit={(event: FormEvent<HTMLFormElement>)=>linkedRegistration(participant,event)}>
              <label><span>{tr(locale,"Agregar o regularizar inscripción","Add or regularize registration")}</span><select name="adminCategoryId" required defaultValue=""><option value="" disabled>{tr(locale,"Elegir categoría","Choose category")}</option>{adminCategories.map(row=><option key={row.id} value={row.id}>{row.name}{assignments.has(row.id)?tr(locale," · Solo en armado"," · Setup only"):""}</option>)}</select></label>
              <label><span>{tr(locale,"Motivo de excepción DUPR (solo si supera el máximo)","DUPR exception reason (only if above the cap)")}</span><input name="adminDuprReason" maxLength={500} placeholder={tr(locale,"Autorización reglamentaria…","Director approval…")}/></label>
              <small className="muted">{tr(locale,"El alta conserva las inscripciones anteriores y aplica el cobro correspondiente; dobles queda buscando pareja. No cambia el DUPR ni autoriza otras categorías.","Keeps existing registrations and applies the relevant charge; doubles remains looking for a partner. Does not change DUPR or authorize other categories.")}</small>
              <button className="light small" disabled={busy!==""}>{tr(locale,"Inscribir / regularizar","Register / regularize")}</button>
            </form>}
            {participant.userId && <button type="button" className="ghost small" disabled={busy!==""} onClick={()=>reconcileLinkedPayment(participant)}>{tr(locale,"Reconciliar cobros de esta persona","Reconcile this person's charges")}</button>}
          </div>}
          {historyRegistrations.length > 0 && <details className="participant-history"><summary>{tr(locale,"Cancelaciones e historial","Cancellations & history")} · {historyRegistrations.length}</summary>{historyRegistrations.map((registration) => <div key={registration.id}><span>{registration.isManual?tr(locale,"Manual","Manual"):`#${registration.registrationNumber}`}</span><strong>{registration.categoryName}</strong><small>{registration.status}</small></div>)}</details>}
        </section>

        <section className="participant-subpanel"><div className="participant-subpanel-title"><div><span className="eyebrow">COMPETITION</span><h3>{tr(locale,"Armado competitivo","Competition setup")}</h3></div>{participant.player && <span className="pill strong">{participant.player.playerStatus}</span>}</div>
          {participant.player && <form className="participant-edit-form" onSubmit={(event:FormEvent<HTMLFormElement>)=>saveRatings(participant,event)}>
            <div className="participant-form-grid three"><AdminDuprField name="duprSingles" label="DUPR Singles" value={participant.player.duprSingles}/><AdminDuprField name="duprDoubles" label="DUPR Doubles" value={participant.player.duprDoubles}/><button className="light small" disabled={busy!==""}>{tr(locale,"Guardar DUPR","Save DUPR")}</button></div>
            <small className="muted">{tr(locale,"Actualiza el rating competitivo de este torneo; no modifica inscripciones, pagos ni la cuenta global.","Updates ratings for this tournament only; registration, payments and the global account are unchanged.")}</small>
          </form>}
          {participant.player ? <form className="participant-edit-form" onSubmit={(event: FormEvent<HTMLFormElement>) => savePlayer(participant, event)}>
            <div className="participant-form-grid four"><ParticipantField name="displayName" label={tr(locale,"Nombre","Name")} value={participant.player.displayName} required/><ParticipantField name="club" label="Club" value={participant.player.club}/><ParticipantField name="contact" label={tr(locale,"Contacto","Contact")} value={participant.player.contact}/><ParticipantSelect name="sportGender" label={tr(locale,"Género deportivo","Sport gender")} value={participant.player.sportGender} options={[["unspecified",tr(locale,"Sin especificar","Unspecified")],["male",tr(locale,"Masculino","Male")],["female",tr(locale,"Femenino","Female")]]}/></div>
            <div className="participant-form-grid two"><ParticipantSelect name="playerStatus" label={tr(locale,"Estado competitivo","Competition status")} value={participant.player.playerStatus} options={[["confirmed",tr(locale,"Confirmado","Confirmed")],["pending",tr(locale,"Pendiente","Pending")]]}/><ParticipantField name="notes" label={tr(locale,"Notas","Notes")} value={participant.player.notes}/></div>
            <ParticipantAssignments locale={locale} categories={setupCategories} players={players} playerId={participant.player.id} selected={assignments} allowTeams={!participant.userId}/>
            <p className="muted">{tr(locale,"Para sumar una categoría nueva de singles o dobles, usá Inscripciones arriba.","To add a singles or doubles category, use Registrations above.")}</p>
            <div className="form-actions"><button className="light small" disabled={busy === `save-${participant.player.id}`}>{tr(locale,"Guardar ficha","Save profile")}</button><button className="danger small" type="button" disabled={busy === `remove-${participant.player.id}`} onClick={() => removeFromSetup(participant)}>{tr(locale,"Quitar solo del armado","Remove from setup only")}</button></div>
            <p className="muted participant-boundary-note">{tr(locale,"Esta ficha alimenta el armado, seeding y categorías competitivas. Quitarla no cancela inscripciones ni modifica pagos.","This profile feeds competition setup, seeding and competition categories. Removing it does not cancel registrations or change payments.")}</p>
          </form> : participant.userId ? <div className="participant-empty-action"><p>{tr(locale,"La persona sigue inscripta, pero no tiene ficha en el armado competitivo. Esto puede ocurrir si fue quitada manualmente.","The person is still registered but has no competition profile. This can happen after a manual removal.")}</p><button className="light small" disabled={busy === `setup-${participant.userId}`} onClick={() => addOnlineToSetup(participant)}>{tr(locale,"Recrear ficha desde HUAU","Recreate profile from HUAU")}</button></div> : <p className="muted">{tr(locale,"Sin ficha competitiva activa.","No active competition profile.")}</p>}
        </section>

        {participant.player && !participant.userId && <ManualGroupingPanel tournamentId={tournamentId} profileId={participant.player.id} categories={categories} assignments={playerCategories} locale={locale} onChange={refreshAfterAssisted}/>}
        {participant.userId && <OnlineGroupingPanel tournamentId={tournamentId} registrations={currentRegistrations} locale={locale} onChange={refreshAfterAssisted}/>}
        <section className="participant-subpanel participant-payment-summary"><div className="participant-subpanel-title"><div><span className="eyebrow">PAYMENT</span><h3>{tr(locale,"Situación de pago","Payment status")}</h3></div><button className="ghost small" onClick={openPayments}>{tr(locale,"Abrir Pagos","Open Payments")}</button></div>
          {participant.player && !participant.userId && <button type="button" className="ghost small" disabled={busy!==""} onClick={()=>reconcileManualPayment(participant)}>{tr(locale,"Reconciliar cobros de esta persona","Reconcile this person's charges")}</button>}
          {participant.orders.length ? <><div className="participant-payment-numbers"><div><span>{tr(locale,"Total","Total")}</span><strong>{money(total, participant.orders[0]?.currency ?? "UYU")}</strong></div><div><span>{tr(locale,"Cobrado neto","Net paid")}</span><strong>{money(paid, participant.orders[0]?.currency ?? "UYU")}</strong></div></div><div className="participant-order-list">{participant.orders.map((order) => <div key={order.id}><span className={`participant-order-status ${paymentTone([order])}`}>{paymentLabel([order], locale)}</span><strong>{money(order.totalAmountMinor, order.currency)}</strong><small>{order.items.map((item) => item.label).join(" · ")}</small></div>)}</div></> : <p className="muted">{tr(locale,"No hay orden de cobro para esta persona. Puede ser un torneo gratuito o una ficha sin conceptos facturables.","There is no payment order for this person. The tournament may be free or the profile may have no billable items.")}</p>}
        </section>
      </div>
    </details>
  </article>;
}

function ParticipantState({ label, value, tone }: { label: string; value: string; tone: "strong" | "pending" | "history" | "neutral" }) {
  return <div className={`participant-state ${tone}`}><span>{label}</span><strong>{value}</strong></div>;
}

function ParticipantAssignments({ locale, categories, players, playerId, selected = new Map<string, string | null>(), allowTeams = false }: { locale: Locale; categories: Category[]; players: Player[]; playerId?: string; selected?: Map<string, string | null>; allowTeams?: boolean }) {
  const standard = categories.filter((category) => allowTeams || category.entryType !== "team");
  if (!standard.length) return null;
  return <fieldset className="participant-assignments"><legend>{tr(locale,"Categorías para el armado","Competition categories")}</legend><div>{standard.map((category) => <div className="participant-assignment" key={category.id}><label><input type="checkbox" name={`cat:${category.id}`} defaultChecked={selected.has(category.id)}/><span>{category.name}</span></label>{category.entryType === "pair" && <select name={`partner:${category.id}`} defaultValue={selected.get(category.id) || ""}><option value="">{tr(locale,"Sin pareja / pendiente","No partner / pending")}</option>{players.filter((player) => player.id !== playerId).map((player) => <option key={player.id} value={player.id}>{player.displayName}</option>)}</select>}</div>)}</div></fieldset>;
}

function AdminDuprField({ name, label, value }: { name: "duprSingles" | "duprDoubles"; label: string; value?: number }) {
  return <label><span>{label}</span><input key={`${name}:${value ?? ""}`} name={name} type="text" inputMode="decimal" placeholder="NR / 3.145" defaultValue={formatAdminDuprRating(value)}/></label>;
}

function ParticipantField({ name, label, type = "text", step, value, required = false }: { name: string; label: string; type?: string; step?: string; value?: string; required?: boolean }) {
  return <label><span>{label}</span><input name={name} type={type} step={step} defaultValue={value} required={required}/></label>;
}
function ParticipantSelect({ name, label, value, options }: { name: string; label: string; value: string; options: Array<[string, string]> }) {
  return <label><span>{label}</span><select name={name} defaultValue={value}>{options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}</select></label>;
}

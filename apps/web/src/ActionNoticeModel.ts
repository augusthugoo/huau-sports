import type { Locale } from "./i18n";
export type ActionKind="busy"|"success"|"warning"|"error";
export const noticePalette:Record<ActionKind,string>={busy:"#27272a",success:"#166534",warning:"#92400e",error:"#991b1b"};
export function noticeKind({busy,error,warning,notice}:{busy:boolean;error:string;warning:string;notice:string}):ActionKind|null {
  return busy?"busy":error?"error":warning?"warning":notice?"success":null;
}
const errors:Record<string,[string,string]>={
  TOURNAMENT_DAY_PUBLISH_CONFLICT:["Hay un respaldo más reciente. Los resultados locales se conservaron; revisá antes de recuperar.","A newer backup exists. Local results were preserved; review before recovering."],
  TEAM_MATCH_NOT_READY:["El partido de equipos todavía no está habilitado.","The team match is not ready yet."],
  TEAM_RESULT_HAS_DOWNSTREAM_RUBBER:["Esta corrección afecta partidos posteriores del equipo. Consultá al administrador.","This correction affects later team matches. Contact the administrator."],
  RESULT_INCOMPLETE_SET:["Completá ambos marcadores de cada set, en orden.","Enter both scores for each set, in order."],
  RESULT_INVALID_SET:["Revisá el marcador: números enteros entre 0 y 999, sin empate.","Check the score: whole numbers from 0 to 999, without a tie."],
  RESULT_MISSING_SETS:["Ingresá el marcador antes de guardar.","Enter the score before saving."],
  ORGANIZER_DAY_INVALID_SCORE:["El marcador no es válido.","The score is invalid."],
  ORGANIZER_DAY_MATCH_NOT_READY:["El partido aún no está habilitado. Verificá los cruces.","The match is not ready yet. Check the bracket."],
  ORGANIZER_DAY_INVALID_PARTICIPANTS:["Revisá los jugadores seleccionados para este partido.","Check the players selected for this match."],
  ORGANIZER_DAY_REMOTE_REVISION_CHANGED:["Hay un respaldo más reciente. Conservá tus marcadores anotados antes de recuperar; no publiques encima de otra revisión.","A newer backup exists. Keep a record of your scores before recovering; do not overwrite another revision."],
  ORGANIZER_DAY_POST_PUBLISH_REVISION_CHANGED:["Otro dispositivo actualizó el respaldo; verificá qué se guardó antes de repetir.","Another device updated the backup; verify what was saved before retrying."],
  STANDARD_RESULT_HAS_DOWNSTREAM_FINAL:["Este resultado afecta una fase final que ya empezó. Pedile al administrador que revise la corrección.","This result affects a final stage already started. Ask the administrator to review the correction."],
  STANDARD_RESULT_HAS_DOWNSTREAM_ENCOUNTER:["La corrección afecta otro partido que ya empezó o terminó. Consultá al administrador.","The correction affects a match already started or finished. Contact the administrator."],
  BEST_OF_THREE_INCOMPLETE:["Faltan sets para definir el ganador al mejor de tres.","More sets are needed to determine the best-of-three winner."],
  INVALID_SET_COUNT:["Se necesitan dos o tres sets válidos.","Two or three valid sets are required."],
  UNNECESSARY_THIRD_SET:["No corresponde un tercer set cuando un lado ya ganó los dos primeros.","A third set is not needed when one side won the first two."],
  TIED_RESULT_NOT_ALLOWED:["No se admite un marcador empatado.","A tied score is not allowed."],
  TIED_SET_NOT_ALLOWED:["No se admite un set empatado.","A tied set is not allowed."],
  FORBIDDEN:["No tenés permiso para esta operación.","You do not have permission for this operation."],
  UNAUTHENTICATED:["Tu sesión no está activa. Volvé a iniciar sesión.","Your session is not active. Sign in again."],
  PAYMENT_ORDER_ALREADY_SETTLED:["El cobro ya cambió de estado. Actualizá antes de volver a operar.","The payment status changed. Refresh before another action."],
  PAYMENT_PROOF_NOT_SUBMITTED:["El comprobante ya no está pendiente de revisión. Actualizá la lista.","The proof is no longer awaiting review. Refresh the list."],
  PAYMENT_AMOUNT_INSUFFICIENT:["El importe del intento no cubre el total de la orden. Revisá el cobro.","The attempt does not cover the full order. Review the payment."],
  MERCADO_PAGO_CHECKOUT_ACTIVE:["Hay un checkout de Mercado Pago activo. Revisalo antes de confirmar otro cobro.","A Mercado Pago checkout is active. Review it before another settlement."],
  MANUAL_PAYMENT_REQUIRES_OUTSTANDING_ORDER:["La orden no admite un cobro manual en su estado actual.","This order cannot accept a manual payment in its current state."],
  PAYMENT_ORDER_NOT_FOUND:["No se encontró el cobro. Actualizá la lista.","Payment not found. Refresh the list."],
  PAYMENT_ATTEMPT_NOT_FOUND:["No se encontró el intento de pago. Actualizá la lista.","Payment attempt not found. Refresh the list."],
  BANK_TRANSFER_DISABLED:["La transferencia está deshabilitada en este torneo.","Bank transfers are disabled for this tournament."],
  CASH_DISABLED:["El efectivo está deshabilitado en este torneo.","Cash is disabled for this tournament."],
};
export function noticeContent(locale:Locale,kind:ActionKind,raw:string):{title:string;detail:string}{
  const es=locale==="es";
  if(kind==="busy")return {title:es?"Procesando operación…":"Processing action…",detail:es?"No repitas la acción mientras está en curso.":"Do not repeat the action while it is in progress."};
  if(kind==="success")return {title:es?"Operación completada":"Action completed",detail:raw};
  if(kind==="warning")return {title:es?"Requiere revisión":"Review required",detail:raw};
  let detail=errors[raw]?.[es?0:1]??raw;
  if(/string did not match the expected pattern|failed to fetch|load failed|networkerror|unexpected token|HTTP_5\d\d/i.test(raw))detail=(es?"No pudimos confirmar el resultado. Actualizá y comprobá si se guardó antes de repetir. ":"We could not confirm the result. Refresh and check whether it was saved before retrying. ")+`(${raw})`;
  else if(errors[raw])detail+=` (${raw})`;
  return {title:es?"No se pudo confirmar la operación":"Action could not be confirmed",detail};
}

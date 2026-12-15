import type { Locale } from "./i18n";
export type ActionKind="busy"|"success"|"warning"|"error";
export const noticePalette:Record<ActionKind,string>={busy:"#27272a",success:"#166534",warning:"#92400e",error:"#991b1b"};
export function noticeKind({busy,error,warning,notice}:{busy:boolean;error:string;warning:string;notice:string}):ActionKind|null {
  return busy?"busy":error?"error":warning?"warning":notice?"success":null;
}
const errors:Record<string,[string,string]>={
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

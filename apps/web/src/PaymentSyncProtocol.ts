export type PaymentSyncCursor = { kind: "user" | "manual_profile"; id: string };
export type PaymentSyncPage = { ok: true; processed: number; deferred: number; nextCursor: PaymentSyncCursor | null };
export type PaymentSyncTargets = { registrationIds: string[]; manualProfileIds: string[] };

export function parsePaymentSyncRequest(body: unknown): { cursor: PaymentSyncCursor | null } | null {
  if (!body || typeof body !== "object" || !("mode" in body) || body.mode !== "explicit_v1" || !("cursor" in body)) return null;
  const cursor = body.cursor;
  if (cursor === null) return { cursor };
  if (!cursor || typeof cursor !== "object" || !("kind" in cursor) || !("id" in cursor)) return null;
  if ((cursor.kind !== "user" && cursor.kind !== "manual_profile") || typeof cursor.id !== "string" || !cursor.id || cursor.id.length > 128) return null;
  return { cursor: { kind: cursor.kind, id: cursor.id } };
}

export async function reconcilePaymentPage(candidate: PaymentSyncCursor | null, reconcile: (payer: PaymentSyncCursor) => Promise<boolean>): Promise<PaymentSyncPage> {
  if (!candidate) return { ok: true, processed: 0, deferred: 0, nextCursor: null };
  const success = await reconcile(candidate);
  return { ok: true, processed: 1, deferred: success ? 0 : 1, nextCursor: candidate };
}

/** The caller explicitly starts maintenance; no automatic retry of a mutation. */
export async function runPaymentSync(fetchPage: (cursor: PaymentSyncCursor | null) => Promise<PaymentSyncPage>, shouldContinue: () => boolean, progress: (processed: number, deferred: number) => void) {
  let cursor: PaymentSyncCursor | null = null;
  let processed = 0, deferred = 0;
  const seen = new Set<string>();
  while (shouldContinue()) {
    const page = await fetchPage(cursor);
    processed += page.processed;
    deferred += page.deferred;
    progress(processed, deferred);
    if (!page.nextCursor) return { processed, deferred, complete: true };
    const key = JSON.stringify(page.nextCursor);
    if (seen.has(key) || !page.processed) throw new Error("PAYMENT_SYNC_CURSOR_NOT_ADVANCED");
    seen.add(key);
    cursor = page.nextCursor;
  }
  return { processed, deferred, complete: false };
}

/** Follow a known successful mutation with individual, authorized reconciliation requests. */
export async function reconcilePaymentTargets(targets: PaymentSyncTargets, request: (path: string) => Promise<{ ok?: boolean; paymentSyncPending?: boolean }> = async path => {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!response.ok) throw new Error("PAYMENT_SYNC_FAILED");
  return response.json();
}): Promise<boolean> {
  const paths = [
    ...new Set(targets.registrationIds.map(id => `/api/admin/registrations/${encodeURIComponent(id)}/payment-sync`)),
    ...new Set(targets.manualProfileIds.map(id => `/api/admin/tournament-players/${encodeURIComponent(id)}/payment-sync`)),
  ];
  let allSynced = true;
  for (const path of paths) {
    try {
      const result = await request(path);
      if (result.ok !== true || result.paymentSyncPending) allSynced = false;
    } catch { allSynced = false; }
  }
  return allSynced;
}

export function paymentTargetsFromResult(result: unknown): PaymentSyncTargets | null {
  if (!result || typeof result !== "object" || !("paymentSyncTargets" in result)) return null;
  const targets = result.paymentSyncTargets;
  if (!targets || typeof targets !== "object" || !("registrationIds" in targets) || !("manualProfileIds" in targets)) return null;
  if (!Array.isArray(targets.registrationIds) || !targets.registrationIds.every(id => typeof id === "string") ||
      !Array.isArray(targets.manualProfileIds) || !targets.manualProfileIds.every(id => typeof id === "string")) return null;
  return { registrationIds: targets.registrationIds, manualProfileIds: targets.manualProfileIds };
}

type SummaryOrder = {status:string;totalAmountMinor:number;amountPaidMinor:number;amountRefundedMinor:number};
export function summarizePaymentOrders(orders: readonly SummaryOrder[]) {
  return orders.reduce((acc, order) => {
    if (order.status === "cancelled") return acc;
    if (order.status !== "refunded") acc.expectedMinor += order.totalAmountMinor;
    acc.paidMinor += Math.max(0, order.amountPaidMinor-order.amountRefundedMinor);
    acc.refundedMinor += order.amountRefundedMinor;
    if (order.status === "pending_review") acc.reviewMinor += order.totalAmountMinor;
    if (order.status === "draft" || order.status === "awaiting_payment") acc.pendingMinor += order.totalAmountMinor;
    return acc;
  }, {expectedMinor:0,paidMinor:0,refundedMinor:0,reviewMinor:0,pendingMinor:0});
}

export function replacePaymentOrder<T extends SummaryOrder & {id:string}>(orders: readonly T[], order: T | null, orderId: string): T[] {
  const remaining = orders.filter(item => item.id !== orderId);
  return order && order.status !== "cancelled" ? [order,...remaining] : remaining;
}

/** Build a single index rather than repeatedly filtering all details for every order. */
export function indexPaymentDetails<T extends {orderId:string}>(rows: readonly T[]): Map<string,T[]> {
  const index = new Map<string,T[]>();
  for (const row of rows) {
    const items = index.get(row.orderId);
    if (items) items.push(row);
    else index.set(row.orderId,[row]);
  }
  return index;
}

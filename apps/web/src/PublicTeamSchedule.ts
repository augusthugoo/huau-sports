/** Public read-model helpers. Never infer courts from a category setting. */
export type PublicCourtRow = { court?: unknown; startAt?: unknown; endAt?: unknown; status?: unknown };
export function publicCourtNumber(court: unknown): string {
  return String(court ?? "").match(/\d+/)?.[0] ?? "";
}
export function publicCourtLabel(rows: readonly PublicCourtRow[], locale: string): string {
  const labels = [...new Set(rows.map(row => String(row.court ?? "").trim()).filter(Boolean))];
  if (!labels.length) return "—";
  const numeric = labels.map(label => /^(?:Cancha|Court)\s+(\d+)$/i.exec(label)?.[1]);
  if (!numeric.every(Boolean)) return labels.join(" / ");
  const courts = [...new Set(numeric.map(Number))].sort((a,b)=>a-b).map(String);
  const prefix = locale === "es" ? (courts.length === 1 ? "Cancha" : "Canchas") : (courts.length === 1 ? "Court" : "Courts");
  const last = courts[courts.length-1];
  return `${prefix} ${courts.length === 1 ? last : `${courts.slice(0,-1).join(", ")}${locale === "es" ? " y " : " & "}${last}`}`;
}
export function publicBlockMatchesCourt(rows: readonly PublicCourtRow[], court: string): boolean {
  return !court || rows.some(row=>publicCourtNumber(row.court)===court);
}
/** Peak simultaneous scheduled courts, not merely the number of distinct courts. */
export function publicParallelCourtPeak(rows: readonly PublicCourtRow[]): number {
  const stamp = (value: unknown) => { const n=Number(value); return n < 1e10 ? n*1000 : n; };
  const valid = rows.filter(r=>r.status!=="cancelled" && String(r.court??"").trim() && Number.isFinite(stamp(r.startAt)) && Number.isFinite(stamp(r.endAt)) && stamp(r.endAt)>stamp(r.startAt));
  let peak=0;
  for(const row of valid) {
    const start=stamp(row.startAt);
    const courts=new Set(valid.filter(r=>stamp(r.startAt)<=start&&start<stamp(r.endAt)).map(r=>publicCourtNumber(r.court)||String(r.court)));
    peak=Math.max(peak,courts.size);
  }
  return peak;
}
export function publicEncounterStatus(rows: readonly PublicCourtRow[]): string {
  if(!rows.length)return "";
  const statuses=rows.map(r=>String(r.status??""));
  if(statuses.every(s=>s==="cancelled"))return "cancelled";
  if(statuses.every(s=>["finished","completed","cancelled"].includes(s)))return "completed";
  return "";
}

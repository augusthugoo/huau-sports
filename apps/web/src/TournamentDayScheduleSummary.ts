import type { TournamentDayReformSnapshot } from "./TournamentDayReformEngine";

type Slots = { startAt: number; endAt: number; categoryId: string; minutes: number; day: string };
type WaitCounts = { short: number; two: number; long: number };
const counts = (): WaitCounts => ({ short: 0, two: 0, long: 0 });
const timestamp = (value: unknown) => {
  const n = Number(value);
  return n < 10_000_000_000 ? n * 1000 : n;
};
function localDay(at: number) {
  const date = new Date(at);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2,"0"), String(date.getDate()).padStart(2,"0")].join("-");
}
function unitKey(row: any) {
  return String(row.scheduleUnitId ?? (row.categoryId && row.encounterId
    ? `${row.categoryEntryType === "team" ? "team" : "std"}:${row.categoryId}:${row.encounterId}`
    : row.id));
}

/** A read-only report of the schedule currently on the device; never runs the scheduler. */
export function summarizeGeneratedSchedule(snapshot: TournamentDayReformSnapshot) {
  const {core,participants,standard,schedule} = snapshot.workspace;
  const settings = core.settings as any;
  const stale = Number(settings.schedulePlanRevision ?? 0) !== Number(settings.scheduleGeneratedPlanRevision ?? 0);
  const dayMap = new Map<string,{units:Set<string>; courts:Set<string>; rows:number; endAt:number; provisional:Set<string>}>();
  const scheduledUnits = new Set<string>();
  const profileByKey = new Map<string,string>();
  for (const player of participants.players as any[]) {
    for (const key of [player.id,player.organizationPersonId,player.userId]) if (key) profileByKey.set(String(key),String(player.id));
  }
  const categoryNames = new Map((core.categories as any[]).map(category=>[String(category.id),String(category.name)]));
  const peopleByEntry = new Map<string,string[]>();
  for (const entry of standard.entries as any[]) {
    const raw = [...(Array.isArray(entry.localProfileIds)?entry.localProfileIds:[]),
      ...String(entry.participantIds??"").split("|"),entry.sourceKey];
    peopleByEntry.set(String(entry.id),[...new Set(raw.flatMap(key=>{
      const person=profileByKey.get(String(key??"").trim());
      return person ? [person] : [];
    }))]);
  }
  const byPlayer = new Map<string,Slots[]>();
  const seenKnownRows = new Set<string>();
  for (const row of schedule.schedule as any[]) {
    const startAt=timestamp(row.startAt),endAt=timestamp(row.endAt);
    if(!Number.isFinite(startAt)||!Number.isFinite(endAt)||startAt<=0||endAt<=startAt) continue;
    if(["bye","skipped","cancelled"].includes(String(row.status)))continue;
    const key=unitKey(row),day=localDay(startAt),categoryId=String(row.categoryId);
    scheduledUnits.add(key);
    const daily=dayMap.get(day)??{units:new Set(),courts:new Set(),rows:0,endAt:0,provisional:new Set()};
    daily.units.add(key);
    if(row.courtLabel)daily.courts.add(String(row.courtLabel));
    daily.rows++;
    daily.endAt=Math.max(daily.endAt,endAt);
    if(row.provisional||row.status==="reserved")daily.provisional.add(key);
    dayMap.set(day,daily);
    // Team encounter rosters aren't necessarily the actual lineups. Do not
    // guess who played; provisional bracket slots likewise carry no identities.
    if(stale||row.categoryEntryType==="team"||row.provisional||row.status==="reserved"||seenKnownRows.has(key))continue;
    const a=peopleByEntry.get(String(row.entryAId)),b=peopleByEntry.get(String(row.entryBId));
    if(!a?.length||!b?.length)continue;
    const rule=settings.schedulePolicy?.categories?.[categoryId]??{};
    const duration=Number(String(row.stage??"group")==="group"
      ? rule.groupMatchMinutes??settings.defaultMatchMinutes
      : rule.finalMatchMinutes??settings.defaultMatchMinutes);
    const minutes=Number.isFinite(duration)&&duration>0?duration:(endAt-startAt)/60_000;
    if(minutes<=0)continue;
    seenKnownRows.add(key);
    for(const person of new Set([...a,...b])){
      const bucket=byPlayer.get(person)??[];
      bucket.push({startAt,endAt,categoryId,minutes,day});byPlayer.set(person,bucket);
    }
  }

  const totals=counts();
  const byCategory=new Map<string,WaitCounts>();
  for(const slots of byPlayer.values()){
    slots.sort((a,b)=>a.startAt-b.startAt||a.endAt-b.endAt);
    const previous=new Map<string,Slots>();
    for(const next of slots){
      const key=`${next.day}:${next.categoryId}`,before=previous.get(key);
      previous.set(key,next);
      if(!before||before.endAt>next.startAt)continue;
      // Subtract union of other-category playing time; even a stale invalid
      // overlapping row must never double-subtract.
      let idleAt=before.endAt,busy=0;
      for(const other of slots){
        if(other.day!==next.day||other.categoryId===next.categoryId)continue;
        const from=Math.max(idleAt,other.startAt),to=Math.min(next.startAt,other.endAt);
        if(to>from){busy+=to-from;idleAt=to;}
      }
      const rounds=Math.floor(Math.max(0,next.startAt-before.endAt-busy)/(next.minutes*60_000));
      const bucket=rounds<=1?"short":rounds===2?"two":"long";
      totals[bucket]++;
      const category=byCategory.get(next.categoryId)??counts();
      category[bucket]++;byCategory.set(next.categoryId,category);
    }
  }
  const conflicts=snapshot.localMeta?.schedule?.lastConflicts??[];
  const unscheduled=new Set(conflicts.filter(row=>!scheduledUnits.has(row.unitId)).map(row=>row.unitId)).size;
  return {
    stale, scheduledUnits:scheduledUnits.size, conflicts:conflicts.length, unscheduled,
    days:[...dayMap.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([day,row])=>({
      day,units:row.units.size,courts:row.courts.size,rows:row.rows,endAt:row.endAt,provisional:row.provisional.size,
    })),
    waits:{...totals,knownPlayers:byPlayer.size,knownMatches:seenKnownRows.size,
      categories:[...byCategory.entries()].map(([id,value])=>({id,name:categoryNames.get(id)??id,...value}))
        .sort((a,b)=>b.long-a.long||b.two-a.two||a.name.localeCompare(b.name)),
    },
  };
}

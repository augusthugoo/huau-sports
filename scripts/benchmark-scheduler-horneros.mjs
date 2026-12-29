// Standalone synthetic calibration: Node 22.16+ --experimental-strip-types.
// No tournament export, real people, network or database.
import { generateGlobalTournamentSchedule } from "../packages/core/src/tournament/global-schedule.ts";
import assert from "node:assert/strict";

const dates = ["2026-12-18","2026-12-19","2026-12-20"];
const units = [];
for (let category = 0; category < 13; category++) {
  const singles = category < 3;
  const pairSize = singles ? 1 : 2;
  const groupSize = singles ? 4 : 5;
  const day = singles ? 0 : category < 8 ? 1 : 2;
  const categoryId = "cat-"+category;
  const categoryParticipants = Array.from({length:2*groupSize*pairSize},(_,i)=>"p"+((category*17+i)%94));
  for (let group=0;group<2;group++) {
    const entries = Array.from({length:groupSize},(_,i)=>categoryParticipants.slice((group*groupSize+i)*pairSize,(group*groupSize+i+1)*pairSize));
    const teams = [...entries, ...(entries.length%2 ? [null] : [])];
    let previous=[];
    for (let round=0;round<teams.length-1;round++) {
      const current=[];
      for(let i=0;i<teams.length/2;i++) {
        const a=teams[i], b=teams[teams.length-1-i];
        if(!a || !b)continue;
        const id=categoryId+"-g"+group+"-r"+round+"-m"+i;
        current.push(id);
        units.push({id,categoryId,kind:"standard",date:dates[day],stage:"group",groupId:categoryId+"-g"+group,roundNumber:round+1,participants:[...a,...b],dependencyIds:[...previous],durationMinutes:singles?15:20,minimumRestMinutes:0,notBefore:singles?"18:00":"08:00"});
      }
      previous=current;
      teams.splice(1,0,teams.pop());
    }
  }
  // Three finals to make exactly 239 matches, with real dependency edges.
  if (category>=3 && category<6) {
    units.push({id:categoryId+"-f",categoryId,kind:"standard",date:dates[day],stage:"final",participants:[...categoryParticipants.slice(0,2),...categoryParticipants.slice(-2)],dependencyIds:units.filter(u=>u.categoryId===categoryId).map(u=>u.id),durationMinutes:20,minimumRestMinutes:0,dependencyRestMinutes:0,notBefore:"08:00"});
  }
}
assert.equal(units.length,239);
assert.equal(new Set(units.flatMap(u=>u.participants)).size,94);
const settings={dailyStart:"08:00",dailyEnd:"23:30",courtCount:4,defaultMatchMinutes:20,minimumRestSlots:0,preferredRestSlots:0,stepMinutes:1};
const byId=new Map(units.map(u=>[u.id,u]));
function run(preferredRestMinutes){
  const begin=performance.now();
  const result=generateGlobalTournamentSchedule({settings,units:units.map(u=>({...u,preferredRestMinutes}))});
  const elapsedMs=Math.round(performance.now()-begin);
  assert.equal(result.complete,true,JSON.stringify(result.conflicts));
  assert.equal(result.assignments.length,239);
  const players=new Map(), courts=new Map(), rests=[];
  for(const a of result.assignments){
    const u=byId.get(a.unitId);
    for(const key of u.participants){
      const rows=players.get(key)||[]; rows.push(a); players.set(key,rows);
    }
    const rows=courts.get(a.court)||[];rows.push(a);courts.set(a.court,rows);
    for(const dep of u.dependencyIds){
      const previous=result.assignments.find(x=>x.unitId===dep);
      assert(previous && previous.endAt<=a.startAt,"Dependency overlap");
    }
  }
  for(const rows of players.values()){
    rows.sort((a,b)=>a.startAt-b.startAt);
    for(let i=1;i<rows.length;i++){
      const mins=(rows[i].startAt-rows[i-1].endAt)/60000;
      assert(mins>=0,"Player overlap");
      if(byId.get(rows[i].unitId).date===byId.get(rows[i-1].unitId).date) rests.push(mins);
    }
  }
  for(const rows of courts.values()){
    rows.sort((a,b)=>a.startAt-b.startAt);
    for(let i=1;i<rows.length;i++) assert(rows[i].startAt>=rows[i-1].endAt,"Court overlap");
  }
  const dayMetrics=dates.map(date=>{
    const rows=result.assignments.filter(a=>byId.get(a.unitId).date===date);
    const open=Math.min(...rows.map(a=>a.startAt)),close=Math.max(...rows.map(a=>a.endAt));
    const busy=rows.reduce((acc,a)=>acc+(a.endAt-a.startAt),0);
    return {date,matches:rows.length,elapsedMinutes:(close-open)/60000,occupiedPct:Math.round(100*busy/((close-open)*4)),simultaneousCategories:rows.some(a=>rows.some(b=>a.categoryId!==b.categoryId&&a.startAt<b.endAt&&b.startAt<a.endAt))};
  });
  return {target:preferredRestMinutes,elapsedMs,matches:result.assignments.length,restGaps:rests.length,targetMetPct:Math.round(100*rests.filter(v=>v>=20).length/rests.length),minimumObserved:Math.min(...rests),dayMetrics};
}
const baseline=run(0), target=run(20);
console.log(JSON.stringify({baseline,target},null,2));
assert(target.targetMetPct >= baseline.targetMetPct,"Target rest underperforms zero preference");
assert(target.dayMetrics.filter(d=>d.simultaneousCategories).length >= baseline.dayMetrics.filter(d=>d.simultaneousCategories).length);
assert(target.dayMetrics.every((d,i)=>d.elapsedMinutes<=baseline.dayMetrics[i].elapsedMinutes));

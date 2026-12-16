import { describe, expect, it } from "vitest";
import { saveTournamentProfileRatings } from "./participant-ratings";

const edit={duprSingles:3.145,duprDoubles:2.98,expectedSingles:3,expectedDoubles:0};
function fixture(current:{duprSingles:number;duprDoubles:number;version:number}|null={duprSingles:3,duprDoubles:0,version:7},changes=1){
  const reads:{sql:string;args:unknown[]}[]=[];
  const writes:{sql:string;args:unknown[]}[]=[];
  const env={HUAU_DB:{
    prepare(sql:string){return {bind(...args:unknown[]){return {sql,args,first:async()=>{reads.push({sql,args});return current;}};}};},
    async batch(statements:typeof writes){writes.push(...statements);return statements.map((_,i)=>({meta:{changes:i?1:changes}}));},
  }} as unknown as Env;
  return {env,reads,writes};
}
describe("targeted tournament DUPR edit",()=>{
  it("preserves exact precision and writes only the scoped profile, existing seed ratings and revision",async()=>{
    const f=fixture();
    expect(await saveTournamentProfileRatings(f.env,"t1","p1",edit)).toEqual({ok:true,ratings:{duprSingles:3.145,duprDoubles:2.98},changed:true});
    expect(f.reads).toHaveLength(1);
    expect(f.reads[0]?.args).toEqual(["p1","t1"]);
    expect(f.writes).toHaveLength(3);
    expect(f.writes[0]?.args).toEqual([3.145,2.98,expect.any(Number),"p1","t1",7]);
    expect(f.writes[1]?.args.slice(0,5)).toEqual(["p1","t1",8,3.145,2.98]);
    expect(f.writes[2]?.args.slice(1)).toEqual(["t1","p1","t1",8,3.145,2.98]);
    const sql=f.writes.map(s=>s.sql).join("\n");
    expect(sql).not.toMatch(/payment_|registrations|entry_members|user_profiles|\bDELETE\b|\bINSERT\b/i);
    expect(sql).toContain("e.source_kind='legacy_pair'");
    expect(sql).toContain("reciprocal.partner_profile_id=p.id");
  });
  it("does not write when already saved",async()=>{
    const f=fixture({duprSingles:3.145,duprDoubles:2.98,version:8});
    expect(await saveTournamentProfileRatings(f.env,"t1","p1",edit)).toMatchObject({ok:true,changed:false});
    expect(f.writes).toHaveLength(0);
  });
  it("rejects stale ratings, a missing profile and invalid precision without writes",async()=>{
    for(const [f,body,code] of [
      [fixture({duprSingles:3.1,duprDoubles:0,version:8}),edit,"DUPR_RATING_CHANGED_REFRESH"],
      [fixture(null),edit,"PLAYER_NOT_FOUND"],
      [fixture(),{...edit,duprSingles:3.1459},"INVALID_DUPR_RATING"],
    ] as const){
      expect(await saveTournamentProfileRatings(f.env,"t1","p1",body)).toMatchObject({ok:false,code});
      expect(f.writes).toHaveLength(0);
    }
  });
  it("reports optimistic concurrency conflict",async()=>{
    const f=fixture(undefined,0);
    expect(await saveTournamentProfileRatings(f.env,"t1","p1",edit)).toMatchObject({ok:false,code:"DUPR_RATING_CHANGED_REFRESH"});
  });
});

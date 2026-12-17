import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { adminAddManualCategory } from "./registration.ts";

const schema = `
CREATE TABLE tournaments(id TEXT PRIMARY KEY, organizer_organization_id TEXT,name TEXT,slug TEXT,sport TEXT,status TEXT,visibility TEXT,start_at INTEGER,end_at INTEGER,timezone TEXT,court_count INTEGER,public_hero_r2_key TEXT,public_participants INTEGER,structure_locked INTEGER,working_revision INTEGER,updated_at INTEGER);
CREATE TABLE tournament_settings(tournament_id TEXT PRIMARY KEY,payment_type TEXT,entry_fee_minor INTEGER,base_fee_minor INTEGER,extra_category_fee_minor INTEGER,registration_close_at INTEGER,regulations_text TEXT,regulations_version INTEGER,dupr_required INTEGER,dupr_max REAL,dupr_as_of_date TEXT,allow_no_dupr INTEGER,max_categories_per_player INTEGER,team_individual_fee_minor INTEGER,team_full_fee_minor INTEGER,team_additional_participation_mode TEXT,team_additional_fee_minor INTEGER,allow_team_age_division_overlap INTEGER);
CREATE TABLE tournament_categories(id TEXT PRIMARY KEY,tournament_id TEXT,name TEXT,entry_type TEXT,competition_gender TEXT,min_age INTEGER,max_age INTEGER,dupr_max REAL,max_entries INTEGER,registration_status TEXT,price_scope TEXT,price_minor INTEGER,currency TEXT,structure_locked INTEGER,format_version_id TEXT);
CREATE TABLE organization_people(id TEXT PRIMARY KEY,organization_id TEXT,user_id TEXT,sport_gender TEXT);
CREATE TABLE tournament_player_profiles(id TEXT PRIMARY KEY,tournament_id TEXT,organization_person_id TEXT,display_name TEXT,player_status TEXT,manual_age INTEGER,dupr_singles REAL,dupr_doubles REAL,dupr_id TEXT,version INTEGER);
CREATE TABLE tournament_player_categories(player_profile_id TEXT,category_id TEXT,partner_profile_id TEXT,created_at INTEGER,updated_at INTEGER,PRIMARY KEY(player_profile_id,category_id));
CREATE TABLE tournament_draw_sessions(category_id TEXT);
CREATE TABLE competitions(category_id TEXT);
CREATE TABLE tournament_entries(id TEXT PRIMARY KEY,category_id TEXT,entry_type TEXT,display_name TEXT,captain_user_id TEXT,status TEXT,waitlist_position INTEGER,seed_rating REAL,created_by_user_id TEXT,created_by_admin INTEGER,source_kind TEXT,source_key TEXT,created_at INTEGER,updated_at INTEGER,version INTEGER);
CREATE TABLE entry_members(id TEXT PRIMARY KEY,entry_id TEXT,organization_person_id TEXT,member_role TEXT,roster_slot INTEGER,status TEXT,invited_user_id TEXT,accepted_at INTEGER,created_at INTEGER,updated_at INTEGER);
CREATE TABLE critical_audit_events(id TEXT PRIMARY KEY,organization_id TEXT,tournament_id TEXT,actor_user_id TEXT,actor_type TEXT,action TEXT,entity_type TEXT,entity_id TEXT,summary TEXT,metadata_json TEXT,created_at INTEGER);
CREATE TABLE payment_orders(id TEXT PRIMARY KEY,tournament_id TEXT,payer_kind TEXT,payer_profile_id TEXT,status TEXT,total_amount_minor INTEGER,subtotal_minor INTEGER,discount_minor INTEGER,amount_paid_minor INTEGER,amount_refunded_minor INTEGER,selected_method TEXT,currency TEXT,version INTEGER);
CREATE TABLE payment_order_items(id TEXT PRIMARY KEY,order_id TEXT,player_profile_id TEXT,category_id TEXT,registration_id TEXT,amount_minor INTEGER,label TEXT);
CREATE TABLE payment_attempts(id TEXT PRIMARY KEY,order_id TEXT,status TEXT);
CREATE TABLE payment_refunds(id TEXT PRIMARY KEY,order_id TEXT);
CREATE TABLE payment_proofs(id TEXT PRIMARY KEY,attempt_id TEXT);
INSERT INTO tournaments VALUES('t','org','Test','test','pickleball','registration_open','public',1,NULL,'America/Montevideo',4,NULL,1,0,1,1);
INSERT INTO tournament_settings(tournament_id,payment_type,base_fee_minor,extra_category_fee_minor,dupr_required,allow_no_dupr,max_categories_per_player) VALUES('t','base_plus_extra',3400,NULL,0,0,3);
INSERT INTO tournament_categories VALUES('old1','t','Mixed B','pair','mixed',0,100,3.6,NULL,'open','free',NULL,'USD',1,NULL),('old2','t','Mixed +50','pair','mixed',50,100,NULL,NULL,'open','free',NULL,'USD',1,NULL),('dest','t','Women B','pair','female',0,100,3.3,NULL,'open','free',NULL,'USD',0,NULL);
INSERT INTO organization_people VALUES('person','org',NULL,'female'),('person1','org',NULL,'male'),('person2','org',NULL,'male');
INSERT INTO tournament_player_profiles VALUES('p','t','person','Player','confirmed',52,0,0,'TESTID',1);
INSERT INTO tournament_player_categories VALUES('p','old1','partner1',1,1),('partner1','old1','p',1,1),('p','old2','partner2',2,2),('partner2','old2','p',2,2);
INSERT INTO tournament_entries(id,category_id,entry_type,status) VALUES('pair1','old1','pair','confirmed'),('pair2','old2','pair','confirmed');
INSERT INTO entry_members(id,entry_id,organization_person_id,status) VALUES('m1','pair1','person','manual'),('m2','pair1','person1','manual'),('m3','pair2','person','manual'),('m4','pair2','person2','manual');
INSERT INTO payment_orders VALUES('order','t','manual_profile','p','awaiting_payment',3400,3400,0,0,0,NULL,'USD',1);
INSERT INTO payment_order_items VALUES('item','order','p','old1',NULL,3400,'Mixed B');
`;
function fixture() {
  const db=new DatabaseSync(":memory:"); db.exec(schema);
  const rows=sql=>db.prepare(sql).all().map(row=>({...row}));
  let invalidations=0;
  let beforeBatch=()=>{};
  const env={HUAU_DB:{
    prepare(sql){return {bind(...args){return {sql,args,first:async()=>db.prepare(sql).get(...args)??null};}};},
    async batch(statements){beforeBatch();db.exec("BEGIN");try{
      const result=statements.map(({sql,args})=>({meta:{changes:db.prepare(sql).run(...args).changes}}));db.exec("COMMIT");return result;
    }catch(e){db.exec("ROLLBACK");throw e;}}
  },HUAU_ASSETS:{delete:async()=>{invalidations++;}}};
  const access={requireUser:async()=>({id:"admin",name:"Admin",email:"admin@example.test"}),isOrgAdmin:async()=>true};
  const add=async(reason="")=>{const r=await adminAddManualCategory("t",new Request("https://test.invalid",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({profileId:"p",categoryId:"dest",reason})}),env,access);return {status:r.status,body:await r.json()};};
  const snapshot=()=>["tournament_entries","entry_members","payment_orders","payment_order_items","payment_attempts","payment_proofs","tournament_player_profiles"].map(t=>rows("SELECT * FROM "+t+" ORDER BY id"));
  return {db,rows,add,snapshot,access,invalidations:()=>invalidations, race:fn=>{beforeBatch=fn;}};
}
describe("manual category addition",()=>{
  for(const status of ["awaiting_payment","pending_review","paid"]) it("preserves pairs, charge and evidence with "+status,async()=>{
    const f=fixture();
    if(status!=="awaiting_payment") f.db.exec(`UPDATE payment_orders SET status='${status}',amount_paid_minor=${status==="paid"?3400:0}; INSERT INTO payment_attempts VALUES('attempt','order','${status==="paid"?"approved":"submitted"}'); INSERT INTO payment_proofs VALUES('proof','attempt');`);
    const before=f.snapshot(); const old=f.rows("SELECT * FROM tournament_player_categories ORDER BY player_profile_id,category_id");
    expect(await f.add()).toEqual({status:201,body:{ok:true}});
    expect(f.snapshot()).toEqual(before);
    expect(f.rows("SELECT * FROM tournament_player_categories WHERE category_id<>'dest' ORDER BY player_profile_id,category_id")).toEqual(old);
    expect(f.rows("SELECT partner_profile_id FROM tournament_player_categories WHERE category_id='dest'")).toEqual([{partner_profile_id:null}]);
    expect(await f.add()).toEqual({status:200,body:{ok:true,alreadyRegistered:true}});
    expect(f.rows("SELECT * FROM critical_audit_events")).toHaveLength(1);
    expect(f.invalidations()).toBe(1);
    f.db.close();
  });
  it("targets only this payer for paid extras on an untouched order",async()=>{
    const f=fixture();f.db.exec("UPDATE tournament_settings SET extra_category_fee_minor=500");
    expect(await f.add()).toEqual({status:201,body:{ok:true,paymentSyncTargets:{registrationIds:[],manualProfileIds:["p"]}}});
    f.db.close();
  });
  it("creates only the new singles entry and member",async()=>{
    const f=fixture();f.db.exec("UPDATE tournament_categories SET entry_type='individual' WHERE id='dest'");
    expect((await f.add()).status).toBe(201);
    expect(f.rows("SELECT entry_type,seed_rating,source_key FROM tournament_entries WHERE category_id='dest'")).toEqual([{entry_type:"individual",seed_rating:0,source_key:"p"}]);
    expect(f.rows("SELECT * FROM entry_members")).toHaveLength(5);
    f.db.close();
  });
  for(const [change,code] of [
    ["UPDATE tournament_settings SET max_categories_per_player=2","MAX_CATEGORIES_REACHED"],
    ["UPDATE tournament_categories SET structure_locked=1 WHERE id='dest'","COMPETITION_STRUCTURE_LOCKED"],
    ["UPDATE tournament_categories SET registration_status='closed' WHERE id='dest'","REGISTRATION_CLOSED"],
    ["UPDATE tournament_categories SET max_entries=0 WHERE id='dest'","ADMIN_CAPACITY_REVIEW_REQUIRED"],
    ["UPDATE tournament_categories SET tournament_id='other' WHERE id='dest'","CATEGORY_NOT_SUPPORTED"],
    ["UPDATE tournament_categories SET competition_gender='male' WHERE id='dest'","GENDER_NOT_ELIGIBLE"],
    ["UPDATE tournament_categories SET min_age=60 WHERE id='dest'","AGE_NOT_ELIGIBLE"],
    ["UPDATE tournament_player_profiles SET dupr_doubles=3.4 WHERE id='p'","CATEGORY_DUPR_LIMIT_EXCEEDED"],
    ["UPDATE tournament_player_profiles SET dupr_id=NULL WHERE id='p'","CATEGORY_DUPR_REQUIRED"],
    ["UPDATE tournament_settings SET extra_category_fee_minor=500; UPDATE payment_orders SET status='paid',amount_paid_minor=3400","MANUAL_ADDITION_PAYMENT_REVIEW_REQUIRED"],
    ["UPDATE organization_people SET user_id='linked' WHERE id='person'","MANUAL_PLAYER_NOT_FOUND"],
  ]) it("refuses "+code,async()=>{
    const f=fixture();f.db.exec(change);const before=f.snapshot();
    expect((await f.add()).body).toMatchObject({ok:false,code});
    expect(f.snapshot()).toEqual(before);
    expect(f.rows("SELECT * FROM critical_audit_events")).toHaveLength(0);f.db.close();
  });
  it("audits an explicitly approved rating exception without changing the rating",async()=>{
    const f=fixture();f.db.exec("UPDATE tournament_player_profiles SET dupr_doubles=3.4 WHERE id='p'");
    expect((await f.add("Director approved")).status).toBe(201);
    expect(f.rows("SELECT action FROM critical_audit_events")).toEqual([{action:"admin_manual_category_dupr_exception"}]);
    expect(f.rows("SELECT dupr_doubles FROM tournament_player_profiles")).toEqual([{dupr_doubles:3.4}]);f.db.close();
  });
  it("rejects concurrent capacity/limit changes without partial writes",async()=>{
    const f=fixture();f.race(()=>f.db.exec("UPDATE tournament_settings SET max_categories_per_player=2"));
    expect((await f.add()).body).toMatchObject({ok:false,code:"MANUAL_CATEGORY_CHANGED_REFRESH"});
    expect(f.rows("SELECT * FROM critical_audit_events")).toHaveLength(0);
    expect(f.rows("SELECT * FROM tournament_player_categories WHERE category_id='dest'")).toHaveLength(0);f.db.close();
  });
  it("denies a user without tournament admin permission",async()=>{
    const f=fixture();f.access.isOrgAdmin=async()=>false;
    expect((await f.add()).status).toBe(403);f.db.close();
  });
});

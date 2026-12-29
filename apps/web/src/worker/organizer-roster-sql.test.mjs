import {describe,it,expect} from "vitest";
import {DatabaseSync} from "node:sqlite";
import {readdirSync,readFileSync} from "node:fs";
import {handleRegistrationApi} from "./registration";
import {handlePaymentApi} from "./payments";
import {groupOrganizerRoster,isRegistered} from "../OrganizerRoster";
const path=new URL("../../../../packages/db/drizzle/",import.meta.url);
function fixture(){
  const db=new DatabaseSync(":memory:");
  for(const file of readdirSync(path).filter(f=>f.endsWith(".sql")).sort())db.exec(readFileSync(new URL(file,path),"utf8"));
  db.exec(`
    INSERT INTO "user"(id,name,email,email_verified,created_at,updated_at) VALUES ('org','Organizador','org@example.test',1,1,1),('a','Nombre igual','a@example.test',1,1,1),('b','Nombre igual','b@example.test',1,1,1);
    INSERT INTO organizations(id,name,slug,type,created_at,updated_at) VALUES ('o','Club','club','club',1,1);
    INSERT INTO tournaments(id,organizer_organization_id,name,slug,sport,status,visibility,start_at,timezone,court_count,created_by_user_id,created_at,updated_at) VALUES
      ('t','o','Torneo','torneo','pickleball','registration_open','public',1,'America/Montevideo',4,'org',1,1),
      ('other','o','Privado','privado','pickleball','registration_open','public',1,'America/Montevideo',4,'org',1,1);
    INSERT INTO tournament_organizers(tournament_id,organizer_email,created_at,updated_at) VALUES ('t','org@example.test',1,1);
    INSERT INTO tournament_categories(id,tournament_id,name,entry_type,registration_status,price_scope,currency,created_at,updated_at) VALUES
      ('s','t','Singles','individual','open','per_person','UYU',1,1),('d','t','Dobles','pair','open','per_person','UYU',1,1),('x','other','Otra','individual','open','per_person','UYU',1,1);
    INSERT INTO organization_people(id,organization_id,user_id,first_name,last_name,source,created_at,updated_at) VALUES
      ('pa','o','a','Nombre','igual','user',1,1),('pb','o','b','Nombre','igual','user',1,1),('pm','o',NULL,'Manual','Uno','manual',1,1);
    INSERT INTO tournament_player_profiles(id,tournament_id,organization_person_id,display_name,created_at,updated_at) VALUES
      ('fa','t','pa','Nombre igual',1,1),('fm','t','pm','Manual Uno',1,1);
    INSERT INTO tournament_player_categories(player_profile_id,category_id,created_at,updated_at) VALUES ('fa','d',1,1),('fm','s',1,1);
    INSERT INTO tournament_entries(id,category_id,entry_type,display_name,status,created_at,updated_at) VALUES ('pair','d','pair','Pareja','pending_payment',1,1);
    INSERT INTO entry_members(id,entry_id,organization_person_id,member_role,status,created_at,updated_at) VALUES
      ('ma','pair','pa','player','accepted',1,1),('mb','pair','pb','player','accepted',1,1);
    INSERT INTO tournament_registrations(id,tournament_id,category_id,entry_id,user_id,registration_number,status,price_scope,base_amount_minor,final_amount_minor,currency,created_at,updated_at) VALUES
      ('ra','t','s',NULL,'a',1,'awaiting_payment','per_person',10000,10000,'UYU',1,1),
      ('rad','t','d','pair','a',2,'awaiting_payment','per_person',10000,10000,'UYU',1,1),
      ('rb','t','d','pair','b',3,'awaiting_payment','per_person',10000,10000,'UYU',1,1),
      ('rx','other','x',NULL,'b',1,'confirmed','per_person',10000,10000,'UYU',1,1);
    INSERT INTO payment_orders(id,tournament_id,payer_kind,payer_user_id,payer_name,currency,total_amount_minor,status,created_at,updated_at) VALUES
      ('order-a','t','user','a','Nombre igual','UYU',10000,'pending_review',1,1),
      ('order-b','t','user','b','Nombre igual','USD',10000,'awaiting_payment',1,1),
      ('order-x','other','user','b','Nombre igual','UYU',20000,'paid',1,1);
    INSERT INTO payment_order_items(id,order_id,registration_id,label,amount_minor,created_at) VALUES
      ('ia','order-a','ra','Singles',10000,1),('ib','order-b','rb','Dobles',10000,1),('ix','order-x','rx','Otra',20000,1);
    INSERT INTO payment_attempts(id,order_id,method,status,amount_minor,created_at,updated_at) VALUES ('proof-attempt','order-a','bank_transfer','submitted',10000,1,1);
    INSERT INTO payment_proofs(id,attempt_id,object_key,original_name,content_type,size_bytes,uploaded_at) VALUES ('receipt','proof-attempt','private','receipt.pdf','application/pdf',1,1);
  `);
  const queries=[];
  const env={HUAU_DB:{prepare(sql){queries.push(sql);const s=db.prepare(sql);return {bind(...args){return {async first(){return s.get(...args)??null},async all(){return{results:s.all(...args)}}}}}}}};
  return {db,env,queries};
}
const access={requireUser:async()=>({id:"org",email:"org@example.test",name:"Organizador"}),isOrgAdmin:async()=>false};
describe("organizer roster SQL against actual migrations",()=>{
  it("returns exactly three people, scoped receipts and separated currencies without writes",async()=>{
    const {db,env,queries}=fixture();
    try{
      const r=await handleRegistrationApi(new Request("https://huau.test/api/organizer/tournaments/t/registrations"),env,access);
      const p=await handlePaymentApi(new Request("https://huau.test/api/organizer/tournaments/t/payments"),env,access);
      expect(r.status).toBe(200);expect(p.status).toBe(200);
      const data=await r.json(), payments=await p.json();const roster=groupOrganizerRoster(data.registrations,payments.orders);
      expect(roster.filter(person=>person.categories.some(isRegistered))).toHaveLength(3);
      expect(roster.find(person=>person.key==="user:a").categories).toHaveLength(2);
      expect(roster.find(person=>person.key==="user:a").categories.find(c=>c.registration.categoryId==="s").orders[0].attempts[0].proofId).toBe("receipt");
      expect(payments.summaryByCurrency.UYU.reviewMinor).toBe(10000);
      expect(payments.summaryByCurrency.USD.pendingMinor).toBe(10000);
      expect(payments.orders.some(o=>o.id==="order-x")).toBe(false);
      expect(queries.every(sql=>/^\s*SELECT/i.test(sql))).toBe(true);expect(queries).toHaveLength(9);
    }finally{db.close()}
  });
});

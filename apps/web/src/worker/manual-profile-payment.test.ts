import { describe, expect, it, vi } from "vitest";
import { syncManualProfileCharge } from "./payments";

vi.mock("./email", () => ({ sendTransactionalEmailOnce: vi.fn(async () => undefined) }));

type Options = { blocked?: boolean; free?: boolean; covered?: boolean; alreadyOpen?: boolean; broken?: boolean };
function fakeEnv(options: Options = {}) {
  const calls: Array<{sql:string; args:unknown[]}> = [];
  const inserted: Array<{sql:string; args:unknown[]}> = [];
  const env = {
    HUAU_DB: {
      prepare(sql: string) {
        return { bind(...args: unknown[]) {
          calls.push({sql,args});
          return {
            async first(): Promise<Record<string,unknown> | null> {
              if (options.broken) throw new Error("D1 unavailable");
              if (sql.includes("FROM tournaments t JOIN organizations o")) return {id:"t1",organizerOrganizationId:"o1",name:"Test",slug:"test",currency:"UYU"};
              if (sql.includes("AS blocked")) return options.blocked ? {blocked:1} : null;
              if (sql.includes("FROM tournament_payment_settings")) return null;
              if (sql.includes("FROM tournament_settings")) return {paymentType:"per_category",entryFeeMinor:100000,baseFeeMinor:null,extraCategoryFeeMinor:null,teamIndividualFeeMinor:null,teamAdditionalParticipationMode:"full",teamAdditionalFeeMinor:null};
              if (sql.includes("FROM payment_order_items poi JOIN payment_orders")) return options.covered ? {id:"paid-item"} : null;
              if (sql.includes("FROM payment_orders WHERE tournament_id=")) return options.alreadyOpen ? {id:"order-one",payerName:"Player",payerEmail:null,currency:"UYU",subtotalMinor:100000,discountMinor:0,totalAmountMinor:100000,dueAt:null} : null;
              if (sql.includes("COUNT(*) as count FROM payment_orders")) return {count:options.covered || options.free ? 0 : 1};
              throw new Error(`Unexpected first: ${sql}`);
            },
            async all() {
              if (sql.includes("FROM tournament_player_profiles p")) return {results:[{profileId:"p1",displayName:"Player",contact:"",categoryId:"c1",categoryName:"Open",entryType:"individual",priceScope:options.free ? "free" : "per_person",priceMinor:options.free ? 0 : 100000,currency:"UYU",sortOrder:0,linkedUserId:null}]};
              if (sql.includes("FROM payment_order_items")) return {results:[{registrationId:null,playerProfileId:"p1",categoryId:"c1",label:"Open",amountMinor:100000}]};
              throw new Error(`Unexpected all: ${sql}`);
            },
            async run() { inserted.push({sql,args}); return {meta:{changes:1}}; },
          };
        }};
      },
      async batch(statements: Array<{run:()=>Promise<unknown>}>) { return Promise.all(statements.map(statement=>statement.run())); },
    },
  } as unknown as Env;
  return {env,calls,inserted};
}

describe("targeted manual-profile payment sync", () => {
  it("creates the charge for this profile only, at the existing category price", async () => {
    const {env,calls,inserted}=fakeEnv();
    expect(await syncManualProfileCharge(env,"t1","p1")).toBe(true);
    const order=inserted.find(row=>row.sql.includes("INSERT INTO payment_orders"));
    expect(order?.args.slice(1,5)).toEqual(["t1","manual_profile",null,"p1"]);
    expect(order?.args[8]).toBe(100000);
    expect(inserted.filter(row=>row.sql.includes("INSERT INTO payment_order_items"))).toHaveLength(1);
    expect(calls.some(row=>row.sql.includes("SELECT DISTINCT userId"))).toBe(false);
    expect(calls.some(row=>row.sql.includes("SELECT DISTINCT id FROM"))).toBe(false);
  });
  it("does not duplicate an unchanged open order", async () => {
    const {env,inserted}=fakeEnv({alreadyOpen:true});
    expect(await syncManualProfileCharge(env,"t1","p1")).toBe(true);
    expect(inserted.some(row=>row.sql.includes("INSERT INTO payment_orders") || row.sql.includes("UPDATE payment_orders"))).toBe(false);
  });
  it("does not generate a charge for free or covered categories", async () => {
    for (const options of [{free:true},{covered:true}]) {
      const {env,inserted}=fakeEnv(options);
      expect(await syncManualProfileCharge(env,"t1","p1")).toBe(true);
      expect(inserted.some(row=>row.sql.includes("INSERT INTO payment_orders"))).toBe(false);
    }
  });
  it("returns an explicit deferred result for protected activity or a failed DB", async () => {
    for (const options of [{blocked:true},{broken:true}]) {
      const {env,inserted}=fakeEnv(options);
      expect(await syncManualProfileCharge(env,"t1","p1")).toBe(false);
      expect(inserted).toHaveLength(0);
    }
  });
});

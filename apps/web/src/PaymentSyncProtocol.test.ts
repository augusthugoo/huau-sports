import { describe, expect, it, vi } from "vitest";
import { indexPaymentDetails, parsePaymentSyncRequest, paymentTargetsFromResult, reconcilePaymentPage, reconcilePaymentTargets, replacePaymentOrder, runPaymentSync, summarizePaymentOrders, type PaymentSyncCursor } from "./PaymentSyncProtocol";

describe("payment reconciliation protocol", () => {
  const user: PaymentSyncCursor = {kind:"user",id:"u1"};
  const profile: PaymentSyncCursor = {kind:"manual_profile",id:"p1"};

  it("rejects legacy automatic full-sync requests and malformed cursors", () => {
    for (const body of [{},null,{mode:"explicit_v1"},{mode:"explicit_v1",cursor:{kind:"unknown",id:"u1"}},{mode:"explicit_v1",cursor:{kind:"user",id:""}}]) {
      expect(parsePaymentSyncRequest(body)).toBeNull();
    }
    expect(parsePaymentSyncRequest({mode:"explicit_v1",cursor:null})).toEqual({cursor:null});
    expect(parsePaymentSyncRequest({mode:"explicit_v1",cursor:user})).toEqual({cursor:user});
  });

  it("executes exactly one payer or zero and reports protected payers as deferred",async()=>{
    const sync=vi.fn(async(_:PaymentSyncCursor)=>false);
    expect(await reconcilePaymentPage(user,sync)).toEqual({ok:true,processed:1,deferred:1,nextCursor:user});
    expect(await reconcilePaymentPage(null,sync)).toEqual({ok:true,processed:0,deferred:0,nextCursor:null});
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith(user);
  });

  it("drives separate requests sequentially, including deferred and terminal pages",async()=>{
    const call=vi.fn(async(cursor:PaymentSyncCursor|null)=>reconcilePaymentPage(cursor===null?user:cursor.kind==="user"?profile:null,async(payer)=>payer.kind==="user"));
    const progress=vi.fn();
    expect(await runPaymentSync(call,()=>true,progress)).toEqual({processed:2,deferred:1,complete:true});
    expect(call.mock.calls).toEqual([[null],[user],[profile]]);
  });

  it("stops when the cursor repeats instead of looping forever",async()=>{
    await expect(runPaymentSync(async()=>reconcilePaymentPage(user,async()=>true),()=>true,()=>{})).rejects.toThrow("PAYMENT_SYNC_CURSOR_NOT_ADVANCED");
  });

  it("stops requesting pages when navigation cancels maintenance",async()=>{
    let active=true;
    const call=vi.fn(async()=>reconcilePaymentPage(user,async()=>true));
    expect(await runPaymentSync(call,()=>active,()=>{active=false;})).toEqual({processed:1,deferred:0,complete:false});
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("uses only affected registrations or manual profiles and reports any deferred stage",async()=>{
    const call=vi.fn(async(path:string)=>({ok:true,paymentSyncPending:path.includes("tournament-players")}));
    const targets=paymentTargetsFromResult({paymentSyncTargets:{registrationIds:["r1","r1"],manualProfileIds:["p1"]}})!;
    expect(await reconcilePaymentTargets(targets,call)).toBe(false);
    expect(call.mock.calls).toEqual([["/api/admin/registrations/r1/payment-sync"],["/api/admin/tournament-players/p1/payment-sync"]]);
    expect(paymentTargetsFromResult({ok:true})).toBeNull();
    expect(paymentTargetsFromResult({paymentSyncTargets:{registrationIds:[42],manualProfileIds:[]}})).toBeNull();
  });

  it("preserves known successful mutation if a follow-up request fails",async()=>{
    expect(await reconcilePaymentTargets({registrationIds:["r1"],manualProfileIds:[]},async()=>{throw new Error("D1 unavailable");})).toBe(false);
  });

  it("updates only the selected order in the local snapshot and recomputes totals",()=>{
    const pending={id:"a",status:"awaiting_payment",totalAmountMinor:3400,amountPaidMinor:0,amountRefundedMinor:0};
    const other={...pending,id:"b",status:"pending_review"};
    const settled={...pending,status:"paid",amountPaidMinor:3400};
    const orders=replacePaymentOrder([pending,other],settled,"a");
    expect(orders[1]).toBe(other);
    expect(summarizePaymentOrders(orders)).toEqual({expectedMinor:6800,paidMinor:3400,refundedMinor:0,reviewMinor:3400,pendingMinor:0});
    expect(replacePaymentOrder(orders,null,"a")).toEqual([other]);
  });

  it("keeps details in their original order and isolated by order id",()=>{
    const a={orderId:"a",id:1}, b={orderId:"b",id:2}, c={orderId:"a",id:3};
    const indexed=indexPaymentDetails([a,b,c]);
    expect(indexed.get("a")).toEqual([a,c]);
    expect(indexed.get("b")).toEqual([b]);
  });
});

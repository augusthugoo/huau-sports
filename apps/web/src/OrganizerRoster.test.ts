import {describe,expect,it} from "vitest";
import {groupOrganizerRoster,isRegistered,type OrganizerRegistration as R,type OrganizerOrder as O} from "./OrganizerRoster";
const row=(data:Partial<R>):R=>({id:"r",userId:"a",userName:"Same Name",userEmail:null,entryName:null,categoryId:"singles",categoryName:"Singles",entryType:"individual",status:"confirmed",currency:"UYU",source:"online",finalAmountMinor:100,paidAmountMinor:0,...data});
const order=(data:Partial<O>):O=>({id:"p",payerName:"Payer",payerEmail:null,currency:"UYU",totalAmountMinor:100,amountPaidMinor:0,amountRefundedMinor:0,status:"awaiting_payment",selectedMethod:null,items:[],attempts:[],...data});
describe("organizer compact roster",()=>{
  it("counts people, not categories, pair entries, or equal names",()=>{
    const people=groupOrganizerRoster([
      row({id:"a1"}),row({id:"a2",categoryId:"doubles",entryType:"pair"}),row({id:"b1",userId:"b",categoryId:"doubles",entryType:"pair"}),
      row({id:"member-a",source:"member",categoryId:"doubles"}),row({id:"profile-a",source:"profile",manualProfileId:"pa",categoryId:"singles"}),
      row({id:"draft",userId:"c",status:"draft"}),row({id:"wait",userId:"d",status:"waitlisted"}),row({id:"cancel",userId:"e",status:"cancelled"})
    ],[]);
    expect(people).toHaveLength(4);
    expect(people.find(p=>p.key==="user:a")!.categories).toHaveLength(2);
    expect(people.filter(p=>p.categories.some(isRegistered))).toHaveLength(2);
  });
  it("connects payment by item, never payer name; receipt does not imply paid",()=>{
    const p=groupOrganizerRoster([row({id:"r1"}),row({id:"r2",categoryId:"doubles"})],[
      order({status:"pending_review",items:[{id:"i",label:"reg1",amountMinor:100,registrationId:"r1"}],attempts:[{id:"proof",method:"bank_transfer",status:"submitted",amountMinor:100,proofId:"file",proofName:"a.pdf"}]})
    ])[0]!;
    expect(p.categories.map(c=>c.payment)).toEqual(["review","pending"]);
    expect(p.categories[0]!.orders[0]!.attempts[0]!.proofId).toBe("file");
  });
  it("distinguishes courtesy, legacy, refund, and covered",()=>{
    const people=groupOrganizerRoster([row({id:"free",finalAmountMinor:0}),row({id:"courtesy",categoryId:"x",finalAmountMinor:0,baseAmountMinor:100,discountMinor:100}),row({id:"refund",categoryId:"y",paidAmountMinor:100,refundedAmountMinor:100}),row({id:"covered",categoryId:"z",covered:true}),row({id:"manual",userId:null,manualProfileId:"p2",source:"profile"})],[]);
    expect(people.find(p=>p.key==="user:a")!.categories.map(c=>c.payment)).toEqual(["free","courtesy","refunded","covered"]);
    expect(people.find(p=>p.key==="profile:p2")!.categories[0]!.payment).toBe("unknown");
  });
});

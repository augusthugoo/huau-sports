export type OrganizerRegistration = {
  id:string; userId?:string|null; personId?:string|null; manualProfileId?:string|null;
  userName:string; userEmail:string|null; entryName:string|null; registrationNumber?:number;
  categoryId:string; categoryName:string; entryType:"individual"|"pair"|"team"; entryStatus?:string|null;
  status:string; finalAmountMinor?:number; baseAmountMinor?:number; discountMinor?:number;
  paidAmountMinor?:number; refundedAmountMinor?:number; currency:string|null;
  covered?:boolean;coveredByRegistrationId?:string|null;isManual?:boolean;
  source?:"online"|"profile"|"member"; profilePaymentStatus?:string; priceScope?:string;
};
export type OrganizerAttempt = {id:string;method:string;status:string;amountMinor:number;proofId:string|null;proofName:string|null};
export type OrganizerOrder = {
  id:string; payerKind?:string;payerUserId?:string|null;payerProfileId?:string|null;
  payerName:string;payerEmail:string|null;currency:string;totalAmountMinor:number;
  amountPaidMinor:number;amountRefundedMinor:number;status:string;selectedMethod:string|null;
  items:Array<{id:string;label:string;amountMinor:number;registrationId?:string|null;playerProfileId?:string|null;categoryId?:string|null}>;
  attempts:OrganizerAttempt[];
};
export type PaymentState="paid"|"pending"|"review"|"refunded"|"partial-refund"|"covered"|"courtesy"|"free"|"unknown";
export type RosterCategory={registration:OrganizerRegistration;orders:OrganizerOrder[];payment:PaymentState};
export type RosterPerson={key:string;name:string;email:string|null;categories:RosterCategory[]};
const keyFor=(r:OrganizerRegistration)=>r.userId?`user:${r.userId}`:r.manualProfileId?`profile:${r.manualProfileId}`:r.personId?`person:${r.personId}`:null;
const sourcePriority=(r:OrganizerRegistration)=>r.source==="online"?3:r.source==="profile"?2:1;
export function paymentState(r:OrganizerRegistration,orders:OrganizerOrder[]):PaymentState{
  if(r.covered)return "covered";
  if(r.source==="online"||!r.source){
    if(r.finalAmountMinor===0)return (r.baseAmountMinor??0)>0&&(r.discountMinor??0)>0?"courtesy":"free";
    if((r.refundedAmountMinor??0)>0)return (r.paidAmountMinor??0)>(r.refundedAmountMinor??0)?"partial-refund":"refunded";
  }
  if(orders.some(o=>o.status==="pending_review"))return "review";
  if(orders.some(o=>o.status==="draft"||o.status==="awaiting_payment"))return "pending";
  if(orders.some(o=>o.status==="partially_refunded"))return "partial-refund";
  if(orders.length&&orders.every(o=>o.status==="refunded"))return "refunded";
  if(r.source==="online"||!r.source){
    if((r.finalAmountMinor??0)>0&&(r.paidAmountMinor??0)>=(r.finalAmountMinor??0))return "paid";
    return (r.finalAmountMinor??0)>0?"pending":"unknown";
  }
  if(orders.some(o=>o.status==="paid"))return "paid";
  if(r.priceScope==="free")return "free";
  return "unknown"; // legacy profile without scoped ledger is not proof of payment
}
export function groupOrganizerRoster(registrations:OrganizerRegistration[],orders:OrganizerOrder[]):RosterPerson[]{
  const byRegistration=new Map<string,OrganizerOrder[]>(),byProfileCategory=new Map<string,OrganizerOrder[]>();
  const add=(map:Map<string,OrganizerOrder[]>,key:string,order:OrganizerOrder)=>{const list=map.get(key)??[];if(list.at(-1)?.id!==order.id)list.push(order);map.set(key,list);};
  for(const order of orders){
    if(order.status==="cancelled")continue;
    for(const item of order.items){
      if(item.registrationId)add(byRegistration,item.registrationId,order);
      if(item.playerProfileId&&item.categoryId)add(byProfileCategory,`${item.playerProfileId}:${item.categoryId}`,order);
    }
  }
  const grouped=new Map<string,{person:RosterPerson;categories:Map<string,OrganizerRegistration>}>();
  for(const row of registrations){
    if(["cancelled","rejected"].includes(row.status))continue;
    const key=keyFor(row);if(!key)continue;
    let group=grouped.get(key);
    if(!group){group={person:{key,name:row.userName,email:row.userEmail,categories:[]},categories:new Map()};grouped.set(key,group);}
    const prior=group.categories.get(row.categoryId);
    if(!prior||sourcePriority(row)>sourcePriority(prior))group.categories.set(row.categoryId,row);
    else if(row.source==="member"&&!prior.entryStatus&&row.entryStatus)group.categories.set(row.categoryId,{...prior,entryStatus:row.entryStatus,entryName:row.entryName});
  }
  for(const {person,categories} of grouped.values()){
    person.categories=[...categories.values()].map(registration=>{
      const linked=registration.coveredByRegistrationId?byRegistration.get(registration.coveredByRegistrationId):byRegistration.get(registration.id);
      const profile=registration.manualProfileId?byProfileCategory.get(`${registration.manualProfileId}:${registration.categoryId}`):undefined;
      const related=[...new Map([...(linked??[]),...(profile??[])].map(o=>[o.id,o])).values()];
      return {registration,orders:related,payment:paymentState(registration,related)};
    });
  }
  return [...grouped.values()].map(g=>g.person).sort((a,b)=>a.name.localeCompare(b.name,"es")||a.key.localeCompare(b.key));
}
export const isRegistered=(category:RosterCategory)=>!["draft","waitlisted","cancelled","rejected"].includes(category.registration.status)&&category.registration.entryStatus!=="waitlisted";

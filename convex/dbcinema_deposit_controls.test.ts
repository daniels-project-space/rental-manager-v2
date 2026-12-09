import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth",()=>({authComponent:{safeGetAuthUser:vi.fn(async()=>({_id:"owner"}))}}));
import {resumeRentalRefund,resumeRentalPriceReview,retryDepositRefund,resumeDepositRefund,addEquipment,applyRentalPrice,previewRentalPrice,withdrawRentalPrice,completeReturn,previewReturn,rentalControls,returnInspectionContext,returnClaimEvidence} from "./dbcinema_chat";
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.clearAllMocks()});
const selection={booking_id:"fixture-rental",actual_returned_at:1,damage_assessed:20,deposit_kept:20,reason:"Inspected issue with documented evidence.",charge_late:false,inspection:[{key:"camera",condition:"issue",details:"Documented damaged case",openCase:false}]};
function fixture(value:unknown){vi.stubEnv("OWNER_AUTH_REQUIRED","false");vi.stubEnv("ALLOW_WEBSITE_RETURN_WRITES","true");vi.stubEnv("DBCINEMA_CONVEX_URL","https://fixture.invalid");vi.stubEnv("DBCINEMA_ADMIN_TOKEN","local-owner-fixture");const request=vi.fn(async(_url:string,options:RequestInit)=>new Response(JSON.stringify({status:"success",value})));vi.stubGlobal("fetch",request);return request}
function ownerContext(){
 vi.stubEnv("CONVEX_SITE_URL","https://owner.convex.site");
 return {auth:{getUserIdentity:async()=>({subject:"owner",issuer:"https://owner.convex.site"})},runQuery:async()=>({auth_user_id:"owner"})};
}
describe("DB Cinema deposit bridge",()=>{
 it("requires explicit operator confirmation before any source call",async()=>{const call=fixture({ok:true});await expect((completeReturn as any)._handler({}, {...selection,confirmed:false,reviewed_snapshot:"review"})).rejects.toThrow("Review and confirm");expect(call).not.toHaveBeenCalled()});
 it("forwards the exact reviewed retained amount, inspection and snapshot",async()=>{const call=fixture({ok:true,released:80,kept:20});expect(await(completeReturn as any)._handler(ownerContext(), {...selection,confirmed:true,reviewed_snapshot:"immutable",ownerClaimToken:"claim-fixture"})).toMatchObject({released:80,kept:20});const body=JSON.parse(String(call.mock.calls[0][1].body));expect(body.path).toBe("checkout:markReturned");expect(body.args).toMatchObject({bookingId:"fixture-rental",depositKept:20,damageKept:20,expectedSnapshot:"immutable",token:"local-owner-fixture",ownerClaimToken:"claim-fixture",inspection:selection.inspection})});
 it("uses the authoritative source inspection and a separate non-executing preview",async()=>{const call=fixture({snapshot:"source",financial:{depositRefund:80}});await(returnInspectionContext as any)._handler({}, {booking_id:"fixture-rental"});await(previewReturn as any)._handler(ownerContext(), selection);expect(call.mock.calls.map(row=>JSON.parse(String(row[1].body)).path)).toEqual(["returnInspections:context","checkout:previewReturned"])});
 it("excludes refundable security from the rental price/refund calculator",async()=>{fixture({status:"confirmed",total:150,depositAmount:50,depositHoldAmount:0,controlsSnapshot:"source",lineItems:[],rentalRefunds:[]});expect(await(rentalControls as any)._handler({}, {booking_id:"fixture-rental"})).toMatchObject({total:100,depositAmount:50})});
 it("keeps the owner gate before contacting the website",async()=>{const call=fixture({});vi.stubEnv("OWNER_AUTH_REQUIRED","true");vi.stubEnv("RENTAL_MANAGER_ACCESS","owner");await expect((returnInspectionContext as any)._handler({}, {booking_id:"fixture-rental"})).rejects.toThrow();expect(call).not.toHaveBeenCalled()});
 it("keeps evidence lookup and reviewed money claims owner-only with direct dashboard access",async()=>{
  const call=fixture([]);
  await expect((returnClaimEvidence as any)._handler({}, {booking_id:"fixture-rental"})).rejects.toThrow();
  await expect((previewReturn as any)._handler({}, selection)).rejects.toThrow();
  await expect((completeReturn as any)._handler({}, {...selection,confirmed:true,reviewed_snapshot:"review"})).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  await (returnClaimEvidence as any)._handler(ownerContext(), {booking_id:"fixture-rental"});
  expect(JSON.parse(String(call.mock.calls[0][1].body))).toMatchObject({path:"securityChargeState:evidenceOptions",args:{bookingId:"fixture-rental"}});
 });
 it("never passes a claim code with a preview or a clean return",async()=>{
  const call=fixture({snapshot:"review"});
  const clean={...selection,deposit_kept:0,damage_assessed:0,charge_late:false,sendReviewRequest:false};
  await (previewReturn as any)._handler({}, {...clean,ownerClaimToken:"should-not-leave-manager"});
  await (completeReturn as any)._handler({}, {...clean,confirmed:true,reviewed_snapshot:"review",ownerClaimToken:"should-not-leave-manager"});
  for(const [,request] of call.mock.calls){
   const args=JSON.parse(String(request.body)).args;
   expect(args).not.toHaveProperty("ownerClaimToken");
   expect(args.sendReviewRequest).toBe(false);
  }
 });
 it("honours the same write rollout gate as Return Hub before contacting the payment action",async()=>{
  const call=fixture({snapshot:"review"});
  vi.stubEnv("ALLOW_WEBSITE_RETURN_WRITES","false");
  await expect((completeReturn as any)._handler(ownerContext(),{...selection,confirmed:true,reviewed_snapshot:"review",ownerClaimToken:"claim-fixture"})).rejects.toThrow("not enabled");
  expect(call).not.toHaveBeenCalled();
  await (previewReturn as any)._handler(ownerContext(),selection);
  expect(JSON.parse(String(call.mock.calls[0][1].body)).path).toBe("checkout:previewReturned");
 });
});

describe("DB Cinema reviewed price controls",()=>{
 it("blocks unconfirmed decisions before contacting the source",async()=>{const call=fixture({});await expect((applyRentalPrice as any)._handler({}, {booking_id:"fixture",request_id:"fixture-price-01234",new_total:125,reviewed_snapshot:"source",direction:"increase",confirmed:false})).rejects.toThrow("Review and confirm");expect(call).not.toHaveBeenCalled()});
 it("routes increases to renter acceptance and decreases to original-card refunds",async()=>{const call=fixture({});const a={booking_id:"fixture",request_id:"fixture-price-01234",new_total:125,reviewed_snapshot:"source",confirmed:true};await (applyRentalPrice as any)._handler({}, {...a,direction:"increase"});await (applyRentalPrice as any)._handler({}, {...a,direction:"decrease"});const bodies=call.mock.calls.map(row=>JSON.parse(String(row[1].body)));expect(bodies.map(b=>b.path)).toEqual(["rentalPriceState:propose","rentalPricePayments:decrease"]);for(const b of bodies)expect(b.args).toMatchObject({newTotal:125,expectedSnapshot:"source",confirmed:true})});
 it("keeps preview read-only and withdrawal confirmed",async()=>{const call=fixture({current:100,newTotal:125,delta:25,snapshot:"source"});await(previewRentalPrice as any)._handler({}, {booking_id:"fixture",new_total:125});expect(JSON.parse(String(call.mock.calls[0][1].body)).path).toBe("rentalPriceState:preview");await expect((withdrawRentalPrice as any)._handler({}, {proposal_id:"price",confirmed:false})).rejects.toThrow("Confirm");expect(call).toHaveBeenCalledTimes(1)});
});

it("preserves the website equipment-acceptance step in Quick Reply",async()=>{fixture({id:"addition",url:"",awaitingAcceptance:true});expect(await(addEquipment as any)._handler({}, {booking_id:"fixture-rental",listing_id:"fixture-lens",request_id:"fixture-equipment-123",qty:1,reason:"Operator addition",operator_confirmed:true,expected_snapshot:"source",expected_quote:"quote"})).toMatchObject({applied:false,awaiting_acceptance:true,addition_id:"addition"})});

describe("DB Cinema refund recovery bridge",()=>{
 it("blocks unconfirmed resumption/retries before any remote call",async()=>{const call=fixture({});await expect((resumeDepositRefund as any)._handler({}, {booking_id:"fixture",confirmed:false})).rejects.toThrow("Confirm");await expect((retryDepositRefund as any)._handler({}, {booking_id:"fixture",refund_id:"re_fixture",request_id:"fixture-retry-01234",reviewed_snapshot:"source",confirmed:false})).rejects.toThrow("Review");expect(call).not.toHaveBeenCalled()});
 it("passes original refund identity and reviewed snapshot for a confirmed retry",async()=>{const call=fixture({ok:true});await(retryDepositRefund as any)._handler({}, {booking_id:"fixture",refund_id:"re_fixture",request_id:"fixture-retry-01234",reviewed_snapshot:"source",confirmed:true});expect(JSON.parse(String(call.mock.calls[0][1].body))).toMatchObject({path:"checkout:retryDepositRefund",args:{bookingId:"fixture",refundId:"re_fixture",requestId:"fixture-retry-01234",expectedSnapshot:"source",confirmed:true}})});
 it("exposes only a valid Stripe approval link in provider-review errors",async()=>{fixture({});const payload={status:"error",errorData:{code:"DEPOSIT_REFUND_REVIEW",approvalUrl:"https://dashboard.stripe.com/settings/approvals/requests/apreq_fixture"}};vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify(payload))));await expect((resumeDepositRefund as any)._handler({}, {booking_id:"fixture",confirmed:true})).rejects.toMatchObject({data:{approvalUrl:payload.errorData.approvalUrl}});payload.errorData.approvalUrl="https://fixture.invalid/unsafe";const denied=await(resumeDepositRefund as any)._handler({}, {booking_id:"fixture",confirmed:true}).catch((e:any)=>e.data);expect(denied).not.toHaveProperty("approvalUrl")});
});

it("requires confirmation and routes original fee/price resume requests",async()=>{const call=fixture({});await expect((resumeRentalRefund as any)._handler({}, {refund_id:"fee",confirmed:false})).rejects.toThrow("Confirm");await expect((resumeRentalPriceReview as any)._handler({}, {proposal_id:"price",confirmed:false})).rejects.toThrow("Confirm");expect(call).not.toHaveBeenCalled();await(resumeRentalRefund as any)._handler({}, {refund_id:"fee",confirmed:true});await(resumeRentalPriceReview as any)._handler({}, {proposal_id:"price",confirmed:true});expect(call.mock.calls.map(row=>JSON.parse(String(row[1].body)).path)).toEqual(["checkout:resumeRentalRefund","rentalPricePayments:resumeReview"])});

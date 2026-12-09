import pairedQuotes from "./fixtures/renter-native-quotes.json";
import {describe,it,expect} from "vitest";
import inquiryNativeQuote from "./fixtures/renter-inquiry-native-quote.json";
import jointNativeQuote from "./fixtures/renter-joint-native-quote.json";
import bodyAlternativePriceClaim from "./fixtures/renter-body-alternative-price-claim.json";
import {renterPriceEvidence} from "./renter-price-evidence";
import type {ToolReceipt} from "./renter-tool-evidence";
import {unsupportedPriceClaims} from "../../convex/lib/price_claims";
import {draftEvidenceValidator} from "../../convex/lib/renter_draft_evidence";
const receipt=(tool:string,result:Record<string,unknown>,call_id="call"):ToolReceipt=>({tool,result,call_id});
describe("server price receipt adapters",()=>{
 it("validates the captured actual body-alternative reply without borrowing the original kit's price",()=>{
  const proof=bodyAlternativePriceClaim.prices as import("../../convex/lib/price_claims").PriceEvidence[];
  expect(unsupportedPriceClaims(bodyAlternativePriceClaim.text,proof,bodyAlternativePriceClaim.request)).toEqual([]);
  expect(unsupportedPriceClaims(bodyAlternativePriceClaim.text.replace("£70","£75"),proof,bodyAlternativePriceClaim.request)).not.toEqual([]);
 });
 it("binds an alternative named at the end of a completed offer sentence to its own Native price",()=>{
  const candidate={name:"BMPCC 6K Pro",listing_name:"Bmpcc 6k pro camera body set",daily_price_gbp:35,quote:{days:2,quantity:1,daily_rate_gbp:35,listed_total_gbp:70,source:"hygglo_tier",start_date:"2026-10-20",end_date:"2026-10-21"}};
  const request={items:[{name:"BMPCC 6K Full Frame",aliases:["Blackmagic 6K Full Frame"],quantity:1}],start_date:"2026-10-20",end_date:"2026-10-21"};
  const claim="For the Blackmagic 6K Full Frame kit, the supplied storage is 1x 1TB CFexpress Type B card.\n\nIf you're looking for a cheaper body-only option with built-in ND, the best fit is the Blackmagic Pocket Cinema Camera 6K Pro. It has an active EF mount and Super 35 sensor. For 20–21 October (2 days), it is £35/day (£70 total).";
  const proof=renterPriceEvidence([receipt("find_owned_alternatives",{alternatives:[candidate]})]);
  expect(unsupportedPriceClaims(claim,proof,request)).toEqual([]);
  expect(unsupportedPriceClaims(claim.replace("£70","£80"),proof,request)).not.toEqual([]);
  expect(unsupportedPriceClaims(claim.replace("(2 days)","(4 days)"),proof,request)).not.toEqual([]);
  expect(unsupportedPriceClaims("Blackmagic 6K Full Frame is £35/day (£70 total for 2 days).",proof,request)).not.toEqual([]);
 });
 it("binds an exact quote's short name only to the verified account and listing",()=>{
  const listing="Sony A7 ii mirrorless Camera full frame digital cinema + 28-70mm Zoom FE Sony lens + 128gb sd card Sony a7ii";
  const native={found:true,matched_listing:listing,product_id:1172846,account_slug:"leo",days:2,quantity:1,daily_rate_gbp:28,listed_total_gbp:56,source:"hygglo_tier"};
  const identities=[{account_slug:"leo",product_id:1172846,names:["Sony A7 II",listing]}];
  const request={items:[{name:"Sony A7 II",quantity:1}]};
  const claim="Yes, the Sony A7 II kit is available for the 6th to the 7th of October. For the 2 days, the total comes to £56.";
  expect(unsupportedPriceClaims(claim,renterPriceEvidence([receipt("lookup_pricing",native)],identities),request)).toEqual([]);
  const evidence=renterPriceEvidence([receipt("lookup_pricing",native)],identities);
  const durationFirst="Yes, the Sony A7 II kit is available from the 6th to the 7th of October. For 2 days, the total is £56.";
  expect(unsupportedPriceClaims(durationFirst,evidence,request)).toEqual([]);
  expect(unsupportedPriceClaims(durationFirst.replace("For 2 days","For 4 days"),evidence,request)).not.toEqual([]);
  expect(unsupportedPriceClaims(durationFirst.replace("For 2 days","For the Pyxis"),evidence,request)).not.toEqual([]);
  for(const changed of [{...native,product_id:1172847},{...native,account_slug:"diogo"},{...native,account_slug:undefined}]){
   const proof=renterPriceEvidence([receipt("lookup_pricing",changed)],identities);
   expect(proof[0].names).not.toContain("Sony A7 II");
   expect(unsupportedPriceClaims(claim,proof,request)).not.toEqual([]);
  }
 });
 it("keeps exact alternative duration, quantity and base separate",()=>{
  const result=renterPriceEvidence([receipt("find_owned_alternatives",{alternatives:[{name:"BMPCC 6K Pro",daily_price_gbp:35,quote:{days:3,quantity:2,daily_rate_gbp:30,listed_total_gbp:180,source:"hygglo_tier",start_date:"2026-10-02",end_date:"2026-10-04"}}]})]);
  expect(result[0]).toMatchObject({names:["BMPCC 6K Pro"],days:3,quantity:2,daily_rate_gbp:30,base_rate_gbp:35,total_gbp:180,start_date:"2026-10-02"});
 });
 it("does not treat arbitrary numeric keys or failed results as rental evidence",()=>{
  expect(renterPriceEvidence([receipt("knowledge_search",{daily_price:99,total_gbp:99}),receipt("lookup_pricing",{found:false,matched_listing:"FX3",days:1,quantity:1,daily_rate_gbp:99}),receipt("find_owned_alternatives",{alternatives:[{name:"Unknown",daily_price_gbp:99,price_requires_owner_confirmation:true}]})])).toEqual([]);
 });
 it("does not treat the model's echoed item_name as verified identity",()=>{
  expect(renterPriceEvidence([receipt("lookup_pricing",{found:true,item_name:"Pyxis",days:1,quantity:1,daily_rate_gbp:40,listed_total_gbp:40})])).toEqual([]);
 });
 it("keeps an unverified multi-day catalog rate as base-only evidence",()=>{
  const got=renterPriceEvidence([receipt("lookup_pricing",{found:true,matched_canonical:"Sony FX3",days:3,quantity:1,daily_rate_gbp:40,listed_total_gbp:null,source:"curated_catalog",multi_day_basis:"unknown_no_listing"})]);
  expect(got[0]).toMatchObject({base_rate_gbp:40});expect(got[0].daily_rate_gbp).toBeUndefined();expect(got[0].total_gbp).toBeUndefined();
 });
 it("retains only the latest authoritative Lab order after a modification",()=>{
  const old=receipt("get_lab_order",{days:3,lines:[{name:"FX3",qty:1,effective_rate_gbp:30,line_total_gbp:90}],total_gbp:90},"before");
  const next=receipt("get_lab_order",{days:4,lines:[{name:"FX3",qty:2,effective_rate_gbp:30,line_total_gbp:240}],total_gbp:240},"after");
  const got=renterPriceEvidence([old,next]);expect(got).toHaveLength(2);expect(got.every(g=>g.days===4)).toBe(true);expect(got.find(g=>g.kind==="basket")?.total_gbp).toBe(240);
 });
});

describe("dated duplicate-listing price options",()=>{
 const thread="__probe__duplicate-prices";
 const account="leo";
 const request={items:[{name:"Blackmagic 6K Full Frame",quantity:1}],start_date:"2026-12-12",end_date:"2026-12-12"};
 const selection=()=>({ok:false,selection_required:true,reason:"multiple_verified_listings",source:"verified_listing_choices",
  thread_id:thread,account_slug:account,matched_canonical:"BMPCC 6K Pro",days:1,quantity:1,
  start_date:request.start_date,end_date:request.end_date,
  listing_options:[
   {product_id:1048175,option_label:"Option 1",daily_rate_gbp:35,source:"hygglo_tier"},
   {product_id:954030,option_label:"Option 2",daily_rate_gbp:47,source:"hygglo_listing"},
  ]});
 it("proves only the server-returned option rates, never a selected or combined total",()=>{
  const receiptText="We have several listing options for the BMPCC 6K Pro:\n• Option 1: £35/day\n• Option 2: £47/day\nWhich listing option did you have in mind?";
  const proof=renterPriceEvidence([receipt("quote_booking_addition",selection())],[],thread,account);
  expect(proof).toHaveLength(2);
  expect(proof.every(item=>item.kind==="rental"&&item.total_gbp===undefined&&item.days===1&&item.start_date===request.start_date)).toBe(true);
  expect(unsupportedPriceClaims(receiptText,proof,request)).toEqual([]);
  expect(unsupportedPriceClaims(receiptText.replace("£35/day","£36/day"),proof,request)).not.toEqual([]);
  expect(unsupportedPriceClaims(`${receiptText}\nAdding one would bring the complete booking to £85.`,proof,request)).not.toEqual([]);
 });
 it("rejects a choice from another account, thread, dates, malformed option, or unrelated ambiguity",()=>{
  const native=selection();
  for(const changed of [
   {...native,account_slug:"diogo"},
   {...native,thread_id:"__probe__other"},
   {...native,end_date:"2026-12-13"},
   {...native,reason:"multiple_matching_listings"},
   {...native,listing_options:[...native.listing_options,{...native.listing_options[0],product_id:7}]},
   {...native,listing_options:[{...native.listing_options[0],daily_rate_gbp:35.001},native.listing_options[1]]},
  ]) expect(renterPriceEvidence([receipt("quote_booking_addition",changed)],[],thread,account)).toEqual([]);
  expect(renterPriceEvidence([receipt("quote_booking_addition",native)],[],thread,"diogo")).toEqual([]);
 });
});

it("binds a complete read-only proposal to its thread, base basket, addition, dates and conditional claim",()=>{
 const base=[{name:"Sony A7 II",quantity:1}], added=[{name:"Sony 28-70mm",quantity:1}];
 const quote={days:2,start_date:"2026-10-06",end_date:"2026-10-07",lines:[{name:"Sony A7 II",qty:1,line_total_gbp:56},{name:"Sony 28-70mm",qty:1,line_total_gbp:36}],total_gbp:92};
 const native={ok:true,preview_only:true,source:"native_lab_proposal",thread_id:"__probe__quote",base_items:base,added_items:added,quote};
 const scope={items:base,start_date:quote.start_date,end_date:quote.end_date};
 const proof=renterPriceEvidence([receipt("quote_booking_addition",native)],[],native.thread_id);
 const claim="One extra Sony 28-70mm would bring your booking total to £92.";
 expect(unsupportedPriceClaims(claim,proof,scope)).toEqual([]);
 const baseProof={...proof[0],proposal:undefined,items:base,total_gbp:56};
 const fromTo="One extra Sony 28-70mm would bring your booking total from £56 to £92.";
 expect(unsupportedPriceClaims(fromTo,[baseProof,...proof],scope)).toEqual([]);
 expect(unsupportedPriceClaims(fromTo,[baseProof],scope)).toHaveLength(1);
 expect(unsupportedPriceClaims(fromTo.replace("£56","£55"),[baseProof,...proof],scope)).toHaveLength(1);

 const unchanged={...proof[0],proposal:undefined,items:base,total_gbp:56};
 expect(unsupportedPriceClaims(claim.replace("£92","£56"),[unchanged],scope)).toHaveLength(1);

 const nativeLens={found:true,matched_canonical:"Sony 28-70mm",days:2,quantity:1,daily_rate_gbp:18,listed_total_gbp:36,source:"hygglo_tier",start_date:quote.start_date,end_date:quote.end_date};
 const actual="An extra Sony 28-70mm lens would cost £36 for the 2 days (6 to 7 October). Adding it would bring your complete booking total to £92.";
 const fullProof=[...proof,...renterPriceEvidence([receipt("lookup_pricing",nativeLens)])];
 expect(unsupportedPriceClaims(actual,fullProof,scope)).toEqual([]);
 const declined="Adding that 1 extra Sony 28-70mm lens would bring the total to £92 for the 2 days.";
 expect(unsupportedPriceClaims(declined,proof,scope)).toEqual([]);
 expect(unsupportedPriceClaims(declined,[{...proof[0],proposal:undefined,items:base,total_gbp:56}],scope)).toHaveLength(1);
 expect(unsupportedPriceClaims(declined.replace("£92","£56"),[{...proof[0],proposal:undefined,items:base,total_gbp:56}],scope)).toHaveLength(1);

 expect(unsupportedPriceClaims(actual.replace("would bring","brings"),fullProof,scope)).toHaveLength(1);

 for(const text of [claim.replace("would bring","brings"),claim.replace("One extra","Two extra"),claim.replace("Sony 28-70mm","Sony GM 24-70mm"),claim.replace("£92","£100")])expect(unsupportedPriceClaims(text,proof,scope),text).toHaveLength(1);
 expect(unsupportedPriceClaims(claim,proof,{...scope,items:[{name:"Sony A7 III",quantity:1}]})).toHaveLength(1);
 expect(unsupportedPriceClaims(claim,proof,{...scope,end_date:"2026-10-08"})).toHaveLength(1);
 expect(renterPriceEvidence([receipt("quote_booking_addition",native)],[],"__probe__other")).toEqual([]);
 expect(renterPriceEvidence([receipt("quote_booking_addition",{...native,ok:false})],[],native.thread_id)).toEqual([]);
 expect(renterPriceEvidence([receipt("quote_booking_addition",{...native,quote:{...quote,lines:[quote.lines[0],{...quote.lines[1],line_total_gbp:null}]}})],[],native.thread_id)).toEqual([]);
});


describe("native proposed line prices survive the evidence handoff",()=>{
 const thread="__probe__native-lines";
 const baseName="Blackmagic 6k Full frame cinema camera + 24-105mm Cannon Zoom lens L series";
 const native=()=>({ok:true,preview_only:true,source:"native_lab_proposal",thread_id:thread,account_slug:"leo",
  base_items:[{name:baseName,quantity:1}],added_items:[{name:"Canon EF 16-35mm f2.8",quantity:1}],
  quote:{days:2,start_date:"2026-10-20",end_date:"2026-10-21",total_gbp:164,lines:[
   {name:baseName,product_id:1172450,qty:1,daily_price_gbp:62,effective_rate_gbp:62,line_total_gbp:124},
   {name:"Canon EF 16-35mm f2.8",item_id:"native-lens",qty:1,daily_price_gbp:20,effective_rate_gbp:20,line_total_gbp:40},
  ]}});
 it("proves the add-on rate and line total from the captured native proposal without another lookup",()=>{
  const proof=renterPriceEvidence([receipt("quote_booking_addition",native())],[],thread);
  expect(proof).toContainEqual(expect.objectContaining({kind:"rental",names:["Canon EF 16-35mm f2.8"],quantity:1,days:2,daily_rate_gbp:20,total_gbp:40,start_date:"2026-10-20",end_date:"2026-10-21",source:"native_lab_proposal"}));
  const scope={items:[{name:baseName,quantity:1}],start_date:"2026-10-20",end_date:"2026-10-21"};
  const text="Canon EF 16-35mm f2.8 would cost £20/day (£40 total) for 20 to 21 October. Adding one extra would bring your booking total to £164.";
  expect(unsupportedPriceClaims(text,proof,scope)).toEqual([]);
  for(const changed of [text.replace("£20","£21"),text.replace("£40","£41"),text.replace("Canon EF","Canon RF"),text.replace("21 October","22 October")])
   expect(unsupportedPriceClaims(changed,proof,scope),changed).not.toEqual([]);
 });
 it("binds listing aliases only to the matching native account and product",()=>{
  const names=[{account_slug:"leo",product_id:1172450,names:["BMPCC 6K Full Frame + Canon EF 24-105mm f4"]},{account_slug:"diogo",product_id:1172450,names:["Wrong account kit"]}];
  const proof=renterPriceEvidence([receipt("quote_booking_addition",native())],names,thread);
  expect(proof.find(p=>p.total_gbp===124)?.names).toContain(names[0].names[0]);
  expect(proof.some(p=>p.names.includes("Wrong account kit"))).toBe(false);
 });
 it("rejects changed members, sums, dates and quantities rather than trusting the quoted grand total",()=>{
  for(const mutate of [
   (n:ReturnType<typeof native>)=>{n.quote.total_gbp=163;},
   (n:ReturnType<typeof native>)=>{n.quote.days=3;},
   (n:ReturnType<typeof native>)=>{n.quote.lines[1].qty=2;},
   (n:ReturnType<typeof native>)=>{n.quote.lines[1].name="Sony 16-35mm";},
  ]){const n=native();mutate(n);expect(renterPriceEvidence([receipt("quote_booking_addition",n)],[],thread)).toEqual([]);}
 });
 it("does not mint individual prices from unbound identities or inconsistent rates",()=>{
  for(const mutate of [
   (n:ReturnType<typeof native>)=>{delete n.quote.lines[1].item_id;},
   (n:ReturnType<typeof native>)=>{n.quote.lines[1].effective_rate_gbp=19;},
  ]){const n=native();mutate(n);const proof=renterPriceEvidence([receipt("quote_booking_addition",n)],[],thread);expect(proof.some(p=>p.kind==="rental"&&p.names.includes("Canon EF 16-35mm f2.8"))).toBe(false);}
 });
});

describe("same-item marginal proposal evidence",()=>{
 const thread="__probe__marginal";
 const line={name:"Sony FX3",item_id:"native-camera",product_id:3,qty:1,daily_price_gbp:40,effective_rate_gbp:40,line_total_gbp:80};
 const dated={days:2,start_date:"2026-10-20",end_date:"2026-10-21"};
 const native=()=>({ok:true,preview_only:true,source:"native_lab_proposal",thread_id:thread,account_slug:"leo",
  base_items:[{name:line.name,quantity:1}],added_items:[{name:line.name,quantity:1}],
  quote:{...dated,lines:[{...line,qty:2,line_total_gbp:160}],total_gbp:160},
  base_quote:{...dated,lines:[{...line}],total_gbp:80},addition_quote:{...dated,lines:[{...line}],total_gbp:80},additional_cost_gbp:80});
 const scope={items:[{name:line.name,quantity:1}],start_date:dated.start_date,end_date:dated.end_date};
 const claim="One extra Sony FX3 would cost £80 for 2 days. Adding it would bring your booking total to £160.";
 it("keeps every emitted receipt field and role within the shared backend validator",()=>{
  const fields=draftEvidenceValidator.fields.prices.element.fields;
  const proof=renterPriceEvidence([receipt("quote_booking_addition",native())],[],thread);
  expect(proof.some(p=>p.quote_role==="addition")).toBe(true);
  for(const p of proof)expect(Object.entries(p).filter(([,v])=>v!==undefined).map(([k])=>k).filter(k=>!(k in fields))).toEqual([]);
  expect(fields.quote_role.isOptional).toBe("optional");
  expect(fields.quote_role.members.map(m=>m.value)).toEqual(["base","proposed_line","addition","inquiry"]);
 });
 it("proves the additional unit, not just the combined two-unit line",()=>{
  const n=native();const proof=renterPriceEvidence([receipt("quote_booking_addition",n)],[],thread);
  expect(proof).toContainEqual(expect.objectContaining({quote_role:"addition",quantity:1,total_gbp:80}));
  expect(unsupportedPriceClaims(claim,proof,scope)).toEqual([]);
  for(const bad of [claim.replace("£80","£160"),claim.replace("£80","£81"),claim.replace("One extra","Two extra")])expect(unsupportedPriceClaims(bad,proof,scope),bad).not.toEqual([]);
 });
 it("does not use the current booked price or combined line as the extra's price",()=>{
  const n=native();const booked=renterPriceEvidence([receipt("get_lab_order",{...n.base_quote})]);
  const combined={...n,base_quote:undefined,addition_quote:undefined,additional_cost_gbp:undefined};
  expect(unsupportedPriceClaims(claim,[...booked,...renterPriceEvidence([receipt("quote_booking_addition",combined)],[],thread)],scope)).not.toEqual([]);
 });
 it("still quotes an already booked extra from the current order receipt",()=>{
  const n=native();const proof=renterPriceEvidence([receipt("get_lab_order",n.base_quote)]);
  expect(unsupportedPriceClaims("Your booked extra Sony FX3 costs £80 for 2 days.",proof,scope)).toEqual([]);
  expect(unsupportedPriceClaims("An extra Sony FX3 would cost £80 for 2 days, like your already booked one.",proof,scope)).not.toEqual([]);
 });
 it("rejects forged deltas, line identities, periods, members and rates",()=>{
  for(const change of [
   (n:ReturnType<typeof native>)=>{n.additional_cost_gbp=81;},
   (n:ReturnType<typeof native>)=>{n.addition_quote.lines[0].item_id="other-camera";},
   (n:ReturnType<typeof native>)=>{n.addition_quote.start_date="2026-10-19";},
   (n:ReturnType<typeof native>)=>{n.addition_quote.lines[0].qty=2;},
   (n:ReturnType<typeof native>)=>{n.addition_quote.lines[0].daily_price_gbp=45;},
   (n:ReturnType<typeof native>)=>{n.base_quote.total_gbp=70;},
  ]){const n=native();change(n);const proof=renterPriceEvidence([receipt("quote_booking_addition",n)],[],thread);expect(proof.some(p=>p.quote_role==="addition")).toBe(false);expect(unsupportedPriceClaims(claim,proof,scope)).not.toEqual([]);}
 });
});


it("grounds a renter-facing exact listing name through the quote line's verified price identity",()=>{
 const thread="__probe__sony-lens-addition";
 const dated={days:1,start_date:"2026-12-11",end_date:"2026-12-11"};
 const base={name:"Sony FX3",item_id:"fx3",product_id:1097510,qty:1,daily_price_gbp:51,effective_rate_gbp:51,line_total_gbp:51};
 const lens={name:"Sony 28-70mm",item_id:"sony-lens",product_id:1172504,qty:1,daily_price_gbp:18,effective_rate_gbp:18,line_total_gbp:18,
  verified_price_names:["Sony FE 28-70mm f/3.5-5.6 OSS","Sony Full Frame 28-70mm zoom Lens | Sony FE / 28 70mm / f3.5-5.6 lens"]};
 const native={ok:true,preview_only:true,source:"native_lab_proposal",thread_id:thread,account_slug:"leo",base_items:[{name:"Sony FX3",quantity:1}],added_items:[{name:"Sony 28-70mm",quantity:1}],
  quote:{...dated,lines:[base,lens],total_gbp:69},base_quote:{...dated,lines:[base],total_gbp:51},addition_quote:{...dated,lines:[lens],total_gbp:18},additional_cost_gbp:18};
 const proof=renterPriceEvidence([receipt("quote_booking_addition",native)],[],thread);
 expect(proof).toContainEqual(expect.objectContaining({quote_role:"addition",names:expect.arrayContaining(["Sony FE 28-70mm f/3.5-5.6 OSS"]),total_gbp:18}));
 expect(proof.find(item=>item.kind==="basket")?.proposal?.added_items[0].aliases).toContain("Sony FE 28-70mm f/3.5-5.6 OSS");
 expect(unsupportedPriceClaims("The Sony FE 28-70mm f/3.5-5.6 OSS would add £18 for the day and bring the total to £69.",proof,
  {items:[{name:"Sony FX3",quantity:1}],start_date:dated.start_date,end_date:dated.end_date})).toEqual([]);
});

describe("complete multi-item Native addition quotes",()=>{
 const native=jointNativeQuote;
 const scope={start_date:native.quote.start_date,end_date:native.quote.end_date,items:native.base_items};
 const claim="- Blazar Remus 100mm: £50 (£25/day)\n- PL to L mount adapter: £20 (£10/day)\n\nAdding both would be an additional £70, which would bring your total booking to £194.";
 const proof=(n:Record<string,unknown>=native)=>renterPriceEvidence([receipt("quote_booking_addition",n)],[],native.thread_id);
 it("validates actual Native joint quote parts and binds the group cost and proposed full total",()=>{
  const evidence=proof();
  expect(evidence).toContainEqual(expect.objectContaining({kind:"basket",quote_role:"addition",total_gbp:70,items:native.added_items}));
  expect(unsupportedPriceClaims(claim,evidence,scope)).toEqual([]);
  for(const changed of [claim.replace("£70","£71"),claim.replace("£194","£195"),claim.replace("PL to L","PL to E"),claim.replace("Blazar Remus 100mm:","Two Blazar Remus 100mm:"),claim.replace("Blazar Remus 100mm:","Unknown lens:")])
   expect(unsupportedPriceClaims(changed,evidence,scope)).not.toEqual([]);
  expect(unsupportedPriceClaims(claim,evidence,{...scope,end_date:"2026-10-22"})).not.toEqual([]);
 });
 it("rejects another thread, failed proposals, altered groups and inconsistent marginal terms",()=>{
  expect(renterPriceEvidence([receipt("quote_booking_addition",native)],[],"__probe__another")).toEqual([]);
  expect(proof({...native,ok:false})).toEqual([]);
  expect(proof({...native,added_items:[native.added_items[0],native.added_items[0]]})).toEqual([]);
  for(const changed of [{...native,additional_cost_gbp:71},{...native,addition_quote:{...native.addition_quote,total_gbp:71}},
   {...native,addition_quote:{...native.addition_quote,end_date:"2026-10-22"}}]) {
    expect(proof(changed).some(e=>e.kind==="basket"&&e.quote_role==="addition")).toBe(false);
    expect(unsupportedPriceClaims(claim,proof(changed),scope)).not.toEqual([]);
   }
 });
 it("never accepts repeated quoted members in place of the distinct Native group",()=>{
  const repeated=claim.replace("PL to L mount adapter:","Blazar Remus 100mm:").replace("£20 (£10/day)","£50 (£25/day)");
  expect(unsupportedPriceClaims(repeated,proof(),scope)).not.toEqual([]);
  expect(unsupportedPriceClaims(claim.replace("Adding both would","Both now"),proof(),scope)).not.toEqual([]);
 });
 it("keeps the conditional proposal across currency amounts in the same sentence",()=>{
  for(const ending of ["bringing your total to", "taking your updated booking total to", "raising your full booking total to"]){
   const text=claim.replace("which would bring your total booking to",ending);
   expect(unsupportedPriceClaims(text,proof(),scope),text).toEqual([]);
   expect(unsupportedPriceClaims(text.replace("£194","£195"),proof(),scope)).not.toEqual([]);
   expect(unsupportedPriceClaims(text.replace("PL to L","PL to E"),proof(),scope)).not.toEqual([]);
  }
 });
 it("does not carry conditional evidence across sentence, paragraph or semicolon boundaries",()=>{
  for(const separator of [". ","\n\n","; "]){
   const text=claim.replace(", which would bring your total booking to",`${separator}Bringing your total to`);
   expect(unsupportedPriceClaims(text,proof(),scope),text).not.toEqual([]);
  }
  expect(unsupportedPriceClaims(claim.replace("Adding both would be","Adding both is").replace("which would bring your total booking to","bringing your total to"),proof(),scope)).not.toEqual([]);
 });
});

it("validates replacement membership before emitting a complete basket receipt",()=>{
 const old={name:"TTArtisan 11mm f2.8 Fisheye (Sony E)",quantity:1},next={name:"Sony GM 16-35mm f2.8",quantity:1};
 const native={ok:true,preview_only:true,source:"native_lab_proposal",change_kind:"replacement",thread_id:"__probe__swap",base_items:[old],removed_items:[old],added_items:[next],quote:{days:2,start_date:"2026-10-20",end_date:"2026-10-21",total_gbp:40,lines:[{name:next.name,qty:1,product_id:1115113,daily_price_gbp:20,effective_rate_gbp:20,line_total_gbp:40}]}};
 const adapt=(r:Record<string,unknown>,thread=native.thread_id)=>renterPriceEvidence([receipt("quote_booking_replacement",r)],[],thread);
 const got=adapt(native);
 expect(got[0]).toMatchObject({kind:"basket",total_gbp:40,proposal:{base_items:[old],removed_items:[old],added_items:[next]}});
 expect(got[1]).toMatchObject({kind:"rental",total_gbp:40});
 for(const changed of [{...native,removed_items:undefined},{...native,removed_items:[{...old,quantity:2}]},{...native,removed_items:[{name:"Sony FX3",quantity:1}]},{...native,change_kind:"addition"},{...native,quote:{...native.quote,total_gbp:42}},{...native,quote:{...native.quote,lines:[{...native.quote.lines[0],qty:2}]}}])expect(adapt(changed)).toEqual([]);
 expect(adapt(native,"__probe__other")).toEqual([]);
 expect(renterPriceEvidence([receipt("quote_booking_addition",native)],[],native.thread_id)).toEqual([]);
});

describe("captured Native inquiry basket quotes",()=>{
 const native=inquiryNativeQuote.fx3, thread=native.thread_id;
 const evidence=(result:Record<string,unknown>=native)=>renterPriceEvidence([receipt("check_basket_availability",result)],[],thread);
 it("proves the actual captured sales response from joint Native quotes without another model or pricing call",()=>{
  const proof=renterPriceEvidence([receipt("check_basket_availability",native,"fx3"),receipt("check_basket_availability",inquiryNativeQuote.a7,"a7")],[],thread);
  expect(proof.filter(e=>e.kind==="basket").map(e=>e.total_gbp)).toEqual([138,124]);
  expect(unsupportedPriceClaims(inquiryNativeQuote.candidate,proof,inquiryNativeQuote.request,inquiryNativeQuote.renter_message,undefined,undefined,true)).toEqual([]);
  expect(proof.every(e=>e.days===2&&e.start_date==="2026-10-20"&&e.end_date==="2026-10-21")).toBe(true);
  const fields=draftEvidenceValidator.fields.prices.element.fields;
  for(const p of proof)expect(Object.keys(p).filter(k=>(p as Record<string,unknown>)[k]!==undefined).every(k=>k in fields)).toBe(true);
 });
 it("rejects failed, cross-thread, confirmed-amendment and incomplete or corrupted quotes",()=>{
  for(const changed of [{...native,available:false},{...native,available:null},{...native,thread_id:"__probe__other"},{...native,booking_use:"additional"},{...native,preview_only:false},{...native,physical_identity_key:null},
    {...native,end_date:"2026-10-22"},{...native,offered_listings:native.offered_listings.slice(0,1)},
    {...native,quote:{...native.quote,total_gbp:139}},
    {...native,quote:{...native.quote,lines:[{...native.quote.lines[0],qty:2},native.quote.lines[1]]}},
    {...native,quote:{...native.quote,lines:[{...native.quote.lines[0],product_id:1172509},native.quote.lines[1]]}},
    {...native,quote:{...native.quote,lines:[{...native.quote.lines[0],line_total_gbp:99},native.quote.lines[1]]}},
  ])expect(evidence(changed),JSON.stringify(changed)).toEqual([]);
 });
 it("does not substitute the inquiry offer for the current booking or a different named basket",()=>{
  const proof=renterPriceEvidence([receipt("check_basket_availability",native,"fx3"),receipt("check_basket_availability",inquiryNativeQuote.a7,"a7")],[],thread);
  for(const claim of ["Your booking total is £138 for 2 days.","The Sony FX3 and Canon RF 16-35mm are £138 for 2 days.","Sony A7 V body (£98 for 2 days).",
    inquiryNativeQuote.candidate.replace("£138","£139"),inquiryNativeQuote.candidate.replace("Sony FX3 body","Sony FX6 body"),
    inquiryNativeQuote.candidate.replace("Sony A7 V body","Sony A7 IV body"),inquiryNativeQuote.candidate.replace("same 16-35mm","same Canon RF 16-35mm"),
    inquiryNativeQuote.candidate.replace("Sony FX3 body","Two Sony FX3 bodies"),inquiryNativeQuote.candidate.replace("two days","three days")])
    expect(unsupportedPriceClaims(claim,proof,inquiryNativeQuote.request,inquiryNativeQuote.renter_message),claim).not.toEqual([]);
 });
});

it("recognizes complete unconfirmed addition/replacement proposals only with Native inquiry stage",()=>{
 const native=pairedQuotes.first;
 for(const booking_use of ["additional","replacement"]){
  const scoped={...native,booking_use,rental_stage:"INQUIRY"};
  expect(renterPriceEvidence([receipt("check_basket_availability",scoped)],[],native.thread_id)).toContainEqual(expect.objectContaining({kind:"basket",quote_role:"inquiry",total_gbp:138}));
  for(const rental_stage of [undefined,"CONFIRMED_UPCOMING","IN_USE"])
   expect(renterPriceEvidence([receipt("check_basket_availability",{...scoped,rental_stage})],[],native.thread_id).filter(p=>p.quote_role==="inquiry")).toEqual([]);
 }
});

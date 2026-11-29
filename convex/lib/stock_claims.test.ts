import passiveActionFixture from "../../src/lib/fixtures/renter-passive-action-stock-claim.json";
import { describe, expect, it } from "vitest";
import { stockRequestForSeparateCheck, stockRequestForInquiryQuote, priceRequestForInquiryQuote, stockRequestWithVerifiedQuoteItems, unsupportedStockClaims, type StockReceipt, type StockRequest } from "./stock_claims";
import { hasVerifiedNewInquiryContext, unsupportedPriceClaims, type PriceEvidence } from "./price_claims";
import { guardDraft } from "./draft_guard";
const request: StockRequest = { start_date: "2026-10-02", end_date: "2026-10-04", items: [{ name: "Sony FX3", quantity: 1 }] };
const stock: StockReceipt = { item: "Sony FX3", start_date: "2026-10-02", end_date: "2026-10-04", quantity: 1, available: false, free_units: 0, checked_at: 1790850651000, call_id: "fx3-stock" };
const check = (text: string, receipts = [stock], scope = request) => unsupportedStockClaims(text, receipts, scope);
describe("selected exact listing-option availability",()=>{
 const scope:StockRequest={start_date:"2026-12-12",end_date:"2026-12-12",items:[{
  name:"BMPCC 6K Full Frame",quantity:1,complete:true,components:[
   {name:"BMPCC 6K Full Frame",quantity:1},{name:"ND filter",quantity:1},
   {name:"NP-F570 batteries",quantity:5},{name:"EF to L mount",quantity:1},
  ],
 }]};
 const basket=[{name:"BMPCC 6K Pro",quantity:1},{name:"BMPCC 6K Full Frame",quantity:1},
  {name:"ND filter",quantity:1},{name:"NP-F570 batteries",quantity:5},{name:"EF to L mount",quantity:1}];
 const receipts:StockReceipt[]=basket.map((item,index)=>({...stock,item:item.name,kind:item.name.includes("BMPCC")?"camera":"accessory",
  start_date:scope.start_date!,end_date:scope.end_date!,quantity:item.quantity,available:true,free_units:item.quantity,owned:true,
  checked_at:1795863079966,call_id:`selected-option:${index}`,basket:{available:true,items:basket}}));
 const candidate="Option 1 for the BMPCC 6K Pro is available for 12 December at £35, which would bring the combined total with the BMPCC 6K Full Frame to £85. Would you like me to go ahead and add that to your request?";
 it("binds the selected option label to its exact joint Native stock proof",()=>{
  expect(unsupportedStockClaims(candidate,receipts,scope)).toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts.map(r=>({...r,end_date:"2026-12-13"})),scope)).not.toEqual([]);
 });
});
describe("referral source wording keeps the exact checked kit identity",()=>{
 const scope:StockRequest={start_date:"2026-12-11",end_date:"2026-12-11",items:[]};
 const items=[{name:"EF to L mount",quantity:1},{name:"ND filter",quantity:1},
  {name:"BMPCC 6K Full Frame",quantity:1},{name:"NP-F570 batteries",quantity:5}];
 const receipts:StockReceipt[]=items.map((item,index)=>({...stock,item:item.name,kind:index===2?"camera":index===3?"power":"accessory",
  start_date:scope.start_date!,end_date:scope.end_date!,quantity:item.quantity,available:true,free_units:item.quantity,
  call_id:`referral-kit:${index}`,basket:{available:true,items}}));
 it("accepts an availability paraphrase that names the referred kit and exact date",()=>{
  const text="The BMPCC 6K Full Frame kit from that referral is available for 11 December.";
  expect(unsupportedStockClaims(text,receipts,scope)).toEqual([]);
  expect(unsupportedStockClaims(text,receipts.map(r=>({...r,end_date:"2026-12-12"})),scope)).not.toEqual([]);
  expect(guardDraft(text,{history:[],lastRenterMessage:"Please check the referred BMPCC kit for 11 December.",
   stockEvidence:receipts,stockRequest:scope,hasItemGrounding:true}).flags.filter(f=>f.type==="UNGROUNDED_AVAILABILITY")).toEqual([]);
 });
});
describe("plural camera availability binds to the exact checked item",()=>{
 const scope:StockRequest={start_date:"2026-12-10",end_date:"2026-12-12",items:[
  {name:"Sony FX3",quantity:2},{name:"Sony NP-FZ100 batteries",quantity:6},
 ]};
 const basket=scope.items.map(item=>({name:item.name,quantity:item.quantity}));
 const receipts:StockReceipt[]=[
  {...stock,item:"Sony FX3",kind:"camera",start_date:scope.start_date!,end_date:scope.end_date!,quantity:2,available:true,free_units:4,
   basket:{available:true,items:basket}},
  {...stock,item:"Sony NP-FZ100 batteries",kind:"accessory",start_date:scope.start_date!,end_date:scope.end_date!,quantity:6,available:true,free_units:12,
   basket:{available:true,items:basket}},
 ];
 const candidate="I have a second Sony FX3 available, and both cameras are free for 10 to 12 December.";
 it("binds ‘both cameras’ to the single immediately named model while preserving the exact two-unit receipt",()=>{
  expect(unsupportedStockClaims(candidate,receipts,scope)).toEqual([]);
  expect(unsupportedStockClaims("I have a second Sony FX3 available, and both are free for 10 to 12 December.",receipts,scope)).toEqual([]);
  const guarded=guardDraft(candidate,{history:[],lastRenterMessage:"Could I add a second FX3 and extend to 12 December?",hasItemGrounding:true,
   stockEvidence:receipts,stockRequest:scope});
  expect(guarded.flags.filter(f=>f.type==="UNGROUNDED_AVAILABILITY"||f.type==="AVAILABILITY_CONTRADICTION")).toEqual([]);
 });
 it("still rejects a missing, stale, under-count or ambiguous camera receipt",()=>{
  expect(unsupportedStockClaims("Both cameras are free for 10 to 12 December.",receipts,scope)).not.toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts.map(r=>({...r,end_date:"2026-12-11"})),scope)).not.toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts.map(r=>r.item==="Sony FX3"?{...r,quantity:1,free_units:1}:r),scope)).not.toEqual([]);
  expect(unsupportedStockClaims("I have a second Sony FX3 available, and both are free for 10 to 12 December.",receipts.map(r=>r.item==="Sony FX3"?{...r,quantity:1,free_units:1}:r),scope)).not.toEqual([]);
  expect(unsupportedStockClaims("Both are free for 10 to 12 December.",receipts,scope)).not.toEqual([]);
  const ambiguous={...scope,items:[...scope.items,{name:"Sony A7 III",quantity:2}]};
  const otherCamera:StockReceipt={...stock,item:"Sony A7 III",kind:"camera",start_date:scope.start_date!,end_date:scope.end_date!,quantity:2,available:true,free_units:2};
  expect(unsupportedStockClaims(candidate,[...receipts,otherCamera],ambiguous)).not.toEqual([]);
  expect(unsupportedStockClaims("I have a second Sony FX3 available, and both are free for 10 to 12 December.",[...receipts,otherCamera],ambiguous)).not.toEqual([]);
 });
});
describe("quoted basket availability uses the priced items and full physical stock check",()=>{
 const scope:StockRequest={start_date:"2026-12-11",end_date:"2026-12-11",items:[
  {name:"Sony FX3",quantity:1},{name:"Sony 28-70mm",quantity:1},{name:"Sony NP-FZ100 batteries",quantity:3},
 ]};
 const basket=scope.items.map(({name,quantity})=>({name,quantity}));
 const receipts:StockReceipt[]=scope.items.map((item,index)=>({...stock,item:item.name,kind:index===0?"camera":index===1?"lens":"accessory",
  start_date:scope.start_date!,end_date:scope.end_date!,quantity:item.quantity,available:true,free_units:12,call_id:`proposed:${index}`,
  basket:{available:true,items:basket}}));
 const quote={start_date:scope.start_date!,end_date:scope.end_date!,proposed_basket:true as const,items:basket,
  listing_quote:{total_gbp:70,lines:[{name:"Sony FX3",quantity:1},{name:"Sony 28-70mm",quantity:1}]}};
 const candidate="Both are available for your date.";
 it("binds a plural reply to the exact two priced items only after the complete basket is positively checked",()=>{
  const request=stockRequestWithVerifiedQuoteItems(scope,[quote],receipts);
  expect(request.quoted_items).toEqual(quote.listing_quote.lines);
  expect(unsupportedStockClaims(candidate,receipts,request)).toEqual([]);
  expect(unsupportedStockClaims("Both items are available for your date.",receipts,request)).toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts,scope)).not.toEqual([]);
  const guarded=guardDraft(candidate,{history:[],lastRenterMessage:"Could you add the Sony 28-70mm to my FX3 request?",hasItemGrounding:true,
   stockEvidence:receipts,stockRequest:request});
  expect(guarded.flags.filter(f=>f.type==="UNGROUNDED_AVAILABILITY")).toEqual([]);
 });
 it("keeps vague claims blocked when the quote, date, line receipt, or full basket is not proven",()=>{
  expect(stockRequestWithVerifiedQuoteItems(scope,[quote,quote],receipts).quoted_items).toBeUndefined();
  expect(stockRequestWithVerifiedQuoteItems(scope,[{...quote,end_date:"2026-12-12"}],receipts).quoted_items).toBeUndefined();
  expect(stockRequestWithVerifiedQuoteItems(scope,[quote],receipts.filter(r=>r.item!=="Sony 28-70mm")).quoted_items).toBeUndefined();
  expect(stockRequestWithVerifiedQuoteItems(scope,[quote],receipts.map(r=>r.item==="Sony 28-70mm"?{...r,basket:{available:false,items:basket}}:r)).quoted_items).toBeUndefined();
  for(const invalid of [receipts.map(r=>({...r,end_date:"2026-12-12"})),receipts.map(r=>r.item==="Sony 28-70mm"?{...r,available:false}:r)])
   expect(unsupportedStockClaims(candidate,invalid,scope)).not.toEqual([]);
 });
});
describe("pickup-location boundaries are separate from equipment stock", () => {
  const scope: StockRequest = { start_date: "2026-12-10", end_date: "2026-12-12", items: request.items };
  const availableReceipt: StockReceipt = { ...stock, start_date: "2026-12-10", end_date: "2026-12-12", available: true, free_units: 1 };

  it("does not classify a pickup-area boundary as a negative stock claim", () => {
    const candidate = "Collection and return for this Sony FX3 kit are arranged from Northumberland Street rather than Shoreditch, so it isn't available for pickup in Shoreditch. Does collecting from Northumberland Street work for your dates?";
    expect(check(candidate, [availableReceipt], scope)).toEqual([]);
    const guarded = guardDraft(candidate, {
      history: [],
      lastRenterMessage: "Is Shoreditch the pickup location? If not, can I collect in Northumberland Street?",
      stockEvidence: [availableReceipt],
      stockRequest: scope,
      pickupArea: "Northumberland Street area",
      pickupConfirmed: false,
    });
    expect(guarded.flags).not.toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY" }));
    expect(guarded.text).toMatch(/work(?:s)? for your dates/i);
  });

  it("still requires stock evidence for an actual equipment unavailability claim", () => {
    expect(check("Sony FX3 isn't available.", [availableReceipt], scope)).not.toEqual([]);
    expect(check("Sony FX3 isn't available for pickup because it is currently rented.", [availableReceipt], scope)).not.toEqual([]);
  });
});
describe("availability references to a single current rental during a date change",()=>{
 const start_date="2026-12-13",end_date="2026-12-13";
 const items=[{name:"EF to L mount",quantity:1},{name:"ND filter",quantity:1},
  {name:"BMPCC 6K Full Frame",quantity:1},{name:"NP-F570 batteries",quantity:5}];
 const scope:StockRequest={start_date,end_date,items:[{name:"BMPCC 6K Full Frame",quantity:1,complete:true,components:items}]};
 const receipts:StockReceipt[]=items.map((item,index)=>({...stock,item:item.name,kind:index===2?"camera":index===3?"power":"accessory",
  start_date,end_date,quantity:item.quantity,available:true,free_units:item.quantity,call_id:`date-change:${index}`,basket:{available:true,items}}));
 const candidate="Yes, moving the rental to 13 December works and the gear is available.";
 it("binds ‘the rental’ to one exact proposed booking and requires its whole physical basket",()=>{
  expect(unsupportedStockClaims(candidate,receipts,scope)).toEqual([]);
  const guarded=guardDraft(candidate,{history:[],lastRenterMessage:"Could I move the pickup and return to 13 December?",
   hasItemGrounding:true,stockEvidence:receipts,stockRequest:scope});
  expect(guarded.flags.filter(flag=>flag.type==="UNGROUNDED_AVAILABILITY")).toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts.filter(r=>r.item!=="ND filter"),scope)).not.toEqual([]);
  expect(unsupportedStockClaims(candidate,receipts.map(r=>({...r,start_date:"2026-12-12",end_date:"2026-12-12"})),scope)).not.toEqual([]);
 });
 it("accepts the Lab date-quote availability phrasing only with exact proposed-date basket receipts",()=>{
  const proposed:StockRequest={...scope,start_date:"2026-12-12",end_date:"2026-12-13"};
  const physical=items;
  const proposedReceipts:StockReceipt[]=physical.map((item,index)=>({...stock,item:item.name,
   kind:index===2?"camera":index===3?"power":"accessory",start_date:proposed.start_date!,end_date:proposed.end_date!,
   quantity:item.quantity,available:true,free_units:item.quantity,checked_at:1795886531559,call_id:`lab-date-proposal:${index}`,
   basket:{available:true,items:physical}}));
  const actual="Extending the rental to 13 December (12–13 December, 2 days) is available and would bring the total to £100 (an increase of £50). Let me know if you would like me to go ahead and update the booking for you.";
  expect(unsupportedStockClaims(actual,proposedReceipts,proposed)).toEqual([]);
  const guarded=guardDraft(actual,{history:[],lastRenterMessage:"I'd like to extend this rental to 13 December. Can you confirm the revised total and update the booking?",
   stockEvidence:proposedReceipts,stockRequest:proposed});
  expect(guarded.flags.filter(flag=>flag.type==="UNGROUNDED_AVAILABILITY")).toEqual([]);
  expect(unsupportedStockClaims(actual,proposedReceipts.filter(r=>r.item!=="ND filter"),proposed)).not.toEqual([]);
  expect(unsupportedStockClaims(actual,proposedReceipts.map(r=>({...r,end_date:"2026-12-12"})),proposed)).not.toEqual([]);
   const throughWording="Yes, extending the rental through 13 December (12–13 December, 2 days) is available. That would bring the total to £100, which is an increase of £50 over your current booking.";
   expect(unsupportedStockClaims(throughWording,proposedReceipts,proposed,[],"Could I extend this rental through 13 December? What would the new total be?")).toEqual([]);
   expect(guardDraft(throughWording,{history:[],lastRenterMessage:"Could I extend this rental through 13 December? What would the new total be?",stockEvidence:proposedReceipts,stockRequest:proposed})
    .flags.filter(flag=>flag.type==="UNGROUNDED_AVAILABILITY")).toEqual([]);
   expect(unsupportedStockClaims(throughWording.replace("extending the rental through","extending through"),proposedReceipts,proposed)).not.toEqual([]);
   expect(unsupportedStockClaims(throughWording,proposedReceipts,{...proposed,items:[...proposed.items,{name:"Sony FX3",quantity:1}]},[],"Could I extend this rental through 13 December? What would the new total be?")).not.toEqual([]);
   expect(unsupportedStockClaims(throughWording,proposedReceipts.filter(r=>r.item!=="ND filter"),proposed,[],"Could I extend this rental through 13 December? What would the new total be?")).not.toEqual([]);
   expect(unsupportedStockClaims(throughWording,proposedReceipts.map(r=>({...r,end_date:"2026-12-12"})),proposed,[],"Could I extend this rental through 13 December? What would the new total be?")).not.toEqual([]);
 });
 it("does not infer a booking subject when more than one rental is active",()=>{
  const multiple={...scope,items:[...scope.items,{name:"Sony FX3",quantity:1}]};
  expect(unsupportedStockClaims(candidate,receipts,multiple)).not.toEqual([]);
 });
});
describe("Native inquiry quote price and stock scopes",()=>{
  const physical:StockRequest={start_date:"2026-12-10",end_date:"2026-12-12",items:[
    {name:"Sony FX3",quantity:2},{name:"Sony NP-FZ100 batteries",quantity:6},
  ]};
  const existing:StockRequest={start_date:"2026-12-10",end_date:"2026-12-10",items:[{name:"Sony FX3",quantity:1}]};
  const quote={start_date:"2026-12-10",end_date:"2026-12-12",proposed_basket:true as const,
    items:physical.items,listing_quote:{total_gbp:252,lines:[{product_id:1097510,name:"Sony FX3",quantity:2,total_gbp:252}]}};
  const prices:PriceEvidence[]=[
    {kind:"basket",names:[],items:[{name:"Sony FX3",quantity:2}],total_gbp:252,days:3,start_date:quote.start_date,
      end_date:quote.end_date,quote_role:"inquiry",call_id:"proposal",source:"native_inquiry_basket"},
    {kind:"rental",names:["Sony FX3"],quantity:2,total_gbp:252,daily_rate_gbp:42,days:3,
      start_date:quote.start_date,end_date:quote.end_date,call_id:"proposal:line:1097510",source:"native_inquiry_basket"},
  ];
  const draft="For 3 days (10 December 2026 to 12 December 2026):\n- 2 × Sony FX3: £252\nTotal: £252";

  it("keeps full physical stock scope while validating money against selected listing lines",()=>{
    expect(stockRequestForInquiryQuote(existing,[quote])).toEqual(physical);
    const priceRequest=priceRequestForInquiryQuote(existing,[quote]);
    expect(priceRequest).toEqual({start_date:quote.start_date,end_date:quote.end_date,items:[{name:"Sony FX3",quantity:2}]});
    const newInquiry=hasVerifiedNewInquiryContext({prices});
    expect(newInquiry).toBe(true);
    expect(unsupportedPriceClaims(draft,prices,priceRequest,"",undefined,undefined,newInquiry)).toEqual([]);
    expect(unsupportedPriceClaims(draft,prices,existing)).not.toEqual([]);
  });

  it("does not narrow pricing scope for stale, ambiguous or incomplete quotes",()=>{
    expect(priceRequestForInquiryQuote(existing,[quote,quote])).toBe(existing);
    expect(priceRequestForInquiryQuote(existing,[{...quote,proposed_basket:undefined}])).toBe(existing);
    expect(priceRequestForInquiryQuote(existing,[{...quote,listing_quote:undefined}])).toBe(existing);
    expect(priceRequestForInquiryQuote(existing,[{...quote,listing_quote:{...quote.listing_quote,lines:[{...quote.listing_quote.lines[0],quantity:0}]}}])).toBe(existing);
  });
});

describe("descriptive pronouns in an alternative recommendation",()=>{
 const scope:StockRequest={start_date:"2026-11-26",end_date:"2026-11-26",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
 const camera:StockReceipt={...stock,item:"Sony A7 III",kind:"camera",start_date:"2026-11-26",end_date:"2026-11-26",available:true,free_units:1};
 const text="I'd recommend the Sony A7 III instead. It's a full-frame E-mount body and is available for your date.";
 it("binds the descriptive pronoun to the previously named, independently checked camera",()=>expect(check(text,[camera],scope)).toEqual([]));
 it("still requires the exact subject, date and positive stock",()=>{
  for(const evidence of [[],[{...camera,available:false}],[{...camera,start_date:"2026-11-27",end_date:"2026-11-27"}],[{...camera,item:"Sony A7 II"}]])expect(check(text,evidence,scope)).not.toEqual([]);
  expect(check(text.replace("full-frame E-mount body","Sony FX3 camera"),[camera],scope)).not.toEqual([]);
 });
});
describe("named Native stock in an empty inquiry",()=>{
 it("uses an independently checked physical basket for an explicitly named referred kit",()=>{
  const items=[{name:"BMPCC 6K Full Frame",quantity:1},{name:"EF to L mount",quantity:1},{name:"NP-F570 batteries",quantity:5}];
  const receipts:StockReceipt[]=items.flatMap((item,i)=>[1,2].map(call=>({...stock,item:item.name,kind:i===0?"camera":"accessory",quantity:item.quantity,
   start_date:"2026-11-26",end_date:"2026-11-26",available:true,free_units:i===2?12:1,call_id:`call${call}-${i}`,basket:{available:true,items}})));
  const text="The BMPCC 6K Full Frame kit (including the EF to L mount adapter and 5 NP-F570 batteries) is available for 26 November 2026.";
  expect(unsupportedStockClaims(text,receipts,{items:[]})).toEqual([]);
  expect(unsupportedStockClaims(text.replace("5 NP-F570","6 NP-F570"),receipts,{items:[]})).not.toEqual([]);
  expect(unsupportedStockClaims(text,receipts.map(r=>({...r,basket:{...r.basket!,available:false}})),{items:[]})).not.toEqual([]);
  expect(unsupportedStockClaims(text,[...receipts,{...receipts[0],available:false}],{items:[]})).not.toEqual([]);
  expect(unsupportedStockClaims(text,[...receipts,{...receipts[0],basket:{available:true,items:[...items,{name:"Sony FX3",quantity:1}]}}],{items:[]})).not.toEqual([]);
 });
 it('retains independent dated stock scope even when no financial quote is selected',()=>{
  const check={new_inquiry:true,start_date:'2026-10-22',end_date:'2026-10-24',basket:{available:true,items:[{name:'Sony FX3',quantity:1}]}};
  const future=stockRequestForSeparateCheck(request,[check,check]);
  expect(future).toEqual({start_date:check.start_date,end_date:check.end_date,items:check.basket.items});
  expect(request.start_date).toBe('2026-10-02');
  expect(unsupportedStockClaims('It is available for those dates.',[{...stock,start_date:check.start_date,end_date:check.end_date,available:true}],future)).toEqual([]);
  expect(stockRequestForSeparateCheck(request,[{...check,basket:{...check.basket,available:false}}])).toEqual(future);
  for(const checks of [[],[{...check,new_inquiry:false}],[check,{...check,end_date:'2026-10-25'}],[{...check,end_date:'unknown'}],[{...check,basket:{...check.basket,available:null}}]])expect(stockRequestForSeparateCheck(request,checks)).toBe(request);
 });
 const lens:StockReceipt={...stock,item:"TTArtisan 11mm f2.8 Fisheye (Sony E)",kind:"lens",start_date:"2026-10-22",end_date:"2026-10-23",available:true,free_units:1};
 const sentence="The TTArtisan 11mm f/2.8 fisheye lens from your friend's referral is available for 22 to 23 October.";
 const review=(text=sentence,evidence=[lens])=>unsupportedStockClaims(text,evidence,{items:[]});
 it("resolves a complete Native noun phrase independently of its source qualifier",()=>{
  expect(review()).toEqual([]);
  expect(review(sentence.replace("your friend's referral","the earlier conversation"))).toEqual([]);
  expect(review(`The ${lens.item} is available for 22 to 23 October.`)).toEqual([]);
  expect(review("Sony FX3 is available for 22 to 23 October.",[{...lens,item:"Sony FX3",kind:"camera"}])).toEqual([]);
 });
 it("resolves mount notation in the actual returning-renter quote without borrowing a different mount",()=>{
  const text="The TTArtisan 11mm f/2.8 Sony E mount lens is available for 22 October 2026.";
  const evidence=[{...lens,end_date:lens.start_date}];
  expect(review(text,evidence)).toEqual([]);
  expect(review(text.replace("E mount","E-mount"),evidence)).toEqual([]);
  for(const wrong of [text.replace("E mount","RF mount"),text.replace("11mm","12mm"),text.replace("f/2.8","f/1.8"),text.replace("22 October","23 October"),text.replace("The TTArtisan","Two TTArtisan")])expect(review(wrong,evidence)).not.toEqual([]);
 });
 it("keeps exact quantities, dates, model tokens and included components",()=>{
  for(const text of [sentence.replace("22 to 23","24 to 25"),sentence.replace("The TTArtisan","Two TTArtisan"),sentence.replace("11mm","12mm"),sentence.replace("f/2.8","f/1.8"),sentence.replace("TTArtisan","Sony"),sentence.replace("lens from","lens with Sony FX3 from")])expect(review(text)).not.toEqual([]);
  expect(review(sentence.replace("fisheye lens","fisheye (RF) lens"))).not.toEqual([]);
  expect(review(sentence,[])).not.toEqual([]);
  expect(review(sentence,[{...lens,available:false}])).not.toEqual([]);
 });
 it("does not choose a year or model between conflicting Native checks",()=>{
  expect(review(sentence,[lens,{...lens,start_date:"2027-10-22",end_date:"2027-10-23"}])).not.toEqual([]);
  expect(review(sentence.replace("f/2.8 ",""),[lens,{...lens,item:"TTArtisan 11mm f4 Fisheye (Sony E)"}])).not.toEqual([]);
  expect(review(sentence.replace("22 to 23 October","22 to 23 October 2027"))).not.toEqual([]);
 });
 it("anchors a generic reference to one rendered Native offer, never unselected alternatives",()=>{
  const quote={start_date:lens.start_date,end_date:lens.end_date,items:[{name:lens.item,quantity:1}]};
  const text="Hey! I've checked the gear from your friend's referral for 22–23 October, and it is available. Here's the quote:";
  const scope=stockRequestForInquiryQuote({items:[]},[quote]);
  expect(unsupportedStockClaims(text,[lens],scope)).toEqual([]);
  expect(unsupportedStockClaims("I checked the gear, and it's available.",[lens],scope)).toEqual([]);
  expect(unsupportedStockClaims("The gear from the earlier conversation is available.",[lens],scope)).toEqual([]);
  for(const failed of [{items:[]},stockRequestForInquiryQuote({items:[]},[quote,quote])])expect(unsupportedStockClaims(text,[lens],failed)).not.toEqual([]);
  expect(stockRequestForInquiryQuote(request,[quote])).toBe(request);
  for(const wrong of ["A camera is available.","Two copies are available.","It is available for 24 to 25 October.","Sony FX3 is unavailable, and it is available."])expect(unsupportedStockClaims(wrong,[lens],scope)).not.toEqual([]);
 });
 it("requires the entire selected generic basket to share a positive joint check",()=>{
  const members=[{name:lens.item,quantity:1},{name:"Sony FX3",quantity:1}],quote={start_date:lens.start_date,end_date:lens.end_date,items:members};
  const scope=stockRequestForInquiryQuote({items:[]},[quote]);
  const receipts=[lens,{...lens,item:"Sony FX3",kind:"camera"}];
  expect(unsupportedStockClaims("It is available.",receipts,scope)).not.toEqual([]);
  expect(unsupportedStockClaims("It is available.",receipts.map(r=>({...r,basket:{available:true,items:members}})),scope)).toEqual([]);
  expect(unsupportedStockClaims("It is available.",receipts.map((r,i)=>({...r,available:i===0,basket:{available:false,items:members}})),scope)).not.toEqual([]);
 });
});
describe("category references to a rendered Native quote",()=>{
 const lens:StockReceipt={...stock,item:"TTArtisan 11mm f2.8 Fisheye (Sony E)",kind:"lens",start_date:"2026-10-22",end_date:"2026-10-24",available:true,free_units:1};
 const scope:StockRequest={start_date:lens.start_date,end_date:lens.end_date,items:[{name:lens.item,quantity:1}]};
 const text="Here are the details for your completed TTArtisan lens rental:\n\nCompleted rental record (1 October 2026 to 2 October 2026):\nRecorded quoted total: £42\n\nSeparately, here is the quote for the same lens for 22 to 24 October:\n\nFor 3 days (22 October 2026 to 24 October 2026):\n- 1 × TTArtisan 11mm f/2.8 fisheye (E): £60\nTotal: £60\n\nThe lens is available for those dates. Let me know whenever you'd like to book it!";
 it("resolves the actual failed reply without masking the historical record",()=>{
  expect(unsupportedStockClaims(text,[lens],scope)).toEqual([]);
  for(const reference of ["This lens","That lens","The same lens","The exact lens"])
   expect(unsupportedStockClaims(text.replace("The lens is",`${reference} is`),[lens],scope)).toEqual([]);
 });
 it("retains the quoted quantity and rejects missing, negative or differently dated stock",()=>{
  for(const receipts of [[],[{...lens,available:false}],[{...lens,available:null}],[{...lens,end_date:"2026-10-23"}],[{...lens,item:lens.item.replace("Sony E","RF")} ]])
   expect(unsupportedStockClaims(text,receipts,scope)).not.toEqual([]);
  for(const wrong of [text.replace("1 ×","2 ×"),text.replace("The lens is","A second lens is"),text.replace("for those dates.","for 25 to 27 October.")])
   expect(unsupportedStockClaims(wrong,[lens],scope)).not.toEqual([]);
 });
 it("requires an identified standalone lens and rejects ambiguous or unresolved quote rows",()=>{
  const other={...lens,item:"Canon EF 24-105mm f4"};
  const camera={...lens,item:"Sony FX3",kind:"camera"};
  const review=(rows:string,receipts:StockReceipt[])=>unsupportedStockClaims(`For 3 days (22 to 24 October):\n${rows}\nTotal: £60\nThe lens is available for those dates.`,receipts,{...scope,items:receipts.map(r=>({name:r.item,quantity:1}))});
  expect(review(`- 1 × ${camera.item}: £20\n- 1 × ${lens.item}: £40`,[camera,lens])).toEqual([]);
  expect(review(`- 1 × ${lens.item}: £30\n- 1 × ${other.item}: £30`,[lens,other])).not.toEqual([]);
  expect(review(`- 1 × ${lens.item}: £30\n- 1 × Unknown lens: £30`,[lens])).not.toEqual([]);
  expect(review(`- 1 × ${camera.item}: £60`,[camera,lens])).not.toEqual([]);
  expect(unsupportedStockClaims("The lens is available for those dates.",[lens],scope)).not.toEqual([]);
 });
});
it("does not promise a free camera as an extra when its shared proposal failed or remains unknown",()=>{
 const positive={...stock,available:true,owned:true,basket:{available:false,items:[{name:stock.item,quantity:1}]}};
 expect(check("Sony FX3 is available for 2 to 4 October.",[positive])).not.toEqual([]);
 expect(check("Sony FX3 is available for 2 to 4 October.",[{...positive,basket:{...positive.basket,available:null}}])).not.toEqual([]);
 expect(check("Sony FX3 is available for 2 to 4 October.",[{...positive,basket:{...positive.basket,available:true}}])).toEqual([]);
});
describe("requested lens-set shorthand",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
 const message="Can you quote your Blackmagic 6K Full Frame with the Great Joy 35mm, 50mm and 85mm anamorphic lens set for 20 to 21 October? Please quote only.";
 const members=[35,50,85].map(f=>({name:`Anamorphic Great Joy lens ${f}mm`,quantity:1}));
 const receipts:StockReceipt[]=members.map(i=>({...stock,item:i.name,quantity:1,start_date:scope.start_date!,end_date:scope.end_date!,available:false,owned:false,kind:"lens",basket:{available:false,items:members}}));
 const negative="The Great Joy anamorphic set isn't available for 20 to 21 October.";
 const positive="The Great Joy anamorphic set is available for 20 to 21 October.";
 const review=(text:string,evidence=receipts,latest=message)=>unsupportedStockClaims(text,evidence,scope,[],latest);
 it("resolves the actual deployed candidate using exact requested members",()=>expect(review(negative)).toEqual([]));
 it("allows a whole-set refusal when one exact member cannot be supplied",()=>{
  expect(review(negative,receipts.map((r,i)=>({...r,available:i!==0,owned:true})))).toEqual([]);
 });
 it("cannot borrow different families, focal lengths, dates, unknown or affirmative verdicts",()=>{
  for(const evidence of [[],receipts.slice(0,2),receipts.map(r=>({...r,available:true})),receipts.map(r=>({...r,available:null})),receipts.map(r=>({...r,end_date:"2026-10-22"})),receipts.map(r=>({...r,item:r.item.replace("Great Joy","Blazar Remus")}))]) expect(review(negative,evidence)).not.toEqual([]);
  for(const latest of ["Can I rent a Great Joy set?",message.replace("85mm","100mm"),message.replace("Great Joy","Blazar Remus")])expect(review(negative,receipts,latest)).not.toEqual([]);
 });
 it("requires a positive joint receipt for every member and the exact set quantity",()=>{
  const positiveReceipts=receipts.map(r=>({...r,available:true,owned:true,basket:{available:true,items:members}}));
  expect(review(positive,positiveReceipts)).toEqual([]);
  expect(review(positive,positiveReceipts.map(r=>({...r,basket:undefined})))).not.toEqual([]);
  expect(review(positive,positiveReceipts.map((r,i)=>({...r,available:i!==0})))).not.toEqual([]);
  expect(review(positive,positiveReceipts,message.replace("the Great Joy","two Great Joy"))).not.toEqual([]);
  expect(review(positive.replace("The Great Joy","Two Great Joy"),positiveReceipts)).not.toEqual([]);
 });
 it("does not let a whole-set negative prove that every member is unavailable",()=>{
  expect(review("Anamorphic Great Joy lens 50mm is unavailable for 20 to 21 October.",receipts.map((r,i)=>({...r,available:i!==0})))).not.toEqual([]);
 });
 it("keeps comma-separated focal lists together and refuses ambiguous family shorthand",()=>{
  expect(review("The Great Joy 35mm, 50mm and 85mm anamorphic lens set isn't available for 20 to 21 October.")).toEqual([]);
  for(const name of ["Great Joy 35mm, 50mm, and 85mm anamorphic set","Great Joy 35mm 50mm 85mm anamorphic lens set","Great Joy 35, 50, 85mm lens set"])
   expect(review(`The ${name} isn't available for 20 to 21 October.`)).toEqual([]);
  expect(review(negative,receipts,`${message} Or quote the Great Joy 35mm and 50mm lens set.`)).not.toEqual([]);
  expect(review("The Great Joy 35mm and 50mm lens set isn't available for 20 to 21 October.",receipts,`${message} Or quote the Great Joy 35mm and 50mm lens set.`)).toEqual([]);
 });
});
describe("references to an additional booked-kit lens",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame + Canon EF 24-105mm f4",quantity:1}]};
 const lens:StockReceipt={...stock,item:"Canon EF 24-105mm f4",start_date:scope.start_date!,end_date:scope.end_date!,quantity:2,available:false,free_units:1};
 const text="We only have the one Canon EF 24-105mm f4 in total (which is already included in your kit), so a second one isn't available for those dates.";
 it("keeps an exact item reference through a non-stock kit description and checks two physical units",()=>expect(unsupportedStockClaims(text,[lens],scope)).toEqual([]));
 it("never substitutes an EF stock receipt for an explicit RF or Sony lens",()=>{
  const ef={...lens,item:"Canon EF 16-35mm f2.8",quantity:1,available:true,free_units:1};
  expect(unsupportedStockClaims("Canon EF 16-35mm is available for 20 to 21 October.",[ef],scope)).toEqual([]);
  expect(unsupportedStockClaims("EF 16-35mm is available for 20 to 21 October.",[ef],scope)).toEqual([]);
  for(const name of ["Canon RF 16-35mm","RF 16-35mm","Sony E 16-35mm"])
   for(const verdict of ["is available","is not available"])
    expect(unsupportedStockClaims(`${name} ${verdict} for 20 to 21 October.`,[ef],scope)).not.toEqual([]);
 });
 it("binds an ordinal exact-lens pronoun only to a preceding native lens",()=>{
  const reply=text.replace("a second one","a second unit of that exact lens");
  expect(unsupportedStockClaims(reply,[lens],scope)).toEqual([]);
  for(const r of [{...lens,end_date:"2026-10-22"},{...lens,quantity:1,available:true,free_units:null},{...lens,quantity:2,available:true,free_units:2}])
   expect(unsupportedStockClaims(reply,[r],scope)).not.toEqual([]);
  expect(unsupportedStockClaims("A second unit of that exact lens isn't available for those dates.",[lens],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(`${scope.items[0].name} is your booked kit. A second unit of that exact lens isn't available for those dates.`,[{...lens,item:scope.items[0].name}],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(reply.replace("a second unit","a third unit"),[{...lens,quantity:1,available:true,free_units:2}],scope)).toEqual([]);
  // Two confirmed units may be only a minimum: a positive check for one
  // cannot prove a third unit is absent.
  expect(unsupportedStockClaims(reply.replace("a second unit","a third unit"),[{...lens,quantity:1,available:true,free_units:2,quantity_basis:"owner_lower_bound"}],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(reply.replace("a second unit","a third unit"),[{...lens,quantity:1,available:true,free_units:2,quantity_basis:"owner_exact"}],scope)).toEqual([]);
 });
 it("matches 'a second unit of [item]' to the two-unit stock check",()=>{
  const direct="A second unit of Canon EF 24-105mm f4 isn't available for 20 to 21 October.";
  expect(unsupportedStockClaims(direct,[lens],scope)).toEqual([]);
  expect(unsupportedStockClaims(direct,[{...lens,quantity:1,available:true,free_units:2}],scope)).not.toEqual([]);
 });
 it("resolves counted copy/unit references while preserving capacity and antecedent",()=>{
  for(const reference of ["a second copy","a second unit","two copies"]) {
   const reply=text.replace("a second one",reference);
   expect(unsupportedStockClaims(reply,[lens],scope)).toEqual([]);
   for(const r of [{...lens,available:true,free_units:2},{...lens,end_date:"2026-10-22"},{...lens,quantity:1,available:true,free_units:null}])
    expect(unsupportedStockClaims(reply,[r],scope)).not.toEqual([]);
  }
  expect(unsupportedStockClaims("A second copy isn't available.",[lens],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","a copy"),[lens],scope)).not.toEqual([]);
 });
 it("resolves a uniquely receipted ordinal focal range and brand shorthand",()=>{
  for(const name of ["a second 24-105mm","a second Canon 24-105mm lens","a 2nd Canon EF 24–105mm"])
   expect(unsupportedStockClaims(text.replace("a second one",name),[lens],scope),name).toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","a third 24-105mm"),[{...lens,quantity:3}],scope)).toEqual([]);
 });
 it("does not borrow kit stock or guess among mounts and brands",()=>{
  const shorthand=text.replace("a second one","a second 24-105mm");
  expect(unsupportedStockClaims(shorthand,[{...lens,item:scope.items[0].name}],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(shorthand,[{...lens,item:"Canon EF 24-105mm adapter"}],scope)).not.toEqual([]);
  for(const item of ["Canon RF 24-105mm f4","Sony E 24-105mm f4"])
   expect(unsupportedStockClaims(shorthand,[lens,{...lens,item}],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","a second Canon 24-105mm"),[lens,{...lens,item:"Sony E 24-105mm f4"}],scope)).toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","a second Canon 24-105mm"),[lens,{...lens,item:"Canon RF 24-105mm f4"}],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","a second Canon EF 24-105mm"),[lens,{...lens,item:"Canon RF 24-105mm f4"}],scope)).toEqual([]);
  for(const r of [{...lens,end_date:"2026-10-22"},{...lens,quantity:1,available:true,free_units:null},{...lens,quantity:2,available:true,free_units:2}])
   expect(unsupportedStockClaims(shorthand,[r],scope)).not.toEqual([]);
 });
 it("cannot borrow the receipt for another model, dates, unknown capacity, or an unspecified first unit",()=>{
  for (const r of [{...lens,item:"Canon EF 16-35mm f2.8"},{...lens,end_date:"2026-10-22"},{...lens,quantity:1,available:true,free_units:null},{...lens,free_units:2,available:true}])
   expect(unsupportedStockClaims(text,[r],scope)).not.toEqual([]);
  expect(unsupportedStockClaims(text.replace("a second one","it"),[lens],scope)).not.toEqual([]);
  expect(unsupportedStockClaims("A second one isn't available for those dates.",[lens],scope)).not.toEqual([]);
 });
});
describe("equipment offers are stock promises",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"Sony FX3",quantity:1}]};
 const lens:StockReceipt={...stock,item:"Canon EF 16-35mm f2.8",kind:"lens",start_date:scope.start_date!,end_date:scope.end_date!,quantity:1,available:true,free_units:1};
 it("requires a matching current receipt for offer/supply/provide and retains dates/counts",()=>{
  for(const verb of ["offer","supply","provide"]) {
   const reply=`I can ${verb} the Canon EF 16-35mm f2.8 for 20 to 21 October.`;
   expect(unsupportedStockClaims(reply,[lens],scope)).toEqual([]);
   for(const receipts of [[],[{...lens,available:false,free_units:0}],[{...lens,end_date:"2026-10-22"}]])
    expect(unsupportedStockClaims(reply,receipts,scope)).not.toEqual([]);
   expect(unsupportedStockClaims(reply.replace("the Canon","two Canon"),[lens],scope)).not.toEqual([]);
   expect(unsupportedStockClaims(reply.replace("Canon EF","Canon RF"),[lens],scope)).not.toEqual([]);
  }
 });
 it("checks an undated alternative offer and does not classify service offers or conditional checks as stock",()=>{
  expect(unsupportedStockClaims("I can offer the Canon EF 16-35mm f2.8 zoom lens.",[lens],scope)).toEqual([]);
  expect(unsupportedStockClaims("I can offer the Canon EF 16-35mm f2.8 zoom lens.",[],scope)).not.toEqual([]);
  for(const reply of ["I can offer a refund.","I can provide some advice.","I can offer delivery for 20 October.","I could supply the Canon EF 16-35mm if it is available.","I can offer the Canon EF 16-35mm once I have checked availability."])
   expect(unsupportedStockClaims(reply,[],scope),reply).toEqual([]);
 });
 it("uses Native lens kind for descriptors without lending camera or wrong-mount stock",()=>{
  const prime={...lens,item:"Canon EF 50mm f1.8"};
  expect(unsupportedStockClaims("I can offer the Canon EF 50mm f1.8 lens at £20/day.",[prime],scope)).toEqual([]);
  expect(unsupportedStockClaims("I can offer the Canon RF 50mm f1.8 lens.",[prime],scope)).not.toEqual([]);
  expect(unsupportedStockClaims("I can offer the Sony FX3 lens.",[{...lens,item:"Sony FX3",kind:"camera"}],scope)).not.toEqual([]);
 });
});
describe("amendment date claims", () => {
  const original = { start_date: "2026-10-06", end_date: "2026-10-07", items: [{ name: "Sony FX3", quantity: 1 }] };
  const proposed = { ...stock, start_date: "2026-10-06", end_date: "2026-10-08" };
  it("uses the explicitly stated proposed span rather than the unchanged original booking", () => {
    expect(unsupportedStockClaims("The Sony FX3 isn't available for 6 to 8 October.", [proposed], original)).toEqual([]);
  });
  it("requires a point-date check before calling one particular extra day booked", () => {
    const text = "The Sony FX3 is fully booked on 8 October.";
    expect(unsupportedStockClaims(text, [proposed], original)).toHaveLength(1);
    expect(unsupportedStockClaims(text, [{ ...proposed, start_date: "2026-10-08" }], original)).toEqual([]);
  });
  it("keeps years and neighbouring days distinct", () => {
    expect(unsupportedStockClaims("The FX3 isn't available for 6 to 8 October 2025.", [proposed], original)).toHaveLength(1);
    expect(unsupportedStockClaims("The FX3 is booked on 9 October.", [{ ...proposed, start_date: "2026-10-08" }], original)).toHaveLength(1);
  });
  it("grounds a date-change availability statement against every component of the quoted basket", () => {
    const order = {
      start_date: "2026-12-11",
      end_date: "2026-12-11",
      items: [{
        name: "BMPCC 6K Full Frame",
        aliases: ["Blackmagic 6K Full Frame Camera"],
        quantity: 1,
        complete: true,
        components: [
          { name: "BMPCC 6K Full Frame", quantity: 1 },
          { name: "ND filter", quantity: 1 },
          { name: "NP-F570 batteries", quantity: 5 },
          { name: "EF to L mount", quantity: 1 },
        ],
      }],
    };
    const requested = order.items[0].components;
    const receipts = requested.map((item, index) => ({
      item: item.name,
      start_date: "2026-12-12",
      end_date: "2026-12-13",
      quantity: item.quantity,
      available: true,
      free_units: item.quantity,
      checked_at: 1_795_795_635_072,
      call_id: `native-date:${index}`,
    }));
    const text = "Moving your BMPCC 6K Full Frame rental to 12–13 December (2 days) is available and would bring the total to £100.";
    expect(unsupportedStockClaims(text, receipts, order)).toEqual([]);
    expect(unsupportedStockClaims(text, receipts.slice(0, -1), order)).toHaveLength(1);
    expect(unsupportedStockClaims(text, receipts.map(receipt => ({ ...receipt, end_date: "2026-12-14" })), order)).toHaveLength(1);
    expect(unsupportedStockClaims(text.replace("BMPCC 6K Full Frame", "Sony FX3"), receipts, order)).toHaveLength(1);
  });
});
describe("catalogue rental eligibility is distinct from calendar stock", () => {
  const scope: StockRequest = { start_date: "2026-10-06", end_date: "2026-10-07", items: [{ name: "Sony FX6", quantity: 1 }] };
  const alternative: StockReceipt = { ...stock, item: "Sony FX3", start_date: scope.start_date!, end_date: scope.end_date!, available: true, free_units: 1 };
  const opts = { history: [], lastRenterMessage: "Is the FX6 available for 6 to 7 October?", hasItemGrounding: true,
    groundedDuringTurn: { availability: true, unavailability: false }, stockEvidence: [alternative], stockRequest: scope,
    factPack: { marketingItems: ["Sony FX6"] } };
  it("accepts the real inventory decline and separately checked owned alternative", () => {
    const result = guardDraft("The Sony FX6 isn't available for 6 to 7 October, but the Sony FX3 is available for those dates.", opts);
    expect(result.flags.filter(f => ["UNGROUNDED_UNAVAILABILITY", "UNGROUNDED_AVAILABILITY", "MARKETING_ITEM_AVAILABLE"].includes(f.type))).toEqual([]);
  });
  it("does not turn eligibility into a booking or other stock-cause receipt", () => {
    for (const text of ["The FX6 is already booked.", "The FX6 is out of stock.", "The FX6 is currently rented.", "The FX6 isn't available because it's booked out.", "The FX6 isn't available due to a repair."]) {
      expect(guardDraft(text, opts).flags).toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY", severity: "critical" }));
    }
  });
  it("keeps unsupported items, variants and positive offers blocked", () => {
    for (const text of ["The FX30 isn't available.", "The A7 II isn't available.", "The FX3 isn't available.", "The FX6 is available."]) {
      expect(guardDraft(text, opts).flags.some(f => f.severity === "critical" && f.action === "flagged")).toBe(true);
    }
    expect(guardDraft("The FX6 isn't available.", { ...opts, factPack: undefined }).flags).toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY" }));
  });
  it("does not use one ineligible item to decline a mixed basket", () => {
    const stockRequest = { ...scope, items: [...scope.items, { name: "Sony FX3", quantity: 1 }] };
    expect(guardDraft("They're unavailable for your dates.", { ...opts, stockRequest }).flags).toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY" }));
  });
  it("accepts exact native model identity without lending the alternative's stock verdict", () => {
    const stockRequest = { ...scope, items: [{ name: "Sony A7S III", quantity: 1 }] };
    const result = guardDraft("That exact Sony A7S III isn't available for 6th to 7th October, but the Sony FX3 is available for those dates.", {
      ...opts, stockRequest, factPack: { marketingItems: ["Sony A7S III"] },
    });
    expect(result.flags.filter(f => f.type.startsWith("UNGROUNDED_"))).toEqual([]);
    expect(guardDraft("The FX6 isn't available, but the FX3 is available.", { ...opts, stockEvidence: [{ ...alternative, start_date: "2026-10-08" }] }).flags)
      .toContainEqual(expect.objectContaining({ type: "UNGROUNDED_AVAILABILITY" }));
  });
  it("does not attach a later pronoun to the excluded request after naming an owned alternative", () => {
    expect(guardDraft("The FX6 isn't available. The FX3 is available. It isn't available for your dates.", opts).flags)
      .toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY" }));
  });
});
describe("scoped stock claims", () => {
  it("blocks unrelated negatives even if a different item has a real negative receipt", () => {
    expect(check("The Pyxis isn't available for those dates.")).toHaveLength(1);
    const guarded = guardDraft("The Pyxis isn't available for those dates.", { history: [], lastRenterMessage: "Do you have a Pyxis?", hasItemGrounding: true,
      groundedDuringTurn: { availability: true, unavailability: true }, stockEvidence: [stock], stockRequest: request });
    expect(guarded.flags).toContainEqual(expect.objectContaining({ type: "UNGROUNDED_UNAVAILABILITY", severity: "critical" }));
  });
  it("accepts the exact checked subject, preserved camera shorthand and request pronoun", () => {
    for (const text of ["The Sony FX3 isn't available for those dates.", "The FX3 is unavailable.", "It isn't available for your dates.", "That exact kit isn't available for your dates.", "That requested camera isn't available."]) expect(check(text)).toEqual([]);
  });
  it("rejects wrong date spans for either sign", () => {
    for (const available of [false, true]) {
      const text = available ? "The FX3 is available for your dates." : "The FX3 isn't available for your dates.";
      expect(check(text, [{ ...stock, available, start_date: "2026-10-05" }])).toHaveLength(1);
    }
    expect(check("The FX3 is unavailable for 2026-10-05 to 2026-10-07.")).toHaveLength(1);
  });
  it("does not license two units with a one-unit boolean verdict", () => {
    const scope = { ...request, items: [{ name: "Sony FX3", quantity: 2 }] };
    expect(check("The FX3 is available for your dates.", [{ ...stock, available: true }], scope)).toHaveLength(1);
    expect(check("Two FX3 cameras are available.", [{ ...stock, available: true, free_units: null }], scope)).toHaveLength(1);
  });
  it("allows an explicit smaller offer only when receipt capacity proves it", () => {
    expect(check("One FX3 is available.", [{ ...stock, quantity: 2, available: false, free_units: 1 }])).toEqual([]);
    expect(check("Two FX3 cameras are available.", [{ ...stock, quantity: 2, available: false, free_units: 1 }])).toHaveLength(1);
  });
  it("keeps unknown verdicts and missing receipts unverified", () => {
    expect(check("The FX3 is unavailable.", [{ ...stock, available: null }])).toHaveLength(1);
    expect(check("The FX3 is available.", [])).toHaveLength(1);
  });
  it("does not confuse nearby camera variants or lens manufacturers", () => {
    expect(check("The FX30 is unavailable.")).toHaveLength(1);
    expect(check("The A7 II is unavailable.", [{ ...stock, item: "Sony A7 III" }])).toHaveLength(1);
    expect(check("The Sony 24-70mm is unavailable.", [{ ...stock, item: "Canon 24-70mm" }])).toHaveLength(1);
  });
  it("preserves conditional planning and capability or pickup statements", () => {
    for (const text of ["If the FX3 is unavailable, I can suggest a camera.", "I'll check whether the FX3 is unavailable.", "4K isn't available on the A7 II.", "That pickup slot isn't available."]) expect(check(text, [])).toEqual([]);
    expect(check("If the Sony is unavailable, the Pyxis is unavailable for your dates.")).toHaveLength(1);
  });
  it("checks each local item rather than letting another clause excuse it", () => {
    const scope = { ...request, items: [...request.items, { name: "Sony A7 V", quantity: 1 }] };
    const receipts = [stock, { ...stock, item: "Sony A7 V", available: true }];
    expect(check("The FX3 isn't available, but the A7 V is available.", receipts, scope)).toEqual([]);
    expect(check("The FX3 is available, but the A7 V isn't available.", receipts, scope)).toHaveLength(2);
    expect(check("They're available for your dates.", receipts, scope)).toHaveLength(1);
  });
  it("requires every mapped kit component for a positive, and a real failed component for a negative", () => {
    const scope: StockRequest = { ...request, items: [{ name: "Sony FX3", quantity: 1, complete: true,
      components: [{ name: "Sony FX3", quantity: 1 }, { name: "Sony GM 24-70", quantity: 1 }] }] };
    const receipts = [{ ...stock, available: true }, { ...stock, item: "Sony GM 24-70", available: false }];
    expect(check("The kit is available for your dates.", receipts, scope)).toHaveLength(1);
    expect(check("The kit isn't available for your dates.", receipts, scope)).toEqual([]);
    expect(check("The FX3 kit isn't available for your dates.", receipts, scope)).toEqual([]);
    expect(check("The FX3 isn't available for your dates.", receipts, scope)).toHaveLength(1);
    expect(check("The kit is available for your dates.", receipts.map(r => ({ ...r, available: true })), scope)).toEqual([]);
    expect(check("The kit is available for your dates.", receipts.slice(0, 1), scope)).toHaveLength(1);
  });
  it("resolves exact body references without borrowing failed kit-component verdicts", () => {
    const scope: StockRequest = { ...request, items: [{ name: "Sony FX3", quantity: 1, complete: true, aliases: ["FX3 rental kit"],
      components: [{ name: "Sony FX3", quantity: 1 }, { name: "Sony GM 24-70", quantity: 1 }] }] };
    expect(check("That exact body isn't available.", [stock], scope)).toEqual([]);
    expect(check("That exact body isn't available.", [{ ...stock, available: true }, { ...stock, item: "Sony GM 24-70" }, { ...stock, item: "FX3 rental kit" }], scope)).toHaveLength(1);
    expect(check("That exact body is available.", [{ ...stock, available: true }, { ...stock, item: "Sony GM 24-70" }], scope)).toEqual([]);
    expect(check("That exact body isn't available.", [{ ...stock, start_date: "2026-10-05" }], scope)).toHaveLength(1);
  });
  it("does not confirm an incompletely mapped kit", () => {
    expect(check("The kit is available.", [{ ...stock, available: true }], { ...request, items: [{ ...request.items[0], complete: false }] })).toHaveLength(1);
  });

  it("does not silently reduce the requested quantity when naming an alternative", () => {
    const scope = { ...request, items: [{ name: "Sony FX3", quantity: 2 }] };
    const receipt = { ...stock, item: "Sony A7 V", available: true, quantity: 1 };
    expect(check("The A7 V is available.", [receipt], scope)).toHaveLength(1);
    expect(check("One A7 V is available.", [receipt], scope)).toEqual([]);
  });
  it("uses reviewed display aliases while retaining lens manufacturer identity", () => {
    expect(check("The Sony 24-70 GM is unavailable.", [{ ...stock, item: "Sony GM 24-70" }])).toEqual([]);
    expect(check("The Canon 24-70 GM is unavailable.", [{ ...stock, item: "Sony GM 24-70" }])).toHaveLength(1);
  });

});
it("resolves a selected kit's named lens without borrowing another manufacturer's stock",()=>{
 const scope:StockRequest={...request,items:[{name:"Sony A7 II",quantity:1,complete:true,components:[{name:"Sony A7 II",quantity:1},{name:"Sony 28-70mm",quantity:1}]}]};
 const receipts=[{...stock,item:"Sony A7 II",available:true},{...stock,item:"Sony 28-70mm",available:true}];
 expect(check("The Sony A7 II kit with the 28-70mm lens is available for those dates.",receipts,scope)).toEqual([]);
 for(const descriptor of ["Canon 28-70mm lens","24-70mm lens","two 28-70mm lenses"])expect(check(`The Sony A7 II kit with ${descriptor} is available.`,receipts,scope)).toHaveLength(1);
 expect(check("The Sony A7 II kit with the 28-70mm lens is available.",[{...receipts[0]},{...receipts[1],available:false}],scope)).toHaveLength(1);
 expect(check("The Sony A7 II body is available.",[{...receipts[0]},{...receipts[1],available:false}],scope)).toEqual([]);
});

it("treats an extension through a new return date as the retained pickup span",()=>{
 const scope:StockRequest={...request,start_date:"2026-10-06",end_date:"2026-10-07"};
 const receipt={...stock,start_date:"2026-10-06",end_date:"2026-10-08",available:false};
 expect(check("I can't extend the Sony FX3 through 8 October as it's fully booked for that period.",[receipt],scope)).toEqual([]);
 expect(check("The Sony FX3 is fully booked on 8 October.",[receipt],scope)).toHaveLength(1);
 expect(check("I can't extend the Sony FX3 through 9 October as it's fully booked for that period.",[receipt],scope)).toHaveLength(1);
});


describe("booked-kit references versus negative stock claims", () => {
  const request={items:[{name:"Canon EF 24-105mm f4",quantity:1}],start_date:"2026-10-20",end_date:"2026-10-21"};
  it("allows the exact affirmative kit answer found in managed generation", () => {
    expect(unsupportedStockClaims("Yes, your booked kit already includes the Canon EF 24-105mm f4 lens (along with the Canon EF-to-L mount adapter).",[],request)).toEqual([]);
    expect(unsupportedStockClaims("Your already booked kit includes the Canon lens.",[],request)).toEqual([]);
    expect(unsupportedStockClaims("Your Canon EF 24-105mm f4 is booked for you.",[],request)).toEqual([]);
  });
  it("still checks a later negative availability verdict after a booking adjective", () => {
    expect(unsupportedStockClaims("Your booked kit is unavailable.",[],request)).toHaveLength(1);
  });
  it("keeps an included-as-booked component list out of stock verdicts without hiding later refusals",()=>{
    const text="Your booking remains unchanged at £124 for the 2 days, with the 1 EF-to-L adapter, Canon EF 24-105mm f/4 lens, batteries, and CFexpress card all included as booked.";
    expect(unsupportedStockClaims(text,[],request)).toEqual([]);
    expect(unsupportedStockClaims("Canon EF 24-105mm f4 is supplied exactly as booked.",[],request)).toEqual([]);
    expect(unsupportedStockClaims(text+" Canon EF 24-105mm f4 is unavailable.",[],request)).toHaveLength(1);
    expect(unsupportedStockClaims("Canon EF 24-105mm f4 is included as booked out.",[],request)).not.toEqual([]);
  });
  it("still requires a negative receipt for actual bookings consuming stock", () => {
    for(const claim of ["Canon EF 24-105mm f4 is already booked.","Canon EF 24-105mm f4 is booked.","Your Canon EF 24-105mm f4 is booked out.","Your Canon EF 24-105mm f4 is booked-out.","My Canon EF 24-105mm f4 is booked.","Our Canon EF 24-105mm f4 is booked.","Your Canon EF 24-105mm f4 is booked by another customer."])
      expect(unsupportedStockClaims(claim,[],request)).toHaveLength(1);
  });
});

describe("joint recommendation availability",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
 const names=["Anamorphic Blazar Remus 100mm","PL to L mount adapter"];
 const independent=names.map(item=>({...stock,item,start_date:scope.start_date!,end_date:scope.end_date!,quantity:1,available:true,free_units:1}));
 const basket={available:true,items:names.map(name=>({name,quantity:1}))};
 const joint=independent.map(r=>({...r,basket}));
 const reply="- Anamorphic Blazar Remus 100mm: £50 for the 2 days (£25/day)\n- PL to L mount adapter: £20 for the 2 days (£10/day)\nBoth are available for 20 to 21 October.";
 it("requires actual joint basket evidence for a two-item bullet group",()=>{
  expect(check(reply,joint,scope)).toEqual([]);
  expect(check(reply,independent,scope)).not.toEqual([]);
  for(const proof of [{...basket,available:false},{...basket,items:basket.items.slice(0,1)}])
   expect(check(reply,independent.map(r=>({...r,basket:proof})),scope)).not.toEqual([]);
  expect(check(reply,joint.map(r=>({...r,end_date:"2026-10-22"})),scope)).not.toEqual([]);
 });
 it("does not borrow two bullets across an unknown item, a third item, or an unrelated sentence",()=>{
  for(const text of [reply.replace("PL to L mount adapter:","PL to E mount adapter:"),reply.replace("Both are","- Unknown lens: £10\nBoth are"),reply.replace("Both are","Your booking is unchanged. Both are")])
   expect(check(text,joint,scope)).not.toEqual([]);
 });
 it("checks explicitly coordinated names and quantities together",()=>{
  expect(check(`${names[0]} and ${names[1]} are available for 20 to 21 October.`,joint,scope)).toEqual([]);
  expect(check(`Two ${names[0]} and ${names[1]} are available for 20 to 21 October.`,joint,scope)).not.toEqual([]);
  expect(check(`${names[0]} and PL to E mount adapter are available.`,joint,scope)).not.toEqual([]);
 });
 it("rejects a stale or partial positive group when one member fails",()=>{
  expect(check(reply,[joint[0],{...joint[1],available:false,free_units:0,basket:{...basket,available:false}}],scope)).not.toEqual([]);
  expect(check(reply.replace("are available","are unavailable"),joint.map(r=>({...r,available:false,free_units:0,basket:{...basket,available:false}})),scope)).toEqual([]);
  expect(check(reply.replace("are available","are unavailable"),[joint[0],{...joint[1],available:false}],scope)).not.toEqual([]);
 });
});

it("matches Native directional adapter names without confusing mount ends",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
 const items=[{name:"Anamorphic Blazar Remus 100mm",quantity:1},{name:"PL to L mount",quantity:1}];
 const joint=items.map(i=>({...stock,item:i.name,quantity:i.quantity,start_date:scope.start_date!,end_date:scope.end_date!,available:true,free_units:1,basket:{available:true,items}}));
 for(const pronoun of ["Both","All","They"])
  expect(check(`- Anamorphic Blazar Remus 100mm: £50\n- PL to L mount adapter: £20\n${pronoun} are available for 20 to 21 October.`,joint,scope)).toEqual([]);
 for(const adapter of ["PL to E mount adapter","L to PL mount adapter","EF to L mount adapter"])
  expect(check(`- Anamorphic Blazar Remus 100mm: £50\n- ${adapter}: £20\nBoth are available.`,joint,scope)).not.toEqual([]);
});

it("sums shared kit components and scales explicitly requested kit units",()=>{
 const items=[{name:"Kit A",quantity:1,components:[{name:"NP-F570 batteries",quantity:5}]},{name:"Kit B",quantity:1,components:[{name:"NP-F570 batteries",quantity:5}]}];
 const scope:StockRequest={...request,items};
 const proof=(quantity:number):StockReceipt=>({...stock,item:"NP-F570 batteries",quantity,available:true,free_units:quantity,basket:{available:true,items:[{name:"NP-F570 batteries",quantity}]}});
 expect(check("Kit A and Kit B are available.",[proof(5)],scope)).not.toEqual([]);
 expect(check("Kit A and Kit B are available.",[proof(10)],scope)).toEqual([]);
 expect(check("Two Kit A and Kit B are available.",[proof(10)],scope)).not.toEqual([]);
 expect(check("Two Kit A and Kit B are available.",[proof(15)],scope)).toEqual([]);
});

describe("exact evidence for equipment refusals",()=>{
 const missing:StockReceipt={...stock,item:"Sony FX3",available:false,free_units:0,owned:false};
 const busy:StockReceipt={...missing,owned:true};
 const options={history:[],lastRenterMessage:"Can you quote a Sony FX3?",hasItemGrounding:true,
  groundedDuringTurn:{availability:false,unavailability:true},stockRequest:request};
 it("blocks unrelated negatives, unknown ownership, busy gear and unknown results",()=>{
  for(const receipt of [{...missing,item:"Sony FX6"},{...missing,owned:undefined},busy,{...missing,available:null}])
   expect(guardDraft("I don't have that Sony FX3 to quote.",{...options,stockEvidence:[receipt]}).flags)
    .toContainEqual(expect.objectContaining({type:"UNGROUNDED_UNAVAILABILITY"}));
  expect(guardDraft("I don't have that Sony FX3 to quote.",options).flags)
   .toContainEqual(expect.objectContaining({type:"UNGROUNDED_UNAVAILABILITY"}));
 });
 it("accepts exact Native exclusions but never transfers them to another model",()=>{
  for(const text of ["I don't have that Sony FX3 to quote.","We do not have the Sony FX3 for rental.","Unfortunately, we currently don't have that Sony FX3."])
   expect(guardDraft(text,{...options,stockEvidence:[missing]}).flags.filter(f=>f.type==="UNGROUNDED_UNAVAILABILITY")).toEqual([]);
  expect(guardDraft("I don't have that Sony FX6 to quote.",{...options,stockEvidence:[missing]}).flags)
   .toContainEqual(expect.objectContaining({type:"UNGROUNDED_UNAVAILABILITY"}));
  expect(guardDraft("I don't have that Sony FX3 to quote.",{...options,stockEvidence:[],groundedDuringTurn:{unavailability:false},factPack:{marketingItems:["Sony FX3"]}}).flags.filter(f=>f.type==="UNGROUNDED_UNAVAILABILITY")).toEqual([]);
 });
 it("allows scoped date refusals for busy owned gear while preserving counts and dates",()=>{
  const text="We don't have the Sony FX3 for 2 to 4 October.";
  expect(check(text,[busy])).toEqual([]);
  for(const receipt of [{...busy,end_date:"2026-10-05"},{...busy,available:true},{...busy,quantity:2,free_units:null}])expect(check(text,[receipt])).not.toEqual([]);
 });
 it("does not treat missing information or a service as an equipment decline",()=>{
  for(const text of ["I don't have that price.","We can't get a discount.","I don't have enough information.","We do not have your address.",
    "I don't have verified pricing or availability to quote for the Great Joy anamorphic set right now, so your current booking remains unchanged.",
    "We don't have confirmed rates for the Sony FX3.","I don't have verified information for the Sony FX3."])
   expect(guardDraft(text,{...options,groundedDuringTurn:{unavailability:false},stockEvidence:[]}).flags.filter(f=>f.type==="UNGROUNDED_UNAVAILABILITY")).toEqual([]);
 });
 it("still reviews a separate equipment refusal after missing-price information",()=>{
  expect(guardDraft("I don't have verified pricing for the Sony FX3. We don't have the Sony FX6 for rental.",{...options,stockEvidence:[]}).flags)
   .toContainEqual(expect.objectContaining({type:"UNGROUNDED_UNAVAILABILITY"}));
 });
});

describe("Native lens and directional adapter references",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
 const items=[{name:"Anamorphic Blazar Remus 100mm",quantity:1},{name:"PL to L mount",quantity:1}];
 const joint=items.map(i=>({...stock,item:i.name,quantity:i.quantity,start_date:scope.start_date!,end_date:scope.end_date!,available:true,free_units:1,kind:i.name.includes("Remus")?"lens":"accessory",owned:true,basket:{available:true,items}}));
 const text="Yes, both the Blazar Remus 100mm anamorphic lens and the PL to L mount adapter are available together with your booked gear for 20 to 21 October.";
 it("resolves the actual model's coordinated sentence without treating both as two lens units",()=>{
  expect(check(text,joint,scope)).toEqual([]);
  for(const changed of [text.replace("100mm","85mm"),text.replace("PL to L","PL to E"),text.replace("both the","two"),text.replace("21 October","22 October")])expect(check(changed,joint,scope)).not.toEqual([]);
  expect(check(text,joint.map(r=>({...r,basket:undefined})),scope)).not.toEqual([]);
 });
 it("binds which only to the immediately preceding exact Native item",()=>{
  const relative="You would also need a PL to L mount adapter, which is available for 20 to 21 October.";
  expect(check(relative,joint,scope)).toEqual([]);
  for(const changed of [relative.replace("PL to L","PL to E"),relative.replace(", which",". Pickup is on Saturday, which"),"Which is available for 20 to 21 October."])
   expect(check(changed,joint,scope)).not.toEqual([]);
  expect(check(relative,joint.map(r=>({...r,end_date:"2026-10-22"})),scope)).not.toEqual([]);
 });
});


it("binds a lens availability relative clause across equivalent aperture spelling",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"TTArtisan 11mm f2.8 Fisheye (Sony E)",quantity:1}]};
 const lens:StockReceipt={...stock,item:"Sony GM 16-35mm f2.8",kind:"lens",available:true,free_units:1,quantity:1,start_date:scope.start_date!,end_date:scope.end_date!};
 const text="For an autofocus full-frame Sony E option reaching at least 16mm, we have the Sony GM 16-35mm f/2.8, which is available for 20 to 21 October.";
 expect(check(text,[lens],scope)).toEqual([]);
 expect(check(text.replace("f/2.8","f / 2.8"),[lens],scope)).toEqual([]);
 for(const wrong of [text.replace("f/2.8","f/4"),text.replace("f/2.8","T/2.8"),text.replace("16-35mm","24-70mm"),text.replace("16-35mm","16-35mm GM II"),text.replace("21 October","22 October")])expect(check(wrong,[lens],scope)).not.toEqual([]);
 expect(check(text,[],scope)).not.toEqual([]);
 expect(check(text,[{...lens,available:false,free_units:0}],scope)).not.toEqual([]);
});

describe("offer headings bind only their immediate named basket",()=>{
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"Canon R5",quantity:1}]};
 const names=["Sony FX3","Sony GM 16-35mm f2.8"];
 const joint={available:true,items:names.map(name=>({name,quantity:1}))};
 const proof:StockReceipt[]=names.map((item,index)=>({...stock,item,start_date:scope.start_date!,end_date:scope.end_date!,available:true,free_units:1,basket:joint,kind:index ? "lens":"camera"}));
 const text="I can offer our Sony setup:\n• Sony FX3 body: £98 for 2 days\n• Sony GM 16-35mm f2.8 lens: £40 for 2 days";
 it("uses the named lines and positive joint check instead of a prior declined request",()=>expect(unsupportedStockClaims(text,proof,scope)).toEqual([]));
 it("does not borrow independent, failed or differently dated checks",()=>{
  for(const changed of [proof.map(r=>({...r,basket:undefined})),proof.map(r=>({...r,basket:{...joint,available:false}})),proof.map(r=>({...r,end_date:"2026-10-22"})),proof.slice(0,1)])expect(unsupportedStockClaims(text,changed,scope)).not.toEqual([]);
 });
 it("rejects an unknown item, different heading brand, intervening paragraph or duplicate member",()=>{
  for(const changed of [text.replace("Sony setup","Canon setup"),text.replace("Sony setup","Sony FX6 setup"),text.replace("Sony GM","Canon RF"),text.replace("\n• Sony FX3","\nPlease let me know.\n• Sony FX3"),text.replace("Sony GM 16-35mm f2.8 lens","Sony FX3 body")])expect(unsupportedStockClaims(changed,proof,scope)).not.toEqual([]);
 });
});


describe("booking status is not equipment occupancy",()=>{
 it("keeps an explicit booking subject across negation and tense without needing a stock denial",()=>{
  for(const text of ["Since this new request is not yet booked, I can send the address once confirmed.","Your rental hasn't been booked yet.","The enquiry is not booked.","The previous order was booked."])expect(unsupportedStockClaims(text,[],{items:[]})).toEqual([]);
 });
 it("still requires proof for equipment occupancy and an independent verdict after a status clause",()=>{
  for(const text of ["Sony FX3 is booked out.","Sony FX3 is booked by another customer.","Your request is not yet booked; Sony FX3 is unavailable.","The rental is booked out."])expect(unsupportedStockClaims(text,[],request)).not.toEqual([]);
  expect(unsupportedStockClaims("Your request is not yet booked, and Sony FX3 is unavailable for 2 to 4 October.",[stock],request)).toEqual([]);
 });
 it("does not treat a catalogue restriction as evidence that an item is unavailable for the requested dates",()=>{
  const scope:StockRequest={start_date:"2026-12-11",end_date:"2026-12-11",items:[{name:"DJI RS3 Pro gimbal",quantity:1}]};
  const catalogueOnly:StockReceipt={item:"DJI RS3 Pro gimbal",start_date:scope.start_date!,end_date:scope.end_date!,quantity:1,available:null,free_units:null,checked_at:1,call_id:"unrentable-listing"};
  expect(unsupportedStockClaims("The DJI RS3 Pro gimbal isn't available for 11 December.",[catalogueOnly],scope)).not.toEqual([]);
  expect(unsupportedStockClaims("I don't have another gimbal available for 11 December.",[catalogueOnly],scope)).not.toEqual([]);
 });
});

describe("booking actions versus occupied equipment", () => {
 it("does not treat a first-person enquiry action as stock evidence", () => {
  for (const sentence of ["Nothing has been booked or changed on your inquiry.", "Nothing has been changed or booked on your enquiry.", "Nothing has been booked.", "Nothing has been booked or locked in.", "Since this was just an options check, nothing has been booked or locked in.", "I haven't changed or booked anything on your enquiry.", "We have not booked your order.", "I have booked your enquiry."])
   expect(check(sentence, [])).toEqual([]);
 });
 it("preserves real stock verdicts alongside booking actions", () => {
  for (const sentence of ["I haven't changed or booked anything on your enquiry, but Sony FX3 is unavailable.", "Nothing has been booked, but Sony FX3 is unavailable.", "Nothing has been booked out.", "Nothing has been booked for another renter.", "Sony FX3 is booked out.", "Sony FX3 is booked for another renter.", "I have booked your order and Sony FX3 is unavailable."])
   expect(check(sentence, [])).not.toEqual([]);
  expect(check("I haven't changed or booked anything on your enquiry, but Sony FX3 is unavailable.")).toEqual([]);
 });
});

it("validates the final live candidate with its actual Native stock receipts",()=>{
 const scope=passiveActionFixture.request as StockRequest;
 const receipts=passiveActionFixture.stock as StockReceipt[];
 expect(unsupportedStockClaims(passiveActionFixture.text,receipts,scope)).toEqual([]);
 expect(unsupportedStockClaims(passiveActionFixture.text+" Sony FX3 is unavailable.",[],scope)).not.toEqual([]);
});

describe("coordinated category references to the preceding quote",()=>{
 const items=[{name:"Sony FX3",quantity:1},{name:"Sony 16-35mm f2.8 GM",quantity:1}];
 const scope:StockRequest={start_date:"2026-10-20",end_date:"2026-10-21",items};
 const receipts:StockReceipt[]=items.map((i,index)=>({...i,item:i.name,kind:index?"lens":"camera",start_date:scope.start_date!,end_date:scope.end_date!,available:true,free_units:1,checked_at:1,call_id:`joint:${index}`,basket:{available:true,items}}));
 const quote="For 2 days (20 October 2026 to 21 October 2026):\n- 1 × Sony FX3: £98\n- 1 × Sony 16-35mm f2.8 GM: £40\nTotal: £138\n\nBoth the camera and lens are available for those dates.";
 it("binds camera/lens to the quoted members and requires joint dated stock proof",()=>{
  expect(unsupportedStockClaims(quote,receipts,scope)).toEqual([]);
  for(const evidence of [receipts.slice(0,1),receipts.map(r=>({...r,basket:undefined})),receipts.map(r=>({...r,end_date:"2026-10-22"})),receipts.map(r=>({...r,basket:{available:false,items}}))])
   expect(unsupportedStockClaims(quote,evidence,scope).length).toBeGreaterThan(0);
  expect(unsupportedStockClaims(quote.replace("1 × Sony FX3","2 × Sony FX3"),receipts,scope).length).toBeGreaterThan(0);
 });
 it("refuses ambiguous category members and disconnected antecedents",()=>{
  const camera={...receipts[0],item:"Sony A7 V"};
  expect(unsupportedStockClaims(quote.replace("Total: £138","- 1 × Sony A7 V: £50\nTotal: £188"),[...receipts,camera],scope).length).toBeGreaterThan(0);
  expect(unsupportedStockClaims("Both the camera and lens are available for those dates.",receipts,scope).length).toBeGreaterThan(0);
  expect(unsupportedStockClaims(quote.replace("Both the camera","I can check the pickup time.\nBoth the camera"),receipts,scope).length).toBeGreaterThan(0);
 });
});

describe("monetary concession availability",()=>{
 it("does not treat an adjustment as physical stock, while still checking a named item",()=>{
  expect(unsupportedStockClaims("A 10% travel adjustment to help with the journey is available.",[],{items:[]})).toEqual([]);
  expect(unsupportedStockClaims("Sony FX3 is available and a 10% travel adjustment is available.",[],request).length).toBeGreaterThan(0);
 });
 it("does not reinterpret a capped travel counter-offer as equipment availability",()=>{
  const reply="I can't do £10 off, but I can offer £5 off to help with the extra travel to the Northumberland Street area. Let me know if that works for you.";
  expect(unsupportedStockClaims(reply,[stock],request,[],"Northumberland Street works for me, though it is still quite a long trip from Shoreditch. Could you take £10 off for the travel?")).toEqual([]);
 });
});

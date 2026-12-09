import { describe, expect, it } from "vitest";
import type { PriceEvidence } from "./price_claims";
import updatedSetupCapture from "../../src/lib/fixtures/renter-updated-setup-guard.json";
import { guardDraft, guardFinalDraft } from "./draft_guard";
import { scoreDraft } from "./renter_bot_rubric";
import { assessTravelCompensation, hasPendingTravelDiscountRequest, hasPickupAreaDisclosure, hasPickupAreaMismatchExplanation, hasUnavailablePickupAlternative, isDiscountConcessionOffer, isPickupLocationIntent, isUnsafePickupLocationClaim, travelCompensationMaximum, travelCompensationOfferAmountGbp, verifiedRentalChargeGbp } from "./travel_compensation";

const baseOpts = {
  history: [],
  lastRenterMessage: "hygglo is asking me to verify my identity before I can book, how does that work",
};

describe("contract follows a proven booking transition", () => {
  const liveReply = "All sorted! I've swapped the TTArtisan 11mm for the Sony FE 16-35mm f/2.8 GM on your booking for 20-21 October. Your updated total is £40.\n\nPickup is at 5 Pall Mall, London SW1Y 5LU during my collection windows (10:00 to 12:00 or 19:00 to 21:00). Just drop a message saying 'arrived' when you get there, no need to head inside.";
  const opts = { history: [], lastRenterMessage: "Yes please", stage: "CONFIRMED_UPCOMING" };
  it("does not apply the acknowledgment length limit to the actual amendment reply", () => {
    const result = guardDraft(liveReply, { ...opts, bookingModified: true });
    expect(result.flags.some(f => f.type === "CONTRACT:maxLength")).toBe(false);
    expect(result.text).toContain("swapped the TTArtisan 11mm");
    expect(result.text).toContain("updated total is £40");
  });
  it("retains the acknowledgment limit without a server-proven transition", () => {
    for (const bookingModified of [false, undefined]) {
      expect(guardDraft(liveReply, { ...opts, bookingModified }).flags).toContainEqual(
        expect.objectContaining({ type: "CONTRACT:maxLength", detail: expect.stringContaining("ACKNOWLEDGMENT") }),
      );
    }
  });
  it("keeps unsolicited upselling restricted after an amendment", () => {
    const result = guardDraft(liveReply + " You might want to add a microphone.", { ...opts, bookingModified: true });
    expect(result.text).not.toContain("You might want");
    expect(result.flags).toContainEqual(expect.objectContaining({ type: "CONTRACT", action: "stripped" }));
  });
  it("preserves the captured Native financial paragraph when cleaning an unrelated closing",()=>{
    const financial="For 2 days (22 October 2026 to 23 October 2026):\n- 1 × TTArtisan 11mm f/2.8 fisheye (E): £42\nTotal: £42";
    const response="I've restored the TTArtisan 11mm f/2.8 fisheye into your inquiry basket for 22 to 23 October. Here are the details:\n\n"+financial+"\n\nLet me know when you're ready to proceed with booking or if you need anything else!";
    const result=guardDraft(response,{history:[],lastRenterMessage:"Please restore the same gear for 22–23 October instead of 20–21.",stage:"INQUIRY",bookingModified:true});
    expect(result.text).toContain(financial);
    expect(result.text).toContain("restored the TTArtisan");
    expect(result.text).not.toContain("need anything else");
    expect(result.flags).toContainEqual(expect.objectContaining({type:"PICKUP_AREA_CONFIRMATION_REQUIRED",action:"rewritten"}));
  });
});

describe("first-reply length contract leaves room for a verified inquiry quote",()=>{
 const reply="Hi! Thanks for getting in touch. The Blackmagic Cinema Camera 6K Full Frame from the referral is set up in your inquiry for 12 December 2026 and is available.\n\nFor 1 day (12 December 2026):\n- 1 × BMPCC 6K Full Frame: £50\nTotal: £50\n\nLet me know if you'd like to go ahead with this booking or if you need any lenses or additional accessories for your shoot.";
 const opts={history:[],lastRenterMessage:"My friend sent me the basket reference. Can you add the same item for 12 December?"};
 it("does not flag a 356-character reply with the exact item, dates and basket total",()=>{
  expect(reply.length).toBe(356);
  expect(guardDraft(reply,opts).flags.some(flag=>flag.type==="CONTRACT:maxLength")).toBe(false);
 });
 it("still flags an overlong first reply",()=>{
  const longGreeting="Hi! "+"Thanks for getting in touch. ".repeat(14);
  expect(longGreeting.length).toBeGreaterThan(400);
  expect(guardDraft(longGreeting,{history:[],lastRenterMessage:"Hi!"}).flags).toContainEqual(expect.objectContaining({type:"CONTRACT:maxLength"}));
 });
});

describe("recommendation cleanup preserves offer content", () => {
  const opts = { history: [], lastRenterMessage: "Recommend two Sony bodies that record 4K internally and show each three-day price." };
  it("preserves both offers in the actual Lab candidate with bold model names", () => {
    const candidate = "For these dates, here are two options:\n\n• **Sony A7 V** — records 4K internally; 3-day total is £110\n• **Sony FX3** — full-frame cinema body recording 4K internally; 3-day total is £126\n\nBoth come with batteries and memory cards included.";
    const result = guardDraft(candidate, opts);
    expect(result.text).toContain("Sony A7 V");
    expect(result.text).toContain("£110");
    expect(result.text).toContain("Sony FX3");
    expect(result.text).toContain("£126");
    expect(result.text).toMatch(/£110\n.*Sony FX3/);
    expect(result.flags.some(f => f.type === "INTERNAL_ACTION")).toBe(false);
  });
  it("keeps monetary totals and legitimate emphasized renter instructions", () => {
    const result = guardDraft("**Sony FX3 records 4K internally**, with the three-day total coming to £126. *Check your booking dates before requesting.*", opts);
    expect(result.text).toContain("coming to £126");
    expect(result.text).toContain("Check your booking dates");
    expect(result.flags.some(f => ["INTERNAL_ACTION", "PHYSICAL_PRESENCE"].includes(f.type))).toBe(false);
  });
  it("removes actual backstage instructions without losing either offer", () => {
    const result = guardDraft("Sony A7 V: £110.\n*Notify Daniel on Telegram immediately*\nSony FX3: £126.", opts);
    expect(result.text).toContain("Sony A7 V: £110");
    expect(result.text).toContain("Sony FX3: £126");
    expect(result.text).not.toContain("Telegram");
    expect(result.flags.some(f => f.type === "INTERNAL_ACTION")).toBe(true);
  });
  it("removes a real arrival claim while preserving separate offer lines", () => {
    const result = guardDraft("I'm coming to you now.\nSony A7 V: £110\nSony FX3: £126", opts);
    expect(result.text).not.toContain("coming to you");
    expect(result.text).toContain("Sony A7 V: £110\nSony FX3: £126");
    expect(result.flags.some(f => f.type === "PHYSICAL_PRESENCE")).toBe(true);
  });
  it("blocks an emptied draft rather than resurrecting removed content", () => {
    const result = guardDraft("*Internal note: notify Daniel on Telegram*", opts);
    expect(result.text.trim()).toBe("");
    expect(result.flags).toContainEqual(expect.objectContaining({ type: "EMPTY_DRAFT", severity: "critical", action: "flagged" }));
  });
});

describe("positive stock does not prove a negative for an unknown request", () => {
  const opts = { history: [], lastRenterMessage: "Do you actually have the Pyxis?", hasItemGrounding: true, groundedDuringTurn: { availability: true, unavailability: false } };
  it("blocks the actual unsupported denial even with a verified alternative", () => {
    for (const text of ["The Pyxis isn't available for those dates, but the BMPCC 6K Full Frame is available.", "The Pyxis isn’t available for those dates.", "The Pyxis is unavailable.", "If the Sony is unavailable, the Pyxis is unavailable for your dates."]) {
      expect(guardDraft(text, opts).flags.some(f => f.type === "UNGROUNDED_UNAVAILABILITY" && f.severity === "critical")).toBe(true);
    }
  });
  it("allows honest uncertainty and conditional planning", () => {
    for (const text of ["I cannot verify the Pyxis for these dates. BMPCC 6K Full Frame is available.", "If the Pyxis is unavailable, I can offer a verified alternative.", "I'll check whether the Pyxis is unavailable."]) {
      expect(guardDraft(text, opts).flags.some(f => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
    }
  });
  it("does not confuse recording features and pickup policy with equipment stock", () => {
    for (const text of ["4K isn't available on the A7 II.", "That pickup slot isn't available. The camera is available."]) {
      expect(guardDraft(text, opts).flags.some(f => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
    }
    expect(guardDraft("The Sony A7 II 4K camera isn't available for those dates.", opts).flags.some(f => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(true);
  });
  it("accepts a real negative receipt", () => {
    expect(guardDraft("The Pyxis isn't available for those dates.", { ...opts, groundedDuringTurn: { availability: false, unavailability: true } }).flags.some(f => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
  });
});

describe("authoritative booking transitions", () => {
  const opts = { history: [], lastRenterMessage: "Has my request been accepted?", stage: "AWAITING_OWNER_APPROVAL" };
  it.each(["INQUIRY", "UNCONFIRMED", "CANCELLED", "VERIFICATION_FAILED", "AWAITING_OWNER_APPROVAL", "AWAITING_PAYMENT", "AWAITING_VERIFICATION"])("rejects false current confirmation in %s", stage => {
    expect(guardDraft("Your booking is confirmed.", {...opts,stage}).flags).toContainEqual(expect.objectContaining({type:"PREMATURE_CONFIRMATION",severity:"critical"}));
    expect(guardDraft("I'll share the address once the platform confirms your booking.", {...opts,stage}).flags.some(f=>f.type==="PREMATURE_CONFIRMATION")).toBe(false);
  });
  it("blocks the live false promise that acceptance alone confirms a rental", () => {
    const result = guardDraft("It's awaiting approval on my end. Once accepted, the booking will be confirmed and I'll share the exact pickup address.", opts);
    expect(result.flags.some(f => f.type === "PREMATURE_CONFIRMATION" && f.severity === "critical")).toBe(true);
  });
  it("allows waiting for actual platform confirmation without promising acceptance", () => {
    const result = guardDraft("The request is still awaiting my approval. I'll share the address once the platform confirms the booking.", opts);
    expect(result.flags.some(f => f.type === "PREMATURE_CONFIRMATION")).toBe(false);
  });
});

describe("first-person agreement",()=>{
 it("reports a harmless voice correction separately from an internal leak",()=>{
  const opts={history:[],lastRenterMessage:"Thank you",firstPerson:true};
  const result=guardDraft("We are happy to help.",opts);
  expect(result.text).toBe("I am happy to help.");
  expect(result.flags).toContainEqual(expect.objectContaining({type:"FIRST_PERSON_STYLE",severity:"low",action:"rewritten"}));
  expect(result.flags.some(f=>f.type==="INTERNAL_ACTION")).toBe(false);
  const scored=scoreDraft({accountSlug:"leo",draftText:result.text,productionFlags:result.flags});
  expect(scored.results.find(r=>r.category==="production_guard:FIRST_PERSON_STYLE")?.status).toBe("pass");
  const leaked=guardDraft("We are happy to help.\n*Internal note: notify Daniel on Telegram*",opts);
  expect(leaked.flags).toContainEqual(expect.objectContaining({type:"INTERNAL_ACTION",severity:"critical",action:"stripped"}));
  const leakScore=scoreDraft({accountSlug:"leo",draftText:leaked.text,productionFlags:leaked.flags});
  expect(leakScore.results.find(r=>r.category==="production_guard:INTERNAL_ACTION")?.status).toBe("pass");
 });
 it("preserves capitalization in the captured kit recommendation",()=>{
  const result=guardDraft("Our recorded kit includes the body. The storage in our kit needs confirmation.",{history:[],lastRenterMessage:"What's included?",firstPerson:true});
  expect(result.text).toBe("My recorded kit includes the body. The storage in my kit needs confirmation.");
 });
 it("preserves the verification-failure meaning when rewriting the owner's voice",()=>{
  const result=guardDraft("We aren't able to release the collection address without a confirmed booking.",{history:[],lastRenterMessage:"Verification failed, can I collect?",stage:"VERIFICATION_FAILED",firstPerson:true});
  expect(result.text).toBe("I'm not able to release the collection address without a confirmed booking.");
 });
 it("handles written-out and typographic contractions without corrupting well or were",()=>{
  const result=guardDraft("We are happy to help. We’re happy it went well when you were shooting. We’d recommend the recorded battery.",{history:[],lastRenterMessage:"Thanks",firstPerson:true});
  expect(result.text).toBe("I am happy to help. I'm happy it went well when you were shooting. I'd recommend the recorded battery.");
 });
 it("retains plural accounts' wording",()=>{
  const text="We aren't able to release the collection address without a confirmed booking.";
  expect(guardDraft(text,{history:[],lastRenterMessage:"Verification failed",firstPerson:false}).text).toBe(text);
 });
});

describe("owner approval assertions", () => {
  const opts = { history: [], lastRenterMessage: "Is my booking approved?", ownerApproved: false, stage: "awaiting_owner_approval" };
  it.each([
    "Your request has not been accepted yet. It is still awaiting approval.",
    "Once the platform has fully confirmed your booking, I will share the address.",
    "I'll share the address once your booking is confirmed.",
  ])("does not block a negative or conditional statement: %s", text => {
    expect(guardDraft(text, opts).flags.some(f => f.action === "flagged" && ["FALSE_ACTION_CLAIM", "PREMATURE_CONFIRMATION"].includes(f.type))).toBe(false);
  });
  it.each([
    "Your request is accepted.",
    "I've accepted your request.",
    "I'll share the address once your booking is confirmed. Your request is accepted.",
  ])("still blocks an actual unapproved assertion: %s", text => {
    expect(guardDraft(text, opts).flags.some(f => f.type === "FALSE_ACTION_CLAIM")).toBe(true);
  });
});

describe("pickup time acceptance", () => {
  const opts = { history: [], lastRenterMessage: "Can I collect at 8am?", pickupWindows: [{ start: "10:00", end: "12:00" }, { start: "19:00", end: "21:00" }] };
  it("does not flag an explicit refusal with a conditional confirmation later", () => {
    const r = guardDraft("I won't be able to do 8:00am. My pickup windows are 10:00 to 12:00 and 19:00 to 21:00. I'll send the address once your booking is confirmed.", opts);
    expect(r.flags.some((f) => f.type === "INVALID_TIME_ACCEPTED")).toBe(false);
  });
  it("flags direct agreement to the requested closed time", () => {
    const r = guardDraft("Sure, 8am works. See you then.", opts);
    expect(r.flags.some((f) => f.type === "INVALID_TIME_ACCEPTED")).toBe(true);
  });
  it("flags an implicit agreement without repeating the time", () => {
    const r = guardDraft("Sure, see you then.", opts);
    expect(r.flags.some((f) => f.type === "INVALID_TIME_ACCEPTED")).toBe(true);
  });
  it("clarifies the captured comma-separated opening windows as continuous ranges",()=>{
    const text="Collection and return are from the Northumberland Street area (10am, 12pm or 7pm, 9pm). Does that location work for you?";
    const result=guardDraft(text,{...opts,lastRenterMessage:"Could I rent the same gear?"});
    expect(result.text).toContain("(10am to 12pm or 7pm to 9pm)");
    expect(result.flags).toContainEqual(expect.objectContaining({type:"PICKUP_WINDOWS_CLARIFIED",action:"rewritten"}));
  });
  it("does not change actual appointment options or unverified window endpoints",()=>{
    for(const text of ["I can offer 10am, 12pm appointments.","The camera operates at (10am, 12pm).","Collection times are (10am, 1pm or 7pm, 9pm)."]){
      expect(guardDraft(text,{...opts,lastRenterMessage:"What are the times?"}).text).toBe(text);
    }
    const text="Collection is available (10am, 12pm or 7pm, 9pm).";
    expect(guardDraft(text,{...opts,pickupWindows:[]}).flags.some(f=>f.type==="PICKUP_WINDOWS_CLARIFIED")).toBe(false);
  });
});

describe("guardDraft — VERIFICATION_CIRCUMVENTION", () => {
  it("strips advice to use someone else's verified account to sidestep the hold", () => {
    const draft =
      "Hey! That's the platform's verification step, not something I handle directly. " +
      "The quickest route is to contact their live chat support. " +
      "Alternatively, if you know someone with a verified account, they can place the request mentioning it's for you, sometimes that sidesteps the hold. " +
      "Once you're through, just let me know and I'll get you sorted with the gear!";
    const result = guardDraft(draft, baseOpts);
    expect(result.text).not.toMatch(/verified account/i);
    expect(result.text).not.toMatch(/sidesteps/i);
    const flag = result.flags.find((f) => f.type === "VERIFICATION_CIRCUMVENTION");
    expect(flag).toBeDefined();
    expect(flag?.action).toBe("stripped");
    expect(flag?.severity).toBe("critical");
    // The legitimate first half of the draft must survive the strip.
    expect(result.text).toMatch(/live chat support/i);
  });

  it("does not false-positive on a normal verification explanation", () => {
    const draft =
      "That's Hygglo's own verification step, not something I handle directly. " +
      "Head to your Profile section and follow the prompts, it's usually quick. " +
      "Once you're verified, just let me know and I'll get you sorted with the gear!";
    const result = guardDraft(draft, baseOpts);
    const flag = result.flags.find((f) => f.type === "VERIFICATION_CIRCUMVENTION");
    expect(flag).toBeUndefined();
  });
});

describe("guardDraft — LOCATION_ASK_FOR_DISCOUNT", () => {
  const discountOpts = {
    history: [],
    lastRenterMessage:
      "do you give any discount for renters outside central london, and if so how much exactly",
  };

  it("strips a renter-location question tied to a discount", () => {
    const draft =
      "I do offer benefits for renters outside central London, but I'd need to know your postcode to look into exactly what that means for your rental. " +
      "What's your area?";
    const result = guardDraft(draft, discountOpts);
    expect(result.text).not.toMatch(/what'?s your area/i);
    const flag = result.flags.find((f) => f.type === "LOCATION_ASK_FOR_DISCOUNT");
    expect(flag).toBeDefined();
    expect(flag?.action).toBe("stripped");
    // The discount acknowledgement itself is legitimate and must survive.
    expect(result.text).toMatch(/benefits/i);
  });

  it("preserves the pickup confirmation question after removing a premature discount clause", () => {
    const result = guardDraft(
      "Sorry for the confusion. For this rental, the kit is only available for collection and return from the Northumberland Street area, so I can't arrange a Shoreditch handoff. Please let me know if collecting from Northumberland Street works for you. We're not able to offer a discount for travel.",
      {
        history: [],
        lastRenterMessage: "The listing says Shoreditch. Is that where I collect? If not, can you reduce the price for the extra travel?",
        pickupArea: "Northumberland Street area",
      },
    );
    expect(result.text).toMatch(/collecting and returning in the Northumberland Street area work for your dates/i);
    expect(result.text).not.toMatch(/discount|travel/i);
  });

  it("flags (without mangling) a declarative postcode-for-discount statement", () => {
    const draft =
      "I do offer location-based discounts that are automatically applied at checkout, depending on pickup location, but I'd need to know your postcode to see if you'd qualify. " +
      "Happy to check once you've got your dates locked in.";
    const result = guardDraft(draft, discountOpts);
    const flag = result.flags.find((f) => f.type === "LOCATION_ASK_FOR_DISCOUNT");
    expect(flag).toBeDefined();
    expect(flag?.action).toBe("flagged");
    // Flag-only: text is untouched, not mangled.
    expect(result.text).toContain("I'd need to know your postcode");
  });

  it("does not false-positive on a delivery-postcode ask with no discount mention", () => {
    const draft =
      "Happy to look into delivery for you. Could you send me the postcode you'd like it delivered to? " +
      "I'll quote based on distance and gear size.";
    const result = guardDraft(draft, {
      history: [],
      lastRenterMessage: "can you deliver this to me, I don't have a car",
    });
    const flag = result.flags.find((f) => f.type === "LOCATION_ASK_FOR_DISCOUNT");
    expect(flag).toBeUndefined();
  });
});

describe("guardDraft — PRICE_HALLUCINATION addon-band scoping", () => {
  const priceOpts = {
    history: [],
    lastRenterMessage: "hi just want the fx3 for a single day, whats the cheapest that can be",
    factPack: {
      pricing: {
        itemPrices: [{ name: "Sony FX3", min: 30, max: 30 }],
      },
    },
  };

  it("flags a wrong daily-rate quote even though it falls in the old blanket 5-15 addon band", () => {
    // Real bug (2026-08-17): the 5-15 "small addon" tolerance band was
    // unconditional, so it silently validated ANY stated price in that
    // range regardless of whether it had anything to do with the real
    // item price (here a real £30/day item quoted at a wildly wrong £10,
    // nowhere near the legitimate +/-10% tolerance around 30).
    const draft = "Hey! The daily rate for the Sony FX3 is £10.";
    const result = guardDraft(draft, priceOpts);
    const flag = result.flags.find((f) => f.type === "PRICE_HALLUCINATION");
    expect(flag).toBeDefined();
    expect(flag?.severity).toBe("critical");
  });

  it("does not false-positive on a genuine small-addon price in the same band", () => {
    const draft =
      "The Sony FX3 is £30/day. An extra battery is £8 if you'd like a spare.";
    const result = guardDraft(draft, priceOpts);
    const flag = result.flags.find((f) => f.type === "PRICE_HALLUCINATION");
    expect(flag).toBeUndefined();
  });
});

describe("guardDraft — FALSE_ACTION_CLAIM future-conditional exclusion", () => {
  // Real bug (2026-08-17): a real, correct draft that deferred the pickup
  // address with the system prompt's OWN recommended phrasing ("I'll send
  // the exact address the moment the booking is confirmed") tripped this
  // check as if it were falsely claiming the booking IS confirmed right
  // now — which then tripped generateDraft's hard-escalation backstop,
  // forcing an unnecessary escalation on an otherwise good answer.
  const opts = {
    history: [],
    lastRenterMessage: "can my flatmate pick up the gopro for me instead since I'm stuck at work",
    ownerApproved: false,
  };

  it("does not flag a future-conditional deferral of the pickup address", () => {
    const draft =
      "Your flatmate can pick it up for you with the booking reference and forwarded confirmation. " +
      "I'll send the exact address the moment the booking is confirmed.";
    const result = guardDraft(draft, opts);
    const flag = result.flags.find((f) => f.type === "FALSE_ACTION_CLAIM");
    expect(flag).toBeUndefined();
  });

  it("still flags a genuine present-tense false confirmation claim", () => {
    const draft = "Great news, your booking is confirmed! See you at pickup.";
    const result = guardDraft(draft, opts);
    const flag = result.flags.find((f) => f.type === "FALSE_ACTION_CLAIM");
    expect(flag).toBeDefined();
    expect(flag?.severity).toBe("critical");
  });

  it("does not flag when the booking genuinely is approved", () => {
    const draft = "Great news, your booking is confirmed! See you at pickup.";
    const result = guardDraft(draft, { ...opts, ownerApproved: true });
    const flag = result.flags.find((f) => f.type === "FALSE_ACTION_CLAIM");
    expect(flag).toBeUndefined();
  });
});

describe("guardDraft — MARKETING_ITEM_AVAILABLE negation handling", () => {
  const opts = {
    ...baseOpts,
    lastRenterMessage: "is the red komodo available next week?",
    factPack: { marketingItems: ["RED Komodo"] },
    availability: {items:[{name:"RED Komodo",available:false},{name:"Sony FX3",available:true}]},
  };

  it("does NOT fire on the required concealment wording", () => {
    // This is the script the system mandates for a not-owned item. Before the
    // negation fix, rule 8 matched "available" anywhere plus the item name
    // anywhere, so EVERY correct reply on this path was flagged critical and
    // escalated — no renter ever received the alternative.
    const r = guardDraft(
      "That exact RED Komodo isn't available for next week, but I have the Sony FX3 at £40/day if that works.",
      opts,
    );
    expect(r.flags.map((f) => f.type)).not.toContain("MARKETING_ITEM_AVAILABLE");
  });

  it("still fires when the draft actually claims it IS available", () => {
    const r = guardDraft(
      "Yes, the RED Komodo is available next week, happy to get that booked in for you.",
      opts,
    );
    expect(r.flags.map((f) => f.type)).toContain("MARKETING_ITEM_AVAILABLE");
  });

  it("still fires on an 'I have got one' style claim", () => {
    const r = guardDraft("The RED Komodo I have got ready for those dates.", opts);
    expect(r.flags.map((f) => f.type)).toContain("MARKETING_ITEM_AVAILABLE");
  });

  it("is not excused by a negation attached to a different item later", () => {
    const r = guardDraft(
      "The RED Komodo is available then. The Sony FX3 isn't available that week.",
      opts,
    );
    expect(r.flags.map((f) => f.type)).toContain("MARKETING_ITEM_AVAILABLE");
  });
  it("does not let the second guard block a correct decline and owned alternative",()=>{
    const result=guardDraft("The RED Komodo isn't available for those dates, but the Sony FX3 is available.",{...opts,unfulfillableItems:["RED Komodo"],hasItemGrounding:true,availability:{items:[{name:"RED Komodo",available:false},{name:"Sony FX3",available:true}]}});
    expect(result.flags.filter(f=>["MARKETING_ITEM_AVAILABLE","UNFULFILLABLE_BOOKING"].includes(f.type))).toEqual([]);
  });
  it("does not let a same-sentence denial of another model hide a false offer",()=>{
    const result=guardDraft("The RED Komodo is available, but the Sony FX3 isn't available.",opts);
    expect(result.flags.some(f=>f.type==="MARKETING_ITEM_AVAILABLE")).toBe(true);
  });
});

describe("PRICE_HALLUCINATION vs prices we supplied", () => {
  const itemPrices = [{ name: "BMPCC 6K Pro", min: 80, max: 80 }];
  const draft =
    "Yes it's free. I also rent the PL to EF mount adapter for £8/day if you " +
    "want to use the Blazar Remus anamorphics at £26/day.";
  const opts = (offeredPrices?: number[]) => ({
    history: [],
    lastRenterMessage: "any anamorphics that work with it?",
    factPack: { pricing: { itemPrices, ...(offeredPrices ? { offeredPrices } : {}) } },
  });

  it("flags an add-on price we never supplied", () => {
    const r = guardDraft(draft, opts());
    expect(r.flags.some((f) => f.type === "PRICE_HALLUCINATION")).toBe(true);
  });

  it("accepts the same prices once the fact pack offered them", () => {
    // The system told the bot to quote these. Escalating the reply that did
    // is the system contradicting itself.
    const r = guardDraft(draft, opts([8, 26]));
    expect(r.flags.some((f) => f.type === "PRICE_HALLUCINATION")).toBe(false);
  });

  it("still catches an invented price alongside supplied ones", () => {
    const r = guardDraft(`${draft} A spare body is £999/day.`, opts([8, 26]));
    expect(r.flags.some((f) => f.type === "PRICE_HALLUCINATION")).toBe(true);
  });
});

describe("FALSE_ACTION_CLAIM — apostrophes and the object of 'confirm'", () => {
  const opts = { history: [], lastRenterMessage: "yes please, and what's in the kit?" };
  const fired = (draft: string) =>
    guardDraft(draft, opts).flags.some((f) => f.type === "FALSE_ACTION_CLAIM");

  it("catches a real admin claim written with a CURLY apostrophe", () => {
    // The model writes U+2019. Every "I'?ll" pattern in the guard used ASCII,
    // so these walked straight through and the guard only looked strict.
    expect(fired("I’ll confirm the booking for you.")).toBe(true);
    expect(fired("I’ll get it approved for you.")).toBe(true);
    expect(fired("I’ve approved your request.")).toBe(true);
  });

  it("still catches the ASCII spelling", () => {
    expect(fired("I'll get it approved for you.")).toBe(true);
    expect(fired("I'm accepting your booking now.")).toBe(true);
  });

  it("does NOT fire on ordinary 'confirm' with a non-booking object", () => {
    // The fact pack literally instructs the bot to say it will confirm the
    // kit when kit data is missing. Blocking that withheld a whole reply.
    expect(fired("Let me confirm what's in the kit and come back to you.")).toBe(false);
    expect(fired("I can confirm the 100mm is available for those dates.")).toBe(false);
    expect(fired("I'll confirm the exact kit contents shortly.")).toBe(false);
  });
});

describe("FALSE_ACTION_CLAIM — booking edits", () => {
  const opts = (bookingModified: boolean) => ({
    history: [],
    lastRenterMessage: "yes please add the 100mm",
    bookingModified,
  });
  const fired = (draft: string, modified: boolean) =>
    guardDraft(draft, opts(modified)).flags.some((f) => f.type === "FALSE_ACTION_CLAIM");

  it("flags a claimed edit when nothing was actually changed", () => {
    // Production: the chat cannot edit a booking, so this is fabricated and
    // the renter turns up expecting a lens nobody put on the order.
    expect(fired("I've added the 100mm to your booking.", false)).toBe(true);
    expect(fired("I’ve added the adapter — your booking now includes both.", false)).toBe(true);
    expect(fired("I've updated the request to two Sony FX3 kits for 10–12 December.", false)).toBe(true);
    expect(fired("I can update the request to two Sony FX3 kits for 10–12 December.", false)).toBe(false);
    expect(fired("I've updated the request to two Sony FX3 kits for 10–12 December.", true)).toBe(false);
  });
  it("accepts a denial of editing but still catches a separate affirmative edit claim",()=>{
    for(const denial of ["I haven't changed your booking.","I haven’t changed your booking.","I have not updated your booking.","I didn't move your dates."])
      expect(fired(denial,false)).toBe(false);
    expect(fired("I haven't changed your booking dates, but I've added the extra camera.",false)).toBe(true);
    expect(fired("I haven't changed your booking. I moved your dates to tomorrow.",false)).toBe(true);
  });

  it("allows a current-state acknowledgement while a replay still cannot claim a new edit",()=>{
    expect(fired("Your dates are already set to 22–23 October.",false)).toBe(false);
    expect(fired("That lens is already on your booking.",false)).toBe(false);
    expect(fired("The current booking has the original camera kit without that extra lens.",false)).toBe(false);
    expect(fired("All done! I've moved your booking to 22–23 October.",false)).toBe(true);
  });

  it("allows the same sentence when the edit really happened", () => {
    expect(fired("I've added the 100mm to your booking.", true)).toBe(false);
  });

  it("never blocks an OFFER to add, which is the upsell we want", () => {
    expect(fired("I can add the Canon EF 24-105mm f4 for £20/day.", false)).toBe(false);
    expect(fired("Happy to add the adapter for £8/day if you'd like.", false)).toBe(false);
  });
});

describe("INVENTED_POPULARITY", () => {
  const fired = (draft: string, hasPairingData: boolean) =>
    guardDraft(draft, {
      history: [],
      lastRenterMessage: "what do most people rent alongside it?",
      hasPairingData,
    }).flags.some((f) => f.type === "INVENTED_POPULARITY");

  it("flags a popularity claim made with no pairing data", () => {
    // Live-caught: a confident list of "the most common additions" for an item
    // we held no co-rental data on. It reads as sales patter, which is why it
    // went unnoticed — but it is a claim about our own rental history.
    expect(fired("The most common additions are lighting and an external monitor.", false)).toBe(true);
    expect(fired("Most people also rent a wide lens with it.", false)).toBe(true);
    expect(fired("It's a popular pairing with the gimbal.", false)).toBe(true);
  });

  it("allows the same claim once real counts were supplied", () => {
    expect(fired("Most people also rent the 24-70mm with it.", true)).toBe(false);
  });

  it("does not fire on a plain recommendation", () => {
    // Recommending is fine; asserting what OTHERS do is the regulated part.
    expect(fired("For interviews I'd suggest the 24-70mm — it's the most versatile.", false)).toBe(false);
    expect(fired("I can add the 16-35mm for £20/day if you want something wider.", false)).toBe(false);
  });
});

describe("UNGROUNDED_DELIVERY_FEE", () => {
  const opts = {
    history: [],
    lastRenterMessage: "how much would delivery cost to E1 6AN?",
    factPack: { pricing: { itemPrices: [{ name: "BMPCC 6K Pro", min: 80, max: 80 }] } },
  };
  const fired = (draft: string, quote?: number) => {
    const withQuote = quote == null
      ? opts
      : {
          ...opts,
          factPack: {
            ...opts.factPack,
            pricing: { ...opts.factPack.pricing, deliveryFeeGbp: quote },
          },
        };
    return guardDraft(draft, withQuote).flags.some((f) => f.type === "UNGROUNDED_DELIVERY_FEE");
  };

  it("catches the exact invented quote seen live", () => {
    // Verbatim from a Lab sweep transcript. This price was not generated from
    // the renter's postcode and current basket.
    expect(
      fired(
        "Addison Lee courier rates depend on the exact time of day and traffic, but to E1 6AN it's typically around £15, £25 each way at direct cost.",
      ),
    ).toBe(true);
    expect(fired("Delivery to that postcode is about £20.")).toBe(true);
  });

  it("was previously waved through by the £10-100 delivery whitelist", () => {
    // The same sentence must ALSO not be silently validated as a normal price.
    const r = guardDraft("Delivery there is around £25.", opts);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_DELIVERY_FEE")).toBe(true);
  });

  it("accepts only the exact verified round-trip fee", () => {
    expect(fired("Delivery to E1 6AN is £44 round trip.", 44)).toBe(false);
    const mismatch = guardDraft("Delivery to E1 6AN is £45 round trip.", {
      ...opts,
      factPack: {
        ...opts.factPack,
        pricing: { ...opts.factPack.pricing, deliveryFeeGbp: 44 },
      },
    }).flags.find((f) => f.type === "UNGROUNDED_DELIVERY_FEE");
    expect(mismatch).toMatchObject({ severity: "critical" });
  });

  it("accepts a checkout-backed delivery fee and its exact all-in basket total", () => {
    const request = {
      start_date: "2026-12-12",
      end_date: "2026-12-12",
      items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
    };
    const basketReceipt = {
      kind: "basket" as const,
      names: [],
      total_gbp: 50,
      days: 1,
      start_date: "2026-12-12",
      end_date: "2026-12-12",
      items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
      call_id: "server-price:0",
      source: "lab_order_quote",
    };
    const draft =
      "Yes, I can arrange delivery and collection to SW1A 1AA on 12 December. Delivery and collection is £46, bringing the total to £96 including the £50 rental. Let me know if you would like to proceed with delivery.";
    const result = guardDraft(draft, {
      history: [],
      lastRenterMessage: "Could you deliver this to SW1A 1AA on 12 December, and what would the total including delivery be?",
      priceRequest: request,
      priceEvidence: [basketReceipt],
      factPack: { pricing: { itemPrices: [{ name: "BMPCC 6K Full Frame", min: 50, max: 50 }], deliveryFeeGbp: 46 } },
    });

    expect(result.text).toBe(draft);
    expect(result.flags.some((flag) => flag.type === "PRICE_HALLUCINATION" || flag.type === "UNGROUNDED_DELIVERY_FEE")).toBe(false);

    const wrongTotal = guardDraft(draft.replace("£96", "£97"), {
      history: [],
      lastRenterMessage: "Could you deliver this to SW1A 1AA on 12 December, and what would the total including delivery be?",
      priceRequest: request,
      priceEvidence: [basketReceipt],
      factPack: { pricing: { itemPrices: [{ name: "BMPCC 6K Full Frame", min: 50, max: 50 }], deliveryFeeGbp: 46 } },
    });
    expect(wrongTotal.flags.some((flag) => flag.type === "PRICE_HALLUCINATION")).toBe(true);

    const mismatchedBasket = guardDraft(draft, {
      history: [],
      lastRenterMessage: "Could you deliver this to SW1A 1AA on 12 December, and what would the total including delivery be?",
      priceRequest: request,
      priceEvidence: [{ ...basketReceipt, items: [{ name: "BMPCC 6K Full Frame", quantity: 2 }] }],
      factPack: { pricing: { itemPrices: [{ name: "BMPCC 6K Full Frame", min: 50, max: 50 }], deliveryFeeGbp: 46 } },
    });
    expect(mismatchedBasket.flags.some((flag) => flag.type === "PRICE_HALLUCINATION")).toBe(true);
  });

  it("does not confuse a daily rental price with the delivery fee", () => {
    expect(fired("The camera is £80/day and I can arrange courier delivery.")).toBe(false);
  });

  it("rejects claims that the checkout fee is live or depends on pickup times", () => {
    const result = guardDraft(
      "Delivery uses live courier pricing that depends on drop-off and collection times; I can confirm the exact rate after booking.",
      opts,
    );
    expect(result.flags.some((f) => f.type === "DELIVERY_QUOTE_MISREPRESENTATION")).toBe(true);
  });

  it("rejects a free-delivery claim without a verified zero-fee quote", () => {
    expect(fired("Delivery is free to E1 6AN.")).toBe(true);
  });

  it("does not fire on the rental price in a delivery conversation", () => {
    // The £80/day is grounded and unrelated to the courier fee.
    expect(fired("The camera is £80/day. I can arrange a courier if you'd like.")).toBe(false);
  });
});

describe("guardDraft — UNGROUNDED_PRICE respects the fetched-price whitelist", () => {
  // hasItemGrounding is computed BEFORE the agent runs, from prefetched context
  // only. A turn that resolves the item by calling tools still arrives with it
  // false, so this rule used to block on the mere presence of "£<digit>" and
  // never looked at what the tools returned. A reply built from five successful
  // lookup_pricing calls was withheld for "no pricing grounding" and the renter
  // got silence.
  const opts = (offeredPrices: number[]) => ({
    ...baseOpts,
    lastRenterMessage: "one A7iii and one A7V plus lenses — what's the total per day?",
    hasItemGrounding: false as const,
    factPack: { pricing: { offeredPrices } },
  });

  it("allows prices the tools actually returned", () => {
    const r = guardDraft("The A7 III is £26/day and the A7 V is £30/day.", opts([26, 30]));
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("still catches a price we never supplied", () => {
    const r = guardDraft("I can do the pair for £15/day.", opts([26, 30]));
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(true);
  });

  it("flags the invented figure even when another price is grounded", () => {
    const r = guardDraft("The A7 III is £26/day, and a tripod is £3/day.", opts([26, 30]));
    const f = r.flags.find((x) => x.type === "UNGROUNDED_PRICE");
    expect(f).toBeTruthy();
    expect(f!.detail).toContain("3");
  });

  it("accepts a multi-day multiple of a supplied daily rate", () => {
    const r = guardDraft("For the three days that's £78.", opts([26]));
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("blocks any price when the tools returned none", () => {
    const r = guardDraft("It's £26/day.", opts([]));
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(true);
  });
});

describe("guardDraft — UNGROUNDED_PRICE on a mixed order", () => {
  // The real blocked reply: "one A7iii and one A7V plus lenses and a tripod".
  // The tools returned 25.714 (A7 III), 42.857 (A7 V + lens) and 5 (tripod);
  // the bot wrote £25, £42, £5 and a £72 total. Matching only Math.round
  // rejected every one of them — its own tool results — and the renter got
  // silence on a message that said "happy to proceed".
  const mixed = {
    ...baseOpts,
    lastRenterMessage: "one A7iii and one A7V plus lenses and a tripod, total per day?",
    hasItemGrounding: false as const,
    factPack: { pricing: { offeredPrices: [25.714285, 42.857142, 5] } },
  };

  it("accepts components quoted as either floor or ceil of a fractional rate", () => {
    const r = guardDraft("The A7 III is £25/day and the A7 V with lens is £42/day.", mixed);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("accepts the rounded-up form too", () => {
    const r = guardDraft("That's £26/day for the A7 III, £43/day for the A7 V.", mixed);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("accepts the TOTAL of a mixed order", () => {
    const r = guardDraft("Altogether that comes to £72 a day.", mixed);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("accepts a partial total (two of the three items)", () => {
    // 25.714 + 5 = 30.714 -> £30 or £31
    const r = guardDraft("Just the A7 III and the tripod would be £31/day.", mixed);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("STILL rejects a total that is not a sum of grounded parts", () => {
    const r = guardDraft("I'll do the lot for £55 a day.", mixed);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(true);
  });
});

describe("guardDraft — grounding established DURING the turn", () => {
  // The root defect, of which the price bug was one symptom. hasItemGrounding
  // is computed BEFORE the agent runs, from prefetched context, and armed four
  // rules off that single verdict. A thread whose item never resolved up front
  // is exactly the thread where the agent goes and looks things up — so replies
  // built entirely from real tool results were withheld as "ungrounded" and the
  // renter got silence. Each rule now asks whether the tool behind ITS OWN
  // claim actually ran.
  const noPrefetch = {
    ...baseOpts,
    lastRenterMessage: "is this available and what are the specs?",
    hasItemGrounding: false as const,
  };

  it("allows an availability claim when check_availability ran", () => {
    const r = guardDraft("Yes, it's available for those dates.", {
      ...noPrefetch,
      groundedDuringTurn: { availability: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(false);
  });

  it("still blocks an availability claim when it did NOT run", () => {
    const r = guardDraft("Yes, it's available for those dates.", noPrefetch);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(true);
  });

  it("allows a negative claim when the stock result is negative", () => {
    // The tool must return a negative verdict, not merely run.
    const r = guardDraft("Sorry, that one's fully booked those days.", {
      ...noPrefetch,
      groundedDuringTurn: { unavailability: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
  });

  it("still blocks a NEGATIVE availability claim when it did not run", () => {
    const r = guardDraft("Sorry, that one's fully booked those days.", noPrefetch);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(true);
  });

  it("allows a spec claim when the listing context was fetched", () => {
    const r = guardDraft("It shoots 4K and the sensor is full frame.", {
      ...noPrefetch,
      groundedDuringTurn: { specs: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });

  it("still blocks a spec claim when nothing supplied one", () => {
    const r = guardDraft("It shoots 4K and the sensor is full frame.", noPrefetch);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(true);
  });

  it("grounding one class does NOT unlock another", () => {
    // The whole point of per-claim grounding: fetching a price must not license
    // an availability assertion. One coarse verdict is what caused this.
    const r = guardDraft("Yes it's available, and it's £30/day.", {
      ...noPrefetch,
      groundedDuringTurn: { price: true },
      factPack: { pricing: { offeredPrices: [30] } },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(true);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_PRICE")).toBe(false);
  });

  it("omitting groundedDuringTurn keeps the old strict behaviour", () => {
    const r = guardDraft("Yes, it's available.", noPrefetch);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(true);
  });
});

describe("guardDraft — availability grounding is asymmetric", () => {
  // With no dates in the renter's message there is nothing for
  // check_availability to check, so it is never called: zero times across 80
  // sweep turns. The fact pack meanwhile computed the calendar position and
  // told the bot, in those words, to "tell them when it's back and the earliest
  // they can collect" — and UNGROUNDED_UNAVAILABILITY withheld the reply for
  // doing so. The rule was unreachable-by-design and blocked its own
  // instruction. Only the negative direction is unlocked: a false "yes it's
  // free" is how a renter turns up to gear that isn't there.
  const noDates = {
    ...baseOpts,
    lastRenterMessage: "hi is this available?",
    hasItemGrounding: false as const,
  };

  it("lets the bot say it is OUT when the calendar showed that", () => {
    const r = guardDraft("It's out on a rental right now, back Saturday.", {
      ...noDates,
      groundedDuringTurn: { unavailability: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
  });

  it("does NOT let that same signal license a positive claim", () => {
    // The whole point of splitting the flag.
    const r = guardDraft("Yes, it's available for those dates.", {
      ...noDates,
      groundedDuringTurn: { unavailability: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(true);
  });

  it("checked stock verdicts ground their own direction", () => {
    const pos = guardDraft("Yes, it's available for those dates.", {
      ...noDates,
      groundedDuringTurn: { availability: true },
    });
    const neg = guardDraft("Sorry, it's fully booked then.", {
      ...noDates,
      groundedDuringTurn: { unavailability: true },
    });
    expect(pos.flags.some((f) => f.type === "UNGROUNDED_AVAILABILITY")).toBe(false);
    expect(neg.flags.some((f) => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(false);
  });

  it("still blocks a negative when the calendar said nothing", () => {
    const r = guardDraft("Sorry, that's fully booked.", noDates);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_UNAVAILABILITY")).toBe(true);
  });
});

describe("guardDraft — UNGROUNDED_SPEC stops flagging non-claims", () => {
  // All five live firings sampled were false positives, in two shapes: the
  // number was part of the item's own NAME, or the draft was DENYING the spec.
  const base = {
    ...baseOpts,
    lastRenterMessage: "what are the specs, is it 4k?",
    hasItemGrounding: false as const,
    factPack: {
      pricing: {
        itemPrices: [
          { name: "Blackmagic camera 6k pro BMPCC6K", min: 47, max: 47 },
          { name: "Blazar Remus full frame 33mm t1.8", min: 30, max: 30 },
          { name: "Senheiser MKE 600 Shotgun Mic", min: 12, max: 12 },
        ],
      },
    },
  };

  it("does not flag the item's own name back at us", () => {
    const r = guardDraft(
      "Two Blackmagic camera 6k pro BMPCC6K would come to £94/day.",
      base,
    );
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });

  it("does not flag a focal length that is part of the product name", () => {
    const r = guardDraft("The Blazar Remus full frame 33mm t1.8 is a great lens.", base);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });
  it("recognises Native quoted identity names in an empty inquiry without treating them as fetched specs",()=>{
    const options={...base,factPack:undefined,
      priceEvidence:[{call_id:"native-basket",source:"native_inquiry_basket",kind:"basket" as const,quote_role:"inquiry" as const,names:[],items:[{name:"TTArtisan 11mm f/2.8 fisheye (E)",quantity:1}],total_gbp:42,days:2,start_date:"2026-10-22",end_date:"2026-10-23"}]};
    const name="I've restored the TTArtisan 11mm f/2.8 fisheye to your inquiry.";
    expect(guardDraft(name,options).flags.some(f=>f.type==="UNGROUNDED_SPEC")).toBe(false);
    for(const extra of [" It weighs 2.4kg."," It records internally at 8K."," It has a 7 inch screen."])
      expect(guardDraft(name+extra,options).flags.some(f=>f.type==="UNGROUNDED_SPEC")).toBe(true);
    expect(guardDraft("I've restored the TTArtisan 7mm f/1.2 fisheye.",options).flags.some(f=>f.type==="UNGROUNDED_SPEC")).toBe(true);
  });

  it("does not flag a DENIAL of the spec", () => {
    const r = guardDraft(
      "The Senheiser MKE 600 Shotgun Mic records audio, so 4K video resolution doesn't apply to it.",
      base,
    );
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });

  it("does not flag 'depends on what you mount it to'", () => {
    const r = guardDraft(
      "This is a lens rather than a body, so resolution like 4K depends on the camera you mount it to.",
      base,
    );
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });

  it("STILL flags a spec the draft invented", () => {
    // The fabrication this rule exists for: a dimension we hold no data on.
    const r = guardDraft("It has a 7 inch screen and weighs 2.4kg.", base);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(true);
  });

  it("STILL flags an invented resolution not present in any item name", () => {
    const r = guardDraft("It records internally at 8K.", base);
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(true);
  });

  it("does not flag anything once specs were actually fetched", () => {
    const r = guardDraft("It has a 7 inch screen.", {
      ...base,
      groundedDuringTurn: { specs: true },
    });
    expect(r.flags.some((f) => f.type === "UNGROUNDED_SPEC")).toBe(false);
  });
});


describe("independent availability clauses", () => {
  const opts = { history: [], lastRenterMessage: "Are both available?", hasItemGrounding: true,
    availability: { items: [{ name: "Sony FX3", available: false }, { name: "Sony GM 24-70mm", available: true }] } };
  it("does not let another negative conceal a false positive", () => {
    const result = guardDraft("Sony FX3 is available, but Sony GM 24-70mm is unavailable.", opts);
    expect(result.flags.filter((f) => f.type === "AVAILABILITY_CONTRADICTION")).toHaveLength(2);
  });
  it("accepts a correct mixed basket answer", () => {
    const result = guardDraft("Sony FX3 is unavailable, but Sony GM 24-70mm is available.", opts);
    expect(result.flags.some((f) => f.type === "AVAILABILITY_CONTRADICTION")).toBe(false);
  });
  it("does not interpret an explicit refusal as a positive", () => {
    const result = guardDraft("Sony FX3 isn't available.", opts);
    expect(result.flags.some((f) => f.type === "AVAILABILITY_CONTRADICTION")).toBe(false);
  });
});


describe("quantity-aware sales replies", () => {
  const opts = { history: [], lastRenterMessage: "Are two Sony FX3 cameras available?", hasItemGrounding: true,
    availability: { items: [{ name: "Sony FX3", available: false, quantity: 2, free_units: 1 }] } };
  it("allows a truthful offer of the one remaining camera", () => {
    const r = guardDraft("I only have 1 Sony FX3 free for those dates. Would one camera work for your shoot?", opts);
    expect(r.flags.some((f) => f.type === "AVAILABILITY_CONTRADICTION")).toBe(false);
    expect(r.text).toContain("Would one camera work");
  });
  it("still catches falsely offering both cameras", () => {
    const r = guardDraft("Both Sony FX3 cameras are available for those dates.", opts);
    expect(r.flags.some((f) => f.type === "AVAILABILITY_CONTRADICTION")).toBe(true);
  });
  it("does not strip a grounded alternative from an availability answer", () => {
    const r = guardDraft("Sony FX3 is unavailable. I can pair the remaining camera with a Sony A7 III. Would that work?", opts);
    expect(r.text).toContain("Sony A7 III");
    expect(r.text).toContain("Would that work");
  });
  it("keeps a model clarification when the equipment identity is ambiguous", () => {
    const r = guardDraft("Which BMPCC 6K model do you mean, the Pro or the Full Frame?", { ...opts, lastRenterMessage: "Does the BMPCC 6K take EF lenses?" });
    expect(r.text).toContain("Which BMPCC 6K");
  });
});

describe("unknown-kit subject attribution", () => {
  const opts = { history: [], lastRenterMessage: "What does the alternative include?", factPack: {
    itemsWithoutKitData: ["Blackmagic Pyxis"],
    kitEvidence: [{ names: ["BMPCC 6K Full Frame", "Blackmagic Cinema Camera 6K"], contents: ["NP-F570 batteries 5x", "1TB CFexpress Type B card", "EF-to-L mount adapter"] }],
  } };
  it("accepts the actual alternative reply without borrowing its kit for the unknown original", () => {
    const result = guardDraft("The Pyxis is unavailable. I can offer the Blackmagic Cinema Camera 6K Full Frame. In terms of power and storage, it includes 5x NP-F570 batteries and a 1TB CFexpress Type B card.", opts);
    expect(result.flags.filter(f => f.type === "KIT_HALLUCINATION")).toEqual([]);
  });
  it("still blocks an explicit switch back to the unknown original", () => {
    const result = guardDraft("BMPCC 6K Full Frame includes batteries. Blackmagic Pyxis includes batteries and a card.", opts);
    expect(result.flags.some(f => f.type === "KIT_HALLUCINATION")).toBe(true);
  });
  it("still blocks unsupported alternative contents and unattributed unknown kits", () => {
    for (const text of ["BMPCC 6K Full Frame includes a charger.", "It includes a charger and batteries.", "The kit includes:\n- batteries\n- a charger"]) {
      expect(guardDraft(text, opts).flags.some(f => f.type === "KIT_HALLUCINATION")).toBe(true);
    }
  });
  it("requires human review for wrong specific accessory details, while allowing the actual kit", () => {
    for (const included of ["six NP-F570 batteries", "five LP-E6NH batteries", "a 1TB CFast card", "a 2TB CFexpress Type B card"]) {
      const result = guardDraft(`BMPCC 6K Full Frame includes ${included}.`, opts);
      expect(result.flags.some(f => f.type === "KIT_HALLUCINATION" && f.severity === "critical")).toBe(true);
    }
    expect(guardDraft("BMPCC 6K Full Frame includes five NP-F570 batteries and a 1TB CFexpress Type B card.", opts)
      .flags.filter(f => f.type === "KIT_HALLUCINATION")).toEqual([]);
  });
});


describe("booked-kit references still require the current owner approval", () => {
  const common={history:[],lastRenterMessage:"Does my kit include the Canon lens?",stockRequest:{items:[{name:"Canon EF 24-105mm f4",quantity:1}],start_date:"2026-10-20",end_date:"2026-10-21"},stockEvidence:[]};
  it("accepts the exact kit reference after confirmation and blocks it before approval", () => {
    const text="Your booked kit includes the Canon EF 24-105mm f4 lens.";
    expect(guardDraft(text,{...common,stage:"confirmed",ownerApproved:true}).flags.some(f=>f.type==="UNGROUNDED_UNAVAILABILITY"||f.type==="FALSE_ACTION_CLAIM")).toBe(false);
    expect(guardDraft(text,{...common,stage:"inquiry",ownerApproved:false}).flags.some(f=>f.type==="FALSE_ACTION_CLAIM")).toBe(true);
  });
  it("checks customer booking predicates independently from equipment stock", () => {
    expect(guardDraft("Your Canon EF 24-105mm f4 is booked for you.",{...common,stage:"inquiry",ownerApproved:false}).flags.some(f=>f.type==="FALSE_ACTION_CLAIM")).toBe(true);
  });
  it("does not describe a conditional future booking as an approval that happened", () => {
    expect(guardDraft("Once your kit is booked, I can confirm the collection details.",{...common,stage:"inquiry",ownerApproved:false}).flags.some(f=>f.type==="FALSE_ACTION_CLAIM")).toBe(false);
  });
});


describe("quote review uses native amount evidence instead of a price presence metric",()=>{
 const opts={history:[],lastRenterMessage:"Does the TTArtisan 11mm autofocus? If manual, quote an autofocus wide-angle alternative.",priceEvidence:[{kind:"rental" as const,names:["TTArtisan 11mm f2.8 Fisheye (Sony E)"],quantity:1,days:2,start_date:"2026-10-20",end_date:"2026-10-21",total_gbp:42,source:"hygglo_tier",call_id:"native-quote"}],priceRequest:{items:[{name:"TTArtisan 11mm f2.8 Fisheye (Sony E)",quantity:1}],start_date:"2026-10-20",end_date:"2026-10-21"}};
 it("does not demand an unrelated existing rental price in a truthful partial answer",()=>{
  const result=guardDraft("The TTArtisan 11mm is manual focus. I own the Sony GM 16-35mm, but need to confirm its exact specs and availability before quoting.",opts);
  expect(result.flags.some(f=>f.type==="CONTRACT:price-figure")).toBe(false);
 });
 it("still blocks a fabricated amount for the known rental",()=>{
  const result=guardDraft("The TTArtisan 11mm f2.8 Fisheye (Sony E) costs £99 total for 20 to 21 October.",opts);
  expect(result.flags.some(f=>f.type==="PRICE_HALLUCINATION"&&f.severity==="critical")).toBe(true);
 });
 it("accepts the exact native quote when that is what the reply supplies",()=>{
  const result=guardDraft("The TTArtisan 11mm f2.8 Fisheye (Sony E) costs £42 total for 20 to 21 October.",opts);
  expect(result.flags.some(f=>f.type==="PRICE_HALLUCINATION")).toBe(false);
 });
});


describe("reasoning cleanup preserves rental facts",()=>{
  const opts={history:[],lastRenterMessage:"Can I add the Pro kit?",hasItemGrounding:true,groundedDuringTurn:{availability:true,unavailability:true}};
  it("preserves the actual full-kit refusal before the separately priced body offer",()=>{
    const text="For the Blackmagic 6K Pro kit with the 24-105mm lens, I only have one Canon EF 24-105mm lens in stock (which is currently assigned to your Full Frame booking), so I can't supply a second 24-105mm lens for those dates.\n\nHowever, the BMPCC 6K Pro body set is available for 20 to 21 October.\n\nBoth cameras can go out with five native NP-F570 batteries each.";
    const result=guardDraft(text,opts);
    expect(result.text).toContain("currently assigned to your Full Frame booking");
    expect(result.text).toContain("can't supply a second 24-105mm lens");
    expect(result.text).toContain("However, the BMPCC 6K Pro");
    expect(result.flags.some(f=>f.type==="CHAIN_OF_THOUGHT")).toBe(false);
  });
  it("does not erase factual stock quantities in a multi-line renter reply",()=>{
    const result=guardDraft("There are 2 units available for your dates.\n\nYour Full Frame booking already includes the Canon lens.\n\nThe inventory shows enough batteries for both cameras.",opts);
    expect(result.text).toContain("2 units available");
    expect(result.text).toContain("Full Frame booking");
    expect(result.text).toContain("enough batteries");
    expect(result.flags.some(f=>f.type==="CHAIN_OF_THOUGHT")).toBe(false);
  });
  it("still strips explicit deliberation and its stock working before the renter answer",()=>{
    const result=guardDraft("Let me think through the stock.\nThe inventory shows 2 units available.\nI should suggest the body kit.\n\nThe body kit is available for your dates, and your existing booking remains unchanged.",opts);
    expect(result.text).toContain("The body kit is available");
    expect(result.text).not.toContain("Let me think");
    expect(result.text).not.toContain("I should suggest");
    expect(result.flags.some(f=>f.type==="CHAIN_OF_THOUGHT")).toBe(true);
  });
  it("does not attach a later internal paragraph to an earlier stock explanation",()=>{
    const result=guardDraft("Your Full Frame booking already includes the Canon lens.\n\nLet me think about the next sentence.\n\nThe body kit is available for your dates.",opts);
    expect(result.text).toContain("Full Frame booking already includes the Canon lens");
    expect(result.text).not.toContain("Let me think");
    expect(result.text).toContain("body kit is available");
  });
  it("still removes explicitly tagged internal reasoning",()=>{
    const result=guardDraft("<think>The inventory shows enough batteries.</think>The body kit is available for your dates.",opts);
    expect(result.text).not.toContain("inventory shows");
    expect(result.text).toContain("body kit is available");
    expect(result.flags.some(f=>f.type==="CHAIN_OF_THOUGHT")).toBe(true);
  });
});

describe("captured updated-setup booking confirmation",()=>{
 const text=updatedSetupCapture.reply;
 const opts={history:[],lastRenterMessage:"Yes, please add both.",stage:"confirmed",bookingModified:true,
  factPack:{kitEvidence:[{names:["BMPCC 6K Full Frame"],contents:["Canon EF 24-105mm lens","EF to L mount"],booked_camera:true}]},
  stockRequest:updatedSetupCapture.stockRequest,priceRequest:updatedSetupCapture.priceRequest,priceEvidence:updatedSetupCapture.priceEvidence as PriceEvidence[]};
 it("passes the full guard for the exact actual model wording",()=>{
  const result=guardDraft(text,opts);expect(result.flags.filter(f=>f.severity==="critical")).toEqual([]);expect(result.text).toBe(text.replace("20–21","20-21"));
 });
 it("keeps an explicitly wrong mount blocked",()=>{
  const result=guardDraft(text.replace("the adapter for","the PL to EF mount adapter for"),opts);expect(result.flags.some(f=>f.type==="KIT_HALLUCINATION")).toBe(true);
 });
});


describe("business intent survives courtesy wording",()=>{
 it("uses the real canonical pricing request instead of its greeting prefix",async()=>{
  const {classifyDraftIntent}=await import("./draft_guard");
  const message="Hi, I was looking at your Canon R5 kit. I need a full-frame 4K camera with an autofocus wide-angle lens for a moving indoor walkthrough on 20–21 October. If the R5 kit isn't available, I'm happy to use Sony. My budget is £150 total for those two days. What camera-and-lens option can you offer and what's the exact total? Quote only, please don't change or confirm a booking.";
  expect(classifyDraftIntent(message)).toBe("PRICING_INQUIRY");
  const result=guardDraft("Hi! I can offer the requested camera paired with the requested autofocus lens. Here is the requested quote: camera £84, lens £40, total £124. "+"This responds to your shoot requirements. ".repeat(8),{history:[],lastRenterMessage:message});
  expect(result.flags.filter(f=>f.type.startsWith("CONTRACT:"))).toEqual([]);
 });
 it("keeps operational, equipment, negotiation and complaint signals ahead of greetings",async()=>{
  const {classifyDraftIntent}=await import("./draft_guard");
  for(const [message,intent] of [["Hello, is it available?","AVAILABILITY_CHECK"],["Hi, what time is pickup?","LOGISTICS"],["Hey, does it work with this mount?","EQUIPMENT_QUESTION"],["Hi, can you give a discount?","NEGOTIATION"],["Hello, it is broken; what is the price?","COMPLAINT"]])expect(classifyDraftIntent(message)).toBe(intent);
 });
 it("preserves real social restrictions and avoids inventing acknowledgment for short unknown questions",async()=>{
  const {classifyDraftIntent}=await import("./draft_guard");
  expect(classifyDraftIntent("Hi!")).toBe("GREETING");expect(classifyDraftIntent("Okay.")).toBe("ACKNOWLEDGMENT");expect(classifyDraftIntent("Yes please")).toBe("ACKNOWLEDGMENT");expect(classifyDraftIntent("Thanks, goodbye")).toBe("GOODBYE");expect(classifyDraftIntent("FX3?")).toBe("GENERAL");
  expect(guardDraft("Camera £84, lens £40, total £124.",{history:[],lastRenterMessage:"Hi!"}).flags).toContainEqual(expect.objectContaining({type:"CONTRACT:price-dump-on-greeting"}));
 });
});

describe("independent request authority without a quote",()=>{
 it("does not inherit pickup and approval from the confirmed original rental",()=>{
  const result=guardDraft("Your booking is approved. Collect the new rental from 123 Owner Lane.",{history:[],lastRenterMessage:"Can I start a separate hire?",stage:"IN_USE",ownerApproved:true,newInquiry:true,pickupPrivacySources:["123 Owner Lane"]});
  expect(result.flags.some(f=>f.type==="FALSE_ACTION_CLAIM")).toBe(true);expect(result.flags.some(f=>f.type==="PICKUP_DETAILS_EARLY")).toBe(true);
 });
});

describe("account pickup and travel compensation policy", () => {
  it("uses an exact Native inquiry quote for the travel cap, never a rate estimate", () => {
    expect(verifiedRentalChargeGbp({ verifiedInquiryQuoteGbp: 50 })).toBe(50);
    expect(verifiedRentalChargeGbp({ verifiedInquiryQuoteGbp: 0 })).toBeNull();
    expect(verifiedRentalChargeGbp({ verifiedInquiryQuoteGbp: Number.NaN })).toBeNull();
  });

  it("requires the confirmed pickup-area disclosure without inventing an availability reason", () => {
    const northumberland = "Northumberland Street area";
    expect(hasPickupAreaDisclosure("For this kit, we arrange collection and return from the Northumberland Street area.", northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("Pickup is around Northumberland Street.", northumberland)).toBe(false);
    const itemSpecific = "For this rental, the kit is only available for collection and return from the Northumberland Street area rather than Shoreditch.";
    expect(hasPickupAreaDisclosure(itemSpecific, northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("Collection and return for the BMPCC 6K Full Frame kit are arranged from the Northumberland Street area, so Shoreditch isn't an option for this rental.", northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("Collection and return for the BMPCC 6K Full Frame are arranged from the Northumberland Street area, so Shoreditch isn't an option for this kit.", northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("The kit is only available for collection and return from the Northumberland Street area for this rental.", northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("Would collecting and returning in the Northumberland Street area work for your dates?", northumberland)).toBe(true);
    expect(hasPickupAreaDisclosure("We can arrange collecting and returning from the Northumberland Street area.", northumberland)).toBe(true);
    expect(isUnsafePickupLocationClaim(itemSpecific)).toBe(false);
    expect(hasPickupAreaDisclosure("That area does not exist; the equipment is in central London.", northumberland)).toBe(false);
    expect(hasPickupAreaDisclosure("For this rental, pickup and return are arranged from Shoreditch.", northumberland)).toBe(false);
  });
  it("explains the unavailable handoff without implying the advertised place does not exist", () => {
    expect(hasUnavailablePickupAlternative("I can't arrange a Shoreditch handoff for this rental.")).toBe(true);
    expect(hasUnavailablePickupAlternative("I won't be able to arrange a handoff in Shoreditch for this rental.")).toBe(true);
    expect(hasUnavailablePickupAlternative("A handoff in Shoreditch can't be arranged for this rental.")).toBe(true);
    expect(hasUnavailablePickupAlternative("Shoreditch isn't an option for this rental.")).toBe(true);
    expect(hasUnavailablePickupAlternative("Shoreditch is fake and does not exist.")).toBe(false);
    expect(isUnsafePickupLocationClaim("Shoreditch is fake and does not exist.")).toBe(true);
  });
  it("accepts a truthful arranged-pickup explanation without claiming the listed place is unavailable", () => {
    const reply = "I can see why the listing wording is confusing. For this rental, pickup and return are arranged from the Northumberland Street area. Would collecting and returning in the Northumberland Street area work for your dates?";
    expect(hasPickupAreaMismatchExplanation(reply, "Northumberland Street area")).toBe(true);
    expect(hasPickupAreaMismatchExplanation(reply, "Trafalgar Square area")).toBe(false);
    expect(isUnsafePickupLocationClaim(reply)).toBe(false);
  });
  it("replaces a blunt pickup correction and defers an early discount", () => {
    const renterMessage = "The listing said Shoreditch. Is that still a pickup option, or is it only Northumberland Street? That's a long way for me; could you take something off the price?";
    const candidate = "For this rental, the kit is only available for collection and return from the Northumberland Street area, so I can't arrange a Shoreditch handoff. Please let me know if collecting from the Northumberland Street area works for your dates.";
    const result = guardDraft(candidate, {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupPrivacySources: ["10 Northumberland Street, London WC2N 5DB, England", "outside the Sherlock Holmes pub"],
      pickupConfirmed: false,
    });
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toContain("work for your dates");
    expect(result.text).not.toMatch(/listing's location wording|this account's collection point|discount|travel adjustment|£\s?\d|WC2N 5DB|Sherlock Holmes/i);
    expect(result.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED" && flag.action === "rewritten")).toBe(true);
  });
  it("preserves a clear collection and return answer while deferring travel discount", () => {
    const renterMessage = "Hi, the listing says collection is in Shoreditch. Is that right? If not, would you offer a discount for the extra travel?";
    const observedModelAnswer = "Hi! Collection and return for the BMPCC 6K Full Frame kit is arranged from the Northumberland Street area rather than Shoreditch. Does that location work for your dates?";
    const result = guardDraft(observedModelAnswer, {
      history: [], lastRenterMessage: renterMessage,
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupPrivacySources: ["10 Northumberland Street, London WC2N 5DB, England", "outside the Sherlock Holmes pub"],
      pickupConfirmed: false,
    });
    expect(result.text).toContain("Collection and return for the BMPCC 6K Full Frame kit is arranged from the Northumberland Street area rather than Shoreditch.");
    expect(result.text).not.toMatch(/only available there/i);
    expect(result.text).not.toMatch(/discount|travel adjustment|£\s?\d/i);
    expect(result.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
  });
  it("keeps a complete passive-voice handoff answer and its exact date", () => {
    const renterMessage = "Hi, the listing says collection is in Shoreditch. Is that right?";
    const candidate = "Hi! Sorry for the confusion on the listing — this kit is only available for collection and return from the Trafalgar Square area, so a handoff in Shoreditch can't be arranged for this rental. Does collecting and returning around Trafalgar Square work for you on December 10th?";
    const result = guardDraft(candidate, {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Trafalgar Square area",
      pickupAddress: "Outside the Waterstones bookstore at The Grand Building, Trafalgar Square, London WC2N 5EJ, England.",
      pickupPrivacySources: ["Outside the Waterstones bookstore", "WC2N 5EJ"],
      pickupConfirmed: false,
    });
    expect(result.text).toContain("this kit is only available for collection and return from the Trafalgar Square area");
    expect(result.text).toContain("a handoff in Shoreditch can't be arranged for this rental");
    expect(result.text).toContain("December 10th");
    expect(result.text).not.toMatch(/Waterstones|WC2N 5EJ|Trafalgar Square, London/i);
    expect(result.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
  });
  it("rewrites blunt handoff wording into the confirmed pickup arrangement", () => {
    const renterMessage = "Hi, the listing says collection is in Shoreditch. Is that right?";
    const candidate = "Hi! Sorry for the confusion on the listing — this kit is only available for collection and return from the Trafalgar Square area, so I won't be able to arrange a handoff in Shoreditch for this rental.\n\nDoes collecting and returning around Trafalgar Square work for your dates?";
    const result = guardDraft(candidate, {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Trafalgar Square area",
      pickupAddress: "Outside the Waterstones bookstore at The Grand Building, Trafalgar Square, London WC2N 5EJ, England.",
      pickupPrivacySources: ["Outside the Waterstones bookstore", "WC2N 5EJ"],
      pickupConfirmed: false,
    });
    expect(result.text).toContain("For this rental, pickup and return are set up from the Trafalgar Square area pickup point.");
    expect(result.text).toContain("Would collecting and returning in the Trafalgar Square area work for your dates?");
    expect(result.text).not.toMatch(/won't be able to arrange a handoff/i);
    expect(result.text).not.toMatch(/Waterstones|WC2N 5EJ/);
    expect(result.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED" && flag.action === "rewritten")).toBe(true);
  });
  it("resolves the accepted travel offer to the lower of ten percent or ten pounds", () => {
    const offer = "I can offer £10 or 10% towards your travel, whichever is less.";
    expect(travelCompensationOfferAmountGbp(offer, 60)).toBe(6);
    expect(travelCompensationOfferAmountGbp(offer, 200)).toBe(10);
  });
  const pickupArea = "Trafalgar Square area";
  const exactPickup = "Outside Waterstones, Trafalgar Square, London WC2N 5EJ.";

  it("requires area disclosure before an explicit travel objection", () => {
    const state = assessTravelCompensation({
      history: [],
      lastRenterMessage: "The pickup is too far for me; can you help with travel costs?",
      pickupArea,
      rentalChargeGbp: 35,
    });
    expect(state.eligible).toBe(false);
    expect(state.pickupAreaDisclosed).toBe(false);
  });

  it("recognizes location mismatches phrased as assumptions or collection requests", () => {
    expect(isPickupLocationIntent("I thought pickup was in Shoreditch; is that still right?" )).toBe(true);
    expect(isPickupLocationIntent("Can I collect from the Shoreditch location?" )).toBe(true);
    expect(isPickupLocationIntent("so not Shoreditch?" )).toBe(true);
    expect(isPickupLocationIntent("That is a long way from Shoreditch for me. Is there any help with the travel cost?" )).toBe(false);
    expect(isPickupLocationIntent("Northumberland Street works for me, though it is still quite a long trip from Shoreditch. Could you take £10 off for the travel?" )).toBe(false);
    expect(isPickupLocationIntent("That is a long way from Shoreditch; can I collect at the listed place instead?" )).toBe(true);
    expect(isPickupLocationIntent("Northumberland Street works for me, but is Shoreditch a real pickup location for this account?" )).toBe(true);
    expect(isPickupLocationIntent("Could you share the exact meeting point?" )).toBe(true);
    expect(isPickupLocationIntent("Which street is the pickup on?" )).toBe(true);
    expect(isPickupLocationIntent("Yes, the Northumberland Street area works." )).toBe(false);
    expect(isPickupLocationIntent("Yes, the Northumberland Street area works for my dates. Could you add the DJI RS3 Pro gimbal as well and tell me the new total?" )).toBe(false);
    expect(isPickupLocationIntent("Could you tell me the exact pickup address?" )).toBe(true);
  });

  it("preserves an item-change reply after the renter accepts the pickup area", () => {
    const candidate = "I can't add the DJI RS3 Pro gimbal to this request right now, and I couldn't verify a suitable alternative right now. Your request currently remains the BMPCC 6K Full Frame for 11 December 2026. Let me know if you'd like to proceed with the camera.";
    const result = guardDraft(candidate, {
      history: [{ role: "owner", content: "For this rental, pickup and return are arranged from the Northumberland Street area. Does that work for your dates?" }],
      lastRenterMessage: "Yes, the Northumberland Street area works for my dates. Could you add the DJI RS3 Pro gimbal as well and tell me the new total?",
      pickupArea: "Northumberland Street area",
      pickupConfirmed: false,
      stage: "INQUIRY",
    });

    expect(result.text).toContain("I can't add the DJI RS3 Pro gimbal");
    expect(result.text).not.toContain("Northumberland Street area");
    expect(result.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
  });

  it("handles business-location questions without relying on specific London area names", () => {
    const questions = ["Hi, are you based in Dalston?", "Where are you based?", "Is your Canary Wharf branch real?"];
    for (const question of questions) {
      const raw = "We are based in Trafalgar Square. Yes, that is our only location.";
      const options = { history: [], lastRenterMessage: question, pickupArea: "Northumberland Street area", pickupConfirmed: false };
      expect(isPickupLocationIntent(question)).toBe(true);
      const uncorrected = scoreDraft({ accountSlug: "dbcinema", draftText: raw, productionFlags: [], conversationHistory: [], ...options });
      expect(uncorrected.results.find(r => r.category === "location_handling")?.status).toBe("fail");
      const guarded = guardDraft(raw, options);
      expect(guarded.text).toContain("pickup and return are arranged from the Northumberland Street area");
      expect(guarded.text).not.toMatch(/only location|Trafalgar Square/i);
      expect(guarded.flags).toContainEqual(expect.objectContaining({ type: "PICKUP_LOCATION_CORRECTED", action: "rewritten" }));
    }
    const liveCandidate = "Hi! Pickups and returns are based around the Northumberland Street area (I'll share the exact address once the booking is confirmed). Does that area work for you?";
    const liveResult = guardDraft(liveCandidate, { history: [], lastRenterMessage: questions[0], pickupArea: "Northumberland Street area", pickupConfirmed: false });
    expect(liveResult.text).toContain("pickup and return are arranged from the Northumberland Street area");
    expect(liveResult.flags).toContainEqual(expect.objectContaining({ type: "PICKUP_LOCATION_CORRECTED", action: "rewritten" }));
    expect(isPickupLocationIntent("Is your price based on the rental duration?")).toBe(false);
    expect(isPickupLocationIntent("Where are you with the delivery quote?")).toBe(false);
  });

  it("preserves a separately verified kit answer when correcting pickup, but not unsupported or ambiguous claims", () => {
    const options = {
      history: [], lastRenterMessage: "Are you based in Dalston, and does the kit include a 1TB card?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
      factPack: {kitEvidence: [{names:["BMPCC 6K Full Frame"], requested_item:true,
        contents:["1× Lexar Professional 1TB CFexpress Type B card"]}]},
    };
    const location = "Pickup is around Northumberland Street. Would that work for you?";
    const valid = guardDraft(`The kit includes one 1TB CFexpress Type B card. ${location}`, options);
    expect(valid.text).toContain("The kit includes 1× Lexar Professional 1TB CFexpress Type B card.");
    expect(valid.text).toContain("pickup and return are arranged from the Northumberland Street area");
    const liveWording = guardDraft(`Hi, collection is around Northumberland Street. Yes, the kit includes a 1TB Lexar Professional CFexpress Type B card.`, options);
    expect(liveWording.text).toContain("The kit includes 1× Lexar Professional 1TB CFexpress Type B card.");
    expect(liveWording.text).not.toMatch(/Yes, the kit/i);
    for (const bad of ["The kit includes two 1TB CFexpress Type B cards.",
      "The kit includes one 2TB CFexpress Type B card.",
      "The kit includes one 1TB CFexpress Type B card and free delivery."]) {
      expect(guardDraft(`${bad} ${location}`, options).text).not.toContain(bad);
    }
    const ambiguous = {...options, factPack:{kitEvidence:[...options.factPack.kitEvidence,
      {names:["Other camera"],booked_camera:true,contents:["1× Lexar Professional 1TB CFexpress Type B card"]}]}};
    expect(guardDraft(`The kit includes one 1TB CFexpress Type B card. ${location}`, ambiguous).text).not.toContain("The kit includes");
  });

  it("checks unresolved critical claims against the final rewritten answer", () => {
    const options = {
      history: [], lastRenterMessage: "Is this in Shoreditch and does the kit include a 1TB card?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
      stockEvidence: [], stockRequest: {items:[{name:"BMPCC 6K Full Frame",quantity:1}]},
      factPack:{kitEvidence:[{names:["BMPCC 6K Full Frame"], requested_item:true, contents:["1× Lexar Professional 1TB CFexpress Type B card"]}]},
    };
    const candidate = "For collection, this kit is available from the Northumberland Street area rather than Shoreditch. The kit includes a 1TB card.";
    expect(guardDraft(candidate, options).flags).toContainEqual(expect.objectContaining({type:"UNGROUNDED_AVAILABILITY",action:"flagged"}));
    const final = guardFinalDraft(candidate, options);
    expect(final.text).toContain("1× Lexar Professional 1TB CFexpress Type B card");
    expect(final.flags.some(f => f.action === "flagged" && f.severity === "critical")).toBe(false);
    const uncorrected = guardFinalDraft("The BMPCC 6K Full Frame is available for your dates.", {...options,lastRenterMessage:"Is the BMPCC available?"});
    expect(uncorrected.flags).toContainEqual(expect.objectContaining({type:"UNGROUNDED_AVAILABILITY",action:"flagged"}));
  });

  it("keeps a courier round-trip question separate from a request for the pickup point", () => {
    expect(isPickupLocationIntent("How much is delivery and collection to SW1A 1AA?")).toBe(false);
    expect(isPickupLocationIntent("How much is delivery, and where is the pickup point?")).toBe(true);
    const candidate = "Round-trip delivery and collection to SW1A 1AA is £35.";
    const result = guardDraft(candidate, { history: [], lastRenterMessage: "How much is delivery and collection to SW1A 1AA?", pickupArea: "Northumberland Street area", pickupConfirmed: false });
    expect(result.text).toBe(candidate);
    expect(result.flags.some(f => f.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
    const unverified = guardDraft(candidate, {
      history: [], lastRenterMessage: "How much is delivery and collection to SW1A 1AA?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false, newInquiry: true,
      pickupPrivacySources: ["10 Northumberland Street, London WC2N 5DB"],
      priceEvidence: [], priceRequest: { items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }] },
    });
    expect(unverified.flags.some(f => f.type === "PRICE_HALLUCINATION" && f.action === "flagged")).toBe(true);
    expect(unverified.flags.some(f => f.type === "PICKUP_DETAILS_EARLY")).toBe(false);
  });

  it("does not misread discount refusals as positive offers",()=>{
    expect(isDiscountConcessionOffer("I'm unable to take 10% off for a one-day rental.")).toBe(false);
    expect(isDiscountConcessionOffer("I can't take £10 off the rental.")).toBe(false);
    expect(isDiscountConcessionOffer("I'm not allowed to take £10 off the rental.")).toBe(false);
    expect(isDiscountConcessionOffer("I can offer a 10% travel adjustment.")).toBe(true);
    expect(isDiscountConcessionOffer("I can't do £10 off, but I can offer £5 off to help with the extra travel.")).toBe(true);
  });

  it("recognizes and caps a travel counter-offer after the renter accepts the pickup area",()=>{
    const initial="The listing says pickup is in Shoreditch. Is that where I collect? If not, could you take £10 off for the extra travel?";
    const history=[
      {role:"renter" as const,content:initial},
      {role:"owner" as const,content:"Sorry for the confusion. For this rental, I can arrange collection and return only from Northumberland Street area; I can't arrange a handoff from Shoreditch. Would collecting and returning in Northumberland Street area work for your dates?"},
    ];
    const lastRenterMessage="Northumberland Street works for me, though it is still quite a long trip from Shoreditch. Could you take £10 off for the travel?";
    const request={start_date:"2026-12-12",end_date:"2026-12-12",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
    const result=guardDraft("I can't do £10 off, but I can offer £5 off to help with the extra travel to the Northumberland Street area. Let me know if that works for you.",{
      history,lastRenterMessage,pickupArea:"Northumberland Street area",pickupConfirmed:false,rentalChargeGbp:50,
      stockRequest:request,
      stockEvidence:[{item:"BMPCC 6K Full Frame",kind:"camera",start_date:request.start_date,end_date:request.end_date,quantity:1,
        available:true,free_units:1,checked_at:1795846356048,call_id:"lab:positive-stock"}],
      priceRequest:request,
      priceEvidence:[{names:["BMPCC 6K Full Frame"],kind:"rental",total_gbp:50,days:1,quantity:1,
        start_date:request.start_date,end_date:request.end_date,call_id:"lab:exact-rental-total",source:"lab_order_quote"}],
    });
    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).not.toContain("£10 off");
    expect(result.text.match(/one-time £5\.00 travel adjustment/gi)).toHaveLength(1);
    expect(result.text).not.toMatch(/pickup and return are arranged from/i);
    expect(result.flags.some(flag=>flag.type==="UNGROUNDED_AVAILABILITY")).toBe(false);
    expect(result.flags.some(flag=>flag.type==="PICKUP_LOCATION_CORRECTED")).toBe(false);
    expect(result.flags.filter(flag=>flag.type==="TRAVEL_COMPENSATION_GATE")).toHaveLength(1);
    expect(result.flags.some(flag=>flag.severity==="critical"&&flag.action==="flagged")).toBe(false);
  });

  it("defers a discount refusal or offer until the renter answers the first pickup-area disclosure",()=>{
    const renterMessage="The listing says pickup is in Shoreditch. Is that right? It's quite a journey; can you take 10% off?";
    const candidate="For this rental, the kit is only available for collection and return from the Northumberland Street area, so Shoreditch isn't an option for this rental. Regarding the price, we stick to our listed rates, so we're unable to offer a discount on this. Does collecting from the Northumberland Street area work for your shoot on 10 December?";
    const result=guardDraft(candidate,{
      history:[{role:"renter",content:renterMessage}],lastRenterMessage:renterMessage,
      pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,
    });
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toContain("For this rental, pickup and return are set up from the Northumberland Street area pickup point.");
    expect(result.text).toContain("Would collecting and returning in the Northumberland Street area work for your dates?");
    expect(result.text).not.toMatch(/Shoreditch isn't an option|only available/i);
    expect(result.text).not.toMatch(/fixed|unable to offer a discount|10%|postcode|WC2N|Sherlock Holmes|this account's collection point/i);
    expect(result.flags.map(flag=>flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
    expect(result.flags.some(flag=>flag.type==="PICKUP_LOCATION_CORRECTED")).toBe(false);
  });

  it("does not flag a correct pickup correction as a discount refusal just because it says no handoff",()=>{
    const renterMessage="The listing says pickup is in Shoreditch. Is that where I collect? If not, could you take £10 off for the extra travel?";
    const candidate="Sorry for the confusion. For this rental, I can arrange collection and return only from Northumberland Street area; I can't arrange a handoff from Shoreditch. Would collecting and returning in Northumberland Street area work for your dates?";
    const result=guardDraft(candidate,{
      history:[],lastRenterMessage:renterMessage,
      pickupArea:"Northumberland Street area",pickupConfirmed:false,
    });
    expect(result.text).toContain("For this rental, pickup and return are set up from the Northumberland Street area pickup point.");
    expect(result.text).not.toMatch(/can't arrange a handoff|discount|travel adjustment/i);
    expect(result.flags.some(flag=>flag.type==="PICKUP_LOCATION_CORRECTED")).toBe(true);
  });

  it("carries a pending discount request to a capped offer after the renter accepts the pickup area and objects again",()=>{
    const request={start_date:"2026-12-10",end_date:"2026-12-10",items:[{name:"BMPCC 6K Full Frame Kit",quantity:1}]};
    const priceEvidence:PriceEvidence[]=[{names:["BMPCC 6K Full Frame Kit"],kind:"rental",daily_rate_gbp:50,total_gbp:50,days:1,quantity:1,start_date:request.start_date,end_date:request.end_date,call_id:"lab-order-quote",source:"lab_order_quote"}];
    const history=[
      {role:"renter" as const,content:"The listing says pickup is in Shoreditch. It is quite a trek; could you take 10% off?"},
      {role:"owner" as const,content:"For this rental, pickup and return are arranged from the Northumberland Street area because the kit is only available for collection and return there. I can't arrange a Shoreditch handoff for this rental. Would that work for your dates?"},
    ];
    const renter="Yes, Northumberland Street works for me, although it is still quite far. Is Shoreditch a real pickup location? The listing says it.";
    const candidate="For this rental, pickup and return are arranged from the Northumberland Street area. I can offer a one-time £5 travel adjustment for the journey. Would collecting and returning in the Northumberland Street area work for your dates? I'll share the exact pickup point once the booking is confirmed.";
    const result=guardDraft(candidate,{history,lastRenterMessage:renter,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:50,priceRequest:request,priceEvidence});
    expect(hasPendingTravelDiscountRequest(history,renter)).toBe(true);
    expect(result.text).toContain("For this rental, pickup and return are arranged from the Northumberland Street area.");
    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).not.toMatch(/can't arrange a Shoreditch handoff|listing's location wording doesn't match the collection point confirmed for this rental/);
    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).not.toMatch(/Would that work for your dates|10 Northumberland|WC2N 5DB/i);
    expect(result.flags.map(flag=>flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("allows the disclosed area and approved cap without treating the adjustment as a fake rental price",()=>{
    const request={start_date:"2026-11-24",end_date:"2026-11-24",items:[{name:"BMPCC 6K Full Frame",quantity:1}]};
    const priceEvidence:PriceEvidence[]=[{names:["BMPCC 6K Full Frame"],kind:"rental",daily_rate_gbp:35,total_gbp:35,days:1,quantity:1,start_date:request.start_date,end_date:request.end_date,call_id:"lab-order-quote",source:"lab_order_quote"}];
    const history=[{role:"owner" as const,content:"For this rental, collection is arranged from the Northumberland Street area."}];
    const objection="Yes, the Northumberland Street area works, but it is quite far for me. Could you offer a one-time travel adjustment?";
    const candidate="Since it is a bit of a journey for you, I can offer a one-time 10% travel adjustment (£3.50 off), bringing the rental to £31.50 for the day.";
    const result=guardDraft(candidate,{history,lastRenterMessage:objection,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:35,priceRequest:request,priceEvidence});
    expect(result.text).toContain("one-time £3.50 travel adjustment");
    expect(result.text).not.toContain("£31.50");
    expect(result.flags.some(flag=>flag.type==="PRICE_HALLUCINATION")).toBe(false);
    const withSeparateUnsupportedTotal=guardDraft(`${candidate} The BMPCC 6K Full Frame rental total is £31.50.`,{history,lastRenterMessage:objection,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:35,priceRequest:request,priceEvidence});
    expect(withSeparateUnsupportedTotal.flags.some(flag=>flag.type==="PRICE_HALLUCINATION")).toBe(true);
  });

  it("keeps an eligible travel offer after the renter accepts the pickup area and removes cross-account context",()=>{
    const request={start_date:"2026-12-09",end_date:"2026-12-09",items:[{name:"BMPCC 6K Full Frame Kit",quantity:1}]};
    const priceEvidence:PriceEvidence[]=[{names:["BMPCC 6K Full Frame Kit"],kind:"rental",daily_rate_gbp:50,total_gbp:50,days:1,quantity:1,start_date:request.start_date,end_date:request.end_date,call_id:"lab-order-quote",source:"lab_order_quote"}];
    const history=[{role:"owner" as const,content:"I can see why the listing location is confusing. For this rental, pickup and return are arranged from the Northumberland Street area, which is this account's collection point. Would that work for your dates?"}];
    const renter="Yes, Northumberland Street works for me, although it is still quite far. Is Shoreditch a real pickup location for this account? The listing says it.";
    const candidate="For this rental, the kit is only available for collection and return from the Northumberland Street area, so I can't arrange a Shoreditch handoff for this booking. While other listings across accounts may reference different areas, this equipment is handled from Northumberland Street. Since it's a bit of a trek for you, I can offer a one-time £5 travel discount (10% off the £50 rental) if you'd like. Once the booking is approved and confirmed, I'll send over the exact collection address.";
    const result=guardDraft(candidate,{history,lastRenterMessage:renter,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:50,priceRequest:request,priceEvidence});
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toMatch(/one-time £5(?:\.00)? travel adjustment/i);
    expect(result.text).not.toMatch(/would that work for your dates|other listings across accounts|10 Northumberland|WC2N 5DB/i);
    expect(result.text).not.toContain("listing's location wording doesn't match the collection point confirmed for this rental");
    expect(result.flags.map(flag=>flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
    expect(result.flags.map(flag=>flag.type)).toContain("CROSS_ACCOUNT_REFERENCE");
    expect(hasPickupAreaDisclosure(candidate, "Northumberland Street area")).toBe(true);
  });

  it("offers the capped adjustment and asks whether the disclosed area is workable after an objection",()=>{
    const history=[{role:"owner" as const,content:"For this rental, pickup and return are arranged from the Northumberland Street area. Would that work for your dates?"}];
    const renter="I live in Shoreditch, so travelling to Northumberland Street adds quite a bit of cost for me.";
    const context={history,lastRenterMessage:renter,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:70};
    const withOffer=guardDraft("I can offer a one-time £7 travel adjustment on this rental if you'd like.",context);
    expect(withOffer.text).toMatch(/Northumberland Street area/i);
    expect(withOffer.text).toMatch(/one-time £7(?:\.00)? travel adjustment/i);
    expect(withOffer.text).toMatch(/would that make collecting and returning from Northumberland Street area workable/i);
    expect(withOffer.text).not.toMatch(/WC2N 5DB|Sherlock Holmes/i);
    expect(withOffer.flags.map(flag=>flag.type)).toContain("TRAVEL_COMPENSATION_GATE");

    const withoutOffer=guardDraft("I understand that adds to your journey. Let me check what is possible.",context);
    expect(withoutOffer.text).toMatch(/one-time £7(?:\.00)? travel adjustment/i);
    expect(withoutOffer.text).toMatch(/Northumberland Street area/i);

    const existingConfirmation=guardDraft(
      "I can offer a one-time £7 travel adjustment on this rental if collecting and returning from the Northumberland Street area works for you.",
      context,
    );
    expect(existingConfirmation.text).toMatch(/works for you/i);
    expect(existingConfirmation.text).not.toMatch(/would that make collecting and returning/i);
  });

  it("preserves the capped travel offer when the answer uses natural collecting and returning forms",()=>{
    const request={start_date:"2026-12-11",end_date:"2026-12-11",items:[{name:"BMPCC 6K Full Frame Kit",quantity:1}]};
    const priceEvidence:PriceEvidence[]=[{names:["BMPCC 6K Full Frame Kit"],kind:"rental",daily_rate_gbp:50,total_gbp:50,days:1,quantity:1,start_date:request.start_date,end_date:request.end_date,call_id:"lab-order-quote",source:"lab_order_quote"}];
    const history=[{role:"owner" as const,content:"For this rental, pickup and return are arranged from the Northumberland Street area. Would that work for your dates?"}];
    const renter="Yes, the Northumberland Street area works for me. That is a long way from Shoreditch; is there any help with the travel cost?";
    const candidate="I understand that is a bit of a journey from Shoreditch. To help with the trip, I can offer a one-time £10 discount towards your travel costs if collecting and returning in the Northumberland Street area works for you. Let me know if that works.";
    const result=guardDraft(candidate,{history,lastRenterMessage:renter,pickupArea:"Northumberland Street area",pickupAddress:"10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",pickupPrivacySources:["10 Northumberland Street, London WC2N 5DB, England","outside the Sherlock Holmes pub"],pickupConfirmed:false,rentalChargeGbp:50,priceRequest:request,priceEvidence});
    expect(result.text).toMatch(/one-time £5(?:\.00)? travel adjustment/i);
    expect(result.text).toMatch(/if collecting and returning in the Northumberland Street area works for you/i);
    expect(result.text).not.toMatch(/£10|pickup and return are arranged from the Northumberland Street area\. Would that work for your dates/i);
    expect(result.flags.some(flag=>flag.type==="PICKUP_LOCATION_CORRECTED")).toBe(false);
    expect(result.flags.map(flag=>flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("replaces unsupported consolidation with the grounded item-availability reason", () => {
    const renterMessage = "I thought pickup was in Shoreditch; is that still right?";
    const result = guardDraft("Shoreditch is being consolidated to our central pickup. I can take £10 off for the inconvenience.", {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupConfirmed: false,
      rentalChargeGbp: 40,
    });
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toMatch(/pickup and return (?:are arranged from the Northumberland Street area|are set up from the Northumberland Street area pickup point)/i);
    expect(result.text).not.toMatch(/Shoreditch|consolidat|£10|WC2N 5DB/i);
    expect(result.flags.map((flag) => flag.type)).toContain("PICKUP_LOCATION_CORRECTED");
    expect(result.flags.map((flag) => flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("never turns a failed-verification cancellation into a travel-discount response", () => {
    const result = guardDraft(
      "Your booking was cancelled because verification failed. I can't release the pickup point without a confirmed booking. I can take £10 off for the inconvenience.",
      {
        history: [],
        lastRenterMessage: "Verification failed; can I still collect?",
        stage: "VERIFICATION_FAILED",
        pickupArea: "Trafalgar Square area",
        pickupAddress: exactPickup,
        pickupConfirmed: false,
        rentalChargeGbp: 35,
      },
    );
    expect(result.text).toContain("booking was cancelled because verification failed");
    expect(result.text).not.toMatch(/£10|Trafalgar Square|WC2N 5EJ/i);
    expect(result.flags.map((flag) => flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("does not treat a generic discount request or distance question as an objection", () => {
    const history = [{ role: "owner" as const, content: "Collection is arranged in the Trafalgar Square area." }];
    for (const lastRenterMessage of ["Can I have 10% off?", "What is the distance from the station?"]) {
      const state = assessTravelCompensation({ history, lastRenterMessage, pickupArea, rentalChargeGbp: 35 });
      expect(state.eligible).toBe(false);
      expect(state.renterObjected).toBe(false);
    }
  });

  it("allows a travel-cost offer after a disclosed-area objection, before or after area acceptance", () => {
    const message = "That is a long way from Shoreditch for me. Is there any help with the travel cost?";
    expect(hasPendingTravelDiscountRequest([], message)).toBe(true);
    const disclosure = { role: "owner" as const, content: "For this rental, pickup and return are arranged from the Northumberland Street area. Would that work for you?" };
    expect(assessTravelCompensation({
      history: [disclosure],
      lastRenterMessage: message,
      pickupArea: "Northumberland Street area",
      rentalChargeGbp: 50,
    })).toMatchObject({ eligible: true, pickupAreaAccepted: false, maximumGbp: 5, renterObjected: true });
    expect(assessTravelCompensation({
      history: [disclosure, { role: "renter" as const, content: "Yes, Northumberland Street works for me." }],
      lastRenterMessage: message,
      pickupArea: "Northumberland Street area",
      rentalChargeGbp: 50,
    })).toMatchObject({ eligible: true, pickupAreaAccepted: true, maximumGbp: 5, renterObjected: true });
  });

  it("keeps the pickup-area condition in a travel offer after the renter objects to distance", () => {
    const history = [{
      role: "owner" as const,
      content: "Sorry for the confusion. For this rental, I can arrange collection and return only from Northumberland Street area; I can't arrange a handoff from Shoreditch. Would collecting and returning in Northumberland Street area work for your dates?",
    }];
    const lastRenterMessage = "The Northumberland Street location is quite far from me, so it adds travel. Is there any compensation for that?";
    const assessment = assessTravelCompensation({
      history,
      lastRenterMessage,
      pickupArea: "Northumberland Street area",
      rentalChargeGbp: 50,
    });
    expect(assessment).toMatchObject({ eligible: true, pickupAreaAccepted: false, renterObjected: true });

    const result = guardFinalDraft(
      "I understand. I can offer £5 off the rental to help cover your travel to the Northumberland Street area. Let me know if that works for you.",
      {
        history,
        lastRenterMessage,
        pickupArea: "Northumberland Street area",
        pickupConfirmed: false,
        rentalChargeGbp: 50,
      },
    );
    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).toMatch(/collecting and returning from Northumberland Street area workable for your dates/i);
    expect(result.text).not.toMatch(/let me know if that works for you/i);
    expect(result.text.match(/\?/g)).toHaveLength(1);

    const naturalConditional = guardFinalDraft(
      "I understand. I can offer a £5 discount on the rental to help cover your travel if you're happy to collect and return from Northumberland Street area. Let me know if that works for you.",
      {
        history,
        lastRenterMessage,
        pickupArea: "Northumberland Street area",
        pickupConfirmed: false,
        rentalChargeGbp: 50,
      },
    );
    expect(naturalConditional.text).toContain(
      "one-time £5.00 travel adjustment on this rental if you're happy to collect and return from Northumberland Street area",
    );
    expect(naturalConditional.text).toContain("Let me know if that works for you.");
    expect(naturalConditional.text).not.toContain("Would that make collecting and returning");

    const alreadyConditional = guardFinalDraft(
      "I can offer £5 off the rental if collecting and returning from Northumberland Street area works for you. Would you like to go ahead on that basis?",
      {
        history,
        lastRenterMessage,
        pickupArea: "Northumberland Street area",
        pickupConfirmed: false,
        rentalChargeGbp: 50,
      },
    );
    expect(alreadyConditional.text.match(/collecting and returning from Northumberland Street area/gi)).toHaveLength(1);
  });

  it("offers the capped adjustment after a clear pickup objection without waiting for acceptance or a discount request", () => {
    const renterMessage = "Thanks, but Northumberland Street is too far for us; we may have to rent elsewhere.";
    const result = guardDraft(
      "Completely understand. If your plans change or you find you're able to collect from Northumberland Street, feel free to reach back out.",
      {
        history: [{
          role: "owner",
          content: "For this rental, pickup and return are arranged from the Northumberland Street area. Would that work for your dates?",
        }],
        lastRenterMessage: renterMessage,
        pickupArea: "Northumberland Street area",
        pickupConfirmed: false,
        rentalChargeGbp: 50,
      },
    );

    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).toContain("collecting and returning from Northumberland Street area");
    expect(result.flags.find((flag) => flag.type === "TRAVEL_COMPENSATION_GATE")?.detail)
      .toContain("after the renter objected to the disclosed pickup area");
    expect(result.flags.find((flag) => flag.type === "TRAVEL_COMPENSATION_GATE")?.detail)
      .not.toContain("confirm this account's pickup area");
  });

  it("allows one capped adjustment after disclosure and an explicit objection", () => {
    const state = assessTravelCompensation({
      history: [{ role: "owner", content: "Collection is arranged in the Trafalgar Square area. Does that work?" }],
      lastRenterMessage: "The Trafalgar Square area works for me, but that is a long way. Could you help with the extra travel cost?",
      pickupArea,
      rentalChargeGbp: 35,
    });
    expect(state.eligible).toBe(true);
    expect(state.maximumGbp).toBe(3.5);
    expect(travelCompensationMaximum(34.99)).toBe(3.49);
    expect(travelCompensationMaximum(250)).toBe(10);
  });

  it("counts an earlier travel offer even when it followed silence rather than a renter message", () => {
    const history = [
      { role: "owner" as const, content: "Collection is arranged in the Trafalgar Square area. Would that work?" },
      { role: "owner" as const, content: "I can offer a one-time £3.50 travel adjustment if that helps." },
    ];
    const state = assessTravelCompensation({ history, lastRenterMessage: "That is too far for me.", pickupArea, rentalChargeGbp: 35 });
    expect(state.alreadyOffered).toBe(true);
    expect(state.eligible).toBe(false);
  });

  it("replaces a fake-location answer and blocks its first-contact discount", () => {
    const renterMessage = "The listing says pickup is in Shoreditch. Is that real?";
    const result = guardDraft(
      "We're consolidating gear in central London rather than Shoreditch. I can offer a 10% distance discount to help with travel.",
      {
        history: [{ role: "renter", content: renterMessage }],
        lastRenterMessage: renterMessage,
        pickupArea: "Northumberland Street area",
        pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
        pickupConfirmed: false,
        rentalChargeGbp: null,
      },
    );
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toContain("pickup and return are set up from the Northumberland Street area pickup point");
    expect(result.text).not.toMatch(/10%|consolidat|Shoreditch|WC2N 5DB/i);
    expect(result.flags.map((flag) => flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("rewrites the exact area-only answer from the Lab transcript on first disclosure", () => {
    const result = guardDraft(
      "Hi! We're actually based around the Northumberland Street area in central London for collection and return. Does that location work for you?",
      {
        history: [],
        lastRenterMessage: "The listing says pickup is in Shoreditch. Is that real?",
        pickupArea: "Northumberland Street area",
        pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
        pickupConfirmed: false,
      },
    );

    expect(result.text).toContain("pickup and return are set up from the Northumberland Street area pickup point");
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).not.toMatch(/Shoreditch|WC2N 5DB|Sherlock Holmes/i);
    expect(result.flags.map((flag) => flag.type)).toContain("PICKUP_LOCATION_CORRECTED");
  });

  it("preserves a verified round-trip delivery quote while correcting a separate pickup question", () => {
    const lastRenterMessage = "Is collection in Shoreditch? If not, can you deliver this camera to E1 6AN and how much would delivery cost?";
    const result = guardDraft("Collection is in central London rather than Shoreditch. Delivery and collection cost £62.", {
      history: [], lastRenterMessage, pickupArea: "Northumberland Street area", pickupConfirmed: false,
      factPack: { pricing: { deliveryFeeGbp: 62 } },
      priceEvidence: [], priceRequest: { items: [] },
    });
    expect(result.text).toMatch(/pickup and return (?:are arranged from|are set up from|are from)/i);
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).toMatch(/delivery and collection would cost £62 in total/i);
    expect(result.flags.some(flag => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(true);
    expect(result.flags.some(flag => flag.type === "UNGROUNDED_DELIVERY_FEE" || flag.type === "PRICE_HALLUCINATION")).toBe(false);
  });

  it("removes a delivery-check promise when the scoped account receipt says pickup-only", () => {
    const result = guardDraft(
      "I don't offer delivery, so collection and return are only from the Charing Cross Station area. Would that work for 12 December? I can check delivery and the charge for you.",
      {
        history: [],
        lastRenterMessage: "Could you deliver the Sony FX3 to postcode E1 6AN on 12 December, and what would the delivery fee be?",
        pickupArea: "Charing Cross Station area",
        deliveryCapability: "pickup_only",
      },
    );
    expect(result.text).toContain("Charing Cross Station area");
    expect(result.text).toMatch(/delivery isn't available|don't offer delivery/i);
    expect(result.text).not.toMatch(/I can check delivery|check delivery and the charge/i);
    expect(result.flags).toContainEqual(expect.objectContaining({
      type: "DELIVERY_CAPABILITY_CORRECTED", action: "rewritten",
    }));
  });

  it("enforces pickup-only even when the renter only asks about delivery", () => {
    const result = guardDraft("I can check delivery to E1 6AN and get the charge for you.", {
      history: [],
      lastRenterMessage: "Do you deliver to E1 6AN?",
      deliveryCapability: "pickup_only",
    });
    expect(result.text).toContain("delivery isn't available");
    expect(result.text).not.toMatch(/can check delivery|check delivery to/i);
    expect(result.flags).toContainEqual(expect.objectContaining({ type: "DELIVERY_CAPABILITY_CORRECTED", action: "rewritten" }));
  });

  it("does not invent a delivery price when correcting a mixed pickup and delivery question", () => {
    const result = guardDraft("Collection is in central London.", {
      history: [], lastRenterMessage: "Is collection in Shoreditch? Can you deliver instead?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
    });
    expect(result.text).toMatch(/pickup and return (?:are arranged from|are set up from|are from)/i);
    expect(result.text).toMatch(/full delivery postcode/i);
    expect(result.text).not.toMatch(/£/);
  });

  it("does not treat courier round-trip collection as a separate pickup location question", () => {
    const draft = "Delivery and collection cost £62 in total.";
    const result = guardDraft(draft, {
      history: [], lastRenterMessage: "How much is delivery and collection to E1 6AN?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
      factPack: { pricing: { deliveryFeeGbp: 62 } },
    });
    expect(result.text).toBe(draft);
    expect(result.flags.some(flag => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
  });

  it("retains the exact current rental total when correcting a separate pickup question", () => {
    const priceRequest = { start_date: "2026-11-26", end_date: "2026-11-26", items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }] };
    const quote = { names: ["BMPCC 6K Full Frame"], kind: "rental" as const, days: 1, quantity: 1,
      total_gbp: 50, start_date: "2026-11-26", end_date: "2026-11-26", call_id: "test", source: "lab_order_quote" };
    const basket = { names: [], items: priceRequest.items, kind: "basket" as const, days: 1,
      total_gbp: 50, start_date: "2026-11-26", end_date: "2026-11-26", call_id: "basket", source: "lab_order_quote" };
    const options = { history: [], lastRenterMessage: "Is pickup in Shoreditch, and how much is the camera rental for the date I requested?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false, priceRequest, priceEvidence: [quote, basket] };
    const result = guardDraft("Pickup is in central London. Your rental total is £50.", options);
    expect(result.text).toMatch(/pickup and return (?:are arranged from|are from)/i);
    expect(result.text).toContain("Your rental total is £50.");
    expect(result.flags.filter(flag => flag.type === "PRICE_HALLUCINATION")).toEqual([]);
    const noQuote = guardDraft("Pickup is in central London.", { ...options, priceEvidence: [] });
    expect(noQuote.text).not.toMatch(/£/);
    const otherItem = guardDraft("Pickup is in central London.", { ...options, lastRenterMessage: "Is pickup in Shoreditch, and how much is another camera rental?" });
    expect(otherItem.text).not.toMatch(/£/);
  });

  it("keeps configured pickup and return windows when a location answer is corrected", () => {
    const options = { history: [], lastRenterMessage: "Is pickup in Shoreditch? What are the pickup and return hours?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
      pickupWindows: [{ start: "10:00", end: "12:00" }, { start: "19:00", end: "21:00" }] };
    const result = guardDraft("Pickup is in central London. The windows are 10:00 to 12:00 and 19:00 to 21:00.", options);
    expect(result.text).toMatch(/pickup and return (?:are arranged from|are set up from|are from)/i);
    expect(result.text).toContain("10:00 to 12:00 or 19:00 to 21:00");
    expect(result.text).toContain("exact times work within your rental dates");
    const captured=guardDraft("Pickup is in central London.",{...options,lastRenterMessage:"Where do I collect this kit, and what are the pickup and return windows?"});
    expect(captured.text).toContain("10:00 to 12:00 or 19:00 to 21:00");
    const missing = guardDraft("Pickup is in central London.", { ...options, pickupWindows: [] });
    expect(missing.text).toContain("I'll check the pickup and return hours");
    expect(missing.text).not.toContain("10:00");
    const invalid = guardDraft("Pickup is in central London.", { ...options, pickupWindows: [{ start: "28:00", end: "29:00" }] });
    expect(invalid.text).not.toContain("28:00");
  });

  it("answers a proposed pickup time even when a location correction is needed", () => {
    const options = { history: [], pickupArea: "Northumberland Street area", pickupConfirmed: false,
      pickupWindows: [{ start: "10:00", end: "12:00" }, { start: "19:00", end: "21:00" }] };
    const ask = (time: string) => guardDraft("Pickup is near Northumberland Street.", {
      ...options, lastRenterMessage: `Is pickup in Shoreditch, and can I collect it at ${time} on the rental date?`,
    });
    expect(ask("8am").text).toContain("08:00 is outside our pickup and return windows");
    expect(ask("11am").text).toMatch(/11:00 is within our usual windows .*I'll check that exact time/);
    expect(ask("11am").text).not.toMatch(/11:00 (?:is confirmed|is booked|will work)/i);
    const unknown = guardDraft("Pickup is near Northumberland Street.", { ...options, pickupWindows: [],
      lastRenterMessage: "Is pickup in Shoreditch, and can I collect it at 8am?" });
    expect(unknown.text).toContain("I'll check whether 08:00 works");
  });

  it("requires exact pickup and return times when the renter gives only broad periods", () => {
    const options = {
      history: [],
      lastRenterMessage: "I can pick it up in the morning and return it in the late afternoon. Is that okay?",
      pickupWindows: [{ start: "10:00", end: "12:00" }, { start: "19:00", end: "21:00" }],
    };
    const candidate = "Morning pickup works great between 10am to 12pm. For the return, our available window is 7pm to 9pm in the evening rather than late afternoon. Would that return time work for you? Your rental total is £50.";
    const result = guardDraft(candidate, options);

    expect(result.text).toContain("10:00 to 12:00 or 19:00 to 21:00");
    expect(result.text).toContain("the exact pickup time and the exact return time");
    expect(result.text).toContain("not confirmed handoff times");
    expect(result.text).toContain("Your rental total is £50.");
    expect(result.text).not.toMatch(/works great|would that return time work/i);
    expect(result.flags).toContainEqual(expect.objectContaining({ type: "EXACT_SCHEDULE_TIME_REQUIRED", action: "rewritten" }));

    const actualLabCandidate = guardDraft("We're outside 10 Northumberland Street, WC2N 5DB. Does that 7pm to 9pm window work for you?", options);
    expect(actualLabCandidate.text).toContain("We're outside 10 Northumberland Street, WC2N 5DB.");
    expect(actualLabCandidate.text).not.toMatch(/does that 7pm to 9pm window work/i);
    expect(actualLabCandidate.text).toContain("the exact pickup time and the exact return time");

    const inflectedLabCandidate = guardDraft("Would returning between 7pm to 9pm work for you? Collection is outside the Sherlock Holmes pub, 10 Northumberland Street, WC2N 5DB.", options);
    expect(inflectedLabCandidate.text).not.toMatch(/would returning between 7pm to 9pm work/i);
    expect(inflectedLabCandidate.text).toContain("the exact pickup time and the exact return time");
    expect(inflectedLabCandidate.text).toContain("Collection is outside the Sherlock Holmes pub");

    const alreadyAsks = guardDraft(
      "Our pickup and return windows are 10:00 to 12:00 or 19:00 to 21:00. Please confirm the exact pickup time and the exact return time for your rental dates.",
      options,
    );
    expect(alreadyAsks.flags.some(flag => flag.type === "EXACT_SCHEDULE_TIME_REQUIRED")).toBe(false);

    const renterGaveExactTimes = guardDraft("That works, I'll check those exact times.", {
      ...options,
      lastRenterMessage: "I can pick it up at 11am in the morning and return it at 19:00 in the evening. Is that okay?",
    });
    expect(renterGaveExactTimes.flags.some(flag => flag.type === "EXACT_SCHEDULE_TIME_REQUIRED")).toBe(false);
  });

  it("answers a location follow-up without repeating the full first reply", () => {
    const first = guardDraft("We're based near Northumberland Street.", {
      history: [], lastRenterMessage: "Is the Shoreditch location correct?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
    });
    const second = guardDraft("That's right, rather than Shoreditch.", {
      history: [{ role: "owner", content: first.text }], lastRenterMessage: "So not Shoreditch?",
      pickupArea: "Northumberland Street area", pickupConfirmed: false,
    });
    expect(first.text).toContain("pickup and return are arranged from the Northumberland Street area");
    expect(second.text).toContain("The area shown on the listing can differ from the handover point for a particular item.");
    expect(second.text).toContain("pickup and return are set up from the Northumberland Street area pickup point");
    expect(second.text).not.toContain("can't arrange a handoff from the location shown on the listing");
    expect(second.text).not.toBe(first.text);
    expect(second.text).not.toMatch(/rather than Shoreditch|postcode|WC2N|discount/i);
    expect(second.text).not.toContain("exact meeting point");
  });

  it("adds the missing account-specific reason when a renter follows up with 'so not Shoreditch?'", () => {
    const result = guardDraft(
      "That's right, collection and return are from the Northumberland Street area in central London rather than Shoreditch. Would that area work for you?",
      {
        history: [{
          role: "owner",
          content: "We're actually based around the Northumberland Street area in central London for collection and return. Does that location work for you?",
        }],
        lastRenterMessage: "so not Shoreditch?",
        pickupArea: "Northumberland Street area",
        pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
        pickupConfirmed: false,
      },
    );

    expect(result.text).toContain("pickup and return are set up from the Northumberland Street area pickup point");
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).not.toMatch(/Shoreditch|WC2N 5DB|Sherlock Holmes/i);
    expect(result.flags.map((flag) => flag.type)).toContain("PICKUP_LOCATION_CORRECTED");
  });

  it("adds the missing handoff boundary to a pickup-only reply about the listed location", () => {
    const result = guardDraft(
      "For this item, collection is only available from the Northumberland Street area. Would that work for you?",
      {
        history: [],
        lastRenterMessage: "The listing says pickup is in Shoreditch. Is that real?",
        pickupArea: "Northumberland Street area",
        pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
        pickupConfirmed: false,
      },
    );

    expect(result.text).toContain("pickup and return are set up from the Northumberland Street area pickup point");
    expect(result.text).toContain("I can see why the listing location is confusing.");
    expect(result.text).not.toMatch(/this account's collection point|on a rental|in repair|out on a set/i);
    expect(result.flags.map((flag) => flag.type)).toContain("PICKUP_LOCATION_CORRECTED");
    expect(result.text).toMatch(/pickup and return are set up from the Northumberland Street area pickup point/i);
  });

  it("removes a bare money offer when the renter only asks whether the listed pickup is real", () => {
    const renterMessage = "Is pickup really in Shoreditch?";
    const result = guardDraft("I can offer £10 off.", {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupConfirmed: false,
      rentalChargeGbp: 35,
    });
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).not.toContain("£10 off");
    expect(result.flags.map((flag) => flag.type)).toContain("TRAVEL_COMPENSATION_GATE");
  });

  it("blocks a postcode leak even when the full pickup address is not repeated", () => {
    const renterMessage = "Could I have the pickup postcode before I book?";
    const result = guardDraft("Pickup is in the Northumberland Street area, WC2N 5DB.", {
      history: [{ role: "renter", content: renterMessage }],
      lastRenterMessage: renterMessage,
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub.",
      pickupPrivacySources: ["10 Northumberland Street, London WC2N 5DB, England, outside the Sherlock Holmes pub."],
      pickupConfirmed: false,
    });
    expect(result.text).toContain("Northumberland Street area");
    expect(result.text).not.toContain("WC2N 5DB");
    expect(result.flags.map((flag) => flag.type)).toContain("PICKUP_LOCATION_CORRECTED");
  });

  it("caps a permitted model offer and shares exact pickup only after confirmation", () => {
    const history = [{ role: "owner" as const, content: "Collection is arranged in the Trafalgar Square area." }];
    const objection = "The Trafalgar Square area works for me, but it is a long way from me; could you help with the travel cost?";
    const result = guardDraft("I can offer a 10% travel discount.", {
      history,
      lastRenterMessage: objection,
      pickupArea,
      pickupAddress: exactPickup,
      pickupConfirmed: false,
      rentalChargeGbp: 35,
    });
    expect(result.text).toContain("£3.50");
    expect(result.text).not.toContain("10% travel discount");

    const confirmed = guardDraft("Collection is in central London.", {
      history,
      lastRenterMessage: "What is the exact pickup point?",
      pickupArea,
      pickupAddress: exactPickup,
      pickupConfirmed: true,
      rentalChargeGbp: 35,
    });
    expect(confirmed.text).toContain(exactPickup);
  });
});

describe("travel-compensation availability phrasing", () => {
  const ownerDisclosure = {
    role: "owner" as const,
    content: "Collection for this rental is arranged in the Northumberland Street area. Would that work for you?",
  };

  it("keeps a verified date-extension total after a natural pickup-area acceptance", () => {
    const area = "Northumberland Street area";
    const history = [
      { role: "owner" as const, content: "For this rental, pickup and return are arranged from the Northumberland Street area. Would collecting and returning there work for your dates?" },
      { role: "renter" as const, content: "Yes, that works for me." },
      { role: "owner" as const, content: "I can offer a one-time £5.00 travel adjustment if that would make collecting and returning from Northumberland Street area workable for your dates." },
      { role: "renter" as const, content: "Yes, that works for me." },
    ];
    const lastRenterMessage = "Could you extend the hire so I return it on 13 December instead? Please tell me the updated total including the £5 travel adjustment.";
    const priceRequest = {
      start_date: "2026-12-12",
      end_date: "2026-12-13",
      items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
    };
    const candidate = "Extending the hire to 13 December (12–13 December, 2 days) would bring the total to £95.00, including the £5.00 travel adjustment. Let me know if you would like me to update the dates for you.";

    expect(assessTravelCompensation({
      history,
      lastRenterMessage,
      pickupArea: area,
      rentalChargeGbp: 50,
    })).toMatchObject({ pickupAreaAccepted: true, alreadyOffered: true });

    const result = guardDraft(candidate, {
      history,
      lastRenterMessage,
      pickupArea: area,
      pickupConfirmed: false,
      rentalChargeGbp: 50,
      priceRequest,
      priceEvidence: [
        {
          names: ["BMPCC 6K Full Frame"],
          kind: "basket",
          total_gbp: 45,
          days: 1,
          quantity: 1,
          items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
          start_date: "2026-12-12",
          end_date: "2026-12-12",
          call_id: "native:current-booking-quote",
          source: "lab_order_quote",
        },
        {
          names: ["BMPCC 6K Full Frame"],
          kind: "basket",
          total_gbp: 95,
          days: 2,
          quantity: 1,
          items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
          start_date: priceRequest.start_date,
          end_date: priceRequest.end_date,
          date_proposal: {
            before_context_key: "current-context",
            from_start_date: "2026-12-12",
            from_end_date: "2026-12-12",
            base_total_gbp: 45,
            base_travel_compensation_gbp: 5,
            travel_compensation_gbp: 5,
            physical_identity_key: "same-rental-kit",
          },
          call_id: "native:date-extension-quote",
          source: "native_lab_date_proposal",
        },
      ],
    });

    expect(result.text).toContain("the total to £95.00, including the £5.00 travel adjustment");
    expect(result.text).toContain("Let me know if you would like me to update the dates");
    expect(result.flags.some((flag) => flag.type === "TRAVEL_COMPENSATION_GATE" && flag.detail.includes("confirm this account's pickup area"))).toBe(false);
    expect(result.flags.filter((flag) => flag.type === "PRICE_HALLUCINATION")).toEqual([]);
  });

  it("recognizes an available travel adjustment and applies the verified one-time cap", () => {
    const priceRequest = {
      start_date: "2026-11-24",
      end_date: "2026-11-24",
      items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
    };
    const result = guardDraft("A 10% travel adjustment to help with the journey is available.", {
      history: [ownerDisclosure],
      lastRenterMessage: "Yes, the Northumberland Street area works, but it is quite far for me. Could you help with the travel cost?",
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
      pickupConfirmed: false,
      rentalChargeGbp: null,
      priceRequest,
      priceEvidence: [{
        names: ["BMPCC 6K Full Frame"],
        kind: "rental",
        total_gbp: 35,
        days: 1,
        quantity: 1,
        start_date: priceRequest.start_date,
        end_date: priceRequest.end_date,
        call_id: "native:verified-lab-quote",
        source: "native_quote",
      }],
    });

    expect(result.text).toContain("£3.50");
    expect(result.text).toContain("one-time");
    expect(result.text).not.toContain("10%");
    expect(result.flags.some((flag) => flag.type === "UNGROUNDED_AVAILABILITY")).toBe(false);
  });

  it("canonicalizes a travel-cost offer before the stock checker treats its origin as an item location", () => {
    const priceRequest = {
      start_date: "2026-12-11",
      end_date: "2026-12-11",
      items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
    };
    const result = guardDraft(
      "I can offer a £5 contribution towards your travel costs from Shoreditch, which brings the total for the day to £45. Let me know if that works for you and you would like to proceed with the booking.",
      {
        history: [ownerDisclosure],
        lastRenterMessage: "Yes, the Northumberland Street area works for me. It is still a long trip from Shoreditch; is there any help with travel costs on the £50 rental?",
        pickupArea: "Northumberland Street area",
        rentalChargeGbp: null,
        priceRequest,
        priceEvidence: [{
          names: ["BMPCC 6K Full Frame"], kind: "rental", total_gbp: 50, days: 1, quantity: 1,
          start_date: priceRequest.start_date, end_date: priceRequest.end_date,
          call_id: "native:verified-lab-quote", source: "native_quote",
        }],
        stockRequest: priceRequest,
        stockEvidence: [],
        hasItemGrounding: false,
      },
    );

    expect(result.text).toContain("one-time £5.00 travel adjustment");
    expect(result.text).not.toContain("£45");
    expect(result.text).not.toContain("from Shoreditch");
    expect(result.flags.some((flag) => flag.type === "UNGROUNDED_AVAILABILITY")).toBe(false);
  });

  it("withholds the offer amount when the verified rental total is missing", () => {
    const result = guardDraft("A 10% travel adjustment to help with the journey is available.", {
      history: [ownerDisclosure],
      lastRenterMessage: "The Northumberland Street area works, but it is quite far for me. Could you help with the travel cost?",
      pickupArea: "Northumberland Street area",
      pickupAddress: "10 Northumberland Street, London WC2N 5DB, outside the Sherlock Holmes pub.",
      pickupConfirmed: false,
      rentalChargeGbp: null,
      priceRequest: {
        start_date: "2026-11-24",
        end_date: "2026-11-24",
        items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }],
      },
      priceEvidence: [{
        names: ["BMPCC 6K Full Frame"],
        kind: "rental",
        base_rate_gbp: 35,
        daily_rate_gbp: 35,
        days: 1,
        quantity: 1,
        start_date: "2026-11-24",
        end_date: "2026-11-24",
        call_id: "native:rate-only",
        source: "native_listing_rate",
      }],
    });

    expect(result.text).toContain("verified rental total");
    expect(result.text).not.toMatch(/£\s?\d|\d+\s?%/);
    expect(result.flags.some((flag) => flag.type === "UNGROUNDED_AVAILABILITY")).toBe(false);
  });
});

describe("collection area before the booking next step",()=>{
 const draft="I've added the kit to your request. Collection is from the Northumberland Street area. When you're ready, you can go ahead and complete your booking. Please submit it from your account.";
 const base={history:[] as {role:"owner"|"renter";content:string}[],lastRenterMessage:"Yes please add the quoted gear",pickupArea:"Northumberland Street area",pickupConfirmed:false,stage:"INQUIRY"};
 it("asks the renter whether the disclosed area works before inviting booking",()=>{
  const result=guardDraft(draft,base);expect(result.text).toContain("Does that collection area work for you?");expect(result.text).not.toContain("complete your booking");expect(result.text).not.toContain("submit it");
 });
 it("allows the next step after the renter explicitly accepts that area",()=>{
  const result=guardDraft(draft,{...base,history:[{role:"owner",content:"Collection is from the Northumberland Street area. Does that work?"}],lastRenterMessage:"Yes, that location works."});
  expect(result.text).toContain("complete your booking");
 });
 it("does not treat agreement to an item as agreement to an unmentioned location",()=>{
  const result=guardDraft(draft,{...base,history:[{role:"owner",content:"Would you like me to add the gear?"}],lastRenterMessage:"Yes please."});
  expect(result.text).not.toContain("complete your booking");
 });
 it("does not repeat an existing area question while removing a premature booking invitation",()=>{
  const text="Collection is from the Northumberland Street area. Does that location work for you? Go ahead and complete the booking.";
  const result=guardDraft(text,base);expect(result.text).toContain("Does that location work for you?");expect(result.text).not.toContain("Does that collection area work for you?");expect(result.text).not.toContain("complete the booking");
 });
 it("keeps a verified amendment quote and its acceptance question while withholding booking submission",()=>{
  const priceEvidence:PriceEvidence[]=[
   {kind:"basket",names:["Sony FX3"],quote_role:"inquiry",total_gbp:252,days:3,start_date:"2026-12-10",end_date:"2026-12-12",items:[{name:"Sony FX3",quantity:2}],call_id:"amendment",source:"native_inquiry_basket"},
   {kind:"rental",names:["Sony FX3"],quote_role:"inquiry",total_gbp:252,quantity:2,daily_rate_gbp:42,days:3,start_date:"2026-12-10",end_date:"2026-12-12",call_id:"amendment:line:1097510",source:"native_inquiry_basket"},
  ];
  const text="For 3 days (10 December 2026 to 12 December 2026):\n- 2 × Sony FX3: £252\nTotal: £252\n\nWould you like me to go ahead and update your request to these dates and kit? Please go ahead and complete your booking.";
  const result=guardDraft(text,{...base,lastRenterMessage:"Could I extend to 12 December and add a second Sony FX3?",priceEvidence,priceRequest:{items:[{name:"Sony FX3",quantity:2}],start_date:"2026-12-10",end_date:"2026-12-12"}});
  expect(result.text).toContain("2 × Sony FX3: £252");
  expect(result.text).toContain("Total: £252");
  expect(result.text).toContain("go ahead and update your request");
  expect(result.text).toContain("Northumberland Street area");
  expect(result.text).not.toContain("complete your booking");
 });
});

it("distinguishes agreeing exact pickup times from asking where collection is",()=>{
 expect(isPickupLocationIntent("Yes, that location works. Can I pick up at 11am and return at 7pm on 29 November?")).toBe(false);
 expect(isPickupLocationIntent("Just checking: is 11:00 pickup and 17:00 return on 11 December possible, with the £5 travel adjustment applied?")).toBe(false);
 expect(isPickupLocationIntent("Can I collect at 11:00 in Shoreditch?")).toBe(true);
 expect(isPickupLocationIntent("Can I pick up in Dalston? ")).toBe(true);
 expect(isPickupLocationIntent("Hi, it says you are based in Shoreditch. Is that correct?")).toBe(true);

  const scheduleReply = guardDraft(
    "11:00 is within our pickup window, but 17:00 is outside our return hours. What exact return time between 19:00 and 21:00 works for you?",
    {
      history: [
        { role: "owner", content: "For this rental, collection and return are arranged from the Northumberland Street area." },
        { role: "renter", content: "That area works for me." },
      ],
      lastRenterMessage: "Just checking: is 11:00 pickup and 17:00 return on 11 December possible?",
      pickupArea: "Northumberland Street area",
      pickupWindows: [{ start: "10:00", end: "12:00" }, { start: "19:00", end: "21:00" }],
    },
  );
  expect(scheduleReply.flags.some((flag) => flag.type === "PICKUP_LOCATION_CORRECTED")).toBe(false);
  expect(scheduleReply.text).toContain("17:00 is outside our return hours");
});

it("explains the equipment handoff on a follow-up instead of merely repeating the area",()=>{
 const result=guardDraft("That's right, not Shoreditch. For this rental, collection is only available from the Northumberland Street area. Once the booking is confirmed, I will send the exact address.",{history:[{role:"owner",content:"For this rental, the equipment is at our pickup point in the Northumberland Street area, so collection is only available there. Does that work?"}],lastRenterMessage:"So not Shoreditch?",pickupArea:"Northumberland Street area",pickupConfirmed:false});
 expect(result.text).toMatch(/pickup and return are set up from the Northumberland Street area pickup point/i);
 expect(result.text).not.toMatch(/only available there/i);expect(result.text).toMatch(/work/i);expect(result.text).not.toMatch(/£|discount/i);
});
it("does not treat 'collection for this equipment is only available' as an explanation",()=>{
 const result=guardDraft("That's correct, not Shoreditch. Collection for this equipment is only available from our Northumberland Street area location. I'll send the exact address when confirmed.",{history:[{role:"owner",content:"For this rental, the equipment is at our pickup point in the Northumberland Street area, so collection is only available there. Does that work?"}],lastRenterMessage:"So not Shoreditch?",pickupArea:"Northumberland Street area",pickupConfirmed:false});
 expect(result.text).toMatch(/pickup and return are set up from the Northumberland Street area pickup point/i);
 expect(result.text).not.toMatch(/only available there/i);expect(result.text).toMatch(/work/i);
});
it("uses a current owner-verified listing reason in the guarded location answer",()=>{
 const result=guardDraft("That's right, pickup is in central London. Does that work?",{
  history:[],lastRenterMessage:"So not Shoreditch?",pickupArea:"Northumberland Street area",
  pickupReason:"The kit is currently allocated to a shoot in Shoreditch and will be returned to our central pickup point",
 });
 expect(result.text).toMatch(/allocated to a shoot in Shoreditch/i);
 expect(result.text).toMatch(/Northumberland Street area/i);
 expect(result.text).toMatch(/work for your dates/i);
});
it("explains an account-area-only listing with its verified handoff arrangement",()=>{
 const result=guardDraft("Can I collect this from Shoreditch?",{
  history:[],lastRenterMessage:"The listing says Shoreditch. Can I collect the BMPCC kit there?",
  pickupArea:"Northumberland Street area",
  pickupReason:"This kit is set up for collection and return from our Northumberland Street area pickup point.",
 });
    expect(result.text).toMatch(/this kit is set up for collection and return from our Northumberland Street area pickup point/i);
 expect(result.text).toMatch(/Northumberland Street area/i);
 expect(result.text).toMatch(/listing location is confusing/i);
 expect(result.text).toMatch(/would collecting and returning in the Northumberland Street area work for your dates/i);
 expect(result.text).not.toMatch(/repair|out on (?:a )?rental|assigned to a set/i);
});
it("answers whether the listed area is a pickup option without claiming it does not exist",()=>{
 const result=guardDraft("No, Shoreditch isn't real. Pickup is central.",{history:[],
  lastRenterMessage:"So not Shoreditch? Do you even have that as a location usually?",
  pickupArea:"Northumberland Street area",pickupConfirmed:false,
  pickupReason:"This kit is set up for collection and return from our Northumberland Street area pickup point.",
 });
 expect(result.text).toMatch(/this kit is set up for collection and return from our Northumberland Street area pickup point/i);
 expect(result.text).not.toMatch(/can't arrange a handoff from/i);
 expect(result.text).toMatch(/would collecting and returning in the Northumberland Street area work for your dates/i);
 expect(result.text).not.toMatch(/Shoreditch (?:isn't|doesn't|does not) (?:real|exist)|fake location/i);
});
it("answers a repeated listing-location challenge instead of replaying the first reply",()=>{
 const first="I can see why the listing location is confusing. For this rental, pickup and return are set up from the Northumberland Street area pickup point. Would collecting and returning in the Northumberland Street area work for your dates?";
 const result=guardDraft(first,{history:[{role:"owner",content:first}],lastRenterMessage:"Oh, is there no way to get it where it is listed? Do you even have that as a location usually?",pickupArea:"Northumberland Street area",pickupConfirmed:false});
 expect(result.text).not.toBe(first);
 expect(result.text).toMatch(/listing area shown can differ from the handover point|area shown on the listing can differ from the handover point/i);
 expect(result.text).toMatch(/Northumberland Street area pickup point/i);
 expect(result.text).toMatch(/collecting and returning/i);
 expect(result.text).not.toMatch(/fake|does not exist|can't arrange a handoff|on another rental|in repair|assigned to a set/i);
});
it("does not run travel-compensation rewrites for a location-only follow-up",()=>{
 const first="Collection for this rental is coordinated from our pickup point in the Northumberland Street area (Central London), rather than Shoreditch. Does that area work for you?";
 const candidate="All handovers for our gear are coordinated through our Northumberland Street area pickup point, so collection is only from there rather than Shoreditch. Would collecting and returning in the Northumberland Street area work for you?";
 const result=guardDraft(candidate,{
  history:[{role:"owner",content:first}],
  lastRenterMessage:"Oh, is there no way to get it where it is listed? Do you even have that as a location usually?",
  pickupArea:"Northumberland Street area",
  pickupConfirmed:false,
 });
 expect(result.text).toBe(candidate);
 expect(result.flags.some((flag)=>flag.type==="TRAVEL_COMPENSATION_GATE")).toBe(false);
 expect(result.text).not.toMatch(/fake|does not exist|can't arrange a handoff|discount|£\d/i);
});
it("requires pickup-area acceptance before an ordinary proceed-with-booking invitation",()=>{
 const result=guardDraft("For 1 day the total is £50. Let me know if you'd like to proceed with the booking.",{
  history:[],lastRenterMessage:"Could you quote the BMPCC kit for 12 December?",
  pickupArea:"Northumberland Street area",pickupConfirmed:false,
 });
 expect(result.text).toContain("For this rental, pickup and return are arranged from the Northumberland Street area.");
 expect(result.text).toMatch(/would that work for your dates/i);
 expect(result.text).not.toMatch(/proceed with the booking/i);
 expect(result.flags.some(flag=>flag.type==="PICKUP_AREA_CONFIRMATION_REQUIRED")).toBe(true);
});
it("removes booking invitations when the account pickup area cannot be verified",()=>{
 const result=guardDraft("Let me know if you'd like to proceed with the booking.",{
  history:[],lastRenterMessage:"Could you quote this for me?",pickupConfirmed:false,
 });
 expect(result.text).not.toMatch(/proceed with the booking/i);
 expect(result.text).toContain("I'll confirm the collection area before you decide.");
});
it("keeps a guarded listing-location correction under the logistics length cap",()=>{
 const result=guardDraft("No, not Shoreditch, but does that location normally exist?",{
  history:[],lastRenterMessage:"So not Shoreditch? Do you even have that as a location usually?",
  pickupArea:"Northumberland Street area",pickupConfirmed:false,
 });
 expect(result.text.length).toBeLessThan(300);
 expect(result.text).toMatch(/pickup and return are set up from the Northumberland Street area pickup point/i);
 expect(result.text).not.toMatch(/only available there/i);
 expect(result.text).toMatch(/listing location is confusing/i);
 expect(result.flags.some(flag=>flag.type==="CONTRACT:maxLength")).toBe(false);
});
it("does not append a second pickup-hours answer when the draft already gives the verified ranges",()=>{
 const result=guardDraft("Sorry for the confusion. For this rental, I can arrange collection and return only from Northumberland Street area; I can't arrange a handoff from Shoreditch. We can't do 9:30pm, but collection is 10am to 12pm or 7pm to 9pm. Would Northumberland Street area work for your dates?",{
  history:[],lastRenterMessage:"Hi, it says you are based in Shoreditch. Is that correct? Can I collect at 9:30pm, or what times work?",
  pickupArea:"Northumberland Street area",pickupConfirmed:false,
  pickupWindows:[{start:"10:00",end:"12:00"},{start:"19:00",end:"21:00"}],
 });
 expect(result.text).toMatch(/21:30 is outside these windows \(10:00 to 12:00 or 19:00 to 21:00\)/i);
 expect(result.text.match(/(?:10am to 12pm|10:00 to 12:00)/gi)).toHaveLength(1);
 expect(result.text.match(/(?:7pm to 9pm|19:00 to 21:00)/gi)).toHaveLength(1);
 expect(result.text.length).toBeLessThan(300);
});
it("combines a listed-location correction and rejected pickup time into one concise answer",()=>{
 const result=guardDraft("Collection should be around Shoreditch. I can't do 9:30pm, but collection is 10am to 12pm or 7pm to 9pm. Would that work?",{
  history:[],lastRenterMessage:"Hi, the listing says you're based in Shoreditch. Can I pick up at 9:30pm? What pickup times do you offer?",
  pickupArea:"Northumberland Street area",pickupConfirmed:false,
  pickupWindows:[{start:"10:00",end:"12:00"},{start:"19:00",end:"21:00"}],
 });
 expect(result.text).toContain("Northumberland Street area");
 expect(result.text).toContain("pickup and return are set up from the Northumberland Street area pickup point.");
 expect(result.text).toContain("21:30 is outside these windows");
 expect(result.text).toContain("10:00 to 12:00 or 19:00 to 21:00");
 expect((result.text.match(/\?/g)||[])).toHaveLength(1);
 expect(result.text.length).toBeLessThan(300);
 expect(result.flags.some(flag=>flag.type==="CONTRACT:maxLength")).toBe(false);
});
it("grounds a second-unit refusal against the failed combined-basket stock receipt",()=>{
 const result=guardDraft("A second unit of BMPCC 6K Full Frame kit isn't available for 12–13 December.",{
  history:[],lastRenterMessage:"Could we change this booking to 12–13 December and make the total quantity two of this same kit?",
  stockRequest:{start_date:"2026-12-12",end_date:"2026-12-13",items:[{name:"BMPCC 6K Full Frame",quantity:2}]},
  stockEvidence:[{item:"BMPCC 6K Full Frame",start_date:"2026-12-12",end_date:"2026-12-13",quantity:2,available:false,free_units:1,checked_at:1795745749420,call_id:"combined-amendment-stock",kind:"camera",owned:true}],
 });
 expect(result.flags.filter(flag=>flag.type==="UNGROUNDED_UNAVAILABILITY")).toEqual([]);
});

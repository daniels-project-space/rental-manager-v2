import {nativeInformationForText,nativeInformationClaimRequest} from "./native_information_blocks";
import type {BudgetPriceCheck} from "./budget_price_check";
import {type ReplacementValueComparison} from "./replacement_value_comparison";
import {rentalReplyPermissions} from "./rental_stage";
import { unsupportedRenterCameraClaims } from "./renter_camera_identity";
import { hasSingleBookingRecord, type BookingRecord } from "./booking_record";
import {assertsOutsideConditional,claimsCurrentOwnerApproval,claimsBookingConfirmation,hasPickupDisclosure,invitesBookingNextStep,unsupportedBookingDateClaims,type BookingDateAuthority} from "./booking_reply_claims";
import type { MinimumRentalContext } from "./minimum_rental";
import { unsupportedCatalogueReadinessClaims, type CatalogueReadinessEvidence } from "./catalogue_readiness";
import { unsupportedSensorIdentityClaims } from "./camera_sensor_comparisons";
import { forbiddenFulfillmentClaims } from "./fulfillment_claims";
import { unsupportedPriceClaims, incompleteSetupQuotes, type PriceEvidence } from "./price_claims";
import { isPickupLocationAvailabilityBoundaryClaim, supportsRentalEligibilityDecline, rentalRefusalSubject, unsupportedStockClaims, type StockReceipt, type StockRequest } from "./stock_claims";
import { requestedIncludedKitEntries, unsupportedKitClaims, type KitEvidence } from "./kit_claims";
import { unsupportedCameraModeClaims, unsupportedBuiltInNDClaims, type CameraEvidence } from "./camera_mode_claims";
import { unsupportedLensFocusClaims, type LensFocusEvidence } from "./lens_focus_claims";
import { renterItemNames } from "./renter_item_names";
import { assessTravelCompensation, hasPickupAreaAcceptance, hasPickupAreaDisclosure, hasPickupAreaMismatchExplanation, isDiscountConcessionOffer, isPickupListingLocationQuestion, isPickupLocationIntent, isTravelCompensationOffer, isTravelConcern, isUnsafePickupLocationClaim, mentionsPickupArea, replaceTravelCompensationOffers, stripPrematureDiscountDiscussion, stripTravelCompensationOffers, verifiedRentalChargeGbp, withoutAuthorizedTravelCompensationClaim } from "./travel_compensation";
import { stripCrossAccountReferenceSentences } from "./cross_account_references";
/**
 * Draft guard — output policing for AI-generated owner replies (Phase 1).
 *
 * A faithful port of the V1 rental bot's FILTER + CONTRACT layers
 * (/home/ubuntu/rental-manager/src/pipeline/{filter,contract,patterns}.ts),
 * adapted for a HUMAN-IN-THE-LOOP draft generator:
 *
 *  - Unambiguous garbage is STRIPPED/REWRITTEN automatically (internal-action
 *    leaks, chain-of-thought, the "Hygglo" platform name, timestamps, markdown,
 *    Leo's we/our→I/my first-person rewrite).
 *  - Judgement calls are FLAGGED, never silently rewritten with canned text —
 *    the owner reviews every draft, so a clear warning beats a guessed fix
 *    (price hallucination, premature confirmation, false action claims,
 *    fabricated quotes, model/substitution confusion, out-of-hours times, …).
 *
 * Pure functions, no Convex/Node deps — safe to import from the draft action.
 * Pickup windows are passed in (owner-editable in Settings) rather than the
 * V1 hardcoded 10-12 / 19-21, and account-specific addresses are NOT injected
 * (they'd be stale); those cases flag instead.
 */

export type FlagSeverity = "critical" | "high" | "medium" | "low";
export type FlagAction = "stripped" | "rewritten" | "flagged";

export interface DraftFlag {
  type: string;
  detail: string;
  severity: FlagSeverity;
  action: FlagAction;
}

export interface GuardResult {
  text: string;
  flags: DraftFlag[];
  confidence: number; // 0..1, derived from UNRESOLVED (flagged) issues only
  modified: boolean;
}

export interface GuardOpts {
  bookingRecord?: BookingRecord;
  replacementValueComparisons?:ReplacementValueComparison[];
  budgetPriceChecks?:BudgetPriceCheck[];
  newInquiry?:boolean;
  catalogueReadinessEvidence?: CatalogueReadinessEvidence[];
  stockEvidence?: StockReceipt[];
  priceEvidence?: PriceEvidence[];
  priceRequest?: StockRequest;
  commercialContext?: MinimumRentalContext;
  stockRequest?: StockRequest;
  /** Reviewed exact-model catalog results, not a tool-use boolean or prose. */
  cameraEvidence?: CameraEvidence[];
  lensEvidence?: LensFocusEvidence[];
  /** Prior turns, oldest→newest. role is the V2 sender ("owner"/"renter"). */
  history: { role: "owner" | "renter"; content: string }[];
  /** The renter's most recent message (drives time/intent checks). */
  lastRenterMessage: string;
  /** Native renter messages only, oldest to newest, independent of owner prose. */
  renterCameraMessages?: string[];
  /** Account slug (leo / dbcinema / diogo / …). */
  account?: string;
  /** Lowercased rental stage (booked / confirmed / completed / …). */
  stage?: string;
  /** True when a Native basket/booking transition succeeded this turn (Lab sim). */
  bookingModified?: boolean;
  /** True when REAL co-rental counts were supplied for something discussed. */
  hasPairingData?: boolean;
  /** Owner-configured pickup/return windows, "HH:MM". Empty = skip time checks. */
  pickupWindows?: { start: string; end: string }[];
  /** Per-account vague pickup area; exact address remains separately gated. */
  pickupArea?: string | null;
  /** Current, owner-verified item-specific reason; never inferred from prose. */
  pickupReason?: string | null;
  /** Exact meeting point; only shared when pickupConfirmed is true. */
  pickupAddress?: string | null;
  pickupConfirmed?: boolean;
  /** Current account's delivery capability, established by a scoped tool receipt. */
  deliveryCapability?: "pickup_only";
  /** Verified rental charge excluding delivery; unknown means no travel offer. */
  rentalChargeGbp?: number | null;
  /** Accounts that speak in the first person singular ("I", not "we"). */
  firstPerson?: boolean;
  /** Grounding facts (Phase 2). Optional — price/model checks no-op without it. */
  factPack?: {
    pricing?: {
      itemPrices?: { name: string; min: number; max: number }[];
      /** Add-on prices the fact pack itself offered — see the check below. */
      offeredPrices?: number[];
      /** Verified account-and-basket-specific round-trip delivery fee. */
      deliveryFeeGbp?: number | null;
    };
    verifiedListingItem?: string;
    /** Native inventory exclusions, never model-provided names or stock receipts. */
    marketingItems?: string[];
    lowValueInstruction?: string;
    /**
     * Items we hold NO kit/"what's included" data for. Any specific claim
     * about what such an item ships with is fabricated by definition.
     *
     * Added 2026-08-21: the BMPCC 6K Pro has zero listing mappings, so
     * get_listing_context correctly returned whats_included=null and the
     * prompt explicitly said not to invent contents — and the model still
     * told a renter it "comes with batteries, charger, and SSD". A prompt
     * instruction is not enforcement; this is.
     */
    itemsWithoutKitData?: string[];
    kitEvidence?: KitEvidence[];
  };
  /** Real per-item availability for the rental dates (verify.ts cross-check). */
  availability?: { items: { name: string; available: boolean; quantity?: number; free_units?: number | null }[] };
  /** True once the owner has actually approved the booking — so an accurate
   *  "I've approved your request" is not mis-flagged as a false action claim. */
  ownerApproved?: boolean;
  /** Native configured pickup details, never model-provided strings. */
  pickupPrivacySources?: string[];
  rentalPermissions?: ReturnType<typeof rentalReplyPermissions>&{booking_dates?:BookingDateAuthority};
  /** Booked items we can't fulfil (marketing/SEO listing, not owned). The draft
   *  must not confirm them. */
  unfulfillableItems?: string[];
  /** Whether we have ANY item-level grounding (real availability / specs /
   *  pricing). When false, the draft must ask — never assert availability,
   *  stock, or price.
   *
   *  NOTE: this is computed BEFORE the agent runs, from prefetched context
   *  only. It cannot see grounding the agent established DURING the turn — see
   *  `groundedDuringTurn` below, which is the thing to reach for. */
  hasItemGrounding?: boolean;
  /**
   * What the turn ITSELF established, per claim.
   *
   * `hasItemGrounding` answers "did we happen to have anything prefetched?"
   * and arms four rules off that one answer. But a thread whose item never
   * resolved up front is exactly the thread where the agent goes and looks
   * things up — so the rules were judging the reply against what we knew
   * before the work was done, and withholding answers built from real tool
   * results. A renter writing "happy to proceed" got silence.
   *
   * Each flag means "a tool supplied this class of fact during this turn", so
   * each rule can ask whether ITS OWN claim is grounded instead of sharing one
   * coarse verdict. Absent/false keeps the old strict behaviour — a claim with
   * nothing behind it is still caught.
   */
  groundedDuringTurn?: {
    /** May assert something IS free — needs the actual dates checked. */
    availability?: boolean;
    /**
     * May assert something is NOT free.
     *
     * Deliberately separate from `availability`, because the two are not
     * equally dangerous. The calendar we already read tells us an item is out
     * right now, and the fact pack instructs the bot to say so — but a positive
     * "yes, free for your dates" is not grounded until those dates are checked,
     * and a false yes is how a renter turns up to gear that isn't there.
     */
    unavailability?: boolean;
    price?: boolean;
    specs?: boolean;
  };
}

// ── Shared patterns (from patterns.ts) ────────────────────────────

const QUALIFY_PATTERNS: RegExp[] = [
  /(?:what|which)(?:'s| is| kind of| type of)?\s*(?:the |your )?\s*(?:shoot|project|production|film|video|gig)\s*(?:for|about|type|going to be)?\??/i,
  /(?:what|which) (?:kind|type|sort) of (?:shoot|project|production|film|video|gig|work)\b/i,
  /(?:what|which) are you (?:shooting|filming|working on|planning|using (?:it|them|the gear) for)\??/i,
  /what(?:'s| is) (?:it|this|the shoot|the project) for\??/i,
  /that way I can (?:suggest|recommend|help|advise)/i,
];
const SHOOT_QUESTION_PATTERN = /\bwhat(?:'s| is) the shoot for\b/i;

// ── Severity map ──────────────────────────────────────────────────

const SEVERITY: Record<string, FlagSeverity> = {
  INTERNAL_ACTION: "critical",
  FIRST_PERSON_STYLE: "low",
  EMPTY_DRAFT: "critical",
  CAMERA_MODE_HALLUCINATION: "critical",
  CAMERA_COMPARISON_HALLUCINATION: "critical",
  CAMERA_FEATURE_HALLUCINATION: "critical",
  // High, not critical: it misleads but does not create a wrong booking.
  INVENTED_POPULARITY: "high",
  // Delivery is a material booking cost; a mismatch must stop the draft.
  UNGROUNDED_DELIVERY_FEE: "critical",
  DELIVERY_QUOTE_MISREPRESENTATION: "critical",
  CHAIN_OF_THOUGHT: "critical",
  PRICE_HALLUCINATION: "critical",
  // Same class as a hallucinated price: the renter plans around it and turns
  // up to find the card/charger isn't in the bag. Critical ⇒ escalates to
  // Daniel rather than going out fabricated.
  KIT_HALLUCINATION: "critical",
  FALSE_ACTION_CLAIM: "critical",
  PREMATURE_CONFIRMATION: "critical",
  PICKUP_DETAILS_EARLY: "critical",
  MARKETING_ITEM_AVAILABLE: "critical",
  EQUIPMENT_SUBSTITUTION: "critical",
  FABRICATED_QUOTE: "critical",
  UNFULFILLABLE_BOOKING: "critical",
  UNGROUNDED_AVAILABILITY: "critical",
  UNGROUNDED_UNAVAILABILITY: "critical",
  UNGROUNDED_CATALOGUE_READINESS: "critical",
  UNGROUNDED_PRICE: "critical",
  VERIFICATION_CIRCUMVENTION: "critical",
  LOCATION_ASK_FOR_DISCOUNT: "high",
  TRAVEL_COMPENSATION_GATE: "high",
  PICKUP_LOCATION_CORRECTED: "high",
  CROSS_ACCOUNT_REFERENCE: "high",
  UNGROUNDED_SPEC: "high",
  LENS_FOCUS_HALLUCINATION: "high",
  RENTER_CAMERA_IDENTITY_UNVERIFIED: "high",
  BOOKING_RECORD_UNVERIFIED: "high",
  AVAILABILITY_CONTRADICTION: "high",
  PHYSICAL_PRESENCE: "high",
  MISSED_ARRIVAL: "high",
  INVALID_TIME_ACCEPTED: "high",
  ACCESSORY_CHARGED_SEPARATELY: "high",
  SELF_CONTRADICTION: "high",
  GEAR_RECEIPT_CONFIRMED: "high",
  NON_INVENTORY_ADDON: "high",
  TIMING_CAPITULATION: "high",
  LOW_VALUE_BLOCK: "high",
  MINIMUM_POLICY_DISCLOSURE: "critical",
  PLATFORM_LEAK: "medium",
  PROACTIVE_DELIVERY: "medium",
  QUALIFY_QUESTION_SPAM: "medium",
  TIME_LOGIC: "medium",
  PROACTIVE_EXTRA_DAY_WARNING: "medium",
  VAGUE_CONFIRMED_LOCATION: "medium",
  TIME_WITHOUT_LOCATION: "medium",
  CONTRACT: "medium",
  TIMESTAMP: "low",
  FORMATTING: "low",
};

const sev = (type: string): FlagSeverity =>
  SEVERITY[type] ?? SEVERITY[type.split(":")[0]] ?? "medium";

// ── Time helpers ──────────────────────────────────────────────────

function hhmmToMin(s: string): number | null {
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hours = Number(m[1]), minutes = Number(m[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/** Build [startMin,endMin] ranges from owner pickup windows. */
function windowRanges(
  windows?: { start: string; end: string }[],
): [number, number][] {
  if (!windows) return [];
  const out: [number, number][] = [];
  for (const w of windows) {
    const a = hhmmToMin(w.start);
    const b = hhmmToMin(w.end);
    if (a != null && b != null && b >= a) out.push([a, b]);
  }
  return out;
}

const inAnyWindow = (t: number, ranges: [number, number][]): boolean =>
  ranges.some(([a, b]) => t >= a && t <= b);

function parseTimeToMinutes(timeStr: string): number | null {
  const cleaned = timeStr.trim().toLowerCase();
  const match = cleaned.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!match) return null;
  let hours = parseInt(match[1]);
  const minutes = match[2] ? parseInt(match[2]) : 0;
  const meridiem = match[3];
  if (minutes > 59 || (meridiem ? hours < 1 || hours > 12 : hours > 23)) return null;
  if (meridiem === "pm" && hours < 12) hours += 12;
  if (meridiem === "am" && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

/** A model may render continuous opening ranges as comma-separated times.
 * Repair only a parenthesized pickup-hours list whose pairs exactly match the
 * configured windows; individual appointments and unknown hours stay intact. */
function clarifyPickupWindowPairs(text:string,ranges:[number,number][]) {
 if (!ranges.length) return text;
 return text.replace(/\(([^()\n]+)\)/g,(whole:string,inner:string,offset:number)=>{
  const prefix=text.slice(Math.max(0,offset-180),offset).split(/(?<=[.!?])\s+/).at(-1)??"";
  if(!/\b(?:pickup|pick[ -]?up|collect(?:ion)?|return|drop[ -]?off|opening|windows?|hours)\b/i.test(prefix))return whole;
  const time="(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)|\\d{1,2}:\\d{2})";
  const pair=new RegExp(`(${time})\\s*,\\s*(${time})`,"gi");
  let invalid=false,count=0;
  const replaced=inner.replace(pair,(_pair:string,start:string,end:string)=>{
   const a=parseTimeToMinutes(start),b=parseTimeToMinutes(end);
   if(a===null||b===null||!ranges.some(([x,y])=>x===a&&y===b)){invalid=true;return _pair;}
   count++;return `${start.trim()} to ${end.trim()}`;
  });
  const remainder=inner.replace(pair,"").replace(/\b(?:and|or)\b|[,;\s]/gi,"");
  return count>0 && !invalid && !remainder ? `(${replaced})` : whole;
 });
}

type ScheduleEndpoint = "pickup" | "return";

const SCHEDULE_ENDPOINT_WORDS: Record<ScheduleEndpoint, string> = {
  pickup: String.raw`(?:pick(?:ing)?(?:\s+it)?\s+up|pickup|collect(?:ing|ion)?)`,
  return: String.raw`(?:return(?:ing)?|drop(?:ping)?(?:\s+(?:it\s+)?)?off|dropoff)`,
};

const VAGUE_TIME_OF_DAY = String.raw`(?:early\s+morning|late\s+morning|morning|early\s+afternoon|late\s+afternoon|afternoon|early\s+evening|late\s+evening|evening|tonight|midday|noon|lunch(?:time)?|later(?:\s+in)?\s+the\s+day|after\s+lunch|before\s+lunch)`;
const EXPLICIT_CLOCK_TIME = String.raw`(?:\d{1,2}:\d{2}\s*(?:a\.?m\.?|p\.?m\.?)?|\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?))`;

/**
 * A broad period such as "morning" or "late afternoon" is not a handoff
 * appointment. Keep this check at the shared draft boundary so production
 * replies and Lab replies follow the same exact-time contract.
 */
function vagueScheduleEndpoints(message:string):ScheduleEndpoint[] {
  return (Object.keys(SCHEDULE_ENDPOINT_WORDS) as ScheduleEndpoint[]).filter(endpoint=>{
    const action=SCHEDULE_ENDPOINT_WORDS[endpoint];
    const vagueWithAction=new RegExp(
      String.raw`(?:\b${action}\b[^.!?\n]{0,80}\b${VAGUE_TIME_OF_DAY}\b|\b${VAGUE_TIME_OF_DAY}\b[^.!?\n]{0,80}\b${action}\b)`,
      "i",
    );
    if(!vagueWithAction.test(message))return false;
    const exactWithAction=new RegExp(
      String.raw`(?:\b${action}\b[^.!?\n]{0,80}\b${EXPLICIT_CLOCK_TIME}\b|\b${EXPLICIT_CLOCK_TIME}\b[^.!?\n]{0,80}\b${action}\b)`,
      "i",
    );
    return !exactWithAction.test(message);
  });
}

function replyAsksExactScheduleTime(text:string,endpoint:ScheduleEndpoint):boolean {
  const action=SCHEDULE_ENDPOINT_WORDS[endpoint];
  const exactRequest=/\bexact\b|\bspecific\s+(?:clock\s+)?time\b/i;
  const requestLanguage=/\b(?:what|which|please|could you|can you|would you|let me know|tell me|send me|share|provide|i need|we need)\b/i;
  return text.split(/(?<=[.!?])\s+(?=[A-Z“"'(])|\n+/).some(sentence=>
    exactRequest.test(sentence)&&requestLanguage.test(sentence)&&new RegExp(String.raw`\b${action}\b`,"i").test(sentence),
  );
}

function exactSchedulePrompt(endpoints:ScheduleEndpoint[],windowText:string):string {
  const requested=endpoints.map(endpoint=>`the exact ${endpoint} time`).join(" and ");
  if(windowText)
    return `Our configured pickup and return windows are ${windowText}. Please confirm ${requested} for your rental dates within those windows; they are availability windows, not confirmed handoff times.`;
  return `Please confirm ${requested} for your rental dates and within our opening hours; a broad time of day does not confirm the handoff.`;
}

// ── Main entry ────────────────────────────────────────────────────

export function guardDraft(draft: string, opts: GuardOpts): GuardResult {
  const flags: DraftFlag[] = [];
  const permissions=opts.rentalPermissions??(opts.stage?rentalReplyPermissions(opts.stage):undefined);
  let text = draft;
  const crossAccountReferenceWasPresent = stripCrossAccountReferenceSentences(draft).removed;
  const push = (type: string, detail: string, action: FlagAction) =>
    flags.push({ type, detail, severity: sev(type), action });

  // 0. LEAKED REASONING TAGS — strip <think>…</think> blocks + stray tags that
  // some models emit (e.g. a draft starting with "</think>").
  if (/<\/?think>|<\/?reasoning>/i.test(text)) {
    text = text
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
      .replace(/<\/?think>|<\/?reasoning>/gi, "")
      .trim();
    push("CHAIN_OF_THOUGHT", "Stripped leaked reasoning tag", "stripped");
  }

  // TYPOGRAPHIC APOSTROPHES. 78 patterns in this file spell contractions with
  // an ASCII apostrophe ("I'?ll", "it'?s", "don'?t"), but the model writes the
  // curly U+2019 — so every one of those rules silently failed to match. The
  // guard looked strict and was not: "I'll confirm the booking" and "I'll get
  // it approved" both walked straight through FALSE_ACTION_CLAIM. Normalise
  // once, here, rather than touching 78 regexes (and every future one).
  const deSmart = (v: string) =>
    v.replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"');
  text = deSmart(text);

  const account = opts.account;
  const stage = opts.stage?.toLowerCase();
  const message = deSmart(opts.lastRenterMessage ?? "");
  const ranges = windowRanges(opts.pickupWindows);
  const clarifiedHours=clarifyPickupWindowPairs(text,ranges);
  if(clarifiedHours!==text){text=clarifiedHours;push("PICKUP_WINDOWS_CLARIFIED","Clarified confirmed continuous pickup windows", "rewritten");}
  const factPack = opts.factPack;
  // V1 filter expects user/assistant roles.
  const history = opts.history.map((m) => ({
    role: m.role === "owner" ? "assistant" : "user",
    content: deSmart(m.content),
  }));

  // Markdown emphasis is not a stage direction. Match a complete same-line
  // emphasis span, then require explicit backstage language. In particular,
  // "internally" in a recording spec must never delete an offer between bullets.
  let strippedInternalNote = false;
  text = text.replace(/(\*{1,2})([^*\n]+)\1/g, (span, _marker, content: string) => {
    const internalNote = /\b(?:internal|owner|team)\s*(?:note|memo|action|only)\b|\b(?:notify|inform|alert|contact|message|send|forward|escalat\w*)\b[^.!?\n]*\b(?:Daniel|Telegram|owner|team)\b/i.test(content);
    if (!internalNote) return span;
    strippedInternalNote = true;
    return "";
  });
  if (strippedInternalNote) push("INTERNAL_ACTION", "Stripped internal action note", "stripped");

  // 1b. PLAIN-TEXT INTERNAL LEAKS — STRIP
  const internalPlainPatterns = [
    /CRITICAL\s*(?:SECURITY\s*)?ALERT[^.!?\n]*/gi,
    /INTERNAL\s*(?:NOTE|MEMO|ACTION)[^.!?\n]*/gi,
    /MANDATORY\s*DELIVERY\s*(?:RULE|POLICY)[^.!?\n]*/gi,
    /\[INTERNAL\][^.!?\n]*/gi,
    /\[ESCALATION\][^.!?\n]*/gi,
    /DRAFT\s*REPLY\s*:/gi,
  ];
  for (const p of internalPlainPatterns) {
    if (p.test(text)) {
      text = text.replace(p, "").replace(/\n{3,}/g, "\n\n").trim();
      push("INTERNAL_ACTION", "Stripped plain-text internal leak", "stripped");
    }
  }

  // 1c. CROSS-ACCOUNT NAME LEAK (Leo claims to be the owner) — REWRITE
  if (account === "leo" && /\bDaniel\b/.test(text)) {
    text = text.replace(
      /\b(with|to|from|for|by|contact|notify|notifying|ask|tell|reach)\s+Daniel\b/gi,
      "$1 me",
    );
    text = text.replace(/\bDaniel's\b/g, "my");
    text = text.replace(/\bDaniel\b/g, "I");
    push("INTERNAL_ACTION", 'Replaced "Daniel" with first-person', "rewritten");
  }

  // 1d. FIRST-PERSON SINGULAR: we/our → I/my — REWRITE
  if (opts.firstPerson && /\b(we|our)\b/i.test(text)) {
    // NOTE (2026-08-17, real bug found via the Lab): the apostrophe MUST be
    // required here, not optional. `\bwe'?re\b` also matches the plain word
    // "were" (we+re with no apostrophe), and `\bwe'?ll\b` also matches
    // "well" (we+ll) -- both real, common English words. With `'?` this
    // rewrite was silently corrupting text: "goes really well" became
    // "goes really I'll", and any past-tense "were" became "I'm". Reproduced
    // live: a real draft shipped with exactly this corruption.
    text = text.replace(/\bwe['’]ve\b/gi, "I've");
    text = text.replace(/\bwe aren['’]t\b/gi, "I'm not");
    text = text.replace(/\bwe are\b/gi, "I am");
    text = text.replace(/\bwe['’]d\b/gi, "I'd");
    text = text.replace(
      /\bwe['’]re (separate|different|independent|distinct|two|not the same|not related)\b/gi,
      "they're $1",
    );
    text = text.replace(/\bwe['’]re\b/gi, "I'm");
    text = text.replace(/\bwe['’]ll\b/gi, "I'll");
    text = text.replace(
      /\bwe (have|can|do|offer|provide|also|stock|carry|include|don'?t|did|are|get|will|should|could|would|need)\b/gi,
      "I $1",
    );
    text = text.replace(/\bour\b/gi, word => word === "OUR" ? "MY" : word[0] === "O" ? "My" : "my");
    text = text.replace(/\bWe\b/g, "I");
    text = text.replace(/\bwe\b/g, "I");
    text = text.replace(/\bI'm I\b/g, "I'm");
    text = text.replace(/\bI I\b/g, "I");
    text = text.replace(/\bI'm\.\s*/g, "");
    text = text.replace(
      /\bI'm (separate|different|independent|distinct)\b/gi,
      "they're $1",
    );
    push("FIRST_PERSON_STYLE", 'Rewrote "we/our" to "I/my"', "rewritten");
  }

  // 1e. CHAIN-OF-THOUGHT LEAK — STRIP
  const cot = detectAndStripChainOfThought(text);
  if (cot.stripped) {
    text = cot.cleanText;
    push(
      "CHAIN_OF_THOUGHT",
      cot.details[0] ?? "Stripped leaked reasoning",
      "stripped",
    );
  }

  // 1f. VERIFICATION-CIRCUMVENTION ADVICE — STRIP
  // Found live via the Lab (2026-08-17): asked how Hygglo's ID verification
  // works, the bot correctly deferred to Hygglo support, then ALSO added
  // "if you know someone with a verified account, they can place the request
  // mentioning it's for you, sometimes that sidesteps the hold" — coaching
  // the renter to book under someone else's verified identity. Not grounded
  // in any real rule/FAQ; real liability exposure (identity/fraud, TOS,
  // insurance) for the host account. No existing filter caught it. Strip the
  // whole offending sentence rather than just flag — this class of advice
  // must never reach the owner as something to "catch on review".
  const VERIFICATION_CIRCUMVENTION_PATTERNS: RegExp[] = [
    /\bsomeone(?:\s+else)? (?:you know )?with a verified account\b/i,
    /\b(?:use|borrow) (?:someone else'?s|another(?:'s)?|a friend'?s|a family member'?s) (?:verified )?account\b/i,
    /\b(?:sidesteps?|bypass(?:es)?|gets? around|skips?|avoids?|circumvents?|works? around)\s+(?:the\s+)?(?:verification|id\s*check|identity\s*check|the\s*hold)\b/i,
    /\bplace (?:the |your )?(?:request|order|booking) (?:mentioning|saying) it'?s for you\b/i,
  ];
  if (VERIFICATION_CIRCUMVENTION_PATTERNS.some((p) => p.test(text))) {
    const sentences = text.split(/(?<=[.!?])\s+/);
    const kept = sentences.filter(
      (s) => !VERIFICATION_CIRCUMVENTION_PATTERNS.some((p) => p.test(s)),
    );
    if (kept.length !== sentences.length) {
      text = kept.join(" ").trim();
      push(
        "VERIFICATION_CIRCUMVENTION",
        "Stripped advice to circumvent Hygglo identity verification (e.g. using someone else's verified account)",
        "stripped",
      );
    }
  }

  // 2. PLATFORM NAME LEAK — REWRITE
  if (/\bHygglo\b/gi.test(text)) {
    text = text.replace(/\bHygglo\b/gi, "the platform");
    push("PLATFORM_LEAK", 'Replaced "Hygglo" with "the platform"', "rewritten");
  }
  text = text
    .replace(/\bthe the platform\b/gi, "the platform")
    .replace(/\bthe platform platform\b/gi, "the platform")
    .replace(/\bthe platform the platform\b/gi, "the platform");

  // 3. PHYSICAL PRESENCE CLAIMS — STRIP (or flag if it's the whole reply)
  const physicalPresencePatterns = [
    /\bI'?m here with your (gear|kit|equipment|lens|camera)\b/i,
    /\bjust (grabbed|picked up|got) (the|your) (gear|kit|lens|camera|equipment)\b/i,
    /\b(arriving|arrived) with (the|your) (gear|kit|equipment)\b/i,
    /\bI'?ll (come|bring|carry|hand) (it |the gear |your gear |everything )?(out|over|to you|down)\b/i,
    /\bcoming out to (you|meet you) (now|with)\b/i,
    /\bjust arrived with your\b/i,
    /\bI'?ve got (the|your) (gear|kit|equipment|lens|camera) (here|ready|with me)\b/i,
    /\bdon'?t have a phone with me\b/i,
    /\bI'?m (bringing|carrying) (the|your|it)\b/i,
    /\bon my way\b|\bI(?:\'m| am|\'ll| will) (?:heading (?:to|over|there)|coming (?:over|to|now))\b/i,
    /\bbe with you in\b/i,
    /\bI'?ll (be there|meet you|wait for you|come to you)\b/i,
    /\bI'?m (at|by|near|outside|waiting|here)\b/i,
    /\bspotted you\b/i,
    /\bsee you (in|shortly|soon|there)\b/i,
    /\bjust (parking|arrived|pulled up|getting out)\b/i,
    /\bI'?ll wait (for you |here )/i,
  ];
  for (const p of physicalPresencePatterns) {
    if (p.test(text)) {
      const sentences = text.split(/(\n+|(?<=[.!?])\s+)/);
      const cleaned = sentences.map((s) => p.test(s) ? "" : s).join("").trim();
      if (cleaned && cleaned !== text.trim()) {
        text = cleaned.replace(/\n{3,}/g, "\n\n");
        push("PHYSICAL_PRESENCE", "Stripped physical-presence claim", "stripped");
      } else {
        push("PHYSICAL_PRESENCE", "Physical-presence claim detected", "flagged");
      }
    }
  }

  // 4. FABRICATED RENTER QUOTES — FLAG
  const quotePatterns = [
    /you (?:said|mentioned|told me|asked about|indicated|noted|specified) (?:that )?(?:the |your |a )?(.{5,60}?)(?:\.|,|!|\?|$)/gi,
    /earlier (?:you|in our chat) (?:said|mentioned|asked|told|indicated) (.{5,60}?)(?:\.|,|!|\?|$)/gi,
  ];
  const renterMessages = history
    .filter((m) => m.role === "user")
    .map((m) => m.content.toLowerCase())
    .join(" ");
  for (const p of quotePatterns) {
    p.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.exec(text)) !== null) {
      const claimed = m[1]?.trim().toLowerCase();
      if (!claimed || claimed.length < 5) continue;
      const words = claimed.split(/\s+/).filter((w) => w.length > 3);
      if (renterMessages.length > 0 && !words.some((w) => renterMessages.includes(w))) {
        push(
          "FABRICATED_QUOTE",
          `Claims renter said "${m[1]?.trim()}" — not found in their messages`,
          "flagged",
        );
      }
    }
  }

  // 5. TIME SLOT LOGIC — FLAG (bot rejects a time inside its own stated window)
  const timeSlotRejection =
    /(?:my|our|the) slots? (?:are|is) (\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*(?:to|-)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i;
  const rej = text.match(timeSlotRejection);
  if (rej) {
    const a = parseTimeToMinutes(rej[1]);
    const b = parseTimeToMinutes(rej[2]);
    const rt = message.match(/(\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)?)\b/i);
    if (rt && a != null && b != null) {
      const t = parseTimeToMinutes(rt[1]);
      if (
        t != null &&
        t >= a &&
        t <= b &&
        /\b(outside|can'?t|not available|doesn'?t work|won'?t work|not within|instead)\b/i.test(
          text,
        )
      )
        push(
          "TIME_LOGIC",
          `Rejected ${rt[1]} as outside ${rej[1]}-${rej[2]} but it's within range`,
          "flagged",
        );
    }
  }

  // 6. SELF-CONTRADICTION vs last owner message — FLAG
  const assistantMsgs = history
    .filter((m) => m.role === "assistant")
    .map((m) => m.content.toLowerCase());
  if (assistantMsgs.length > 0) {
    const last = assistantMsgs[assistantMsgs.length - 1];
    const av = /\b(available|in stock|I'?ve got|we'?ve got|I have|we have)\b/i.test(text);
    const un = /\b(out of stock|unavailable|not available|don'?t have|can'?t get)\b/i.test(text);
    const pAv = /\b(available|in stock|i'?ve got|we'?ve got|i have|we have)\b/i.test(last);
    const pUn = /\b(out of stock|unavailable|not available|don'?t have)\b/i.test(last);
    if (un && pAv && !av)
      push("SELF_CONTRADICTION", "Previously said available, now unavailable", "flagged");
    if (av && pUn && !un)
      push("SELF_CONTRADICTION", "Previously said unavailable, now available", "flagged");
  }

  // 7. TIMESTAMPS — STRIP
  const tsPattern =
    /\[(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+\d{1,2}\s+\w+\s+\d{1,2}:\d{2}\]\s*/gi;
  if (tsPattern.test(text)) {
    text = text.replace(tsPattern, "");
    push("TIMESTAMP", "Stripped embedded timestamps", "stripped");
  }

  // 8. MARKETING-ONLY ITEM CLAIMED AVAILABLE — FLAG (factPack-gated)
  const marketingItems = factPack?.marketingItems ?? [];
  const fulfillmentNames=[...(opts.stockEvidence??[]).map(r=>r.item),...(opts.stockRequest?.items??[]).flatMap(i=>[i.name,...(i.aliases??[]),...(i.components??[]).map(c=>c.name)]),
    ...(opts.availability?.items??[]).map(i=>i.name),...(factPack?.pricing?.itemPrices??[]).map(i=>i.name),...(opts.priceEvidence??[]).filter(e=>e.kind==="rental").flatMap(e=>e.names)];
  for(const item of forbiddenFulfillmentClaims(text,marketingItems,fulfillmentNames)) {
    push("MARKETING_ITEM_AVAILABLE", `Claims marketing-only item "${item}" can be fulfilled`, "flagged");
  }

  // 8b. Compare each item's local clause, not unrelated claims elsewhere.
  // "FX3 is available, but the lens is unavailable" must not let a negative
  // about the lens erase a false positive about FX3 (or flag a correct split).
  if (opts.stockEvidence === undefined && opts.availability?.items?.length) {
    const clauses = text.split(/[;!?]\s*|\.\s+|\s+(?:but|however|while|whereas|as the)\s+/i);
    for (const it of opts.availability.items) {
      for (const clause of clauses) {
        const nameIndex = clause.toLowerCase().indexOf(it.name.toLowerCase());
        if (nameIndex < 0) continue;
        const unitsMatch = clause.slice(0, nameIndex).match(/\b(\d+|one|two|three|four|both|single)\s*(?:x|×)?\s*$/i);
        const words: Record<string, number> = { one: 1, single: 1, two: 2, both: 2, three: 3, four: 4 };
        const statedUnits = unitsMatch ? words[unitsMatch[1].toLowerCase()] ?? Number(unitsMatch[1]) : undefined;
        // A failed two-unit request can still prove one unit free. Repairs,
        // blackouts and vacation are already deducted from the receipt capacity.
        const checkedAvailable = statedUnits != null && typeof it.free_units === "number"
          ? it.free_units >= statedUnits : it.available;
        const negative = !isPickupLocationAvailabilityBoundaryClaim(clause) && /\b(not available|unavailable|isn'?t available|aren'?t available|out of stock|booked out|fully booked|already booked|currently rented|all booked|none (?:left|available))\b/i.test(clause);
        const positive = !negative && /\b(available|in stock|i'?ve got|i have|free for|ready for|can do|yep,? got)\b/i.test(clause);
        if ((checkedAvailable && negative) || (!checkedAvailable && positive)) push(
          "AVAILABILITY_CONTRADICTION",
          `Draft contradicts the checked availability of ${it.name}: "${clause.trim().slice(0, 150)}"`,
          "flagged",
        );
      }
    }
  }

/** Hoisted so the flag can quote the exact sentence that tripped it. */
const ASSERTS_AVAIL_RE =
  /\b(?:it'?s|that'?s|they'?re|these are|those are)\s+(?:all\s+)?(?:available|free|in stock)\b|\byeah,?\s*(?:it'?s|that'?s|they'?re|we'?ve got|i'?ve got)\b|\bavailable\s+(?:for|from|on|today|tomorrow|those|that|this|the\s+\d)\b|\bin stock\b|\b(?:we'?ve|i'?ve)\s+got\s+\d|\bfree\s+for\s+(?:those|that|the|today|tomorrow|your)\b/i;

  // A positive result for an alternative cannot authorize a false negative
  // about the requested item. Check actual assertions even with price/spec
  // grounding, and treat negative claims as equally consequential.
  const negativeStock = /\b(?:(?:isn'?t|aren'?t|is not|are not|not)\s+available|unavailable|out of stock|booked out|fully booked|already booked|currently rented|all booked|none (?:left|available))\b/i;
  const assertsUnavailable = text.split(/(?<=[.!?])\s+|\n+|;\s*|,\s+|\s+(?:but|however|whereas)\s+/i).some(sentence => {
    if (/\b(?:check|verify|confirm|know|unsure|uncertain|not sure)\b[^.!?]{0,70}\b(?:whether|if)\b/i.test(sentence)) return false;
    const refusal=rentalRefusalSubject(sentence);
    if (refusal) return !supportsRentalEligibilityDecline(sentence,opts.stockRequest ?? {items:[]},marketingItems);
    const match = negativeStock.exec(sentence);
    if (!match) return false;
    if (isPickupLocationAvailabilityBoundaryClaim(sentence)) return false;
    const subject = sentence.slice(0, match.index);
    // Equipment stock is separate from a recording feature or pickup policy.
    // "4K isn't available on the A7 II" is not a claim that its body is out.
    if (/\b(?:4k(?:\s+recording)?|raw(?:\s+recording)?|autofocus|recording\s+mode|discounts?|payments?|verification)\s*(?:is|are)?\s*$/i.test(subject) || /\b(?:pickup|collection|delivery)(?:\s+(?:slot|time|window))?\b[^,;.!?]{0,40}$/i.test(subject)) return false;
    return assertsOutsideConditional(sentence, negativeStock) &&
      !supportsRentalEligibilityDecline(sentence, nativeInformationClaimRequest(opts.stockRequest ?? { items: [] },opts.budgetPriceChecks), marketingItems);
  });
  if ((opts.groundedDuringTurn !== undefined || opts.hasItemGrounding === false) && assertsUnavailable && !opts.groundedDuringTurn?.unavailability) {
    push("UNGROUNDED_UNAVAILABILITY", "Asserts unavailability without a negative stock verdict; available alternatives and unknown stock do not prove the requested item is unavailable", "flagged");
  }

  if (opts.stockEvidence !== undefined || text.split(/(?<=[.!?])\s+|\n+|;\s*|,\s+/).some(sentence=>rentalRefusalSubject(sentence))) {
    // Travel-adjustment sentences are rewritten or removed below. Checking
    // their raw wording as equipment stock first misreads "£5 towards travel
    // from Shoreditch" as an item available from Shoreditch and blocks the
    // whole reply before the policy rewrite can run.
    const stockClaimText = isTravelConcern(opts.lastRenterMessage) ? stripTravelCompensationOffers(text) : text;
    for (const failure of unsupportedStockClaims(nativeInformationForText({replacement_value_comparisons:opts.replacementValueComparisons,budget_price_checks:opts.budgetPriceChecks},stockClaimText,stockClaimText).claim_text, opts.stockEvidence ?? [], nativeInformationClaimRequest(opts.stockRequest ?? { items: [] },opts.budgetPriceChecks), marketingItems, opts.lastRenterMessage)) {
      push(failure.negative ? "UNGROUNDED_UNAVAILABILITY" : "UNGROUNDED_AVAILABILITY", failure.detail, "flagged");
    }
  }

  for (const subject of unsupportedCatalogueReadinessClaims(text,opts.catalogueReadinessEvidence??[])) {
    push("UNGROUNDED_CATALOGUE_READINESS", `No current Native catalogue evidence for the verified quote-ready class: ${subject}`, "flagged");
  }

  // 8c. UNGROUNDED AVAILABILITY / PRICE — FLAG (the inquiry-fabrication bug)
  // When we have no item-level grounding, the draft must ASK, not assert. Catch
  // confident "yeah it's available" / "we've got 3" / "£5/day" with no basis.
  if (opts.hasItemGrounding === false) {
    // Per-claim grounding. Four rules used to share one pre-turn verdict, so a
    // reply built entirely from tool results was withheld as "ungrounded". Each
    // now asks whether the tool behind ITS OWN claim actually ran this turn.
    const g = opts.groundedDuringTurn ?? {};
    const assertsAvail = ASSERTS_AVAIL_RE.test(text);
    if (assertsAvail && !g.availability) {
      // Quote the offending sentence. Three sweeps could not tell whether this
      // rule was over-firing or the bot was genuinely asserting availability it
      // could not know, because the flag never said WHAT tripped it. Daniel
      // gets the same sentence in the Reply Inbox.
      const sentence =
        text
          .split(/(?<=[.!?])\s+|\n+/)
          .map((s) => s.trim())
          .find((s) => s && ASSERTS_AVAIL_RE.test(s)) ?? "";
      push(
        "UNGROUNDED_AVAILABILITY",
        `Asserts availability/stock with no item grounding — should ask which item + say I'll check${sentence ? `: "${sentence.slice(0, 140)}"` : ""}`,
        "flagged",
      );
    }
    // A price the bot FETCHED is grounded, whatever the up-front context held.
    //
    // `hasItemGrounding` is computed before the agent runs, from prefetched
    // context only, so a turn that resolves the item by calling tools still
    // arrives here with it false. This rule then fired on the mere presence of
    // "£<digit>" and never consulted the whitelist — so a reply built from five
    // successful lookup_pricing calls was blocked for "no pricing grounding",
    // and the renter got silence. Real case: "one A7iii and one A7V plus lenses
    // and a tripod", where every figure came from a tool.
    //
    // Only flag when a quoted figure is one we never supplied. That keeps the
    // rule's original purpose — catching invented prices — while letting a
    // grounded answer through.
    const quoted = [...text.matchAll(/£\s?(\d+(?:\.\d{1,2})?)/g)].map((m) =>
      Math.round(Number(m[1])),
    );
    if (quoted.length && opts.priceEvidence === undefined) {
      const offered = (opts.factPack?.pricing?.offeredPrices ?? []).filter(
        (v) => Number.isFinite(v) && v > 0,
      );
      const supplied = new Set<number>();
      // Accept floor AND ceil, not one rounded integer. Hygglo rates are not
      // whole pounds — an A7 III comes back as 25.714 — and the bot may say
      // either £25 or £26. Matching only Math.round flagged its own tool result.
      const admit = (v: number) => {
        supplied.add(Math.floor(v));
        supplied.add(Math.ceil(v));
        supplied.add(Math.round(v));
      };
      for (const v of offered) {
        admit(v);
        // A renter taking it for N days is legitimately quoted N x the daily
        // rate, the same expansion the fuller price check below applies.
        for (const mult of [2, 2.5, 3, 4, 5, 6, 7]) admit(v * mult);
      }
      // A mixed order is quoted as a TOTAL. "One A7 III, one A7 V and a tripod"
      // is answered with the sum, and a sum of grounded parts is itself
      // grounded — refusing it blocks precisely the reply a renter saying
      // "happy to proceed" needs. Subsets only, over a capped set, so this
      // stays a small enumeration rather than an open licence to invent.
      const parts = [...new Set(offered)].slice(0, 12);
      for (let mask = 1; mask < 1 << parts.length; mask++) {
        let lo = 0;
        let hi = 0;
        for (let i = 0; i < parts.length; i++)
          if (mask & (1 << i)) {
            lo += Math.floor(parts[i]);
            hi += Math.ceil(parts[i]);
          }
        // Admit the whole band a subset can produce, because the bot rounds each
        // component before adding: it quoted £25 + £42 + £5 = £72 where the
        // exact sum is 73.57. Both are honest arithmetic on grounded parts. The
        // band is only as wide as the number of components, so a figure that is
        // not reachable from real prices — £55 for these three — is still
        // caught.
        for (let v = lo; v <= hi; v++) supplied.add(v);
      }
      const ungrounded = quoted.filter((q) => !supplied.has(q));
      if (ungrounded.length)
        push(
          "UNGROUNDED_PRICE",
          `Quotes a price with no pricing grounding for this item (£${ungrounded.join(", £")})`,
          "flagged",
        );
    }
    // Spec/dimension assertions (screen size, resolution, weight, aperture) with
    // no specs in context — the projector "100 inches" fabrication class.
    //
    // Two things are NOT spec claims, and every one of the five live firings
    // sampled was one of them:
    //
    //   The item's own NAME. "Blackmagic 6K Pro", "Blazar Remus 33mm", "MKE
    //   600" — the numbers are part of what the thing is called, and the name
    //   came from our own catalogue, so repeating it invents nothing. This rule
    //   flagged "Two Blackmagic 6K Pros would come to £94/day", which states no
    //   spec at all.
    //
    //   A DENIAL. "4K resolution doesn't apply to a microphone" and "resolution
    //   depends on the camera you mount it to" were both flagged for the word
    //   4K while explicitly refusing to claim it — the opposite of fabricating.
    //
    // Left non-blocking either way, but a rule this noisy poisons the flag data
    // any monitoring would rest on, and would be actively harmful if its
    // severity were ever raised.
    if (!g.specs) {
      const knownNames = [
        ...(opts.factPack?.pricing?.itemPrices ?? []).map((p) => p.name),
        opts.factPack?.verifiedListingItem ?? "",
        ...(opts.factPack?.marketingItems ?? []),
        ...(opts.factPack?.itemsWithoutKitData ?? []),
        ...(opts.stockEvidence??[]).filter(r=>r.owned===true).flatMap(r=>[r.item,...(r.identity_names??[])]),
        ...(opts.priceEvidence??[]).filter(p=>p.source==="native_inquiry_basket").flatMap(p=>[...p.names,...(p.items??[]).map(i=>i.name)]),
      ].filter((n): n is string => !!n && n.length > 2)
        .flatMap(n=>renterItemNames(n).flatMap(alias=>[alias,alias.replace(/\s+\([^()]*\)\s*$/,"")]))
        .sort((a,b)=>b.length-a.length);
      // Blank out the item names before looking for specs, so only numbers the
      // draft introduced ITSELF are considered.
      let probe = text;
      for (const n of knownNames) {
        const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        probe = probe.replace(new RegExp(esc, "gi"), " ");
      }
      const DENIES =
        /\b(doesn'?t|does not|don'?t|do not|isn'?t|is not|aren'?t|are not|wouldn'?t|would not|n\/a|not applicable)\b[^.!?]{0,40}\b(apply|relevant|matter|a thing)\b|\b(depends on|rather than|not a)\b/i;
      if (
        /\b\d+(?:\.\d+)?\s?(?:inch|inches|"|mm|cm|kg|metres?|meters?|ft|feet|fps|megapixel|mp|watts?|w)\b|\b(?:1080p|4k|6k|8k|f\/?\d|t\d\.\d)\b/i.test(
          probe,
        ) &&
        !DENIES.test(text)
      )
        push(
          "UNGROUNDED_SPEC",
          "States a spec/dimension with no specs grounding for this item",
          "flagged",
        );
    }
  }

  // 9. INVALID PICKUP TIME (renter proposed, draft accepted) — FLAG
  if (ranges.length > 0) {
    const rt = message.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i);
    if (rt) {
      const t = parseTimeToMinutes(rt[0]);
      if (t != null && !inAnyWindow(t, ranges)) {
        const mentions = [...text.matchAll(/\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm)\b/gi)]
          .filter((m) => parseTimeToMinutes(m[0]) === t)
          .map((m) => text.slice(Math.max(0, m.index! - 55), m.index! + m[0].length + 55));
        const rejected = mentions.some((s) => /\b(can'?t|cannot|won'?t|not able|unable|outside|not possible|don'?t|doesn'?t)\b/i.test(s));
        const accept = !rejected && (mentions.some((s) => /\b(works|sounds good|perfect|confirmed|see you|arranged|can do|that'?s fine|collect at|pickup at)\b/i.test(s)) || /^\s*(sure|ok(?:ay)?|sounds good|perfect|no problem)\b/i.test(text));
        if (accept)
          push(
            "INVALID_TIME_ACCEPTED",
            `Draft accepts ${rt[0]}, outside your pickup windows`,
            "flagged",
          );
      }
    }
    // 9b. Draft OFFERS a time outside windows — FLAG
    const botTimePattern = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi;
    let bm: RegExpExecArray | null;
    const badOffers: string[] = [];
    while ((bm = botTimePattern.exec(text)) !== null) {
      const t = parseTimeToMinutes(bm[0]);
      if (t == null || inAnyWindow(t, ranges)) continue;
      const near = text.substring(
        Math.max(0, bm.index - 40),
        Math.min(text.length, bm.index + bm[0].length + 40),
      );
      if (
        /\b(can do|pickup at|earliest|come at|drop.?off at|arrive at|available at|delivery at)\b/i.test(
          near,
        )
      )
        badOffers.push(bm[0]);
    }
    if (badOffers.length)
      push(
        "INVALID_TIME_ACCEPTED",
        `Draft offers out-of-hours time(s): ${badOffers.join(", ")}`,
        "flagged",
      );
  }

  // 10. PROACTIVE DELIVERY OFFER (renter didn't ask) — STRIP
  if (!/\b(deliver|delivery|courier|drop.?off|send it|bring it|ship)\b/i.test(message)) {
    const offers =
      /\b(we (also |can )?offer delivery|delivery is available|I can (arrange|organise) delivery|want me to deliver|I can drop|we do delivery|delivery option)\b/i;
    if (offers.test(text)) {
      const sentences = text.split(/(?<=[.!?])\s+/);
      const cleaned = sentences.filter((s) => !offers.test(s));
      if (cleaned.length > 0 && cleaned.length < sentences.length) {
        text = cleaned.join(" ").trim();
        push("PROACTIVE_DELIVERY", "Stripped unprompted delivery offer", "stripped");
      }
    }
  }

  // 10b. LOCATION ASK FOR DISCOUNT PURPOSES — STRIP
  // The renter's postcode is not evidence for travel compensation. The
  // eligibility sequence is based on disclosing this account's pickup area,
  // then receiving an explicit travel objection. Postcodes remain valid for
  // a separate delivery quote.
  if (/\b(discounts?|% off|percent off|reduced rates?|special rates?|better rates?|benefits?)\b/i.test(text)) {
    // Only the direct interrogative form — a declarative mention like "I'd
    // need your postcode to work that out" in an earlier sentence is left
    // alone; stripping every "postcode" mention would also gut the sentence
    // (still fine to flag) but the sentence-level strip below needs a
    // reliably isolatable offending sentence, not the whole reply.
    const locationAsk =
      /\b(?:what'?s your (?:postcode|post ?code|area|location)|where are you (?:based|located)\b|which area (?:are you|you'?re) in\b)/i;
    if (locationAsk.test(text)) {
      const sentences = text.split(/(?<=[.!?])\s+/);
      const cleaned = sentences.filter((s) => !locationAsk.test(s));
      if (cleaned.length > 0 && cleaned.length < sentences.length) {
        text = cleaned.join(" ").trim();
        push(
          "LOCATION_ASK_FOR_DISCOUNT",
          "Stripped a renter-postcode question tied to travel compensation; delivery-postcode requests remain separate",
          "stripped",
        );
      }
    } else if (
      /\b(?:need(?:ed)? to know|need|require|could you (?:tell me|share|send)(?: me)?|let me know|if you (?:tell|give) me)\s+your\s+(?:postcode|post ?code|area|location)\b/i.test(
        text,
      )
    ) {
      // Same violation, phrased as a statement rather than a question (e.g.
      // "...but I'd need to know your postcode to see if you'd qualify").
      // Usually entangled in the same sentence as the (legitimate) discount
      // explanation, so not safely strippable without mangling the grammar —
      // flag for Daniel to edit rather than guess at a rewrite.
      push(
        "LOCATION_ASK_FOR_DISCOUNT",
        "Draft ties travel compensation to needing the renter's postcode/area; eligibility must use the disclosed pickup area and the renter's objection",
        "flagged",
      );
    }
  }

  // 10c. ACCOUNT PICKUP LOCATION + TRAVEL COMPENSATION — enforce the owner's
  // sequence against the generated text, not just the model prompt. A pickup
  // area must be disclosed before a renter can qualify for travel relief. An
  // explicit objection after disclosure qualifies even before the renter
  // accepts the area; accepting it is still required before booking proceeds.
  const effectiveRentalChargeGbp = verifiedRentalChargeGbp({
    rentalChargeGbp: opts.rentalChargeGbp,
    priceEvidence: opts.priceEvidence,
    priceRequest: opts.priceRequest,
  });
  const travelCompensation = assessTravelCompensation({
    history: opts.history,
    lastRenterMessage: opts.lastRenterMessage,
    pickupArea: opts.pickupArea,
    rentalChargeGbp: effectiveRentalChargeGbp,
  });
  const asksPickupLocation = isPickupLocationIntent(opts.lastRenterMessage);
  const asksTravel = isTravelConcern(opts.lastRenterMessage);
  const independentKitEntries = asksPickupLocation
    ? requestedIncludedKitEntries(message, factPack?.kitEvidence ?? []) : [];
  const independentKitAnswer = independentKitEntries.length
    ? `The kit includes ${independentKitEntries.join(", ")}.` : null;
  // A single renter message can ask about collection AND delivery. A pickup
  // correction must not erase a separate, verified delivery quote (or silently
  // drop the delivery question when a quote cannot be established).
  const asksDelivery = /\b(?:deliver(?:y|ed)?|courier|shipping|ship)\b/i.test(message);
  const deliveryFee = factPack?.pricing?.deliveryFeeGbp;
  const pickupOnlyDeliveryAnswer = "For this account, I can arrange collection only, so delivery isn't available.";
  const renterProvidedPostcode = [...opts.history.filter(turn => turn.role === "renter").map(turn => turn.content), message]
    .some(content => /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(content));
  const independentDeliveryAnswer = asksPickupLocation && asksDelivery
    ? typeof deliveryFee === "number" && Number.isFinite(deliveryFee) && deliveryFee > 0
      ? `Delivery and collection would cost £${deliveryFee.toFixed(2).replace(/\.00$/, "")} in total.`
      : opts.deliveryCapability === "pickup_only"
        ? null
      : renterProvidedPostcode
        ? "I can check delivery and the charge for you."
        : "I can check delivery and the charge for you. What is the full delivery postcode?"
    : null;
  const asksCurrentRentalPrice = !asksDelivery &&
    /\b(?:how much|price|cost|quote|total)\b/i.test(message) &&
    /\b(?:rental|hire|booking|current (?:item|basket)|this (?:camera|item|kit)|the camera)\b/i.test(message) &&
    !/\b(?:another|different|alternative|extra|additional|instead|add(?:ing)?)\b/i.test(message);
  const verifiedCurrentRentalTotal = verifiedRentalChargeGbp({
    priceEvidence: opts.priceEvidence?.filter(e => e.kind === "basket" && !e.proposal && !e.date_proposal &&
      e.quote_role !== "inquiry" && e.quote_role !== "addition" && e.quote_role !== "proposed_line"),
    priceRequest: opts.priceRequest,
  });
  const independentRentalAnswer = asksPickupLocation && asksCurrentRentalPrice && verifiedCurrentRentalTotal != null
    ? `Your rental total is £${verifiedCurrentRentalTotal.toFixed(2).replace(/\.00$/, "")}.` : null;
  const requestedTime = /\b(?:collect|pick[ -]?up|pickup|return|drop[ -]?off)(?:\s+(?:it|the (?:camera|equipment|kit)))?\s+(?:at|around|by)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.exec(message);
  const proposedMinutes = requestedTime ? parseTimeToMinutes(requestedTime[1]) : null;
  const asksHours = (proposedMinutes !== null || /\b(?:hours|opening times|time windows?|time slots?|what times?|when can (?:i|we)|(?:pickup|pick[ -]?up|collection|return|drop[ -]?off)(?:\s+and\s+(?:pickup|pick[ -]?up|collection|return|drop[ -]?off))?\s+(?:times?|windows?|hours))\b/i.test(message)) &&
    /\b(?:pickup|pick[ -]?up|collection|collect|return|drop[ -]?off|opening)\b/i.test(message);
  const asksAboutListedLocation = isPickupListingLocationQuestion(opts.lastRenterMessage);
  const timeLabel = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const windowText = ranges.map(([start, end]) => `${timeLabel(start)} to ${timeLabel(end)}`).join(" or ");
  const independentHoursAnswer = asksPickupLocation && asksHours
    ? ranges.length
      ? proposedMinutes === null
        ? asksAboutListedLocation ? `Pickup and return windows: ${windowText}.` : `Pickup and return windows are ${windowText}. What exact times work within your rental dates?`
        : inAnyWindow(proposedMinutes, ranges)
          ? asksAboutListedLocation ? `${timeLabel(proposedMinutes)} falls within these windows (${windowText}).` : `${timeLabel(proposedMinutes)} is within our usual windows (${windowText}); I'll check that exact time.`
          : asksAboutListedLocation ? `${timeLabel(proposedMinutes)} is outside these windows (${windowText}).` : `${timeLabel(proposedMinutes)} is outside our pickup and return windows: ${windowText}. What exact times work within your rental dates?`
      : proposedMinutes === null ? "I'll check the pickup and return hours for your rental."
        : `I'll check whether ${timeLabel(proposedMinutes)} works and confirm the pickup and return hours.`
    : null;
  const withIndependentAnswer = (location: string) =>
    [independentKitAnswer, location, independentDeliveryAnswer, independentRentalAnswer, independentHoursAnswer].filter(Boolean).join(" ");
  const retainIndependentAnswers = (draft: string) => {
    let result = draft.trim();
    if (independentKitAnswer) {
      const includedKitClaim = /\b(?:the|this) kit (?:includes|comes with)\b[^.!?\n]*[.!?]?/i;
      if (includedKitClaim.test(result)) result = result.replace(includedKitClaim, independentKitAnswer);
      else if (!result.includes(independentKitAnswer)) result = `${independentKitAnswer} ${result}`.trim();
    }
    for (const answer of [independentDeliveryAnswer, independentRentalAnswer]) {
      if (answer && !result.includes(answer)) result = `${result} ${answer}`.trim();
    }
    if (independentHoursAnswer) {
      const hasRequestedTime = proposedMinutes !== null && result.includes(timeLabel(proposedMinutes));
      const timeToken = String.raw`(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2})`;
      const hasExplicitTimeRange = new RegExp(String.raw`\b${timeToken}\s*(?:to|until|through|[-–])\s*${timeToken}\b`, "i").test(result);
      const hasWindowAnswer = /\b(?:pickup|collection|return)\b.{0,35}\b(?:windows?|hours|time slots?)\b/i.test(result) || hasExplicitTimeRange;
      if (!hasRequestedTime && !hasWindowAnswer) result = `${result} ${independentHoursAnswer}`.trim();
    }
    return result;
  };
  const pickupAreaWasAccepted = (area: string) => hasPickupAreaAcceptance(
    opts.history,
    opts.lastRenterMessage,
    area,
  );
  // A generic “Would that work for you?” often refers to the discount amount,
  // not the pickup area. Only treat it as location acceptance when the same
  // question names collection, return, or the area itself.
  const asksPickupAreaConfirmation = (draft: string) =>
    /\b(?:would|does|will|could|if|whether)\b[^.!?\n]{0,180}\b(?:pickup|pick[ -]?up|collection|collecting|return(?:ing)?|area|location|place)\b[^.!?\n]{0,120}\b(?:work(?:s|able)?|suit(?:s)?|okay|fine|comfortable)\b/i.test(draft) ||
    /\bif\b[^.!?\n]{0,100}\b(?:you(?:['’]re|\s+are)\s+)?(?:happy|comfortable|fine)\s+to\b[^.!?\n]{0,120}\b(?:collect(?:ion|ing)?|pickup|pick[ -]?up|return(?:ing)?)\b[^.!?\n]{0,120}\b(?:area|location)\b/i.test(draft);
  const usesBluntHandoffBoundary = (draft: string) =>
    /\b(?:can't|cannot|won't|unable to|not able to)\b[^.!?\n]{0,55}\barrange\s+(?:a\s+)?handoff\s+from\b/i.test(draft);
  const priorListingAreaDisclosure = (area: string) => opts.history.some(turn =>
    turn.role === "owner" && hasPickupAreaMismatchExplanation(turn.content, area),
  );
  const pickupAreaDisclosure = (area: string) => {
    const exactDetailsRequested = /\b(?:address|postcode|exact|map|meeting point)\b/i.test(opts.lastRenterMessage);
    const acknowledgesNegativeQuestion = /\b(?:so|then)\s+not\b/i.test(opts.lastRenterMessage);
    const preface = asksAboutListedLocation
      ? priorListingAreaDisclosure(area)
        ? "The area shown on the listing can differ from the handover point for a particular item. "
        : "I can see why the listing location is confusing. "
      : acknowledgesNegativeQuestion ? "That's right. " : "";
    const accepted = pickupAreaWasAccepted(area);
    const verifiedReason = opts.pickupReason?.trim();
    const pickupExplanation = verifiedReason
      ? verifiedReason.toLowerCase().includes(area.toLowerCase())
        ? verifiedReason
        : `${verifiedReason.replace(/[.!?]+$/, "")}. Pickup and return are set up from the ${area} pickup point.`
      : asksAboutListedLocation
        ? `For this rental, pickup and return are set up from the ${area} pickup point.`
        : asksHours
        ? `For this rental, pickup and return are set up from the ${area} pickup point.`
        : `For this rental, pickup and return are arranged from the ${area}.`;
    const confirmation = accepted ? "" : asksAboutListedLocation && asksHours
      ? " Would that area and one of these windows work for your dates?"
      : asksAboutListedLocation
        ? ` Would collecting and returning in the ${area} work for your dates?`
      : " Would that work for your dates?";
    const exactDetails = exactDetailsRequested && !opts.pickupConfirmed ? " I'll share the exact point once the booking is confirmed." : "";
    return `${preface}${pickupExplanation}${confirmation}${exactDetails}`;
  };
  // Location questions and travel objections are separate conversational
  // states. A pickup-location follow-up may need a grounded area answer, but
  // it must not trigger the travel-compensation state machine by itself.
  // Keep location questions in the discount gate so an unsolicited offer is
  // still removed; only an explicit travel concern or a proposed travel offer
  // can trigger compensation-specific rewrites below.
  const pickupConversationContext = asksPickupLocation || asksTravel || isTravelCompensationOffer(text);
  const travelCompensationContext = asksTravel || isTravelCompensationOffer(text);
  const verificationFailed = opts.stage === "VERIFICATION_FAILED";
  const firstLocationAndDiscountRequest = asksPickupLocation && !travelCompensation.pickupAreaDisclosed &&
    /\b(?:discount|\boff\b|price break|cheaper|reduce|lower (?:the|my) (?:price|rate)|travel.{0,20}(?:cost|adjustment|compensation|credit|discount)|compensation|credit)\b/i.test(opts.lastRenterMessage) &&
    (/\b(?:discount|\boff\b|price break|cheaper|travel.{0,20}(?:cost|adjustment|compensation|credit|discount)|compensation|price adjustment|credit)\b/i.test(text) ||
      /\b(?:can't|cannot|won't|unable to|not able to|fixed (?:rate|price)|rates? (?:are|is) fixed|not possible|not an option)\b[^.!?]{0,60}\b(?:offer|give|apply|take|reduce|lower|discount|off|travel|compensation|credit|price)\b/i.test(text));
  let travelCompensationAuthorized = false;
  if (firstLocationAndDiscountRequest && opts.pickupArea) {
    const originalText = text.trim();
    const pickupAnswer = stripPrematureDiscountDiscussion(text);
    const groundedPickupAnswer = mentionsPickupArea(pickupAnswer, opts.pickupArea) &&
      hasPickupAreaDisclosure(pickupAnswer, opts.pickupArea) &&
      (!asksAboutListedLocation || hasPickupAreaMismatchExplanation(pickupAnswer, opts.pickupArea)) &&
      (!asksAboutListedLocation || !usesBluntHandoffBoundary(pickupAnswer)) &&
      !isUnsafePickupLocationClaim(pickupAnswer);
    text = withIndependentAnswer(groundedPickupAnswer ? pickupAnswer : pickupAreaDisclosure(opts.pickupArea));
    if (text.trim() !== originalText) {
      push("TRAVEL_COMPENSATION_GATE", "Deferred discount discussion until the renter responds to the confirmed pickup area", "rewritten");
    }
  } else if ((verificationFailed || pickupConversationContext) && isDiscountConcessionOffer(text)) {
    if (verificationFailed || !travelCompensation.eligible || travelCompensation.maximumGbp == null) {
      text = stripTravelCompensationOffers(text);
      if (verificationFailed) {
        if (!text) text = "Your rental request was cancelled because verification failed, so I can't share a pickup point for this booking.";
      } else if ((asksPickupLocation || asksTravel) && !travelCompensation.pickupAreaDisclosed && opts.pickupArea) {
        text = withIndependentAnswer(pickupAreaDisclosure(opts.pickupArea));
        push(
          "PICKUP_LOCATION_CORRECTED",
          "Replaced an unverified pickup explanation with this account's confirmed pickup area before discussing travel compensation",
          "rewritten",
        );
      } else if (!text && asksTravel && travelCompensation.renterObjected && travelCompensation.maximumGbp == null) {
        text = "I understand. I'll check the verified rental total and confirm what one-time travel adjustment can be applied.";
      } else if (!text && opts.pickupArea) {
        text = pickupAreaDisclosure(opts.pickupArea);
      }
      push(
        "TRAVEL_COMPENSATION_GATE",
        "Removed travel compensation because the pickup area was not first disclosed, the renter has not yet objected to that disclosed area, the offer was already used, or the verified rental amount is missing",
        "rewritten",
      );
    } else {
      text = replaceTravelCompensationOffers(text, travelCompensation.maximumGbp);
      if (!travelCompensation.pickupAreaAccepted && opts.pickupArea &&
          !asksPickupAreaConfirmation(text)) {
        // Remove generic acceptance prompts such as “Let me know if that
        // works for you.” The amount and pickup area are different decisions;
        // ask one clear question that names the location condition.
        const hasPickupTerms = (sentence: string) =>
          /\b(?:pickup|pick[ -]?up|collection|collecting|return(?:ing)?|area|location|place|handoff|hand[ -]?over)\b/i.test(sentence);
        const withoutGenericAcceptance = text
          .split(/(?<=[.!?])\s+|\n+/)
          .filter((sentence) => {
            const genericAcceptance =
              /\b(?:let me know|tell me|would|does|will|could|if|whether)\b/i.test(sentence) &&
              /\b(?:that|this|it)\b/i.test(sentence) &&
              /\b(?:work(?:s|able)?|suit(?:s)?|okay|fine|comfortable|acceptable)\b/i.test(sentence);
            return !genericAcceptance || hasPickupTerms(sentence);
          })
          .join(" ")
          .trim();
        text = `${withoutGenericAcceptance} Would that make collecting and returning from ${opts.pickupArea} workable for your dates?`;
      }
      travelCompensationAuthorized = true;
      push(
        "TRAVEL_COMPENSATION_GATE",
        `Capped the one-time travel adjustment at £${travelCompensation.maximumGbp.toFixed(2)} for this verified rental amount`,
        "rewritten",
      );
    }
  }

  // Pickup acceptance is durable conversation state. A later travel-cost
  // message must not erase an earlier “that area works”. If the renter objects
  // before accepting it, keep the compensation offer and ask whether it makes
  // this disclosed pickup workable rather than restarting the disclosure.
  if (!verificationFailed && travelCompensationContext && opts.pickupArea &&
      travelCompensation.pickupAreaDisclosed && !travelCompensation.pickupAreaAccepted &&
      !travelCompensation.renterObjected) {
    text = withIndependentAnswer(pickupAreaDisclosure(opts.pickupArea));
    push(
      "TRAVEL_COMPENSATION_GATE",
      "Asked the renter to confirm this account's pickup area before discussing a travel adjustment",
      "rewritten",
    );
    if (asksPickupLocation || asksAboutListedLocation) {
      push(
        "PICKUP_LOCATION_CORRECTED",
        "Restated the account's confirmed pickup area and asked the renter to confirm it",
        "rewritten",
      );
    }
  }

  // If asked about a listing area, always answer with this account's confirmed
  // pickup area. Never invent a move, deny the place exists, or collapse the
  // three accounts into a generic central pickup. Exact details are gated.
  const asksAboutTravelBeforeDisclosure = asksTravel && !travelCompensation.pickupAreaDisclosed;
  if (!verificationFailed && (asksPickupLocation || asksAboutTravelBeforeDisclosure) && !opts.pickupArea) {
    text = withIndependentAnswer("I'll confirm the pickup area for this account before you decide, then share the exact meeting point once the booking is confirmed.");
    push(
      "PICKUP_LOCATION_CORRECTED",
      "Replaced an unverified pickup-location answer because this account has no owner-confirmed pickup area in context",
      "rewritten",
    );
  } else if (!verificationFailed && (asksPickupLocation || asksAboutTravelBeforeDisclosure) && opts.pickupArea) {
    const areaMentioned = mentionsPickupArea(text, opts.pickupArea);
    const unsafeLocationClaim = isUnsafePickupLocationClaim(text);
    const privacySources = opts.pickupPrivacySources?.length
      ? opts.pickupPrivacySources
      : opts.pickupAddress ? [opts.pickupAddress] : [];
    const renterDeliveryMessages = [...opts.history.filter(message => message.role === "renter").map(message => message.content), opts.lastRenterMessage];
    const leakedExactAddress = !opts.pickupConfirmed && hasPickupDisclosure(text, privacySources, opts.pickupArea, renterDeliveryMessages);
    const missingRequiredExact = opts.pickupConfirmed && !!opts.pickupAddress && !text.toLowerCase().includes(opts.pickupAddress.toLowerCase());
    const missingPickupDisclosure = !opts.pickupConfirmed &&
      (!hasPickupAreaDisclosure(text, opts.pickupArea) ||
        (asksAboutListedLocation && (!hasPickupAreaMismatchExplanation(text, opts.pickupArea) || usesBluntHandoffBoundary(text))) ||
        (asksAboutListedLocation && priorListingAreaDisclosure(opts.pickupArea) && opts.history.some(turn =>
          turn.role === "owner" && turn.content.trim().toLowerCase() === text.trim().toLowerCase(),
        )));
    if (!areaMentioned || unsafeLocationClaim || leakedExactAddress || missingRequiredExact || missingPickupDisclosure) {
      text = withIndependentAnswer(opts.pickupConfirmed && opts.pickupAddress
        ? `For this confirmed booking, pickup is ${opts.pickupAddress}`
        : pickupAreaDisclosure(opts.pickupArea));
      push(
        "PICKUP_LOCATION_CORRECTED",
        `Replaced pickup answer: ${[
          !areaMentioned && "confirmed area missing",
          unsafeLocationClaim && "unsupported location claim",
          leakedExactAddress && "exact location disclosed too early",
          missingRequiredExact && "confirmed meeting point missing",
          missingPickupDisclosure && "pickup/return area disclosure or listed-location boundary missing",
        ].filter(Boolean).join(", ")}`,
        "rewritten",
      );
    }
  }
  // A valid pickup-area sentence must not suppress separate item, delivery,
  // rental-total, or requested-time answers from the same renter message.
  if (asksPickupLocation) text = retainIndependentAnswers(text);

  // Before inviting a renter to submit or complete a booking, establish that
  // they accepted this account's collection area. Keep the quote and other
  // independently checked answers; replace only the premature next step.
  if(!verificationFailed && !opts.pickupConfirmed && opts.pickupArea){
    const turns=[...opts.history];
    if(turns.at(-1)?.role!=="renter" || turns.at(-1)?.content!==opts.lastRenterMessage)
      turns.push({role:"renter",content:opts.lastRenterMessage});
    let disclosure=-1;
    for(let i=0;i<turns.length;i++)if(turns[i].role==="owner" && mentionsPickupArea(turns[i].content,opts.pickupArea))disclosure=i;
    const subsequent=disclosure<0?[]:turns.slice(disclosure+1).filter(t=>t.role==="renter");
    const locationAccepted=hasPickupAreaAcceptance(turns,opts.lastRenterMessage,opts.pickupArea);
    const locationRejected=subsequent.some(t=>/\b(?:too far|doesn['’]?t work|not (?:okay|ok|fine)|cannot collect|can['’]?t collect)\b/i.test(t.content));
    const steps=text.split(/(?<=[.!?])\s+|\n+/);
    const isPremature=(s:string)=>invitesBookingNextStep(s);
    if((!locationAccepted || locationRejected) && steps.some(isPremature)){
      const removedChecks=steps.filter(isPremature).some(s=>/\b(?:verification|payment|approval)\b/i.test(s));
      text=steps.filter(s=>!isPremature(s)).join(" ").trim();
      const alreadyAsks=/\b(?:does|would|will|is)\b[^?!.]{0,55}\b(?:location|area|collection|pickup|that)\b[^?!.]{0,35}\b(?:work|okay|ok|fine|suit)\b[^?!.]*\?/i.test(text);
      if(!mentionsPickupArea(text,opts.pickupArea))text+=` ${pickupAreaDisclosure(opts.pickupArea)}`;
      else if(!alreadyAsks)text+=" Does that collection area work for you?";
      if(removedChecks)text+=" Your request will still need its own platform approval, payment and verification checks.";
      push("PICKUP_AREA_CONFIRMATION_REQUIRED","Asked the renter to confirm the collection area before inviting them to complete the booking.","rewritten");
    }
  } else if(!verificationFailed && !opts.pickupConfirmed && !opts.pickupArea && invitesBookingNextStep(text)){
    text=text.split(/(?<=[.!?])\s+|\n+/).filter(s=>!invitesBookingNextStep(s)).join("\n").trim()+" I'll confirm the collection area before you decide.";
    push("PICKUP_AREA_CONFIRMATION_REQUIRED","The collection area must be established before inviting booking.","rewritten");
  }

  const crossAccountStrip = stripCrossAccountReferenceSentences(text);
  if (crossAccountStrip.removed) {
    text = crossAccountStrip.text;
    push("CROSS_ACCOUNT_REFERENCE", "Removed a reference linking this account to other rental accounts or their listings", "stripped");
  } else if (crossAccountReferenceWasPresent) {
    push("CROSS_ACCOUNT_REFERENCE", "Removed a reference linking this account to other rental accounts or their listings during a grounded rewrite", "stripped");
  }

  // A below-value prospective quote explicitly permits a shoot question when
  // no relevant extra is established. Preserve that fallback across both checks.
  const commercialShootQuestion = opts.commercialContext?.status === "below" &&
    QUALIFY_PATTERNS.some(pattern=>pattern.test(text));
  // 11. QUALIFY QUESTION SPAM (non-greeting) — STRIP with safety
  if (
    !commercialShootQuestion && /\b(price|cost|how much|£|deliver|pickup|return|time|slot|available|cancel|refund|discount|cheaper|expensive|address|where|when)\b/i.test(
      message,
    )
  ) {
    for (const qp of QUALIFY_PATTERNS) {
      if (qp.test(text)) {
        const sentences = text.split(/(?<=[.!?])\s+/);
        const cleaned = sentences.filter(
          (s) => !QUALIFY_PATTERNS.some((p) => p.test(s)),
        );
        const cleanedText = cleaned.join(" ").trim();
        const keptRatio = cleaned.length / sentences.length;
        if (
          cleaned.length > 0 &&
          cleaned.length < sentences.length &&
          cleanedText.length > 80 &&
          keptRatio >= 0.5
        ) {
          text = cleanedText;
          push(
            "QUALIFY_QUESTION_SPAM",
            'Stripped "what are you shooting?" from a non-greeting reply',
            "stripped",
          );
        } else if (cleaned.length < sentences.length) {
          push(
            "QUALIFY_QUESTION_SPAM",
            "Qualify question detected (kept — stripping would gut the reply)",
            "flagged",
          );
        }
        break;
      }
    }
  }

  // 12. EQUIPMENT SUBSTITUTION (insurance: never promise a different item) — FLAG
  const substitutionPatterns = [
    /\b(?:step[\s-]+up|upgrade)\s+from\b/i,
    /\b(?:instead|rather\s+than)\s+(?:of\s+)?the\b/i,
    /[—–-]\s*(?:an?\s+)?(?:step[\s-]+up|upgrade|improvement|better\s+version)\b/i,
    /\bas\s+opposed\s+to\b/i,
  ];
  for (const p of substitutionPatterns) {
    if (p.test(text)) {
      push(
        "EQUIPMENT_SUBSTITUTION",
        "Implies the renter gets a different item than listed (insurance mismatch)",
        "flagged",
      );
      break;
    }
  }

  // 13. TIMING OBJECTION CAPITULATION — FLAG
  const timingObjection =
    /\b(?:timing|time)s?\s*(?:don'?t|won'?t|doesn'?t|can'?t|not)\s*(?:work|fit|suit|line\s+up|match)\b|\b(?:can'?t|cannot)\s+make\s+(?:it|the|a)\s*(?:time|slot|window|pickup|drop)\b|\btimes?\s+(?:are\s+)?(?:wrong|off|bad|tricky|difficult)\b|\bschedule\s+(?:doesn'?t|won'?t)\s+work\b|\bwon'?t\s+work\s+(?:for|with)\s+us\b/i.test(
      message,
    );
  if (timingObjection) {
    const offered =
      /\b(?:evening|day|morning|night)\s+(?:before|after)\b|\bpick\s*up\s+(?:the\s+)?(?:evening|night|day)\s+before\b|\bdrop\s*(?:off)?\s+(?:the\s+)?(?:morning|day)\s+after\b|\balternative\s+(?:time|slot|day)\b/i.test(
        text,
      );
    const gaveUp =
      /\bno\s+worries\b|\bhope\s+you\s+find\b|\bfeel\s+free\s+to\s+come\s+back\b|\bhope\s+(?:it|something|things?)\s+works?\s+out\b|\bmaybe\s+another\s+time\b/i.test(
        text,
      );
    if (gaveUp && !offered)
      push(
        "TIMING_CAPITULATION",
        "Gave up on a timing objection without offering day-before/day-after",
        "flagged",
      );
  }

  // 14. NON-INVENTORY ADDON OFFER — FLAG
  const addonPatterns = [
    /\bwe\s+can\s+(?:look\s+at|try\s+to|see\s+about)\s+(?:look\s+at\s+)?add(?:ing)?\b.*\b(?:batter(?:y|ies)|extra\s+set|additional\s+set|memory|card|sd\b|accessory|accessories)\b/i,
    /\b(?:extra|additional|more)\s+(?:set\s+of\s+)?batter(?:y|ies)\b.*\bwe\s+(?:can|could|might)\s+(?:look\s+at\s+)?(?:add|include|throw\s+in|sort)\b/i,
    /\bwe\s+(?:can|could)\s+(?:look\s+at\s+)?(?:throw\s+in|include|add)\s+(?:extra|additional|more|an?\s+extra)\s+(?:batter(?:y|ies)|set)\b/i,
  ];
  for (const p of addonPatterns) {
    if (p.test(text)) {
      push("NON_INVENTORY_ADDON", "Offers to add accessories that may not be in stock", "flagged");
      break;
    }
  }

  // 15. MISSED ARRIVAL — FLAG (renter is already here, draft sends them somewhere)
  const renterHere =
    /\b(?:i'?m here|i am here|we'?re here|we are here|i'?ve arrived|i have arrived|we'?ve arrived|just arrived|here now|waiting here|i'?m waiting|been waiting|standing here|stood here|i'?m standing|we'?re waiting|already (?:here|there|arrived)|i'?m outside|we'?re outside|i'?m at the|we'?re at the)\b/i.test(
      message,
    );
  if (renterHere) {
    const directs =
      /\b(?:head(?:ing)?\s+(?:to|over)|make your way|go\s+(?:to|over)|come\s+(?:to|over)|message (?:here|us|me) when you arrive|text (?:us|me|here) when you(?:'re| are) (?:here|there|arrived)|let (?:us|me) know when you arrive|when you(?:'re| are) (?:here|there))\b/i.test(
        text,
      );
    if (directs)
      push("MISSED_ARRIVAL", "Renter said they're already here but draft directs them to a location", "flagged");
  }

  // 16. PRICE HALLUCINATION — FLAG (factPack-gated)
  if (opts.priceEvidence === undefined && factPack?.pricing?.itemPrices && factPack.pricing.itemPrices.length) {
    const stated = [...text.matchAll(/£\s*(\d+(?:\.\d{2})?)/g)].map((m) =>
      parseFloat(m[1]),
    );
    if (stated.length) {
      const valid = new Set<number>();
      // Prices the FACT PACK offered the model are grounded by construction:
      // we computed them from real listings/catalog and instructed the bot to
      // quote them. Flagging those made the system contradict itself — it told
      // the bot to offer a £8/day adapter, then escalated the reply that did.
      // Invented prices are still caught: only what we supplied is whitelisted.
      for (const v of factPack.pricing.offeredPrices ?? []) {
        // Same multi-day expansion the listing prices get below: a renter
        // booking 3 days is legitimately quoted 3x an add-on's daily rate.
        valid.add(Math.round(v));
        for (const mult of [2, 2.5, 3, 4, 5, 6, 7]) valid.add(Math.round(v * mult));
      }
      for (const p of factPack.pricing.itemPrices) {
        for (let v = Math.floor(p.min * 0.9); v <= Math.ceil(p.max * 1.1); v++) valid.add(v);
        for (const mult of [2, 2.5, 3, 4, 5, 6, 7])
          for (let v = Math.floor(p.min * mult * 0.9); v <= Math.ceil(p.max * mult * 1.1); v++)
            valid.add(v);
      }
      // Only widen for delivery/deposit when the conversation is actually about
      // them — otherwise a £10-100 catch-all hides wrong daily-rate quotes (v1 bug).
      const ctxText = `${message} ${text}`.toLowerCase();
      // DELIVERY USED TO WHITELIST £10-100 OUTRIGHT.
      //
      // That handed the model a blank cheque: any delivery figure in the band
      // was auto-approved. We hold no delivery rate anywhere — settings, rules
      // and memories all have none — and the policy rule states the number
      // comes from a courier quote ("request postcode + courier quote (Addison
      // Lee, not taxi)"). So every delivery price the bot states is invented,
      // and the widening existed only to stop the guard complaining about it.
      // Kept ONLY when a real delivery figure was supplied to the model.
      if (
        factPack?.pricing?.deliveryFeeGbp != null &&
        /\b(deliver|delivery|courier|drop.?off|postage|ship)\b/.test(ctxText)
      )
        valid.add(Math.round(factPack.pricing.deliveryFeeGbp));
      if (/\b(deposit|security|hold)\b/.test(ctxText))
        for (let v = 50; v <= 500; v += 10) valid.add(v);
      // Same "only widen with real evidence" rule as delivery/deposit above.
      // Found live via the Lab (2026-08-17): this band was unconditional, so
      // it silently validated a wrong £15 daily-rate quote for a real £17/day
      // item purely because 15 falls in 5-15 — the exact "catch-all hides a
      // wrong daily-rate quote" bug the comment above already warns about,
      // just reintroduced one line down.
      if (/\b(extra|additional|spare|another|second|swap|replace(?:ment)?)\b.*\b(battery|batteries|card|mount|cable|adapter|filter)\b/.test(ctxText))
        for (let v = 5; v <= 15; v++) valid.add(v);
      const wrong = stated.filter((p) => p >= 5 && !valid.has(Math.round(p)));
      if (wrong.length) {
        const known = factPack.pricing.itemPrices
          .map((p) => `${p.name}: £${p.min}-${p.max}`)
          .join(", ");
        push(
          "PRICE_HALLUCINATION",
          `Stated £${wrong.join(", £")} not in catalog [${known}]`,
          "flagged",
        );
      }
    }
  }

  if(opts.bookingRecord&&!hasSingleBookingRecord(text,opts.bookingRecord))push("BOOKING_RECORD_UNVERIFIED","The historical financial record was edited, omitted or duplicated.","flagged");
  const priceValidationText=withoutAuthorizedTravelCompensationClaim(text,travelCompensation.maximumGbp,travelCompensationAuthorized);
  if (opts.priceEvidence !== undefined) for (const detail of unsupportedPriceClaims(nativeInformationForText({replacement_value_comparisons:opts.replacementValueComparisons,budget_price_checks:opts.budgetPriceChecks},priceValidationText,priceValidationText).claim_text, opts.priceEvidence, opts.priceRequest ?? opts.stockRequest ?? {items:[]}, opts.lastRenterMessage,opts.bookingRecord,opts.factPack?.pricing?.deliveryFeeGbp,opts.newInquiry)) {
    push("PRICE_HALLUCINATION", detail, "flagged");
  }
  if (opts.priceEvidence !== undefined) for (const detail of incompleteSetupQuotes(nativeInformationForText({replacement_value_comparisons:opts.replacementValueComparisons,budget_price_checks:opts.budgetPriceChecks},text,text).claim_text, opts.priceEvidence)) {
    push("PRICE_HALLUCINATION", detail, "flagged");
  }

  // 16b. KIT HALLUCINATION — FLAG (factPack-gated)
  // Asserting what an item ships with, for an item we have no kit data on.
  // Live-caught 2026-08-21 on a body with no listing at all: "it comes with
  // batteries, charger, and SSD". The renter has no way to know that is
  // invented, and turns up expecting a card and a charger that aren't coming.
  if (factPack?.itemsWithoutKitData?.length) {
    const CLAIM_VERB = /\b(comes with|ships with|bundled with|includes?)\b/i;
    const KIT_NOUN =
      /\b(cage|card|cards|sd|cfast|ssd|batter\w*|charger|tripod|mic|microphone|case|bag|filter|rig|monitor|gimbal|adapter)\b/i;
    const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    let knownKitSubject = false;
    let includedList = false;
    for (const raw of text.split(/(?<=[.!?])\s+|\n/)) {
      const s = raw.trim();
      if (!s) continue;
      const named = factPack.itemsWithoutKitData.filter(n => normalized(s).includes(normalized(n)));
      const knownNamed = (factPack.kitEvidence ?? []).some(e => e.names.some(n => n && normalized(s).includes(normalized(n))));
      if (named.length) knownKitSubject = false;
      else if (knownNamed) knownKitSubject = true;
      const m = CLAIM_VERB.exec(s);
      const bullet = includedList && /^(?:[-•*]\s+|\d+\s*[x×]\s+)/i.test(s);
      if (!m && !bullet) { includedList = false; continue; }
      if (m) includedList = /:\s*$/.test(s);
      let after = m ? s.slice(m.index + m[0].length) : s;
      const neg = after.search(/\b(no|not|without|except|excluding|apart from)\b/i);
      if (neg >= 0) after = after.slice(0, neg);
      if (!KIT_NOUN.test(after)) continue;
      // Named item, or an unattributed claim ("the camera body ... it comes
      // with") while an unknown-kit item is the subject of the conversation.
      const anaphoric =
        named.length === 0 && !knownKitSubject &&
        (bullet || /\b(it|the camera|the body|camera body|the kit|this one|that one)\b/i.test(s));
      if (named.length > 0 || anaphoric) {
        const subject = named[0] ?? factPack.itemsWithoutKitData[0];
        push(
          "KIT_HALLUCINATION",
          `Claimed kit contents for "${subject}" but we hold no what's-included data for it: "${s.slice(0, 120)}"`,
          "flagged",
        );
        break;
      }
    }
  }

  // Current order receipts prove paid additions belong to the booking, not
  // that they were included in the original camera kit.
  const currentBasket = (opts.priceEvidence ?? []).filter(e => e.kind === "basket" && e.source === "lab_order_quote" && !e.proposal).at(-1);
  const bookedNames = currentBasket?.items?.map(item => item.quantity === 1 ? item.name : `${item.quantity}x ${item.name}`) ?? [];
  for (const claim of unsupportedKitClaims(text, factPack?.kitEvidence ?? [], opts.stockRequest?.items.map(i => i.name) ?? [], bookedNames)) {
    push("KIT_HALLUCINATION", `Unverified included ${claim.content}: "${claim.sentence.slice(0, 160)}"`, "flagged");
  }
  for (const claim of unsupportedSensorIdentityClaims(text, opts.stockRequest?.items.map(i => i.name) ?? [])) {
    push("CAMERA_COMPARISON_HALLUCINATION", `Sensor identity comparison lacks reviewed exact-pair evidence: "${claim.slice(0, 160)}"`, "flagged");
  }
  if (opts.cameraEvidence !== undefined) for (const claim of unsupportedCameraModeClaims(text, opts.cameraEvidence)) {
    push("CAMERA_MODE_HALLUCINATION", `Recording mode lacks matching model/capture-area proof: "${claim.slice(0, 160)}"`, "flagged");
  }

  for (const claim of unsupportedBuiltInNDClaims(text, opts.cameraEvidence ?? [], opts.stockRequest?.items.map(i => i.name) ?? [])) {
    push("CAMERA_FEATURE_HALLUCINATION", `Built-in ND lacks matching reviewed body proof: "${claim.slice(0, 160)}"`, "flagged");
  }
  if(opts.lensEvidence!==undefined)for(const claim of unsupportedLensFocusClaims(text,opts.lensEvidence,opts.stockRequest?.items.map(i=>i.name)??[],opts.cameraEvidence?.flatMap(e=>e.names)??[])) {
    push("LENS_FOCUS_HALLUCINATION",`Focus mode lacks matching reviewed lens proof: "${claim.slice(0,160)}"`,"flagged");
  }
  for (const claim of unsupportedRenterCameraClaims(text, opts.renterCameraMessages ?? [
    ...opts.history.filter(message => message.role === "renter").map(message => message.content), opts.lastRenterMessage,
  ])) {
    push("RENTER_CAMERA_IDENTITY_UNVERIFIED", `Camera reference lacks the renter's explicit setup evidence: "${claim.slice(0,160)}"`, "flagged");
  }

  // 17. INCLUDED ACCESSORY CHARGED SEPARATELY — FLAG
  const pricedAccessory =
    /(?:(?:SD|memory)\s*card|batter(?:y|ies)|lens\s*cap|body\s*cap|camera\s*strap|charger|USB\s*cable|cleaning\s*cloth|lens\s*hood)\s*(?:is|for|at|=|:)?\s*£\d+|£\d+\s*(?:for|to add|extra)\s*(?:an?\s+)?(?:SD|memory|batter|strap|charger|cable|cap)/i;
  if (pricedAccessory.test(text))
    push(
      "ACCESSORY_CHARGED_SEPARATELY",
      "Charges for an included accessory (cards/batteries/straps are free)",
      "flagged",
    );

  // 18. MODEL NAME CONFUSION — FLAG (factPack-gated)
  // Token-boundary match, NOT substring: "fx30" contains "fx3" and "x100vi"
  // contains "x100v", so a naive includes() never fires (v1 bug). (?<![a-z0-9])
  // … (?![a-z0-9]) ensures a model token isn't matched inside a longer one.
  if (factPack?.verifiedListingItem) {
    const listing = factPack.verifiedListingItem.toLowerCase();
    const present = (hay: string, tok: string) =>
      new RegExp(
        `(?<![a-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`,
        "i",
      ).test(hay);
    const confusions: [string, string][] = [
      ["x100vi", "x100v"],
      ["x100v", "x100vi"],
      ["fx3", "fx30"],
      ["fx30", "fx3"],
      ["a7iv", "a7iii"],
      ["a7iii", "a7iv"],
      ["a7v", "a7iv"],
      ["a7rv", "a7riv"],
      ["rs3 pro", "rs4 pro"],
      ["rs4 pro", "rs3 pro"],
      ["r5c", "r5"],
      ["bmpcc 4k", "bmpcc 6k"],
      ["bmpcc 6k", "bmpcc 4k"],
      ["6k pro", "6k g2"],
      ["6k g2", "6k pro"],
    ];
    for (const [correct, wrong] of confusions)
      if (present(listing, correct) && present(text, wrong) && !present(text, correct)) {
        push("EQUIPMENT_SUBSTITUTION", `Wrong model "${wrong}" — listing is "${correct}"`, "flagged");
        break;
      }
  }

  // 19. PROACTIVE EXTRA-DAY WARNING — FLAG
  if (
    !/\b(evening before|day before|night before|morning after|pick up.*(?:early|before|friday|thursday|wednesday|monday|tuesday)|return.*(?:late|after|next day)|extra day|is there.*extra|an extra charge|extend)\b/i.test(
      message,
    )
  ) {
    if (
      /\b(counts as an extra (?:rental )?day|that(?:'s| is| would be) an extra (?:rental )?day|would add (?:an )?extra (?:rental )?day)\b/i.test(
        text,
      )
    )
      push(
        "PROACTIVE_EXTRA_DAY_WARNING",
        "Warns about an extra-day charge the renter didn't ask about",
        "flagged",
      );
  }

  // 20. VAGUE CONFIRMED LOCATION — FLAG (don't inject a possibly-stale address)
  const postBooking = ["confirmed", "confirmed_upcoming", "collection_due", "in_use", "return_overdue", "booked", "ongoing", "upcoming", "active"];
  if (stage && postBooking.includes(stage)) {
    const vague =
      (account === "leo" &&
        /\b(pret|charing cross|pall mall)\b/i.test(text) &&
        !/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/.test(text)) ||
      (account !== "leo" &&
        /\b(pret a manger|national gallery|the gallery|the statue|trafalgar square|by the statue)\b/i.test(
          text,
        ) &&
        !/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/.test(text));
    if (vague)
      push(
        "VAGUE_CONFIRMED_LOCATION",
        "Gives a vague meeting point post-booking — add the full address + postcode",
        "flagged",
      );
  }

  // 21. PREMATURE BOOKING CONFIRMATION — FLAG
  if (stage === "booked") {
    if (
      /\b(?:gone through|it'?s? (?:been |now )?(?:confirmed|accepted|approved|verified|sorted|done|processed|all good|locked in|secured)|booking (?:is |has been )?(?:confirmed|accepted|approved|live|active)|you'?re (?:all )?(?:confirmed|booked|sorted|good to go|locked in|set))\b/i.test(
        text,
      )
    )
      push(
        "PREMATURE_CONFIRMATION",
        "Claims the booking is confirmed but verification is still pending",
        "flagged",
      );
  }

  if (permissions && ((!permissions.can_confirm_booking && claimsBookingConfirmation(text)) ||
      (opts.rentalPermissions?.booking_dates||opts.newInquiry) && unsupportedBookingDateClaims(text,opts.rentalPermissions?.booking_dates??{},opts.newInquiry).length>0)) {
    push("PREMATURE_CONFIRMATION", "Claims confirmation or acceptance outside the current platform order's authority", "flagged");
  }
  const renterDeliveryMessages = [...opts.history.filter(message => message.role === "renter").map(message => message.content), opts.lastRenterMessage];
  if ((opts.newInquiry || permissions && !permissions.can_share_pickup_address) && hasPickupDisclosure(text,opts.pickupPrivacySources,opts.pickupArea,renterDeliveryMessages)) {
    push("PICKUP_DETAILS_EARLY", "Shares pickup details without a current confirmed platform order", "flagged");
  }

  // Future promises also have to respect the remaining platform steps.
  // A conditional clause must not bypass confirmation checks by treating
  // owner acceptance as payment/verification/confirmation all at once.
  if (stage === "awaiting_owner_approval" &&
    /\b(?:once|when|after|as soon as)\b.{0,60}\b(?:accepted|accept|approval|approved)\b/i.test(text) &&
    /\b(?:will|automatically|then)\b.{0,20}\b(?:confirmed|booked)\b/i.test(text) &&
    !/\b(?:payment|paid|verification|verified|platform confirms|platform confirmation)\b/i.test(text)) {
    push("PREMATURE_CONFIRMATION", "Promises confirmation on owner acceptance alone, without the remaining platform payment/verification steps", "flagged");
  }

  // 21b. UNFULFILLABLE BOOKING — FLAG (confirms gear we don't own)
  for(const item of forbiddenFulfillmentClaims(text,opts.unfulfillableItems??[],fulfillmentNames)) {
    push("UNFULFILLABLE_BOOKING", `Confirms/offers an item we cannot fulfil (${item})`, "flagged");
  }

  // 22. FALSE ACTION CLAIM — FLAG
  // Future-tense "I'll get it accepted" / "let me approve it" always flags (the
  // chat can't do admin actions). Past-tense "I've approved your request" only
  // flags when the booking ISN'T actually approved yet — otherwise it's true.
  // SELF-ATTRIBUTED admin actions — the chat can NEVER approve/accept/mark/
  // process, so attributing the act to itself is always wrong, even on an order
  // that IS approved ("just approved your booking" implies the chat did it).
  // 22b. CLAIMING A BOOKING CHANGE THAT NEVER HAPPENED.
  // The chat can only edit a booking where a modify_booking call actually
  // succeeded (Lab simulation). Anywhere else, "I've added the 100mm to your
  // booking" is fabricated — the renter turns up expecting a lens nobody put
  // on the order. Past/present tense only: "I can add X for £20/day" is an
  // offer and must stay allowed, since that is the upsell we want.
  if (!opts.bookingModified) {
    const editPatterns = [
      /\bI(?:'?ve| have)?\s*(?:just\s+)?(?:added|removed|taken off|put)\s+(?:the|it|that|those|them)\b/gi,
      /\b(?:added|removed|updated|changed|moved)\s+(?:it|the|your|this)\s*(?:booking|order|request|basket|rental|dates?|reservation)\b/gi,
      /\byour (?:booking|order) (?:now )?(?:includes|has been updated|is updated)\b/gi,
    ];
    const claimedEdit = editPatterns.some(pattern => [...text.matchAll(pattern)].some(match =>
      !/\b(?:have not|haven't|has not|hasn't|did not|didn't|do not|don't|not|never|without)\s+(?:(?:yet|just|actually|already|ever)\s+)*$/i
        .test(text.slice(Math.max(0, match.index! - 75), match.index).replace(/[’‘]/g, "'"))));
    if (claimedEdit)
      push(
        "FALSE_ACTION_CLAIM",
        "Says it changed the booking (added/removed gear or moved dates) but no booking edit was actually performed",
        "flagged",
      );
  }

  // 22c. INVENTED POPULARITY. "Most people also rent X" is a claim about our
  // own rental history. Without the pairing data it is fabricated, and it is
  // persuasive precisely because it reads as ordinary sales patter — live
  // -caught producing a confident list of "the most common additions" for an
  // item we had no pairing data on at all.
  if (!opts.hasPairingData) {
    const POPULARITY =
      /\b(most|many|other)\s+(?:people|renters|customers|clients)\s+(?:also\s+)?(?:rent|take|add|book|hire|go for|pair)\b|\bmost (?:common|popular)\s+(?:add-?ons?|additions?|pairings?|combos?)\b|\bcommonly (?:rented|paired|added)\b|\bpopular (?:add-?on|pairing|combo|choice) (?:with|for)\b/i;
    const hit = text
      .split(/(?<=[.!?])\s+|\n+/)
      .find((x: string) => POPULARITY.test(x));
    if (hit)
      push(
        "INVENTED_POPULARITY",
        `Claims what other renters typically take, with no pairing data for this item: "${hit.slice(0, 110)}"`,
        "flagged",
      );
  }

  // 22d. A delivery price must come from the current account + basket quote,
  // and must match it exactly. Avoid treating an unrelated daily rental price
  // in the same sentence as a delivery fee.
  const deliveryTerms = /\b(?:deliver\w*|courier|drop[\s-]?off|postage|shipping)\b/i;
  let deliverySentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => deliveryTerms.test(sentence));
  if (opts.deliveryCapability === "pickup_only" && asksDelivery) {
    const deliveryPromise = /\b(?:can|could|will|would|able to|happy to|check|confirm|quote|arrange|offer|provide|available|possible)\b[^.!?\n]{0,65}\b(?:delivery|deliver\w*|courier|shipping|charge|fee|quote)\b|\b(?:delivery|deliver\w*|courier|shipping)\b[^.!?\n]{0,30}\b(?:available|possible|offered)\b/i;
    const negativeDelivery = /\b(?:can't|cannot|won't|wouldn't|not able to|unable to|don't|do not|isn't|is not|unavailable|not available)\b[^.!?\n]{0,50}\b(?:delivery|deliver\w*|courier|shipping)\b|\b(?:delivery|deliver\w*|courier|shipping)\b[^.!?\n]{0,35}\b(?:isn't|is not|unavailable|not available)\b/i;
    const sentences = text.split(/(?<=[.!?])\s+|\n+/);
    const kept = sentences.filter((sentence) => {
      if (!deliveryTerms.test(sentence)) return true;
      const clauses = sentence.split(/[,;]|\bbut\b|\bhowever\b/i);
      const promisesInPositiveClause = clauses.some((clause) =>
        deliveryPromise.test(clause) && !negativeDelivery.test(clause),
      );
      return !promisesInPositiveClause;
    });
    if (kept.length !== sentences.length) {
      text = kept.join(" ").trim();
      push(
        "DELIVERY_CAPABILITY_CORRECTED",
        "Removed a delivery promise contradicted by the current account-scoped pickup-only check",
        "rewritten",
      );
    }
    const alreadyExplainsPickupOnly = /\b(?:don't|do not|can't|cannot|isn't|is not|unavailable|not available)\b[^.!?\n]{0,50}\b(?:delivery|deliver\w*|courier|shipping)\b|\b(?:delivery|deliver\w*|courier|shipping)\b[^.!?\n]{0,35}\b(?:isn't|is not|unavailable|not available)\b/i.test(text);
    if (!alreadyExplainsPickupOnly) text = `${text} ${pickupOnlyDeliveryAnswer}`.trim();
    deliverySentences = text
      .split(/(?<=[.!?])\s+|\n+/)
      .filter((sentence) => deliveryTerms.test(sentence));
  }
  const deliveryAmountClaims = deliverySentences.flatMap((sentence) => {
    const terms = [...sentence.matchAll(/\b(?:deliver\w*|courier|drop[\s-]?off|postage|shipping)\b/gi)]
      .map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
    const amounts = [...sentence.matchAll(/£\s?(\d+(?:\.\d{1,2})?)|\bGBP\s?(\d+(?:\.\d{1,2})?)/gi)]
      .map((match) => ({
        value: Number(match[1] ?? match[2]),
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
      }));
    const linkedClaims = amounts.flatMap((amount) => {
      const linked = terms
        .map((term) => {
          const gap = term.end <= amount.start
            ? sentence.slice(term.end, amount.start)
            : sentence.slice(amount.end, term.start);
          return { gap, distance: gap.length };
        })
        .filter(({ gap, distance }) =>
          distance <= 28 &&
          !/\b(?:plus|excluding|without|not including|in addition|total|subtotal|camera|lens|rental|equipment|per day|daily)\b|\/\s?(?:day|hour|rental)/i.test(gap),
        )
        .sort((a, b) => a.distance - b.distance)[0];
      return linked ? [{ value: amount.value, distance: linked.distance }] : [];
    });
    if (linkedClaims.length) return linkedClaims;
    // Some fabricated quotes put the price far from the word "delivery" in
    // the same sentence. Fall back only when there is no clear rental/item
    // price in that sentence to confuse with the delivery amount.
    if (
      amounts.length &&
      !/\b(?:camera|lens|rental|equipment|per day|daily|item|kit|hire)\b/i.test(sentence)
    ) {
      return [{ value: amounts[0].value, distance: 100 }];
    }
    return [];
  });
  const verifiedDeliveryFee = factPack?.pricing?.deliveryFeeGbp;
  const mismatchedDeliveryAmount = deliveryAmountClaims.find(({ value }) =>
    verifiedDeliveryFee == null || Math.round(value * 100) !== Math.round(verifiedDeliveryFee * 100),
  )?.value;
  if (
    mismatchedDeliveryAmount != null
  ) {
    push(
      "UNGROUNDED_DELIVERY_FEE",
      verifiedDeliveryFee == null
        ? `States a delivery price without a current account-and-basket quote: £${mismatchedDeliveryAmount}.`
        : `States a delivery price that differs from the verified round-trip quote of £${verifiedDeliveryFee}: £${mismatchedDeliveryAmount}.`,
      "flagged",
    );
  }
  const unsupportedDeliveryProcess = deliverySentences.find((sentence) =>
    /\blive\s+(?:courier|delivery)\s+(?:quote|price|pricing)\b|\b(?:courier|delivery)(?:\s+(?:fee|charge|cost|price|pricing|quote))?\s+(?:depends?|varies?|is subject to)\s+(?:on\s+)?[^.!?]{0,55}\b(?:pickup|collection|drop[\s-]?off|return|time|traffic)\b|\b(?:get|provide|confirm|pull)\s+(?:an?\s+)?(?:exact\s+)?(?:courier|delivery)?\s*(?:quote|rate|price)\s+(?:only\s+)?(?:once|after)\s+(?:the\s+)?(?:booking|reservation)\b|\b(?:exact\s+)?(?:delivery\s+)?(?:rate|price|quote)\s+(?:only\s+)?(?:once|after)\s+(?:the\s+)?(?:booking|reservation)\b/i.test(sentence),
  );
  if (unsupportedDeliveryProcess) {
    push(
      "DELIVERY_QUOTE_MISREPRESENTATION",
      `Misstates the checkout quote as live/time-dependent or unavailable until booking: "${unsupportedDeliveryProcess.trim().slice(0, 110)}"`,
      "flagged",
    );
  }
  const freeDeliveryClaim = deliverySentences.find((sentence) =>
    /\b(?:free|included|no charge|no extra cost|at no cost)\b/i.test(sentence),
  );
  if (freeDeliveryClaim && verifiedDeliveryFee !== 0) {
    push(
      "UNGROUNDED_DELIVERY_FEE",
      `Claims delivery is free or included without a verified zero-fee quote: "${freeDeliveryClaim.trim().slice(0, 110)}"`,
      "flagged",
    );
  }

  const adminActionText = text.replace(/[’‘]/g, "\'");
  const selfAdminAction =
    /\bjust (?:approved|accepted|confirmed) (?:your|the|this)\b/i.test(adminActionText) ||
    /\bI(?:'?ve| have| just)? (?:approved|accepted|confirmed) (?:it|your|the|this)\b/i.test(adminActionText) ||
    // "confirm" is only an admin claim when its OBJECT is the booking. Bare
    // "let me confirm what's in the kit" / "I can confirm the 100mm is
    // available" are ordinary English for "I'll check" — and the fact pack
    // itself INSTRUCTS the bot to say "I'll confirm the exact kit" when kit
    // data is missing. Blocking that made the system contradict itself and
    // withhold the entire reply: live-caught on "yes please, and what's
    // included in the bmpcc kit?", which returned an empty draft.
    /\b(?:I'?ll|let me|I can|I'?ve|just) (?:get it |have it )?(?:accept(?:ed)?|approv(?:e|ed))\b/i.test(adminActionText) ||
    /\b(?:I'?ll|let me|I can|I'?ve|just) (?:get |have )?(?:it |the |your |this )?(?:accept|approve|confirm)(?:ed)?\s+(?:your |the |this )?(?:booking|request|order|reservation|rental)\b/i.test(adminActionText) ||
    /\b(?:I'?ll|let me|I can|I'?ve|just|I'?m) (?:going to )?mark(?:ing|ed)? (?:it|the|your|this)?\s*(?:as )?(?:picked up|collected|returned|complete)\b/i.test(adminActionText) ||
    /\bprocess(?:ed|ing)? the return\b/i.test(adminActionText) ||
    /\bI'?m (?:accepting|confirming|approving)\b/i.test(adminActionText);
  if (selfAdminAction)
    push(
      "FALSE_ACTION_CLAIM",
      "Attributes an admin action (approve/mark pickup/return) to the chat — it can only draft, never act",
      "flagged",
    );
  // Passive "your booking is approved" — fine when it actually is; flag only when
  // it isn't approved yet. Must NOT fire on a future-conditional reference like
  // "I'll send the address the moment the booking is confirmed" — that's a
  // correct, present-tense-free deferral (and the EXACT phrasing the system
  // prompt itself tells the model to use for pickup-location disclosure, see
  // "PICKUP LOCATION" in renter_bot.ts). Found live via the Lab (2026-08-17):
  // this false positive was tripping the hard-escalation backstop on an
  // otherwise-correct draft, forcing an unnecessary escalation.
  else if (
    (opts.newInquiry || !opts.ownerApproved || !!permissions && !permissions.can_acknowledge_owner_acceptance) && claimsCurrentOwnerApproval(text)
  )
    push(
      "FALSE_ACTION_CLAIM",
      "Says the booking is approved, but it isn't approved yet",
      "flagged",
    );

  // A Native completion signal establishes receipt, not a condition inspection.
  // A renter's return claim alone still cannot establish either fact.
  if (
    /all good on the return|return(ed)? successful/i.test(text) ||
    opts.stage!=="COMPLETED" && /(all received|got it back|equipment received|gear received|return(ed)? (complete|confirmed)|everything.{0,15}(back|returned|received)|received.{0,10}(back|thanks))/i.test(text)
  )
    push("GEAR_RECEIPT_CONFIRMED", "Confirms gear received back — inspect before confirming", "flagged");

  // 24. LOW-VALUE RENTAL ACCEPTED WITHOUT UPSELL — FLAG (factPack-gated)
  if (opts.commercialContext?.status === "below" || (opts.commercialContext === undefined && factPack?.lowValueInstruction)) {
    // Pickup availability is a location/logistics fact, not acceptance of a
    // below-minimum rental. Evaluate short clauses so a later pickup clause
    // does not hide a separate affirmative rental-availability claim.
    const acceptanceClauses = text
      .split(/(?<=[.!?;])\s+|,\s*|\b(?:and|but|though|while)\b/i)
      .map((clause) => clause.trim())
      .filter(Boolean);
    const accepts = acceptanceClauses.some((clause) => {
      // Future conditions such as "I'll share the point once the booking is
      // confirmed" do not claim that the current booking was accepted.
      const currentClaim = clause.split(/\b(?:once|when|if|after|before|until|as soon as|the moment)\b/i, 1)[0].trim();
      const explicitlyConfirmedBooking =
        /\b(?:your|the|this)\s+(?:booking|rental|request|order|reservation)\s+(?:is\s+)?confirmed\b|\bconfirmed\s+(?:booking|rental|request|order|reservation)\b/i.test(currentClaim);
      return !!currentClaim &&
        !/\b(?:collection|pickup|pick[ -]?up|handover)\b/i.test(currentClaim) &&
        !/\b(?:not available|isn't available|unavailable|booked out)\b/i.test(currentClaim) &&
        (/\b(available|free for|sorted|all set|booked for you|good to go|locked in|reserved for you)\b/i.test(currentClaim) || explicitlyConfirmedBooking);
    });
    const hasUpsell =
      /\b(also|add|pair|bundle|minimum|booking total|complement|together with|suggest|recommend)\b/i.test(
        text,
      ) || commercialShootQuestion;
    // A failed verification creates a narrow recovery case: if the renter then
    // asks for a cheaper option, show a verified alternative for consideration.
    // Availability plus a question is a proposal, not acceptance of a below-
    // minimum booking. Keep the ordinary minimum guard for unsolicited options
    // and for any turn that actually changes the basket or confirms a booking.
    const failedVerificationLowValueProposal =
      opts.stage?.toUpperCase() === "VERIFICATION_FAILED" &&
      opts.bookingModified !== true &&
      /\b(?:cheaper|less expensive|lower[- ]value|less valuable|lower[- ]cost|lower cost|lower price)\b/i.test(
        opts.lastRenterMessage,
      ) &&
      /\b(?:would you like|do you want|would you consider|could you consider|would that work|if you(?:'d| would) like)\b/i.test(text) &&
      !opts.bookingModified &&
      !/\b(?:your|the|this)\s+(?:booking|rental|request|order|reservation)\s+(?:is\s+)?(?:confirmed|booked|accepted|reserved)\b/i.test(text);
    if (accepts && !hasUpsell && !failedVerificationLowValueProposal)
      push("LOW_VALUE_BLOCK", "Offers a prospective low-value booking without a relevant optional add-on", "flagged");
  }

  if (opts.commercialContext && /\b(?:minimum\s+(?:rental\s+value|booking\s+(?:value|amount)|(?:rental|hire|order)\s+(?:value|amount|charge)|spend)|(?:booking|rental|hire|order)\s+minimum)\b|\bminimum\s*(?:(?:rental|booking|order|hire|spend|charge|fee|amount|value)\s*)?(?:is|of|:)?\s*£|£\s*\d+(?:\.\d{1,2})?\s*(?:(?:booking|rental|hire|order|spend)\s+)?minimum\b/i.test(text)) {
    push("MINIMUM_POLICY_DISCLOSURE", "Discloses an internal commercial threshold or minimum policy", "flagged");
  }

  // 25. FORMATTING CLEANUP — STRIP
  const before = text;
  text = text
    .replace(/\]\]+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(\*{2,}|_{2,}|#{1,})/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s*—\s*/g, ", ") // em-dash → comma (persona forbids em-dashes)
    .replace(/(\d)\s*–\s*(\d)/g, "$1-$2") // en-dash range "10 – 12" → "10-12"
    .replace(/\s*–\s*/g, ", ") // any other en-dash → comma
    .replace(/^\s+|\s+$/g, "")
    .replace(/  +/g, " ");
  if (text !== before) push("FORMATTING", "Cleaned formatting artifacts", "stripped");

  // ── CONTRACT (intent-based must/mustNot) ────────────────────────
  // A short acceptance can complete an actual booking amendment. Use the
  // server-proven transition, rather than treating the incoming words alone
  // as an acknowledgment (or trusting the model's declared intent).
  const intent = opts.bookingModified ? "BOOKING_ACTION" : classifyDraftIntent(message);
  // Completeness is a property of the resolved request, not the presence of
  // any price in the context. Price claims above are still checked against
  // their exact native item/quantity/date evidence.
  const contract = enforceContract(text, intent);
  if (contract.blockPatterns.length) {
    const fixed = surgicalContractFix(text, contract.blockPatterns);
    if (fixed) {
      text = fixed;
      push("CONTRACT", `Removed ${intent} contract violation(s)`, "stripped");
    } else {
      for (const v of contract.violations)
        push(`CONTRACT:${v.label}`, v.detail, "flagged");
    }
  } else {
    for (const v of contract.violations)
      push(`CONTRACT:${v.label}`, v.detail, "flagged");
  }

  if (!verificationFailed && travelCompensation.eligible && travelCompensation.maximumGbp != null &&
      opts.pickupArea &&
      !isDiscountConcessionOffer(text)) {
    text = `${text.trim()}${text.trim() ? " " : ""}I can offer a one-time £${travelCompensation.maximumGbp.toFixed(2)} travel adjustment on this rental if that would make collecting and returning from ${opts.pickupArea} workable for your dates.`;
    travelCompensationAuthorized = true;
    push("TRAVEL_COMPENSATION_GATE", `Offered the authorized one-time travel adjustment after the renter objected to the disclosed pickup area; capped the offer at £${travelCompensation.maximumGbp.toFixed(2)}`, "rewritten");
  }

  // A vague period can start a useful scheduling exchange, but it cannot
  // confirm either appointment. Replace any answer that only accepts a
  // window with a request for the missing exact clock time(s). This is shared
  // by the real reply path and the isolated Lab path through guardDraft().
  const missingExactScheduleEndpoints=vagueScheduleEndpoints(message)
    .filter(endpoint=>!replyAsksExactScheduleTime(text,endpoint));
  if(missingExactScheduleEndpoints.length){
    const endpointMention=(sentence:string,endpoint:ScheduleEndpoint)=>
      new RegExp(String.raw`\b${SCHEDULE_ENDPOINT_WORDS[endpoint]}\b`,"i").test(sentence);
    const hasTimeReference=(sentence:string)=>
      new RegExp(String.raw`\b(?:${VAGUE_TIME_OF_DAY}|window|hours?|time)\b|${EXPLICIT_CLOCK_TIME}`,"i").test(sentence);
    const acceptsBroadWindow=(sentence:string)=>
      /\b(?:window|slot|time range)\b[^.!?\n]{0,60}\b(?:work|suit|okay|fine|acceptable)\b|\b(?:work|suit|okay|fine|acceptable)\b[^.!?\n]{0,60}\b(?:window|slot|time range)\b/i.test(sentence);
    const scheduleClauses=text.split(/(?<=[.!?])\s+(?=[A-Z“"'(])|\n+/);
    const retainedClauses=scheduleClauses.filter(sentence=>!missingExactScheduleEndpoints.some(endpoint=>
      endpointMention(sentence,endpoint)&&hasTimeReference(sentence)&&!replyAsksExactScheduleTime(sentence,endpoint),
    )&&!acceptsBroadWindow(sentence));
    text=[retainedClauses.join(" ").trim(),exactSchedulePrompt(missingExactScheduleEndpoints,windowText)].filter(Boolean).join(" ");
    push("EXACT_SCHEDULE_TIME_REQUIRED","Replaced a broad time-window acceptance with a request for the missing exact handoff time(s)","rewritten");
  }

  if (!text.trim()) push("EMPTY_DRAFT", "Cleanup left no renter-facing reply", "flagged");

  // Dedup identical flags (the same issue can match more than one pattern).
  const seen = new Set<string>();
  const deduped = flags.filter((f) => {
    const k = `${f.type}|${f.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // ── Confidence: only UNRESOLVED (flagged) issues count against it ──
  let confidence = 1;
  for (const f of deduped) {
    if (f.action !== "flagged") continue;
    confidence -=
      f.severity === "critical"
        ? 0.4
        : f.severity === "high"
          ? 0.15
          : f.severity === "medium"
            ? 0.07
            : 0.02;
  }
  confidence = Math.max(0.1, Math.min(1, Number(confidence.toFixed(2))));

  return { text, flags: deduped, confidence, modified: text !== draft };
}

/** A rewrite can remove the sentence that caused a critical flag. Recheck
 * the entire resulting reply before deciding whether that flag still applies.
 * If another rewrite occurs, retain the conservative first-pass result. */
export function guardFinalDraft(draft: string, opts: GuardOpts): GuardResult {
  const first = guardDraft(draft, opts);
  if (!first.modified || !first.flags.some(f => f.action === "flagged" && f.severity === "critical")) return first;
  const checked = guardDraft(first.text, opts);
  if (checked.text !== first.text) return first;
  const flags = [...first.flags.filter(f => f.action !== "flagged"), ...checked.flags];
  const unique = flags.filter((flag, index) => flags.findIndex(other =>
    other.type === flag.type && other.detail === flag.detail && other.action === flag.action) === index);
  return { ...checked, flags: unique, modified: first.modified };
}

// ── Intent classifier (compact port of classify.ts INTENT_PATTERNS) ─

export type DraftIntent =
  | "GREETING"
  | "ACKNOWLEDGMENT"
  | "GOODBYE"
  | "PRICING_INQUIRY"
  | "AVAILABILITY_CHECK"
  | "LOGISTICS"
  | "EQUIPMENT_QUESTION"
  | "NEGOTIATION"
  | "COMPLAINT"
  | "GENERAL";

export function classifyDraftIntent(msg: string): DraftIntent {
  const m = (msg ?? "").toLowerCase().trim();
  if (!m) return "GENERAL";
  const scores: Record<DraftIntent, number> = {
    GREETING: 0,
    ACKNOWLEDGMENT: 0,
    GOODBYE: 0,
    PRICING_INQUIRY: 0,
    AVAILABILITY_CHECK: 0,
    LOGISTICS: 0,
    EQUIPMENT_QUESTION: 0,
    NEGOTIATION: 0,
    COMPLAINT: 0,
    GENERAL: 0,
  };
  const add = (k: DraftIntent, p: RegExp, w = 1) => {
    if (p.test(m)) scores[k] += w;
  };
  add("NEGOTIATION", /\b(discount|cheaper|too (expensive|much|pricey)|best price|deal|lower|knock off|any chance.*(off|less)|reduce|negotiat|haggl)\b/, 3);
  add("COMPLAINT", /\b(broken|faulty|not working|damaged|scratched|disappointed|unhappy|refund|complain|terrible|awful|unacceptable|poor|issue with|problem with)\b/, 3);
  add("PRICING_INQUIRY", /\b(price|cost|how much|per day|daily rate|£|quote|total|charge)\b/, 2);
  add("AVAILABILITY_CHECK", /\b(available|availability|free|in stock|can i (get|rent|book|hire)|do you have|is (it|this|the).*(free|available)|still got)\b/, 2);
  add("LOGISTICS", /\b(pickup|pick up|collect|collection|return|drop ?off|deliver|delivery|address|where|when can i|what time|location|meet)\b/, 2);
  add("EQUIPMENT_QUESTION", /\b(does it|can it|spec|specs|compatible|work with|mount|battery|card|resolution|autofocus|weight|include[ds]?|comes with|what'?s in)\b/, 2);
  add("GREETING", /^(hi|hey|hello|good (morning|afternoon|evening)|yo)\b/, 2);
  add("GOODBYE", /\b(thanks|thank you|cheers|bye|goodbye|see you|appreciate it|no worries|all good)\b/, 1);
  add("ACKNOWLEDGMENT", /^(ok|okay|sure|got it|yes|yep|yeah|cool|great|perfect|sounds good|will do|fine|alright)\b(?:\s*,?\s*(?:please|thanks|thank you))?[.! ]*$/, 3);
  // Courtesy words describe how a request is introduced or closed, not its
  // business intent. Resolve substantive signals first; only a message with
  // none of those signals falls back to the social contracts. This prevents
  // object insertion order from letting "Hi" win a pricing/equipment tie.
  const select = (intents: DraftIntent[]): DraftIntent | null => {
    let best: DraftIntent | null = null, bestScore = 0;
    for (const intent of intents) if (scores[intent] > bestScore) {
      best = intent; bestScore = scores[intent];
    }
    return best;
  };
  return select(["COMPLAINT", "NEGOTIATION", "PRICING_INQUIRY", "AVAILABILITY_CHECK", "LOGISTICS", "EQUIPMENT_QUESTION"])
    ?? select(["GREETING", "ACKNOWLEDGMENT", "GOODBYE"]) ?? "GENERAL";
}

// ── Contract enforcement (port of contract.ts) ────────────────────

interface PatternRule {
  pattern: RegExp;
  label: string;
}

const UPSELL_PATTERNS: PatternRule[] = [
  { pattern: /\b(also (consider|recommend|suggest|grab|need|want)|pair.*(with|nicely)|complement|upgrade to)\b/i, label: "upsell-language" },
  { pattern: /\bmost (people|filmmakers|shooters|videographers|clients|renters) (also|grab|add|pair|get|use|find|need)\b/i, label: "most-people-upsell" },
  { pattern: /\bhave you (thought|considered) about\b/i, label: "have-you-considered" },
  { pattern: /\bworth (adding|considering|grabbing|getting)\b/i, label: "worth-adding" },
  { pattern: /\byou might (want|need|like|also)\b/i, label: "you-might-want" },
  { pattern: /\bI can (?:suggest|recommend) (?:the right|some|any) gear\b/i, label: "suggest-gear-upsell" },
  { pattern: /\bthat way I can (?:suggest|recommend|help|advise)\b/i, label: "that-way-upsell" },
  { pattern: /\bneed (?:any(?:thing)?|gear|equipment|accessories) (?:else|alongside|to go with|with (?:it|that|the))\b/i, label: "need-anything-else" },
  { pattern: /\bcan (?:recommend|suggest) (?:the best|the right|some|any) (?:gear|equipment|kit|setup)\b/i, label: "recommend-gear" },
  // 2026-08-17: added after a live reproduction where "Since you're grabbing
  // just the camera, would a gimbal or an extra fast lens be useful for what
  // you're working on?" survived every existing pattern above — a real
  // renter-facing upsell that guardDraft never saw, on an EQUIPMENT_QUESTION-
  // adjacent reply that had no upsell restriction at all (see CONTRACTS).
  { pattern: /\bwould\s+(?:a|an|some|that|those|these)\b[^.?!]{0,40}\b(?:be useful|be helpful|help(?: (?:you|with))?|come in handy)\b/i, label: "would-x-be-useful" },
  { pattern: /\bwould you (?:like|want|need)\s+(?:a|an|some|any)\b/i, label: "would-you-like-a" },
  { pattern: /\binterested in adding\b/i, label: "interested-in-adding" },
  { pattern: /\bwant me to (?:add|throw in|include|bundle|chuck in)\b/i, label: "want-me-to-add" },
  { pattern: /\bshould I (?:add|include|throw in|chuck in)\b/i, label: "should-i-add" },
  { pattern: /\b(?:can|shall) I (?:add|include|throw in)\b[^.?!]{0,30}\bfor you\b/i, label: "shall-i-add-for-you" },
];

const QUESTION_PATTERNS: PatternRule[] = [
  ...QUALIFY_PATTERNS.map((p) => ({ pattern: p, label: "qualify-question" })),
  { pattern: SHOOT_QUESTION_PATTERN, label: "shoot-type-question" },
  { pattern: /\bwhat (?:are you|kind of|type of) (?:shoot|shooting|filming|working on|project|production)\b/i, label: "project-question" },
  { pattern: /\bwhat dates?\b/i, label: "dates-question" },
];

interface Contract {
  maxLength?: number;
  mustNot?: PatternRule[];
}

type ContractIntent = DraftIntent | "BOOKING_ACTION";

const CONTRACTS: Partial<Record<ContractIntent, Contract>> = {
  // An amendment needs its resulting equipment, dates and total. It is still
  // a completion reply, so unsolicited upselling remains restricted.
  BOOKING_ACTION: { mustNot: [...UPSELL_PATTERNS] },
  GOODBYE: { maxLength: 150, mustNot: [...UPSELL_PATTERNS, ...QUESTION_PATTERNS] },
  ACKNOWLEDGMENT: { maxLength: 200, mustNot: [...UPSELL_PATTERNS] },
  // 2026-08-17: GREETING previously had no upsell restriction at all, even
  // though the system prompt bans upsell language unconditionally, no stage
  // exception mentioned. Reproduced live: two separate first-contact replies
  // (classified GREETING) both upsold ("pair it with a lens", "you might
  // want to...") completely unflagged. GREETING is the MOST common stage for
  // a first "is X available" message, so this was the widest-open gap.
  GREETING: {
    // A fully grounded first inquiry can include the item, dates, priced line,
    // basket total and a next-step question; 350 chars flagged valid quotes.
    maxLength: 400,
    mustNot: [
      { pattern: /£\d+[\s\S]*£\d+[\s\S]*£\d+/, label: "price-dump-on-greeting" },
      ...UPSELL_PATTERNS,
    ],
  },
  LOGISTICS: { maxLength: 300, mustNot: [...UPSELL_PATTERNS, ...QUESTION_PATTERNS] },
  // 2026-08-17 (reverted same day): briefly added UPSELL_PATTERNS to
  // PRICING_INQUIRY/EQUIPMENT_QUESTION/GENERAL on the assumption upsell was
  // unconditionally banned. Checked the live `rules` table — it isn't: the
  // seeded "Upsell Opportunities" rule (priority 7) explicitly directs
  // item-specific upsells (BMPCC→Canon 24-105mm, Sony→24-70mm GM, interview
  // shoots→mics+lights, etc.) "Natural, not pushy. Only when renter is
  // clearly interested." A renter asking a priced/equipment/general question
  // has already shown that interest — these are exactly the stages the rule
  // wants upselling to happen in, not stages to block it in. Reverted.
  // GREETING/ACKNOWLEDGMENT/GOODBYE/COMPLAINT stay restricted: none of those
  // represent "renter clearly interested in add-ons" yet.
  PRICING_INQUIRY: { mustNot: [] },
  COMPLAINT: { mustNot: [...UPSELL_PATTERNS] },
  NEGOTIATION: { mustNot: [...UPSELL_PATTERNS.filter((p) => p.label !== "upsell-language"), ...QUESTION_PATTERNS] },
  GENERAL: { mustNot: [] },
  // Relevant substitutions and necessary clarification are part of answering
  // availability. The stock/price/marketing guards still validate their facts.
  AVAILABILITY_CHECK: { mustNot: [] },
  EQUIPMENT_QUESTION: { mustNot: [] },
};

interface ContractOutcome {
  violations: { label: string; detail: string }[];
  blockPatterns: RegExp[];
}

function enforceContract(
  response: string,
  intent: ContractIntent,
): ContractOutcome {
  const violations: { label: string; detail: string }[] = [];
  const blockPatterns: RegExp[] = [];
  const c = CONTRACTS[intent];
  if (!c) return { violations, blockPatterns };

  if (c.maxLength && response.length > c.maxLength)
    violations.push({
      label: "maxLength",
      detail: `Reply is ${response.length} chars (max ${c.maxLength} for ${intent})`,
    });

  if (c.mustNot)
    for (const { pattern, label } of c.mustNot) {
      const m = response.match(pattern);
      if (m) {
        violations.push({ label, detail: `Has "${label}": "${m[0].slice(0, 40)}"` });
        blockPatterns.push(pattern);
      }
    }

  return { violations, blockPatterns };
}

function surgicalContractFix(response: string, blockPatterns: RegExp[]): string | null {
  if (!blockPatterns.length) return null;
  // Native quote blocks have line totals, not sentence punctuation. A closing
  // sentence must not pull the preceding financial paragraph into its removal.
  let removed=false;
  const clean=response.split(/\n{2,}/).map(paragraph=>{
    const sentences=paragraph.split(/(?<=[.!?])\s+/);
    return sentences.filter(sentence=>{
      if(!blockPatterns.some(p=>p.test(sentence)))return true;
      removed=true;return false;
    }).join(" ");
  }).filter(paragraph=>paragraph.trim());
  if(!removed || !clean.length)return null;
  const result = clean.join("\n\n").trim();
  if (result.length < 60) return null;
  return result;
}

// ── Chain-of-thought leak detection (port of filter.ts) ───────────

interface CotResult {
  stripped: boolean;
  cleanText: string;
  details: string[];
}

function detectAndStripChainOfThought(text: string): CotResult {
  const details: string[] = [];
  const lines = text.split("\n");
  const cotPatterns: { pattern: RegExp; weight: number; contextual?: boolean }[] = [
    // NB: conversational openers that collide with normal replies ("Let me
    // check on that", "Hold on", "OK so") are deliberately NOT here — for a short
    // draft they'd nuke a legitimate message. Only high-signal reasoning/leak
    // markers score, and the full-fallback only fires on multi-line dumps.
    { pattern: /^(Wait\.|Actually wait|Actually,? (?:wait|let me))/i, weight: 3 },
    { pattern: /^(Let me (?:think|re-read|re-check|reason|consider|figure|work) )/i, weight: 3 },
    { pattern: /^(I need to (?:think|consider|figure|decline|address))/i, weight: 3 },
    { pattern: /^(So (?:I (?:need|should|can|cannot|must)|this|the|for|given))/i, weight: 2, contextual: true },
    { pattern: /^(Given (?:it's|that|the|this))/i, weight: 2, contextual: true },
    { pattern: /\b\d+\s*(?:units?|items?|sets?|pieces?)\s*(?:available|remaining|left|in stock|booked|out)\b/i, weight: 3, contextual: true },
    // (?<![a-z0-9]): don't let model names like FX3 / A7x match "×3 available".
    { pattern: /(?<![a-z0-9])[×x]\s*\d+\b.*\b(?:available|booked|unavailable|in stock)\b/i, weight: 3, contextual: true },
    { pattern: /\bALL\s+\d+\s+(?:are|were)\s+(?:booked|rented|out)\b/i, weight: 3, contextual: true },
    { pattern: /\b(?:booked|rented)\s+(?:out\s+)?(?:to|by)\s+[A-Z][a-z]+\s+[A-Z]/, weight: 3 },
    { pattern: /\b(?:inventory|stock)\s+(?:shows?|says?|indicates?|has|level)/i, weight: 2, contextual: true },
    { pattern: /\b[A-Z][a-z]+\s+[A-Z][a-z]+\s+(?:from|has|booked|rented|booking|rental)\b/, weight: 2, contextual: true },
    { pattern: /\b(?:booked|reserved|rented)\s+(?:from\s+)?\d{4}-\d{2}-\d{2}\s+to\s+\d{4}-\d{2}-\d{2}\b/i, weight: 2, contextual: true },
    { pattern: /\b(?:the\s+)?owner\s+is\s+(?:unavailable|away|busy|on vacation|not available)/i, weight: 3, contextual: true },
    { pattern: /\bmanual\s+approval\b/i, weight: 2, contextual: true },
    { pattern: /\bpending_review\b/i, weight: 3 },
    { pattern: /\bowner(?:'s)?\s+(?:schedule|availability|calendar)\b/i, weight: 2, contextual: true },
    { pattern: /^\d+\.\s+(?:Tell|Let|Suggest|Decline|Address|Check|The |I (?:need|should|can|must))/i, weight: 2 },
    { pattern: /^(?:But|Also|And)\s+(?:wait|critically|importantly|the|I need)/i, weight: 2, contextual: true },
    { pattern: /\bwhat (?:lighting|items?|gear|alternatives?) do I have\b/i, weight: 3 },
    { pattern: /\bI (?:cannot|can't) fulfill\b/i, weight: 2, contextual: true },
    { pattern: /\blet me re-read\b/i, weight: 3 },
    { pattern: /\bI should suggest\b/i, weight: 2 },
  ];
  // Stock facts, camera model names (e.g. "Full Frame booking") and
  // fulfilment explanations are renter-facing content, not proof of private
  // deliberation. Context markers may extend an explicit reasoning dump but
  // cannot start one or strip a legitimate reply on their own.
  let block = 0;
  const lineBlocks = lines.map(line => { if (!line.trim()) block++; return block; });
  const explicitBlocks = new Set(lines.flatMap((line, i) =>
    cotPatterns.some(({pattern,contextual}) => !contextual && pattern.test(line.trim())) ? [lineBlocks[i]] : []));
  const lineScores = lines.map((line, i) => {
    const t = line.trim();
    if (!t) return 0;
    let s = 0;
    for (const { pattern, weight, contextual } of cotPatterns) if ((!contextual || explicitBlocks.has(lineBlocks[i])) && pattern.test(t)) s += weight;
    return s;
  });
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const cotCount = lineScores.filter((s) => s >= 2).length;
  const ratio = nonEmpty.length ? cotCount / nonEmpty.length : 0;
  const FALLBACK = "Thanks for your patience — let me get back to you on this shortly.";

  // Only a genuine multi-line reasoning dump (>=3 non-empty lines) may be
  // replaced wholesale. A 1-2 line draft is a real reply, never a leak.
  const first = lines.findIndex((l) => l.trim().length > 0);
  if (nonEmpty.length >= 3 && first >= 0 && lineScores[first] >= 2) {
    let cotEnd = first;
    let inCot = true;
    let blankRun = 0;
    for (let i = first; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) {
        blankRun++;
        continue;
      }
      if (inCot) {
        if (lineScores[i] >= 2) {
          cotEnd = i;
          blankRun = 0;
        } else if (blankRun >= 1 && lineScores[i] === 0) {
          inCot = false;
        } else {
          cotEnd = i;
          blankRun = 0;
        }
      }
    }
    if (inCot) {
      details.push("Entire reply was internal reasoning");
      return { stripped: true, cleanText: FALLBACK, details };
    }
    const clean = lines.slice(cotEnd + 1).join("\n").replace(/^\n+/, "").trim();
    if (clean.length > 30) {
      details.push(`Stripped leading reasoning block (${cotEnd + 1} lines)`);
      return { stripped: true, cleanText: clean, details };
    }
    details.push("Leading reasoning stripped, remainder too short — using fallback");
    return { stripped: true, cleanText: FALLBACK, details };
  }

  // Preserve a separate renter answer after a leading reasoning block before
  // using the whole-reply fallback for a scattered reasoning dump.
  if (ratio > 0.5 && nonEmpty.length >= 3) {
    details.push(`Full reasoning leak: ${cotCount}/${nonEmpty.length} lines were internal reasoning`);
    return { stripped: true, cleanText: FALLBACK, details };
  }

  if (cotCount > 0) {
    const clean = lines.filter((_, i) => lineScores[i] < 3).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (clean !== text.trim() && clean.length > 30) {
      details.push(`Stripped ${lines.length - clean.split("\n").length} scattered reasoning line(s)`);
      return { stripped: true, cleanText: clean, details };
    }
  }
  return { stripped: false, cleanText: text, details };
}

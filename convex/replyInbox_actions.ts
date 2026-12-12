"use node";

import type { BookingRecord } from "./lib/booking_record";
import type { RecommendationQuoteEvidence } from "./lib/renter_draft_evidence";
import { equipmentClaimsNeedProfiles } from "./lib/equipment_claim_profiles";
import { committedAmendmentConfirmation } from "./lib/amendment_confirmation";
import { replacementQuoteFallback } from "./lib/replacement_quote_fallback";
import { minimumRentalContext, type MinimumRentalContext } from "./lib/minimum_rental";
import { hasVerifiedNewInquiryContext, type PriceEvidence } from "./lib/price_claims";
import { stockRequestWithVerifiedQuoteItems, type StockRequest, type StockReceipt } from "./lib/stock_claims";
import type { KitEvidence } from "./lib/kit_claims";
import { amendedDraftContext, currentDraftReview, type DraftContextTransition, type DraftReview } from "./lib/draft_review";
import { unknownKitItems } from "./lib/renter_kit_evidence";
import { canonicalGenerationError, canonicalGenerationException, type CanonicalGenerationError, type GenerationDiagnosticStage } from "./lib/canonical_generation_error";
import { renterBotDraftEndpoint } from "./lib/renter_bot_draft_endpoint";
import { legacyRenterDraftSuppressed } from "./lib/hm_draft_pilot";
import { hasCompleteRenterBotLabTurnBinding, renterBotLabTurnBindingMatches } from "./lib/renter_bot_lab_turn_binding";

import {renterAccountVoice} from "./lib/renter_account_voice";
import type { OwnerCheck } from "./lib/owner_checks";
import { unsupportedCatalogueReadinessClaims } from "./lib/catalogue_readiness";
/**
 * Reply Inbox — Node-runtime actions (LLM draft + gated live Hygglo send).
 *
 * Split from convex/replyInbox.ts because both the `ai` package (draft) and the
 * Hygglo write chokepoint live behind the "use node" runtime, while Convex
 * queries/mutations must NOT. See replyInbox.ts for the queue + bookkeeping.
 *
 * SEND GATE (Daniel, 2026-06-22): the live send is enabled but isolated.
 * `sendManualRenterMessage` is behind its OWN env gate ALLOW_MANUAL_RENTER_SEND
 * (decoupled from READ_ONLY_MODE) so Daniel's hand-typed dashboard replies go
 * out for real while automation writes stay blocked by READ_ONLY_MODE. ONLY a
 * deliberate Send click reaches this action — no cron/scheduler calls it.
 */
import { action, internalAction, internalActionOf } from "./owner_functions";
import { v } from "convex/values";
import { HYGGLO_API_VERSION } from "../src/hygglo-core/auth";
import { normalizeClaimedFacts, type DraftEvidence } from "./lib/renter_draft_evidence";
import { internal } from "./_generated/api";
import { getActionLlmModel } from "./item_resolver";
import { gatedGenerateText } from "./lib/gatedGenerate";
import { sameDraftApproval } from "./lib/draft_review";
import { renterBotRuntimeAllowed } from "./lib/renter_bot_runtime";
import { guardDraft, guardFinalDraft, type DraftFlag } from "./lib/draft_guard";
import { discloseReplacementSource } from "./lib/renter_replacement_proposal";
import { verifiedPickupReasonForSingleListing } from "./lib/renter_bot_listing_pickup";
import { assessTravelCompensation, verifiedRentalChargeGbp } from "./lib/travel_compensation";
import { dnaSummary } from "./lib/renter_dna";
import {
  sendManualRenterMessage,
  manualApproveOrder,
  manualDeclineOrder,
} from "../src/lib/hygglo-write";
import {
  getAccountCredentials,
  getHyggloAccessToken,
  hyggloAuthHeaders,
  HYGGLO_API_BASE,
} from "../src/lib/hygglo-auth";

// ── AI draft ──────────────────────────────────────────────────────

/**
 * Generate (and cache) a suggested owner reply for a thread, grounded in the
 * account persona + booking context + recent messages. User-driven, so it
 * bypasses the UK quiet-hours LLM gate. Returns the draft text.
 */
export const generateDraft = action({
  args: {
    thread_id: v.string(),
    /** Canonical Lab turn identity; carried through draft generation and tools. */
    request_message_id: v.optional(v.string()),
    lab_turn_id: v.optional(v.string()),
    lab_lease_token: v.optional(v.string()),
    /**
     * Prompt-optimiser hook (GEPA). Forwarded verbatim to the draft route,
     * which honours it ONLY on __probe__ threads and only swaps the CRAFT
     * rules — never ground truth, tools, or any price/availability fact.
     *
     * It lives here rather than the optimiser calling the route directly so
     * RENTER_BOT_API_SECRET stays server-side and is never handled locally.
     */
    craft_override: v.optional(v.string()),
    /** Probe-only model swap for adherence bake-offs; route gates it to __probe__ threads. */
    model_override: v.optional(v.string()),
    /** Explicit operator retry after reviewing/correcting the source facts. */
    retry_review: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    { thread_id, request_message_id, lab_turn_id, lab_lease_token, craft_override, model_override, retry_review },
  ): Promise<{
    status: "ok" | "skipped";
    draft?: string;
    confidence?: number;
    flags?: DraftFlag[];
    rejectedDraft?: string;
    usedTools?: boolean;
    tool_stats?: { steps: number; total: number; byName: Record<string, number>; duplicates: number; errors: number; queries?: string[]; calls?: Array<{ call_id?: string; name: string; args: unknown; result?: unknown; error: boolean }> } | null;
    token_usage?: { prompt: number | null; completion: number | null; cached: number | null; cost: number | null } | null;
    model_id?: string;
    draft_intent?: string;
    draft_stage?: string;
    cost_usd?: number;
    verified_delivery_fee_gbp?: number;
    evidence?: DraftEvidence;
    for_message_id?: string | null;
    diagnostic_candidate?: string;
    native_quote_diagnostic?: string;
    guard_candidate?: string;
    facts_claimed?: Array<{ kind: string; value: string; sourceTool: string; sourceCallId: string; verified: boolean }>;
    /**
     * "needs_human" now carries WHY after a colon (e.g.
     * "needs_human:unparseable_model_output"). A bare escalation was
     * undiagnosable: six appeared in one sweep with no way to tell a model
     * that declined from output we failed to parse.
     */
    reason?: string;
    generation_error?: CanonicalGenerationError;
    review?: DraftReview;
  }> => {
    if (!renterBotRuntimeAllowed(thread_id)) return {status:"skipped",reason:"lab_only_pending_written_consent"};
    if (thread_id.startsWith("__probe__")) {
      if (!hasCompleteRenterBotLabTurnBinding(thread_id, request_message_id, lab_turn_id, lab_lease_token)) {
        return {status:"skipped",reason:"stale_lab_turn"};
      }
      const [turn, latest] = await Promise.all([
        ctx.runQuery(internal.renter_bot_lab_actions.getTestTurn, { turn_id: lab_turn_id! }),
        ctx.runQuery(internal.renter_bot_lab_actions.getLatestMessageForThread, { thread_id }),
      ]);
      if (!renterBotLabTurnBindingMatches({
        thread_id,
        request_message_id: request_message_id!,
        lab_turn_id: lab_turn_id!,
        lab_lease_token: lab_lease_token!,
      }, turn, latest)) return {status:"skipped",reason:"stale_lab_turn"};
    }
    const generationToken = crypto.randomUUID();
    const claim = await ctx.runMutation(internal.replyInbox.claimDraftGeneration, { thread_id, token: generationToken });
    if (!claim.ok) return { status: "skipped", reason: claim.reason };
    try {
    // Make sure we know the inquiry's listing before drafting — pulls the order
    // detail's items onto conv.inquiry_items (no-op if cached or a reservation
    // already carries the items). This is what stops "I don't know which item."
    try {
      await ctx.runAction(internal.inquiry_context.__service_resolveForThread, { thread_id });
    } catch {
      /* best-effort grounding */
    }

    let c = await ctx.runQuery(internal.replyInbox.getThreadContext, {
      thread_id,
    });
    if (legacyRenterDraftSuppressed(c.account_slug, thread_id)) {
      return { status: "skipped", reason: "hygglo_manager_draft_active" };
    }
    const heldReview = currentDraftReview(c.draft_review, { message_id: c.last_message_id,
      epoch: c.draft_epoch, context_key: c.draft_context_key });
    if (heldReview && !retry_review) return { status: "skipped", reason: heldReview.reason,
      flags: heldReview.flags, evidence: heldReview.evidence, review: heldReview, for_message_id: c.last_message_id };
    let ownerChecks: OwnerCheck[] = [];
    const recordReview = async (reason: string, flags: DraftFlag[], evidence?: DraftEvidence) => {
      if (!c.last_message_id) return { ok: false as const, reason: "stale_inbound" };
      return ctx.runMutation(internal.replyInbox.setDraftReview, { thread_id, message_id: c.last_message_id,
        epoch: c.draft_epoch, context_key: c.draft_context_key, stage: c.conversation_stage, reason, flags, evidence, owner_checks: ownerChecks });
    };

    if(c.renter_identity_conflict) {
      const reason="needs_human:renter_identity_conflict";
      const flags:DraftFlag[]=[{type:"RENTER_IDENTITY_CONFLICT",severity:"critical",action:"flagged",detail:"Native renter links disagree. Trust and history were withheld; the owner must resolve the identity before drafting."}];
      const saved=await recordReview(reason,flags);
      if(!saved.ok)return {status:"skipped",reason:saved.reason};
      return {status:"skipped",reason,flags,review:saved.review,for_message_id:c.last_message_id};
    }

    // Renter messages (oldest→newest) for negotiation + routing reads.
    const renterMsgs = c.messages
      .filter((m) => m.role === "renter")
      .map((m) => m.content);
    const lastRenter = renterMsgs[renterMsgs.length - 1] ?? "";

    // Phase 4 negotiation ladder (harvested from the dormant renter_bot stack):
    // objection count → HOLD_FIRM / OFFER_ALTERNATIVES / SOFT_YIELD framing.
    const negotiation = c.negotiation;

    // Phase 4 model routing: high-stakes turns go to the stronger model.
    const lr = lastRenter.toLowerCase();
    const rentalShipped =
      ["VERIFIED", "BOOKED_AFTER_VERIFIED", "DELIVERED"].includes(
        c.order_step ?? "",
      ) ||
      c.status === "ongoing" ||
      c.status === "confirmed";
    const highStakes =
      /\b(refund|compensat|money back|my money|reimburse|chargeback)\b/.test(lr) ||
      (rentalShipped &&
        /\b(scratched|broke|broken|damaged|dropped|not working|won'?t turn on|cracked|smashed|shattered|malfunction|faulty)\b/.test(
          lr,
        )) ||
      /\b(lawyer|sue|legal action|court|trading standards|small.?claims|ombudsman|paypal dispute)\b/.test(
        lr,
      ) ||
      /🙄|😒|😤|\b(oh (?:great|wonderful|fantastic|perfect|brilliant)|really professional|wow.*service)\b/.test(
        lr,
      ) ||
      ((negotiation.threadObjectionCount??negotiation.objectionCount) >= 1 && (c.gross_paid_gbp ?? 0) >= 200);

    // Stage-specific objective for the draft (sales funnel awareness).
    const STAGE_OBJECTIVE: Record<string, string> = {
      INQUIRY:
        "Answer the request and resolve decision-critical logistics before inviting a booking request; don't push or upsell.",
      INTERESTED:
        "Answer their questions and resolve any remaining booking requirements before moving toward a request.",
      READY_TO_BOOK:
        "Resolve remaining requirements, especially pickup-area acceptance and exact times, before inviting them to submit a request.",
      BOOKED:
        "Request placed but NOT yet confirmed/paid — guide them through payment/verification; do NOT say it's confirmed.",
      CONFIRMED:
        "Booked and paid — handle logistics (pickup, times) precisely; this is locked in.",
      COMPLETED: "Rental's done — wrap up warmly, no upsell.",
      DEAD: "Likely lost — a light, no-pressure door-open only.",
    };
    const stageLine = c.conversation_stage
      ? `Stage goal: ${STAGE_OBJECTIVE[c.conversation_stage] ?? c.conversation_stage}`
      : null;
    const negotiationLine =
      negotiation.stance !== "NONE"
        ? `Negotiation (internal, ${negotiation.stance}): ${negotiation.suggestedFraming}`
        : null;

    const system =
      (c.persona_prompt ??
        "You are the equipment owner replying to a renter on the Hygglo rental marketplace.") +
      "\n\nWrite my next reply to the renter as a real person texting on a rental " +
      "marketplace. Answer their latest message specifically, using the booking " +
      "context below.\n\n" +
      "Sound human, the way I'd actually text someone:\n" +
      "- Short and to the point, usually 1-3 sentences. This is a chat, not an email.\n" +
      "- Use contractions (I'll, you're, it's, that's) and a warm, easy tone.\n" +
      "- NO corporate filler or clichés. Never write 'I hope this finds you well', " +
      "'Thank you for reaching out', 'Please don't hesitate', 'at your earliest " +
      "convenience', 'kindly', 'rest assured'.\n" +
      "- NO em-dashes. Use commas, full stops, or separate sentences.\n" +
      "- No greeting unless it genuinely fits, and no formal sign-off or name placeholder.\n" +
      "- Don't over-explain or hedge. Say the useful thing plainly.\n" +
      "- Answer only the renter's current request and the next required decision. Don't volunteer a full kit inventory or accessory upsell unless they ask or it is needed to answer.\n" +
      "- Only say 'I'll check' when the answer genuinely is NOT in the FACTS below. " +
      "If the FACTS already say an item is AVAILABLE for the dates, tell them it's " +
      "available, do NOT say you'll check. If an item is listed as NOT IN OUR " +
      "INVENTORY, say we don't have that exact one and offer the closest thing we " +
      "do, do NOT say you'll check on it. Don't promise to check something you " +
      "already know.\n\n" +
      "Grounding: state as fact ONLY what's in the FACTS list and booking context " +
      "below. Do NOT invent prices, availability, specs, dates, policies, or suggest " +
      "gear we don't own. If you need something that isn't listed, say I'll check " +
      "rather than guessing. OWNING vs NOT OWNING (important): the FACTS list the " +
      "FULL gear we own, grouped by category — treat that as authoritative for what " +
      "we stock. If the renter names a SPECIFIC model and it's in the owned list or " +
      "the real listing facts, confirm it. If they name a specific model that is NOT " +
      "in the owned list AND NOT in the listing facts (e.g. a specific camera, " +
      "monitor, recorder or lens we don't have), we don't stock that exact one — do " +
      "NOT confirm it, say it's available, or quote a price for it. Instead say we " +
      "don't have that specific model and offer the closest thing we DO own in the " +
      "same category (a camera for a camera, a monitor/recorder for a monitor, and so " +
      "on). Never claim we have 'no alternatives' — there's always something in a " +
      "category. If a request is vague and you can't tell which owned item it maps " +
      "to, ask which exact item they mean instead of guessing. If they haven't placed a booking request yet (inquiry), " +
      "nudge them to send one. If the booking stage says PENDING REQUEST, I have " +
      "NOT approved it yet — do NOT say it's approved/confirmed or tell them to pay; " +
      "acknowledge, confirm availability if known, and say I'll get it approved/" +
      "sorted shortly. Only say it's approved + they can pay when the stage clearly " +
      "says APPROVED/awaiting payment (not pending). Once a booking is approved " +
      "or confirmed, do NOT mention availability or say items are 'free for these " +
      "dates' — they're already booked for them, just answer the actual question.\n\n" +
      "REAL-WORLD FACTS — reason carefully: NEVER claim a product 'isn't out " +
      "yet', 'isn't released', is discontinued, fake, or doesn't exist. Your " +
      "training is months out of date, so anything the renter names (a new iPhone, " +
      "camera, lens, etc.) is almost certainly real and already released, treat it " +
      "that way. Answer compatibility/technical questions on the merits, the " +
      "physical connection (HDMI/SDI out, USB-C, mount, power, file format), not on " +
      "release dates. Example: 'The Atomos records via HDMI, so as long as the " +
      "phone has clean HDMI out it'll work' — never 'that phone isn't out yet'. The " +
      "ONLY existence claim you may make is whether WE stock an item, and only from " +
      "the FACTS.\n\n" +
      "TIMES, HOURS & RULES (important):\n" +
      "- Do NOT rubber-stamp a specific pickup/return time or say a time 'is fine' on " +
      "your own. Only agree to a time if it clearly falls within the business hours " +
      "below; if hours aren't given or the time looks early/late (e.g. 8am, late night), " +
      "say I'll confirm the exact time rather than committing to it.\n" +
      "- Respect the delivery policy and business rules below; don't promise delivery " +
      "outside the stated area or invent terms.\n" +
      "- If the renter supplies a full UK postcode and asks about delivery, call " +
      "check_location. When it returns delivery_fee_gbp, quote that exact amount as " +
      "the round-trip fee for the current basket. Do not describe it as live courier " +
      "pricing or say it depends on pickup/return times. If no verified fee returns, " +
      "explain that delivery is unavailable for this postcode/basket when the tool " +
      "reports an out-of-range or heavy-item restriction, and offer pickup. If the " +
      "tool cannot quote because information is missing or unverified, ask only for " +
      "the missing information and never estimate. A delivery " +
      "fee is separate from the gated pickup-travel adjustment.\n" +
      "- NEVER mention internal policy, flags, ratings, or blacklisting to the renter.\n" +
      (c.response_style
        ? `\nMatch this house voice exactly: ${JSON.stringify(c.response_style)}.\n`
        : "") +
      "\nOutput ONLY the message body. No preamble, no surrounding quotes, no sign-off.";

    const transcript = c.messages
      .map((m) => `${m.role === "owner" ? "Me (owner)" : "Renter"}: ${m.content}`)
      .join("\n");

    const STAGE: Record<string, string> = {
      REQUEST: "PENDING REQUEST — awaiting my approve/decline",
      APPROVED: "APPROVED — awaiting the renter's payment",
      FUNDS_RESERVED: "APPROVED — awaiting the renter's payment",
      VERIFIED: "VERIFYING the renter's ID",
      BOOKED_AFTER_VERIFIED: "CONFIRMED — booking is locked in",
      DELIVERED: "OUT — gear is currently with the renter",
      RETURNED: "RETURNED — gear back, wrapping up",
      REVIEWED: "COMPLETE",
      CANCELED: "CANCELLED",
    };
    const requestLine = !c.has_reservation
      ? "Booking stage: INQUIRY — renter has NOT placed a booking request yet"
      : c.is_request
        ? "Booking stage: PENDING REQUEST — awaiting my approve/decline"
        : `Booking stage: ${(c.order_step && STAGE[c.order_step]) ?? c.status ?? "active"}`;

    // Once the booking is approved/confirmed, availability is moot (the gear is
    // already theirs) — feeding "AVAILABLE / free for these dates" just makes the
    // draft say "free for these days" pointlessly (Daniel, 2026-06-28). Only an
    // un-approved request/inquiry still cares whether it's free.
    const APPROVED_OR_LATER = new Set([
      "APPROVED",
      "FUNDS_RESERVED",
      "VERIFIED",
      "BOOKED_AFTER_VERIFIED",
      "DELIVERED",
      "RETURNED",
      "REVIEWED",
    ]);
    const bookingApproved =
      !c.is_request &&
      (((c.order_step ?? "") && APPROVED_OR_LATER.has(c.order_step ?? "")) ||
        ["confirmed", "ongoing", "completed"].includes(
          (c.status ?? "").toLowerCase(),
        ));

    // REAL LISTING FACTS — the authoritative price + included-kit + discount from
    // the LIVE Hygglo listing for the items in play. Fixes the generic
    // pricing_catalog being wrong (e.g. FX3 £34-40 vs the real £70) and surfaces
    // the true "Included in this rental" set + per-listing discounts. Price is
    // already cached in online_listings; the description is lazily fetched from
    // the detail endpoint (the rescan list endpoint omits it) and cached.
    type ListingFact = {
      product_id: number;
      name: string;
      daily_price: number | null;
      description: string | null;
    };
    let listingFacts: ListingFact[] = [];
    if (c.account_slug && c.listing_product_ids?.length) {
      try {
        listingFacts = (await ctx.runQuery(internal.online_listings.__service_factsForProducts, {
          account_slug: c.account_slug,
          product_ids: c.listing_product_ids,
        })) as ListingFact[];
        const missing = listingFacts.filter((f) => !f.description || f.description.length === 600 || f.description.length === 2500);
        if (missing.length) {
          const creds = await getAccountCredentials(c.account_slug);
          const token = await getHyggloAccessToken({ ...creds, accountSlug: c.account_slug });
          for (const f of missing) {
            try {
              const res = await fetch(`${HYGGLO_API_BASE}/${HYGGLO_API_VERSION}/my/products/${f.product_id}`, {
                headers: hyggloAuthHeaders(token),
              });
              if (!res.ok) continue;
              const p = (await res.json()) as { description?: string };
              const desc = (p.description ?? "").trim();
              if (desc) {
                f.description = desc.replace(/\s+/g, " ").slice(0, 600);
                await ctx.runMutation(internal.online_listings.setDescription, {
                  account_slug: c.account_slug,
                  product_id: f.product_id,
                  description: desc,
                });
              }
            } catch {
              /* skip this listing */
            }
          }
        }
      } catch {
        /* best-effort — draft still works without live listing facts */
      }
    }
    const realPriceByName = new Map<string, number>();
    for (const f of listingFacts)
      if (f.daily_price != null) realPriceByName.set(f.name.toLowerCase(), f.daily_price);
    const listingFactsBlock = listingFacts.length
      ? "REAL LISTING FACTS (authoritative — quote THESE exact daily prices; state what's included from the listing's own 'Included in this rental' text; mention any discount the listing states, e.g. weekly deals — do NOT invent kit or prices):\n" +
        listingFacts
          .map(
            (f) =>
              `- ${f.name}: ${f.daily_price != null ? `£${f.daily_price}/day` : "see listing"}${f.description ? `. Listing text: ${f.description}` : ""}`,
          )
          .join("\n")
      : null;

    // Phase 2 Knowledge Fence: a numbered list of the ONLY facts the AI may
    // state — real availability + price + specs (resolved from inventory,
    // confirmed bookings only) + pickup windows + the owned-camera guard.
    const facts: string[] = [];
    if (!bookingApproved && c.availability && c.availability.items.length)
      for (const it of c.availability.items)
        facts.push(
          it.available
            ? `${it.name}: AVAILABLE for these dates (${it.free} of ${it.total_units} free)`
            : `${it.name}: NOT available for these dates (booked out) — do not confirm it; offer an alternative or say I'll check`,
        );
    // Never use generic inventory/catalog prices for a requested listing. A
    // set and a single item can share the same keywords but have very different
    // prices. Without an exact product-id-backed listing fact, the draft must
    // say it will check rather than quote a number.
    if (c.fact_pack?.specs?.length)
      for (const s of c.fact_pack.specs) facts.push(`${s.name} — ${s.text}`);
    if (c.pickup_windows?.length)
      facts.push(
        `Pickup/return windows (Europe/London): ${c.pickup_windows.map((w) => `${w.start}–${w.end}`).join(", ")}`,
      );
    if (c.unfulfillable?.length)
      facts.push(
        `NOT IN OUR INVENTORY — ${c.unfulfillable.join(", ")}. We don't stock this exact item. Do NOT confirm it, say it's approved, or quote a price for it. Tell the renter warmly that we can't provide that specific item and offer a real owned alternative (or say I'll sort it). Do NOT explain why the listing exists or call it a test/error.`,
      );
    const factsBlock = facts.length
      ? "FACTS — the ONLY information you may state as fact. If something you need isn't listed, say I'll check; never guess prices, specs, availability, dates, policies, or gear we don't have:\n" +
        facts.map((f, i) => `[F${i + 1}] ${f}`).join("\n")
      : null;

    // Do we have ANY item-level grounding? If not (a bare inquiry with no
    // resolved item/availability/pricing), the draft must ASK, not assert.
    // Computed here (before the Mastra call below) purely for the FALLBACK
    // prompt's noGroundingLine — freshInquiryItems isn't known yet at this
    // point. The guardDraft call much further down uses
    // hasItemGrounding || freshInquiryItems.length instead, once that's set.
    const hasItemGrounding = !!(
      listingFacts.length ||
      c.availability?.items?.length ||
      c.fact_pack?.specs?.length
    );
    const noGroundingLine = hasItemGrounding
      ? null
      : "I do NOT have this item's availability, stock count, price, or specs in front of me. Do NOT say it's available/free/in stock, do NOT state a quantity, do NOT quote a price, and do NOT state any spec or dimension (screen size, resolution, weight, aperture, etc.). Ask which exact item or listing they mean and tell them to send a booking request so I can check and confirm.";

    // Renter trust line — feed the AI who it's talking to (it must NOT repeat
    // this to the renter; it just informs tone + caution).
    const rt: string[] = [];
    if (c.renter_rating != null) rt.push(`${c.renter_rating}★${c.renter_review_count != null ? ` from ${c.renter_review_count} reviews` : ""}`);
    if(c.prior_rentals)rt.push(`${c.prior_rentals} recorded prior rentals with this business`);
    if(c.renter_total_rentals!=null)rt.push(`${c.renter_total_rentals} completed rentals across Hygglo`);
    if (c.renter_blacklisted) rt.push("BLACKLISTED");
    else if (c.renter_flagged) rt.push("FLAGGED for manual review");
    const lowRated = c.renter_rating != null && c.renter_rating < 4;
    const lowRevText =
      c.low_reviews && c.low_reviews.length
        ? ` Past low reviews: ${c.low_reviews.map((r) => `${r.rating}★ "${r.text.slice(0, 80)}"`).join("; ")}.`
        : "";
    const renterLine = rt.length
      ? `Renter trust (internal, do NOT mention): ${rt.join(", ")}.${lowRated ? " Low rating — be helpful but don't over-commit; I'll vet them." : ""}${lowRevText}`
      : null;

    // RenterDNA tone read + returning-renter awareness (internal, adapt tone).
    const dnaText = dnaSummary(c.renter_dna);
    const dnaLine = dnaText
      ? `Renter style (internal, adapt my tone to match, never mention): ${dnaText}.`
      : null;
    const welcomeLine = c.prior_rentals
      ? `Recorded prior rentals with this business support a warm, familiar tone where appropriate.`
      : null;

    // Phase 5: house rules (rules table), money-saving bundle, hard truths.
    const rulesBlock = c.house_rules?.length
      ? `House rules (internal, follow but NEVER quote verbatim or mention to the renter):\n${c.house_rules.map((r) => `- ${r}`).join("\n")}`
      : c.business_rules
        ? `House rules (internal, follow but never quote): ${JSON.stringify(c.business_rules)}`
        : null;
    const bundleLine = c.bundle_suggestion
      ? `Optional money-saving bundle (mention only if it genuinely fits their shoot — never pushy): ${c.bundle_suggestion.name}${c.bundle_suggestion.price ? ` (${c.bundle_suggestion.price})` : ""}${c.bundle_suggestion.note ? ` — ${c.bundle_suggestion.note}` : ""}`
      : null;
    const hardTruthsBlock = c.hard_truths
      ? `HARD TRUTHS (read these last, they override anything above):\n${c.hard_truths}`
      : null;
    const pickupArea = c.pickup_area?.trim() || null;
    const pickupAddress = c.pickup_address?.trim() || null;
    const pickupConfirmed = bookingApproved && !!pickupAddress;
    const rentalChargeGbp = verifiedRentalChargeGbp({
      rentalChargeGbp: c.gross_paid_gbp != null
        ? Math.max(0, c.gross_paid_gbp - (c.delivery_fee_gbp ?? 0))
        : null,
      // A complete Native inquiry quote is the authoritative rental amount
      // before payment; estimates and per-day rates never authorize a cap.
      verifiedInquiryQuoteGbp: c.negotiation?.lastPriceOfferedGbp ?? null,
    });
    const travelCompensation = assessTravelCompensation({
      history: c.messages as { role: "owner" | "renter"; content: string }[],
      lastRenterMessage: lastRenter,
      pickupArea,
      rentalChargeGbp,
    });
    const pickupLocationBlock = pickupArea
      ? [
          `AUTHORITATIVE PICKUP FOR THE SELECTED ACCOUNT (${c.account_slug ?? "unknown"}): this rental's pickup area is ${pickupArea}. This listing is only available for collection from this account's configured pickup point.`,
          pickupConfirmed
            ? `The current booking is confirmed. Exact pickup point: ${pickupAddress}. You may share it now.`
            : "The current booking is not confirmed. Share only the vague pickup area above; do not reveal any street address, postcode, map link, or exact meeting point.",
          travelCompensation.pickupAreaAccepted
            ? "The renter has accepted this account's pickup area. You may continue with the next booking step, while still confirming any missing exact pickup/return times."
            : "PICKUP-AREA GATE: Before inviting the renter to proceed, submit, or book, state this account's pickup area and ask whether collection and return there work for their dates. Wait for an explicit yes before inviting submission. You may still answer questions and update proposed items, dates, or prices; those changes are not a confirmed booking.",
          "If the renter names a different listing area or asks if it is real, answer with the grounded reason: state that this kit is only available for collection and return from this account's configured pickup area, then explain that a handoff from the other/listed location cannot be arranged for this rental. Apologize briefly for the confusion; ask whether collecting and returning in this account's area works for their dates. A bare 'collection is arranged from [area]' is incomplete and must not be the whole answer. Do not say the other area is fake/nonexistent or that all accounts use one central pickup. Never invent repair, another rental, relocation, or consolidation as the reason unless owner-confirmed facts explicitly support it. Share the exact point only after booking confirmation. If the same first message also asks for a discount, neither offer nor reject it until the renter has responded to the pickup-area question.",
          travelCompensation.eligible && travelCompensation.maximumGbp != null
            ? `The renter already received this pickup-area disclosure and has now objected to the travel. Offer one travel adjustment of exactly £${travelCompensation.maximumGbp.toFixed(2)} for this rental; this is the lower of 10% of the verified rental charge or £10. Do not offer it again.`
            : "Do not offer or mention travel compensation on this turn. It becomes eligible only after this pickup area has been disclosed and the renter then explicitly objects to the travel; the verified rental charge must also be known. A generic discount request or listing location alone is not enough.",
        ].join("\n")
      : "No owner-confirmed pickup area is configured for this account. Do not invent a location or claim there is only one central pickup; say you will confirm the account's pickup area.";
    const controlledDraftTextBlock = c.draft_text_blocks
      ? [
          ["Opening / greeting", c.draft_text_blocks.opening],
          ["Availability / booking", c.draft_text_blocks.availability],
          ["Location", c.draft_text_blocks.location],
          ["Pickup / return time", c.draft_text_blocks.pickup_time],
          ["Payment", c.draft_text_blocks.payment],
        ]
          .filter(([, text]) => typeof text === "string" && text.trim().length > 0)
          .map(([label, text]) => `- ${label}: ${text}`)
          .join("\n")
      : "";

    // PLAYBOOK — the relevant DANIEL RULES / edge protocols / gear FAQs +
    // delivery framework + suggested templates retrieved for THIS message (the
    // v1 knowledge base the live draft never saw). Behaviour + gear knowledge,
    // not a fact source — prices/kit still come from the FACTS block.
    const playbookBlock =
      (c.playbook_rules?.length ?? 0) + (c.playbook_faqs?.length ?? 0) > 0
        ? "PLAYBOOK — how to handle THIS message (the owner's operating rules + gear knowledge; follow them, never quote them or say they exist):\n" +
          [...(c.playbook_rules ?? []), ...(c.playbook_faqs ?? [])]
            .map((r) => `- ${r}`)
            .join("\n")
        : null;
    const frameworksBlock = c.playbook_frameworks?.length
      ? c.playbook_frameworks.join("\n")
      : null;
    const templatesBlock = c.playbook_templates?.length
      ? "HOUSE WORDING for this kind of reply (adapt naturally to the conversation, don't paste verbatim, but KEEP the exact operational details like the meetup instructions or postcode ask):\n" +
        c.playbook_templates.map((t) => `- ${t.title}: ${t.content}`).join("\n")
      : null;
    // LEARNED FROM THE OWNER'S OWN EDITS — corrections the system distilled when
    // the owner sent something other than a past draft. These reflect how the
    // owner actually wants replies written; weight them heavily.
    const lessonsBlock = c.learned_lessons?.length
      ? "LEARNED FROM HOW THE OWNER WRITES (these come from the owner's own past replies — follow them closely; they override the generic guidance above):\n" +
        c.learned_lessons.map((l) => `- ${l}`).join("\n")
      : null;

    const marketingBlock = c.marketing_asks?.length
      ? "MARKETING LISTING — the renter asked about: " +
        c.marketing_asks.join(", ") +
        ". We advertise this to show the CLASS of gear but do NOT stock that exact model. " +
        "Do NOT expose that internal status or invent a reason. Use find_owned_alternatives for the same category, verify its exact listing, contents and price, then offer only that supported option."
      : null;

    const prompt = [
      `Renter: ${c.renter_name}`,
      renterLine,
      dnaLine,
      welcomeLine,
      stageLine,
      negotiationLine,
      c.account_slug ? `Account: ${c.account_slug}` : null,
      c.items.length ? `Items requested: ${c.items.join(", ")}` : null,
      c.start_date ? `Rental period: ${c.start_date} → ${c.end_date ?? "?"}` : null,
      c.return_date ? `Return: ${c.return_date}` : null,
      c.pickup_method ? `Pickup method: ${c.pickup_method}` : null,
      c.gross_paid_gbp != null
        ? `Price: ${c.currency} ${c.gross_paid_gbp}${c.delivery_fee_gbp ? ` (incl. ${c.delivery_fee_gbp} delivery)` : ""}`
        : null,
      requestLine,
      "TOOLS: you can call check_availability(item, horizon_days) to see if an item is actually free for the renter's dates. Whenever the renter asks if something is available/free, or you'd otherwise say it is, CALL it first and answer from the result — do NOT guess or just say 'let me check'. If the tool shows it's booked, offer the nearest free owned alternative.",
      marketingBlock,
      listingFactsBlock,
      factsBlock,
      noGroundingLine,
      c.business_hours
        ? c.business_hours
        : "Business hours: not specified — do NOT confirm early/late pickup times (e.g. 8am); say I'll confirm the time.",
      c.delivery_policy ? `Delivery policy: ${JSON.stringify(c.delivery_policy)}` : null,
      rulesBlock,
      playbookBlock,
      frameworksBlock,
      bundleLine,
      c.discount_codes
        ? `Discount codes available: ${JSON.stringify(c.discount_codes)}`
        : null,
      "",
      "Conversation so far:",
      transcript || "(no prior messages)",
      "",
      templatesBlock,
      lessonsBlock,
      controlledDraftTextBlock
        ? `OPERATOR-CONTROLLED DRAFT WORDING — use the relevant block when this renter asks about that topic. Preserve operational facts exactly, adapt only grammar to the conversation, and never reveal a pickup address before the booking is confirmed:\n${controlledDraftTextBlock}`
        : null,
      hardTruthsBlock,
      pickupLocationBlock,
      "Draft my reply to the renter's most recent message:",
    ]
      .filter((l) => l !== null)
      .join("\n");

    // One generation path. An outage requires human review rather than a
    // different model and calendar rules silently taking over.
    let draft = "";
    let mastraOk = false;
    let usedTools = false;
    // Fresh-inquiry items route.ts resolved from the renter's own message
    // (real name + real price, no linked reservation needed) — see below,
    // this is what actually closes the grounding gap; the groundTruth TEXT
    // route.ts injects into the agent's prompt has NO effect on
    // hasItemGrounding/guardDraft's factPack, which only look at fields on
    // the conversation document. Confirmed live: even after the prompt-level
    // fix shipped, a correctly-answerable fresh inquiry still hard-escalated
    // as UNGROUNDED_AVAILABILITY/UNGROUNDED_PRICE, because this signal was
    // still empty.
    let generationMeta: { diagnostic_candidate?: string; native_quote_diagnostic?: string; evidence?: DraftEvidence; model_id?: string; draft_intent?: string; draft_stage?: string; cost_usd?: number; generation_error?: CanonicalGenerationError; tool_stats?: { steps: number; total: number; byName: Record<string, number>; duplicates: number; errors: number; queries?: string[]; calls?: Array<{ call_id?: string; name: string; args: unknown; result?: unknown; error: boolean }> } | null; token_usage?: { prompt: number | null; completion: number | null; cached: number | null; cost: number | null } | null; facts_claimed?: Array<{ kind: string; value: string; sourceTool: string; sourceCallId: string; verified: boolean }> } = {};
    let routeStockRequest: StockRequest | undefined;
    let routeDeliveryFeeGbp: number | undefined;
    let routeDeliveryCapability: "pickup_only" | undefined;
    let freshInquiryItems: Array<{ name: string; dailyRateGbp?: number }> = [];
    // Names the draft route resolved but has NO kit text for — see
    // draft_guard KIT_HALLUCINATION.
    let noKitItems: string[] = [];
    let routeKitItems: string[] = [];
    let routeKitEvidence: KitEvidence[] = [];
    // Verified not-rentable items reported by the draft route.
    let routeMarketingItems: string[] = [];
    let routeOfferedPrices: number[] = [];
    let routePriceEvidence: PriceEvidence[] | undefined;
    let routePriceRequest: StockRequest | undefined;
    let routeCommercialContext: MinimumRentalContext | undefined;
    let routeBookingModified = false;
    const initialContextKey = c.draft_context_key;
    const initialOrder = thread_id.startsWith("__probe__")
      ? await ctx.runQuery(internal.renter_bot_lab_order.__service_get, { thread_id }) : null;
    let amendmentTransitions: DraftContextTransition[] = [];
    let routeHasPairingData = false;
    // Which classes of fact the agent actually established this turn. Empty
    // means "we don't know", which keeps the guard's strict pre-turn behaviour.
    let routeGrounded: {
      availability?: boolean;
      unavailability?: boolean;
      price?: boolean;
      specs?: boolean;
    } = {};
    const initialMessageId=c.last_message_id,initialEpoch=c.draft_epoch;
    let nativeRecoveryReason:string|undefined;
    // A transport failure may hide the tool receipt after its Native write.
    // Read the current ledger instead of calling the model or edit tool again.
    const recoverCommittedFailure=async(reason:string,committedAction?:{call_id:string;name:string;args:unknown;result:unknown},generationError?:CanonicalGenerationError):Promise<boolean>=>{
      if(!initialOrder)return false;
      try{
        const fresh=await ctx.runQuery(internal.replyInbox.getThreadContext,{thread_id});
        if(fresh.last_message_id!==initialMessageId || fresh.draft_epoch!==initialEpoch)return false;
        const after=await ctx.runQuery(internal.renter_bot_lab_order.__service_get,{thread_id});
        if(!after || !Array.isArray(after.changes))return false;
        const transition:DraftContextTransition={source:"native_lab_amendment",thread_id,
          before_context_key:initialContextKey,after_context_key:fresh.draft_context_key,
          before_revision:initialOrder.changes.length,after_revision:after.changes.length};
        const confirmation=committedAmendmentConfirmation({threadId:thread_id,account:fresh.account_slug??"",
          messageId:initialMessageId??"",beforeKey:initialContextKey,afterKey:fresh.draft_context_key,
          transitions:[transition],before:initialOrder,after});
        if(!confirmation)return false;
        c=fresh;amendmentTransitions=[transition];nativeRecoveryReason=reason;
        const deterministicModelId="deterministic-lab-amendment-recovery-v1";
        const didNotCallModel=Boolean(committedAction) || (!generationMeta.model_id && !generationError);
        generationMeta.model_id=didNotCallModel?deterministicModelId:(generationMeta.model_id??generationError?.model_id??"unknown");
        if(generationError)generationMeta.generation_error=generationError;
        if(committedAction){
          generationMeta.tool_stats={steps:0,total:1,byName:{[committedAction.name]:1},duplicates:0,errors:0,
            calls:[{call_id:committedAction.call_id,name:committedAction.name,args:committedAction.args,result:committedAction.result,error:false}]};
        }
        if(didNotCallModel){
          generationMeta.cost_usd=0;
          generationMeta.token_usage={prompt:0,completion:0,cached:0,cost:0};
        }else if(generationMeta.cost_usd==null && generationError?.cost_usd!=null){
          generationMeta.cost_usd=generationError.cost_usd;
          generationMeta.token_usage??={prompt:null,completion:null,cached:null,cost:generationError.cost_usd};
        }
        draft=confirmation.text;usedTools=true;mastraOk=true;routeBookingModified=true;
        routePriceEvidence=confirmation.prices;routePriceRequest=confirmation.request;
        generationMeta.draft_stage=fresh.rental_stage.stage;
        generationMeta.evidence={...(generationMeta.evidence??{model_id:generationMeta.model_id,stage:fresh.rental_stage.stage,stock:[]}),
          model_id:generationMeta.model_id,cost_usd:generationMeta.cost_usd,stage:fresh.rental_stage.stage,prices:confirmation.prices,stock_request:confirmation.request};
        return true;
      }catch{return false;}
    };
    // A single accepted, previously sent replacement is a transaction, not
    // another recommendation. Dispatch it through the same guarded Native
    // mutation the agent uses; the mutation still rejects any unproven consent.
    // This path is strictly Lab-only and never targets a real conversation.
    if(initialOrder && initialMessageId){
      const candidate=await ctx.runQuery(internal.renter_bot_lab_order.__service_acceptedReplacementCandidate,{thread_id,
        request_message_id:initialMessageId,lab_turn_id,lab_lease_token});
      if(candidate?.request_message_id===initialMessageId){
        const applied=await ctx.runMutation(internal.renter_bot_lab_order.__service_applyReplacementBasket,candidate);
        if(applied.ok && applied.action_performed && !await recoverCommittedFailure("accepted_native_replacement",{
          call_id:`lab-native-amendment:${initialMessageId}:replacement`,name:"applyAcceptedReplacementBasket",
          args:{thread_id,request_message_id:initialMessageId},result:applied,
        }))
          return {status:"skipped",reason:"needs_human:committed_change_reconciliation"};
      }
      // A clear acceptance of one previously sent addition is also a
      // transaction, not a new tool-selection problem for the language model.
      // Quote, current stock, owner text, renter consent, and the active Lab
      // turn are independently revalidated inside the atomic mutation.
      const additionCandidate=await ctx.runQuery(internal.renter_bot_lab_order.__service_acceptedAdditionCandidate,{thread_id,
        request_message_id:initialMessageId,lab_turn_id,lab_lease_token});
      if(additionCandidate?.request_message_id===initialMessageId){
        const applied=await ctx.runMutation(internal.renter_bot_lab_order.__service_applyAdditionBasket,additionCandidate);
        if(applied.ok && applied.action_performed && !await recoverCommittedFailure("accepted_native_addition",{
          call_id:`lab-native-amendment:${initialMessageId}:addition`,name:"applyAcceptedAdditionBasket",
          args:{thread_id,request_message_id:initialMessageId},result:applied,
        }))
          return {status:"skipped",reason:"needs_human:committed_change_reconciliation"};
      }
    }
    let generationDiagnosticStage: GenerationDiagnosticStage = "endpoint_configuration";
    if(!nativeRecoveryReason) { // One canonical generation path for Lab and human-reviewed drafts.
      try {
        const endpoint = renterBotDraftEndpoint(thread_id, {
          ...process.env,
          NOTIF_BASE_URL: process.env.NOTIF_BASE_URL ?? "https://rental-manager-v2-nu.vercel.app",
        });
        generationDiagnosticStage = "endpoint_request";
        const resp = await fetch(endpoint.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: endpoint.authorization,
            ...(endpoint.lab ? { "X-Renter-Bot-Lab": "true" } : {}),
          },
          body: JSON.stringify({
            thread_id,
            pickup_area: pickupArea,
            pickup_area_accepted: travelCompensation.pickupAreaAccepted,
            ...(endpoint.lab && request_message_id ? {
              request_message_id,
              lab_turn_id,
              lab_lease_token,
            } : {}),
            ...(craft_override ? { craft_override } : {}),
            ...(model_override ? { model_override } : {}),
          }),
        });
        if (!resp.ok) {
          generationDiagnosticStage = "response_body";
          const generation_error = await canonicalGenerationError(resp);
          console.warn("[generateDraft] canonical generation failed", generation_error);
          if(!await recoverCommittedFailure(`canonical_generation_http_${resp.status}`,undefined,generation_error)) {
            if(generation_error.error_code==="invalid_model_output") {
              const reason="needs_human:invalid_model_output";
              const saved=await recordReview(reason,[{type:"INVALID_MODEL_OUTPUT",severity:"critical",action:"flagged",detail:"The model did not return a valid decision envelope. No generated reply was approved."}]);
              return saved.ok ? {status:"skipped",reason,review:saved.review,generation_error,model_id:generation_error.model_id,cost_usd:generation_error.cost_usd,
                token_usage:generation_error.lab_trace?.token_usage,tool_stats:generation_error.lab_trace?.tool_stats} : {status:"skipped",reason:"stale_inbound",generation_error};
            }
            return { status: "skipped", reason: `canonical_generation_http_${resp.status}`, generation_error };
          }
        } else {
        generationDiagnosticStage = "response_json";
        const j = (await resp.json()) as {
          draft?: string;
          model_id?: string;
          intent?: string;
          conversation_stage?: string;
          diagnostic_candidate?: string;
          native_quote_diagnostic?: string;
          booking_record?:BookingRecord;
          recommendation_quotes?: RecommendationQuoteEvidence[];
          stock_quotes?: NonNullable<DraftEvidence["stock_quotes"]>;
          replacement_value_comparisons?:DraftEvidence["replacement_value_comparisons"];
          budget_price_checks?:DraftEvidence["budget_price_checks"];
          rental_request?:DraftEvidence["rental_request"];
          availabilityReceipts?: Array<{ item_name: string; start_date: string; end_date: string; requested_units: number; available: boolean | null; free_units: number | null; checked_at: number; call_id: string; kind?: string; owned?: boolean; new_inquiry?:true; identity_names?:string[]; basket?: StockReceipt["basket"]; quantity_basis?: {basis?:string} }>;
          stockRequest?: StockRequest;
          listing_sources?: DraftEvidence["listing_sources"];
          pickup_facts?: DraftEvidence["pickup_facts"];
          camera_comparisons?: DraftEvidence["camera_comparisons"];
          deliveryQuote?: {
            fee_gbp: number;
            account_slug: string;
            thread_id: string;
            basket_updated_at: number;
            inventory_updated_at: number;
            source: "db_cinema_weighted_checkout_v1";
          };
          deliveryCapability?: {
            status: "pickup_only";
            account_slug: string;
            thread_id: string;
          };
          factsClaimed?: unknown;
          owner_checks?: OwnerCheck[];
          needs_human?: boolean;
          skipped?: boolean;
          reason?: string;
          usedTools?: boolean;
          resolvedItems?: Array<{ name: string; dailyRateGbp?: number }>;
          itemsWithoutKitData?: string[];
          itemsWithKitData?: string[];
          kitEvidence?: KitEvidence[];
          marketingItems?: string[];
          offeredPrices?: number[];
          priceEvidence?: PriceEvidence[];
          priceRequest?: StockRequest;
          commercialContext?: MinimumRentalContext;
          selectedInquiryQuotes?: PriceEvidence[];
          bookingModified?: boolean;
          bookingContextTransitions?: DraftContextTransition[];
          hasPairingData?: boolean;
          /** Which classes of fact a TOOL supplied this turn — see draft_guard. */
          groundedDuringTurn?: {
            availability?: boolean;
            unavailability?: boolean;
            price?: boolean;
            specs?: boolean;
          };
          toolShape?: string | null;
          factsEmitted?: string[];
          toolStats?: {
            steps: number;
            total: number;
            byName: Record<string, number>;
            duplicates: number;
            errors: number;
            /** `tool(args)` per call — what makes a call judgeable as removable. */
            queries?: string[];
            calls?: Array<{ call_id?: string; name: string; args: unknown; result?: unknown; error: boolean }>;
          } | null;
          /** Convex round trips issued vs saved by the request-scoped memo. */
          hydration?: { queries: number; dedupedRoundTrips: number };
          needs_human_reason?: string | null;
          tokenUsage?: {
            prompt: number | null;
            completion: number | null;
            cached: number | null;
            cost: number | null;
          } | null;
        };
        generationDiagnosticStage = "response_processing";
        if (j.skipped === true && j.reason === "hygglo_manager_draft_active") {
          return { status: "skipped", reason: "hygglo_manager_draft_active" };
        }
        ownerChecks = j.owner_checks ?? [];
        generationMeta = {
          model_id: j.model_id, draft_intent: j.intent, draft_stage: j.conversation_stage,
          cost_usd: j.tokenUsage?.cost ?? undefined, facts_claimed: normalizeClaimedFacts(j.factsClaimed),
          tool_stats: j.toolStats, token_usage: j.tokenUsage,
        };
        if (thread_id.startsWith("__probe__")) {generationMeta.diagnostic_candidate = j.diagnostic_candidate;generationMeta.native_quote_diagnostic=j.native_quote_diagnostic;}
        if (j.bookingContextTransitions?.length) {
          generationDiagnosticStage = "context_revalidation";
          const amendedKey = amendedDraftContext(c.draft_context_key, thread_id, j.bookingContextTransitions);
          if (amendedKey === null) return { status: "skipped", reason: "stale_context", ...generationMeta };
          const fresh = await ctx.runQuery(internal.replyInbox.getThreadContext, { thread_id });
          if (fresh.draft_context_key !== amendedKey || fresh.draft_epoch !== c.draft_epoch
            || fresh.last_message_id !== c.last_message_id)
            return { status: "skipped", reason: "stale_context", ...generationMeta };
          amendmentTransitions = j.bookingContextTransitions;
          c = fresh;
          generationMeta.draft_stage = c.rental_stage.stage;
        }
        routeStockRequest = j.stockRequest;
        routePriceEvidence = j.priceEvidence;
        routePriceRequest = j.priceRequest;
        routeCommercialContext = j.commercialContext ? minimumRentalContext(c.rental_stage.stage,
          j.commercialContext.threshold_gbp, j.priceEvidence ?? [], j.priceRequest ?? {items:[]},j.selectedInquiryQuotes??[]) : undefined;
        generationMeta.evidence = { rental_request:j.rental_request, booking_record:j.booking_record, stock_quotes:j.stock_quotes,replacement_value_comparisons:j.replacement_value_comparisons,budget_price_checks:j.budget_price_checks, listing_sources:j.listing_sources, pickup_facts:j.pickup_facts, recommendation_quotes: j.recommendation_quotes, camera_comparisons: j.camera_comparisons ?? [], rental_eligibility: { ineligible_items: [...new Set([...(c.fact_pack?.marketingItems ?? []), ...(j.marketingItems ?? [])].filter((n): n is string => typeof n === "string" && !!n))], source: "native_catalogue" }, commercial: routeCommercialContext, prices: routePriceEvidence, model_id: j.model_id ?? "unknown", stage: c.rental_stage.stage, cost_usd: j.tokenUsage?.cost ?? undefined, stock: (j.availabilityReceipts ?? []).filter((r) => typeof r.item_name === "string" && typeof r.start_date === "string" && typeof r.end_date === "string" && typeof r.requested_units === "number" && typeof r.checked_at === "number" && (typeof r.available === "boolean" || r.available === null) && (typeof r.free_units === "number" || r.free_units === null) && typeof r.call_id === "string").map((r) => ({ item: r.item_name, start_date: r.start_date, end_date: r.end_date, quantity: r.requested_units, available: r.available, free_units: r.free_units, checked_at: r.checked_at, call_id: r.call_id })) };
        generationMeta.evidence.stock_request = routeStockRequest;
        generationMeta.evidence.stock.forEach(receipt=>{
          const native=j.availabilityReceipts?.find(r=>r.call_id===receipt.call_id&&r.item_name===receipt.item);
          if(typeof native?.kind === "string")receipt.kind=native.kind;
          if(typeof native?.owned === "boolean")receipt.owned=native.owned;
          if(native?.quantity_basis?.basis === "owner_lower_bound" || native?.quantity_basis?.basis === "owner_exact")receipt.quantity_basis=native.quantity_basis.basis;
          if(native?.new_inquiry===true)receipt.new_inquiry=true;
          if(Array.isArray(native?.identity_names) && native.identity_names.every(n=>typeof n==="string" && !!n.trim()))receipt.identity_names=native.identity_names;
          if(native?.basket && (typeof native.basket.available==="boolean" || native.basket.available===null)
            && Array.isArray(native.basket.items) && native.basket.items.length>0
            && native.basket.items.every(i=>typeof i.name==="string" && !!i.name && Number.isInteger(i.quantity) && i.quantity>0))receipt.basket=native.basket;
        });
        if(routeStockRequest){
          routeStockRequest=stockRequestWithVerifiedQuoteItems(routeStockRequest,generationMeta.evidence.stock_quotes??[],generationMeta.evidence.stock);
          generationMeta.evidence.stock_request=routeStockRequest;
        }
        if (j.needs_human) {
          const reason = `needs_human:${j.needs_human_reason ?? "unknown"}`;
          const saved = await recordReview(reason, [], generationMeta.evidence);
          if (!saved.ok) return { status: "skipped", reason: "stale_inbound", ...generationMeta };
          return { status: "skipped", reason, review: saved.review, ...generationMeta };
        }
        draft = (j.draft ?? "").trim();
        if (draft) {
          mastraOk = true;
          // Was previously hardcoded true ("the agent grounds via its own
          // tools — skip the self-check") regardless of whether the agent
          // actually called anything. Confirmed live: a bare first-contact
          // availability question (no linked reservation yet, so the
          // pre-fetched groundTruth block above is empty) got a fabricated
          // "not available" + a fabricated substitute + a fabricated price —
          // all UNRESOLVED guardDraft flags — because the self-check that
          // exists specifically to catch this never ran. route.ts now
          // returns the real per-request tool-call trace; default to false
          // (run the self-check) if it's ever missing, since "unknown"
          // should never be treated the same as "verified".
          usedTools = j.usedTools === true;
          freshInquiryItems = j.resolvedItems ?? [];
          noKitItems = j.itemsWithoutKitData ?? [];
          routeKitItems = (j.itemsWithKitData ?? []).filter((n): n is string => typeof n === "string" && !!n.trim());
          routeKitEvidence = (j.kitEvidence ?? []).filter(e => Array.isArray(e.names) && Array.isArray(e.contents) && e.names.every(n => typeof n === "string") && e.contents.every(c => typeof c === "string"));
          routeMarketingItems = j.marketingItems ?? [];
          routeOfferedPrices = j.offeredPrices ?? [];
          routeBookingModified = j.bookingModified === true;
          if (
            thread_id.startsWith("__probe__") &&
            j.deliveryCapability?.status === "pickup_only" &&
            j.deliveryCapability.account_slug === c.account_slug &&
            j.deliveryCapability.thread_id === thread_id
          ) routeDeliveryCapability = "pickup_only";
          if (
            !routeBookingModified &&
            thread_id.startsWith("__probe__") &&
            j.deliveryQuote?.thread_id === thread_id &&
            j.deliveryQuote.account_slug === c.account_slug &&
            j.deliveryQuote.source === "db_cinema_weighted_checkout_v1" &&
            Number.isSafeInteger(j.deliveryQuote.fee_gbp)
          ) {
            generationDiagnosticStage = "delivery_verification";
            const currentDeliverySpecs = await ctx.runQuery(
              internal.renter_bot_tools.__service_deliverySpecs,
              { thread_id },
            );
            if (
              currentDeliverySpecs.ok &&
              currentDeliverySpecs.basket_updated_at === j.deliveryQuote.basket_updated_at &&
              currentDeliverySpecs.inventory_updated_at === j.deliveryQuote.inventory_updated_at
            ) {
              routeDeliveryFeeGbp = j.deliveryQuote.fee_gbp;
            }
          }
          routeHasPairingData = j.hasPairingData === true;
          routeGrounded = j.groundedDuringTurn ?? {};
        // Surface tool telemetry through CONVEX logs. The route's own
        // console.log goes to Vercel, which the probe harness cannot read — so
        // the numbers that would drive any tool-calling optimisation were
        // invisible from where the testing happens.
        if (j.factsEmitted)
          console.log(`[generateDraft] facts ${JSON.stringify(j.factsEmitted)}`);
        if (j.toolShape) console.log(`[generateDraft] toolShape ${j.toolShape}`);
        if (j.toolStats)
          console.log(
            `[generateDraft] tools steps=${j.toolStats.steps} calls=${j.toolStats.total} dup=${j.toolStats.duplicates} err=${j.toolStats.errors} by=${JSON.stringify(j.toolStats.byName)}`,
          );
        // Every call costs a whole extra step, and Mastra re-sends the base
        // prompt each step — so knowing WHAT was asked is what makes a call
        // removable. byName alone could not tell a necessary lookup from one
        // re-fetching something the fact pack already held.
        if (j.hydration)
          console.log(
            `[generateDraft] hydration convexQueries=${j.hydration.queries} dedupedRoundTrips=${j.hydration.dedupedRoundTrips}`,
          );
        if (j.toolStats?.queries?.length)
          console.log(`[generateDraft] toolQueries ${JSON.stringify(j.toolStats.queries)}`);
          generationDiagnosticStage = "generation_telemetry";
          // Surface token/cache accounting so prompt-caching is observable
          // end-to-end rather than assumed (it fails silently otherwise).
          if (j.tokenUsage?.prompt != null) {
            const tu = j.tokenUsage;
            const pct = tu.cached != null && tu.prompt
              ? ` (${Math.round((tu.cached / tu.prompt) * 100)}% cached)`
              : "";
            console.log(
              `[generateDraft] tokens prompt=${tu.prompt} cached=${tu.cached ?? "?"}${pct} cost=${tu.cost ?? "?"}`,
            );
          }
        }
        }
      } catch (error) {
        const kind = error instanceof Error ? error.name.replace(/[^a-zA-Z0-9_]/g, "").toLowerCase() : "unknown";
        const reason = `canonical_generation_error_${kind}`;
        const generation_error = canonicalGenerationException(error, "agent", 500, generationDiagnosticStage);
        console.warn(`[generateDraft] canonical generation failed (${kind})`, {
          error_code: generation_error.error_code,
          diagnostic_stage: generation_error.diagnostic_stage,
          upstream_status: generation_error.upstream_status,
          failure_hint: generation_error.failure_hint,
          error_frames: generation_error.error_frames,
        });
        if(!await recoverCommittedFailure(reason,undefined,generation_error))
          return { status: "skipped", reason, generation_error };
      }
    }

    if ((!mastraOk || !draft) && !await recoverCommittedFailure(draft ? "canonical_generation_unavailable" : "canonical_generation_empty_reply")) {
      if(!mastraOk)return { status: "skipped", reason: "canonical_generation_unavailable" };
      return { status: "ok", draft };
    }

    // ── Grounded self-check (lever 3) ────────────────────────────
    // Run one cheap Haiku pass that hedges any UNSUPPORTED factual claim before
    // the operator sees it. Runs when the thread is ungrounded (no listing facts)
    // OR is not a confirmed booking — because those threads have NO live
    // availability, yet the model loves to say "it's available this weekend".
    const isBookedThread =
      c.status === "confirmed" ||
      c.status === "completed" ||
      c.status === "ongoing";
    // usedTools is set above (true for a Mastra draft, or when the fallback
    // called a tool) — so the self-check never hedges a tool-verified answer.
    let checkedDraft = draft;
    if (!routeGrounded.availability && !routeGrounded.unavailability && !routeGrounded.price && (listingFacts.length === 0 || !isBookedThread)) {
      try {
        const groundingForCheck = [listingFactsBlock, factsBlock]
          .filter(Boolean)
          .join("\n\n");
        const chk = await gatedGenerateText({
          model: await getActionLlmModel({ draft: true }),
          system:
            "You fact-check an equipment-rental owner's reply drafts. You get the GROUNDING (the only true facts) and a DRAFT. " +
            "Find any sentence that states a specific PRICE, a SPEC, what's INCLUDED, or that we OWN / have a specific item IN STOCK, which the grounding does NOT support. " +
            "CRITICAL — AVAILABILITY: there is NO live availability here, so the draft must NEVER say an item is 'available', 'free', or bookable for the renter's dates. ALWAYS rewrite any such claim to offer to check (e.g. 'let me check availability for those dates and confirm'). " +
            "Rewrite ONLY the unsupported parts to hedge; keep the tone and everything else word-for-word identical. If nothing needs changing, return the draft unchanged. Output ONLY the reply text.",
          prompt:
            "GROUNDING (the only facts you may treat as true):\n" +
            (groundingForCheck ||
              "(no item-level facts were available — so ANY specific price / spec / what's-included / availability / 'we have it in stock' claim is UNSUPPORTED and must be hedged)") +
            "\n\nDRAFT:\n" +
            draft +
            "\n\nReturn the corrected reply text only.",
          bypass: true,
          context: { source: "replyInbox.selfCheck", tag: "draft_selfcheck" },
        });
        if (!chk.skipped) {
          const revised = (chk.result.text ?? "").trim();
          // Keep the revision only if it's sane (non-empty, not runaway-long).
          if (revised && revised.length <= Math.floor(draft.length * 1.6))
            checkedDraft = revised;
        }
      } catch {
        /* self-check is best-effort — fall back to the raw draft */
      }
    }

    if (thread_id.startsWith("__probe__") && routePriceEvidence?.length)
      checkedDraft = discloseReplacementSource(checkedDraft, routePriceEvidence);

    // ── Output policing (Phase 1 guard) ──────────────────────────
    // Port of the V1 FILTER + CONTRACT layers: auto-clean unambiguous garbage
    // (internal leaks, leaked reasoning, "Hygglo", timestamps, markdown, Leo/
    // diogo we→I) and FLAG judgement calls for my review (price/availability
    // claims, premature confirmation, false action claims, out-of-hours times…).
    const guardStage = c.rental_stage.stage;
    const guardCandidate = thread_id.startsWith("__probe__") ? { guard_candidate: checkedDraft } : {};
    const profiles = equipmentClaimsNeedProfiles(checkedDraft)
      ? await ctx.runQuery(internal.renter_bot_tools.__service_get_verified_equipment_profiles, {}) : {cameras:[],lenses:[]};
    const pickupReason = verifiedPickupReasonForSingleListing(
      generationMeta.evidence?.listing_sources,
      generationMeta.evidence?.pickup_facts,
      c.account_slug,
    );
    const guardOptions: Parameters<typeof guardDraft>[1] = {
      catalogueReadinessEvidence: ownerChecks.length && unsupportedCatalogueReadinessClaims(checkedDraft,[]).length ? await ctx.runQuery(internal.renter_bot_owner_checks.readinessEvidence,{checks:ownerChecks}) : [],
      cameraEvidence:profiles.cameras,lensEvidence:profiles.lenses,
      bookingRecord:generationMeta.evidence?.booking_record,
      replacementValueComparisons:generationMeta.evidence?.replacement_value_comparisons,
      budgetPriceChecks:generationMeta.evidence?.budget_price_checks,
      newInquiry:hasVerifiedNewInquiryContext(generationMeta.evidence),
      stockEvidence: routeStockRequest ? generationMeta.evidence?.stock ?? [] : undefined,
      stockRequest: routeStockRequest,
      priceEvidence: routePriceEvidence,
      priceRequest: routePriceRequest,
      commercialContext: routeCommercialContext,
      history: c.messages as { role: "owner" | "renter"; content: string }[],
      lastRenterMessage: lastRenter,
      renterCameraMessages: c.renter_camera_messages,
      account: c.account_slug ?? undefined,
      stage: guardStage,
      pickupWindows: c.pickup_windows ?? undefined,
      deliveryCapability: routeDeliveryCapability,
      pickupArea,
      pickupReason,
      pickupAddress,
      pickupConfirmed,
      rentalChargeGbp: verifiedRentalChargeGbp({
        rentalChargeGbp,
        priceEvidence: routePriceEvidence,
        priceRequest: routePriceRequest,
      }),
      pickupPrivacySources:c.pickup_privacy_sources,
      rentalPermissions:c.rental_stage,
      firstPerson: renterAccountVoice(c.account_slug).firstPerson,
      // Genuinely approved ONLY when it's no longer awaiting my approve/decline.
      // (order_step=APPROVED + awaiting_owner_action=true is still a PENDING
      // request, not an approval.)
      ownerApproved:
        !c.awaiting_owner_action &&
        ([
          "APPROVED",
          "FUNDS_RESERVED",
          "VERIFIED",
          "BOOKED_AFTER_VERIFIED",
          "DELIVERED",
          "RETURNED",
          "REVIEWED",
        ].includes(c.order_step ?? "") ||
          ["confirmed", "ongoing", "completed"].includes(c.status ?? "")),
      unfulfillableItems: c.unfulfillable ?? undefined,
      // Folds in freshInquiryItems (route.ts-resolved real facts for a
      // renter's first message, before any order exists) alongside the
      // order-linked signals above — see freshInquiryItems' own comment for
      // why this can't just be done at hasItemGrounding's declaration.
      hasItemGrounding: hasItemGrounding || freshInquiryItems.length > 0,
      groundedDuringTurn: routeGrounded,
      bookingModified: routeBookingModified,
      hasPairingData: routeHasPairingData,
      factPack: c.fact_pack || listingFacts.some((f) => f.daily_price != null) || freshInquiryItems.length || noKitItems.length || routeKitEvidence.length || routeOfferedPrices.length || routeDeliveryFeeGbp != null
        ? {
            // Merge the REAL listing prices in so the guard treats a correct £70
            // quote as valid (the generic catalog would flag it vs its £40 range).
            //
            // routeOfferedPrices belongs in this condition, not just inside the
            // block. It carries the prices the agent FETCHED during the turn,
            // and gating it on prefetched listing facts threw them away in
            // exactly the case where they were the only grounding there was: a
            // thread whose item never resolved up front, where the bot answered
            // by calling lookup_pricing five times. The guard then blocked the
            // reply for quoting a price with no grounding, and the renter got
            // silence on "happy to proceed with one A7iii and one A7V".
            pricing:
              listingFacts.some((f) => f.daily_price != null) ||
              freshInquiryItems.length ||
              routeOfferedPrices.length ||
              routeDeliveryFeeGbp != null
              ? {
                  itemPrices: [
                    ...listingFacts
                      .filter((f) => f.daily_price != null)
                      .map((f) => ({ name: f.name, min: f.daily_price as number, max: f.daily_price as number })),
                    ...freshInquiryItems
                      .filter((f) => f.dailyRateGbp != null)
                      .map((f) => ({ name: f.name, min: f.dailyRateGbp as number, max: f.dailyRateGbp as number })),
                  ],
                  // Add-on prices the fact pack handed the model. Without
                  // these the guard flags the bot for quoting a number we
                  // supplied. See route.ts `offeredPrices`.
                  offeredPrices: routeOfferedPrices,
                  deliveryFeeGbp: routeDeliveryFeeGbp,
                }
              : undefined,
            verifiedListingItem: c.fact_pack?.verifiedListingItem,
            marketingItems: [
              ...(c.fact_pack?.marketingItems ?? []),
              ...routeMarketingItems,
            ].filter((n, i, arr) => !!n && arr.indexOf(n) === i),
            // Items we hold NO "what's included" text for. The agent is told
            // not to invent kit for these; this makes it enforceable rather
            // than advisory (see draft_guard KIT_HALLUCINATION).
            itemsWithoutKitData: unknownKitItems(noKitItems, listingFacts, routeKitItems),
            kitEvidence: routeKitEvidence,
          }
        : undefined,
      // Owned identity is not a date/quantity stock verdict. Only actual
      // successful receipts may supply availability facts to the output guard.
      availability: generationMeta.evidence ? {
        items: generationMeta.evidence.stock
          .filter((r) => typeof r.available === "boolean")
          .map((r) => ({ name: r.item, available: r.available as boolean, quantity: r.quantity, free_units: r.free_units })),
      } : undefined,
    };
    let guard = guardFinalDraft(checkedDraft, guardOptions);
    // Hard backstop for ANY unresolved critical-severity guardDraft flag.
    // Live-reproduced repeatedly on a bare first-contact "is X available":
    // UNGROUNDED_AVAILABILITY + UNGROUNDED_PRICE (confident "not available" +
    // fabricated substitute + fabricated price), then on a second, different
    // item PRICE_HALLUCINATION alone (a confidently stated £73.50 vs the real
    // catalog's £145 — the availability claim wasn't even flagged that time).
    // Started this backstop scoped to just those first two flag types; the
    // PRICE_HALLUCINATION case proved that was whack-a-mole — every critical
    // type (FALSE_ACTION_CLAIM, PREMATURE_CONFIRMATION,
    // MARKETING_ITEM_AVAILABLE, EQUIPMENT_SUBSTITUTION, FABRICATED_QUOTE,
    // UNFULFILLABLE_BOOKING, etc. — see SEVERITY map) represents the same
    // class of confidently-wrong claim, which is exactly why the codebase's
    // own taxonomy already marks them "critical" rather than high/medium/low.
    // usedTools/the self-check above are too coarse to prevent this reliably
    // (a tool call happening somewhere in the turn doesn't mean THIS claim
    // was verified — confirmed live: usedTools=true on a run that still
    // fabricated both availability and price). guardDraft's own per-flag
    // detection has been 100% precise across every reproduction so far, it
    // just doesn't act on "flagged" (review-only, per ReplyInbox.tsx's
    // "Never blocks — informs" design) — and a small amber "⚠ N to review"
    // is too easy to miss for a claim this consequential (lost booking, or a
    // promise Daniel can't keep). So: any unresolved critical flag escalates
    // instead of drafting. A genuine "let me check and get back to you" is
    // always safe; a confident fabrication is not.
    let unresolvedCriticalFlags = guard.flags.filter(
      (f) => f.action === "flagged" && f.severity === "critical",
    );
    if (unresolvedCriticalFlags.length > 0 && amendmentTransitions.length === 1 && initialOrder) {
      const after = await ctx.runQuery(internal.renter_bot_lab_order.__service_get, { thread_id });
      const confirmation = committedAmendmentConfirmation({ threadId: thread_id,
        account: c.account_slug ?? "", messageId: c.last_message_id ?? "",
        beforeKey: initialContextKey, afterKey: c.draft_context_key,
        transitions: amendmentTransitions, before: initialOrder, after });
      if (confirmation) {
        const recovered = guardDraft(confirmation.text, { ...guardOptions, bookingModified: true, priceEvidence:confirmation.prices, priceRequest:confirmation.request });
        if (recovered.text.trim() && !recovered.flags.some(f => f.action === "flagged" && f.severity === "critical")) {
          recovered.flags.push({ type: "AMENDMENT_CONFIRMATION_RECOVERED", severity: "medium", action: "rewritten",
            detail: `Confirmed the stored Native ${confirmation.action} after rejecting ${unresolvedCriticalFlags.map(f => f.type).join(", ")}. Original candidate: ${checkedDraft}` });
          if(generationMeta.evidence){generationMeta.evidence.prices=confirmation.prices;generationMeta.evidence.stock_request=confirmation.request;}
          guard = recovered;
          unresolvedCriticalFlags = [];
        }
      }
    }
    // When a free-form comparison is rejected, a single narrow swap/price
    // request can still be answered from the exact Native quote. Recheck the
    // basket and physical identities immediately before rendering it. Never
    // discard other questions or use this for real chats.
    if(unresolvedCriticalFlags.length && thread_id.startsWith("__probe__") && initialOrder && !amendmentTransitions.length && routePriceEvidence && c.last_message_id &&
      unresolvedCriticalFlags.every(f=>["PRICE_HALLUCINATION","KIT_HALLUCINATION","UNGROUNDED_AVAILABILITY"].includes(f.type))){
      const fallback=replacementQuoteFallback({message:lastRenter,prices:routePriceEvidence,contextKey:initialContextKey,epoch:c.draft_epoch,messageId:c.last_message_id});
      if(fallback){
        const p=fallback.proposal;
        const fresh=await ctx.runQuery(internal.replyInbox.getThreadContext,{thread_id});
        if(fresh.last_message_id===c.last_message_id && fresh.draft_epoch===c.draft_epoch && fresh.draft_context_key===initialContextKey){
          const quote=await ctx.runQuery(internal.renter_bot_lab_order.__service_quoteReplacementBasket,{thread_id,items:p.items,
            replace_product_id:p.removed_listings[0].product_id,replace_quantity:p.removed_listings[0].qty});
          if(quote.ok && "quote" in quote && quote.quote.total_gbp===p.total_gbp && quote.base_quote.total_gbp===p.base_total_gbp &&
            quote.quote.start_date===p.start_date && quote.quote.end_date===p.end_date && quote.physical_identity_key===p.physical_identity_key && quote.base_physical_identity_key===p.base_physical_identity_key){
            const recovered=guardDraft(fallback.text,guardOptions);
            if(recovered.text.trim() && !recovered.flags.some(f=>f.severity==="critical"&&f.action==="flagged")){
              recovered.flags.push({type:"NATIVE_REPLACEMENT_QUOTE_RENDERED",severity:"medium",action:"rewritten",detail:"Rendered the freshly checked replacement quote after rejecting an unsupported comparison."});
              guard=recovered;unresolvedCriticalFlags=[];
            }
          }
        }
      }
    }
    if (unresolvedCriticalFlags.length > 0) {
      // Return the flags that caused it. Previously this escalated silently,
      // so "needs_human" was indistinguishable from the agent's own
      // escalation and there was no way to tell WHY a thread never drafted —
      // which is how a 100%-escalation path on not-owned items went unnoticed.
      // Distinct from a route-level escalation: here the GUARD withheld it.
      const saved = await recordReview("needs_human:guard_blocked", unresolvedCriticalFlags, generationMeta.evidence);
      if (!saved.ok) return { status: "skipped", reason: "stale_inbound", ...generationMeta, ...guardCandidate };
      return { status: "skipped", reason: "needs_human:guard_blocked", review: saved.review, flags: unresolvedCriticalFlags, ...generationMeta, ...guardCandidate,
        ...(thread_id.startsWith("__probe__") ? { rejectedDraft: checkedDraft } : {}) };
    }

    if(nativeRecoveryReason)guard.flags.push({type:"AMENDMENT_CONFIRMATION_RECOVERED",severity:"medium",action:"rewritten",
      detail:`Confirmed the stored Native edit after ${nativeRecoveryReason}; no edit or model call was repeated.`});
    const finalDraft = guard.text.trim();

    const savedDraft = await ctx.runMutation(internal.replyInbox.setDraft, {
      thread_id,
      draft_text: finalDraft,
      owner_checks: ownerChecks,
      message_id: c.last_message_id ?? undefined,
      epoch: c.draft_epoch,
      context_key: c.draft_context_key,
      conversation_stage: c.conversation_stage ?? undefined,
      confidence: guard.confidence,
      flags: guard.flags,
      evidence: generationMeta.evidence,
    });
    if (!savedDraft.ok) return { status: "skipped", reason: "stale_inbound", ...generationMeta };

    // Lab conversations cannot train a real renter profile. Business history
    // stays derived; only Native transcript-based tone learning is persisted.
    if(c.renter_id && !thread_id.startsWith("__probe__")) {
      await ctx.runMutation(internal.replyInbox.persistRenterDNA, {
        thread_id,renter_id:c.renter_id,message_id:c.last_message_id??"",epoch:c.draft_epoch,context_key:c.draft_context_key,
      });
    }
    return {
      status: "ok",
      for_message_id: c.last_message_id,
      draft: finalDraft,
      verified_delivery_fee_gbp: routeDeliveryFeeGbp ?? undefined,
      confidence: guard.confidence,
      flags: guard.flags,
      ...generationMeta,
      ...guardCandidate,
      usedTools, // diagnostic: did the agent actually call a grounding tool this turn
    };
    } finally {
      try {
        await ctx.runMutation(internal.replyInbox.releaseDraftGeneration, { thread_id, token: generationToken });
      } catch {
        // Leave the lease closed until expiry if the database is temporarily unavailable.
        console.warn("[generateDraft] generation lease release failed");
      }
    }
  },
});

// ── Draft pre-gen backfill (cron) ─────────────────────────────────

/**
 * Pre-generate AI drafts for awaiting-reply threads that don't have one yet, so
 * the draft is ready before the box is opened. On-message pre-gen only fires for
 * NEW messages; this backfills existing threads. Capped per run.
 */
export const pregenerateActiveDrafts = internalAction({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }): Promise<{ made: number; checked: number }> => {
    const threads = await ctx.runQuery(internal.replyInbox.threadsNeedingDraft, {
      limit: limit ?? 20,
    });
    let made = 0;
    for (const t of threads) {
      try {
        const r = await ctx.runAction(internal.replyInbox_actions.__service_generateDraft, {
          thread_id: t,
        });
        if (r.status === "ok" && r.draft) made++;
      } catch {
        /* best-effort */
      }
    }
    return { made, checked: threads.length };
  },
});

// ── Live send (gated) ─────────────────────────────────────────────

/**
 * Send the operator's reply to the renter on Hygglo. Returns the write result
 * verbatim so the UI can branch:
 *   sent    → tile leaves the queue (recordSentReply flipped last_sender)
 *   skipped → ALLOW_MANUAL_RENTER_SEND is off; show "sending disabled"
 *   failed  → show the error (httpStatus/error)
 */
export const sendRenterReply = action({
  args: {
    thread_id: v.string(),
    account_slug: v.string(),
    text: v.string(),
    // TEST MODE: simulate the whole flow without sending anything to Hygglo or
    // touching the thread state. Lets the operator exercise the UI safely.
    dryRun: v.optional(v.boolean()),
    draft_approval: v.optional(v.object({message_id:v.string(),context_key:v.string(),epoch:v.number(),generated_at:v.number()})),
  },
  handler: async (
    ctx,
    { thread_id, account_slug, text, dryRun, draft_approval },
  ): Promise<{
    status: "sent" | "skipped" | "failed";
    reason?: string;
    httpStatus?: number;
    error?: string;
  }> => {
    const body = text.trim();
    if (!body) return { status: "failed", error: "Empty message" };
    const approvalContext = await ctx.runQuery(internal.replyInbox.__service_getDraftApprovalContext,{thread_id});
    const legacyDraftCopy = body === approvalContext.stored_draft_text?.trim();
    if (draft_approval || legacyDraftCopy) {
      if (approvalContext.account_slug!==account_slug || !approvalContext.draft_approval || (draft_approval && !sameDraftApproval(draft_approval,approvalContext.draft_approval)))
        return {status:"failed",reason:"stale_draft",error:"This copied AI reply is out of date. Clear it and write your reply, or copy a fresh draft before sending."};
      try {
        const stock = await ctx.runQuery(internal.replyInbox.recheckCopiedDraftStock,{thread_id,account_slug,text:body,draft_approval:approvalContext.draft_approval});
        if (!stock.ok) return {status:"failed",reason:stock.reason,error:stock.reason === "stale_draft"
          ? "This copied AI reply is out of date. Clear it and write your reply, or copy a fresh draft before sending."
          : stock.reason === "booking_state_unverified"
          ? "This reply claims a booking state that the current platform order does not establish. Review the new enquiry separately from any previous rental."
          : stock.reason === "pickup_details_unverified"
          ? "Pickup details can only be shared for a current confirmed booking. Keep the new enquiry's address withheld until confirmation."
          : stock.reason === "booking_record_unverified"
          ? "The historical rental record in this reply no longer matches the original order. Generate a fresh draft before quoting its recorded total."
          : stock.reason === "price_unverified"
          ? "The quoted price no longer matches the current listing rates. Generate a fresh draft before sending this quote."
          : stock.reason === "kit_contents_unverified"
          ? "The supplied kit contents in this reply do not match current inventory records. Review the batteries, storage and accessories before sending."
          : stock.reason === "technical_claims_unverified"
          ? "The equipment details in this reply do not match current verified specifications. Review the claimed capability before sending."
          : stock.reason === "renter_camera_identity_unverified"
          ? "This reply assumes a camera body the renter has not identified. Ask for their actual model before giving camera-specific advice."
          : stock.reason === "technical_requirements_unverified"
          ? "The recommended equipment no longer has verified specifications for the requirements in this draft. Generate a fresh draft, or clear the copied draft and review the equipment yourself."
          : "The quoted equipment or availability no longer matches current inventory. Generate a fresh draft, or clear the copied draft and review the gear before sending."};
      } catch {
        return {status:"failed",reason:"stock_recheck_failed",error:"Current quote and stock could not be checked. Your reply has been kept; try again before sending."};
      }
    }
    if (dryRun) return { status: "sent", reason: "DRY_RUN" };

    // Grab the draft that was shown BEFORE recordSentReply clears/rotates it, so
    // the learner can compare it to what the owner actually sent.
    const shownDraft =
      (await ctx.runQuery(internal.draft_learning.getDraftText, { thread_id })) ?? "";

    const res = await sendManualRenterMessage({
      accountSlug: account_slug,
      hyggloOrderId: thread_id,
      text: body,
    });

    if (res.status === "sent") {
      await ctx.runMutation(internal.replyInbox.recordSentReply, {
        thread_id,
        account_slug,
        text: body,
        message_id: `manual:${crypto.randomUUID()}`,
      });

      // SELF-IMPROVEMENT: on every real send, hand the sent reply + the draft
      // that was shown to the analyzer. It classifies how the draft was used
      // (rewrote / from-scratch / kept-and-added / used-as-is) and only learns
      // when it wasn't just used as-is. Async, never blocks the send.
      await ctx.scheduler.runAfter(0, internal.draft_learning_actions.analyzeDivergence, {
        thread_id,
        account_slug,
        sent_text: body,
        draft_text: shownDraft,
      });
    }
    return {
      status: res.status,
      reason: res.reason,
      httpStatus: res.httpStatus,
      error: res.error,
    };
  },
});

// ── Approve / Decline a rental request (gated) ────────────────────

type OrderActionResult = {
  status: "sent" | "skipped" | "failed";
  reason?: string;
  httpStatus?: number;
  error?: string;
};

/**
 * Approve a pending rental REQUEST from the dashboard. Live but isolated behind
 * ALLOW_MANUAL_ORDER_ACTIONS (deliberate clicks only). The poller syncs the new
 * order_step on its next run; the UI hides the card optimistically meanwhile.
 */
export const approveOrder = action({
  args: { thread_id: v.string(), account_slug: v.string(), dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { thread_id, account_slug, dryRun }): Promise<OrderActionResult> => {
    if (!account_slug) return { status: "failed", error: "No account for this thread" };
    const tile = await ctx.runQuery(internal.replyInbox.__service_getThreadById, {thread_id});
    if (!tile || tile.account_slug !== account_slug) return {status:"failed",error:"This request does not belong to this account."};
    if (tile.availability?.status === "conflict") return {status:"failed",error:"Requested gear is unavailable. Find a replacement before approving."};
    if (dryRun) return { status: "sent", reason: "DRY_RUN" };
    const res = await manualApproveOrder({
      accountSlug: account_slug,
      hyggloOrderId: thread_id,
    });
    // Approved → accept no longer available, but I can still decline (cancel)
    // until the renter pays. Persist so the widget shows only Decline + the
    // "approved before" marker, instantly and across reloads.
    if (res.status === "sent") {
      await ctx.runMutation(internal.replyInbox.setOwnerActionState, {
        thread_id,
        can_accept: false,
        can_deny: true,
      });
    }
    return {
      status: res.status,
      reason: res.reason,
      httpStatus: res.httpStatus,
      error: res.error,
    };
  },
});

/** Decline a pending rental REQUEST. Same gate + behaviour as approveOrder. */
export const declineOrder = action({
  args: { thread_id: v.string(), account_slug: v.string(), dryRun: v.optional(v.boolean()) },
  handler: async (ctx, { thread_id, account_slug, dryRun }): Promise<OrderActionResult> => {
    if (!account_slug) return { status: "failed", error: "No account for this thread" };
    if (dryRun) return { status: "sent", reason: "DRY_RUN" };
    const res = await manualDeclineOrder({
      accountSlug: account_slug,
      hyggloOrderId: thread_id,
    });
    // Declined → no owner actions remain.
    if (res.status === "sent") {
      await ctx.runMutation(internal.replyInbox.setOwnerActionState, {
        thread_id,
        can_accept: false,
        can_deny: false,
      });
    }
    return {
      status: res.status,
      reason: res.reason,
      httpStatus: res.httpStatus,
      error: res.error,
    };
  },
});

// Privileged caller counterpart; shares the original handler and validators.
export const __service_generateDraft = internalActionOf(generateDraft);

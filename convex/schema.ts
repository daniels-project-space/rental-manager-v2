import { websiteVerificationValidator } from "./lib/websiteVerification";
import {canonicalGenerationErrorValidator} from "./lib/canonical_generation_error";
import {rentalRequestValidator} from "./lib/rental_request";
import {sentInquiryOfferValidator} from "./lib/sent_inquiry_offer";
import { RECORDING_MODE_RESOLUTIONS } from "./lib/camera_requirements";
import {sentReplacementProposalValidator} from "./lib/renter_replacement_proposal";
import { lensFactFields, lensVariantReviewValidator } from "./lib/lens_variant_review";
import { conversationStageValidator } from "./lib/conversation_stage_validator";
import { ownerCheckValidator } from "./lib/owner_checks";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { sentDateProposalValidator } from "./lib/renter_date_proposal";
import { sentAdditionProposalValidator } from "./lib/renter_sent_proposal";
import { draftEvidenceValidator } from "./lib/renter_draft_evidence";
import { draftReviewValidator } from "./lib/draft_review_validator";
import { invoiceStatsValidator } from "./lib/invoice_stats_fields";
import { storedStorefrontSubstitution } from "./lib/storefront_substitution_review";

// Phase 1.A schema. Tables with `Empty in this phase` are scaffolding for later phases
// (renters, reservations, conversations, rules, denial_records).
// MASTER SAFETY RAIL: settings.ALLOW_HYGGLO_SEND must remain false.
const operationalSchema = defineSchema({
  storefront_marketing_requests: defineTable({
    requestId: v.string(), requestBody: v.string(), createdAt: v.number(),
    results: v.array(v.object({ productId: v.number(), marketingOnly: v.boolean(), mode: v.union(v.literal("automatic"), v.literal("manual")), updatedAt: v.number() })),
  }).index("by_request", ["requestId"]),
  owner_marketing_batches: defineTable({
    requestId: v.string(), requestBody: v.string(), createdAt: v.number(),
    changes: v.array(v.object({ productId: v.number(), marketingOnly: v.union(v.boolean(), v.null()), expectedUpdatedAt: v.optional(v.number()) })),
    results: v.array(v.object({ productId: v.number(), marketingOnly: v.boolean(), mode: v.union(v.literal("automatic"), v.literal("manual")), updatedAt: v.number() })),
    status: v.union(v.literal("pending"), v.literal("running"), v.literal("synced"), v.literal("needs_review"), v.literal("superseded")),
    reviewState: v.union(v.literal("unreviewed"), v.literal("reviewed")),
    cursor: v.number(), attempts: v.number(), generation: v.number(), supersededCount: v.number(),
    leaseUntil: v.optional(v.number()), nextAttemptAt: v.optional(v.number()), error: v.optional(v.string()),
    errorKind: v.optional(v.union(v.literal("conflict"), v.literal("delivery"))),
  }).index("by_request", ["requestId"]).index("by_status_review_created", ["status", "reviewState", "createdAt"]),
  // One reusable deployment lease. No customer records or per-build history.
  deployment_leases: defineTable({
    resource: v.string(), owner: v.string(), sourceCommit: v.string(), expiresAt: v.number(),
  }).index("by_resource", ["resource"]),
  storefront_checkout_stock: defineTable({key:v.string(),revision:v.number(),rows:v.array(v.object({bookingId:v.string(),item_id:v.id("items"),start:v.number(),end:v.number(),qty:v.number(),expiresAt:v.number(),endExclusive:v.boolean(),bufferMinutes:v.number()})),receivedAt:v.number()}).index("by_key",["key"]),
  // Operator queue preferences only; never changes a booking or conversation.
  quick_reply_thread_state: defineTable({
    thread_id: v.string(), through_renter_msg_at: v.number(),
    reason: v.union(v.literal("dismissed"), v.literal("declined")), updated_at: v.number(),
  }).index("by_thread", ["thread_id"]),
  finance_snapshots: defineTable({
    month: v.string(), revision: v.number(), revenue: v.number(), expenses: v.number(), profit: v.number(),
    daniel_bps: v.number(), daniel: v.number(), leo: v.number(), source_revenue: v.number(),
    expense_ids: v.array(v.id("finance_entries")), note: v.string(), created_at: v.number(), actor: v.string(),
  }).index("by_month", ["month"]),
  finance_entries: defineTable({
    kind: v.union(v.literal("expense"), v.literal("withdrawal"), v.literal("settlement")),
    month: v.string(), person: v.optional(v.union(v.literal("Daniel"), v.literal("Leo"))),
    amount: v.number(), label: v.string(), recurring: v.boolean(), end_month: v.optional(v.string()),
    voided: v.boolean(), created_at: v.number(), updated_at: v.number(),
  }).index("by_month", ["month"]),
  finance_audit: defineTable({
    target: v.string(), operation: v.string(), before: v.optional(v.any()), after: v.any(),
    reason: v.string(), actor: v.string(), created_at: v.number(),
  }).index("by_created", ["created_at"]),
  invoice_archive: defineTable({
    account_slug: v.string(), source_id: v.string(), title: v.string(), date: v.string(), price_label: v.string(),
    status: v.string(), attempts: v.number(), lease_until: v.number(), next_retry: v.number(),
    provider_refresh_after: v.optional(v.number()),
    pdf_id: v.optional(v.id("_storage")), text_id: v.optional(v.id("_storage")), sha256: v.optional(v.string()),
    text: v.optional(v.string()), amounts: v.optional(v.object({
      revenue: v.optional(v.number()), lender_fee: v.optional(v.number()), renter_fee: v.optional(v.number()),
      payout: v.optional(v.number()), compensation: v.optional(v.number()), currency: v.string(),
    })), error: v.optional(v.string()), created_at: v.number(), updated_at: v.number(),
  }).index("by_source", ["account_slug", "source_id"]).index("by_status_retry", ["status", "next_retry"])
    .index("by_date", ["date"]),
  invoice_archive_revisions: defineTable({
    invoice_id: v.id("invoice_archive"), pdf_id: v.optional(v.id("_storage")), text_id: v.optional(v.id("_storage")),
    sha256: v.optional(v.string()), amounts: v.optional(v.any()), status: v.string(), saved_at: v.number(),
  }).index("by_invoice", ["invoice_id"]),
  invoice_stats_groups: defineTable({ account_slug: v.string(), totals: invoiceStatsValidator })
    .index("by_account", ["account_slug"]),
  invoice_stats_ledger: defineTable({ invoice_id: v.id("invoice_archive"), account_slug: v.string(), contribution: invoiceStatsValidator })
    .index("by_invoice", ["invoice_id"]),
  invoice_stats_state: defineTable({ version: v.string(), cursor: v.string(), complete: v.boolean(), verified: v.optional(v.boolean()) })
    .index("by_version", ["version"]),
  invoice_sync_log: defineTable({ account_slug: v.string(), message: v.string(), count: v.number(), created_at: v.number() })
    .index("by_created", ["created_at"]),
  // App owner identity is independent of rental accounts and renter verification.
  owner_access: defineTable({
    auth_user_id: v.string(),
    email: v.string(),
    created_at: v.number(),
    recovery_mail_requested_at: v.optional(v.number()),
    recovery_mail_window_started_at: v.optional(v.number()),
    recovery_mail_window_count: v.optional(v.number()),
    recovery_tokens: v.optional(v.array(v.object({ hash: v.string(), expires_at: v.number() }))),
    recovery_token_consumed_at: v.optional(v.number()),
  }).index("by_auth_user", ["auth_user_id"]),
  // ── To-Do lists (owner personal checklists) ──────────────────
  todo_lists: defineTable({
    name: v.string(),
    items: v.array(v.object({ id: v.string(), text: v.string(), done: v.boolean() })),
    created_at: v.number(),
  }),
  // ── Accounts ─────────────────────────────────────────────────
  accounts: defineTable({
    slug: v.string(),                  // "leo" | "dbcinema"
    display_name: v.string(),
    hygglo_seller_id: v.optional(v.string()),
    hygglo_username: v.optional(v.string()),
    /** Hygglo profile photo. Seeded from /v4/my/orders/:id detail.users.me.profileImage. */
    profile_image_url: v.optional(v.string()),
    notes: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_slug", ["slug"]),

  // Per-account persona/templates/rules (Phase 1.B v1 mining seed)
  account_hub_projection: defineTable({
    key: v.string(), version: v.literal(1), revision: v.number(), enabled: v.boolean(), ready: v.boolean(), sha256: v.optional(v.string()),
    rows: v.array(v.object({ source_id: v.id("account_profiles"), account_id: v.id("accounts"), hub_lat: v.union(v.number(), v.null()), hub_lng: v.union(v.number(), v.null()) })),
  }).index("by_key", ["key"]),
  account_profiles: defineTable({
    account_id: v.id("accounts"),
    // legacy fields (kept for compat)
    persona: v.optional(v.string()),
    templates: v.optional(v.any()),
    // expanded Phase 1.B fields
    persona_prompt: v.optional(v.string()),
    language: v.optional(v.string()),
    greeting_template: v.optional(v.string()),
    signoff_template: v.optional(v.string()),
    business_hours: v.optional(v.any()),
    delivery: v.optional(v.any()),
    pricing_rules: v.optional(v.any()),
    discount_codes: v.optional(v.array(v.any())),
    response_style: v.optional(v.any()),    // widened from string to JSON object
    rules: v.optional(v.any()),
    // Owner-editable ground-truth injected verbatim at the END of the draft
    // prompt (recency bias) — e.g. included-free accessories, battery families,
    // "suggest only gear we own". Account-specific. See generateDraft.
    hard_truths: v.optional(v.string()),
    // Explicit, per-account wording blocks for automatic renter drafts. These
    // are deliberately structured rather than a loose text blob so an operator
    // can control location, collection-time and payment wording independently.
    draft_text_blocks: v.optional(v.object({
      opening: v.string(),
      availability: v.string(),
      location: v.string(),
      pickup_time: v.string(),
      payment: v.string(),
    })),
    // Per-account main rental hub (where THIS account's gear lives). Confirmed
    // via postcodes.io. Tile distance + the too-heavy tag measure from here.
    // (The heavy/max-km ranges stay global in `settings`.)
    hub_postcode: v.optional(v.string()),
    hub_label: v.optional(v.string()),
    hub_lat: v.optional(v.number()),
    hub_lng: v.optional(v.number()),
    // Vague, owner-confirmed pickup area shown before booking confirmation.
    // Kept separate from hub_label (geographic lookup) and pickup_address
    // (the exact meeting point, shared only after confirmation).
    pickup_area: v.optional(v.string()),
    // Per-account PICKUP address (full street + postcode). Shared with the
    // renter only AFTER a booking is confirmed. Editable in Settings.
    pickup_address: v.optional(v.string()),
    // Per-account pickup/return WINDOWS (London). Empty -> global default
    // (10:00-12:00 & 19:00-21:00). Editable in Settings.
    pickup_hours: v.optional(v.array(v.object({ start: v.string(), end: v.string() }))),
    // Post-return discount code texted to good renters (Settings drawer).
    // Interpolated into the account's return message template at return time;
    // unset -> DEFAULT_RETURN_DISCOUNTS (convex/lib/return_messages.ts).
    return_discount_code: v.optional(v.string()),
    return_discount_percent: v.optional(v.number()),
    message_templates: v.optional(v.any()),
    unknown_categories: v.optional(v.array(v.string())),
    last_synced_v1: v.optional(v.number()),
    source_files: v.optional(v.array(v.string())),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_account", ["account_id"]),

  // ── Inventory ────────────────────────────────────────────────
  items: defineTable({
    name_canonical: v.string(),
    // Source identity for isolated catalog snapshots; local Convex document
    // IDs remain distinct from the owner deployment's IDs.
    lab_source_inventory_id: v.optional(v.string()),
    lab_catalog_revision: v.optional(v.string()),
    display_name: v.optional(v.string()),
    name_input: v.string(),
    slug: v.string(),
    kind: v.string(),                // camera, lens, audio, lighting, grip, gimbal, drone, monitor, transmission, accessory, smoke_fx, dj_audio, power, storage_card, support, motion, stabilizer, video, effects, bundle
    sub_kind: v.optional(v.string()),
    qty: v.number(),
    unit_kind: v.string(),           // "unit" | "kit" | "set"
    // Counted physical pools opt in; legacy accessory/pack counts stay unchanged.
    track_independent_stock: v.optional(v.boolean()),
    quantity_basis: v.optional(v.object({
      basis: v.union(v.literal("owner_lower_bound"), v.literal("owner_exact")),
      source: v.string(), note: v.string(), recorded_at: v.number(),
    })),
    rental_facts: v.optional(v.object({ name: v.string(), source: v.string() })),
    owner_verified_kit: v.optional(v.object({ source: v.string(), contents: v.array(v.string()) })),
    listing_stock_rules: v.optional(v.array(v.object({ title_pattern:v.string(), components:v.array(v.object({item_id:v.id("items"),qty:v.number()})), excludes:v.array(v.id("items")), source:v.string(), apply_to_declared_component:v.optional(v.boolean()), supplied_parts:v.optional(v.array(v.object({name:v.string(),qty:v.number()}))), optional_parts:v.optional(v.array(v.string())), description_override:v.optional(v.string()), packing_review_required:v.optional(v.boolean()), stock_review_required:v.optional(v.boolean()) }))),
    supplied_stock: v.optional(v.array(v.object({
      item_id: v.id("items"), qty: v.number(), source: v.string(),
    }))),
    weight_kg: v.optional(v.number()),
    length_cm: v.optional(v.number()),
    width_cm: v.optional(v.number()),
    height_cm: v.optional(v.number()),
    size_score: v.optional(v.number()),
    category_v1: v.optional(v.string()),
    notes: v.optional(v.string()),
    lens_mount: v.optional(v.string()),
    battery_type: v.optional(v.string()),
    card_type: v.optional(v.string()),
    compatibility: v.optional(v.object({
      batteries: v.optional(v.array(v.string())),
      cards: v.optional(v.array(v.string())),
      lenses: v.optional(v.array(v.string())),
      accessories: v.optional(v.array(v.string())),
      included_with_rental: v.optional(v.array(v.string())),
    })),
    delivery_notes: v.optional(v.string()),
    replacement_cost_gbp: v.optional(v.number()),
    acquisition_cost_gbp: v.optional(v.number()),
    // Unix ms when Leo bought this unit. Used by getItemPayback to project
    // break-even. Falls back to items._creationTime when unknown.
    acquired_at: v.optional(v.number()),
    is_marketing_only: v.boolean(),
    status: v.string(),               // "active" | "inactive" | "marketing_only" | "archived"
    description_source: v.optional(v.string()),
    // Phase 1.B.3: per-item Hygglo cancellation policy text (scraped from listing bottom every 60d).
    // null/undefined for now until Phase 3 Stagehand scrape populates.
    cancellation_policy: v.optional(v.string()),
    aliases: v.optional(v.array(v.string())),        // alternate names imported from v1
    image_url: v.optional(v.string()),              // populated from first matching reservation's photos_urls
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_canonical_name", ["name_canonical"])
    .index("by_slug", ["slug"])
    .index("by_kind", ["kind"])
    .index("by_status", ["status"])
    .index("by_updated", ["updated_at"])
    .index("by_lab_source_inventory_id", ["lab_source_inventory_id"])
    .searchIndex("search_substitution_stock", { searchField: "name_canonical", filterFields: ["status", "is_marketing_only"] }),

  // Owner-confirmed WallE intake. The single item_id is the physical stock
  // pool; account listings below never create additional units.
  inventory_intakes: defineTable({
    request_key: v.string(),
    item_id: v.id("items"),
    item_name: v.string(),
    ownership: v.union(v.literal("owned"), v.literal("hired_in"), v.literal("marketing_only")),
    physical_quantity: v.number(),
    serials: v.array(v.string()),
    missing_serial_count: v.number(),
    missing_serial_reasons: v.array(v.string()),
    exact_model: v.string(),
    specifications: v.string(),
    compatibility_note: v.string(),
    included_accessories: v.string(),
    target_account_slugs: v.array(v.string()),
    details_verified_at: v.number(),
    details_evidence: v.string(),
    availability_confirmed_at: v.optional(v.number()),
    availability_evidence: v.optional(v.string()),
    propagation_status: v.union(v.literal("pending"), v.literal("complete"), v.literal("partial"), v.literal("failed")),
    propagation_attempts: v.number(),
    propagation_error: v.optional(v.string()),
    propagation_updated_at: v.number(),
    owner_name: v.optional(v.string()),
    acquisition_date: v.optional(v.string()),
    purchase_price_gbp: v.optional(v.number()),
    purchase_value_basis: v.optional(v.union(v.literal("per_unit"), v.literal("total"))),
    replacement_value_gbp: v.optional(v.number()),
    replacement_value_basis: v.optional(v.union(v.literal("per_unit"), v.literal("total"))),
    currency_code: v.literal("GBP"),
    vat_basis: v.optional(v.union(v.literal("including_vat"), v.literal("excluding_vat"), v.literal("not_applicable"), v.literal("to_confirm"))),
    valuation_source: v.optional(v.string()),
    valuation_date: v.optional(v.string()),
    requested_cover_date: v.optional(v.string()),
    insurance_status: v.union(v.literal("needs_details"), v.literal("ready_for_review"), v.literal("sent_to_broker"), v.literal("awaiting_confirmation"), v.literal("addition_confirmed")),
    broker_evidence: v.optional(v.string()),
    broker_evidence_kind: v.optional(v.union(v.literal("sent_message"), v.literal("broker_reply"), v.literal("endorsement"))),
    confirmed_cover_date: v.optional(v.string()),
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_request_key", ["request_key"]).index("by_item", ["item_id"]).index("by_created_at", ["created_at"]),

  // One durable row per physical unit. Missing serials are retained as explicit
  // per-unit review exceptions, while serials are indexed for duplicate checks.
  inventory_unit_serials: defineTable({
    item_id: v.id("items"),
    unit_number: v.number(),
    serial: v.optional(v.string()),
    normalized_serial: v.optional(v.string()),
    exception_reason: v.optional(v.string()),
    recorded_at: v.number(),
  }).index("by_item", ["item_id"]).index("by_serial", ["normalized_serial"]),

  // Explicit interrupted-intake drafts are separate from committed stock.
  inventory_onboarding_drafts: defineTable({
    request_key: v.string(),
    form: v.object({
      name: v.string(), exact_model: v.string(), kind: v.string(), quantity: v.string(),
      ownership: v.union(v.literal("owned"), v.literal("hired_in"), v.literal("marketing_only")), serials: v.string(),
      missing_serial_reasons: v.string(), specifications: v.string(), compatibility_note: v.string(),
      included_accessories: v.string(), lens_mount: v.string(), owner_name: v.string(),
      acquisition_date: v.string(), purchase_price_gbp: v.string(), purchase_value_basis: v.string(),
      replacement_value_gbp: v.string(), replacement_value_basis: v.string(), vat_basis: v.string(),
      valuation_source: v.string(), valuation_date: v.string(), requested_cover_date: v.string(),
    }),
    compatible_accessory_ids: v.array(v.id("items")),
    target_account_slugs: v.array(v.string()),
    updated_at: v.number(),
  }).index("by_request_key", ["request_key"]).index("by_updated_at", ["updated_at"]),

  item_specs: defineTable({
    item_id: v.id("items"),
    item_name_canonical: v.string(),
    description: v.string(),
    specs_long: v.optional(v.string()),
    source: v.string(),                // legacy imports or an explicit verification source
    source_url: v.optional(v.string()),
    verified_at: v.optional(v.number()),
    verified_model: v.optional(v.string()),
    /** Model generation unknown: independent reviews for every possible variant. */
    lens_variant_reviews:v.optional(v.array(lensVariantReviewValidator)),
    lens_capabilities: v.optional(v.object({
      ...lensFactFields,
      verified_model:v.string(),source_url:v.string(),verified_at:v.number(),
    })),
    camera_capabilities: v.optional(v.object({
      identity_review:v.optional(v.object({verified_model:v.string(),verified_at:v.number()})),
      role: v.union(v.literal("action"), v.literal("interchangeable_lens")),
      sensor_format: v.union(v.literal("full_frame"), v.literal("super35"), v.literal("aps_c"), v.literal("small_sensor")),
      native_mount: v.optional(v.string()), internal_4k: v.boolean(), built_in_nd: v.optional(v.boolean()),
      built_in_nd_review:v.optional(v.object({verified_model:v.string(),source_url:v.string(),verified_at:v.number()})),
      // Optional for migration; reader requires these before qualification.
      verified_model: v.optional(v.string()), source_url: v.optional(v.string()), verified_at: v.optional(v.number()),
      recording_modes: v.optional(v.array(v.object({
        resolution: v.union(...RECORDING_MODE_RESOLUTIONS.map(r=>v.literal(r))), nominal_fps: v.array(v.number()),
        capture_format: v.optional(v.union(v.literal("full_frame"), v.literal("super35"), v.literal("aps_c"), v.literal("small_sensor"))),
        full_width: v.boolean(), internal: v.boolean(), conditions: v.array(v.string()),
        verified_model: v.string(), source_url: v.string(), verified_at: v.number(),
      }))),
    })),
    created_at: v.number(),
  }).index("by_item", ["item_id"]).index("by_name", ["item_name_canonical"]),

  // ── Bundles (named kits) ─────────────────────────────────────
  bundles: defineTable({
    slug: v.string(),
    bundle_name: v.string(),
    daily_price_min: v.optional(v.number()),
    daily_price_max: v.optional(v.number()),
    use_cases: v.optional(v.array(v.string())),
    trigger_keywords: v.optional(v.array(v.string())),
    savings_note: v.optional(v.string()),
    delivery_note: v.optional(v.string()),
    account_scope: v.optional(v.string()),  // "both" | "leo" | "dbcinema"
    created_at: v.number(),
  }).index("by_slug", ["slug"]).index("by_account_scope", ["account_scope"]),

  bundle_items: defineTable({
    bundle_id: v.id("bundles"),
    item_id: v.optional(v.id("items")),       // null if not yet linked (item name unmatched)
    item_name_canonical: v.string(),
    qty: v.number(),
  }).index("by_bundle", ["bundle_id"]).index("by_item", ["item_id"]),

  // ── Marketing redirects ──────────────────────────────────────
  marketing_redirects: defineTable({
    marketing_name: v.string(),
    real_item_id: v.optional(v.id("items")),
    real_item_name_canonical: v.string(),
    selling_point: v.optional(v.string()),
    category: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_marketing_name", ["marketing_name"]),

  // ── Pricing catalog ──────────────────────────────────────────
  pricing_catalog: defineTable({
    item_id: v.optional(v.id("items")),
    item_name_canonical: v.string(),
    account_id: v.optional(v.id("accounts")),
    category: v.optional(v.string()),
    daily_price_min: v.number(),
    daily_price_max: v.number(),       // 1-day reference
    is_bundle: v.boolean(),
    bundle_items: v.optional(v.array(v.string())),
    multi_day_notes: v.optional(v.string()),
    marketing_only: v.optional(v.boolean()),
    created_at: v.number(),
  }).index("by_item", ["item_id"]).index("by_item_account", ["item_id", "account_id"]).index("by_name", ["item_name_canonical"]).index("by_account", ["account_id"]),

  // ── Listing photos (port from v1) ────────────────────────────
  listing_photos: defineTable({
    listing_id: v.string(),
    account_id: v.optional(v.id("accounts")),
    account_slug: v.string(),
    items: v.array(v.object({
      item_name: v.string(),
      qty: v.number(),
    })),
    included: v.optional(v.array(v.string())),
    notes: v.optional(v.string()),
    photo_file: v.optional(v.string()),  // legacy /tmp path
    photo_url: v.optional(v.string()),    // future R2 URL (filled in Phase 3)
    created_at: v.number(),
  }).index("by_listing", ["listing_id"]).index("by_account", ["account_id"]),

  // ── Photo R2 mirror index (empty in this phase) ──────────────
  media_index: defineTable({
    kind: v.string(),                // "listing_photo" | "item_canonical"
    r2_key: v.string(),
    source_url: v.optional(v.string()),
    listing_id: v.optional(v.string()),
    item_id: v.optional(v.id("items")),
    created_at: v.number(),
  }).index("by_kind", ["kind"]).index("by_listing", ["listing_id"]).index("by_item", ["item_id"]),

  // ── Renters / reservations / calendar (Phase 2.A v1 import) ──
  renters: defineTable({
    // Phase 2.A v1 import fields (all optional to remain backward-compatible)
    v1_renter_profile_id: v.optional(v.string()),
    hygglo_user_id: v.optional(v.string()),    // widened to optional for v2 import (some v1 rows lack hygglo_user_id)
    display_name: v.optional(v.string()),
    email: v.optional(v.string()),
    phone: v.optional(v.string()),
    hygglo_rating: v.optional(v.number()),
    hygglo_review_count: v.optional(v.number()),
    profile_image_url: v.optional(v.string()),
    // Legacy count may have been overwritten by old bot-local statistics.
    total_rentals_count: v.optional(v.number()),
    // Written only by an authoritative platform trust refresh.
    platform_completed_rentals: v.optional(v.number()),
    // When renter_trust last read this renter's Hygglo order detail. Lets the
    // backfill cron progress past already-checked (incl. 0-review) renters.
    trust_checked_at: v.optional(v.number()),
    total_spend_gbp: v.optional(v.number()),
    first_rental_at: v.optional(v.number()),
    last_rental_at: v.optional(v.number()),
    blacklisted: v.optional(v.boolean()),
    blacklist_reason: v.optional(v.string()),
    imported_at: v.optional(v.number()),
    notes: v.optional(v.string()),
    blacklist: v.optional(v.boolean()),       // legacy boolean (kept for compat)
    // Renter-bot Phase 1+ — 5-axis DNA profile, evolved per message.
    // Bot reads + updates only when signal is strong (delta > 0.5).
    renter_dna: v.optional(v.object({
      style: v.optional(v.string()),         // formal | casual | terse | chatty
      expertise: v.optional(v.string()),     // pro | intermediate | beginner
      driver: v.optional(v.string()),        // price | quality | speed | trust
      energy: v.optional(v.string()),        // calm | excited | anxious | impatient
      decisionSpeed: v.optional(v.string()), // quick | deliberate | slow | flipflop
      signals_observed: v.optional(v.number()),
      updated_at: v.optional(v.number()),
    })),
    // ── Trust / CRM (CLI-managed via convex/renters_admin.ts) ──
    whitelisted: v.optional(v.boolean()),
    whitelist_reason: v.optional(v.string()),
    blacklisted_at: v.optional(v.number()),
    whitelisted_at: v.optional(v.number()),
    flag_on_request: v.optional(v.boolean()),
    flag_on_request_reason: v.optional(v.string()),
    flag_on_request_at: v.optional(v.number()),
    note_log: v.optional(
      v.array(
        v.object({ text: v.string(), at: v.number(), source: v.optional(v.string()) }),
      ),
    ),
    created_at: v.number(),
  })
    .index("by_hygglo_user_id", ["hygglo_user_id"])
    .index("by_email", ["email"])
    .index("by_v1_renter_profile_id", ["v1_renter_profile_id"])
    .index("by_blacklisted", ["blacklisted"])
    .index("by_blacklist", ["blacklist"])
    .index("by_total_spend", ["total_spend_gbp"])
    .index("by_display_name", ["display_name"]),

  pricing_input_cache_state: defineTable({
    key: v.literal("all:v1"), revision: v.number(), ready_revision: v.optional(v.number()),
    enabled: v.boolean(), queued: v.boolean(), job_token: v.number(), attempts: v.number(), error: v.optional(v.string()), updated_at: v.number(),
  }).index("by_key", ["key"]),
  pricing_input_cache_blobs: defineTable({
    key: v.literal("all:v1"), version: v.literal(1), revision: v.number(), data: v.bytes(), sha256: v.string(), packed_sha256: v.string(),
  }).index("by_key", ["key"]),
  weekly_input_cache_state: defineTable({
    key: v.literal("recent:v1"), revision: v.number(), ready_revision: v.optional(v.number()), covered_from: v.optional(v.string()),
    enabled: v.boolean(), queued: v.boolean(), job_token: v.number(), attempts: v.number(), error: v.optional(v.string()), updated_at: v.number(),
  }).index("by_key", ["key"]),
  weekly_input_cache_blobs: defineTable({
    key: v.literal("recent:v1"), version: v.literal(1), revision: v.number(), covered_from: v.string(), data: v.bytes(), sha256: v.string(), packed_sha256: v.string(),
  }).index("by_key", ["key"]),
  inventory_read_gate: defineTable({
    key: v.literal("full:v1"), revision: v.number(), ready_revision: v.optional(v.number()), count: v.optional(v.number()),
    enabled: v.boolean(), queued: v.boolean(), error: v.optional(v.string()),
  }).index("by_key", ["key"]),
  inventory_read_blob: defineTable({
    key: v.literal("full:v1"), version: v.literal(1), revision: v.number(), data: v.bytes(), source_sha256: v.string(), packed_sha256: v.string(),
  }).index("by_key", ["key"]),
  stock_input_cache_state: defineTable({
    key: v.literal("inputs:v1"), revision: v.number(), ready_revision: v.optional(v.number()),
    implementation: v.optional(v.string()), shared_error: v.optional(v.string()), shared_failed_implementation: v.optional(v.string()), shared_failed_revision: v.optional(v.number()),
    enabled: v.boolean(), queued: v.boolean(), job_token: v.number(), attempts: v.number(), error: v.optional(v.string()), updated_at: v.number(),
  }).index("by_key", ["key"]),
  stock_input_cache_blobs: defineTable({
    key: v.literal("inputs:v1"), version: v.literal(1), revision: v.number(), data: v.bytes(), sha256: v.string(), packed_sha256: v.string(),
  }).index("by_key", ["key"]),
  stock_shared_snapshot_cache: defineTable({
    key: v.literal("shared-stock:v2"), version: v.literal(2), revision: v.number(), implementation: v.string(), enabled: v.boolean(),
    data: v.bytes(), sha256: v.string(), packed_sha256: v.string(), generated_at: v.number(),
  }).index("by_key", ["key"]),
  catalogue_cache_state: defineTable({
    key: v.literal("dbcinema:v1"), revision: v.number(), ready_revision: v.optional(v.number()),
    enabled: v.boolean(), queued: v.boolean(), job_token: v.number(), attempts: v.number(), error: v.optional(v.string()), updated_at: v.number(),
  }).index("by_key", ["key"]),
  catalogue_cache_blobs: defineTable({
    key: v.literal("dbcinema:v1"), version: v.literal(1), revision: v.number(),
    data: v.bytes(), count: v.number(), sha256: v.string(), packed_sha256: v.string(),
  }).index("by_key", ["key"]),
  website_cash_receipts: defineTable({
    reservationId: v.id("reservations"),
    revision: v.number(),
    timing: v.object({
      dated: v.array(v.object({ date: v.string(), receivedPence: v.number(), refundedPence: v.number(), count: v.number() })),
      undated: v.object({ receivedPence: v.number(), refundedPence: v.number(), count: v.number() }),
    }),
  }).index("by_reservation", ["reservationId"]),
  website_cash_months: defineTable({
    reservationId: v.id("reservations"),
    month: v.optional(v.string()),
    receivedPence: v.number(),
    refundedPence: v.number(),
    count: v.number(),
  }).index("by_reservation", ["reservationId"]).index("by_month", ["month"]),

  // A money-only stock-review observation never creates or releases stock.
  // Keep an owner-visible incident even if no reservation mirror exists yet.
  website_stock_review_alerts: defineTable({
    bookingId: v.string(), revision: v.number(), reservationId: v.optional(v.id("reservations")),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_booking", ["bookingId"]).index("by_updated", ["updatedAt"]),

  reservation_revenue_facts: defineTable({
    source_id: v.id("reservations"),
    source_creation_time: v.number(),
    effective_month: v.string(),
    status: v.literal("completed"),
    start_date: v.string(),
    end_date: v.string(),
    pickup_date: v.optional(v.string()),
    account_slug: v.optional(v.string()),
    renter_id: v.optional(v.id("renters")),
    renter_name: v.optional(v.string()),
    hygglo_order_id: v.optional(v.string()),
    v1_rental_id: v.optional(v.string()),
    is_obsolete: v.optional(v.boolean()),
    order_step: v.optional(v.string()),
    net_to_owner_gbp: v.optional(v.number()),
  }).index("by_source", ["source_id"])
    .index("by_month", ["effective_month"])
    .index("by_account_month", ["account_slug", "effective_month"]),

  reservation_revenue_state: defineTable({
    key: v.literal("v1"),
    phase: v.union(v.literal("backfill"), v.literal("audit_source"), v.literal("audit_facts"), v.literal("ready"), v.literal("failed")),
    cursor: v.union(v.string(), v.null()),
    backfilled: v.number(),
    audited: v.number(),
    facts_audited: v.number(),
    mismatches: v.number(),
    updated_at: v.number(),
  }).index("by_key", ["key"]),

  // Separate from progress counters: migration pages must not invalidate the
  // live dashboard's readiness read and repeatedly rescan original history.
  reservation_revenue_ready: defineTable({
    key: v.literal("v1"),
    ready: v.boolean(),
    updated_at: v.number(),
  }).index("by_key", ["key"]),

  reservations: defineTable({
    // Legacy/scaffold fields (kept)
    account_id: v.optional(v.id("accounts")),
    renter_id: v.optional(v.id("renters")),
    listing_id: v.optional(v.string()),
    status: v.string(),               // "confirmed" | "completed" | "pending_review" | "cancelled" | "declined"
    start_at: v.optional(v.number()),
    end_at: v.optional(v.number()),
    notes: v.optional(v.string()),
    // Phase 2.A v1 import fields
    account_slug: v.optional(v.string()),
    v1_rental_id: v.optional(v.string()),
    hygglo_listing_id: v.optional(v.string()),
    start_date: v.optional(v.string()),       // ISO date YYYY-MM-DD
    end_date: v.optional(v.string()),         // ISO date YYYY-MM-DD
    pickup_date: v.optional(v.string()),      // actual gear pickup date (BF-06)
    revenue_date: v.optional(v.string()),     // direct-site paid booking date; distinct from hire/pickup date
    duration_days: v.optional(v.number()),
    gross_paid_gbp: v.optional(v.number()),
    net_to_owner_gbp: v.optional(v.number()),
    hygglo_income_review: v.optional(v.boolean()),
    hygglo_reported_income_gbp: v.optional(v.number()),
    hygglo_cancellation_revenue: v.optional(v.object({ invoiceId: v.id("invoice_archive"), amountPence: v.number(), date: v.string() })),
    cancellation_revenue_date: v.optional(v.string()),
    provider_state_observed_at: v.optional(v.number()),
    site_rental_revenue: v.optional(v.union(
      v.object({ version: v.literal(1), currency: v.literal("GBP"), complete: v.literal(false) }),
      v.object({ version: v.literal(1), currency: v.literal("GBP"), complete: v.literal(true), cashPence: v.number(), creditPence: v.number() }),
    )),
    platform_fee_gbp: v.optional(v.number()),
    platform_fee_pct: v.optional(v.number()),
    delivery_fee_gbp: v.optional(v.number()),
    currency: v.optional(v.string()),
    items: v.optional(v.array(v.object({
      item_name: v.string(),
      qty: v.optional(v.number()),
      source: v.optional(v.string()),
      confidence_score: v.optional(v.number()),
      v1_extracteditem_id: v.optional(v.string()),
      // 2026-05-20: widened to accept raw Hygglo items[] (poller commit aa2ad13 starts writing these)
      type: v.optional(v.string()),
      // 2026-05-20: widened to accept raw Hygglo items[] (poller commit aa2ad13 starts writing these)
      image: v.optional(v.any()),
      // 2026-05-20: widened to accept raw Hygglo items[] (poller commit aa2ad13 starts writing these; upstream sends number)
      product_id: v.optional(v.any()),
      // 2026-05-20: widened to accept raw Hygglo items[] (poller commit aa2ad13 starts writing these)
      slug: v.optional(v.string()),
    }))),
    bundle_id: v.optional(v.id("bundles")),
    v1_created_at: v.optional(v.number()),
    v1_updated_at: v.optional(v.number()),
    imported_at: v.optional(v.number()),
    hygglo_order_id: v.optional(v.string()),   // Hygglo order ID for poll-synced reservations
    // ── Phase 1 live-polling fields ──────────────────────────────
    order_step: v.optional(v.union(
      v.literal("REQUEST"),
      v.literal("APPROVED"),
      v.literal("FUNDS_RESERVED"),
      v.literal("VERIFIED"),
      v.literal("BOOKED_AFTER_VERIFIED"),
      v.literal("DELIVERED"),
      v.literal("RETURNED"),
      v.literal("REVIEWED"),
      v.literal("CANCELED"),
      v.literal("VERIFICATION_FAILED"),
    )),
    schedule_updated_at: v.optional(v.number()), // actual clock/date/provenance changes, separate from extraction attempts
    pickup_time: v.optional(v.string()),           // "HH:MM" — LLM-extracted from owner-renter chat
    return_time: v.optional(v.string()),           // "HH:MM"
    pickup_time_provenance: v.optional(v.object({source:v.union(v.literal("agreed_chat"),v.literal("provider_booking"),v.literal("website_contract")),date:v.string(),time:v.string(),confirmedAt:v.number(),evidenceHash:v.optional(v.string()),precision:v.optional(v.literal("approximate"))})),
    return_time_provenance: v.optional(v.object({source:v.union(v.literal("agreed_chat"),v.literal("provider_booking"),v.literal("website_contract")),date:v.string(),time:v.string(),confirmedAt:v.number(),evidenceHash:v.optional(v.string()),precision:v.optional(v.literal("approximate"))})),

    return_date: v.optional(v.string()),           // ISO date — may differ from end_date (e.g. morning after)
    pickup_method: v.optional(v.string()),         // "delivery" | "collection" | "unknown"
    return_method: v.optional(v.string()),
    // ── Listing location cache (2026-06-27) ──
    // The pickup/listing location shown on Hygglo, resolved from the public
    // listing endpoint and cached here. Distance-from-hub + the heavy tag are
    // computed LIVE at read time (from these coords + the current Settings hub),
    // so changing the hub re-rates every tile without a rewrite.
    loc_label: v.optional(v.string()),             // "St James's, Westminster"
    loc_area: v.optional(v.string()),              // "St James's"
    loc_municipality: v.optional(v.string()),      // "London"
    loc_street: v.optional(v.string()),            // "Whitehall 3"
    loc_zip: v.optional(v.string()),               // "SW1A 2DD"
    loc_lat: v.optional(v.number()),
    loc_lng: v.optional(v.number()),
    loc_public_url: v.optional(v.string()),
    loc_resolved_at: v.optional(v.number()),
    // Cached order weight summary (items don't change, so safe to cache).
    loc_total_weight_kg: v.optional(v.number()),
    loc_heaviest_kg: v.optional(v.number()),
    loc_big_items: v.optional(v.number()),
    loc_vehicle: v.optional(v.string()),           // "motorcycle" | "car" | "van"
    /** Hash of the last N messages used for time extraction. If unchanged, skip the LLM call. */
    times_transcript_hash: v.optional(v.string()),
    /** When the extractor last ran successfully for this reservation. */
    times_extracted_at: v.optional(v.number()),
    photos_urls: v.optional(v.array(v.string())),  // raw Hygglo CDN URLs
    /** Wave-5 image-accuracy fix.
     *  Per-item Hygglo image hints captured at poll time (positionally aligned
     *  with `items[]`). Authoritative source for widget thumbnails — never
     *  derived from the global items.image_url, which is shared across rentals
     *  and corrupts neighbouring items. */
    image_hints: v.optional(v.array(v.object({
      item_name: v.string(),                 // Hygglo's items[i].name verbatim
      item_name_normalised: v.string(),      // lowercased + collapsed whitespace
      image_url: v.string(),                 // best per-item URL (large > original > url > medium > thumbnail)
      source: v.union(
        v.literal("hygglo_per_item"),        // items[i].image.* (preferred)
        v.literal("hygglo_order"),           // fallback to order-level photos_urls (legacy poll path)
        v.literal("manual_override"),        // future: owner-set in admin UI
      ),
      captured_at: v.number(),               // ms
      item_id: v.optional(v.id("items")),    // website mirrors: the exact physical item this photo shows
    }))),
    /** PASS-9: raw Hygglo per-rental items array — AUTHORITATIVE for dashboard
     *  tile imagery. Bypasses any cross-rental matching against the global
     *  items table (which mis-bound Michelle's Atomos Ninja V to a GM bundle
     *  image). Populated by poller and backfill from detail.items[]. */
    hygglo_items: v.optional(v.array(v.object({
      name: v.string(),
      image_url: v.union(v.string(), v.null()),
      type: v.string(),
      qty: v.optional(v.number()),
      product_id: v.optional(v.number()),
      slug: v.optional(v.string()),
    }))),
    pickup_arrival_confirmed: v.optional(v.boolean()),
    is_obsolete: v.optional(v.boolean()),           // mirrors Hygglo filter=obsolete
    obsolete_reason: v.optional(v.union(
      v.literal("owner_denied"),                    // REQUEST step never advanced
      v.literal("renter_cancelled"),                // CANCELED step active
      v.literal("verification_failed"),             // VERIFIED/FUNDS_RESERVED but obsolete
      v.literal("other"),
    )),
    // Phase 3 calendar integration fields
    pickup_at: v.optional(v.number()),              // ms epoch — actual handover start
    return_at: v.optional(v.number()),              // ms epoch — actual handover end
    renter_name: v.optional(v.string()),            // denormalized from Hygglo otherPartName
    /** 2026-05-19 — Hygglo renter user id (detail.users.otherPart.id). Used by
     *  the poller + backfill to resolve `renter_id` via the renters table's
     *  `by_hygglo_user_id` index. Kept on the reservation row as a denormalized
     *  hint so future runs can re-link without refetching the order. */
    hygglo_user_id: v.optional(v.string()),
    booking_status: v.optional(v.string()),         // raw Hygglo booking status (e.g. "pending_review", "confirmed")
    site_projection_version: v.optional(v.number()), // versioned receiver-only lifecycle derivation
    site_revision: v.optional(v.number()), // monotonically ordered website updates
    site_review_financial_revision: v.optional(v.number()), // independent money-only observation while stock is under review
    site_stock_review: v.optional(v.boolean()),
    site_financial_only: v.optional(v.boolean()),
    site_verification: v.optional(websiteVerificationValidator),
    site_item_windows: v.optional(v.array(v.object({ item_id: v.id("items"), qty: v.number(), start: v.number(), end: v.number(), endExclusive:v.optional(v.boolean()),stockWindowVersion:v.optional(v.number()),turnaroundBufferMinutes:v.optional(v.number()),pickupDate:v.optional(v.string()),returnDate:v.optional(v.string()), pickupTime: v.optional(v.union(v.string(), v.null())), returnTime: v.optional(v.union(v.string(), v.null())) }))), // saved per-component hire periods and agreed clocks
    /** Reply Inbox (2026-06-22): true when Hygglo's order `actions` map currently
     *  offers accept/deny — i.e. the request is awaiting MY approval (the trigger
     *  shown atop the messages board). Authoritative source for the Approve/Decline
     *  buttons; the queue falls back to order_step==="REQUEST" when unset. */
    awaiting_owner_action: v.optional(v.boolean()),
    /** Granular owner actions still available on the order (2026-06-26). Lets the
     *  Quick Reply widget distinguish a NEW request (both true → Approve+Decline)
     *  from one I've already APPROVED (accept gone, only deny → show Approve done
     *  + Decline only). Set optimistically when I approve/decline in the widget;
     *  undefined → derive from awaiting_owner_action (a fresh request = both). */
    can_accept: v.optional(v.boolean()),
    can_deny: v.optional(v.boolean()),

    /** LLM-resolved master-inventory items for this reservation.
     *  Cleared on poll if items[] changes; re-populated by item_resolver action. */
    resolved_items: v.optional(v.array(v.object({
      item_id: v.id("items"),
      item_name_canonical: v.string(),
      confidence: v.number(),
      qty: v.optional(v.number()),
      // Per-item revenue attribution from the original source. Set by the
      // v1-Postgres migration (carries v1's authoritative per-row revenue
      // share so v2 chat answers match v1's answers). When absent, the
      // chat query falls back to proportional split via pricing_catalog.
      revenue_gbp: v.optional(v.number()),
    }))),
    /** After bundle decomposition: every physical item this reservation
     *  occupies. A reservation that resolves to {FX3 Cinematic Kit, qty:1}
     *  expands to {FX3, 24-70 GM, RS3 Pro, Atomos, ND filter} each qty:1.
     *  Conflict + out-of-stock + sell-reco read this, not resolved_items. */
    expanded_items: v.optional(v.array(v.object({
      item_id: v.id("items"),
      item_name_canonical: v.string(),
      qty: v.number(),
      via_bundle: v.optional(v.id("bundles")),   // set when expanded from a kit
    }))),
    /** Unix ms when the resolver last ran. */
    resolution_at: v.optional(v.number()),
    /** "llm" | "exact_match" | "manual" — provenance of the resolution. */
    resolution_method: v.optional(v.string()),
    /** Hash of items[].map(i=>i.item_name) when resolution_at was set. Used to invalidate. */
    resolution_input_hash: v.optional(v.string()),
    /** ms epoch — bumped by the poller ONLY when a poll cycle actually changed
     *  the row (see poll_hash). Idle rows keep their old stamp, so an indexed
     *  max(last_polled_at) is a true "anything changed?" signal AND idle rows are
     *  no longer re-versioned every cycle (was the dominant reactive DB-IO drain). */
    last_polled_at: v.optional(v.number()),
    /** Hash of the poller write-set (all upserted fields except the last_polled_at
     *  timestamp). The upsert skips both patches when this is unchanged, so an
     *  idle reservation is not re-written every 5-min cycle. 2026-07-10. */
    poll_hash: v.optional(v.string()),
    /** Last Hygglo filter the row was seen in: "pending" | "current" | "future" | "obsolete". */
    source_filter: v.optional(v.string()),
    /** Open damage/loss case — pulls the rental OUT of the Return Hub (tracked
     *  as a case, not a pending return). Set by insurance_claims:openCaseFromReservation. */
    case_open: v.optional(v.boolean()),
    case_id: v.optional(v.id("insurance_claims")),
    return_outcome: v.optional(v.string()),          // smooth | issues | fantastic
    return_good_tags: v.optional(v.array(v.string())), // operator-tapped "what was good" chips
    return_bad_tags: v.optional(v.array(v.string())),  // operator-tapped "what was bad" chips
    review_message: v.optional(v.string()),          // composed thank-you/review (prepared)
    platform_close_pending: v.optional(v.boolean()),
    platform_closed_at: v.optional(v.number()),
    // ── Auto-close (returns_autoclose.ts) per-step idempotency stamps ──
    // Each set once the corresponding Hygglo write returns `sent`, so a
    // partial-failure re-run of the drain never re-closes / re-rates / re-spams.
    // platform_closed_at (above) remains the FINAL stamp that drops the row from
    // pendingPlatformClose.
    platform_returned_at: v.optional(v.number()), // close (action:"return") confirmed sent
    review_done_at: v.optional(v.number()),        // 5★ review (action:"review") confirmed sent (or skipped-as-done)
    msg_done_at: v.optional(v.number()),           // discount chat (action:"chat") confirmed sent (or skipped-as-done)
    auto_close_attempts: v.optional(v.number()),   // incremented on each failed drain pass
    auto_close_last_error: v.optional(v.string()), // last failure detail for the operator log
    /** Phase 18.2 — monotonic activity timestamp from Hygglo's order-list
     *  response (sort=latest-activity). Used by poll-hygglo to skip the
     *  per-order detail fetch when the list value matches the stored value
     *  (no changes since last poll). Stored as ms epoch when parseable,
     *  string otherwise. Optional: rows pre-Phase-18.2 have it undefined and
     *  will fall through to the regular detail fetch path. */
    latest_activity: v.optional(v.union(v.number(), v.string())),
    // Phase 10.1 — Demand-Loss Classifier. Populated by classifyObsoleteReservations
    // for rows where is_obsolete === true. Optional/backward compatible.
    demand_loss_class: v.optional(
      v.union(
        v.literal("genuine_demand"),
        v.literal("renter_walked"),
        v.literal("unbooked"),
        v.literal("duplicate_of_denial"),
        v.literal("unknown"),
      ),
    ),
    demand_loss_classified_at: v.optional(v.number()),
    demand_loss_estimated_gbp: v.optional(v.number()),
    // ── Phase 3 — Denial actor reclassification (audit_reclassification.md §3) ──
    /** Final denial actor (4-outcome canonical model). Set once at first classify. */
    denial_actor: v.optional(v.union(
      v.literal("owner_denied"),
      v.literal("renter_ghosted"),
      v.literal("renter_cancelled_explicit"),
      v.literal("system_or_other"),
    )),
    /** Re-classifier output (kept separate from denial_actor so we can compare
     *  before/after backfill). Mirror enum. */
    reclassified_outcome: v.optional(v.union(
      v.literal("owner_denied"),
      v.literal("renter_ghosted"),
      v.literal("renter_cancelled_explicit"),
      v.literal("system_or_other"),
    )),
    reclassified_at: v.optional(v.number()),
    /** Human-readable rule label, e.g. "obsolete_reason=owner_denied+no_chat_conflict". */
    reclassified_signal: v.optional(v.string()),
    reclassified_confidence: v.optional(v.union(
      v.literal("high"),
      v.literal("medium"),
      v.literal("low"),
    )),
    /** Cached "last hygglo_messages sender" at the time of obsolescence. */
    last_message_sender_at_obsolete: v.optional(v.union(
      v.literal("me"),
      v.literal("renter"),
      v.literal("none"),
    )),
    last_message_at_obsolete: v.optional(v.number()),
    chat_owner_cancel_hit: v.optional(v.boolean()),
    chat_renter_cancel_hit: v.optional(v.boolean()),
    chat_owner_approval_hit: v.optional(v.boolean()),
    /** Best-effort timestamp when this reservation first became obsolete. */
    obsolete_at: v.optional(v.number()),
    // ── Phase 3d — Hygglo system-event signal (ground truth) ─────
    /** Derived from `activity.event.content` in Hygglo's /v4/my/orders/:id.
     *  "blue text" — owner deny / renter cancel / system auto-cancel / verification
     *  failure / approved. Overrides chat-regex in the classifier (rule #0). */
    hygglo_system_signal: v.optional(v.union(
      v.literal("owner_denied"),
      v.literal("renter_cancelled"),
      v.literal("auto_cancelled"),
      v.literal("verification_failed"),
      v.literal("approved"),
      v.literal("none"),
    )),
    /** Raw event.content text that produced `hygglo_system_signal`. Observability only. */
    hygglo_system_signal_text: v.optional(v.string()),
    paid: v.optional(v.boolean()),
    verification_started: v.optional(v.boolean()),
    platform_booking_confirmed: v.optional(v.boolean()),
    created_at: v.number(),
  })
    .index("by_account", ["account_id"])
    .index("by_status", ["status"])
    // Return Hub + close retry: completed history is large, while the pending
    // slice is normally only a handful of rows. Never scan every completed row.
    .index("by_status_close_pending", ["status", "platform_close_pending"])
    .index("by_renter", ["renter_id"])
    .index("by_hygglo_user_id", ["hygglo_user_id"])
    .index("by_account_slug", ["account_slug"])
    .index("by_start_date", ["start_date"])
    .index("by_pickup_date", ["pickup_date"])
    .index("by_v1_rental_id", ["v1_rental_id"])
    .index("by_hygglo_order_id", ["hygglo_order_id"])
    .index("by_hygglo_income_review", ["hygglo_income_review", "account_slug"])
    // Reply Inbox (2026-06-22): cheap lookup of pending REQUESTs awaiting the
    // owner's approve/decline, so the queue can always surface them.
    .index("by_order_step", ["order_step"])
    .index("by_awaiting_owner_action", ["awaiting_owner_action"])
    // The reply queue only emits actionable requests created inside its
    // recency window. Keep those lookups bounded instead of collecting every
    // historical REQUEST / owner-action row on every cache refresh.
    .index("by_order_step_created_at", ["order_step", "created_at"])
    .index("by_awaiting_owner_action_created_at", ["awaiting_owner_action", "created_at"])
    // Pass 13e (2026-05-26): obsolete rows are a small fraction of the table
    // (~50 of ~1700) and the dashboard / refresher / audit paths frequently
    // filter to them. Unindexed `.filter(is_obsolete=true)` was scanning the
    // full table on every call. Indexed lookup reduces row reads ~30x.
    .index("by_is_obsolete", ["is_obsolete"])
    .index("by_is_obsolete_start_date", ["is_obsolete", "start_date"])
    // Failure-event month lookup, including legacy updated/created-date fallbacks.
    .index("by_fallout_dates", ["obsolete_at", "v1_updated_at"])
    // Include a failed provider step even if its row was historically left in
    // `pending_review` by a filter-bucket import. Date partitions keep the
    // monthly loss reader bounded while that legacy row is reclassified.
    .index("by_order_step_fallout_dates", ["order_step", "obsolete_at", "v1_updated_at"])
    .index("by_signal_fallout_dates", ["hygglo_system_signal", "obsolete_at", "v1_updated_at"])
    .index("by_signal_obsolete_fallout_dates", ["hygglo_system_signal", "is_obsolete", "obsolete_at", "v1_updated_at"])
    .index("by_signal_status_obsolete_fallout_dates", ["hygglo_system_signal", "status", "is_obsolete", "obsolete_at", "v1_updated_at"])
    .index("by_demand_loss_class", ["demand_loss_class"])
    // Phase 7a (2026-05-24) — composite for audit_qty_drift + dashboard
    // status-scoped queries. Cuts unindexed full-table scans down to the
    // confirmed-only slice (~300 rows vs ~1700).
    .index("by_account_status", ["account_slug", "status"])
    // Live unmapped-listing alert: read only active status rows in its bounded
    // forward horizon, rather than every reservation sharing that date range.
    .index("by_status_start_date", ["status", "start_date"])
    // Account-specific dashboard totals and materialized-view refreshes must
    // not read every account's full reservation documents before filtering.
    .index("by_account_status_start_date", ["account_slug", "status", "start_date"])
    .index("by_account_status_end_date", ["account_slug", "status", "end_date"])
    .index("by_account_status_return_date", ["account_slug", "status", "return_date"])
    .index("by_account_pickup_date", ["account_slug", "pickup_date"])
    .index("by_account_status_pickup_date", ["account_slug", "status", "pickup_date", "start_date"])
    // Reconciliation can load terminal reservations by the same bounded
    // account/date window as active candidates, without scanning calendar_holds
    // or falling back to the full 400-day account history.
    .index("by_account_obsolete_start", ["account_slug", "is_obsolete", "start_date"])
    .index("by_account_order_step_start", ["account_slug", "order_step", "start_date"])
    // Missed-revenue capacity checks are bounded to the dates of recent
    // countable demand. Keep both source and negotiated date fields indexed:
    // pickup/return dates override start/end when present, and older confirmed
    // rentals can still overlap a current demand window.
    .index("by_status_pickup_date", ["status", "pickup_date", "start_date"])
    .index("by_status_return_date", ["status", "return_date"])
    .index("by_status_return_end_date", ["status", "return_date", "end_date"])
    // A rental can start before the demand window and still be out after it.
    // Equality on the return or end day makes start/pickup the range field, so
    // bookings that start after the window are not read with that tail.
    .index("by_status_return_start", ["status", "return_date", "start_date"])
    .index("by_status_return_pickup", ["status", "return_date", "pickup_date"])
    .index("by_status_open_end_start", ["status", "return_date", "end_date", "start_date"])
    .index("by_status_open_end_pickup", ["status", "return_date", "end_date", "pickup_date"])
    .index("by_status_end_date", ["status", "end_date"])
    // Hourly Return Hub refresh reads only physical-out states and legacy due
    // rows instead of collecting the confirmed reservation history.
    .index("by_status_order_step_end_date", ["status", "order_step", "end_date"])
    // Pass 8b (2026-05-31): the stats_drawer MV dirty-probe needs to detect ANY
    // reservation mutation cheaply. The poller bumps last_polled_at on every
    // touched row, so an indexed max(last_polled_at) lets the probe catch status
    // changes on PAST/ongoing rentals that the old top-50-by-future-start_date
    // scan missed (which left the MV — and the dashboard tile — stale for hours).
    .index("by_last_polled_at", ["last_polled_at"])
    // Consistency fix (2026-06-02): the stats_drawer MV dirty-probe must also
    // detect a Trigger-driven booking-time extraction (setTimes patches
    // pickup_date/return_date/pickup_time/return_time + bumps times_extracted_at)
    // WITHOUT touching last_polled_at. Without this, a negotiated date/time
    // change updated the live calendar instantly but left the Active tab
    // (MV-cached) stale until the next poller bump. Indexed max(times_extracted_at)
    // lets the probe catch it in one read.
    .index("by_times_extracted_at", ["times_extracted_at"])
    .index("by_schedule_updated_at", ["schedule_updated_at"])
    // 2026-07-12 cost audit: listForReconcile (poller, every cycle × account)
    // read the ENTIRE account history via by_account_slug (~700 fat rows to
    // derive forward-looking holds). Composite index lets it scope to
    // account + recent start_date in one indexed range.
    .index("by_account_start", ["account_slug", "start_date"])
    .index("by_account_revenue_date", ["account_slug", "revenue_date"])
    .index("by_cancellation_revenue_date", ["cancellation_revenue_date"])
    .index("by_account_cancellation_revenue_date", ["account_slug", "cancellation_revenue_date"])
    .index("by_account_end", ["account_slug", "end_date"])
    .index("by_account_order_step", ["account_slug", "order_step"])
    .index("by_account_obsolete_end", ["account_slug", "is_obsolete", "end_date"])
    .index("by_account_obsolete_return", ["account_slug", "is_obsolete", "return_date"]),

  // ── Layer B (2026-05-19) — qty-drift safety net ────────────────────────
  // Nightly audit (convex/audit_qty_drift.ts) detects reservations whose
  // resolver output under-counts the raw Hygglo `items[]` array (root cause
  // of the FX3 double-book miss). One open row per drifted reservation.
  // Surfaced in dashboard via `qty_drift_count` field in getStatsDrawerData.
  qty_drift_alerts: defineTable({
    reservation_id: v.id("reservations"),
    hygglo_order_id: v.string(),
    renter_name: v.optional(v.string()),
    account_slug: v.optional(v.string()),
    drift_kind: v.union(
      v.literal("listing_count_lt_items"),
      v.literal("unique_sku_lt_items"),
    ),
    raw_n: v.number(),         // raw Hygglo items[].length
    expanded_n: v.number(),    // sum of expanded_items[].qty
    missing_skus: v.optional(v.array(v.string())),
    detected_at: v.number(),
    status: v.union(v.literal("open"), v.literal("resolved")),
  })
    .index("by_account_status", ["account_slug", "status"])
    .index("by_reservation", ["reservation_id"])
    .index("by_status", ["status"]),

  calendar_holds: defineTable({
    item_id: v.id("items"),
    reservation_id: v.optional(v.id("reservations")),
    // Legacy scaffold fields
    start_at: v.optional(v.number()),
    end_at: v.optional(v.number()),
    qty_held: v.optional(v.number()),
    // Phase 2.A v1 import fields
    account_slug: v.optional(v.string()),
    date: v.optional(v.string()),             // ISO date YYYY-MM-DD (one row per item per day)
    status: v.optional(v.string()),           // "confirmed" | "completed"
    v1_booking_id: v.optional(v.string()),
    imported_at: v.optional(v.number()),
    renter_name: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_item_date_range", ["item_id", "start_at"])
    .index("by_item_date", ["item_id", "date"])
    .index("by_reservation", ["reservation_id"])
    .index("by_account_date", ["account_slug", "date"])
    // Phase 7e (2026-05-24) — cross-account date-range scans for the
    // dashboard CalendarStrip + WeeklyCalendar when accountSlug is null.
    // Replaces a full-table .collect() with an indexed range read.
    .index("by_date", ["date"]),

  // ── Owner unavailability blocks (Phase 3 calendar) ───────────
  owner_unavailability: defineTable({
    item_id: v.id("items"),
    start_date: v.string(),       // YYYY-MM-DD inclusive
    end_date: v.string(),
    reason: v.optional(v.string()),
    created_by: v.optional(v.string()),
    created_at: v.number(),
  })
    .index("by_item_date", ["item_id", "start_date"]),

  // ── Phase 2.A import audit (NEW table) ──────────────────────
  import_audit: defineTable({
    table_name: v.string(),
    v1_table_source: v.string(),
    v1_row_count: v.number(),
    v2_row_count: v.number(),
    drift: v.number(),
    sum_field: v.optional(v.string()),
    v1_sum: v.optional(v.number()),
    v2_sum: v.optional(v.number()),
    sum_drift: v.optional(v.number()),
    sample_count: v.number(),
    sample_pass_count: v.number(),
    sample_fail_count: v.number(),
    sample_failures: v.array(v.any()),
    import_started_at: v.number(),
    import_completed_at: v.optional(v.number()),
    status: v.string(),                       // "pending" | "ok" | "drift" | "audit_failed"
    notes: v.optional(v.string()),
  }).index("by_table", ["table_name"]),

  // ── Conversations (empty, Phase 4) ──────────────────────────
  conversations: defineTable({
    thread_id: v.string(),
    account_id: v.optional(v.id("accounts")),
    renter_id: v.optional(v.id("renters")),
    last_msg_at: v.number(),
    // Operational booking stages plus retained historical sales labels.
    conversation_stage: v.optional(conversationStageValidator),
    stage_updated_at: v.optional(v.number()),
    // ── Reply Inbox (2026-06-22) — "needs my reply" queue support ──
    // Stamped by hygglo.upsertMessages on every new message so the reply
    // queue is a cheap indexed read (`by_last_sender`) instead of a per-thread
    // scan. A thread is "awaiting owner reply" iff last_sender === "renter".
    // Sending a reply flips last_sender → "owner" (recordSentReply), which
    // removes the tile from the queue until the renter messages again.
    last_sender: v.optional(v.union(v.literal("owner"), v.literal("renter"))),
    last_renter_msg_at: v.optional(v.number()),   // drives the urgency glow
    // Owner "× close" stamp. The thread leaves the Quick Reply widget until a
    // renter message newer than this arrives (then it re-surfaces).
    dismissed_at: v.optional(v.number()),
    account_slug: v.optional(v.string()),          // denormalised for filtering/colour
    // Cached AI draft reply (lazy, generated on tile expand). Invalidated when
    // a newer renter message arrives (ai_draft_for_message_id mismatch).
    /** Only one managed agent execution may operate on a thread at a time. */
    ai_draft_generation_token: v.optional(v.string()),
    ai_draft_generation_until: v.optional(v.number()),
    ai_draft_text: v.optional(v.string()),
    ai_draft_for_message_id: v.optional(v.string()),
    ai_draft_generated_at: v.optional(v.number()),
    // Draft-logic version this draft was generated under. When settings.draft_epoch
    // is bumped (after a draft-logic fix), drafts with an older epoch are treated
    // as stale and auto-regenerated — so a fix reaches every thread without a
    // manual flush.
    ai_draft_epoch: v.optional(v.number()),
    ai_draft_context_key: v.optional(v.string()),
    // Output-policing result (Phase 1 draft guard): confidence 0..1 + the flags
    // raised on the draft (auto-fixed leaks + items flagged for owner review).
    ai_draft_confidence: v.optional(v.number()),
    ai_draft_evidence: v.optional(draftEvidenceValidator),
    active_rental_request:v.optional(rentalRequestValidator),
    ai_draft_review: v.optional(draftReviewValidator),
    ai_draft_flags: v.optional(
      v.array(
        v.object({
          type: v.string(),
          detail: v.string(),
          severity: v.union(
            v.literal("critical"),
            v.literal("high"),
            v.literal("medium"),
            v.literal("low"),
          ),
          action: v.union(
            v.literal("stripped"),
            v.literal("rewritten"),
            v.literal("flagged"),
          ),
        }),
      ),
    ),
    // ── Date-less inquiry product snapshot (2026-06-26) ──
    // A renter asking "is this available?" WITHOUT submitting dates produces a
    // Hygglo order with no rentalPeriod, so no reservation row is built and the
    // order's items[] (the listing + image) are discarded — leaving the Reply
    // Inbox tile blank. The poller snapshots the listing here so assembleTile
    // can fall back to it when there is no reservation.
    inquiry_items: v.optional(
      v.array(
        v.object({
          name: v.string(),
          qty: v.number(),
          image_url: v.optional(v.string()),
          product_id: v.optional(v.number()),
        })
      )
    ),
    inquiry_image_url: v.optional(v.string()),
    referral_reference:v.optional(v.object({codes:v.array(v.string()),message_id:v.string()})),
    created_at: v.number(),
  }).index("by_thread", ["thread_id"])
    .index("by_last_sender", ["last_sender"])
    // PERF: lets getReplyQueue's Pass 3 (browse-all) read only the recent
    // window instead of `.collect()`-ing the whole conversations table on every
    // reactive re-run. last_msg_at is non-optional so the range is exact.
    .index("by_last_msg_at", ["last_msg_at"])
    // Channel response-rate snapshots use the actual inquiry cohort, rather
    // than the last activity time (which is changed by an owner reply).
    .index("by_created_at", ["created_at"]),

  conv_extracted_facts: defineTable({
    conversation_id: v.optional(v.id("conversations")),
    renter_id: v.optional(v.id("renters")),
    item_id: v.optional(v.id("items")),
    fact_kind: v.string(),
    fact_value: v.string(),
    created_at: v.number(),
  }).index("by_renter", ["renter_id"]).index("by_item", ["item_id"]),

  // ── Rules / overrides / denials (empty, Phase 4-5) ──────────
  // Renter-bot Phase 1 seeds 33 rules from V1 (categories: policy,
  // communication, pricing, faq, inventory, disclosure). category +
  // priority + source kept optional so legacy callers still compile.
  rules: defineTable({
    account_id: v.optional(v.id("accounts")),
    rule_kind: v.string(),                     // V1 "name" lives here (e.g. "Credential Security")
    rule_body: v.string(),
    enabled: v.boolean(),
    category: v.optional(v.string()),           // V1: policy | communication | pricing | faq | inventory | disclosure
    priority: v.optional(v.number()),           // V1: 1-10 (10 = absolute)
    source: v.optional(v.string()),             // "v1-port" | "manual"
    created_at: v.number(),
  }).index("by_account", ["account_id"])
    .index("by_category", ["category"]),

  rule_overrides: defineTable({
    rule_id: v.id("rules"),
    override_body: v.string(),
    actor: v.string(),
    created_at: v.number(),
  }).index("by_rule", ["rule_id"]),

  denial_records: defineTable({
    account_id: v.optional(v.id("accounts")),
    reason: v.string(),
    item_name: v.optional(v.string()),
    estimated_value: v.optional(v.number()),
    notes: v.optional(v.string()),
    created_at: v.number(),
    // Clean "Brand Model" extracted from the listing title via LLM. Used
    // by getSmartBuyRanking so the chat returns 'Sony FX6' instead of
    // 'Sony fx6 4k cinema camera + 24-70 gm + tripod...'. canonicalized_at
    // gates re-runs after item_name edits.
    canonical_product: v.optional(v.string()),
    canonical_brand: v.optional(v.string()),
    canonical_kind: v.optional(v.string()),
    canonicalized_at: v.optional(v.number()),
    // Phase 9.2 — FK resolved at write time via existing LLM item resolver.
    // Enables Missed-Revenue pie to group denials by inventory item kind
    // instead of dumping them into a single "Unmatched" slice.
    item_id: v.optional(v.id("items")),
    item_resolved_at: v.optional(v.number()),
    item_resolution_confidence: v.optional(v.number()),
    // Phase 3 — link denial to source reservation (back-fill in Phase 6).
    rental_id: v.optional(v.id("reservations")),
  }).index("by_account", ["account_id"])
    .index("by_account_created_at", ["account_id", "created_at"])
    .index("by_created_at", ["created_at"])
    .index("by_reason", ["reason"])
    .index("by_item", ["item_id"]),

  // ── Audit log ────────────────────────────────────────────────
  audit_log: defineTable({
    table_name: v.string(),
    actor: v.string(),                 // "seed-script" | "system" | <user>
    op: v.string(),                    // "insert" | "update" | "delete"
    count: v.optional(v.number()),
    source_file: v.optional(v.string()),
    note: v.optional(v.string()),
    ts: v.number(),
  }).index("by_table", ["table_name"]).index("by_actor", ["actor"]).index("by_ts", ["ts"]),

  // ── Settings singleton ───────────────────────────────────────
  settings: defineTable({
    ALLOW_HYGGLO_SEND: v.boolean(),     // LEGACY SENTINEL — permanently false; automation can only draft
    read_only_mode: v.boolean(),       // Umbrella safety flag (Phase 1.B.3): blocks send + auto_accept + decline + listing modify
    polling_interval_ms: v.number(),
    escalate_to_sonnet: v.boolean(),

    // Quick Reply availability check: when true, count not-yet-confirmed
    // (pending_review/VERIFIED) reservations as occupying stock when flagging a
    // would-be double-booking. Toggled from the widget. Default false.
    availability_include_pending: v.optional(v.boolean()),

    // Pickup / collection windows (Europe/London), editable in Settings. Fed to
    // the AI draft so it only confirms times inside these windows and stops
    // blindly agreeing to e.g. an 8am pickup. e.g. [{start:"10:00",end:"12:00"}].
    pickup_hours: v.optional(
      v.array(v.object({ start: v.string(), end: v.string() })),
    ),

    // ── Main rental hub (2026-06-27) ──
    // Where the gear physically lives. Set by postcode in Settings, confirmed
    // against postcodes.io (the register). Tile distance-to-listing + the
    // too-heavy tag are measured from here.
    hub_postcode: v.optional(v.string()),
    hub_label: v.optional(v.string()),             // confirmed admin district from postcodes.io
    hub_lat: v.optional(v.number()),
    hub_lng: v.optional(v.number()),
    hub_heavy_max_km: v.optional(v.number()),       // how far a heavy item can go (default 5)
    hub_max_km: v.optional(v.number()),             // absolute range (default 30)
    minimum_rental_gbp: v.optional(v.number()),     // RULE 10 min booking total (default 40)
    // Bump to invalidate all cached AI drafts after a draft-logic change.
    draft_epoch: v.optional(v.number()),

    // Phase 1.B.3 — operator policy fields
    read_only_mode_blocks: v.optional(v.array(v.string())),

    timezone: v.optional(v.string()),
    quiet_hours: v.optional(v.object({
      start: v.string(),
      end: v.string(),
      tz: v.string(),
    })),
    pickup_no_show_grace_minutes: v.optional(v.number()),
    price_objection_surfacing: v.optional(v.object({
      dashboard: v.boolean(),
      telegram_alerts: v.boolean(),
      weekly_digest: v.boolean(),
    })),
    policy_notes: v.optional(v.string()),
    updated_at: v.optional(v.number()),

    // Stage 2.5: AI boost parameters (replace hardcoded constants in revenue.ts)
    ai_boost_rate: v.optional(v.number()),      // e.g. 0.33 — fraction attributed to AI
    ai_active_from: v.optional(v.string()),     // "YYYY-MM" — first month AI was active

    // EQ-A: runtime-editable listing → MASTER_INVENTORY equivalence map.
    listing_equivalence_map: v.optional(v.record(v.string(), v.array(v.string()))),
  }),

  // ── Price recommendation dismissals (W17) ───────────────────
  recommendation_dismissals: defineTable({
    item_id: v.optional(v.id("items")),
    pricing_row_id: v.optional(v.id("pricing_catalog")),
    account_slug: v.optional(v.string()),
    item_name_canonical: v.string(),
    demand_signature: v.optional(v.string()),
    dismissed_at: v.number(),
    dismissed_by: v.optional(v.string()),   // "user" | "applied"
  })
    .index("by_item_name", ["item_name_canonical"])
    .index("by_pricing_row", ["pricing_row_id"])
    .index("by_account", ["account_slug"]),

  // Durable, owner-triggered publication of one recommendation to one exact
  // account/listing. The job is committed before its worker runs so a browser
  // disconnect cannot lose the requested Hygglo update.
  recommendation_price_apply_jobs: defineTable({
    account_slug: v.string(),
    pricing_row_id: v.id("pricing_catalog"),
    item_id: v.id("items"),
    product_id: v.number(),
    item_name_canonical: v.string(),
    old_price: v.number(),
    new_price: v.number(),
    demand_signature: v.string(),
    status: v.union(v.literal("queued"), v.literal("processing"), v.literal("succeeded"), v.literal("failed")),
    created_at: v.number(),
    updated_at: v.number(),
    finished_at: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index("by_account_updated", ["account_slug", "updated_at"])
    .index("by_pricing_demand_created", ["pricing_row_id", "demand_signature", "created_at"]),

  // ── Hygglo inbox messages (Phase 6.0) ─────────────────────
  // Complete provider timelines are loaded only for opened conversations.
  // Keep status events and attachments out of the operational renter stream.
  hygglo_history_state: defineTable({thread_id:v.string(),account_slug:v.string(),ready:v.boolean(),entry_count:v.number(),lease:v.optional(v.string()),started_at:v.number(),refreshed_at:v.optional(v.number()),source_hash:v.optional(v.string()),error:v.optional(v.string()),blocked:v.optional(v.boolean()),failures:v.optional(v.number())}).index("by_thread",["thread_id"]),
  hygglo_history_entries: defineTable({thread_id:v.string(),account_slug:v.string(),provider_id:v.string(),position:v.optional(v.number()),role:v.union(v.literal("owner"),v.literal("renter"),v.literal("system")),hidden:v.optional(v.boolean()),content:v.string(),title:v.optional(v.string()),timestamp:v.optional(v.number()),sort_at:v.number(),images:v.array(v.object({url:v.string(),thumbnail:v.optional(v.string())}))}).index("by_thread_id",["thread_id","provider_id"]).index("by_thread_time",["thread_id","sort_at","position"]),

  hygglo_messages: defineTable({
    account_slug: v.string(),
    thread_id: v.string(),
    message_id: v.string(),
    sender: v.string(),
    sender_name: v.optional(v.string()),
    body_text: v.string(),
    hygglo_sent_at: v.optional(v.number()),
    fetched_at: v.number(),
    raw: v.optional(v.string()),
    lab_run_id: v.optional(v.string()),
    rental_request:v.optional(rentalRequestValidator),
    quoted_inquiries:v.optional(v.array(sentInquiryOfferValidator)),
    quoted_additions: v.optional(v.array(sentAdditionProposalValidator)),
    quoted_replacements:v.optional(v.array(sentReplacementProposalValidator)),
    quoted_dates: v.optional(v.array(sentDateProposalValidator)),
  }).index("by_account", ["account_slug"])
    .index("by_thread", ["thread_id"])
    // Lets the twice-daily response-rate snapshot answer "did the owner ever
    // reply to this inquiry?" with one bounded index read per recent thread.
    .index("by_thread_sender", ["thread_id", "sender"])
    .index("by_thread_and_message", ["thread_id", "message_id"])
    .index("by_thread_and_sent_at", ["thread_id", "hygglo_sent_at"])
    .index("by_fetched", ["fetched_at"]),

  // ── Insurance Claims (W03 chart series + W22 Claims widget) ─
  insurance_claims: defineTable({
    account_slug: v.optional(v.string()),
    account_id: v.optional(v.id("accounts")),
    item_id: v.optional(v.id("items")),
    item_name_canonical: v.optional(v.string()),
    amount_gbp: v.number(),
    claim_date: v.string(),            // ISO YYYY-MM-DD
    description: v.optional(v.string()),
    status: v.string(),                // "open" | "settled" | "denied"
    created_at: v.number(),
    credited_to_month: v.optional(v.string()), // YYYY-MM bucket for revenue chart
    payout_amount_gbp: v.optional(v.number()), // recovered amount (may differ from amount_gbp)
    credited_at: v.optional(v.number()),       // Date.now() when creditToRevenue ran
    revenue_excluded_at: v.optional(v.number()), // owner-directed exclusion; preserve original settlement evidence
    // ── Case pipeline (build-out) ──
    stage: v.optional(v.string()),             // case_opened|in_for_repair|quote_received|payout_confirmation|added_to_revenue|denied
    reservation_id: v.optional(v.id("reservations")),
    duplicate_rental_invoice_id: v.optional(v.id("invoice_archive")), // retained record, excluded from claim revenue
    invoice_compensation_id: v.optional(v.id("invoice_archive")),
    renter_id: v.optional(v.id("renters")),
    renter_name: v.optional(v.string()),
    opened_from: v.optional(v.string()),       // "return_hub" | "manual"
    site_case_id: v.optional(v.string()),
    site_booking_id: v.optional(v.string()),
    site_customer_account_id: v.optional(v.string()),
    site_item_key: v.optional(v.string()),
    site_case_status: v.optional(v.union(v.literal("open"), v.literal("closed"))),
    site_case_resolution: v.optional(v.string()),
    site_case_closed_at: v.optional(v.number()),
    site_case_revision: v.optional(v.number()),
    // Items physically OUT ON REPAIR for this case — reduce effective stock
    // until the case is closed (terminal stage).
    repair_item_ids: v.optional(v.array(v.id("items"))),
  }).index("by_invoice_compensation", ["invoice_compensation_id"])
    .index("by_reservation", ["reservation_id"])
    .index("by_account", ["account_slug"])
    .index("by_claim_date", ["claim_date"])
    .index("by_site_case", ["site_case_id"]),

  // ── Conflict dismissals — per-event flags so an owner can suppress
  // a known double-booking from the banner. Keyed by a hash of item_id +
  // sorted reservation IDs, so a NEW conflict (new reservation joins or
  // any reservation cancels/reschedules) ignores the dismissal.
  conflict_dismissals: defineTable({
    conflict_key: v.string(),         // "item_id|sorted reservation_ids"
    item_id: v.id("items"),
    reservation_ids: v.array(v.string()),
    note: v.optional(v.string()),
    dismissed_at: v.number(),
  }).index("by_key", ["conflict_key"]),

  // ── Competitor listings (informational, optional) ───────────
  competitor_listings: defineTable({
    listing_id: v.string(),
    title: v.optional(v.string()),
    price_per_day: v.optional(v.number()),
    url: v.optional(v.string()),
    notes: v.optional(v.string()),
    created_at: v.number(),
  }).index("by_listing", ["listing_id"]),

  // ── Competitor Intel (additive, 2026-06-04) ───────────────────────────
  // PII-SAFE aggregates of a LIMITED sample of competitor vendors' public
  // rental history (via reviews) + current list prices. One row per distinct
  // item name, merged across all sampled vendors. NEVER stores reviewer names
  // or review text — only item/date/rating/price rollups (UK GDPR-safe; these
  // are non-personal). Written wholesale by `competitor_intel:replaceAll` from
  // the one-time ingest script; read by the dashboard widget. Not on poll path.
  competitor_intel: defineTable({
    itemName: v.string(),
    vendorIds: v.array(v.string()),        // vendor ids this item appears under
    rentalCount: v.number(),               // # reviews for the item (1 review ≈ 1 rental)
    lastRentedAt: v.string(),              // ISO — max review createdAt for the item
    avgRating: v.optional(v.number()),     // mean rating across sampled reviews (null if none had a rating)
    dailyPriceGbp: v.optional(v.number()), // matched from listings by item/slug; null if unmatched
    estRevenueGbp: v.number(),             // rentalCount × dailyPriceGbp × OWNER_SHARE (0 if unmatched)
    syncedAt: v.number(),                  // Date.now() of the ingest that wrote this row
  })
    .index("by_est_revenue", ["estRevenueGbp"])
    .index("by_rental_count", ["rentalCount"]),

  // Singleton meta for the competitor-intel sample (one logical row, key="latest").
  competitor_intel_meta: defineTable({
    key: v.string(),                       // always "latest"
    reviewsSampled: v.number(),            // total reviews pulled across vendors
    vendorsCount: v.number(),              // # vendors sampled
    itemCount: v.number(),                 // # distinct items aggregated
    totalEstRevenueGbp: v.number(),        // sum of estRevenueGbp
    totalRentalsSampled: v.number(),       // sum of rentalCount
    unmatchedPriceCount: v.number(),       // # items with no matched price (estRevenue 0)
    syncedAt: v.number(),
  }).index("by_key", ["key"]),

  // ── Historical revenue (retired accounts + damage overlay, 2022-2026) ──────
  // Source: v1 historical-revenue.ts static. v2 queries this table; no v1 ref at runtime.
  // Rows with total_revenue_gbp=0 are "damage-only" sentinels (overlay damageCosts only).
  historical_revenue: defineTable({
    month: v.string(),                    // "YYYY-MM"
    total_revenue_gbp: v.number(),        // base rental revenue across all accounts
    damage_costs_gbp: v.number(),         // insurance/damage claim payouts (additive)
    business_expenses_gbp: v.number(),    // deducted expenses (positive = expense)
    total_overall_made_gbp: v.number(),   // definitive total (0 for damage-only rows)
    // Per-account splits (v1 algorithm port — additive optional, approved 2026-05-12)
    dbcinema_revenue_gbp: v.optional(v.number()),
    leo_revenue_gbp: v.optional(v.number()),
    daniel_revenue_gbp: v.optional(v.number()),
    vertus_revenue_gbp: v.optional(v.number()),
    source: v.string(),                   // "v1-historical-static" | "v1-postgres-backfill"
    created_at: v.number(),
  }).index("by_month", ["month"]),


  // -- AI Memories (Phase B-2 scaffold; renter-bot Phase 1 seeds V1 corpus) --
  // Renter-bot Phase 1 widens scope set to include "template" (verbatim
  // texts the bot quotes directly) and "faq" (gear-specific Q&A). title
  // + priority added for richer ranking inside search_knowledge.
  memories: defineTable({
    scope: v.string(),                    // "general" | "pricing" | "operational" | "template" | "faq"
    title: v.optional(v.string()),         // human-readable label for ranking + dashboard surfaces
    content: v.string(),
    tags: v.optional(v.array(v.string())),
    priority: v.optional(v.number()),       // 1-10 (10 = absolute, e.g. DANIEL RULES)
    source: v.string(),                   // "manual" | "v1-import-pending" | "v1-port"
    created_at: v.number(),
    updated_at: v.optional(v.number()),
  }).index("by_scope", ["scope"])
    .index("by_created", ["created_at"]),

  // ── Account poller state (Phase 1 live-polling) ─────────────
  account_state: defineTable({
    account: v.string(),                          // e.g. "dbcinema" | "leo"
    lastSuccessfulPollAt: v.number(),
    lastTimestamp: v.optional(v.number()),        // cursor for differential polling if ever supported
    lastFullReconciliationAttemptAt: v.optional(v.number()),
    consecutiveFailures: v.number(),
    mode: v.union(
      v.literal("active"),                        // normal cadence
      v.literal("quiet"),                         // reduced cadence (off-peak)
      v.literal("paused"),                        // skip polling due to repeated failures
    ),
    modeChangedAt: v.number(),
    lastError: v.optional(v.string()),
  }).index("by_account", ["account"]),

  // Compact queue of reservation rows whose calendar holds need reconciliation.
  // A full reservation scan remains as a periodic repair, while normal poll and
  // time-extraction changes are handled from this small account-scoped queue.
  reservation_reconcile_dirty: defineTable({
    reservation_id: v.id("reservations"),
    account_slug: v.string(),
    version: v.number(),
  }).index("by_account_version", ["account_slug", "version"])
    .index("by_reservation", ["reservation_id"]),

  // ── Sync state (freshness tracking, Phase 1 live-data upgrade) ─
  sync_state: defineTable({
    source: v.string(),         // e.g. "hygglo_poller"
    lastRunAt: v.number(),       // ms since epoch
    lastRunSucceeded: v.boolean(),
    durationMs: v.optional(v.number()),
    rowsUpserted: v.optional(v.object({
      reservations: v.optional(v.number()),
      hygglo_messages: v.optional(v.number()),
      renters: v.optional(v.number()),
      conversations: v.optional(v.number()),
    })),
    errorMessage: v.optional(v.string()),
    kind: v.optional(v.union(v.literal("run"), v.literal("heartbeat"))),
    // Phase 31 (Wave 8 cost opt) — adaptive polling backoff. Consecutive
    // FULL poll cycles (source="hygglo_poller" only) where every account's
    // corePoll orders were confirmed skip-unchanged. Read by poll-hygglo.ts
    // to widen the EFFECTIVE poll interval on top of the human-set
    // polling_interval_ms dial; see src/lib/hygglo-poll-backoff.ts. Absent
    // on rows written before this field existed — callers default to 0.
    quietStreak: v.optional(v.number()),
  }).index("by_source", ["source"]),

  // -- Dashboard AI Chat (Phase B-1) ----
  dashboard_chat_messages: defineTable({
    thread_id: v.string(),
    role: v.string(),
    content: v.string(),
    tool_name: v.optional(v.string()),
    tool_call_id: v.optional(v.string()),
    metadata: v.optional(v.string()),
    created_at: v.number(),
  }).index('by_thread', ['thread_id'])
    .index('by_thread_and_time', ['thread_id', 'created_at']),

  // ── Materialized-view layer (Wave 3) ─────────────────────────
  // Singleton pattern: one row per `account` slug. Refreshers upsert.
  // `account = "all"` represents the cross-account aggregate.
  // Read paths: src/mastra/data/intelligence.ts, dashboard chat tools,
  // polling agent (Wave 4), renter-bot (Wave 5).
  daily_briefing: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    generatedAt: v.number(),              // unix ms of last refresh
    todayEarningsGbp: v.number(),
    activeRentalsCount: v.number(),
    pendingRequestsCount: v.number(),
    overdueReturnsCount: v.number(),
    topItemsToday: v.array(v.object({
      name: v.string(),
      gbp: v.number(),
      count: v.number(),
    })),
    summary: v.string(),                  // pre-rendered narrative
    // W2a — incremental rebuild cursor. Records the ISO date used as the
    // 90-day window cutoff at last rebuild. If today's cutoff differs, the
    // window has shifted and a full rebuild is required.
    cutoffISO: v.optional(v.string()),
  }).index("by_account", ["account"]),

  top_earners_30d: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    rows: v.array(v.object({
      itemName: v.string(),
      // Phase 1.2 (2026-05-24): NET take-home only. Legacy gross30dGbp
      // field is being migrated out — kept optional until the MV
      // refresher rewrites existing rows without it (next master.refreshSlow
      // tick). Schema can drop to non-optional after one full cron cycle.
      gross30dGbp: v.optional(v.number()),
      net30dGbp: v.number(),
      rentalCount: v.number(),
      utilizationPct: v.number(),
    })),
    // W2a — incremental rebuild cursor. Records the ISO date used as the
    // 30-day window cutoff at last rebuild. If today's cutoff differs the
    // window has shifted and a full rebuild is required.
    cutoffISO: v.optional(v.string()),
  }).index("by_account", ["account"]),

  purchase_signals: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    signals: v.array(v.object({
      itemRequested: v.string(),
      requestCount30d: v.number(),
      projectedAnnualGbp: v.number(),
      aliasOfOwned: v.union(v.string(), v.null()),
      confidence: v.union(v.literal("high"), v.literal("med"), v.literal("low")),
    })),
    topInsight: v.string(),
  }).index("by_account", ["account"]),

  churn_risk_renters: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    rows: v.array(v.object({
      renterName: v.string(),
      lastRentalDaysAgo: v.number(),
      lifetimeGbp: v.number(),
      lifetimeRentals: v.number(),
      risk: v.union(v.literal("high"), v.literal("med"), v.literal("low")),
      reason: v.string(),
    })),
  }).index("by_account", ["account"]),

  utilization_today: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    rows: v.array(v.object({
      itemName: v.string(),
      capacity: v.number(),
      rentedNow: v.number(),
      idleDays7d: v.number(),
      utilization7dPct: v.number(),
    })),
    fleetUtilizationPct: v.number(),
  }).index("by_account", ["account"]),

  // Phase 7d (2026-05-24) — wrap-and-cache the 16-card getStatsDrawerData
  // megaquery. The refresher runs the existing handler internally per
  // (accountSlug) and stores the full payload as v.any(). Dashboard
  // subscriptions read a single indexed row instead of re-running the
  // 8-collect + 16-card compute on every reservation mutation.
  // Refreshed by master.refreshFast. One row per slug; "all" represents
  // accountSlug=null and is throttled to one full rebuild every six hours.
  mv_stats_drawer: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    generatedAt: v.number(),
    payload: v.any(),                     // trimmed StatsDrawerData JSON (no fat rentals arrays — see mv_stats_drawer_rentals)
  }).index("by_account", ["account"]),

  // Throttle the expensive all-account stats rebuild independently of the
  // payload row. Failed attempts must still advance this timestamp, while
  // successful content-identical refreshes must not notify dashboard readers.
  mv_stats_drawer_refresh_state: defineTable({
    account: v.string(),
    lastAttemptAt: v.number(),
  }).index("by_account", ["account"]),

  // Pass 10b (2026-05-25) — drawer drill-down rentals split out of the
  // main mv_stats_drawer payload. The 4 rentals arrays
  // (active/ongoing/upcoming/confirmed) accounted for ~72KB of the 78KB
  // total, but are only consumed when a drawer is expanded. Splitting
  // lets the always-subscribed widgets read ~6KB while drawer detail
  // loads on-demand (frontend gates the fetch with `expandedId !== null`).
  mv_stats_drawer_rentals: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    rentals: v.any(),                     // { active, ongoing, upcoming, confirmed } arrays
  }).index("by_account", ["account"]),

  // Twice-daily official Hygglo profile response-rate snapshot. One global row
  // keeps the top dashboard card a small, cheap subscription.
  mv_channel_response_rates: defineTable({
    key: v.string(), // singleton key: "all"
    generatedAt: v.number(),
    // Legacy snapshots carried a local 30-day cohort and counts. Keep those
    // fields optional until the first official-profile refresh replaces them.
    windowDays: v.optional(v.number()),
    channels: v.array(v.object({
      slug: v.string(),
      inquiries: v.optional(v.number()),
      responses: v.optional(v.number()),
      rate: v.union(v.number(), v.null()),
      source: v.optional(v.union(v.literal("hygglo_profile"), v.literal("not_available"))),
    })),
    // Per-slug low-response-rate alert bookkeeping. Tracked SEPARATELY from
    // `channels` so a failed scrape (rate: null) can never erase what we knew —
    // deriving alert state from `channels` made one Hygglo blip look like a
    // fresh crossing. Optional: absent on snapshots written before 2026-08-20.
    alert_state: v.optional(v.array(v.object({
      slug: v.string(),
      last_known_rate: v.number(),
      last_known_at: v.number(),
      low_since: v.optional(v.number()),
      last_alert_at: v.optional(v.number()),
      last_alert_rate: v.optional(v.number()),
    }))),
  }).index("by_key", ["key"]),

  // 2026-07-07 — wrap-and-cache getInsights (AI Investment Insights). The live
  // query scanned up to a full year of fat reservation docs on every reactive
  // re-run (poller writes every 5 min × every open tab) to produce ~5 static
  // analytics cards. Now refreshed once daily by master.refreshSlow; the widget
  // reads one indexed row. One row per slug; "all" = accountSlug=null.
  mv_ai_insights: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    payload: v.any(),                     // the getInsights return array (5 cards)
  }).index("by_account", ["account"]),

  // 2026-07-07 — wrap-and-cache the reply-inbox queue (getReplyQueue). The live
  // query was the single biggest Convex bandwidth drain (~399 GB/mo): it read a
  // window of conversations + an N+1 full fat-reservation read per thread +
  // loadAvailCtx's confirmed-reservations scan, and it re-ran on EVERY poller
  // write (every 5 min) × every open tab. Now a 5-min cron (skip-when-clean)
  // computes the tile list once; the widget reads a single indexed row. Reply
  // freshness is unchanged — the poller itself only runs every 5 min. One row per
  // key: "all" (availability_include_pending off) / "all:pending" (on).
  mv_reply_queue: defineTable({
    account: v.string(),                  // "all" | "all:pending"
    generatedAt: v.number(),
    tiles: v.any(),                       // full sorted getReplyQueue tile array (pre account-filter / limit)
    tiles_gzip: v.optional(v.bytes()),
    tiles_sha256: v.optional(v.string()),
    tiles_codec_version: v.optional(v.literal(1)),
  }).index("by_account", ["account"]),

  // 2026-07-09 — wrap-and-cache the DEFAULT (current-week / today) views of
  // getWeeklyCalendar + getCalendarStrip. Both are LIVE reactive queries that
  // re-scanned a ~750-row `by_start_date` window on EVERY 5-min poller write ×
  // every open dashboard tab (unbounded per-tab drain). Now a 30-min cron
  // (skip-when-clean) computes them; the widget reads one indexed row. Only the
  // current anchor is cached — `anchor` stores the weekStartDate (weekly) or
  // startDate (strip) it was built for; the reader serves the row only when the
  // requested date matches, so week-navigation + the raw-UTC chat tool fall to
  // live (never stale). One row per key: "weekly:<slug>" / "strip:<slug>",
  // slug ∈ { "all", ...accounts.slug }.
  mv_calendar: defineTable({
    key: v.string(),                      // "weekly:all" | "strip:leo" | ...
    anchor: v.string(),                   // YYYY-MM-DD the payload was computed for
    days: v.optional(v.number()),         // strip only (7); absent for weekly
    generatedAt: v.number(),
    payload: v.any(),                     // verbatim getWeeklyCalendar {days:[…]} / getCalendarStrip […]
  }).index("by_key", ["key"]),

  // Pass 9d (2026-05-25) — wrap-and-cache the getMissedAndDeniedByCategory
  // handler. The live compute reads ~40MB of reservations data (full
  // obsolete scan + completed-scope collect) on every dashboard mount to
  // produce a ~100KB aggregate. Per Convex billing, this was 56.99 GB/day
  // — the single largest cost driver. Now refreshed once daily per
  // (account, days) combo; frontend reads a 1-row indexed lookup.
  mv_missed_and_denied_by_category: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    days: v.number(),                     // 30 | 90 | 365 (or any window)
    generatedAt: v.number(),
    payload: v.any(),                     // full getMissedAndDeniedByCategory response
  }).index("by_account_days", ["account", "days"]),

  // Pass 10a (2026-05-25) — wrap-and-cache getRentalVolumeKindBreakdown.
  // Second-biggest query cost (24.27 GB + 62K calls/day pre-pass-9c).
  // Pre-computed per (account, days, kind). At ~8 kinds × 3 windows ×
  // 3 accounts = 72 rows.
  mv_rental_volume_kind_breakdown: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    days: v.number(),                     // 30 | 90 | 365
    kind: v.string(),                     // "camera_body" | "lens" | etc.
    generatedAt: v.number(),
    payload: v.any(),                     // full getRentalVolumeKindBreakdown response
  }).index("by_account_days_kind", ["account", "days", "kind"]),

  // Pass 11 (2026-05-25) — four more wrap-and-cache MVs to eliminate
  // remaining gigabyte-scale Convex bandwidth costs. All follow the same
  // pattern as 9d/10a: live handler runs once daily, frontend reads
  // single indexed MV row.
  mv_lifetime_revenue: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    payload: v.any(),                     // full getLifetimeByMonth response
  }).index("by_account", ["account"]),

  lifetime_revenue_revisions: defineTable({
    account: v.string(),
    month: v.string(),
    generatedAt: v.number(),
    before: v.object({ revenuePence: v.number(), claimsPence: v.number(), byAccountPence: v.any(), count: v.number() }),
    after: v.object({ revenuePence: v.number(), claimsPence: v.number(), byAccountPence: v.any(), count: v.number() }),
    calculationChanged: v.boolean(),
    sourceChanges: v.optional(v.array(v.object({
      kind: v.union(v.literal("rental"), v.literal("claim")), reference: v.string(), account: v.optional(v.string()),
      beforePence: v.union(v.number(), v.null()), afterPence: v.union(v.number(), v.null()),
      beforeDate: v.optional(v.string()), afterDate: v.optional(v.string()),
    }))),
  }).index("by_account_time", ["account", "generatedAt"]),

  mv_investment_scorecard: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    payload: v.any(),                     // full getInvestmentScorecard response
  }).index("by_account", ["account"]),

  mv_conversion_funnel: defineTable({
    account: v.string(),
    days: v.number(),                     // 30 | 90 | 365
    generatedAt: v.number(),
    payload: v.any(),                     // full getConversionFunnel response
  }).index("by_account_days", ["account", "days"]),

  mv_rental_volume_by_category: defineTable({
    account: v.string(),
    days: v.number(),                     // 30 | 90 | 365
    generatedAt: v.number(),
    payload: v.any(),                     // full getRentalVolumeByCategory response
  }).index("by_account_days", ["account", "days"]),

  // Pass 11h (2026-05-25) — single MV row per account holding ALL three
  // WallE-widget aggregates (active_conflicts, revenue_delta, utilization
  // _delta). Even with pass-8c's by_start_date indexed scans, each call
  // reads ~250 rich-payload rows × 3 queries × 3 widget subscribers =
  // multi-GB/day. Combine into one row keyed by (account); WallE widgets
  // read it instead of subscribing to 3 separate live queries.
  mv_walle_signals: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    activeConflicts: v.any(),             // getActiveConflicts response
    revenueDelta: v.any(),                // getRevenueDelta response
    utilizationDelta: v.any(),            // getUtilizationDelta response
  }).index("by_account", ["account"]),

  // Pass 12a (2026-05-26) — wrap-and-cache getDueReturns. Live handler does
  // by_status("confirmed").collect() = ~250 rich rows × 50KB + N+1 renter
  // lookups per call. WallESignals (in eager StatsGrid) subscribes on every
  // dashboard cold-mount, and every reservation mutation triggers a reactive
  // re-eval. Cached payload is a small renter-name + due-date array.
  mv_due_returns: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    payload: v.any(),                     // getDueReturns return array
  }).index("by_account", ["account"]),

  // Skinny presence snapshot from the last fully-successful Hygglo poll.
  // Reservation rows intentionally skip unchanged writes to control Convex
  // I/O, so last_polled_at is NOT a reliable indication that an unchanged
  // order is still in Hygglo's current bucket. One small row per account keeps
  // that ground truth without rewriting every rich reservation every 15 min.
  // The row itself is content-skipped when membership is unchanged.
  hygglo_current_order_presence: defineTable({
    account: v.string(),
    orderIds: v.array(v.string()),
    observedAt: v.number(),
  }).index("by_account", ["account"]),

  // Phase 6c (2026-05-24) — item ROI ranking, refreshed daily by
  // master.refreshSlow. Single "all" row holding the full ranking sorted by
  // annualizedROIPct desc. ItemROIPanel + chat tool + snapshot writer
  // slice from this row instead of re-running a 2y reservations.collect()
  // on every dashboard mutation.
  mv_item_roi_rankings: defineTable({
    account: v.string(),                  // "all" — ROI is global
    generatedAt: v.number(),
    rows: v.array(v.object({
      itemId: v.string(),
      name: v.string(),
      kind: v.optional(v.string()),
      qty: v.optional(v.number()),
      acquisitionCostGbp: v.union(v.number(), v.null()),
      lifetimeGrossGbp: v.number(),
      lifetimeNetGbp: v.number(),
      rentalCount: v.number(),
      monthsOwned: v.number(),
      monthlyAvgNetGbp: v.number(),
      roiPct: v.union(v.number(), v.null()),
      annualizedROIPct: v.union(v.number(), v.null()),
    })),
  }).index("by_account", ["account"]),

  // Phase 6b (2026-05-24) — earnings buckets per (account, granularity).
  // Stores 24 months of buckets so EarningsChart slices the requested window
  // server-side without re-collecting the reservations table on every
  // poller mutation. Refreshed by master.refreshFast (hourly).
  mv_earnings_by_period: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    granularity: v.string(),              // "monthly" | "weekly"
    generatedAt: v.number(),
    basisVersion: v.optional(v.number()), // Missing means the prior pickup-only basis.
    // Buckets sorted ascending by period (YYYY-MM for monthly, YYYY-Www
    // for weekly). Caller slices the tail to keep N months/weeks.
    buckets: v.array(v.object({
      period: v.string(),
      revenue: v.number(),
      bookings: v.number(),
    })),
  }).index("by_account_granularity", ["account", "granularity"]),

  // Phase 6a (2026-05-24) — denial+gap rollup, pre-aggregated per
  // (account, days) so the dashboard panel + top tile read 1 indexed row
  // instead of collecting denial_records + pricing_catalog + 30d
  // reservations on every poller mutation. Refreshed by master.refreshFast
  // (hourly). One row per (account, days) — currently {30, 90} windows.
  mv_missed_revenue: defineTable({
    account: v.string(),                  // "dbcinema" | "leo" | "all"
    days: v.number(),                     // 30 | 90
    generatedAt: v.number(),
    totalMissed: v.number(),
    denialTotal: v.number(),
    gapTotal: v.number(),
    denialLosses: v.array(v.object({
      denialId: v.string(),
      reason: v.optional(v.string()),
      itemName: v.optional(v.string()),
      estimatedValue: v.number(),
      estimatedValueGross: v.number(),
      notes: v.optional(v.string()),
      createdAt: v.number(),
    })),
    gapLosses: v.array(v.object({
      itemName: v.string(),
      rentalDays: v.number(),
      idleDays: v.number(),
      estimatedGapLoss: v.number(),
    })),
  })
    .index("by_account_days", ["account", "days"])
    .index("by_account", ["account"]),

  upcoming_returns: defineTable({
    account: v.string(),
    generatedAt: v.number(),
    rows: v.array(v.object({
      rentalId: v.id("reservations"),
      renterName: v.string(),
      items: v.array(v.string()),
      returnDate: v.string(),               // ISO date YYYY-MM-DD
      daysUntilReturn: v.number(),
      overdue: v.boolean(),
    })),
    windowDays: v.number(),                 // typically 7
  }).index("by_account", ["account"]),

  // ── Wave 4 — polling-agent audit + concurrency control ───────
  /**
   * One row per Hygglo-poll cycle. Written by the Mastra
   * `hygglo_poll` workflow as a finally-block.
   */
  polling_runs: defineTable({
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    status: v.union(v.literal("running"), v.literal("ok"), v.literal("error")),
    newRentalsCount: v.number(),
    decisionsGeneratedCount: v.number(),
    mvRefreshesTriggered: v.array(v.string()),
    affectedAccounts: v.array(v.string()),
    errorMessage: v.optional(v.string()),
  })
    .index("by_startedAt", ["startedAt"])
    .index("by_status", ["status"]),

  /**
   * Per-(MV × account) lock taken by the polling workflow before
   * triggering an MV refresh. Released on completion. Stale locks
   * older than 5 min are ignored.
   */
  mv_refresh_locks: defineTable({
    mvName: v.string(),
    account: v.string(),
    lockedAt: v.number(),
    lockedBy: v.string(),
  }).index("by_mv_account", ["mvName", "account"]),

  /**
   * 2026-07-12 cost audit — generic widget MV rows. One row per widget
   * variant, keyed `<widget>:<slug>[:extra]` (e.g. "oos:all", "sell:leo",
   * "bundles:all:90", "tax:2026", "health:dbcinema"). Payload is the exact
   * live-query return value; writes content-skip so unchanged rebuilds never
   * re-fire subscriptions. Replaces six always-live reactive dashboard
   * queries that re-ran fat reservations scans on every poller write × tab.
   */
  mv_widgets: defineTable({
    key: v.string(),
    payload: v.any(),
    generatedAt: v.number(),
  }).index("by_key", ["key"]),

  /**
   * AI rental-acceptance decisions generated by the ai-decision
   * Mastra agent. READ-ONLY against Hygglo — Daniel approves
   * separately (Wave 4.5).
   */
  ai_decision: defineTable({
    reservation_id: v.id("reservations"),
    hygglo_order_id: v.optional(v.string()),
    account_slug: v.string(),
    decision: v.union(
      v.literal("accept"),
      v.literal("decline"),
      v.literal("ask_renter"),
    ),
    confidence: v.number(),
    reasoning: v.string(),
    suggestedReply: v.string(),
    redFlags: v.array(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("expired"),
      // Wave 4.5: Daniel edited the AI's draft reply before approving.
      v.literal("approved_modified"),
      // Wave 4.5: Daniel chose decline. Distinct from `rejected`, which the
      // poller writes when re-evaluating. Both surface as 'declined' to UI.
      v.literal("declined"),
    ),
    generatedAt: v.number(),
    generatedByAgent: v.string(),
    modelId: v.optional(v.string()),
    pollingRunId: v.optional(v.id("polling_runs")),
  })
    .index("by_reservation", ["reservation_id"])
    .index("by_status", ["status"])
    .index("by_account_status", ["account_slug", "status"])
    .index("by_generatedAt", ["generatedAt"]),

  // ── Wave 4.5 — ai_decision approval audit ────────────────────
  // Every approval/decline action on an ai_decision row writes an audit entry.
  // `hygglo.attempted=false` means READ_ONLY_MODE was on; intent is recorded
  // but no side effect was sent. Lets us reconcile "intent" vs "executed".
  ai_decision_audit: defineTable({
    decisionId: v.id("ai_decision"),
    action: v.union(
      v.literal("approve"),
      v.literal("decline"),
      v.literal("approve_modified"),
    ),
    actorSource: v.string(),          // 'dashboard_chat' for now; later 'daniel_telegram'
    actedAt: v.number(),
    finalReply: v.optional(v.string()),
    hygglo: v.object({
      attempted: v.boolean(),         // false if READ_ONLY_MODE
      status: v.union(
        v.literal("sent"),
        v.literal("skipped"),
        v.literal("failed"),
      ),
      error: v.optional(v.string()),
      httpStatus: v.optional(v.number()),
    }),
  }).index("by_decisionId", ["decisionId"]),

  // ── Wave 4.7 — monthly model auto-upgrade scanner audit ──────
  // One row per scan (cron: 1st of each month at 09:23 UTC). Records the
  // currently pinned chat model, the full Grok model list returned by xAI,
  // and the scanner's recommendation. Read by the
  // `get_model_upgrade_advisories` Mastra tool so the dashboard chat agent
  // can surface pending major-version / SKU-change advisories that
  // require human review (auto-PRs for minor bumps land directly).
  model_upgrade_scans: defineTable({
    scannedAt: v.number(),
    currentModel: v.string(),                  // e.g. "grok-4.3"
    availableModels: v.array(v.string()),
    recommendation: v.union(
      v.literal("no_change"),
      v.literal("auto_pr"),                    // newer minor version → PR opened
      v.literal("advisory"),                   // major/SKU change → human review
      v.literal("error"),
    ),
    recommendedModel: v.optional(v.string()),
    prUrl: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    dismissedAt: v.optional(v.number()),       // operator marks an advisory as handled
  }).index("by_scannedAt", ["scannedAt"]),

  // ── Dashboard Layout (per-user widget visibility + order) ──
  // userId is a free-form string — "default" today, real user id when auth lands.
  dashboardLayouts: defineTable({
    userId: v.string(),
    panelOrder: v.array(v.string()),
    hiddenPanels: v.array(v.string()),
    statOrder: v.array(v.string()),
    hiddenStats: v.array(v.string()),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // ── Listing manual overrides — highest-priority tier ────────
  // Hand-curated mappings for the 1-2% of listings that consistently fool
  // both the LLM and vision pass. Keyed by title_hash so any title edit
  // automatically invalidates and falls back to LLM resolution.
  listing_overrides: defineTable({
    title_hash: v.string(),
    sample_title: v.string(),
    items: v.array(v.object({
      item_id: v.id("items"),
      item_name_canonical: v.string(),
      qty: v.number(),
    })),
    note: v.optional(v.string()),
    set_by: v.optional(v.string()),
    set_at: v.number(),
  })
    .index("by_title_hash", ["title_hash"]),

    // ── Listing resolution cache (Hygglo title → resolved/expanded items) ────
  //  Keyed by hash of titles so the LLM resolver short-circuits on identical
  //  Hygglo listings the user has already paid to resolve.
  listing_resolutions: defineTable({
    title_hash: v.string(),
    // Phase 15.1: dual-keying. Primary cache lookup is by
    // (account_slug, hygglo_listing_id) — survives Hygglo title edits.
    // title_hash retained as secondary fallback for rows lacking listing_id.
    account_slug: v.optional(v.string()),
    hygglo_listing_id: v.optional(v.string()),
    sample_title: v.string(),
    resolved_items: v.array(v.object({
      item_id: v.id("items"),
      item_name_canonical: v.string(),
      confidence: v.number(),
      qty: v.optional(v.number()),
    })),
    expanded_items: v.array(v.object({
      item_id: v.id("items"),
      item_name_canonical: v.string(),
      qty: v.number(),
      via_bundle: v.optional(v.id("bundles")),
    })),
    resolution_method: v.string(),
    hit_count: v.number(),
    last_used_at: v.number(),
    created_at: v.number(),
  })
    .index("by_title_hash", ["title_hash"])
    .index("by_account_listing", ["account_slug", "hygglo_listing_id"]),

  // ── Per-Hygglo-product short canonical name cache (2026-05-23) ───────────
  //  Hygglo per-item names are SEO blobs ("2x JBL PartyBox Club 120 Speakers
  //  | Portable Bluetooth Party Speaker Pair + Bass Boost + RGB Light Show
  //  + 2x Stands (like JBL PartyBox 310 / PartyBox 710)"). Active-rentals
  //  cards need the canonical form ("2x JBL Club 120 Speakers"). One row
  //  per (account_slug, product_id) - derived once via DeepSeek, reused
  //  for every rental that touches the listing. Re-derived when the raw
  //  title hash changes.
  listing_short_names: defineTable({
    account_slug: v.string(),
    product_id: v.number(),                     // Hygglo product_id (stable per listing)
    raw_title: v.string(),                      // last raw title we derived from
    raw_title_hash: v.string(),                 // sha-256 of raw_title (invalidation key)
    short_name: v.string(),                     // "<qty>x <brand> <model> <noun>" (<=50 chars)
    derivation_method: v.string(),              // "llm" | "manual" | "passthrough"
    derived_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_account_product", ["account_slug", "product_id"])
    .index("by_account_raw_title", ["account_slug", "raw_title"])
    .index("by_method_account_product", ["derivation_method", "account_slug", "product_id"])
    .index("by_account", ["account_slug"]),

  // ── Phase Listing-Pool: per-(account, product) info pool (2026-05-24) ────
  // Successor to listing_short_names. Source-grounded extraction of bundle
  // components with explicit source_spans + per-field manual override. One
  // row per (account_slug, product_id). See docs/listing-info-pool-plan.md
  // for the design rationale (Olivia FX3 bundle-collision bug, May 2026).
  listing_info_pool: defineTable({
    // ── Key ──
    account_slug: v.string(),
    product_id: v.number(),

    // ── Source provenance + cache-invalidation triggers ──
    source_title: v.string(),
    source_title_hash: v.string(),
    source_description: v.optional(v.string()),
    source_description_hash: v.optional(v.string()),
    // DEPRECATED 2026-05-24: vision pass removed. Optional so legacy rows
    // (written before the strip) remain valid.
    source_image_urls: v.optional(v.array(v.string())),
    source_image_phash_blob: v.optional(v.string()),
    derived_at: v.number(),
    derivation_method: v.union(
      v.literal("text"),
      v.literal("text+attrs"),
      // text+image / text+image+attrs deprecated 2026-05-24 (vision removed).
      // Kept in the union so already-persisted rows pass schema validation.
      v.literal("text+image"),
      v.literal("text+image+attrs"),
      v.literal("manual"),
      v.literal("passthrough_fallback"),
    ),

    // ── Display ──
    short_name: v.string(),
    bundle_summary: v.optional(v.string()),
    display_name: v.string(),

    // ── Equivalence (consumed by double-booking, out-of-stock, attribution) ──
    primary_item_id: v.optional(v.id("items")),
    primary_item_name_canonical: v.optional(v.string()),
    primary_item_confidence: v.number(),

    bundle_components: v.array(v.object({
      item_id: v.optional(v.id("items")),
      item_name_canonical: v.optional(v.string()),
      qty: v.number(),
      confidence: v.number(),
      source_kind: v.union(
        v.literal("primary"),
        v.literal("bundled_required"),
        v.literal("bundled_optional"),
        v.literal("comparison_reference"),
        v.literal("standard_included"),
      ),
      source_span: v.optional(v.string()),
    })),

    canonical_bundle_signature: v.string(),

    // ── Per-item attribution shares ──
    attribution_shares: v.array(v.object({
      item_id: v.optional(v.id("items")),
      item_name_canonical: v.optional(v.string()),
      share_pct: v.number(),
      weight_method: v.string(),
    })),

    // ── Confidence + review gate ──
    derivation_confidence: v.number(),
    needs_review: v.boolean(),
    review_reasons: v.array(v.string()),

    // ── Manual override (per-field; always wins over derivation) ──
    manual_override: v.optional(v.object({
      short_name: v.optional(v.string()),
      bundle_summary: v.optional(v.string()),
      bundle_components: v.optional(v.array(v.object({
        item_id: v.id("items"),
        qty: v.number(),
      }))),
      set_by: v.string(),
      set_at: v.number(),
      note: v.optional(v.string()),
    })),

    // ── Raw LLM dump for re-derivation under improved prompts ──
    llm_raw_response: v.optional(v.string()),
    llm_model_id: v.optional(v.string()),
    llm_cost_usd: v.optional(v.number()),

    updated_at: v.number(),
  })
    .index("by_account_product", ["account_slug", "product_id"])
    .index("by_canonical_bundle_signature", ["canonical_bundle_signature"])
    .index("by_primary_item", ["primary_item_id"])
    .index("by_needs_review", ["needs_review"]),


  // ── market_search 24h cache (Grok live-search results) ────────────────────
  market_search_cache: defineTable({
    query_norm: v.string(),     // lowercase trimmed query (with optional focus prefix)
    result_json: v.string(),    // serialized response
    fetched_at: v.number(),
    expires_at: v.number(),
  }).index("by_query_norm", ["query_norm"]),

  // ── Phase 12: product_id-keyed listing image bank ────────────────────────
  // Stable mapping product_id -> canonical image URL. Decouples display from
  // per-rental snapshot so historic rentals get correct photos automatically.
  // Fix once, fixes everywhere. See: /root/listing-image-bank-investigation.md
  listing_images: defineTable({
    product_id: v.number(),            // Hygglo's stable numeric product ID — PK semantics
    slug: v.optional(v.string()),       // /p/<slug> for backfill scraping later
    account_slug: v.string(),           // separate listings on same product_id across accounts
    image_url: v.string(),              // canonical photo URL
    name_at_capture: v.string(),        // listing title at time of last write — drift debugging
    source: v.union(
      v.literal("hygglo_api"),
      v.literal("hygglo_scrape"),
      v.literal("manual"),
    ),
    captured_at: v.number(),
    r2_key: v.optional(v.string()),     // optional R2 mirror (phase 12.4)
  }).index("by_product", ["product_id"])
    .index("by_account_product", ["account_slug", "product_id"])
    .index("by_slug", ["slug"]),

  // ── 2026-05-21: deterministic Hygglo product_id → item_id index ─────────
  // The LLM-based resolver (item_resolver.ts) reads listing titles and is
  // susceptible to keyword bleed from marketing copy ("Sony FX3 (same as A7s
  // III)" → spuriously resolves an A7 III). This table is the authoritative
  // override: when the poller writes a reservation whose hygglo_items[i]
  // carries a known product_id, expandedIdsOf consults this table first
  // and bypasses the LLM's choice for that position.
  //
  // Bootstrapped from history: scan reservations where hygglo_items + resolved
  // items align positionally and the same (account, product_id) consistently
  // resolves to the same item_id. Ambiguous product_ids stay unindexed and
  // fall through to the LLM with a sanity filter applied.
  //
  // source: "auto-bootstrap" | "manual" | "auto-tiebreak". manual entries
  // override auto ones; auto-tiebreak entries are derived by structural
  // sanity check (canonical name tokens must appear in the listing title
  // outside comparison parentheticals).
  hygglo_product_index: defineTable({
    account_slug: v.string(),
    product_id: v.number(),
    item_id: v.id("items"),
    source: v.union(
      v.literal("auto-bootstrap"),
      v.literal("auto-tiebreak"),
      v.literal("manual"),
    ),
    evidence_count: v.number(),
    created_at: v.number(),
    last_seen_at: v.number(),
    // Last listing title observed for this product_id — debugging only.
    sample_title: v.optional(v.string()),
  })
    .index("by_account_product", ["account_slug", "product_id"])
    .index("by_item_id", ["item_id"]),

  // Manual, audit-authoritative listing → inventory resolution. Wins over the
  // LLM's expanded/resolved cascade and the product index, so a mis-resolved or
  // unresolved Hygglo listing can be pinned to its true item composition.
  // Consumed by lib/reservations/itemUnits.ts (reservationItemUnits).
  listing_resolution_override: defineTable({
    account_slug: v.string(),
    product_id: v.number(),
    components: v.array(v.object({ item_id: v.id("items"), qty: v.number() })),
    // Exact externally created listing identity. This row is also the
    // stock/calendar mapping source of truth, so registration is not duplicated.
    stock_item_id: v.optional(v.id("items")),
    public_url: v.optional(v.string()),
    note: v.optional(v.string()),
    source: v.optional(v.string()),
    lab_catalog_revision: v.optional(v.string()),
    // Exact owner-confirmed physical contents for one prepared listing. The
    // component snapshot binds this evidence to the same kit mapping; shared
    // inventory-item compatibility notes must not leak across listings.
    owner_confirmed_kit_contents: v.optional(v.object({
      lines: v.array(v.string()),
      mapping_components: v.array(v.object({ item_id: v.id("items"), qty: v.number() })),
      source: v.string(),
      recorded_at: v.number(),
    })),
    // Pickup status is scoped to this exact account/listing and linked physical
    // mapping. Temporary reasons require an owner source and expiry in the
    // renter-bot consumer; account-area-only is the safe stable fallback.
    pickup_availability: v.optional(v.object({
      status: v.union(
        v.literal("account_area_only"),
        v.literal("currently_on_rental"),
        v.literal("in_repair"),
        v.literal("assigned_to_set"),
        v.literal("unknown"),
      ),
      customer_explanation: v.optional(v.string()),
      source: v.string(),
      source_url: v.optional(v.string()),
      verified_at: v.number(),
      valid_until: v.optional(v.number()),
      // Transient reasons must be explicitly scoped to the renter's complete
      // requested dates; a current status alone is not enough to establish a
      // future availability explanation.
      applies_start_date: v.optional(v.string()),
      applies_end_date: v.optional(v.string()),
    })),
    updated_at: v.number(),
  }).index("by_account_product", ["account_slug", "product_id"])
    .index("by_stock_item", ["stock_item_id"]),

  storefront_substitution_reviews: defineTable({
    accountSlug: v.literal("dbcinema"),
    productId: v.number(),
    active: v.boolean(),
    revision: v.number(),
    snapshotFingerprint: v.string(),
    reviewedAt: v.number(),
    rules: v.array(storedStorefrontSubstitution),
  }).index("by_account_product", ["accountSlug", "productId"])
    .index("by_account_active", ["accountSlug", "active", "productId"]),

  // ── Phase 3: marketing-listings layer (ADDITIVE — data ingest only) ──────
  // Full Hygglo catalog snapshot per account, synced read-only from the v2
  // private API (GET /v2/my/products[/{id}]) by the `catalog-sync` Trigger
  // task. This is a MARKETING layer that mirrors what is *publicly listed* on
  // Hygglo — distinct from `items` (the LOCKED master inventory) and from
  // `hygglo_product_index` (the deterministic product_id → item_id override).
  //
  // Each row is keyed by (accountSlug, productId) and is idempotently upserted.
  // `masterItemId` links back to a matched `items` row (fuzzy name/slug match);
  // when no confident match is found the row is flagged `isMarketingOnly`.
  // NOT wired into any dashboard widget yet — widget consumption is a later,
  // review-gated step. Nothing here mutates `items`, `bundles` or the poll path.
  hygglo_products: defineTable({
    accountSlug: v.string(),
    productId: v.number(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    descriptionSyncedAt: v.optional(v.number()),
    isPublished: v.optional(v.boolean()),
    valuation: v.optional(v.number()),
    minimumRentalDays: v.optional(v.number()),
    // Mirror of HyggloProductPrice[] (src/hygglo-core/types.ts). Loosely typed
    // per-field because Hygglo's catalog schema varies across API versions.
    prices: v.optional(
      v.array(
        v.object({
          id: v.optional(v.number()),
          productId: v.optional(v.number()),
          pricePerDay: v.optional(v.number()),
          days: v.optional(v.number()),
          price: v.optional(v.number()),
        }),
      ),
    ),
    // Mirror of HyggloProductImage[].
    images: v.optional(
      v.array(
        v.object({
          id: v.optional(v.number()),
          thumbnailUrl: v.optional(v.string()),
          fullSizeUrl: v.optional(v.string()),
          filename: v.optional(v.string()),
          rotation: v.optional(v.number()),
          productId: v.optional(v.number()),
        }),
      ),
    ),
    // Blocked / booked dates from the product detail endpoint. Hygglo's shape
    // here is inconsistent (strings or {from,to} objects) so kept as v.any().
    unavailableDates: v.optional(v.array(v.any())),
    // Mirror of HyggloProductListing[].
    listings: v.optional(
      v.array(
        v.object({
          id: v.optional(v.number()),
          slug: v.optional(v.string()),
          productId: v.optional(v.number()),
          publicUrl: v.optional(v.string()),
          location: v.optional(v.any()),
        }),
      ),
    ),
    publicUrl: v.optional(v.string()),
    // Resolved master-inventory link (fuzzy match). Absent ⇒ marketing-only.
    masterItemId: v.optional(v.id("items")),
    stockIdentityOverride: v.optional(v.object({itemId:v.id("items"),title:v.string(),source:v.string()})),
    isMarketingOnly: v.boolean(),
    // Owner-controlled per-listing override. Provider catalogue sync must not
    // overwrite this choice; absent means use the automatic provider match.
    isMarketingOnlyOverride: v.optional(v.boolean()),
    marketingOnlyUpdatedAt: v.optional(v.number()),
    // Source revision for the isolated Renter Bot Lab catalogue only.
    lab_catalog_revision: v.optional(v.string()),
    // Best fuzzy-match score recorded for audit/tuning (coverage ratio).
    matchScore: v.optional(v.number()),
    lastSyncedAt: v.number(),
  })
    .index("by_account_product", ["accountSlug", "productId"])
    .index("by_master_item", ["masterItemId"])
    .index("by_account", ["accountSlug"])
    .searchIndex("search_name", { searchField: "name", filterFields: ["accountSlug"] }),

  // Narrow read model for reservation → inventory allocation. The catalog
  // rows above also carry images, price tiers, availability dates and other
  // storefront data; allocation only needs these three fields. Keep this
  // projection atomically synchronized with catalog upserts so calendar,
  // availability and missed-revenue reads do not repeatedly load full catalog
  // documents. Existing rows are backfilled by the one-shot internal action.
  hygglo_product_context: defineTable({
    account_slug: v.string(),
    product_id: v.number(),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    master_item_id: v.optional(v.id("items")),
    source_last_synced_at: v.number(),
    source_product_id: v.optional(v.id("hygglo_products")),
    projection_version: v.optional(v.literal(2)),
    is_marketing_only: v.optional(v.boolean()),
    is_marketing_only_override: v.optional(v.boolean()),
    image_urls: v.optional(v.array(v.string())),
  }).index("by_account_product", ["account_slug", "product_id"]),

  // ===========================================================================
  // Ported Listings (Phase 2, Wave 0 — ADDITIVE).
  // Tracks dbcinema catalog products that are MISSING on the leo account and
  // the state of porting their listing image into R2. Purely additive: does
  // NOT touch hygglo_products, items, bundles, or the poll path.
  // ===========================================================================
  ported_listings: defineTable({
    productId: v.string(),
    accountSlug: v.string(),
    name: v.string(),
    dbImageUrl: v.string(),
    masterItemId: v.optional(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("ported"),
      v.literal("error"),
    ),
    portedR2Key: v.optional(v.string()),
    portedUrl: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_product", ["productId"])
    .index("by_status", ["status"]),

  // Single-doc gradient/style profile for the leo account (key "leo").
  ported_listings_config: defineTable({
    key: v.string(),
    gradientProfile: v.any(),
    swatches: v.array(v.string()),
    orientation: v.optional(v.string()),
    leoSampleCount: v.optional(v.number()),
    detectedAt: v.optional(v.number()),
  }).index("by_key", ["key"]),

  // ── Phase W3b: reservation_vision side table (dual-write) ────────────────
  // Mirror of reservations.resolved_items so the heavy jsonb blob can move
  // off the hot reservations row. DUAL-WRITE phase: every existing
  // db.patch({resolved_items: ...}) site also writes here via
  // upsertReservationVision. Readers prefer this table and fall back to the
  // old column when absent. NULL-ing the old column is deferred to the
  // follow-up phase once dashboards have been live on the new path for ≥7d.
  reservation_vision: defineTable({
    reservation_id: v.id("reservations"),
    resolved_items: v.optional(v.any()), // mirror of the old column's shape
    vision_processed_at: v.optional(v.number()),
    last_synced_at: v.number(),
    // Phase 3c/W3b — which tier of the 4-tier vision pipeline produced the
    // resolution(s). 1=pHash, 2=vectorIndex, 3=Gemini Flash, 4=Grok Vision.
    resolved_via_tier: v.optional(v.number()),
  })
    .index("by_reservation_id", ["reservation_id"])
    .index("by_processed_at", ["vision_processed_at"]),

  // ── Phase 16.1 B1: denial_resolver result cache ──────────────────────────
  // Mirror of listing_resolutions for denial_records.item_name -> items._id.
  // Skips the LLM when the same product name + same active-inventory set is
  // seen again. Invalidated automatically when inventory_fingerprint changes
  // (inventory add/remove).
  denial_resolutions: defineTable({
    account_slug: v.string(),
    item_name_normalised: v.string(),   // lower-case, alphanum-only
    inventory_fingerprint: v.string(),  // sha1 of sorted active item_ids
    resolved_item_id: v.optional(v.id("items")),
    resolution_confidence: v.optional(v.number()),
    hit_count: v.number(),
    created_at: v.number(),
    last_used_at: v.number(),
  }).index("by_account_normname", ["account_slug", "item_name_normalised"])
    .index("by_fingerprint", ["inventory_fingerprint"]),

  // Phase 4 — Listing Resolution
  // Stores the deterministic + AI resolution result for each Hygglo listing.
  // The resolver pipeline (catalog → photo_ref → pattern → detail_api → ai → fuzzy → manual)
  // writes one row per listing. `resolved_items` is the final answer; `candidates` carries
  // near-misses for human review. `attempted_tiers` records which tiers ran for debugging.
  listing_resolution: defineTable({
    hygglo_listing_id: v.string(),
    hygglo_account: v.string(),
    hygglo_title: v.string(),
    hygglo_description: v.optional(v.string()),
    hygglo_detail_payload: v.optional(v.any()),
    resolved_items: v.array(v.object({
      item_name: v.string(),
      qty: v.number(),
      confidence: v.number(),
      source: v.union(
        v.literal("catalog"),
        v.literal("photo_ref"),
        v.literal("pattern"),
        v.literal("detail_api"),
        v.literal("ai"),
        v.literal("fuzzy"),
        v.literal("manual"),
        v.literal("equivalence"), // EQ-A: Tier 6.5 equivalence-map fallback
      ),
      via_equivalence: v.optional(v.boolean()), // EQ-A: audit flag for Tier 6.5
    })),
    status: v.union(
      v.literal("resolved"),
      v.literal("pending_review"),
      v.literal("unresolved"),
    ),
    candidates: v.optional(v.array(v.object({
      item_name: v.string(),
      score: v.number(),
      reason: v.string(),
    }))),
    image_url: v.optional(v.string()),
    reviewed_at: v.optional(v.number()),
    reviewed_by: v.optional(v.string()),
    attempted_tiers: v.array(v.string()),
  })
    .index("by_listing_id", ["hygglo_listing_id"])
    .index("by_status", ["status"])
    .index("by_account_status", ["hygglo_account", "status"]),

  // ── Renter-bot drafts (Phase 1 — READ-ONLY through Phase 3) ──────────
  // The bot writes one draft per (thread_id, last_inbound_message_id) pair.
  // It NEVER calls Hygglo write APIs. status transitions to "sent" only
  // when Daniel manually sends from Telegram + records that fact. Phase 4
  // may flip in auto-send for opt-in intents.
  renter_bot_drafts: defineTable({
    thread_id: v.string(),
    account_slug: v.string(),
    last_inbound_message_id: v.string(),
    last_inbound_at: v.number(),
    // The renter-facing draft. Empty string when `needs_human=true`.
    draft_text: v.string(),
    original_draft: v.optional(v.string()),     // verbatim first LLM emission (string-eq edit detect)
    final_sent_text: v.optional(v.string()),     // what Daniel actually sent (if any)
    draft_intent: v.string(),                  // one of 14 V1 intents
    draft_stage: v.optional(v.string()),         // one of 7 conversation stages
    draft_confidence: v.number(),
    draft_red_flags: v.array(v.string()),
    facts_claimed: v.optional(v.array(v.object({
      kind: v.string(),                          // price | availability | date | item_included | rule
      value: v.string(),
      sourceTool: v.string(),
      sourceCallId: v.string(),
      verified: v.boolean(),
    }))),
    needs_human: v.boolean(),
    needs_human_reason: v.optional(v.string()),
    status: v.union(
      v.literal("pending"),                      // awaiting Daniel's review
      v.literal("dismissed"),                    // Daniel said no, archive
      v.literal("sent"),                          // Daniel manually sent
      v.literal("expired"),                       // newer inbound arrived, this draft stale
      v.literal("escalated"),                     // forwarded to human with red banner (filter failed 2×)
    ),
    generated_by: v.string(),                  // "renter-bot-v1"
    model_id: v.string(),                       // "deepseek/deepseek-v4-flash" etc
    generated_at: v.number(),
    cost_usd: v.optional(v.number()),
    regeneration_count: v.optional(v.number()),  // 0 | 1 | 2 (filter-driven retries)
    // Telegram audit
    telegram_chat_id: v.optional(v.string()),
    telegram_message_id: v.optional(v.string()),
    telegram_sent_at: v.optional(v.number()),
  })
    .index("by_thread", ["thread_id"])
    .index("by_thread_status", ["thread_id", "status"])
    .index("by_status", ["status"])
    .index("by_last_inbound", ["last_inbound_message_id"])
    .index("by_generated_at", ["generated_at"]),

  // ── Runtime feature flags (Phase 2 attribution cutover) ──────────────
  // Key/value boolean flags Daniel can flip instantly to switch code paths
  // (e.g. `use_new_attribution_engine`). Default OFF when row missing.
  feature_flags: defineTable({
    name: v.string(),
    enabled: v.boolean(),
    updated_at: v.number(),
    updated_by: v.string(),
  }).index("by_name", ["name"]),

  // ── Phase 5a — Weekly metrics rollup ─────────────────────────────────
  // Foundational analytics table. One row per
  //   (week_start × account_slug × granularity × (kind|item))
  // - granularity="global": one row per account per week (no kind/item)
  // - granularity="kind":   one row per account×kind×week
  // - granularity="item":   one row per account×item×week
  // Phase 5a populates: revenue (gross/attributed/net), volume (by denial
  // outcome), capacity/utilization, pricing.
  // Phase 5b will PATCH: gap detail (capacity/voluntary/marketing denied),
  // demand (unique/repeat renters, response time), co-occurrence,
  // substitution. Both phases share this table — non-overlapping fields.
  // Backfilled by convex/admin_backfill_weekly_metrics.ts. Recomputed
  // weekly by a cron at Sun 23:30 UTC (just-finished week, idempotent).
  weekly_metrics: defineTable({
    // ── Identifiers ─────────────────────────────────────────────
    week_start: v.string(),           // YYYY-MM-DD Monday
    week_end: v.string(),             // YYYY-MM-DD Sunday
    account_slug: v.string(),
    granularity: v.union(
      v.literal("global"),
      v.literal("kind"),
      v.literal("item"),
    ),
    kind: v.optional(v.string()),                  // set when granularity ∈ {kind, item}
    item_id: v.optional(v.id("items")),            // set when granularity = item
    item_name_canonical: v.optional(v.string()),   // denormalized convenience copy

    // ── REVENUE (Phase 5a) ──────────────────────────────────────
    revenue_gross_gbp: v.optional(v.number()),
    revenue_attributed_gbp: v.optional(v.number()),  // via attributeRevenue
    revenue_net_gbp: v.optional(v.number()),         // gross × 0.64 (Hygglo ~36% fees)

    // ── VOLUME (Phase 5a) ───────────────────────────────────────
    rentals_completed: v.optional(v.number()),
    rentals_requested: v.optional(v.number()),
    rentals_owner_denied: v.optional(v.number()),
    rentals_renter_cancelled: v.optional(v.number()),
    rentals_renter_ghosted: v.optional(v.number()),
    rentals_auto_cancelled: v.optional(v.number()),

    // ── CAPACITY / UTILIZATION (Phase 5a) ───────────────────────
    unit_days_rented: v.optional(v.number()),
    unit_days_capacity: v.optional(v.number()),
    utilization_rate: v.optional(v.number()),       // 0..1

    // ── PRICING (Phase 5a) ──────────────────────────────────────
    avg_daily_price_realized: v.optional(v.number()),
    avg_rental_duration_days: v.optional(v.number()),

    // ── GAP DETAIL (Phase 5b will populate) ─────────────────────
    capacity_denied_count: v.optional(v.number()),
    voluntary_denied_count: v.optional(v.number()),
    marketing_only_denied_count: v.optional(v.number()),
    capacity_denied_estimated_gbp: v.optional(v.number()),
    voluntary_denied_estimated_gbp: v.optional(v.number()),
    marketing_only_denied_estimated_gbp: v.optional(v.number()),
    // ── Phase 5c — "below minimum threshold" sub-bucket ─────────
    // Voluntary denials whose estimated gross < £39 (~£25 net
    // after ~36% Hygglo fees). Mutually exclusive with
    // voluntary_denied_* (moved out of voluntary bucket).
    below_minimum_threshold_denied_count: v.optional(v.number()),
    below_minimum_threshold_denied_estimated_gbp: v.optional(v.number()),

    // ── DEMAND (Phase 5b) ───────────────────────────────────────
    unique_renters: v.optional(v.number()),
    repeat_renter_count: v.optional(v.number()),
    new_renter_count: v.optional(v.number()),
    avg_response_time_minutes: v.optional(v.number()),

    // ── CO-OCCURRENCE (Phase 5b) ────────────────────────────────
    top_co_rented_canonicals: v.optional(v.array(v.string())),

    // ── SUBSTITUTION (Phase 5b) ─────────────────────────────────
    substitutes_booked_after_denial: v.optional(
      v.array(
        v.object({
          canonical_name: v.string(),
          count: v.number(),
        }),
      ),
    ),

    // ── META ────────────────────────────────────────────────────
    algorithm_version: v.string(),    // bumped when methodology changes; current = "v1"
    computed_at: v.number(),
  })
    .index("by_week_account_granularity", ["week_start", "account_slug", "granularity"])
    .index("by_week_item", ["week_start", "item_id"])
    .index("by_week_kind", ["week_start", "kind"])
    .index("by_account_week", ["account_slug", "week_start"]),

  // ── Phase 5a — Metrics backfill run log (observability) ──────────────
  // One row per backfill/cron invocation per (week × account). Lets us see
  // when a week was last recomputed, by whom, how many rows were written,
  // and any errors. Not used by the metrics math itself — purely audit.
  metrics_run_log: defineTable({
    run_id: v.string(),
    started_at: v.number(),
    finished_at: v.optional(v.number()),
    week_start: v.string(),
    account_slug: v.string(),
    rows_written: v.number(),
    errors: v.optional(v.string()),
  }).index("by_run", ["run_id"]),

  // ── Wave 4 — Poller staleness alert log + dedup ──────────────────────
  // One row each time the staleness check fires a Telegram alert. Used
  // for 60-min dedup (don't re-alert same account inside the window) and
  // for post-hoc visibility into how often the backup poller kicked in.
  poller_alerts: defineTable({
    account_slug: v.string(),
    sent_at: v.number(),
    stale_minutes: v.number(),
    auto_heal_attempted: v.boolean(),
    auto_heal_ok: v.optional(v.boolean()),
    telegram_ok: v.optional(v.boolean()),
  }).index("by_account_slug", ["account_slug"]),

  // ── Phase 3 (WallE) — per-user daily joke quota ───────────────────────
  // 2-jokes-per-day cap enforced by dashboard_chat.recordJoke. One row per
  // (user_id, day) where day is YYYY-MM-DD in UTC. count increments on
  // each joke until the cap is hit. Old rows can be pruned by a daily
  // cron; quota is per-calendar-day so no rollover logic needed.
  walle_joke_log: defineTable({
    user_id: v.string(),
    day: v.string(),                 // YYYY-MM-DD (UTC)
    count: v.number(),
    created_at: v.number(),
    updated_at: v.optional(v.number()),
  })
    .index("by_user_day", ["user_id", "day"])
    .index("by_day", ["day"]),

  // ── Vacation Mode (GLOBAL) ────────────────────────────────────────────
  // One row per vacation window. Affects ALL accounts (DB Cinema, Vertus,
  // Daniel, Leo) — intentionally NO account_slug field. Soft-cancel via
  // is_active=false so we keep an audit trail of past vacations.
  // Date strings are YYYY-MM-DD in Europe/London (inclusive end_date),
  // matching the existing reservation date columns.
  vacation_periods: defineTable({
    start_date: v.string(),                  // "YYYY-MM-DD" Europe/London
    end_date: v.string(),                    // "YYYY-MM-DD" Europe/London (inclusive)
    reason: v.optional(v.string()),          // free text, optional
    created_at: v.number(),                  // Date.now()
    created_by: v.optional(v.string()),      // "dashboard" | "telegram" | username
    is_active: v.boolean(),                  // soft-cancel flag — false to "delete"
  })
    .index("by_active_start", ["is_active", "start_date"])
    .index("by_active_end", ["is_active", "end_date"]),

  // ── Pending Vacation Confirmations (Wave 4 — Telegram inbound) ─────────
  // Transient row written when /vacation set hits CONFIRMED_CONFLICTS.
  // User must reply `/vacation force` within 5 min — handler looks up
  // the row by chat_id, calls setVacation({force:true}), deletes the row.
  pending_vacation_confirmations: defineTable({
    chat_id: v.string(),                     // Telegram chat.id as string
    start_date: v.string(),                  // YYYY-MM-DD
    end_date: v.string(),                    // YYYY-MM-DD
    reason: v.optional(v.string()),
    expires_at: v.number(),                  // Date.now() + 5*60*1000
  })
    .index("by_chat", ["chat_id"])
    .index("by_expires", ["expires_at"]),

  // ── Web Push subscriptions (2026-06-23) ───────────────────────────────
  // One row per browser/PWA push endpoint that opted in via the dashboard
  // notification bell. Keyed by endpoint (unique). Dead endpoints (410/404
  // on send) are pruned by the dispatcher.
  // Selected destination survives a dead/expired subscription. This prevents
  // a passive desktop tab taking over when the phone endpoint is pruned.
  push_registration: defineTable({
    slot: v.literal("primary"), endpoint: v.string(),
    mode: v.union(v.literal("all"), v.literal("money_only"), v.literal("my_share")),
    needs_renewal: v.boolean(), updated_at: v.number(),
    renewal_credential_hash: v.optional(v.string()), subscription_keys_hash: v.optional(v.string()),
  }).index("by_slot", ["slot"]),
  push_subscriptions: defineTable({
    endpoint: v.string(),
    p256dh: v.string(),                      // client public key (base64url)
    auth: v.string(),                        // client auth secret (base64url)
    mode: v.optional(v.union(
      v.literal("all"),
      v.literal("money_only"),
      v.literal("my_share"),                 // money, shown as Daniel's 50% cut
    )),                                      // per-device; missing = all
    user_agent: v.optional(v.string()),
    created_at: v.number(),
    last_seen_at: v.number(),
  }).index("by_endpoint", ["endpoint"]),

  // ── Notification events (2026-06-23) ──────────────────────────────────
  // One row per push-worthy event the poller detected: a newly-confirmed
  // booking ("wohoo") or a new rental request landing in the Reply Inbox.
  // `delivered_at` gates the dispatcher (send-once); `read_at` drives the
  // bell's unread badge. `url` deep-links to the chat thread.
  rental_pickup_reminders: defineTable({
    reservation_id: v.id("reservations"), pickup_at: v.optional(v.number()), due_at: v.number(),
    kind: v.optional(v.union(v.literal("pickup"), v.literal("return"))), scheduled_at: v.optional(v.number()),
    schedule_key: v.string(), active: v.boolean(), fired_schedule_key: v.optional(v.string()),
  }).index("by_reservation", ["reservation_id"]).index("by_active_due", ["active", "due_at"]),
  notification_events: defineTable({
    type: v.union(
      v.literal("booking_confirmed"),
      v.literal("new_request"),
      v.literal("renter_message"),
      v.literal("low_response_rate"),
      v.literal("human_request"),
      v.literal("booking_cancelled"),
      v.literal("email_notification"),
      v.literal("booking_update"),
      v.literal("pickup_reminder"),
      v.literal("return_reminder"),
      v.literal("rental_time_changed"),
    ),
    thread_id: v.string(),                   // hygglo_order_id → deep-link target
    event_key: v.optional(v.string()),
    source_kind: v.optional(v.string()),
    source_channel: v.optional(v.string()),
    account_slug: v.optional(v.string()),
    title: v.string(),
    body: v.string(),
    url: v.string(),                         // e.g. "/?thread=<id>&account=<slug>"
    created_at: v.number(),
    // Raw ingredients for the confirmed-booking copy (2026-08-16). `title`/`body`
    // above stay the full-amount rendering (back-compat + the fallback for rows
    // written before this field existed); these let the dispatcher and the bell
    // re-render the SAME event per device mode — notably `my_share`, which shows
    // half the owner earnings. Only populated for booking_confirmed.
    copy_data: v.optional(v.object({
      renter_name: v.optional(v.string()),
      item_name: v.optional(v.string()),
      gross: v.optional(v.number()),
      net: v.optional(v.number()),
      currency: v.optional(v.string()),
    })),
    delivered_at: v.optional(v.number()),    // set once web-push/Telegram fired
    read_at: v.optional(v.number()),         // set when operator opens the bell
    // Dispatch outcome (2026-07-03): how many web-push endpoints actually
    // accepted the payload + whether Telegram accepted. "delivered_at set but
    // push_ok 0 / telegram_ok false" = the silent-death mode where every
    // channel failed and nobody noticed (how the wohoo went missing).
    push_ok: v.optional(v.number()),
    push_eligible: v.optional(v.number()),
    push_suppressed: v.optional(v.number()),
    telegram_ok: v.optional(v.boolean()),
    telegram_eligible: v.optional(v.boolean()),
    telegram_suppressed: v.optional(v.boolean()),
    // A Telegram timeout can follow an accepted send. Keep that external-send
    // ambiguity durable so the automatic retry loop cannot duplicate it.
    telegram_send_started_at: v.optional(v.number()),
    telegram_uncertain_at: v.optional(v.number()),
    delivery_attempts: v.optional(v.number()),
    last_attempt_at: v.optional(v.number()),
    delivery_exhausted_at: v.optional(v.number()),
    // Dispatch claim (2026-08-14): set by notifications.claimPending inside a
    // single serializable mutation so two overlapping dispatchPending actions
    // cannot both pick up the same still-undelivered row and both send it.
    // Cleared by markDelivered / releaseClaims. A stale claim is re-claimed
    // unless a Telegram request had started; that case is held as uncertain.
    dispatch_claimed_at: v.optional(v.number()),
  })
    .index("by_created", ["created_at"])
    .index("by_delivered", ["delivered_at"])
    // De-dupe guard: at most one event per (thread, type) so a re-poll that
    // re-sees the same transition can't double-fire.
    .index("by_thread_type", ["thread_id", "type"])
    .index("by_event_key", ["event_key"])
    .index("by_type_created", ["type", "created_at"]),

  // ── Canned responses (Quick Reply, 2026-06-26) ───────────────────────
  // Per-account saved quick-texts (delivery text, location, bank details, …).
  // Surfaced as chips in the chat that PASTE the text into the compose box (never
  // auto-send — you edit then Send yourself), editable via the manage overlay.
  // Per-account because each account has its own pickup address / bank / tone.
  canned_responses: defineTable({
    account_slug: v.string(),
    label: v.string(),          // short name shown on the chip ("Bank")
    symbol: v.string(),         // emoji / glyph on the chip ("🏦")
    text: v.string(),           // the message body pasted into the box
    sort: v.number(),           // manual ordering
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_account", ["account_slug"]),

  // ── Renter reviews (Quick Reply, 2026-06-27) ─────────────────────────
  // Individual reviews a renter RECEIVED, fetched from Hygglo's public
  // /v2/product-reviews?vendorId=<hygglo_user_id> endpoint (text + rating +
  // author + date). Cached so the chat can show them on star-click + flag any
  // review under 4★. Refreshed on demand.
  renter_reviews: defineTable({
    renter_id: v.id("renters"),
    hygglo_review_id: v.number(),
    rating: v.optional(v.number()),
    text: v.optional(v.string()),
    author: v.optional(v.string()),
    created_at: v.optional(v.string()), // ISO from Hygglo
    fetched_at: v.number(),
  })
    .index("by_renter", ["renter_id"])
    .index("by_renter_review", ["renter_id", "hygglo_review_id"]),

  // ── Online listings cache (order-edit Add-items picker, 2026-07-03) ───────
  // Slim mirror of an account's LIVE Hygglo listings, refreshed by the Settings
  // "Rescan listings" button (convex/online_listings_actions.rescan). Feeds the
  // searchable Add-items picker in the Reply-Inbox order editor. Additive: does
  // NOT touch hygglo_products / the poll / catalog-sync.
  online_listings: defineTable({
    account_slug: v.string(),
    product_id: v.number(),
    name: v.string(),
    image: v.optional(v.string()),
    description: v.optional(v.string()),
    daily_price: v.optional(v.number()),
    is_published: v.boolean(),
    public_url: v.optional(v.string()),
    updated_at: v.number(),
    lab_catalog_revision: v.optional(v.string()),
  })
    .index("by_account", ["account_slug"])
    .index("by_account_product", ["account_slug", "product_id"]),

  // ── Draft self-improvement (2026-07-03) ─────────────────────────
  // Lessons learned when the operator sends a reply DIFFERENT from the AI draft.
  // An LLM reasons about why the owner's reply was better + distils a general,
  // reusable rule; getThreadContext injects the relevant ones into future drafts
  // so the bot drafts more like the owner over time. Operator-prunable in Settings.
  draft_lessons: defineTable({
    account_slug: v.optional(v.string()),   // undefined = applies to all accounts
    applies_when: v.string(),               // short trigger, e.g. renter asks about delivery price
    tags: v.array(v.string()),              // keywords for relevance matching
    lesson: v.string(),                     // the corrected behaviour to apply
    draft_mistake: v.optional(v.string()),  // what the draft got wrong (for the operator's view)
    weight: v.number(),                     // reinforcement count (merged duplicates bump this)
    example_sent: v.optional(v.string()),   // the owner reply that taught it
    created_at: v.number(),
    updated_at: v.number(),
  }).index("by_account", ["account_slug"]),

  // Per-account rescan marker (last run + count) for the Settings caption.
  online_listings_sync: defineTable({
    account_slug: v.string(),
    last_rescan_at: v.number(),
    count: v.number(),
  }).index("by_account", ["account_slug"]),

  // ── Apple Calendar (CalDAV / iCloud) integration ─────────────────────────
  // Single-row connection (Daniel's iCloud). Connect once with Apple ID + an
  // app-specific password; we discover the CalDAV calendar and push confirmed
  // booking pickup/return times as events (with reminders), updating/removing
  // them when bookings change.
  calendar_connection: defineTable({
    provider: v.string(),                       // "apple"
    apple_id: v.optional(v.string()),
    app_password: v.optional(v.string()),       // Apple app-specific password (sensitive)
    principal_url: v.optional(v.string()),
    calendar_home: v.optional(v.string()),
    calendar_url: v.optional(v.string()),       // chosen calendar collection href (absolute)
    calendar_name: v.optional(v.string()),
    status: v.string(),                         // "disconnected" | "connected" | "error"
    reminder_lead_min: v.optional(v.number()),  // VALARM lead minutes (default 60)
    return_reminder_lead_min: v.optional(v.number()),
    auto_sync: v.optional(v.boolean()),         // auto-push confirmed bookings
    last_error: v.optional(v.string()),
    last_sync_at: v.optional(v.number()),
    connected_at: v.optional(v.number()),
    updated_at: v.number(),
  }),

  // Account-specific iCloud targets. Calendar colors are owned by iCloud, so
  // routing a booking to its designated calendar preserves the user's color.
  calendar_account_routes: defineTable({
    account_slug: v.string(),
    calendar_name: v.string(),
    calendar_url: v.string(),
    updated_at: v.number(),
  }).index("by_account", ["account_slug"]),

  // One row per pushed event (a booking has up to 2: pickup + return) so we can
  // update/delete them when the booking changes.
  calendar_event_links: defineTable({
    thread_id: v.string(),                      // reservation hygglo_order_id
    kind: v.string(),                           // "pickup" | "return"
    event_uid: v.string(),
    event_href: v.string(),                     // absolute href on the CalDAV server
    etag: v.optional(v.string()),
    ics_hash: v.optional(v.string()),           // skip no-op re-PUTs
    synced_at: v.number(),
  }).index("by_thread", ["thread_id"]).index("by_uid", ["event_uid"]),

  // ── Bulk listing-price change: proposals + audit (2026-08-14) ─────────────
  // Backs convex/listing_price_admin.ts. The price-write path edits LIVE Hygglo
  // listings (real money), so it is deliberately two-phase: a read-only dry run
  // freezes a proposal here, and the operator/agent must hand the returned
  // `token` back to `executePriceChange`. The action ALSO requires
  // ALLOW_LISTING_PRICE_WRITES==="true" — the token is the "which change" proof,
  // the env var is the "writes are switched on at all" gate. Neither implies
  // the other.
  //
  // A proposal is single-use: `consumed_at` is stamped BEFORE any Hygglo call so
  // a retried/duplicated invocation cannot double-apply a percentage increase.
  price_change_proposals: defineTable({
    token: v.string(),                       // opaque, generated by createPriceChangeProposal
    account_slug: v.string(),
    percent_change: v.number(),              // e.g. +10 = *1.10, -5 = *0.95
    // Frozen dry-run diff. Advisory only: executePriceChange RE-COMPUTES from
    // live cache and never trusts these numbers for the actual write. Kept so
    // the operator can see what they approved vs what was applied.
    proposed: v.array(
      v.object({
        listing_id: v.number(),
        name: v.optional(v.string()),
        old_price: v.number(),
        new_price: v.number(),
      }),
    ),
    created_at: v.number(),
    expires_at: v.number(),                  // created_at + PROPOSAL_TTL_MS
    consumed_at: v.optional(v.number()),     // set once; a consumed token is dead
    source: v.optional(v.string()),          // "walle" | "manual" | …
  })
    .index("by_token", ["token"])
    .index("by_account", ["account_slug"]),

  // One row per listing per execution attempt — success AND failure. Written
  // even when the Hygglo write throws, so a partially-applied batch is always
  // reconstructable after the fact.
  price_change_audit: defineTable({
    account_slug: v.string(),
    listing_id: v.number(),
    old_price: v.number(),
    new_price: v.number(),
    changed_at: v.number(),                  // Date.now() at write time
    source: v.string(),                      // "walle" | "manual" | …
    success: v.boolean(),
    error: v.optional(v.string()),
  })
    .index("by_account", ["account_slug"])
    .index("by_listing", ["listing_id"])
    .index("by_changed_at", ["changed_at"]),

  // ── Renter-bot test lab: persisted fixtures ───────────────────────────
  // A fixture is a seeded conversation scenario — either ported from V1's
  // scenario templates or imported read-only from a real historical Hygglo
  // order — used to replay against the REAL draft pipeline (generateDraft /
  // renter_bot.ts). This table has no relationship to any Hygglo write path.
  /**
   * SIMULATED booking state for a Renter Bot Lab session.
   *
   * Mirrors what a renter can do on Hygglo itself -- add an item, drop one,
   * move the dates -- so the bot's booking-modification behaviour, item
   * resolution and pricing can be exercised end to end without any write
   * reaching Hygglo. Rows are keyed by a `__probe__` thread id and are
   * unreachable from a real conversation by construction; the tool that
   * mutates them refuses any thread id without that prefix.
   */
  /**
   * What actually goes out together, from completed rentals. Materialised
   * because the source is ~3.7k reservations with expanded item arrays —
   * far too much to scan per draft. See convex/mv/item_pairings.ts.
   */
  mv_item_pairings: defineTable({
    item_name_canonical: v.string(),
    pairs: v.array(v.object({ with_name: v.string(), count: v.number() })),
    updated_at: v.number(),
  }).index("by_name", ["item_name_canonical"]),

  renter_bot_owner_checks: defineTable({
    thread_id: v.string(), account_slug: v.string(), source_message_id: v.string(), last_requested_message_id:v.optional(v.string()),
    source_context_key: v.string(), source_epoch: v.number(), key: v.string(),
    check: ownerCheckValidator, candidate_names:v.array(v.string()), source_question:v.string(), status: v.union(v.literal("pending"),v.literal("handled_by_owner")),
    created_at: v.number(), handled_at: v.optional(v.number()), handled_by_auth_subject:v.optional(v.string()), handling_note: v.optional(v.string()),
  }).index("by_key",["key"]).index("by_thread",["thread_id"]).index("by_last_request",["thread_id","last_requested_message_id"])
    .index("by_status",["status"]).index("by_account_status",["account_slug","status"])
    .index("by_status_thread",["status","thread_id"]).index("by_account_status_thread",["account_slug","status","thread_id"]),

  renter_bot_lab_referrals: defineTable({
    code: v.string(),
    source_thread_id: v.string(),
    account_slug: v.string(),
    created_at: v.number(),
    expires_at: v.number(),
    redeemed_by: v.optional(v.string()),
    /** Immutable tracked physical basket; absent legacy/unresolved snapshots
     * require owner review rather than silently adopting current mappings. */
    physical_items: v.optional(v.array(v.object({item_id:v.string(),name:v.string(),quantity:v.number()}))),
  }).index("by_code", ["code"]).index("by_source", ["source_thread_id"]),

  renter_bot_lab_followup_drafts: defineTable({
    thread_id:v.string(), kind:v.union(v.literal("missing_times"),v.literal("location")),
    anchor:v.number(), source_message_id:v.optional(v.string()), text:v.string(), created_at:v.number(),
  }).index("by_thread_kind",["thread_id","kind"]).index("by_thread",["thread_id"]),

  renter_bot_lab_orders: defineTable({
    thread_id: v.string(),
    account_slug: v.string(),
    items: v.array(
      v.object({
        item_id: v.optional(v.id("items")),
        product_id: v.optional(v.number()),
        name: v.string(),
        qty: v.number(),
        daily_price_gbp: v.optional(v.number()),
        pricing_basis: v.optional(v.union(v.literal("listing"), v.literal("catalog"))),
        /** Read-only source for a prepared Lab listing price; never a live order ID. */
        source_product_id: v.optional(v.number()),
        source_synced_at: v.optional(v.number()),
        source_checked_at: v.optional(v.number()),
        /**
         * Hygglo's multi-day tier table for this line's listing. Needed because
         * the rate DROPS with length (1 day £80, 3+ £66.67, 7+ £50), so
         * multiplying the 1-day rate overstates every longer booking.
         */
        price_tiers: v.optional(
          v.array(v.object({ days: v.optional(v.number()), pricePerDay: v.optional(v.number()) })),
        ),
        // "seed" = came with the scenario, "added" = the bot put it on.
        origin: v.string(),
      }),
    ),
    start_date: v.optional(v.string()),
    end_date: v.optional(v.string()),
    /** One-time, accepted travel compensation recorded only in the isolated Lab order. */
    travel_compensation_gbp: v.optional(v.number()),
    travel_compensation_applied_at: v.optional(v.number()),
    /** Append-only trail of what the bot did, for the Lab's overview panel. */
    changes: v.array(v.object({ at: v.number(), summary: v.string(), request_key: v.optional(v.string()),
      removed_item:v.optional(v.object({product_id:v.number(),qty:v.number(),identity_name:v.string(),aliases:v.array(v.string())})),
    })),
    updated_at: v.number(),
  }).index("by_thread", ["thread_id"]),

  renter_bot_fixtures: defineTable({
    name: v.string(),                          // human-readable label
    account_slug: v.string(),                  // daniel | leo | diogo
    scenario_type: v.string(),                 // e.g. "info_probe", "price_negotiation", "damage_report" — mirrors V1's 20 templates
    source: v.union(
      v.literal("v1_scenario_port"),
      v.literal("hygglo_import"),
      v.literal("manual"),
    ),
    hygglo_order_id: v.optional(v.string()),    // set when source="hygglo_import"; used to dedup re-imports
    seed_context: v.optional(v.object({
      location: v.optional(v.string()),
      items: v.optional(v.array(v.string())),
      price_gbp: v.optional(v.number()),
      dates: v.optional(v.string()), // display string, e.g. "Aug 20-22"
      start_date: v.optional(v.string()), // ISO YYYY-MM-DD, for real date-picker init
      end_date: v.optional(v.string()),   // ISO YYYY-MM-DD
    })),
    // "owner" matches Hygglo/orderToMessages semantics (what our account said) —
    // for imported fixtures this is the real historical reply, not necessarily
    // bot-generated; the harness only ever feeds the "renter" side back in.
    messages: v.array(v.object({
      role: v.union(v.literal("renter"), v.literal("owner")),
      text: v.string(),
      at: v.number(),
    })),
    description: v.optional(v.string()),        // what this fixture is meant to probe
    active: v.boolean(),                        // included in default batch runs
    created_at: v.number(),
    created_by: v.string(),                     // "import" | "v1_port" | "daniel_manual"
  })
    .index("by_account", ["account_slug"])
    .index("by_scenario_type", ["scenario_type"])
    .index("by_source", ["source"])
    .index("by_hygglo_order_id", ["hygglo_order_id"])
    .index("by_active", ["active"]),

  // ── Renter-bot test lab: harness run results ──────────────────────────
  renter_bot_lab_turns: defineTable({
    turn_id: v.string(),
    thread_id: v.string(),
    account_slug: v.string(),
    renter_message_id: v.string(),
    renter_text: v.string(),
    status: v.union(v.literal("running"), v.literal("complete"), v.literal("failed")),
    lease_token: v.string(),
    lease_started_at: v.number(),
    updated_at: v.number(),
    run_id: v.optional(v.id("renter_bot_harness_runs")),
    failure_reason: v.optional(v.string()),
  }).index("by_turn", ["turn_id"])
    .index("by_thread", ["thread_id"]),

  renter_bot_lab_catalog_snapshots: defineTable({
    snapshot_key: v.string(),
    version: v.string(),
    sync_id: v.optional(v.string()),
    sync_status: v.optional(v.union(v.literal("syncing"), v.literal("ready"), v.literal("failed"))),
    error_code: v.optional(v.string()),
    fetched_at: v.number(),
    source_receipts: v.array(v.object({ source: v.string(), fetched_at: v.number(), row_count: v.number() })),
    inventory_count: v.number(),
    listing_count: v.number(),
    eligible_listing_count: v.number(),
    blocked_listing_count: v.number(),
  }).index("by_key", ["snapshot_key"]),

  // One row per (fixture × run). Records the REAL generateDraft output for
  // that fixture plus rubric scoring. Never a live send — no relationship to
  // renter_bot_drafts or any Hygglo write path.
  renter_bot_harness_runs: defineTable({
    lab_turn_id: v.optional(v.string()),
    generation_status: v.optional(v.union(v.literal("complete"), v.literal("failed"))),
    failure_reason: v.optional(v.string()),
    candidate_text: v.optional(v.string()),
    production_guard_flags: v.optional(v.array(v.any())),
    tool_stats: v.optional(v.any()),
    token_usage: v.optional(v.object({
      prompt: v.optional(v.number()),
      cached: v.optional(v.number()),
      completion: v.optional(v.number()),
      cost: v.optional(v.number()),
    })),
    source_receipts: v.optional(v.any()),
    generation_error:v.optional(canonicalGenerationErrorValidator),
    native_quote_diagnostic:v.optional(v.string()),
    pending_owner_checks:v.optional(v.array(ownerCheckValidator)),
    draft_evidence: v.optional(draftEvidenceValidator),
    // Optional: Lab UI live/freeform sessions (triggered_by="lab_ui_manual")
    // aren't always tied to a persisted fixture.
    fixture_id: v.optional(v.id("renter_bot_fixtures")),
    session_thread_id: v.optional(v.string()),    // set for live Lab sessions instead of fixture_id
    run_batch_id: v.optional(v.string()),        // groups fixtures run together in one batch invocation
    account_slug: v.string(),
    draft_text: v.string(),
    draft_intent: v.optional(v.string()),
    draft_confidence: v.optional(v.number()),
    facts_claimed: v.optional(v.array(v.object({
      kind: v.string(),
      value: v.string(),
      sourceTool: v.string(),
      sourceCallId: v.string(),
      verified: v.boolean(),
    }))),
    model_id: v.string(),
    filter_violations: v.array(v.string()),      // names of any renter_bot_filters / supplemental checks that tripped
    rubric_results: v.array(v.object({
      category: v.string(),                      // one of Daniel's policy categories
      status: v.union(
        v.literal("pass"),
        v.literal("fail"),
        v.literal("flag"),
        v.literal("n_a"),
        v.literal("unassessed"),
      ),
      detail: v.string(),
      evidence: v.optional(v.string()),
    })),
    overall_status: v.union(
      v.literal("pass"),
      v.literal("fail"),
      v.literal("flag"),
      v.literal("incomplete"),
    ),
    triggered_by: v.union(
      v.literal("harness_batch"),
      v.literal("lab_ui_manual"),
    ),
    run_at: v.number(),
    duration_ms: v.optional(v.number()),
    cost_usd: v.optional(v.number()),
  })
    .index("by_fixture", ["fixture_id"])
    .index("by_session_thread", ["session_thread_id"])
    .index("by_lab_turn", ["lab_turn_id"])
    .index("by_run_batch", ["run_batch_id"])
    .index("by_account", ["account_slug"])
    .index("by_overall_status", ["overall_status"])
    .index("by_run_at", ["run_at"]),
});


// Full reservation documents are stored losslessly in a derived read model.
// Reuse the authoritative validators for every copied index field.
const reservationSourceFields = operationalSchema.tables.reservations.validator.fields;
const reservationReadTable = defineTable({
  source_id: v.id("reservations"), source_creation_time: v.number(), version: v.literal(1),
  valid: v.boolean(), data: v.optional(v.bytes()), packed_sha256: v.optional(v.string()), source_sha256: v.optional(v.string()),
  account_id: reservationSourceFields.account_id,
  status: reservationSourceFields.status,
  account_slug: reservationSourceFields.account_slug,
  start_date: reservationSourceFields.start_date,
  pickup_date: reservationSourceFields.pickup_date,
  hygglo_order_id: reservationSourceFields.hygglo_order_id,
  order_step: reservationSourceFields.order_step,
  awaiting_owner_action: reservationSourceFields.awaiting_owner_action,
  created_at: reservationSourceFields.created_at,
  is_obsolete: reservationSourceFields.is_obsolete,
  end_date: reservationSourceFields.end_date,
  return_date: reservationSourceFields.return_date,
}).index("by_source", ["source_id"]).index("by_source_creation_time", ["source_creation_time"])
  .index("by_account", ["account_id","source_creation_time"])
  .index("by_status", ["status","source_creation_time"])
  .index("by_account_slug", ["account_slug","source_creation_time"])
  .index("by_start_date", ["start_date","source_creation_time"])
  .index("by_pickup_date", ["pickup_date","source_creation_time"])
  .index("by_hygglo_order_id", ["hygglo_order_id","source_creation_time"])
  .index("by_order_step", ["order_step","source_creation_time"])
  .index("by_awaiting_owner_action", ["awaiting_owner_action","source_creation_time"])
  .index("by_order_step_created_at", ["order_step","created_at","source_creation_time"])
  .index("by_awaiting_owner_action_created_at", ["awaiting_owner_action","created_at","source_creation_time"])
  .index("by_is_obsolete", ["is_obsolete","source_creation_time"])
  .index("by_is_obsolete_start_date", ["is_obsolete","start_date","source_creation_time"])
  .index("by_account_status", ["account_slug","status","source_creation_time"])
  .index("by_status_start_date", ["status","start_date","source_creation_time"])
  .index("by_account_status_start_date", ["account_slug","status","start_date","source_creation_time"])
  .index("by_account_status_end_date", ["account_slug","status","end_date","source_creation_time"])
  .index("by_account_status_return_date", ["account_slug","status","return_date","source_creation_time"])
  .index("by_account_pickup_date", ["account_slug","pickup_date","source_creation_time"])
  .index("by_account_status_pickup_date", ["account_slug","status","pickup_date","start_date","source_creation_time"])
  .index("by_status_pickup_date", ["status","pickup_date","start_date","source_creation_time"])
  .index("by_status_return_date", ["status","return_date","source_creation_time"])
  .index("by_status_return_end_date", ["status","return_date","end_date","source_creation_time"])
  .index("by_status_end_date", ["status","end_date","source_creation_time"])
  .index("by_status_order_step_end_date", ["status","order_step","end_date","source_creation_time"])
  .index("by_account_start", ["account_slug","start_date","source_creation_time"])
  .index("by_account_end", ["account_slug","end_date","source_creation_time"])
  .index("by_account_order_step", ["account_slug","order_step","source_creation_time"])
  .index("by_account_order_step_start", ["account_slug","order_step","start_date","source_creation_time"])
  .index("by_account_obsolete_end", ["account_slug","is_obsolete","end_date","source_creation_time"])
  .index("by_account_obsolete_return", ["account_slug","is_obsolete","return_date","source_creation_time"])
  .index("by_account_obsolete_start", ["account_slug","is_obsolete","start_date","source_creation_time"]);

// Keep identical validated lifecycle facts in a physically separate test table.
// Production stock, calendars, revenue and return workflows only read reservations.
export default defineSchema({
  product_read_records: defineTable({ source_id: v.id("hygglo_products"), source_creation_time: v.number(), accountSlug: v.string(), version: v.literal(1), valid: v.boolean(), data: v.optional(v.bytes()), packed_sha256: v.optional(v.string()), source_sha256: v.string() })
    .index("by_source", ["source_id"]).index("by_source_creation_time", ["source_creation_time"]).index("by_account", ["accountSlug", "source_creation_time"]),
  product_read_gate: defineTable({ key: v.literal("full:v1"), version: v.literal(1), enabled: v.boolean(), ready: v.boolean(), accounts: v.optional(v.array(v.object({ accountSlug: v.string(), count: v.number() }))) }).index("by_key", ["key"]),
  product_read_progress: defineTable({ accounts: v.array(v.object({ accountSlug: v.string(), count: v.number() })), key: v.literal("full:v1"), revision: v.number(), stage: v.union(v.literal("backfill"), v.literal("prune"), v.literal("audit"), v.literal("prepared")), cursor: v.union(v.string(), v.null()), audited_revision: v.optional(v.number()), audited_count: v.number(), audited_fallback_count: v.number(), copied_count: v.number(), pruned_count: v.number() }).index("by_key", ["key"]),
  reservation_read_records: reservationReadTable,
  reservation_order_presence: defineTable({ source_id: v.id("reservations"), hygglo_order_id: operationalSchema.tables.reservations.validator.fields.hygglo_order_id,
    activity_version: v.optional(v.literal(1)), latest_activity: operationalSchema.tables.reservations.validator.fields.latest_activity,
    order_step: operationalSchema.tables.reservations.validator.fields.order_step, paid: operationalSchema.tables.reservations.validator.fields.paid,
    platform_booking_confirmed: operationalSchema.tables.reservations.validator.fields.platform_booking_confirmed })
    .index("by_source", ["source_id"]).index("by_order", ["hygglo_order_id"]),
  // Runtime gates stay stable during normal writes; migration/revision updates
  // must not invalidate every reservation query.
  reservation_read_gate: defineTable({key:v.literal("full:v1"),version:v.literal(1),enabled:v.boolean(),ready:v.boolean(),activity_enabled:v.optional(v.boolean())}).index("by_key",["key"]),
  reservation_read_progress: defineTable({key:v.literal("full:v1"),revision:v.number(),stage:v.union(v.literal("backfill"),v.literal("prune"),v.literal("prunePresence"),v.literal("audit"),v.literal("prepared")),cursor:v.union(v.string(),v.null()),audited_revision:v.optional(v.number()),audited_count:v.number(),audited_fallback_count:v.number(),copied_count:v.number(),pruned_count:v.number(),activity_stage:v.optional(v.union(v.literal("backfill"),v.literal("prune"),v.literal("prepared"))),activity_cursor:v.optional(v.union(v.string(),v.null()))}).index("by_key",["key"]),
  quick_reply_swaps: defineTable({thread_id:v.string(),request_id:v.string(),snapshot:v.string(),state:v.union(v.literal("running"),v.literal("applied"),v.literal("failed"),v.literal("attention")),at:v.number()}).index("by_thread",["thread_id"]).index("by_request",["request_id"]),
  dbcinema_shared_stock_authority_state: defineTable({key:v.literal("shared-stock:v1"),revision:v.number()}).index("by_key",["key"]),
  dbcinema_shared_stock_claims: defineTable({
    request_id:v.string(), source:v.literal("website"), operation:v.union(v.literal("acquire"),v.literal("acquirePaidBooking"),v.literal("dateStockTransfer")),
    fingerprint:v.string(), canonical_request:v.string(), status:v.union(v.literal("prepared"),v.literal("execution_started"),v.literal("released"),v.literal("converted")),
    holds_stock:v.boolean(), items:v.array(v.object({item_id:v.id("items"),start:v.number(),end:v.number(),qty:v.number()})),
    booking_id:v.optional(v.string()), booking_revision:v.optional(v.number()), execution_key:v.optional(v.string()),
    release_reason:v.optional(v.union(v.literal("withdrawn_before_execution"),v.literal("renter_declined_before_execution"),v.literal("abandoned_before_execution"),v.literal("booking_cancelled"),v.literal("booking_returned"),v.literal("date_transfer_aborted"))),
    conversion_evidence:v.optional(v.string()), created_at:v.number(), updated_at:v.number(),
  }).index("by_request_id",["request_id"]).index("by_holds_stock",["holds_stock"]).index("by_booking_id",["booking_id"])
    .index("by_booking_operation_holds_stock",["booking_id","operation","holds_stock"]),
  dbcinema_shared_stock_booking_releases: defineTable({
    booking_id:v.string(), event_id:v.string(), booking_revision:v.number(), reason:v.union(v.literal("booking_cancelled"),v.literal("booking_returned")),
    request_fingerprint:v.string(), released_claims:v.number(), created_at:v.number(),
  }).index("by_event_id",["event_id"]).index("by_booking_id",["booking_id"]),

  cron_watermarks: defineTable({
    key: v.string(),
    at: v.number(),
    polled_at: v.optional(v.number()),
    schedule_at: v.optional(v.number()),
    item_at: v.optional(v.number()),
  }).index("by_key", ["key"]),

  ...operationalSchema.tables,
  renter_bot_lab_bookings: defineTable(operationalSchema.tables.reservations.validator)
    .index("by_hygglo_order_id", ["hygglo_order_id"]),
});

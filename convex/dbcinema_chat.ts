import { v, ConvexError, type ObjectType } from "convex/values";
import {
  basketSwapSnapshot,
  websiteSwapSnapshot,
} from "./lib/quick_reply_swap";
import { action, requireOwner } from "./owner_functions";
import { websiteReturnClaimFields } from "./lib/website_return_claim_fields";
import { internal } from "./_generated/api";

type RenterTrustReview = {
  id: string;
  rating: number | null;
  text: string | null;
  author: string | null;
  created_at: string | null;
};
type LinkedRenterReviews = {
  reviews: RenterTrustReview[];
  lowCount: number;
  fetched: boolean;
  unavailable: boolean;
};
type EmailRenterTrust = {
  email: string;
  renter_identity: string | null;
  rating: number | null;
  review_count: number | null;
  display_name: string | null;
  profile_image_url: string | null;
  blacklisted: boolean;
  flagged: boolean;
};

type RemoteResult<T> = {
  status?: string;
  value?: T;
  errorMessage?: string;
  errorData?: { code?: string;approvalUrl?:string };
};
class EquipmentReviewChanged extends Error {
  constructor() {
    super(
      "The rental or equipment quote changed. Review the current kit again.",
    );
  }
}

export async function callDbCinema<T>(
  kind: "query" | "mutation" | "action",
  path: string,
  args: unknown,
): Promise<T> {
  const url = process.env.DBCINEMA_CONVEX_URL;
  const token = process.env.DBCINEMA_ADMIN_TOKEN;
  if (!url || !token) throw new Error("DB Cinema chat is not configured.");

  const response = await fetch(`${url.replace(/\/$/, "")}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      path,
      args: { ...(args as object), token },
      format: "json",
    }),
    signal: AbortSignal.timeout(path === "checkout:markReturned" ? 90_000 : path === "checkout:previewReturned" ? 45_000 : 15_000),
  });
  let result: RemoteResult<T>;
  try {
    result = (await response.json()) as RemoteResult<T>;
  } catch {
    throw new Error("DB Cinema returned an unreadable chat response.");
  }
  if (!response.ok || result.status !== "success") {
    if (result.errorData?.code === "DEPOSIT_REFUND_REVIEW"){const url=result.errorData.approvalUrl;const valid=typeof url==="string"&&/^https:\/\/dashboard\.stripe\.com\/(?:acct_[A-Za-z0-9]+\/)?settings\/approvals\/requests\/apreq_[A-Za-z0-9]+$/.test(url);throw new ConvexError({code:"DEPOSIT_REFUND_REVIEW",message:"The original deposit refund requires provider review. Resume the saved decision after review; no second refund was issued.",...(valid?{approvalUrl:url}:{})});}
    if (result.errorData?.code === "RETURN_REVIEW_STALE") throw new ConvexError({code:"RETURN_REVIEW_STALE",message:"The rental changed after review. Refresh and review the completion again."});
    if (result.errorData?.code === "EQUIPMENT_REVIEW_STALE")
      throw new EquipmentReviewChanged();
    // Keep provider details out of the browser; in particular, never echo a
    // remote validation response that could include submitted message text.
    throw new Error("DB Cinema chat is temporarily unavailable.");
  }
  return result.value as T;
}

function conversationScope(id: string) {
  if(id.startsWith("support:")) {
    const accountId=id.slice(8);
    if(!accountId || accountId.includes(":")) throw Error("Invalid support conversation.");
    return {accountId};
  }
  return {bookingId:id};
}

/** Owner-authenticated, bounded read of DB Cinema rental conversations. */
export const inbox = action({
  args: {},
  handler: async (ctx): Promise<Array<Record<string, unknown>>> => {
    await requireOwner(ctx);
    const feed = await callDbCinema<{
      authorized?: boolean;
      items?: Array<{
        _id: string;
        accountId?: string | null;
        name?: string | null;
        renterPhoto?: string | null;
        verifiedRenterEmail?: string | null;
        status?: string | null;
        idVerifyStatus?: string | null;
        verificationArchiveReady?: boolean;
        verificationUpdatedAt?: number | null;
        start?: number;
        end?: number;
        total?: number;
        items?: Array<{
          name?: string;
          qty?: number;
          heroImage?: string | null;
          stockAvailability?: {
            availableUnits?: number;
            ownedUnits?: number;
            requestedQty?: number;
            available?: boolean;
            blocked?: boolean;
          } | null;
        }>;
        escalated?: boolean;
        unreadOwner?: number;
        lastMessage?: string | null;
        lastSender?: string | null;
        lastRenterAt?: number;
        requestedGearTexts?: string[];
        searchText?: string;
        createdAt?: number;
        updatedAt?: number;
      }>;
    }>("query", "rentalChat:adminInbox", {});

    if (!feed?.authorized || !Array.isArray(feed.items)) {
      throw new Error("DB Cinema did not authorize the chat inbox.");
    }

    const recentChats = feed.items
      .filter(
        (booking) =>
          !!booking._id &&
          !!booking.accountId &&
          typeof booking.lastMessage === "string" &&
          booking.lastMessage.trim().length > 0 &&
          Number.isFinite(booking.updatedAt),
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, 100);
    const earnings = (await ctx.runQuery(
      internal.replyInbox.dbCinemaReservationEarnings,
      {
        bookingIds: recentChats.map((booking) => booking._id),
      },
    )) as Array<{
      bookingId: string;
      net_to_owner_gbp: number | null;
      gross_paid_gbp: number | null;
      currency: string;
    }>;
    const trustSummaries = (await ctx.runQuery(
      internal.replyInbox.dbCinemaRenterTrustByEmails,
      {
        emails: recentChats.flatMap((booking) =>
          booking.verifiedRenterEmail ? [booking.verifiedRenterEmail] : [],
        ),
      },
    )) as Array<{
      email: string;
      renter_identity: string | null;
      rating: number | null;
      review_count: number | null;
      blacklisted: boolean;
      flagged: boolean;
    }>;
    const imageContexts = await ctx.runQuery(
      internal.replyInbox.dbCinemaRequestedImages,
      {
        requests: recentChats.map((booking) => ({
          id: booking._id,
          items: (booking.items ?? []).map((item) => ({
            name: item.name?.trim() || "Rental item",
            qty: item.qty ?? 1,
            image_url: item.heroImage ?? null,
          })),
          texts:
            booking.requestedGearTexts ??
            (booking.lastSender === "renter"
              ? [booking.lastMessage ?? ""]
              : []),
        })),
      },
    );
    const imagesById = new Map(
      imageContexts.map((row: any) => [row.id, row.items]),
    );
    const earningsById = new Map(
      earnings.map((entry) => [entry.bookingId, entry]),
    );
    const trustByEmail = new Map(
      trustSummaries.map((entry) => [entry.email, entry]),
    );

    return recentChats.map((booking) => {
      const money = earningsById.get(booking._id);
      const trust = booking.verifiedRenterEmail
        ? trustByEmail.get(booking.verifiedRenterEmail.trim().toLowerCase())
        : undefined;
      const availabilityItems = (booking.items ?? []).map(
        (item, item_index) => {
          const stock = item.stockAvailability;
          if (!stock || typeof stock.available !== "boolean")
            return {
              item_index,
              name: item.name?.trim() || "Rental item",
              requested: item.qty ?? 1,
              total_units: 0,
              booked: 0,
              pending: 0,
              free: 0,
              available: null,
              reason: "Website stock check needs review",
            };
          const requested =
            Number.isSafeInteger(stock.requestedQty) &&
            (stock.requestedQty ?? 0) > 0
              ? stock.requestedQty!
              : Number.isSafeInteger(item.qty) && (item.qty ?? 0) > 0
                ? item.qty!
                : 1;
          const free =
            Number.isSafeInteger(stock.availableUnits) &&
            (stock.availableUnits ?? 0) >= 0
              ? stock.availableUnits!
              : 0;
          const total =
            Number.isSafeInteger(stock.ownedUnits) &&
            (stock.ownedUnits ?? 0) >= 0
              ? stock.ownedUnits!
              : 0;
          return {
            item_index,
            name: item.name?.trim() || "Rental item",
            requested,
            total_units: total,
            booked: Math.max(0, total - free),
            pending: 0,
            free,
            available: stock.available,
          };
        },
      );
      // A checked subset never proves the full basket is available.
      const completeStock =
        availabilityItems.length === (booking.items?.length ?? 0) &&
        availabilityItems.length > 0 &&
        availabilityItems.every((item) => typeof item.available === "boolean");
      const hasConflict = availabilityItems.some(
        (item) => item.available === false,
      );
      const availability = {
        status: hasConflict
          ? ("conflict" as const)
          : completeStock
            ? ("available" as const)
            : ("unknown" as const),
        include_pending: true,
        checked_at: Date.now(),
        items: availabilityItems,
        ...(!hasConflict && !completeStock
          ? { reason: "Full basket needs a stock review" }
          : {}),
      };
      return {
        booking_id: booking._id,
        source_booking_id: booking._id,
        thread_id: `dbcinema:${booking._id}`,
        source: "dbcinema_web" as const,
        account_slug: "dbcinema_web",
        renter_name: booking.name?.trim() || "DB Cinema renter",
        renter_image_url: booking.renterPhoto ?? null,
        renter_identity:
          trust?.renter_identity ?? `dbcinema:${booking.accountId}`,
        verification_status: booking.idVerifyStatus ?? "required",
        paid: [
          "confirmed",
          "active",
          "ongoing",
          "returned",
          "completed",
        ].includes(booking.status ?? ""),
        verification_started:
          [
            "processing",
            "requires_input",
            "manual_review",
            "submitted",
            "pending",
            "in_review",
            "verified",
          ].includes(booking.idVerifyStatus ?? "") &&
          !!booking.verificationUpdatedAt,
        platform_booking_confirmed:
          ["confirmed", "active", "ongoing", "returned", "completed"].includes(
            booking.status ?? "",
          ) &&
          booking.idVerifyStatus === "verified" &&
          booking.verificationArchiveReady === true,
        renter_rating: trust?.rating ?? null,
        renter_review_count: trust?.review_count ?? null,
        renter_rating_source: trust?.renter_identity
          ? ("hygglo" as const)
          : null,
        renter_blacklisted: trust?.blacklisted ?? false,
        renter_flagged: trust?.flagged ?? false,
        status: booking.status ?? "Rental",
        start_at: booking.start ?? null,
        end_at: booking.end ?? null,
        total_gbp: typeof booking.total === "number" ? booking.total : null,
        net_to_owner_gbp: money?.net_to_owner_gbp ?? null,
        estimate_earnings_gbp: money?.net_to_owner_gbp ?? null,
        gross_paid_gbp: money?.gross_paid_gbp ?? null,
        currency: money?.currency ?? "GBP",
        items: (booking.items ?? []).map((item) => ({
          name: item.name?.trim() || "Rental item",
          qty:
            Number.isSafeInteger(item.qty) && (item.qty ?? 0) > 0
              ? item.qty!
              : 1,
          image_url: item.heroImage ?? null,
        })),
        requested_items: imagesById.get(booking._id) ?? [],
        unread_owner: booking.unreadOwner ?? 0,
        last_message: booking.lastMessage!,
        last_sender: booking.lastSender ?? null,
        // The website supplies a renter-only indexed timestamp. Legacy feeds
        // may use latest activity only when the actual sender is the renter.
        last_renter_msg_at: Number.isFinite(booking.lastRenterAt)
          ? booking.lastRenterAt!
          : booking.lastSender === "renter" ? booking.updatedAt! : booking.createdAt ?? 0,
        request_created_at: booking.createdAt ?? null,
        last_activity_at: booking.updatedAt!,
        last_msg_at: booking.updatedAt!,
        preview: booking.lastMessage!,
        search_text: (
          booking.searchText ??
          (booking.requestedGearTexts ?? [booking.lastMessage ?? ""]).join(" ")
        ).slice(0, 12000),
        kind:
          booking.status === "pending_payment"
            ? ("request" as const)
            : ("message" as const),
        human_requested: !!booking.escalated && booking.lastSender !== "owner",
        is_request: booking.status === "pending_payment",
        has_reservation: booking.status !== "support",
        can_decide: false,
        can_accept: false,
        can_deny: false,
        start_date: booking.start
          ? new Date(booking.start).toISOString().slice(0, 10)
          : null,
        end_date: booking.end
          ? new Date(booking.end).toISOString().slice(0, 10)
          : null,
        return_date: booking.end
          ? new Date(booking.end).toISOString().slice(0, 10)
          : null,
        order_step: null,
        booking_status: booking.status ?? null,
        pickup_method: null,
        delivery_fee_gbp: null,
        estimate_gbp: null,
        estimate_days: null,
        availability,
        item_count: (booking.items ?? []).length,
        image_url:
          booking.items?.find((item) => item.heroImage)?.heroImage ?? null,
        has_draft: false,
        ai_draft_text: null,
        ai_draft_confidence: null,
        ai_draft_flags: null,
        location: null,
        updated_at: booking.updatedAt!,
      };
    });
  },
});

/** Owner-authenticated, bounded inbox for customer email routed through Gaffer. */
export const emailInbox = action({
  args: {},
  handler: async (ctx): Promise<Array<Record<string, unknown>>> => {
    await requireOwner(ctx);
    const feed = await callDbCinema<{
      authorized?: boolean;
      items?: Array<{
        _id: string;
        email: string;
        verifiedRenterEmail?: string | null;
        name?: string | null;
        subject: string;
        status: string;
        lastAt: number;
        lastDirection: "in" | "out";
        lastText: string;
        unreadOwner: number;
        updatedAt: number;
      }>;
    }>("query", "emailInbox:adminInbox", { limit: 100 });
    if (!feed?.authorized || !Array.isArray(feed.items)) {
      throw new Error("DB Cinema email inbox is unavailable.");
    }
    const threads = feed.items.filter((thread) =>
      !!thread._id && !!thread.email && Number.isFinite(thread.updatedAt) && !!thread.lastText?.trim(),
    );
    const verifiedEmails = threads.flatMap((thread) =>
      typeof thread.verifiedRenterEmail === "string" && thread.verifiedRenterEmail.trim()
        ? [thread.verifiedRenterEmail.trim().toLowerCase()]
        : [],
    );
    const trustSummaries: EmailRenterTrust[] = verifiedEmails.length
      ? await ctx.runQuery(internal.replyInbox.dbCinemaRenterTrustByEmails, { emails: verifiedEmails }) as EmailRenterTrust[]
      : [];
    const trustByEmail = new Map<string, (typeof trustSummaries)[number]>(trustSummaries.map((summary) => [summary.email.trim().toLowerCase(), summary]));
    return threads.map((thread) => {
      const verifiedEmail = thread.verifiedRenterEmail?.trim().toLowerCase();
      const trust = verifiedEmail ? trustByEmail.get(verifiedEmail) : undefined;
      return {
        thread_id: `dbcinema-email:${thread._id}`,
        source: "dbcinema_email" as const,
        source_booking_id: `email:${thread._id}`,
        email_thread_id: thread._id,
        email_address: thread.email,
        email_subject: thread.subject,
        account_slug: "dbcinema_web",
        renter_name: trust?.display_name?.trim() || thread.name?.trim() || thread.email.split("@")[0] || "Email customer",
        renter_image_url: trust?.profile_image_url ?? null,
        renter_identity: trust?.renter_identity ?? `email:${thread.email.toLowerCase()}`,
        renter_rating: trust?.rating ?? null,
        renter_review_count: trust?.review_count ?? null,
        renter_blacklisted: trust?.blacklisted ?? false,
        renter_flagged: trust?.flagged ?? false,
        human_requested: thread.status === "human_requested",
        status: "Email",
        start_at: null,
        end_at: null,
        total_gbp: null,
        net_to_owner_gbp: null,
        estimate_earnings_gbp: null,
        gross_paid_gbp: null,
        currency: "GBP",
        items: [],
        unread_owner: thread.unreadOwner ?? 0,
        last_message: thread.lastText,
        last_sender: thread.lastDirection === "in" ? "renter" as const : "owner" as const,
        last_renter_msg_at: thread.lastDirection === "in" ? thread.lastAt : 0,
        last_activity_at: thread.updatedAt,
        last_msg_at: thread.lastAt,
        preview: thread.lastText,
        search_text: `${thread.email} ${thread.subject} ${thread.lastText}`.slice(0, 4000),
        kind: "message" as const,
        is_request: false,
        has_reservation: false,
        can_decide: false,
        can_accept: false,
        can_deny: false,
        start_date: null,
        end_date: null,
        return_date: null,
        order_step: null,
        booking_status: null,
        pickup_method: null,
        delivery_fee_gbp: null,
        estimate_gbp: null,
        estimate_days: null,
        availability: null,
        item_count: 0,
        image_url: null,
        has_draft: false,
        ai_draft_text: null,
        ai_draft_confidence: null,
        ai_draft_flags: null,
        location: null,
        updated_at: thread.updatedAt,
      };
    });
  },
});

/** Gets renter trust reviews only through a verified, unique email match. */
export const renterReviews = action({
  args: { booking_id: v.string() },
  handler: async (ctx, { booking_id }): Promise<LinkedRenterReviews> => {
    await requireOwner(ctx);
    const identity = await callDbCinema<{
      authorized?: boolean;
      email?: string | null;
    }>("query", "rentalChat:adminRenterIdentity", { bookingId: booking_id });
    if (!identity?.authorized || !identity.email) {
      return { reviews: [], lowCount: 0, fetched: false, unavailable: true };
    }
    let details = await ctx.runQuery(
      internal.replyInbox.dbCinemaRenterTrustDetails,
      { email: identity.email },
    );
    if (!details.linked)
      return { reviews: [], lowCount: 0, fetched: false, unavailable: true };
    if (details.thread_id) {
      try {
        await ctx.runAction(internal.renter_trust.__service_resolveForThread, {
          thread_id: details.thread_id,
        });
        details = await ctx.runQuery(
          internal.replyInbox.dbCinemaRenterTrustDetails,
          { email: identity.email },
        );
      } catch {
        // Keep the owner's review panel usable with cached verified trust if the
        // upstream order detail is temporarily unavailable.
      }
    }
    return {
      reviews: details.linked ? details.reviews : [],
      lowCount: details.linked ? details.lowCount : 0,
      fetched: details.linked && details.reviews.length > 0,
      unavailable: !details.linked,
    };
  },
});

/** Fetches the selected DB Cinema rental thread without exposing its admin token. */
export const thread = action({
  args: { booking_id: v.string(), cursor: v.optional(v.union(v.string(),v.null())) },
  handler: async (ctx, { booking_id, cursor }) => {
    await requireOwner(ctx);
    if (booking_id.startsWith("email:")) {
      const threadId = booking_id.slice("email:".length);
      const page = await callDbCinema<{
        authorized?: boolean;
        thread?: { status?: string } | null;
        messages?: Array<{ _id: string; direction: "in" | "out"; text: string; at: number }>;
      }>("query", "emailInbox:adminThread", { threadId });
      if (!page?.authorized || !Array.isArray(page.messages)) {
        throw new Error("DB Cinema email history is unavailable.");
      }
      await callDbCinema("mutation", "emailInbox:markRead", { threadId });
      return {
        escalated: page.thread?.status === "human_requested",
        nextCursor: null,
        messages: page.messages.map((message) => ({
          id: message._id,
          role: message.direction === "out" ? "owner" as const : "renter" as const,
          content: message.text,
          timestamp: message.at,
        })),
      };
    }
    const page = await callDbCinema<{
      page?: Array<{ _id: string; sender: string; text: string; at: number }>;
      escalated?: boolean;
      isDone?: boolean;
      continueCursor?: string;
    }>("query", "rentalChat:messages", {
      ...conversationScope(booking_id),
      admin: true,
      paginationOpts: { numItems: 40, cursor: cursor ?? null },
    });
    if (!page || !Array.isArray(page.page))
      throw new Error("DB Cinema chat history is unavailable.");
    return {
      escalated: !!page.escalated,
      nextCursor: page.isDone === false && page.continueCursor ? page.continueCursor : null,
      messages: page.page
        .slice()
        .reverse()
        .map((message) => ({
          id: message._id,
          role:
            message.sender === "owner"
              ? ("owner" as const)
              : ("renter" as const),
          content: message.text,
          timestamp: message.at,
        })),
    };
  },
});

/** Sends through DB Cinema's own rental chat mutation so the renter sees it there. */
export const sendOwnerReply = action({
  args: { booking_id: v.string(), text: v.string() },
  handler: async (ctx, { booking_id, text }) => {
    await requireOwner(ctx);
    const body = text.trim();
    if (!body || body.length > 2000)
      throw new Error("Write a message of up to 2,000 characters.");
    if (booking_id.startsWith("email:")) {
      const result = await callDbCinema<{ ok?: boolean }>(
        "action",
        "emailInbox:sendOwnerReply",
        { threadId: booking_id.slice("email:".length), text: body },
      );
      if (!result?.ok) throw new Error("DB Cinema did not accept the email reply.");
      return { ok: true };
    }
    const result = await callDbCinema<{ ok?: boolean }>(
      "mutation",
      "rentalChat:sendOwner",
      {
        ...conversationScope(booking_id),
        text: body,
      },
    );
    if (!result?.ok) throw new Error("DB Cinema did not accept the reply.");
    return { ok: true };
  },
});

/** Grounded, unsent draft using the selected DB Cinema conversation context. */
export const draftReply = action({
  args: { booking_id: v.string() },
  handler: async (ctx, { booking_id }) => {
    await requireOwner(ctx);
    if (booking_id.startsWith("email:")) {
      const threadId = booking_id.slice("email:".length);
      const page = await callDbCinema<{
        authorized?: boolean;
        thread?: { email?: string; name?: string; subject?: string } | null;
        messages?: Array<{ direction: "in" | "out"; text: string; at: number }>;
      }>("query", "emailInbox:adminThread", { threadId });
      if (!page?.authorized || !page.thread || !Array.isArray(page.messages)) {
        throw new Error("DB Cinema email draft context is unavailable.");
      }
      const base = process.env.NOTIF_BASE_URL ?? "https://rental-manager-v2-nu.vercel.app";
      const secret = process.env.RENTER_BOT_API_SECRET;
      if (!secret) throw new Error("AI reply drafts are not configured.");
      const response = await fetch(`${base.replace(/\/$/, "")}/api/dbcinema-chat-draft`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
        body: JSON.stringify({
          renter_name: page.thread.name ?? page.thread.email?.split("@")[0],
          booking: { status: "Customer email", items: [] },
          messages: page.messages.map((message) => ({
            role: message.direction === "out" ? "owner" : "renter",
            text: message.text,
            at: message.at,
          })),
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error("AI email draft is temporarily unavailable.");
      const result = (await response.json()) as { draft?: string };
      if (typeof result.draft !== "string" || !result.draft.trim()) {
        throw new Error("AI returned an empty email reply draft.");
      }
      return { draft: result.draft.trim() };
    }
    const [feed, page] = await Promise.all([
      callDbCinema<{
        authorized?: boolean;
        items?: Array<Record<string, unknown>>;
      }>("query", "rentalChat:adminInbox", {}),
      callDbCinema<{
        page?: Array<{ sender: string; text: string; at: number }>;
      }>("query", "rentalChat:messages", {
        ...conversationScope(booking_id),
        admin: true,
        paginationOpts: { numItems: 40, cursor: null },
      }),
    ]);
    if (
      !feed?.authorized ||
      !Array.isArray(feed.items) ||
      !Array.isArray(page?.page)
    )
      throw new Error("DB Cinema draft context is unavailable.");
    const booking = feed.items.find((row) => row._id === booking_id);
    if (!booking) throw new Error("DB Cinema rental was not found.");
    const base =
      process.env.NOTIF_BASE_URL ?? "https://rental-manager-v2-nu.vercel.app";
    const secret = process.env.RENTER_BOT_API_SECRET;
    if (!secret) throw new Error("AI reply drafts are not configured.");
    const response = await fetch(
      `${base.replace(/\/$/, "")}/api/dbcinema-chat-draft`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          renter_name: booking.name,
          booking: {
            status: booking.status,
            start: booking.start,
            end: booking.end,
            items: booking.items,
          },
          messages: page.page
            .slice()
            .reverse()
            .map((message) => ({
              role: message.sender === "owner" ? "owner" : "renter",
              text: message.text,
              at: message.at,
            })),
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok)
      throw new Error("AI reply draft is temporarily unavailable.");
    const result = (await response.json()) as { draft?: string };
    if (typeof result.draft !== "string" || !result.draft.trim())
      throw new Error("AI returned an empty reply draft.");
    return { draft: result.draft.trim() };
  },
});

/** Replacement reads and explicit operator acceptance stay behind the server bridge. */
export const replacementOptions = action({
  args: { booking_id: v.string(), item_index: v.number() },
  handler: async (ctx, a) => {
    await requireOwner(ctx);
    return await callDbCinema<any>("query", "rentalReplacements:options", {
      bookingId: a.booking_id,
      lineIndex: a.item_index,
    });
  },
});
export const acceptReplacement = action({
  args: {
    booking_id: v.string(),
    replacement_id: v.string(),
    original: v.any(),
    request_id: v.string(),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, a) => {
    await requireOwner(ctx);
    if (a.dryRun) {
      const fresh = await callDbCinema<any>(
        "query",
        "rentalReplacements:options",
        { bookingId: a.booking_id, lineIndex: a.original.lineIndex },
      );
      const candidate = fresh.options.find(
        (i: any) => i.id === a.replacement_id,
      );
      if (
        !candidate?.can_apply ||
        websiteSwapSnapshot(candidate.original) !==
          websiteSwapSnapshot(a.original)
      )
        throw Error(
          "Kit or availability changed. Refresh the replacement choices.",
        );
      return { ok: true, dryRun: true };
    }
    return await callDbCinema<any>("mutation", "rentalReplacements:accept", {
      bookingId: a.booking_id,
      requestId: a.request_id,
      lineIndex: a.original.lineIndex,
      oldListingId: a.original.listingId,
      newListingId: a.replacement_id,
      qty: a.original.qty,
      start: a.original.start,
      end: a.original.end,
    });
  },
});

export const replacementBasketOptions = action({
  args: { booking_id: v.string() },
  handler: async (ctx, a): Promise<any> => {
    await requireOwner(ctx);
    const result = await callDbCinema<any>("query", "rentalReplacements:basketOptions", {
      bookingId: a.booking_id,
    });
    const withImages = (item: any) => {
      const image_urls = equipmentImages([item.image_url, ...(item.image_urls ?? [])]);
      return { ...item, image_url: image_urls[0] ?? null, image_urls };
    };
    return {
      ...result,
      originals: result.originals?.map(withImages),
      options: result.options?.map((choice: any) => ({
        ...withImages(choice),
        items: choice.items?.map(withImages),
      })),
    };
  },
});
export const acceptReplacementBasket = action({
  args: {
    booking_id: v.string(),
    replacement_id: v.string(),
    original: v.any(),
    request_id: v.string(),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, a): Promise<any> => {
    await requireOwner(ctx);
    if (a.dryRun) {
      const fresh = await callDbCinema<any>(
        "query",
        "rentalReplacements:basketOptions",
        { bookingId: a.booking_id },
      );
      const choice = fresh.options.find(
        (item: any) => item.id === a.replacement_id,
      );
      if (
        !choice?.can_apply ||
        basketSwapSnapshot(choice.original, a.replacement_id) !==
          basketSwapSnapshot(a.original, a.replacement_id)
      )
        throw Error(
          "The kit, dates or stock changed. Refresh the replacement sets.",
        );
      return { ok: true, dryRun: true };
    }
    return callDbCinema<any>("mutation", "rentalReplacements:acceptBasket", {
      bookingId: a.booking_id,
      requestId: a.request_id,
      replacementId: a.replacement_id,
      original: a.original,
    });
  },
});

function equipmentImages(values: unknown[]): string[] {
  return [
    ...new Set(
      values
        .filter(
          (url): url is string =>
            typeof url === "string" && /^(https:\/\/|\/(?!\/))/.test(url),
        )
        .map((url) =>
          url.startsWith("/")
            ? new URL(url, "https://dbcinemarentals.com").href
            : url,
        ),
    ),
  ];
}
/** Owner-only controls reuse the website's authoritative rental workflows. */
export const rentalControls = action({
  args: { booking_id: v.string() },
  handler: async (ctx, { booking_id }) => {
    await requireOwner(ctx);
    const b = await callDbCinema<any>("query", "rentalOperations:details", {
      bookingId: booking_id,
    });
    if (!b) throw Error("Rental details are unavailable.");
    return {
      status: b.status,
      total: Math.max(0,Math.round((b.total-(b.depositAmount??0))*100)/100),
      depositAmount: b.depositAmount ?? 0,
      depositKept: b.depositKept ?? 0,
      depositRefunded: b.depositRefunded ?? false,
      depositRefundAmount: b.depositRefundAmount ?? 0,
      securityPolicyVersion: b.securityPolicyVersion ?? null,
      savedCardLimit: b.savedCardLimit ?? 0,
      depositHoldAmount: b.depositHoldAmount ?? 0,
      snapshot: b.controlsSnapshot,
      canChangeDates:
        b.status === "confirmed" &&
        !b.cancellationDecision &&
        !b.returnDecision &&
        !b.activeAdditionId &&
        !b.activeExtensionId,
      canAddEquipment:
        ["pending_payment", "confirmed", "active"].includes(b.status) &&
        !b.cancellationDecision &&
        !b.returnDecision &&
        !b.activeAdditionId &&
        !b.activeExtensionId,
      canRemoveEquipment:
        b.status === "confirmed" &&
        !b.cancellationDecision &&
        !b.returnDecision &&
        !b.activeAdditionId &&
        !b.activeExtensionId &&
        (b.lineItems ?? []).length > 1,
      lines: (b.lineItems ?? []).map((l: any, index: number) => ({
        listing_id: String(l.listingId),
        line_index: index,
        image_urls: equipmentImages(l.imageSources ?? [l.heroImage]),
        name: l.title,
        qty: l.qty,
        start: l.start,
        end: l.end,
        image_url:
          equipmentImages([l.heroImage, ...(l.imageSources ?? [])])[0] ?? null,
      })),
      refunds: (b.rentalRefunds ?? []).map((r: any) => ({
        status: r.status,
        amountPence: r.amountPence ?? 0,
        id:r._id,approvalUrls:(r.refundReceipts??[]).filter((p:any)=>p.status==="awaiting_approval").map((p:any)=>p.approvalUrl).filter(Boolean),
      })),
    };
  },
});
export const previewRentalDates = action({
  args: {
    booking_id: v.string(),
    start: v.number(),
    end: v.number(),
    reason: v.string(),
    keep_agreed_price: v.boolean(),
  },
  handler: async (
    ctx,
    { booking_id, start, end, reason, keep_agreed_price },
  ) => {
    await requireOwner(ctx);
    return await callDbCinema<{
      ok: boolean;
      reason?: string;
      controlsSnapshot?: string;
      total?: number;
      depositHoldAmount?: number;
    }>("query", "rentalOperations:previewReschedule", {
      bookingId: booking_id,
      start,
      end,
      reason,
      keepAgreedPrice: keep_agreed_price,
    });
  },
});
export const applyRentalDates = action({
  args: {
    booking_id: v.string(),
    start: v.number(),
    end: v.number(),
    reason: v.string(),
    keep_agreed_price: v.boolean(),
    expected_snapshot: v.string(),
    operator_confirmed: v.boolean(),
  },
  handler: async (
    ctx,
    {
      booking_id,
      start,
      end,
      reason,
      keep_agreed_price,
      expected_snapshot,
      operator_confirmed,
    },
  ) => {
    await requireOwner(ctx);
    if (!operator_confirmed || !expected_snapshot)
      throw Error("Review and confirm the date change first.");
    await callDbCinema("mutation", "rentalOperations:reschedule", {
      bookingId: booking_id,
      start,
      end,
      reason,
      keepAgreedPrice: keep_agreed_price,
      expectedSnapshot: expected_snapshot,
    });
    return { ok: true };
  },
});
export const refundRental = action({
  args: {
    booking_id: v.string(),
    request_id: v.string(),
    amount_pence: v.number(),
    reason: v.string(),
    operator_confirmed: v.boolean(),
  },
  handler: async (
    ctx,
    { booking_id, request_id, amount_pence, reason, operator_confirmed },
  ) => {
    await requireOwner(ctx);
    if (
      !operator_confirmed ||
      !Number.isSafeInteger(amount_pence) ||
      amount_pence <= 0 ||
      reason.trim().length < 5
    )
      throw Error("Review the amount and reason before confirming.");
    return await callDbCinema<{ status: string; amount: number }>(
      "action",
      "checkout:refundRental",
      {
        bookingId: booking_id,
        requestId: request_id,
        amountPence: amount_pence,
        reason,
      },
    );
  },
});

export const rentalPriceProposals=action({args:{booking_id:v.string()},handler:async(ctx,{booking_id})=>{await requireOwner(ctx);return callDbCinema<any[]>("query","rentalPriceState:list",{bookingId:booking_id,admin:true});}});
export const previewRentalPrice=action({args:{booking_id:v.string(),new_total:v.number()},handler:async(ctx,{booking_id,new_total})=>{await requireOwner(ctx);return callDbCinema<any>("query","rentalPriceState:preview",{bookingId:booking_id,newTotal:new_total});}});
export const applyRentalPrice=action({args:{booking_id:v.string(),request_id:v.string(),new_total:v.number(),reviewed_snapshot:v.string(),direction:v.union(v.literal("increase"),v.literal("decrease")),confirmed:v.boolean()},handler:async(ctx,a)=>{
 await requireOwner(ctx);if(!a.confirmed||!a.reviewed_snapshot)throw Error("Review and confirm the price first.");
 return callDbCinema<any>(a.direction==="increase"?"mutation":"action",a.direction==="increase"?"rentalPriceState:propose":"rentalPricePayments:decrease",{bookingId:a.booking_id,requestId:a.request_id,newTotal:a.new_total,expectedSnapshot:a.reviewed_snapshot,confirmed:true});
}});
export const withdrawRentalPrice=action({args:{proposal_id:v.string(),confirmed:v.boolean()},handler:async(ctx,a)=>{await requireOwner(ctx);if(!a.confirmed)throw Error("Confirm proposal withdrawal first.");return callDbCinema<any>("action","rentalPricePayments:withdraw",{id:a.proposal_id});}});

/** These bridges only execute a change after the operator confirms the exact review. */
export const equipmentCatalog = action({
  args: { search: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const rows = await callDbCinema<
      Array<{
        listingId: string;
        title: string;
        imageSources: string[];
        daily: number;
      }>
    >("query", "rentalOperations:equipmentCatalog", args);
    return rows.map((row) => ({
      ...row,
      imageSources: equipmentImages(row.imageSources),
    }));
  },
});
export const previewEquipmentAddition = action({
  args: {
    booking_id: v.string(),
    listing_id: v.string(),
    qty: v.number(),
    reason: v.string(),
    complimentary: v.boolean(),
  },
  handler: async (ctx, { booking_id, listing_id, ...args }) => {
    await requireOwner(ctx);
    const result = await callDbCinema<any>(
      "query",
      "rentalAdditionState:preview",
      {
        bookingId: booking_id,
        listingId: listing_id,
        ...args,
      },
    );
    return {
      ...result,
      imageSources: equipmentImages(result.imageSources ?? []),
    };
  },
});
export const addEquipment = action({
  args: {
    booking_id: v.string(),
    listing_id: v.string(),
    request_id: v.string(),
    qty: v.number(),
    reason: v.string(),
    complimentary: v.boolean(),
    expected_snapshot: v.string(),
    expected_quote: v.string(),
    operator_confirmed: v.boolean(),
  },
  handler: async (
    ctx,
    {
      booking_id,
      listing_id,
      request_id,
      expected_snapshot,
      expected_quote,
      operator_confirmed,
      ...args
    },
  ) => {
    await requireOwner(ctx);
    if (!operator_confirmed || !expected_snapshot || !expected_quote)
      throw Error("Review and confirm the equipment addition first.");
    try {
      const result = await callDbCinema<{
        url: string;
        id: string;
        applied?: boolean;
        awaitingAcceptance?:boolean;
      }>("action", "rentalAdditions:start", {
        bookingId: booking_id,
        listingId: listing_id,
        requestId: request_id,
        expectedSnapshot: expected_snapshot,
        expectedQuote: expected_quote,
        ...args,
      });
      return {
        applied: !!result.applied,
        ...(result.awaitingAcceptance?{awaiting_acceptance:true}:{}),
        payment_url: result.url,
        addition_id: result.id,
      };
    } catch (e) {
      if (e instanceof EquipmentReviewChanged) return { review_required: true };
      throw e;
    }
  },
});
export const removeEquipment = action({
  args: {
    booking_id: v.string(),
    listing_id: v.string(),
    request_id: v.string(),
    line_index: v.number(),
    qty: v.number(),
    start: v.number(),
    end: v.number(),
    reason: v.string(),
    expected_snapshot: v.string(),
    operator_confirmed: v.boolean(),
  },
  handler: async (
    ctx,
    {
      booking_id,
      listing_id,
      request_id,
      line_index,
      qty,
      start,
      end,
      reason,
      expected_snapshot,
      operator_confirmed,
    },
  ) => {
    await requireOwner(ctx);
    if (!operator_confirmed || !expected_snapshot)
      throw Error("Review and confirm the equipment removal first.");
    try {
      await callDbCinema("mutation", "rentalOperations:removeItem", {
        bookingId: booking_id,
        listingId: listing_id,
        requestId: request_id,
        lineIndex: line_index,
        expectedQty: qty,
        expectedStart: start,
        expectedEnd: end,
        reason,
        expectedSnapshot: expected_snapshot,
      });
      return { ok: true };
    } catch (e) {
      if (e instanceof EquipmentReviewChanged) return { review_required: true };
      throw e;
    }
  },
});

const returnInspectionInput=v.object({key:v.string(),condition:v.union(v.literal("good"),v.literal("issue")),details:v.string(),openCase:v.boolean()});
const returnSelectionArgs={booking_id:v.string(),actual_returned_at:v.number(),damage_assessed:v.number(),deposit_kept:v.optional(v.number()),reason:v.optional(v.string()),charge_late:v.boolean(),late_waiver_reason:v.optional(v.string()),inspection:v.array(returnInspectionInput),...websiteReturnClaimFields};
function returnSelection(a:ObjectType<typeof returnSelectionArgs>){
 return {bookingId:a.booking_id,actualReturnedAt:a.actual_returned_at,damageKept:a.damage_assessed,...(a.deposit_kept!==undefined?{depositKept:a.deposit_kept}:{}),damageNote:a.reason?.trim()||undefined,chargeLate:a.charge_late,lateWaiverReason:a.late_waiver_reason?.trim()||undefined,inspection:a.inspection,
  claimBasis:a.claimBasis,claimItemKey:a.claimItemKey,claimEvidenceIds:a.claimEvidenceIds,lateClaimReason:a.lateClaimReason,sendReviewRequest:a.sendReviewRequest};
}
export const returnInspectionContext=action({args:{booking_id:v.string(),actualReturnedAt:v.optional(v.number())},handler:async(ctx,a)=>{
 await requireOwner(ctx);
 const data=await callDbCinema<any>("query","returnInspections:context",{bookingId:a.booking_id,actualReturnedAt:a.actualReturnedAt});
 return {...data,claimExecutionEnabled:process.env.ALLOW_WEBSITE_RETURN_WRITES==="true"};
}});
export const returnClaimEvidence=action({args:{booking_id:v.string()},handler:async(ctx,a)=>{await requireOwner(ctx,true);return callDbCinema<any>("query","securityChargeState:evidenceOptions",{bookingId:a.booking_id});}});
function hasWebsiteReturnClaim(a:ObjectType<typeof returnSelectionArgs>){
 return a.damage_assessed>0||(a.deposit_kept??0)>0||a.charge_late;
}
export const previewReturn=action({args:returnSelectionArgs,handler:async(ctx,a)=>{await requireOwner(ctx,hasWebsiteReturnClaim(a));return callDbCinema<any>("action","checkout:previewReturned",returnSelection(a));}});
export const completeReturn=action({args:{...returnSelectionArgs,reviewed_snapshot:v.string(),confirmed:v.boolean(),ownerClaimToken:v.optional(v.string())},handler:async(ctx,a)=>{
 if(!a.confirmed||!a.reviewed_snapshot)throw Error("Review and confirm the return decision before completion.");
 const hasClaim=hasWebsiteReturnClaim(a);
 await requireOwner(ctx,hasClaim);
 if(hasClaim&&process.env.ALLOW_WEBSITE_RETURN_WRITES!=="true")throw Error("Website claim settlement is not enabled yet.");
 const code=hasClaim?a.ownerClaimToken?.trim():undefined;
 return callDbCinema<any>("action","checkout:markReturned",{...returnSelection(a),expectedSnapshot:a.reviewed_snapshot,ownerClaimToken:code});
}});

export const resumeDepositRefund=action({args:{booking_id:v.string(),confirmed:v.boolean()},handler:async(ctx,a)=>{await requireOwner(ctx);if(!a.confirmed)throw Error("Confirm resuming the saved decision first.");return callDbCinema<any>("action","checkout:resumeDepositRefund",{bookingId:a.booking_id,confirmed:true});}});
export const retryDepositRefund=action({args:{booking_id:v.string(),refund_id:v.string(),request_id:v.string(),reviewed_snapshot:v.string(),confirmed:v.boolean()},handler:async(ctx,a)=>{await requireOwner(ctx);if(!a.confirmed||!a.reviewed_snapshot)throw Error("Review and confirm the failed refund first.");return callDbCinema<any>("action","checkout:retryDepositRefund",{bookingId:a.booking_id,refundId:a.refund_id,requestId:a.request_id,expectedSnapshot:a.reviewed_snapshot,confirmed:true});}});

export const resumeRentalRefund=action({args:{refund_id:v.string(),confirmed:v.boolean()},handler:async(ctx,a)=>{await requireOwner(ctx);if(!a.confirmed)throw Error("Confirm resuming the original refund first.");return callDbCinema<any>("action","checkout:resumeRentalRefund",{refundId:a.refund_id,confirmed:true});}});
export const resumeRentalPriceReview=action({args:{proposal_id:v.string(),confirmed:v.boolean()},handler:async(ctx,a)=>{await requireOwner(ctx);if(!a.confirmed)throw Error("Confirm resuming the original price request first.");return callDbCinema<any>("action","rentalPricePayments:resumeReview",{id:a.proposal_id,confirmed:true});}});

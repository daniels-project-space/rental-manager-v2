// @ts-nocheck
// Isolated test transport: no Convex client or external provider is constructed.
import { useCallback, useSyncExternalStore, useState } from "react";
let version = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const snapshot = () => version;
const changed = () => {
  version++;
  listeners.forEach((fn) => fn());
};
import { getFunctionName } from "convex/server";
const now = Number(sessionStorage.getItem("qa-fixture-now")??Date.now());
sessionStorage.setItem("qa-fixture-now",String(now));
const names = [
  "Marcus Lee",
  "Priya Sharma",
  "Daniel Kim",
  "Elena Rossi",
  "James Carter",
  "Marcus Lee",
];
const previews = [
  "Hi! Is this still available?",
  "Could you confirm the pickup time?",
  "Is a later time possible?",
  "Thanks! Looks good.",
  "Do you have a spare battery?",
  "Also interested in this lens.",
];
export const rows = names.map((name, i) => ({
  thread_id: "fixture-" + i,
  source: i === 1 || i === 4 ? "dbcinema_web" : "hygglo",
  source_booking_id: "fixture" + i,
  account_slug: i === 1 || i === 4 ? "dbcinema_web" : "dbcinema",
  renter_name: name,
  renter_image_url: "/face" + i + ".png",
  renter_identity: i === 5 ? "person0" : "person" + i,
  renter_rating: 4.8,
  renter_review_count: 18,
  has_reservation: true,
  paid: true,
  verification_started: true,
  platform_booking_confirmed: i === 0,
  is_request: true,
  kind: "request",
  last_sender: "renter",
  can_accept: false,
  can_deny: false,
  can_decide: false,
  renter_blacklisted: false,
  renter_flagged: false,
  booking_status: "confirmed",
  status: "confirmed",
  verification_checks: {
    identity: true,
    address: i < 2 || i === 5,
    approved: i === 0,
  },
  order_step: i === 0 ? "VERIFIED" : i === 3 ? "APPROVED" : "REQUEST",
  verification_status: i === 1 ? "submitted" : "required",
  start_date: "2026-05-" + (14 + i),
  end_date: "2026-05-" + (17 + i),
  return_date: "2026-05-" + (17 + i),
  items: [
    {
      name: [
        "Sony FX6",
        "Sigma 24-70",
        "Aputure 600d",
        "Canon RF 50mm",
        "Atomos Ninja V",
        "Sigma 35mm",
      ][i],
      qty: 1,
      image_url: "/gear" + i + ".png",
    },
  ],
  image_url: "/gear" + i + ".png",
  item_count: 1,
  estimate_earnings_gbp: [284, 196, 142, 120, 98, 120][i],
  net_to_owner_gbp: null,
  availability: {
    status: i === 3 ? "conflict" : "available",
    include_pending: false,
    items: [
      {
        item_index: 0,
        name: [
          "Sony FX6",
          "Sigma 24-70",
          "Aputure 600d",
          "Canon RF 50mm",
          "Atomos Ninja V",
          "Sigma 35mm",
        ][i],
        requested: 1,
        total_units: 1,
        booked: i === 3 ? 1 : 0,
        pending: 0,
        free: i === 3 ? 0 : 1,
        available: i !== 3,
      },
    ],
    checked_at: now,
  },
  last_renter_msg_at: now - [48, 25, 72, 123, 161, 48][i] * 60000,
  last_activity_at: now - i * 60000,
  last_msg_at: now - i * 60000,
  preview: previews[i],
  has_draft: false,
  ai_draft_text: null,
  ai_draft_confidence: null,
  ai_draft_flags: null,
  location: null,
}));
const messages = [
  {
    role: "renter",
    content: "Hi! Is this still available?",
    timestamp: now - 240000,
  },
  { role: "owner", content: "Yes, it’s available.", timestamp: now - 180000 },
  {
    role: "renter",
    content: "Great! Can you confirm the dates work?",
    timestamp: now - 120000,
  },
  {
    role: "owner",
    content: "Yep, all set. Let me know if you have any other questions!",
    timestamp: now - 60000,
  },
];
const settings = { availability_include_pending: false };
const hidden = JSON.parse(sessionStorage.getItem("qa-server-hidden")??"{}");
const canned = [
  {
    _id: "preset1",
    account_slug: "dbcinema",
    label: "Location",
    symbol: "📍",
    text: "Fixture studio location.",
  },
  {
    _id: "preset2",
    account_slug: "dbcinema",
    label: "Times",
    symbol: "🕒",
    text: "Fixture pickup time is 10 AM.",
  },
  {
    _id: "preset3",
    account_slug: "dbcinema",
    label: "Delivery info",
    symbol: "🚚",
    text: "Fixture delivery is available.",
  },
];
window.__calls = [];
window.__fixture = { rows, messages, changed };
export function useQuery(ref, args) {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  if (args === "skip") return undefined;
  const name = getFunctionName(ref);
  if (name === "replyInbox:getReplyQueue")
    return rows.filter((r) => r.source === "hygglo");
  if (name === "replyInbox:getThreadById")
    return window.__fixture.liveTiles?.[args.thread_id] ?? rows.find((r) => r.thread_id === args.thread_id);
  if(name === "quick_reply_thread_state:getForThreads") return Object.fromEntries(args.thread_ids.map(id=>[id,hidden[id]??null]));
  if (name === "settings:get") return settings;
  if (name === "hygglo:listByThread") return messages;
  if (name === "hygglo_history:state") return window.__fixture.history?.[args.thread_id] ? {ready:true,count:window.__fixture.history[args.thread_id].length,error:null}:null;
  if (name === "replyInbox:getImminentHandoffs" || name === "handoff_window:getImminentHandoffWindow") {
    const handoffs = window.__fixture.handoffCases ?? [
      {
        thread_id: rows[0].thread_id,
        renter_name: names[0],
        items: ["Sony FX6"],
        kind: "pickup",
        date: "14 May",
        time: "10:00",
        minutes_away: 24,
      },
      {
        thread_id: rows[1].thread_id,
        renter_name: names[1],
        items: ["Sigma 24-70"],
        kind: "return",
        date: "14 May",
        time: "09:00",
        minutes_away: -42,
      },
    ];
    if (name === "replyInbox:getImminentHandoffs") return handoffs;
    window.__fixture.handoffTokens ??= [];
    if (!window.__fixture.handoffTokens.includes(args.refreshToken)) window.__fixture.handoffTokens.push(args.refreshToken);
    const serverNow = Date.parse("2026-10-05T13:15:00Z") + (window.__fixture.reactiveAdvance ?? 0);
    const candidates = handoffs.map((entry) => {
      if (entry.date === "2026-10-05") return { account_slug: null, ...entry };
      const minute = 14 * 60 + 15 + entry.minutes_away;
      return { account_slug: null, ...entry, date: "2026-10-05", time: `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}` };
    });
    return { rows: candidates, serverNow, nextRequeryAt: serverNow + (window.__fixture.expiredHandoffs ? 1 : 900_000) };
  }
  if (name === "canned_responses:list")
    return canned.filter((c) => c.account_slug === args.account_slug);
  if (name === "online_listings:list")
    return [
      {
        product_id: 77,
        name: "Fixture spare battery",
        image: "/gear0.png",
        daily_price: 10,
        is_published: true,
      },
    ];
  if (
    name === "renter_reviews:get" ||
    name === "renter_reviews:getForThread" ||
    name === "renter_trust:getForThread"
  )
    return {
      reviews: [
        {
          rating: 5,
          text: "Great renter. On time and careful with the equipment.",
          author: "Studio",
          created_at: "2026-05-01",
        },
        {
          rating: 4,
          text: "Reliable renter",
          author: "Owner",
          created_at: "2 weeks ago",
        },
      ],
      lowCount: 0,
      fetched: true,
    };
  if (name === "renter_bot_lab_order:get") return null;
  return null;
}
const equipmentLines = [
  {
    listing_id: "fixture-camera",
    line_index: 0,
    name: "Sony FX6",
    qty: 1,
    start: Date.UTC(2026, 9, 14),
    end: Date.UTC(2026, 9, 17),
    image_url: "/gear0.png",
    image_urls: ["/gear0.png"],
  },
  {
    listing_id: "fixture-lens",
    line_index: 1,
    name: "Sigma 24–70",
    qty: 1,
    start: Date.UTC(2026, 9, 14),
    end: Date.UTC(2026, 9, 17),
    image_url: "/gear1.png",
    image_urls: ["/gear1.png"],
  },
];
export function useAction(ref) {
  const name = getFunctionName(ref);
  return useCallback(
    async (args) => {
      window.__calls.push({ kind: "action", name, args });
      if (name === "hygglo_history_actions:refresh") return {ok:true};
      if (name === "quick_reply_search:page") {
        if (window.__historyFailure) throw Error("Fixture history unavailable");
        if (window.__historyDelay)
          await new Promise((resolve) =>
            setTimeout(resolve, window.__historyDelay),
          );
        return {
          results: args.requests.map((request) => {
            const row = rows.find((row) => row.thread_id === request.thread_id);
            const texts = row?.history_messages ?? [];
            const offset = Number(request.cursor ?? 0);
            const page = texts.slice(offset, offset + 16);
            const remaining = request.terms.filter(
              (word) =>
                !page.some((text) => text.toLocaleLowerCase().includes(word)),
            );
            const done =
              offset + page.length >= texts.length || !remaining.length;
            return {
              thread_id: request.thread_id,
              remaining,
              done,
              cursor: done ? null : String(offset + page.length),
              scanned: page.length,
            };
          }),
        };
      }
      if (name === "dbcinema_chat:inbox")
        return rows.filter((r) => r.source === "dbcinema_web");
      if (name === "dbcinema_chat:rentalControls")
        return {
          status: "confirmed",
          total: 350,
          depositHoldAmount: 100,
          snapshot: "fixture-booking-version",
          canChangeDates: true,
          canAddEquipment: true,
          canRemoveEquipment: equipmentLines.length > 1,
          lines: equipmentLines.map((l, i) => ({ ...l, line_index: i })),
          unusedLines: [
            {
              name: "Sony FX6",
              qty: 1,
              start: Date.UTC(2026, 9, 14),
              end: Date.UTC(2026, 9, 17),
              image_url: "/gear0.png",
            },
          ],
          refunds: [],
        };
      if (name === "dbcinema_chat:equipmentCatalog")
        return [
          {
            listingId: "fixture-tripod",
            title: "Manfrotto Tripod",
            daily: 15,
            imageSources: ["/gear2.png"],
          },
        ].filter((l) =>
          l.title.toLowerCase().includes((args.search ?? "").toLowerCase()),
        );
      if (name === "dbcinema_chat:previewEquipmentAddition")
        return {
          ok: true,
          snapshot: "fixture-booking-version",
          quoteSnapshot: "fixture-equipment-quote",
          title: "Manfrotto Tripod",
          qty: args.qty,
          start: Date.UTC(2026, 9, 14),
          end: Date.UTC(2026, 9, 17),
          lineTotal: args.complimentary ? 0 : 60 * args.qty,
          securityCharge: 0,
          holdTotal: 100,
          imageSources: ["/gear2.png"],
        };
      if (name === "dbcinema_chat:addEquipment") {
        if (window.__staleEquipmentOnce) {
          window.__staleEquipmentOnce = false;
          return { review_required: true };
        }
        if (window.__failEquipmentOnce) {
          window.__failEquipmentOnce = false;
          throw Error("Fixture uncertain response");
        }
        if (!equipmentLines.some((l) => l.listing_id === args.listing_id))
          equipmentLines.push({
            ...equipmentLines[0],
            listing_id: args.listing_id,
            name: "Manfrotto Tripod",
            qty: args.qty,
            image_url: "/gear2.png",
            image_urls: ["/gear2.png"],
          });
        return {
          applied: true,
          payment_url: "",
          addition_id: "fixture-addition",
        };
      }
      if (name === "dbcinema_chat:removeEquipment") {
        equipmentLines.splice(args.line_index, 1);
        return { ok: true };
      }
      if (name === "dbcinema_chat:previewRentalDates")
        return {
          ok: true,
          controlsSnapshot: "fixture-booking-version",
          total: 350,
          depositHoldAmount: 100,
        };
      if (name === "dbcinema_chat:applyRentalDates") return { ok: true };
      if (name === "dbcinema_chat:refundRental")
        return { status: "succeeded", amount: args.amount_pence / 100 };
      if (name === "dbcinema_chat:thread") {
        const all=window.__fixture.websiteHistory;
        if(!all)return {messages,nextCursor:null};
        const ordered=[...all].sort((a,b)=>b.timestamp-a.timestamp),offset=Number(args.cursor??0),page=ordered.slice(offset,offset+40);
        return {messages:page.reverse(),nextCursor:offset+40<ordered.length?String(offset+40):null};
      }
      if (name === "dbcinema_chat:renterReviews")
        return { reviews: [], lowCount: 0, fetched: true };
      if (name === "replyInbox_actions:generateDraft" || name === "quick_reply_manual_draft:generate") {
        const draft =
          "Yes, those dates work. Pickup is available at the requested time.";
        const row = rows.find((row) => row.thread_id === args.thread_id);
        if (!row) throw Error("Unknown draft thread in fixture");
        row.ai_draft_text = draft;
        row.ai_draft_approval = {
          context_key: "fixture",
          epoch: 1,
          message_id: "fixture-msg",
        };
        changed();
        return {
          status: "ok",
          draft:
            "Yes, those dates work. Pickup is available at the requested time.",
          confidence: 0.9,
          flags: [],
        };
      }
      if (name === "dbcinema_chat:draftReply")
        return { draft: "Fixture DB Cinema contextual reply." };
      if (name === "renter_trust:profilePhotos")
        return args.thread_ids.map((thread_id) => ({
          thread_id,
          image_url: "/face0.png",
        }));
      if (name === "dbcinema_chat:sendOwnerReply") return { ok: true };
      if (
        name === "quick_reply_replacements:basketOptions" ||
        name === "dbcinema_chat:replacementBasketOptions"
      ) {
        if(window.__fixture.replacementCase)return window.__fixture.replacementCase;
        const row =
          rows.find(
            (row) =>
              row.thread_id === args.thread_id ||
              row.source_booking_id === args.booking_id,
          ) ?? rows[3];
        const originals = row.items.filter((item, index) =>
          row.availability.items.some(
            (check) =>
              check.available === false &&
              (check.item_index === index ||
                (check.item_index == null && check.name === item.name)),
          ),
        );
        return {
          originals: originals.map((item) => ({
            ...item,
            image_url: "/missing-replacement-original.png",
            image_urls: [item.image_url],
          })),
          options: ["33", "34"].map((id, index) => ({
            id,
            name: `Replacement set ${index + 1}`,
            available: true,
            original: { items: row.items, lines: originals },
            items: originals.map((item, i) => ({
              id: `${id}-${i}`,
              name:
                i === 0
                  ? index === 0
                    ? "Sony FX3 replacement"
                    : "Canon C70 replacement"
                  : "Available replacement lens",
              image_url: "/missing-replacement-choice.png",
              image_urls: [`/gear${i}.png`],
              qty: item.qty,
              replaces: item.name,
            })),
            can_apply: true,
            price_note:
              "Verified together with the retained kit. Review price before sending.",
          })),
        };
      }
      if (name === "quick_reply_replacements:draft")
        return {
          draft:
            "So sorry, the requested item is unavailable for those dates. We have a Sony FX3 instead. Would you like that?",
        };
      if (
        name === "quick_reply_replacements:acceptBasket" ||
        name === "dbcinema_chat:acceptReplacementBasket"
      ) {
        return { ok: true, dryRun: false };
      }
      if (name === "order_edit:getOrderState")
        return {
          ok: true,
          order_id: args.hygglo_order_id,
          renter_name: "Marcus Lee",
          currency: "GBP",
          dates: { start: "2026-10-14", end: "2026-10-17" },
          price: { order_price: 350, total: 355, earnings: 284 },
          items: [
            {
              item_id: 11,
              product_id: 22,
              name: "Sony FX6",
              image: "/gear0.png",
              thumb: "/gear0.png",
              can_remove: window.__adminCapabilityHints===false?false:true,
              price_label: "£350",
            },
          ],
          actions: {
            add_product: window.__adminCapabilityHints===false?false:true,
            remove_item: true,
            change_price: window.__adminCapabilityHints===false?false:true,
            change_dates: window.__adminCapabilityHints===false?false:true,
            select_dates: false,
            partial_refund: window.__adminCapabilityHints===false?false:true,
          },
          step: "VERIFIED",
        };
      if (name === "order_edit:itemUnavailableDates")
        return { dates: window.__calendarBlockedDates??[], min_rental_days: 1, verified:window.__calendarFailure!==true };
      if (name === "order_edit:previewPrice")
        return { ok: true, new_total: args.new_order_price + 5 };
      if (
        name.startsWith("order_edit:") ||
        name.startsWith("replyInbox_actions:")
      )
        return { status: "sent", reason: window.__acknowledgeFixture ? "FIXTURE_ACK" : "DRY_RUN" };
      if (/resolve|refresh/.test(name)) return {};
      throw Error("Fixture blocked production action: " + name);
    },
    [name],
  );
}
export function useMutation(ref) {
  const name = getFunctionName(ref);
  return useCallback(
    async (args) => {
      window.__calls.push({ kind: "mutation", name, args });
      if (name === "settings:update") {
        Object.assign(settings, args);
        changed();
        return;
      }
      if (name === "canned_responses:create") {
        canned.push({ _id: "fixture-preset-" + canned.length, ...args });
        changed();
        return;
      }
      if (name === "canned_responses:update") {
        Object.assign(
          canned.find((c) => c._id === args.id),
          args,
        );
        changed();
        return;
      }
      if (name === "canned_responses:remove") {
        const i = canned.findIndex((c) => c._id === args.id);
        if (i >= 0) canned.splice(i, 1);
        changed();
        return;
      }
      if(name === "quick_reply_thread_state:hide") {
        hidden[args.thread_id]=Math.max(hidden[args.thread_id]??0,args.through_renter_msg_at);
        sessionStorage.setItem("qa-server-hidden",JSON.stringify(hidden));changed();return {ok:true};
      }
      if (name === "replyInbox:dismissThread") return;
      throw Error("Fixture blocked production mutation: " + name);
    },
    [name],
  );
}
export function usePaginatedQuery(ref,args,options) {
  useSyncExternalStore(subscribe,snapshot,snapshot);
  const [count,setCount]=useState(options?.initialNumItems??40);
  const data=args!=="skip"?(window.__fixture.history?.[args.thread_id]??[]):[];
  const ordered=[...data].sort((a,b)=>b.timestamp-a.timestamp);
  return {results:ordered.slice(0,count),status:count<ordered.length?"CanLoadMore":"Exhausted",loadMore(n){setCount(v=>v+n)}};
}
export function useConvexAuth() {
  return { isAuthenticated: true, isLoading: false };
}

export function useQuery_experimental({query, args}: any) {
  const data = useQuery(query, args);
  if (args !== "skip" && getFunctionName(query) === "handoff_window:getImminentHandoffWindow" && window.__fixture.handoffError) return { status: "error", error: new Error(window.__fixture.handoffError) };
  if (args !== "skip" && getFunctionName(query) === "handoff_window:getImminentHandoffWindow" && window.__fixture.missingHandoffWindow) return { status: "error", error: new Error("Could not find public function 'handoff_window:getImminentHandoffWindow'") };
  return data === undefined ? { status: "pending" } : { status: "success", data };
}
export function useConvexConnectionState() {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return { isWebSocketConnected: window.__fixture.connected !== false };
}

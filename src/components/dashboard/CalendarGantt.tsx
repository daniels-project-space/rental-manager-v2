"use client";
import styles from "./CalendarGantt.module.css";
import { calendarMomentMs } from "../../lib/rental-calendar-time";
import { uniqueCalendarThumbnails } from "../../lib/calendar-thumbnails";
type CalendarClockStatus = "confirmed" | "approximate" | "reported" | "missing";
import WebsiteVerificationPanel from "./WebsiteVerificationPanel";
import WebsiteDeliveryDetails, { websiteHandoverMethod } from "./WebsiteDeliveryDetails";
import type { WebsiteVerification } from "../../../convex/lib/websiteVerification";
import { websiteVerificationLabel } from "../../lib/websiteVerificationLabel";
import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import {
  calendarBarGeometry as barGeom,
  calendarBarLabelGeometry,
  DAY_MS,
  DAY_WINDOW_END_MIN,
  DAY_WINDOW_START_MIN,
  timeFrac,
} from "../../lib/calendar-bar-geometry";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Block {
  site_verification?: Pick<WebsiteVerification, "approved" | "documentsApproved" | "status"> | null;
  site_stock_review?: boolean;
  reservation_id: string;
  qty?: number;
  start_date: string | undefined;
  end_date: string | undefined;
  /**
   * Effective (negotiated) return date — backend getGanttWeek emits this
   * (return_date ?? end_date). Bar placement / progress prefer it so a
   * chat-extended rental's bar reaches the negotiated return, matching the
   * Active tab's ongoing window. Raw end_date stays for invoicing/length math.
   */
  return_date: string | null | undefined;
  renter_name: string | null;
  order_step: string | null;
  pickup_time_status?: CalendarClockStatus;
  return_time_status?: CalendarClockStatus;
  pickup_time: string | null;
  return_time: string | null;
  pickup_method: string | null;
  return_method: string | null;
  progress_percent: number | null;
  account_slug?: string | null;
  // Contiguous same-renter + same-item bookings share this id → one merged bar.
  logical_group_id?: string;
  // Account-correct listing photo for this reservation's resolved item.
  image_url?: string | null;
  // ALL Hygglo listings actually rented on this booking, each with its own
  // image (server-side, from hygglo_items). Preferred source for the row's
  // thumbnails so a multi-listing set shows every listing, not just the few
  // items resolved_items happened to cover.
  set_tiles?: Array<{ name: string; image_url: string | null; qty?: number }> | null;
}

interface GanttItem {
  item_id: string | null;
  item_name: string;
  image_url: string | null;
  account_slug: string | null;
  account_color: "blue" | "purple" | "orange" | "emerald";
  blocks: Block[];
}

interface Props {
  open: boolean;
  embedded?: boolean;
  onClose: () => void;
  weekStartIso?: string;
  accountSlug?: string;
  /** Source Convex reservation ID selected from another dashboard widget. */
  focusedReservationId?: string;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
/**
 * "Today" in the business timezone (Europe/London), "YYYY-MM-DD". Inlined
 * twin of convex/lib/effectiveDates.ts:londonToday so the Gantt anchors +
 * today-marker classify on the same calendar day as the backend Active tab,
 * instead of UTC (which can lag just after London midnight). DST-correct.
 */
function londonToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
}

function mondayOfThisWeek(): string {
  // Anchor on the London-business day, then derive the Monday via UTC-parsed
  // date-only arithmetic (no instant drift).
  const anchor = new Date(londonToday() + "T00:00:00Z");
  const day = anchor.getUTCDay(); // 0=Sun
  const diff = day === 0 ? -6 : 1 - day;
  anchor.setUTCDate(anchor.getUTCDate() + diff);
  return anchor.toISOString().slice(0, 10);
}

function addDays(iso: string, n: number): string {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Default window start so TODAY is always the 3rd of the 7 visible columns
 *  (today − 2 days). Daniel, 2026-06-25. */
function viewAnchor(): string {
  return addDays(londonToday(), -2);
}

// Navigation cap: ~1 year back .. +4 weeks (~1 month) ahead.
const WEEK_AHEAD_CAP = 28;
const WEEK_BEHIND_CAP = 364;

/** Clamp a window-start ISO into the supplied bounds (or the normal
 * [anchor - ~1 year, +4 weeks] browse range). ISO date strings compare
 * lexicographically, so string `<`/`>` is a valid date order here. */
function clampWeek(iso: string, min?: string, max?: string): string {
  const anchor = viewAnchor();
  const lower = min ?? addDays(anchor, -WEEK_BEHIND_CAP);
  const upper = max ?? addDays(anchor, WEEK_AHEAD_CAP);
  if (iso < lower) return lower;
  if (iso > upper) return upper;
  return iso;
}

function isoToDate(iso: string): Date {
  return new Date(iso + "T00:00:00Z");
}

function formatWeekRange(weekStart: string): string {
  const start = isoToDate(weekStart);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  const fmt = (d: Date) =>
    d.toLocaleString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  return `${fmt(start)} – ${fmt(end)}`;
}

function dayHeaders(weekStart: string): Array<{ label: string; iso: string }> {
  // Weekday name is derived from EACH column's real date, not a fixed Mon→Sun
  // sequence: the visible window starts at today−2 (viewAnchor), which is only
  // a Monday one day in seven. Hardcoding Mon→Sun mislabelled every column on
  // the other six days — e.g. Sat Jul 4 rendered as "Thu 4", so a Saturday
  // return read as a weekday earlier in the week (Nico Varanese bug, 2026-07-03).
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return Array.from({ length: 7 }, (_, i) => {
    const iso = addDays(weekStart, i);
    const d = isoToDate(iso);
    return { label: `${names[d.getUTCDay()]} ${d.getUTCDate()}`, iso };
  });
}

// ---------------------------------------------------------------------------
// Status color
// ---------------------------------------------------------------------------
type StatusStyle = { bg: string; border: string; text: string; strikethrough?: boolean };

function statusStyle(orderStep: string | null): StatusStyle {
  // Colour scheme reflects the OWNER's view of action state:
  //   amber  — renter action pending (request waiting OR payment pending)
  //   pink   — paid + verifying (real pending — needs no owner action but worth surfacing)
  //   blue   — confirmed/out (booked or in-progress)
  //   green  — done (returned/reviewed)
  //   grey   — cancelled/failed
  switch (orderStep) {
    case "REQUEST":
    case "APPROVED":
    case "FUNDS_RESERVED":  // active=FUNDS_RESERVED means renter must pay
      return { bg: "rgba(245,158,11,0.18)", border: "#f59e0b", text: "#fbbf24" };
    case "VERIFIED":  // active=VERIFIED means paid + currently verifying
      return { bg: "rgba(236,72,153,0.18)", border: "#ec4899", text: "#f472b6" };
    case "BOOKED_AFTER_VERIFIED":
      return { bg: "rgba(59,130,246,0.18)", border: "#3b82f6", text: "#60a5fa" };
    case "DELIVERED":
      return { bg: "rgba(59,130,246,0.12)", border: "#3b82f6", text: "#60a5fa" };
    case "RETURNED":
      return { bg: "rgba(59,130,246,0.12)", border: "#3b82f6", text: "#60a5fa" };
    case "REVIEWED":
      return { bg: "rgba(16,185,129,0.18)", border: "#10b981", text: "#34d399" };
    case "CANCELED":
    case "VERIFICATION_FAILED":
      return { bg: "rgba(107,114,128,0.15)", border: "#6b7280", text: "#9ca3af", strikethrough: true };
    default:
      return { bg: "rgba(107,114,128,0.12)", border: "#6b7280", text: "#9ca3af" };
  }
}

function accountColor(ac: "blue" | "purple" | "orange" | "emerald"): string {
  return ac === "purple" ? "#a855f7"
    : ac === "orange" ? "#f97316"
    : ac === "emerald" ? "#10b981"
    : "#3b82f6";
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

// ── Geometry — time-accurate bars + reservation grouping ───────────────────
/** Fraction of a day (0..1) for a "HH:MM[:SS]" time, or `fallback` if absent. */
// The expanded calendar compresses each day column to BUSINESS HOURS — 9am to
// 10pm — so bar positions reflect the working day instead of a mostly-empty 24h.

// A few faint dotted vertical guides per day column so you can read roughly what
// time of day a bar sits at (within the 9am–10pm window).
const TIME_GRIDLINES: Array<{ t: string; label: string }> = [
  { t: "12:00", label: "12" },
  { t: "15:00", label: "3" },
  { t: "18:00", label: "6" },
  { t: "21:00", label: "9" },
];

// order_step = ACTIVE (next-to-do) step — see src/lib/order_step_semantics.ts.
function orderStepLabel(step: string | null): string {
  switch (step) {
    case "REQUEST": return "Request";          // owner must accept
    case "APPROVED":                            // renter must pay
    case "FUNDS_RESERVED": return "Awaiting";   // renter must pay
    case "VERIFIED": return "Verifying";        // paid, doing ID/doc check
    case "BOOKED_AFTER_VERIFIED": return "Confirmed";
    case "DELIVERED": return "Out";
    case "RETURNED": return "Awaiting return";
    case "REVIEWED": return "Done";
    case "CANCELED": return "Cancelled";
    case "VERIFICATION_FAILED": return "Failed";
    default: return "Booking";
  }
}

interface ResItem { name: string; image: string | null; qty: number; }

interface ResRow {
  reservationId: string;
  /** All source reservation IDs collapsed into this one logical calendar row. */
  sourceReservationIds: string[];
  block: Block;            // representative block (dates / renter / status)
  acc: string;             // account color hex
  items: ResItem[];
  left: number;
  width: number;
  ongoing: boolean;
  memberCount: number;     // # of bookings merged into this one logical rental
}

export function websiteCalendarTiming(
  block: Pick<Block, "start_date" | "end_date" | "return_date" | "pickup_time" | "return_time">,
  nowMs: number,
) {
  const pickupMs = calendarMomentMs(block.start_date, block.pickup_time);
  const returnMs = calendarMomentMs(block.return_date ?? block.end_date, block.return_time);
  const progress = pickupMs !== null && returnMs !== null && pickupMs <= nowMs && nowMs < returnMs
    ? Math.min(99, Math.round(100 * (nowMs - pickupMs) / (returnMs - pickupMs)))
    : null;
  return { pickupMs, returnMs, progress };
}

/** Collapse the item-centric gantt payload into one row per reservation, so a
 *  renter who booked several items shows once with all their thumbnails — the
 *  same booking-centric view as the small dashboard calendar. */
export function groupByReservation(items: GanttItem[], weekStart: string, xAt: (dayFloat: number) => number, today: string): ResRow[] {
  // Collect every member block + item per LOGICAL group. Contiguous
  // same-renter/same-item bookings share a logical_group_id (backend), so they
  // collapse into ONE row spanning earliest pickup → latest return.
  const groups = new Map<string, { blocks: Block[]; items: ResItem[]; shown: Set<string>; resIds: Set<string> }>();
  for (const item of items) {
    for (const block of item.blocks) {
      if (!block.start_date) continue;
      const gid = block.logical_group_id ?? block.reservation_id;
      let g = groups.get(gid);
      if (!g) { g = { blocks: [], items: [], shown: new Set(), resIds: new Set() }; groups.set(gid, g); }
      g.blocks.push(block);
      g.resIds.add(block.reservation_id);
      // Prefer the server-built per-reservation listing tiles: ONE thumbnail per
      // Hygglo listing actually rented, each with its own image, so a
      // multi-listing set (e.g. Willow: 6 listings) shows every listing. Falls
      // back to the item-row image (deduped) only for legacy rows that carry no
      // set_tiles (reservations without hygglo_items).
      if (block.set_tiles && block.set_tiles.length > 0) {
        for (const t of block.set_tiles) {
          const key = `t:${t.name}|${t.image_url ?? ""}`;
          if (!g.shown.has(key)) {
            g.shown.add(key);
            g.items.push({ name: t.name, image: t.image_url ?? null, qty: 1 });
          }
        }
      } else {
        const img = block.image_url ?? item.image_url;
        const key = block.account_slug === "dbcinema_web" ? `n:${item.item_name}|${img ?? ""}` : img ?? `n:${item.item_name}`;
        if (!g.shown.has(key)) {
          g.shown.add(key);
          const qty = block.qty ?? 1;
          g.items.push({ name: item.item_name + (qty > 1 ? ` ×${qty}` : ""), image: img ?? null, qty });
        }
      }
    }
  }
  const rows: ResRow[] = [];
  for (const [gid, g] of groups) {
    // earliest-pickup + latest-return members define the merged span.
    const startMember = g.blocks.reduce((a, b) => ((a.start_date ?? "") <= (b.start_date ?? "") ? a : b));
    const endMember = g.blocks.reduce((a, b) => {
      const ea = a.return_date ?? a.end_date ?? a.start_date ?? "";
      const eb = b.return_date ?? b.end_date ?? b.start_date ?? "";
      return ea >= eb ? a : b;
    });
    const spanEnd = endMember.return_date ?? endMember.end_date ?? endMember.start_date!;
    // representative member for renter/status: the one live today, else earliest.
    const rep = g.blocks.find((b) => {
      const e = b.return_date ?? b.end_date;
      return !!b.start_date && !!e && b.start_date <= today && today <= e;
    }) ?? startMember;
    // Confirmed handover times can sit on a DIFFERENT member than the one that
    // defines the span date (a grouped booking where only one order carries the
    // negotiated time, e.g. Nartay's early-pickup order). Pull the earliest
    // clock on the actual pickup/return endpoint date so an extension does not
    // inherit the earlier order’s return clock on a different day.
    const byPickup = [...g.blocks].sort((a, b) =>
      (a.start_date ?? "").localeCompare(b.start_date ?? ""),
    );
    const byReturn = [...g.blocks].sort((a, b) => {
      const ea = a.return_date ?? a.end_date ?? a.start_date ?? "";
      const eb = b.return_date ?? b.end_date ?? b.start_date ?? "";
      return eb.localeCompare(ea);
    });
    const definedMethod = (v?: string | null): v is string => !!v && v !== "unknown";
    const pickupClockMember = byPickup.find(b => b.start_date === startMember.start_date && b.pickup_time);
    const returnClockMember = byReturn.find(b => (b.return_date ?? b.end_date) === spanEnd && b.return_time);
    const pickupTime = pickupClockMember?.pickup_time ?? null;
    const returnTime = returnClockMember?.return_time ?? null;
    const pickupMethod = byPickup.find((b) => definedMethod(b.pickup_method))?.pickup_method ?? startMember.pickup_method ?? null;
    const returnMethod = byReturn.find((b) => definedMethod(b.return_method))?.return_method ?? endMember.return_method ?? null;
    // Synthetic block spanning the whole rental, carrying the earliest pickup
    // time and the latest return time so the bar's end labels read correctly.
    const merged: Block = {
      reservation_id: rep.reservation_id,
      logical_group_id: gid,
      start_date: startMember.start_date,
      end_date: endMember.end_date,
      return_date: spanEnd,
      renter_name: rep.renter_name,
      order_step: rep.order_step,
      pickup_time: pickupTime,
      return_time: returnTime,
      pickup_time_status: pickupClockMember?.pickup_time_status,
      return_time_status: returnClockMember?.return_time_status,
      site_verification: rep.site_verification,
      pickup_method: pickupMethod,
      return_method: returnMethod,
      progress_percent: rep.progress_percent,
      account_slug: rep.account_slug,
    };
    const geom = barGeom(merged, weekStart, xAt);
    if (!geom) continue;
    const ongoing = !["REVIEWED", "CANCELED", "VERIFICATION_FAILED"].includes(rep.order_step ?? "") && !!startMember.start_date && startMember.start_date <= today && today <= spanEnd;
    const accColor: "blue" | "purple" | "orange" | "emerald" =
      rep.account_slug === "dbcinema_web" && rep.order_step === "VERIFIED" ? "orange"
      : rep.account_slug === "leo" ? "purple"
      : rep.account_slug === "diogo" ? "orange"
      : rep.account_slug === "dbcinema_web" ? "emerald"
      : "blue";
    rows.push({
      reservationId: gid,
      sourceReservationIds: Array.from(g.resIds),
      block: merged,
      acc: accountColor(accColor),
      items: g.items,
      left: geom.left,
      width: geom.width,
      ongoing,
      memberCount: g.resIds.size,
    });
  }
  return rows.sort((a, b) => {
    const ka = (a.block.start_date ?? "") + (a.block.pickup_time ?? "");
    const kb = (b.block.start_date ?? "") + (b.block.pickup_time ?? "");
    return ka.localeCompare(kb) || (a.block.renter_name ?? "").localeCompare(b.block.renter_name ?? "");
  });
}

// Overlapping item thumbnails for a reservation row (mirrors the small
// calendar). Large by default; hovering shows a big preview rendered in a
// viewport-clamped portal so it's never clipped by the scroll container.
const PREVIEW_SIZE = 280;
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function ResThumbs({ items, ring, size = 56 }: { items: ResItem[]; ring: string; size?: number }) {
  const thumbnails = uniqueCalendarThumbnails(items);
  const shown = thumbnails.slice(0, 6);
  const extra = thumbnails.length - shown.length;
  const [preview, setPreview] = useState<{ src: string; name: string; cx: number; cy: number } | null>(null);

  const onEnter = (src: string, name: string) => (e: React.MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setPreview({ src, name, cx: r.left + r.width / 2, cy: r.top + r.height / 2 });
  };
  const onLeave = () => setPreview(null);

  return (
    <div className="flex items-center">
      {shown.map((it, i) =>
        it.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={i}
            src={it.image}
            alt=""
            title={it.name}
            className="w-14 h-14 rounded-lg object-cover first:ml-0 -ml-3 cursor-zoom-in transition-transform hover:-translate-y-0.5"
            style={{ width:size,height:size,border: `2px solid ${ring}`, background: "#0b0f1c" }}
            onMouseEnter={onEnter(it.image, it.name)}
            onMouseLeave={onLeave}
          />
        ) : (
          <div
            key={i}
            title={it.name}
            className="w-14 h-14 rounded-lg flex items-center justify-center text-sm font-bold first:ml-0 -ml-3"
            style={{ width:size,height:size,border: `2px solid ${ring}`, background: `${ring}33`, color: ring }}
          >
            {it.name.charAt(0).toUpperCase()}
          </div>
        ),
      )}
      {extra > 0 && <span className="ml-1.5 text-[11px] text-gray-400 flex-shrink-0">+{extra}</span>}

      {/* Hover preview — portal to body, clamped inside the viewport so it
          never gets cut off by the calendar's scroll container. */}
      {preview && typeof window !== "undefined" &&
        createPortal(
          <div
            className="fixed z-[200] pointer-events-none rounded-xl overflow-hidden"
            style={{
              left: clamp(preview.cx - PREVIEW_SIZE / 2, 8, window.innerWidth - PREVIEW_SIZE - 8),
              top: clamp(preview.cy - PREVIEW_SIZE / 2, 8, window.innerHeight - PREVIEW_SIZE - 8),
              width: PREVIEW_SIZE,
              height: PREVIEW_SIZE,
              border: `2px solid ${ring}`,
              boxShadow: "0 24px 70px rgba(0,0,0,0.8), 0 0 0 1px rgba(255,255,255,0.08)",
              background: "#0b0f1c",
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={preview.src} alt={preview.name} className="w-full h-full object-contain" />
            <div className="absolute bottom-0 inset-x-0 px-2 py-1 text-[11px] text-gray-200 truncate" style={{ background: "rgba(0,0,0,0.7)" }}>
              {preview.name}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

interface BarProps {
  row: ResRow;
  height: number;
  isNext: boolean;     // the immediate next upcoming rental → always pulses
  isFocused: boolean;
  onSelect: () => void;
  liveProgress: number | null;
  today: string;       // YYYY-MM-DD (London) — for the pickup/return-today glow
  nowMs: number;       // current instant (ticks) — glow stops once event passes
  viewportLeft: number;
  viewportRight: number;
  weekStart: string;   // visible week start — gate time labels to the real day
}

// One time-accurate bar per reservation. Left stripe = account color, fill =
// status, glow + dot = ongoing. The bar physically ends at the return time.
function ReservationBar({ row, height, isNext, isFocused, onSelect, liveProgress, today, nowMs, weekStart, viewportLeft, viewportRight }: BarProps) {
  const { block, acc } = row;
  // DB Cinema Web rentals read as a distinct emerald bar (not the status palette)
  // so the website channel is unmistakable in the calendar.
  const isWeb = block.account_slug === "dbcinema_web";
  const ss = isWeb
    ? { bg: "rgba(16,185,129,0.20)", border: "#10b981", text: "#34d399" }
    : statusStyle(block.order_step);
  const websiteTiming = isWeb ? websiteCalendarTiming(block, nowMs) : null;
  const progress = websiteTiming ? websiteTiming.progress : liveProgress;
  const showProgress = block.order_step === "DELIVERED" && progress !== null && progress < 100;
  const ongoing = row.ongoing && (!websiteTiming || websiteTiming.progress !== null);
  const hasRenter = !!block.renter_name && block.renter_name.trim() !== "" && block.renter_name.trim() !== "?";
  const renterLabel = hasRenter ? block.renter_name!.trim() : orderStepLabel(block.order_step);
  const pickup = block.pickup_time ? block.pickup_time.slice(0, 5) : null;
  const ret = block.return_time ? block.return_time.slice(0, 5) : null;
  // Pickup or return happening TODAY → cyan glow, distinct from the amber
  // next-upcoming pulse and the status "ongoing" glow.
  const pickupDay = block.start_date;
  const returnDay = block.return_date ?? block.end_date;
  // Website indicators require the recorded time. Legacy rows keep their end-of-day fallback.
  const pickupMs = websiteTiming ? websiteTiming.pickupMs : calendarMomentMs(pickupDay, block.pickup_time || "23:59");
  const returnMs = websiteTiming ? websiteTiming.returnMs : calendarMomentMs(returnDay, block.return_time || "23:59");
  const pickupToday = pickupDay === today && pickupMs != null && pickupMs > nowMs;
  const returnToday = returnDay === today && returnMs != null && returnMs > nowMs;
  const todayEvent = pickupToday || returnToday;
  // A time label belongs ONLY on its real pickup/return day. If that day is
  // outside the visible week, the bar is clamped to the week edge — don't paint
  // the time there (it would read as a pickup/return on the wrong day).
  const weekEnd = addDays(weekStart, 6);
  const pickupInWeek = !!pickupDay && pickupDay >= weekStart && pickupDay <= weekEnd;
  const returnInWeek = !!returnDay && returnDay >= weekStart && returnDay <= weekEnd;
  const nameGeometry=calendarBarLabelGeometry(row.left,row.width,viewportLeft,viewportRight);
  const pickupVisible=row.left>=viewportLeft && row.left<=viewportRight;
  const returnVisible=row.left+row.width>=viewportLeft && row.left+row.width<=viewportRight;
  const clockOffset=(anchor:number)=>Math.max(viewportLeft+2,Math.min(anchor,viewportRight-64))-row.left;
  const tooltip = [
    renterLabel,
    row.items.map((i) => i.name).join(", "),
    block.start_date ? `${block.start_date} → ${block.return_date ?? block.end_date}` : null,
    pickup ? `pickup ${pickup}` : null,
    ret ? `return ${ret}` : null,
    ongoing ? (isWeb ? "SCHEDULED WINDOW" : "ONGOING") : null,
    row.memberCount > 1 ? `${row.memberCount} bookings merged into one rental` : null,
  ].filter(Boolean).join(" • ");

  return (
    <div
      className={`absolute rounded-md cursor-pointer flex items-center select-none transition-all hover:brightness-125${isNext ? " gantt-next-pulse" : todayEvent ? " gantt-today-glow" : ""}`}
      style={{
        left: row.left,
        width: row.width,
        top: (RES_ROW_HEIGHT - height) / 2,
        height,
        background: ss.bg,
        border: `2px solid ${isFocused ? "#93c5fd" : isNext ? "#fbbf24" : ss.border}`,
        borderLeft: `4px solid ${acc}`,
        boxShadow: isFocused
          ? "0 0 0 2px rgba(59,130,246,0.45), 0 0 22px rgba(59,130,246,0.85)"
          : ongoing && !isNext && !todayEvent ? `0 0 0 1.5px ${ss.border}, 0 0 10px ${ss.border}aa` : undefined,
      }}
      data-calendar-bar
      role="button"
      tabIndex={0}
      aria-label={tooltip}
      title={tooltip}
      onClick={onSelect}
      onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();onSelect();}}}
    >
      {pickupInWeek && pickupVisible && <span data-calendar-endpoint="pickup" className={styles.barPickup}
        style={{left:clockOffset(row.left)}}
        title={`${pickupDay} · Pickup ${pickup ?? "time not recorded"}${block.pickup_time_status === "approximate" ? " · approximate, agreed in chat" : ""}${block.pickup_time_status === "reported" ? " · reported, not confirmed" : ""}`}>
        ↑ {block.pickup_time_status === "approximate" ? "≈ " : ""}{pickup ?? "—"}{block.pickup_time_status === "reported" && <i>•</i>}
      </span>}
      {nameGeometry && <CalendarBarName name={renterLabel} width={nameGeometry.width} color={ss.text} strike={ss.strikethrough} offset={nameGeometry.offset} />}
      {returnInWeek && returnVisible && <span data-calendar-endpoint="return" className={styles.barReturn}
        data-calendar-below={row.width<128 || undefined}
        style={{top:row.width<128 ? height+3 : undefined,left:clockOffset(row.left+row.width-62),right:"auto"}}
        title={`${returnDay} · Return ${ret ?? "time not recorded"}${block.return_time_status === "approximate" ? " · approximate, agreed in chat" : ""}${block.return_time_status === "reported" ? " · reported, not confirmed" : ""}`}>
        {block.return_time_status === "approximate" ? "≈ " : ""}{ret ?? "—"} ↓{block.return_time_status === "reported" && <i>•</i>}
      </span>}
      {showProgress && (
        <div
          className="absolute left-0 bottom-0 h-0.5 rounded-full"
          style={{ width: `${progress}%`, background: "linear-gradient(90deg, #3b82f6, #10b981)" }}
        />
      )}
    </div>
  );
}

function CalendarBarName({name,width,color,strike,sidebar=false,offset=4}:{name:string;width:number;color:string;strike?:boolean;sidebar?:boolean;offset?:number}) {
  const ref=useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{
    const e=ref.current;if(!e)return;
    const fit=()=>{
      // Use the bar's actual visible width, including a horizontally panned
      // mobile timeline. Wide bars deserve a readable name, not tiny text.
      let size=sidebar?12:Math.min(15,11+Math.max(0,width-100)/60);
      e.style.fontSize=`${size}px`;
      while(size>5 && (e.scrollHeight>(sidebar?22:25) || e.scrollWidth>e.clientWidth+1)) {
        size-=.5;e.style.fontSize=`${size}px`;
      }
    };
    fit();let active=true;
    void document.fonts.ready.then(()=>{if(active)fit();});
    return ()=>{active=false;};
  },[name,width,sidebar]);
  return <span ref={ref} data-calendar-bar-name data-calendar-name-placement={sidebar?"sidebar":"bar"} className={styles.barName}
    style={{width,position:sidebar?"relative":undefined,left:sidebar?undefined:offset,textAlign:sidebar?"left":undefined,color,textDecoration:strike?"line-through":undefined}}>{name}</span>;
}

// ---------------------------------------------------------------------------
// Expanded chip detail panel
// ---------------------------------------------------------------------------
// Docked at the modal's bottom-right (fixed within the modal, NOT per-row) so
// it can never clip off the edge the way the old right-0/top-0 popover did.
function BlockDetail({ block, items, accent, nowMs, onClose }: { block: Block; items: ResItem[]; accent: string; nowMs: number; onClose: () => void }) {
  const ss = statusStyle(block.order_step);
  const itemCount = items.reduce((total, item) => total + item.qty, 0);
  const isWebsite = block.account_slug === "dbcinema_web";
  const returnDay = block.return_date ?? block.end_date;
  const scheduledReturnMs = isWebsite ? calendarMomentMs(returnDay, block.return_time) : null;
  const fmtMethod = (m: string | null) =>
    m === "delivery" ? "🚚 Delivery" : m === "collection" ? "🤝 Collection" : m;
  const fmtDay = (d: string | null | undefined) =>
    d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : null;
  const rows: Array<[string, string | null | undefined]> = [
    ["Status", isWebsite && !["DELIVERED","REVIEWED"].includes(block.order_step ?? "") ? websiteVerificationLabel(block.site_verification, block.site_stock_review) : orderStepLabel(block.order_step)],
    ["Renter", block.renter_name && block.renter_name !== "?" ? block.renter_name : "—"],
    // Effective (negotiated) return so an extended rental's detail matches its bar.
    ["↑ Out", [fmtDay(block.start_date), block.pickup_time?.slice(0, 5), (isWebsite ? websiteHandoverMethod(block.pickup_method, "out") : fmtMethod(block.pickup_method))].filter(Boolean).join(" · ") || null],
    ["↓ Back", [fmtDay(returnDay), block.return_time?.slice(0, 5), (isWebsite ? websiteHandoverMethod(block.return_method, "back") : fmtMethod(block.return_method))].filter(Boolean).join(" · ") || null],
    isWebsite
      ? ["Schedule", scheduledReturnMs !== null && scheduledReturnMs <= nowMs ? "Scheduled return passed" : null]
      : ["Progress", block.progress_percent != null ? `${block.progress_percent}%` : null],
  ];
  return (
    <div
      className={`absolute bottom-4 right-4 z-50 rounded-xl p-4 shadow-2xl w-[330px] max-h-[70%] overflow-auto ${styles.detail}`}
      style={{
        background: "rgba(14,17,28,0.99)",
        border: `1px solid ${ss.border}`,
        boxShadow: "0 12px 40px rgba(0,0,0,0.6)",
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between mb-2 gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: accent }} />
            <span className="text-sm font-bold break-words" style={{ color: ss.text }}>
              {block.renter_name && block.renter_name !== "?" ? block.renter_name : "Booking"}
            </span>
          </div>
          <div className="text-[11px] text-gray-400 mt-0.5">
            {itemCount} item{itemCount === 1 ? "" : "s"}
          </div>
        </div>
        <button
          className="text-gray-400 hover:text-white text-lg leading-none flex-shrink-0"
          onClick={onClose}
          aria-label="Close detail"
        >
          ×
        </button>
      </div>
      {/* Item list with thumbnails */}
      {items.length > 0 && (
        <div className="flex flex-col gap-1 mb-2 pb-2" style={{ borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
          {items.map((it, i) => (
            <div key={i} className="flex items-center gap-1.5 min-w-0">
              {it.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={it.image} alt="" className="w-5 h-5 rounded object-cover flex-shrink-0" style={{ background: "#0b0f1c" }} />
              ) : (
                <span className="w-5 h-5 rounded flex-shrink-0" style={{ background: `${accent}33` }} />
              )}
              <span className="text-[11px] text-gray-300 truncate" title={it.name}>{it.name}</span>
            </div>
          ))}
        </div>
      )}
      {rows
        .filter(([, v]) => v != null && v !== "")
        .map(([label, val]) => (
          <div key={label} className="flex gap-2 text-xs mb-1">
            <span className="text-gray-500 w-14 flex-shrink-0">{label}</span>
            <span className="text-gray-200 break-words">{val}</span>
          </div>
        ))}
      {isWebsite && <WebsiteDeliveryDetails reservationId={block.reservation_id} />}
      {isWebsite && <WebsiteVerificationPanel key={block.reservation_id} reservationId={block.reservation_id} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
const COL_WIDTH = 150; // px per day column (fallback before width is measured)
const RES_ROW_HEIGHT = 84; // one reservation per row (renter + large thumbnails)
const BAR_HEIGHT = 32; // fixed bar height, vertically centered in the row

export default function CalendarGantt({ open, onClose, weekStartIso, accountSlug, focusedReservationId, embedded = false }: Props): React.ReactElement | null {
  const [weekStart, setWeekStart] = useState<string>(() => weekStartIso ?? viewAnchor());
  const [selectedBlock, setSelectedBlock] = useState<{ block: Block; items: ResItem[]; accent: string } | null>(null);
  // Live progress per logical calendar period.
  const [liveProgress, setLiveProgress] = useState<Record<string, number>>({});
  // Current instant — ticks every minute so the red "now" line sweeps the day.
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Measured width of the scroll area so 7 day-columns fill it (no horizontal
  // scroll) instead of a fixed 150px/col that overflowed a 1200px modal.
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [gridScrollLeft,setGridScrollLeft]=useState(0);
  const LABEL_WIDTH = gridWidth > 0 && gridWidth < 640 ? 140 : 300;
  const focusedRowRef = useRef<HTMLDivElement>(null);
  // W08 search — filter rentals by item name / tag and (lazily) show per-day
  // availability. The query string is debounced before hitting the backend so
  // typing doesn't churn Convex subscriptions.
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const searching = q.length > 0;
  const [debouncedQ, setDebouncedQ] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebouncedQ(q), 250);
    return () => clearTimeout(id);
  }, [q]);

  // In-overlay account filter (top). Starts from whatever account the dashboard
  // is on, then can be switched per-account or "All" without leaving the overlay.
  const [filterAccount, setFilterAccount] = useState<string | null>(
    accountSlug ?? null,
  );
  useEffect(() => {
    setFilterAccount(accountSlug ?? null);
  }, [accountSlug]);

  const data = useQuery(
    api.calendar.getGanttWeek,
    open ? { weekStartIso: weekStart, accountSlug: filterAccount ?? undefined } : "skip"
  );

  // Inventory search (name / tag) + per-day availability + the reservations
  // that touch the matched items. Fetched ONLY while searching ("search-only"),
  // so the default calendar pays nothing.
  const searchResult = useQuery(
    api.calendar.searchCalendarInventory,
    open && debouncedQ.length > 0
      ? { query: debouncedQ, weekStartIso: weekStart, accountSlug: filterAccount ?? undefined }
      : "skip",
  );

  // A direct rental click supplies a focused date; ordinary opens retain the
  // normal today-centred seven-day window.
  useEffect(() => {
    if (open) setWeekStart(weekStartIso ?? viewAnchor());
  }, [open, weekStartIso]);

  // ESC to close; arrow keys use the same bounds as the visible controls.
  useEffect(() => {
    if (!open || embedded) return;
    const defaultMin = addDays(viewAnchor(), -WEEK_BEHIND_CAP);
    const defaultMax = addDays(viewAnchor(), WEEK_AHEAD_CAP);
    const min = weekStartIso && weekStartIso < defaultMin ? weekStartIso : defaultMin;
    const max = weekStartIso && weekStartIso > defaultMax ? weekStartIso : defaultMax;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") setWeekStart((w) => clampWeek(addDays(w, -7), min, max));
      if (e.key === "ArrowRight") setWeekStart((w) => clampWeek(addDays(w, 7), min, max));
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose, weekStartIso, embedded]);

  // Lock body scroll while open
  useEffect(() => {
    if (!open || embedded) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [open, embedded]);

  // Preserve the legacy day-based progress bars. Website bars use their exact London clocks.
  const computeProgress = useCallback(() => {
    if (!data?.items) return;
    const now = Date.now();
    const map: Record<string, number> = {};
    for (const item of data.items) {
      for (const block of item.blocks) {
        if (block.account_slug !== "dbcinema_web" && block.order_step === "DELIVERED" && block.start_date && block.end_date) {
          const start = isoToDate(block.start_date as string).getTime();
          // Effective return for the progress denominator so an extended rental's
          // bar fills toward the negotiated return, matching its placement.
          const end = isoToDate((block.return_date ?? block.end_date) as string).getTime() + 86400000; // inclusive
          const total = end - start;
          if (total > 0) {
            map[block.logical_group_id ?? block.reservation_id] = Math.min(100, Math.round(((now - start) / total) * 100));
          }
        }
      }
    }
    setLiveProgress(map);
  }, [data]);

  useEffect(() => {
    computeProgress();
    const timer = setInterval(computeProgress, 300_000);
    return () => clearInterval(timer);
  }, [computeProgress]);

  // Close selected block detail when week changes
  useEffect(() => {
    setSelectedBlock(null);
  }, [weekStart]);

  // A selected row can sit below the fold in a busy week. Bring it into view
  // after the data-backed row has mounted, without stealing focus from any
  // other calendar interaction.
  useEffect(() => {
    if (!open || !focusedReservationId || !data) return;
    const frame = requestAnimationFrame(() => {
      focusedRowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, focusedReservationId, data, weekStart]);

  // Measure the grid scroll area so columns fill the available width.
  useEffect(() => {
    if (!open) return;
    const el = gridRef.current;
    if (!el) return;
    const update = () => setGridWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, data]);

  // Tick the "now" marker every minute while open.
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [open, embedded]);

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).classList.contains("gantt-backdrop")) onClose();
  };

  if (!open) return null;

  const today = londonToday();
  const headers = dayHeaders(weekStart);
  // TODAY's column is rendered a bit wider so the current day stands out
  // (Daniel). Non-uniform widths → a small layout table (per-column width + left
  // offset) and an xAt() mapper that converts a fractional day index to pixels,
  // used everywhere the old uniform `* colWidth` math lived (bars, now-line).
  const todayCol = headers.findIndex((h) => h.iso === today); // 0..6 or -1
  const TODAY_EMPHASIS = 1.5;
  // Base column width sized so the 6 normal + 1 wider (today) columns still FILL
  // the measured grid without horizontal scroll. min 96px keeps them legible.
  const colUnits = todayCol >= 0 ? 6 + TODAY_EMPHASIS : 7;
  const colWidth =
    gridWidth > 0
      ? Math.max(96, Math.floor((gridWidth - LABEL_WIDTH) / colUnits))
      : COL_WIDTH;
  const colWidths = headers.map((_, i) =>
    i === todayCol ? Math.round(colWidth * TODAY_EMPHASIS) : colWidth,
  );
  const colLefts: number[] = [];
  for (let i = 0, acc = 0; i < colWidths.length; i++) {
    colLefts.push(acc);
    acc += colWidths[i];
  }
  const totalGridWidth = colWidths.reduce((a, b) => a + b, 0);
  const xAt = (dayFloat: number): number => {
    if (dayFloat <= 0) return 0;
    if (dayFloat >= 7) return totalGridWidth;
    const i = Math.min(colWidths.length - 1, Math.floor(dayFloat));
    return colLefts[i] + (dayFloat - i) * colWidths[i];
  };

  // Booking-centric rows: one per reservation, all its items grouped together.
  const resRows = data ? groupByReservation(data.items, weekStart, xAt, today) : [];
  // While searching, restrict the bars to rentals that touch a matched item
  // (mapped via the calendar_holds ledger on the backend).
  const matchedInv = searching ? searchResult?.items ?? [] : [];
  const relatedResIds = searching ? new Set(searchResult?.reservationIds ?? []) : null;
  const visibleResRows = relatedResIds
    ? resRows.filter((r) => r.sourceReservationIds.some(id => relatedResIds.has(id)))
    : resRows;
  const searchLoading = searching && searchResult === undefined;

  // The immediate next upcoming rental (soonest pickup still in the future) —
  // its bar pulses so the next thing to happen always draws the eye.
  let nextUpcomingId: string | null = null;
  let bestStartMs = Infinity;
  for (const row of resRows) {
    if (!row.block.start_date) continue;
    const startMs = row.block.account_slug === "dbcinema_web"
      ? calendarMomentMs(row.block.start_date, row.block.pickup_time)
      : isoToDate(row.block.start_date).getTime() + timeFrac(row.block.pickup_time, 0) * DAY_MS;
    if (startMs !== null && startMs > nowMs && startMs < bestStartMs) {
      bestStartMs = startMs;
      nextUpcomingId = row.reservationId;
    }
  }

  // Red "now" marker — placed inside today's column using the SAME 9am–10pm
  // business-hours compression as the bars, so it lines up with them.
  const nowTime = new Date(nowMs).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/London" });
  const [nowH, nowM] = nowTime.split(":").map((s) => parseInt(s, 10));
  const nowBizFrac = Math.max(0, Math.min(1, (nowH * 60 + nowM - DAY_WINDOW_START_MIN) / (DAY_WINDOW_END_MIN - DAY_WINDOW_START_MIN)));
  const showNow = todayCol >= 0 && todayCol <= 6;
  const nowLeft = LABEL_WIDTH + xAt(todayCol + nowBizFrac);

  // Nav bounds — disable Prev at ~1 year back, Next at +4 weeks.
  // A click-through may target a genuine active booking beyond the calendar's
  // usual +4-week browse cap. Its focused week remains navigable, while normal
  // manual browsing keeps the existing bounds.
  const defaultMinWeek = addDays(viewAnchor(), -WEEK_BEHIND_CAP);
  const defaultMaxWeek = addDays(viewAnchor(), WEEK_AHEAD_CAP);
  const minWeek = weekStartIso && weekStartIso < defaultMinWeek ? weekStartIso : defaultMinWeek;
  const maxWeek = weekStartIso && weekStartIso > defaultMaxWeek ? weekStartIso : defaultMaxWeek;
  const atMinWeek = weekStart <= minWeek;
  const atMaxWeek = weekStart >= maxWeek;

  // When searching, gate on matched inventory; the loading state shows its own
  // message (see empty branch) rather than a premature "no match".
  const hasAnyBlocks = searching ? matchedInv.length > 0 : resRows.length > 0;

  const content = (
    <div
      className={embedded ? "gantt-embedded min-w-0" : "gantt-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"}
      style={embedded ? undefined : { background: "rgba(0,0,0,0.75)", backdropFilter: "blur(6px)" }}
      onClick={embedded ? undefined : handleBackdropClick}
    >
      <div
        className="relative flex flex-col rounded-2xl overflow-hidden shadow-2xl"
        style={{
          width: embedded ? "100%" : "95vw",
          maxWidth: 1480,
          height: embedded ? Math.min(740, Math.max(340, 200 + visibleResRows.length * RES_ROW_HEIGHT)) : "90vh",
          background: "rgba(10,14,28,0.98)",
          border: "1px solid rgba(255,255,255,0.08)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* ---- Header ---- */}
        <div
          className="flex items-center justify-between px-6 py-4 flex-shrink-0"
          style={{ borderBottom: "1px solid rgba(255,255,255,0.07)" }}
        >
          <div>
            <h2 className="text-white font-bold text-lg leading-tight">Weekly Calendar</h2>
            <p className="text-gray-400 text-sm mt-0.5">{formatWeekRange(weekStart)} <span className="text-xs text-gray-500">· London times</span></p>
          </div>
          {!embedded && <button
            className="w-8 h-8 rounded-full flex items-center justify-center text-gray-400 hover:text-white hover:bg-white/10 transition-colors text-xl leading-none"
            onClick={onClose}
            aria-label="Close"
          >
            ×
          </button>}
        </div>

        {/* ---- Sub-header navigation ---- */}
        <div
          className={`flex flex-wrap items-center gap-2 px-3 md:px-6 py-3 flex-shrink-0 ${styles.controls}`}
          style={{ borderBottom: "1px solid rgba(255,255,255,0.05)" }}
        >
          <button
            className="px-3 py-1.5 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-gray-300"
            onClick={() => setWeekStart((w) => clampWeek(addDays(w, -7), minWeek, maxWeek))}
            disabled={atMinWeek}
          >
            ← Prev Week
          </button>
          <button
            className="px-3 py-1.5 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-white/10 transition-colors"
            onClick={() => setWeekStart(viewAnchor())}
          >
            Today
          </button>
          <button
            className="px-3 py-1.5 rounded-lg text-sm text-gray-300 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-gray-300"
            onClick={() => setWeekStart((w) => clampWeek(addDays(w, 7), minWeek, maxWeek))}
            disabled={atMaxWeek}
          >
            Next Week →
          </button>

          {/* W08 search — filter rentals by item name or tag; shows availability */}
          <div className="relative flex items-center ml-3" style={{ width: 240, maxWidth: "38vw" }}>
            <svg
              className="absolute left-2.5 pointer-events-none"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="rgba(255,255,255,0.45)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search item or tag…"
              className="w-full text-sm text-gray-100 rounded-lg outline-none placeholder:text-gray-500"
              style={{
                background: "rgba(255,255,255,0.06)",
                border: "1px solid rgba(255,255,255,0.10)",
                padding: "6px 26px 6px 30px",
              }}
            />
            {search && (
              <button
                onClick={() => setSearch("")}
                aria-label="Clear search"
                className="absolute right-2 text-gray-400 hover:text-white text-base leading-none"
              >
                ×
              </button>
            )}
          </div>
          {searching && !searchLoading && (
            <span className="text-[11px] text-gray-500 whitespace-nowrap hidden sm:inline">
              {matchedInv.length} item{matchedInv.length === 1 ? "" : "s"} · {visibleResRows.length} rental
              {visibleResRows.length === 1 ? "" : "s"}
            </span>
          )}

          {/* Account filter (interactive) + booking-status legend. */}
          <div className="ml-auto flex items-center gap-2">
            <div className={`flex items-center gap-1 ${styles.accountFilters}`}>
              {([
                { slug: null, label: "All", color: "#9aa0ad" },
                { slug: "dbcinema", label: "DB Cinema", color: "#3b82f6" },
                { slug: "leo", label: "Leo", color: "#a855f7" },
                { slug: "diogo", label: "Diogo", color: "#f97316" },
                { slug: "dbcinema_web", label: "Web", color: "#10b981" },
              ] as const).map((a) => {
                const active = filterAccount === a.slug;
                return (
                  <button
                    key={String(a.slug)}
                    onClick={() => setFilterAccount(a.slug)}
                    aria-pressed={active}
                    className="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors"
                    style={{
                      background: active ? `${a.color}26` : "rgba(255,255,255,0.04)",
                      color: active ? a.color : "#9aa0ad",
                      border: `1px solid ${active ? `${a.color}66` : "rgba(255,255,255,0.08)"}`,
                    }}
                  >
                    {a.slug && (
                      <span className="w-2 h-2 rounded-sm" style={{ background: a.color }} />
                    )}
                    {a.label}
                  </button>
                );
              })}
            </div>
            <span className="w-px h-3.5 bg-white/15 hidden lg:inline-block" />
            <div className="hidden lg:flex items-center gap-3 text-[11px] text-gray-400">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full" style={{ background: "#fbbf24" }} />
                Awaiting
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full" style={{ background: "#60a5fa" }} />
                Out
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full" style={{ background: "#34d399" }} />
                Done
              </span>
            </div>
          </div>
        </div>

        {/* ---- Grid area ---- */}
        <div ref={gridRef} data-calendar-viewport onScroll={e=>setGridScrollLeft(e.currentTarget.scrollLeft)} className={`flex-1 overflow-auto`}>
          {data === undefined ? (
            // Loading skeleton
            <div className="flex flex-col gap-2 p-6">
              {Array.from({ length: 5 }).map((_, i) => (
                <div
                  key={i}
                  className="h-12 rounded-lg animate-pulse"
                  style={{ background: "rgba(255,255,255,0.06)" }}
                />
              ))}
            </div>
          ) : !hasAnyBlocks ? (
            <div className="flex items-center justify-center h-full text-gray-500 text-sm">
              {searching
                ? searchLoading
                  ? "Searching…"
                  : `No “${search.trim()}” rentals this week`
                : "No bookings this week"}
            </div>
          ) : (
            <div style={{ minWidth: LABEL_WIDTH + totalGridWidth }}>
              {/* Column header row */}
              <div
                className="flex sticky top-0 z-30"
                style={{ background: "rgba(10,14,28,0.98)", borderBottom: "1px solid rgba(255,255,255,0.07)" }}
              >
                {/* Renter/items label header */}
                <div
                  className="flex-shrink-0 flex items-center px-4 text-xs text-gray-500 uppercase tracking-wider font-medium"
                  style={{ width: LABEL_WIDTH, borderRight: "1px solid rgba(255,255,255,0.05)" }}
                >
                  Renter / Items
                </div>
                {/* Day headers */}
                {headers.map(({ label, iso }, i) => {
                  const isToday = iso === today;
                  return (
                    <div
                      key={iso}
                      className="flex-shrink-0 flex items-center justify-center text-xs font-medium py-3"
                      style={{
                        width: colWidths[i],
                        color: isToday ? "#3b82f6" : "#6b7280",
                        background: isToday ? "rgba(59,130,246,0.12)" : undefined,
                        borderRight: iso === today ? undefined : "1px solid rgba(255,255,255,0.04)",
                        boxShadow: isToday ? "inset 1px 0 0 rgba(59,130,246,0.35), inset -1px 0 0 rgba(59,130,246,0.35)" : undefined,
                      }}
                    >
                      {label}
                      {isToday && (
                        <span className="ml-1.5 w-1.5 h-1.5 rounded-full inline-block" style={{ background: "#3b82f6" }} />
                      )}
                    </div>
                  );
                })}
              </div>

              {/* W08 — per-day unit availability for the searched item(s) */}
              {searching && matchedInv.length > 0 && (
                <div style={{ borderBottom: "1px solid rgba(255,255,255,0.10)" }}>
                  {matchedInv.map((it) => {
                    const acc = "#3b82f6";
                    const cells = it.availability;
                    const total = it.qty;
                    return (
                      <div
                        key={it.item_id}
                        className="flex"
                        style={{ borderBottom: "1px solid rgba(255,255,255,0.04)", height: RES_ROW_HEIGHT }}
                      >
                        <div
                          className="flex-shrink-0 flex flex-col justify-center px-3"
                          style={{
                            width: LABEL_WIDTH,
                            borderLeft: `3px solid ${acc}`,
                            background: `${acc}14`,
                            borderRight: "1px solid rgba(255,255,255,0.05)",
                          }}
                        >
                          <span
                            className="text-[11px] text-gray-100 truncate leading-tight font-semibold"
                            title={it.name}
                          >
                            {it.name}
                          </span>
                          <span className="text-[10px] leading-tight" style={{ color: "#94a3b8" }}>
                            {(it as { owned?: boolean }).owned === false
                              ? "listed · not owned"
                              : `${total} unit${total === 1 ? "" : "s"} · free/day`}
                          </span>
                        </div>
                        <div className="relative flex" style={{ width: totalGridWidth }}>
                          {headers.map(({ iso }, i) => {
                            const cell = cells.find((c) => c.date === iso);
                            const free = cell?.free;
                            const pending = (cell as { pending?: number } | undefined)?.pending ?? 0;
                            const tot = cell?.total;
                            const freeFrom =
                              (cell as { free_from?: string | null } | undefined)?.free_from ?? null;
                            const showFrom = !!freeFrom && (free ?? 0) <= 0;
                            const isToday = iso === today;
                            let color = "#9ca3af";
                            let bg: string | undefined = isToday
                              ? "rgba(59,130,246,0.08)"
                              : i % 2 === 0
                              ? "rgba(255,255,255,0.01)"
                              : undefined;
                            if (free !== undefined && tot !== undefined) {
                              if (free <= 0) {
                                if (showFrom) {
                                  // Booked by date, but a unit returns mid-day.
                                  color = "#fbbf24";
                                  bg = "rgba(251,191,36,0.10)";
                                } else {
                                  color = "#f87171";
                                  bg = "rgba(248,113,113,0.10)";
                                }
                              } else if (free < tot) {
                                color = "#fbbf24";
                              } else {
                                color = "#34d399";
                              }
                            }
                            return (
                              <div
                                key={iso}
                                className="flex-shrink-0 flex flex-col items-center justify-center"
                                style={{ width: colWidths[i], background: bg, borderRight: "1px solid rgba(255,255,255,0.03)" }}
                                title={cell ? `${free} of ${tot} free · ${iso}${showFrom ? ` · 1 free from ${freeFrom}` : ""}` : `no data · ${iso}`}
                              >
                                <span className="text-sm font-bold tabular-nums leading-none" style={{ color }}>
                                  {free !== undefined ? free : "–"}
                                  {pending > 0 && <span className="text-[9px] font-semibold" style={{ color: "#a78bfa" }}>{` (-${pending})`}</span>}
                                </span>
                                {showFrom ? (
                                  <span className="text-[8px] leading-none mt-0.5" style={{ color: "#fbbf24" }}>
                                    {`fr ${freeFrom}`}
                                  </span>
                                ) : tot !== undefined ? (
                                  <span className="text-[9px] leading-none mt-0.5" style={{ color: "#64748b" }}>
                                    /{tot}
                                  </span>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Reservation rows + the sweeping red "now" line */}
              <div className="relative">
                {visibleResRows.map((row) => {
                  const renter = row.block.renter_name && row.block.renter_name.trim() !== "" && row.block.renter_name.trim() !== "?"
                    ? row.block.renter_name.trim()
                    : orderStepLabel(row.block.order_step);
                  const isFocused = !!focusedReservationId && row.sourceReservationIds.includes(focusedReservationId);
                  return (
                    <div
                      key={row.reservationId}
                      ref={isFocused ? focusedRowRef : null}
                      className={`flex${isFocused ? " relative z-20" : ""}`}
                      style={{
                        borderBottom: isFocused ? "1px solid rgba(96,165,250,0.9)" : "1px solid rgba(255,255,255,0.04)",
                        height: RES_ROW_HEIGHT,
                        background: isFocused ? "rgba(59,130,246,0.16)" : undefined,
                        boxShadow: isFocused ? "inset 0 0 0 1px rgba(96,165,250,0.65), 0 0 24px rgba(59,130,246,0.22)" : undefined,
                      }}
                    >
                      {/* Left label — renter + item thumbnails. A bold account-
                          colored band (left bar + fading tint + dot) makes the
                          two accounts read apart clearly in the sidebar. */}
                      <div
                        data-calendar-booking-id={row.reservationId}
                        className={`flex-shrink-0 flex flex-col justify-center gap-1 pl-3 pr-3 ${styles.label}`}
                        style={{
                          width: LABEL_WIDTH,
                          borderLeft: `6px solid ${row.acc}`,
                          background: `linear-gradient(90deg, ${row.acc}3d 0%, ${row.acc}1f 45%, ${row.acc}0a 100%)`,
                          borderRight: `1px solid ${row.acc}55`,
                        }}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="w-2 h-2 rounded-full flex-shrink-0"
                            style={{ background: row.acc, boxShadow: `0 0 5px ${row.acc}` }}
                          />
                          <CalendarBarName name={renter} width={LABEL_WIDTH-36} color="#f3f4f6" sidebar />
                        </span>
                        <ResThumbs items={row.items} ring={row.acc} />
                      </div>

                      {/* Track */}
                      <div className="relative flex-1" style={{ width: totalGridWidth }}>
                        {/* Day column backgrounds + dotted time-of-day guides */}
                        {headers.map(({ iso }, i) => (
                          <React.Fragment key={iso}>
                            <div
                              className="absolute top-0 bottom-0"
                              style={{
                                left: colLefts[i],
                                width: colWidths[i],
                                background:
                                  iso === today
                                    ? "rgba(59,130,246,0.08)"
                                    : i % 2 === 0
                                    ? "rgba(255,255,255,0.01)"
                                    : undefined,
                                borderRight: "1px solid rgba(255,255,255,0.03)",
                              }}
                            />
                            {TIME_GRIDLINES.map((g) => (
                              <div
                                key={`${iso}-${g.t}`}
                                className="absolute top-0 bottom-0 pointer-events-none"
                                style={{
                                  left: colLefts[i] + timeFrac(g.t, 0.5) * colWidths[i],
                                  borderLeft: "1px dotted rgba(255,255,255,0.08)",
                                }}
                              />
                            ))}
                          </React.Fragment>
                        ))}


                        {/* The reservation bar — time-accurate */}
                        <ReservationBar
                          row={row}
                          height={BAR_HEIGHT}
                          isNext={row.reservationId === nextUpcomingId}
                          isFocused={isFocused}
                          onSelect={() => setSelectedBlock({ block: row.block, items: row.items, accent: row.acc })}
                          liveProgress={liveProgress[row.reservationId] ?? null}
                          today={today}
                          nowMs={nowMs}
                          viewportLeft={Math.max(0,gridScrollLeft-LABEL_WIDTH)}
                          viewportRight={Math.max(0,gridScrollLeft+gridWidth-LABEL_WIDTH-6)}
                          weekStart={weekStart}
                        />
                      </div>
                    </div>
                  );
                })}

                {/* Red "now" line — sweeps across as the day passes (this week only) */}
                {showNow && (
                  <div
                    className="absolute top-0 bottom-0 z-40 pointer-events-none"
                    style={{ left: nowLeft, width: 2, background: "#ef4444", boxShadow: "0 0 8px rgba(239,68,68,0.85)" }}
                  >
                    <div className="absolute top-0 left-1/2 -translate-x-1/2 w-2 h-2 rounded-full" style={{ background: "#ef4444" }} />
                    <div
                      className="absolute top-1.5 left-1/2 -translate-x-1/2 px-1 rounded text-[9px] font-bold leading-tight whitespace-nowrap"
                      style={{ background: "#ef4444", color: "#fff" }}
                    >
                      {nowTime}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Booking detail — docked to the modal so it never clips off-screen */}
        {selectedBlock && (
          <BlockDetail
            block={selectedBlock.block}
            items={selectedBlock.items}
            accent={selectedBlock.accent}
            nowMs={nowMs}
            onClose={() => setSelectedBlock(null)}
          />
        )}
      </div>
    </div>
  );

  // Portal to body to escape any stacking context
  if (typeof window === "undefined") return null;
  return embedded ? content : createPortal(content, document.body);
}

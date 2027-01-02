"use client";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import dynamic from "next/dynamic";
import { useReportingMonth } from "@/lib/dashboard/use-reporting-month";
import { reportForMonth } from "@/lib/revenue/account-breakdown";
import { useStableQuery } from "@/lib/dashboard/use-stable-query";
import { useDashboardHome } from "@/lib/dashboard/home-snapshot";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { useConvexAuth, useQuery } from "convex/react";
import StockReviewNotice, { StockReviewCountNotice } from "./StockReviewNotice";
import { makeFunctionReference } from "convex/server";
import { useAccount } from "@/lib/account-context";
import { useEditMode } from "@/lib/dashboard/edit-mode-context";
import { STAT_WIDGETS, HERO_IDS, HERO_SPANS } from "@/lib/dashboard/widget-registry";
import { EditableWidget } from "./EditableWidget";
import ExpandableStatCard from "./ExpandableStatCard";
import WeeklyCalendarCard from "./stat-cards/WeeklyCalendarCard";
import TodoWidget from "./TodoWidget";
const drawerLoading = () => <div className="p-3 text-xs text-slate-500">Loading details…</div>;
const ActiveDrawer = dynamic(() => import("./stat-cards/ActiveDrawer"), { ssr: false, loading: drawerLoading });
const EarningsDrawer = dynamic(() => import("./stat-cards/EarningsDrawer"), { ssr: false, loading: drawerLoading });
const MonthlyDrawer = dynamic(() => import("./stat-cards/MonthlyDrawer"), { ssr: false, loading: drawerLoading });
const ConfirmedDrawer = dynamic(() => import("./stat-cards/ConfirmedDrawer"), { ssr: false, loading: drawerLoading });
const OngoingDrawer = dynamic(() => import("./stat-cards/OngoingDrawer"), { ssr: false, loading: drawerLoading });
const UpcomingDrawer = dynamic(() => import("./stat-cards/UpcomingDrawer"), { ssr: false, loading: drawerLoading });
const ScannerDrawer = dynamic(() => import("./stat-cards/ScannerDrawer"), { ssr: false, loading: drawerLoading });
const InsuranceClaimsModal = dynamic(() => import("./stat-cards/InsuranceClaimsModal"), { ssr: false, loading: drawerLoading });
const DeniedRevenueDrawer = dynamic(() => import("./stat-cards/DeniedRevenueDrawer"), { ssr: false, loading: drawerLoading });
const MissedRevenueDrawer = dynamic(() => import("./stat-cards/MissedRevenueDrawer"), { ssr: false, loading: drawerLoading });
const AiBoostDrawer = dynamic(() => import("./stat-cards/AiBoostDrawer"), { ssr: false, loading: drawerLoading });
const OutOfStockDrawer = dynamic(() => import("./stat-cards/OutOfStockDrawer"), { ssr: false, loading: drawerLoading });
const VacationDrawer = dynamic(() => import("./stat-cards/VacationDrawer"), { ssr: false, loading: drawerLoading });
const SellRecoDrawer = dynamic(() => import("./stat-cards/SellRecoDrawer"), { ssr: false, loading: drawerLoading });
const InventoryWorthDrawer = dynamic(() => import("./stat-cards/InventoryWorthDrawer"), { ssr: false, loading: drawerLoading });
const TaxToolsOverlay = dynamic(() => import("./TaxSummary").then((module) => module.TaxToolsOverlay), { ssr: false, loading: drawerLoading });
const BusinessIntelDrawer = dynamic(() => import("./stat-cards/BusinessIntelDrawer"), { ssr: false, loading: drawerLoading });
import { CriticalAlerts } from "./CriticalAlerts";
import { CategoryVolumePieBody } from "./CategoryVolumePie";
import { VoluntaryDenyHotList } from "./insights/VoluntaryDenyHotList";
import { CapacityGapAlert } from "./insights/CapacityGapAlert";
import { ItemUtilizationRanking } from "./insights/ItemUtilizationRanking";
import { BelowMinimumCounter } from "./insights/BelowMinimumCounter";
import { WeeklyRevenueSparkline } from "./insights/WeeklyRevenueSparkline";
import { ConversationFunnel } from "./ConversationFunnel";
import { ChannelResponseRateCard } from "./ChannelResponseRateCard";
import { UtilityBar } from "./UtilityBar";
import { StatPackingGrid } from "./StatPackingGrid";
import { WidgetErrorBoundary } from "./WidgetErrorBoundary";
import WallE from "./WallE/WallE";
import { londonTime, londonToday } from "../../../convex/lib/effectiveDates";
import { isOpenPendingReviewBooking } from "../../../convex/lib/pending_review_queue";
import { compareQuickReplies } from "../../../convex/lib/quick_reply_sort";

// Live poller freshness (2026-07-12). getStatsDrawerData no longer overlays
// sync_state (severed so the megaquery stops re-running for every tab on every
// 15-min poll); the Scanner card reads this dedicated 3-doc query instead.
// String ref because the committed _generated api types don't include the new
// function yet — same pattern as ReplyInbox/SettingsDrawer refs.
const scannerFreshnessRef = makeFunctionReference<"query">("dashboard:getScannerFreshness");
type ScannerFreshness = {
  last_scan_at: number | null;
  last_scan_source: string | null;
  last_run_succeeded: boolean | null;
  rows_upserted_last: number;
};

function fmtGbp(n: number): string {
  if (n >= 1000) return "£" + (n / 1000).toFixed(1) + "k";
  return "£" + n.toFixed(0);
}

function fmtGbpFull(n: number): string {
  return "£" + Math.round(n).toLocaleString("en-GB");
}
function fmtGbpExact(n: number): string {
  return "£" + n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function SegmentedBar({
  ongoing,
  upcoming,
  pending,
}: { ongoing: number; upcoming: number; pending: number }) {
  const total = ongoing + upcoming + pending;
  if (total === 0) return null;
  const pct = (n: number) => (n > 0 ? Math.max(3, (n / total) * 100) : 0);
  const raw = [pct(ongoing), pct(upcoming), pct(pending)];
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  const [wO, wU, wP] = raw.map((p) => (p / sum) * 100);
  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-900/60">
      {wO > 0 && <div style={{ width: `${wO}%`, background: "linear-gradient(90deg,#f59e0b,#fbbf24)" }} />}
      {wU > 0 && <div style={{ width: `${wU}%`, background: "linear-gradient(90deg,#a78bfa,#8b5cf6)" }} />}
      {wP > 0 && <div style={{ width: `${wP}%`, background: "linear-gradient(90deg,#f472b6,#ec4899)" }} />}
    </div>
  );
}

function ConfirmedBar({
  done,
  active,
  upcoming,
  pending,
  claims,
}: { done: number; active: number; upcoming: number; pending: number; claims: number }) {
  const total = done + active + upcoming + pending + claims;
  if (total === 0) return null;
  const pct = (n: number) => (n > 0 ? Math.max(3, (n / total) * 100) : 0);
  const raw = [pct(done), pct(active), pct(upcoming), pct(pending), pct(claims)];
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  const [wD, wA, wU, wP, wC] = raw.map((p) => (p / sum) * 100);
  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-900/60">
      {wD > 0 && <div style={{ width: `${wD}%`, background: "linear-gradient(90deg,#22c55e,#34d399)" }} />}
      {wA > 0 && <div style={{ width: `${wA}%`, background: "linear-gradient(90deg,#f59e0b,#fbbf24)" }} />}
      {wU > 0 && <div style={{ width: `${wU}%`, background: "linear-gradient(90deg,#a78bfa,#8b5cf6)" }} />}
      {wP > 0 && <div style={{ width: `${wP}%`, background: "linear-gradient(90deg,#f472b6,#ec4899)" }} />}
      {wC > 0 && (
        <div
          style={{
            width: `${wC}%`,
            // Match LifetimeRevenue's grad-damage white-bar (rgba 0.85 → translucent),
            // plus a subtle inset border so pure white reads on a light dark slate bg.
            background: "linear-gradient(180deg, rgba(255,255,255,0.92), rgba(255,255,255,0.78))",
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.35)",
          }}
        />
      )}
    </div>
  );
}

function ProgressBar({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-900/60">
      <div
        className="h-full rounded-full"
        style={{
          width: `${clamped}%`,
          background: "linear-gradient(90deg,#10b981,#22c55e)",
          boxShadow: "0 0 8px rgba(34,197,94,0.4)",
        }}
      />
    </div>
  );
}

function Dot({ color }: { color: string }) {
  return <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: color }} />;
}

function StatsGridSkeleton() {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-4 mt-4">
      {Array.from({ length: 16 }).map((_, i) => (
        <div key={i} className="h-20 rounded-2xl bg-slate-900/40 animate-pulse" />
      ))}
    </div>
  );
}

// Hero sizing is defined in widget-registry.ts:
//   - HERO_SPANS: explicit { col, row } per widget id (supports 2x2 etc).
//   - HERO_IDS: legacy 1-row col-span-2 widgets (backwards compat fallback).
// Tailwind safelist: keep col-span-2 / row-span-2 reachable so JIT emits them.
// (used as string literals below: "col-span-2", "row-span-2")

function PendingReviewPanel({ rentals, otherAccountNewBookingCount }: { rentals: Array<{
  reservation_id: string;
  thread_id: string;
  created_at: number;
  account_slug: string;
  renter_name?: string | null;
  item_names_summary?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  return_date?: string | null;
  return_time?: string | null;
  net_gbp?: number | null;
  order_step?: string | null;
  last_renter_msg_at: number;
}>; otherAccountNewBookingCount: number }) {
  const { activeAccountSlug, setActiveAccountSlug } = useAccount();
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const threadIds = rentals.map((rental) => rental.thread_id);
  const availabilityRows = useQuery(api.replyInbox.getPendingReviewAvailability,
    threadIds.length ? { thread_ids: threadIds } : "skip") as Array<{
      thread_id: string;
      availability: { status: "available" | "conflict" | "unknown"; items: Array<{ name: string; requested: number; total_units: number; free: number; available: boolean | null }> } | null;
    } & { stock_snapshot_stale?: boolean }> | undefined;
  const availabilityPending = threadIds.length > 0 && availabilityRows === undefined;
  const availabilitySnapshotStale = availabilityRows?.some((row) => row.stock_snapshot_stale) ?? false;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const availabilityByThread = new Map((availabilityRows ?? []).map((row) => [row.thread_id, row.availability]));
  const prioritizedRentals = rentals.map((rental) => ({
    ...rental,
    availability: availabilityByThread.get(rental.thread_id) ?? null,
  })).sort((a, b) => compareQuickReplies(
    { thread_id: a.thread_id, last_sender: "renter", last_renter_msg_at: a.last_renter_msg_at,
      last_activity_at: a.last_renter_msg_at, request_created_at: a.created_at,
      net_to_owner_gbp: a.net_gbp ?? null, estimate_earnings_gbp: null, availability: a.availability },
    { thread_id: b.thread_id, last_sender: "renter", last_renter_msg_at: b.last_renter_msg_at,
      last_activity_at: b.last_renter_msg_at, request_created_at: b.created_at,
      net_to_owner_gbp: b.net_gbp ?? null, estimate_earnings_gbp: null, availability: b.availability },
    "priority", now.getTime(),
  ));
  const openRentals = prioritizedRentals.filter((rental) => isOpenPendingReviewBooking({
    status: "pending_review",
    order_step: rental.order_step,
    end_date: rental.end_date,
    return_date: rental.return_date,
    return_time: rental.return_time,
  }, londonToday(), londonTime(now)));
  const availablePreview = openRentals.filter((rental) => rental.availability?.status === "available").slice(0, 2);
  const visibleRentals = showAll ? openRentals : availablePreview;
  const hasHiddenRentals = openRentals.length > visibleRentals.length;

  return (
    <section className="rounded-xl border border-sky-500/20 bg-sky-500/[0.04] p-2" aria-label="Bookings awaiting confirmation">
      <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="text-xs font-bold uppercase tracking-wider text-sky-300">Bookings awaiting confirmation</h2>
          <span className="rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] font-semibold text-sky-300">{openRentals.length}</span>
      </div>
      {!openRentals.length && !otherAccountNewBookingCount && <p className="text-xs text-slate-400">No bookings awaiting confirmation</p>}
      {activeAccountSlug && otherAccountNewBookingCount > 0 && (
        <div className={`flex items-center justify-between gap-3 text-xs text-sky-100 ${openRentals.length ? "mb-2 border-b border-sky-500/10 pb-2" : ""}`} role="status">
          <span>{otherAccountNewBookingCount} new booking{otherAccountNewBookingCount === 1 ? "" : "s"} arrived in other accounts in the last 24 hours.</span>
          <button
            type="button"
            className="shrink-0 font-semibold text-sky-300 underline underline-offset-2 hover:text-sky-200"
            onClick={() => setActiveAccountSlug(null)}
          >
            View all accounts
          </button>
        </div>
      )}
      {!showAll && availabilityPending && <p className="text-[10px] text-slate-500">Checking live availability…</p>}
      {availabilitySnapshotStale && <p className="text-[10px] text-amber-300" role="status">Website stock data needs refresh; availability is unconfirmed. Refresh the dashboard after the source sync runs.</p>}
      {!showAll && !availabilityPending && !availabilitySnapshotStale && !availablePreview.length && openRentals.length > 0 && <p className="text-[10px] text-slate-500">No confirmed available bookings need a reply right now.</p>}
      {visibleRentals.length > 0 && <div className="space-y-1">
        {visibleRentals.map((rental) => (
          <button key={rental.thread_id} type="button" onClick={() => window.dispatchEvent(new CustomEvent("rm-open-thread", { detail: rental.thread_id }))}
            className="flex w-full min-w-0 items-center justify-between gap-3 rounded-lg border border-white/5 bg-slate-950/30 px-2 py-1.5 text-left text-xs hover:border-sky-400/30 hover:bg-slate-900/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400">
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-slate-200">{rental.renter_name || rental.item_names_summary || "New booking"}</span>
                {now.getTime() - rental.created_at < 24 * 60 * 60 * 1000 && (
                  <span className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300">
                    New · {new Date(rental.created_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
                  </span>
                )}
              </div>
              <div className="truncate text-[10px] text-slate-500">
                {rental.account_slug.replaceAll("_", " ")} · {rental.item_names_summary || "Items pending"} · {rental.start_date || "Date pending"}{rental.end_date && rental.end_date !== rental.start_date ? `–${rental.end_date}` : ""}
              </div>
              {showAll && <div className={`truncate text-[10px] ${rental.availability?.status === "available" ? "text-emerald-300" : rental.availability?.status === "conflict" ? "text-rose-300" : "text-amber-300"}`}>
                {rental.availability?.status === "available" ? "Available" : rental.availability?.status === "conflict" ? "Stock conflict" : "Availability unknown"}
                {(rental.availability?.items.length ?? 0) > 0 && ` · ${rental.availability!.items.map((item) => `${item.name} ${item.free}/${item.total_units} free`).join(", ")}`}
              </div>}
            </div>
            {rental.net_gbp != null && <span className="shrink-0 text-sky-300">{fmtGbpFull(rental.net_gbp)}</span>}
          </button>
        ))}
      </div>}
      {hasHiddenRentals && (
        <div className="mt-2 border-t border-sky-500/10 pt-1.5 text-right">
          <button
            type="button"
            aria-expanded={showAll}
            className="text-[11px] font-semibold text-sky-300 hover:text-sky-200"
            onClick={() => setShowAll((expanded) => !expanded)}
          >
            {showAll ? "Show top available bookings" : `Show all ${openRentals.length} bookings`}
          </button>
        </div>
      )}
    </section>
  );
}

export function StatsGrid() {
  return (
    <WidgetErrorBoundary label="Other dashboard stats">
      <StatsGridDetails />
    </WidgetErrorBoundary>
  );
}

function StatsGridDetails() {
  const { activeAccountSlug } = useAccount();
  const { isAuthenticated } = useConvexAuth();
  const owner = useQuery(api.auth.state, isAuthenticated ? {} : "skip");
  const stockReviews = useQuery(api.websiteVerification.stockReviews,
    owner?.isOwner && (activeAccountSlug === null || activeAccountSlug === "dbcinema_web") ? {} : "skip");
  const rentalHeadlines = useQuery(api.dashboard.getRentalHeadlineCoreStats, {
    accountSlug: activeAccountSlug,
  });
  const rentalPendingReview = useQuery(api.dashboard.getRentalPendingReviewStats, {
    accountSlug: activeAccountSlug,
  });
  const { layout, isStatHidden, reorderStats } = useEditMode();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [catVolExpanded, setCatVolExpanded] = useState(false);
  // Insurance Claims is no longer an inline drawer — clicking the card opens a
  // full-screen modal board (2-col card grid). Scoped to insurance only; all
  // other stat cards keep the inline ExpandableStatCard expand behaviour.
  const [insuranceModalOpen, setInsuranceModalOpen] = useState(false);
  const [taxModalOpen, setTaxModalOpen] = useState(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const rawData = useStableQuery(api.dashboard.getStatsDrawerData, {
    accountSlug: activeAccountSlug,
  });
  // Do not retain the last account's totals while this query switches account.
  // Also avoid presenting old MV values as if they were current while the live
  // headline subscription is still resolving.
  const hasLiveRentalHeadlines = rentalHeadlines !== undefined;
  const reportingMonth = useReportingMonth();
  const verificationLosses = useDashboardHome().data?.verificationLosses as
    | { failed_security_checks_count?: number; expected_rent_lost_gbp?: number; unvalued_count?: number; scheduled_month?: string }
    | undefined;
  // Pass 10b (2026-05-25) — drawer drill-down rentals split into a
  // separate MV row. Fetch only when a drawer is currently expanded so
  // the headline subscription stays at ~6KB instead of ~78KB. Drawers
  // need rentals only for the {active, ongoing, upcoming, confirmed}
  // cards — other expanded cards (insurance, vacation, etc.) don't
  // require the rentals payload.
  const RENTAL_DRAWER_IDS = new Set(["active", "ongoing", "upcoming", "confirmed"]);
  const needsRentals = expandedId !== null && RENTAL_DRAWER_IDS.has(expandedId);
  const rentalsRow = useStableQuery(
    api.mv.stats_drawer.getRentals,
    needsRentals ? { account: activeAccountSlug ?? "all" } : "skip",
  ) as { rentals?: { active?: unknown[]; ongoing?: unknown[]; upcoming?: unknown[]; confirmed?: unknown[] } } | undefined | null;
  const embeddedActiveRows = (rawData as { active?: { rentals?: unknown } } | undefined)?.active?.rentals;
  const cachedActiveRows = rentalsRow?.rentals?.active ?? (Array.isArray(embeddedActiveRows) ? embeddedActiveRows : undefined);
  const cachedVerificationIds = useMemo(() => {
    if (expandedId !== "active" || !Array.isArray(cachedActiveRows)) return [];
    return [...new Set(cachedActiveRows.flatMap((entry) => {
      const row = entry as { kind?: string; calendar_reservation_id?: Id<"reservations"> };
      return row.kind === "pending" && row.calendar_reservation_id ? [row.calendar_reservation_id] : [];
    }))];
  }, [cachedActiveRows, expandedId]);
  // The pending-reply inbox omits bookings the team has already responded to.
  // Check the lifecycle of the cached rows directly, even beyond the live headline's display limit.
  const liveVerificationStates = useQuery(
    api.dashboard.getActiveVerificationStates,
    cachedVerificationIds.length ? { accountSlug: activeAccountSlug, reservationIds: cachedVerificationIds } : "skip",
  );
  // Scanner freshness pill data — live (re-reads 3 sync_state docs per poll).
  // Falls back to the MV snapshot's scanner block until the first result lands.
  const scannerLive = useStableQuery(scannerFreshnessRef, {}) as ScannerFreshness | undefined;

  const cards = useMemo<Record<string, ReactElement> | null>(() => {
    // The broad drawer snapshot can exceed Convex's read/time limits as the
    // reservation history grows. The two headline cards have their own small,
    // reactive queries; let those cards render from that source even when the
    // unrelated snapshot is still loading or has failed. Otherwise a failure
    // in the broad report made Active Rentals and Expected Monthly disappear
    // together, despite their live queries already having fresh results.
    if (!rawData) {
      if (!rentalHeadlines) return null;

      const active = {
        ...rentalHeadlines.active,
        pending_count: 0,
        pending_next_month_count: 0,
      };
      const monthly = {
        ...rentalHeadlines.monthly,
        pending_review_value_gbp: reportForMonth(rentalHeadlines.monthly.month, rentalPendingReview)?.month_value_gbp ?? 0,
        missed: verificationLosses,
      };
      const toggle = (id: string) =>
        setExpandedId((prev) => (prev === id ? null : id));

      const fallbackCards: Record<string, ReactElement> = {
        active: (
          <ExpandableStatCard
            id="active"
            label="Active Rentals"
            value={active.total}
            valueColor="blue"
            accentColor="blue"
            hero
            isExpanded={expandedId === "active"}
            onToggle={() => toggle("active")}
            subtitle={(
              <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                <span className="inline-flex items-center gap-1 text-amber-300"><Dot color="#f59e0b" />{active.ongoing_count} ongoing</span>
                <span className="text-slate-600">+</span>
                <span className="inline-flex items-center gap-1 text-violet-300"><Dot color="#a78bfa" />{active.upcoming_count} upcoming</span>
              </span>
            )}
            headerExtra={<SegmentedBar ongoing={active.ongoing_count} upcoming={active.upcoming_count} pending={0} />}
          >
            <ActiveDrawer data={active as any} />
          </ExpandableStatCard>
        ),
        monthly: (
          <ExpandableStatCard
            id="monthly"
            label="Expected Monthly"
            value={fmtGbpFull(monthly.projected)}
            valueColor="green"
            accentColor="green"
            subtitle={<div>£{Math.round(monthly.avg_daily_rate)}/day avg · {monthly.days_remaining}d left</div>}
            isExpanded={expandedId === "monthly"}
            onToggle={() => toggle("monthly")}
            headerExtra={(
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">Confirmed: <span className="text-emerald-300 font-semibold">{fmtGbpFull(monthly.confirmed_revenue)}</span></span>
                  <span className="text-slate-400"><span className="text-emerald-300 font-semibold">{monthly.pct_of_target}%</span> of usual month</span>
                </div>
                {(monthly.pending_review_value_gbp ?? 0) > 0 && <div className="text-right text-[10px] text-sky-300">{fmtGbpFull(monthly.pending_review_value_gbp)} in bookings awaiting confirmation this month</div>}
                <ProgressBar pct={monthly.pct_of_target} />
                <div className="text-[10px] text-slate-500">{fmtGbpFull(monthly.expected_additional_gbp ?? Math.max(0, monthly.projected - monthly.confirmed_revenue))} additional bookings expected</div>
              </div>
            )}
          >
            <MonthlyDrawer data={monthly as any} />
          </ExpandableStatCard>
        ),
      };
      if (rentalPendingReview) {
        fallbackCards.pending_review = (
          <WidgetErrorBoundary label="Bookings awaiting confirmation">
            <PendingReviewPanel
              rentals={rentalPendingReview.rentals}
              otherAccountNewBookingCount={rentalPendingReview.other_account_new_booking_count}
            />
          </WidgetErrorBoundary>
        );
      }
      return fallbackCards;
    }
    // Merge the split rentals back into the data shape that drawer
    // components expect (data.active.rentals, etc.). Four states:
    //   1. Drawer collapsed: rentalsRow is "skip" → empty arrays (unused).
    //   2. Drawer expanded + MV row available: rentalsRow.rentals.X.
    //   3. Active Rentals uses its small live query so fresh bookings appear
    //      even if the broad stats snapshot is stale.
    //   4. Cold-start fallback path: rawData itself was a live compute
    //      that included the embedded rentals → use those.
    const r = rentalsRow?.rentals;
    const rawAsAny = rawData as any;
    const pickRentals = (card: "ongoing" | "upcoming" | "confirmed") => {
      if (r?.[card]) return r[card];
      // Cold-start safety: live-compute fallback embeds rentals inline.
      if (Array.isArray(rawAsAny?.[card]?.rentals)) return rawAsAny[card].rentals;
      return [];
    };
    const verificationById = new Map(liveVerificationStates?.map((row) => [row.reservationId, row]));
    const snapshotActiveRentals = ((cachedActiveRows ?? []) as Array<Record<string, any> & {
      reservation_id?: string;
      calendar_reservation_id?: Id<"reservations">;
      kind?: string;
    }>).flatMap((row) => {
      if (row.kind === "review") return [];
      if (row.kind !== "pending" || !row.calendar_reservation_id) return [row];
      const current = verificationById.get(row.calendar_reservation_id);
      if (!current) return [row];
      if (!current.pending) return [];
      return [current.website ? { ...row, ...current.website } : row];
    });
    const liveActiveRentals = rentalHeadlines?.active.rentals;
    const livePendingReviewRentals = rentalPendingReview?.rentals ?? [];
    const cachedActiveById = new Map(
      snapshotActiveRentals.filter((row) => row.reservation_id).map((row) => [row.reservation_id, row]),
    );
    const displayedLiveActiveRentals = liveActiveRentals?.map((live) => {
      const cached = cachedActiveById.get(live.reservation_id);
      if (!cached || live.authoritative_website_kit) return live;
      const liveFields = live as typeof live & Record<string, any>;
      return {
        ...cached,
        ...liveFields,
        item_tiles: liveFields.item_tiles?.length ? liveFields.item_tiles : cached.item_tiles,
        item_image_tiles: liveFields.item_image_tiles?.length ? liveFields.item_image_tiles : cached.item_image_tiles,
        photo_url: liveFields.photo_url ?? cached.photo_url,
        master_image_url: liveFields.master_image_url ?? cached.master_image_url,
      };
    });
    const activeRentals = liveActiveRentals
      ? [
          ...(displayedLiveActiveRentals ?? []),
          ...snapshotActiveRentals.filter((row) =>
            row.kind === "pending" &&
            !liveActiveRentals.some((live) => live.reservation_id === row.reservation_id ||
              live.calendar_reservation_id === row.calendar_reservation_id),
          ),
        ]
      : snapshotActiveRentals;
    const data = {
      ...rawData,
      monthly: {
        ...rawAsAny.monthly,
        ...(rentalHeadlines?.monthly ?? {}),
        confirmed_revenue: rentalHeadlines?.monthly.confirmed_revenue ?? rawAsAny.monthly.confirmed_revenue,
        pending_review_value_gbp: reportForMonth(rentalHeadlines?.monthly.month ?? rawAsAny.monthly.month, rentalPendingReview)?.month_value_gbp ?? 0,
        missed: verificationLosses ?? rawAsAny.monthly.missed,
      },
      active: {
        ...rawAsAny.active,
        ...(rentalHeadlines?.active ?? {}),
        rentals: activeRentals,
      },
      ongoing: { ...rawAsAny.ongoing, rentals: pickRentals("ongoing") },
      upcoming: { ...rawAsAny.upcoming, rentals: pickRentals("upcoming") },
      confirmed: {
        ...rawAsAny.confirmed,
        // Keep Month Confirmed live too. The broad dashboard snapshot is
        // deliberately refreshed less often, while the independent headline
        // query already tracks confirmed revenue from current reservations.
        // The live headline already includes insurance payouts credited to this month.
        month_revenue: rentalHeadlines?.monthly.confirmed_revenue ?? rawAsAny.confirmed?.month_revenue,
        claims_value_gbp: rentalHeadlines?.monthly.claims_value_gbp ?? rawAsAny.confirmed?.claims_value_gbp ?? 0,
        rentals: pickRentals("confirmed"),
      },
    } as any;
    const toggle = (id: string) =>
      setExpandedId((prev) => (prev === id ? null : id));

    return {
      pending_review: (
        <WidgetErrorBoundary label="Bookings awaiting confirmation">
          <PendingReviewPanel
            rentals={livePendingReviewRentals}
            otherAccountNewBookingCount={rentalPendingReview?.other_account_new_booking_count ?? 0}
          />
        </WidgetErrorBoundary>
      ),
      channel_response_rates: <ChannelResponseRateCard />,
      conversation_funnel: <ConversationFunnel compact />,
      active: (
        <ExpandableStatCard
          id="active"
          label="Active Rentals"
          value={data.active.total}
          valueColor="blue"
          accentColor="blue"
          hero
          isExpanded={expandedId === "active"}
          onToggle={() => toggle("active")}
          subtitle={(() => {
            const pendingNextMonth = data.active.pending_next_month_count ?? 0;
            return (
              <span className="block">
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                  <span className="inline-flex items-center gap-1 text-amber-300">
                    <Dot color="#f59e0b" />
                    <span className="font-semibold">{data.active.ongoing_count}</span> ongoing
                  </span>
                  <span className="text-slate-600">+</span>
                  <span className="inline-flex items-center gap-1 text-violet-300">
                    <Dot color="#a78bfa" />
                    <span className="font-semibold">{data.active.upcoming_count}</span> upcoming
                  </span>
                  {data.active.pending_count > 0 && (
                    <>
                      <span className="text-slate-600">+</span>
                      <span className="inline-flex items-center gap-1 text-pink-300">
                        <Dot color="#ec4899" />
                        <span className="font-semibold">{data.active.pending_count}</span> pending
                      </span>
                    </>
                  )}
                </span>
                {data.active.pending_count > 0 && pendingNextMonth > 0 && (
                  <span className="block text-[10px] text-zinc-500 mt-0.5 leading-tight">
                    incl. {pendingNextMonth} starting next month
                  </span>
                )}
              </span>
            );
          })()}
          headerExtra={
            <SegmentedBar
              ongoing={data.active.ongoing_count}
              upcoming={data.active.upcoming_count}
              pending={data.active.pending_count}
            />
          }
        >
          <ActiveDrawer data={data.active as any} />
        </ExpandableStatCard>
      ),
      earnings: (
        <ExpandableStatCard
          id="earnings"
          label="Earnings Today"
          value={fmtGbp(data.earnings.today)}
          valueColor="green"
          accentColor="green"
          subtitle={`Week: ${fmtGbp(data.earnings.week)} net`}
          isExpanded={expandedId === "earnings"}
          onToggle={() => toggle("earnings")}
        >
          <EarningsDrawer data={data.earnings} />
        </ExpandableStatCard>
      ),
      monthly: (
        <ExpandableStatCard
          id="monthly"
          label="Expected Monthly"
          value={fmtGbpFull(data.monthly.projected)}
          valueColor="green"
          accentColor="green"
          subtitle={(() => {
            return (
              <div>£{Math.round(data.monthly.avg_daily_rate)}/day avg · {data.monthly.days_remaining}d left</div>
            );
          })()}
          isExpanded={expandedId === "monthly"}
          onToggle={() => toggle("monthly")}
          headerExtra={
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400">
                  Confirmed: <span className="text-emerald-300 font-semibold">{fmtGbpFull(data.monthly.confirmed_revenue)}</span>
                </span>
                <span className="text-slate-400">
                  <span className="text-emerald-300 font-semibold">{data.monthly.pct_of_target}%</span> of usual month
                </span>
              </div>
              {(data.monthly.pending_review_value_gbp ?? 0) > 0 && (
                <div className="text-right text-[10px] text-sky-300">
                  {fmtGbpFull(data.monthly.pending_review_value_gbp)} in bookings awaiting confirmation this month
                </div>
              )}
              <ProgressBar pct={data.monthly.pct_of_target} />
              <div className="text-[10px] text-slate-500">
                {fmtGbpFull(data.monthly.expected_additional_gbp ?? Math.max(0, data.monthly.projected - data.monthly.confirmed_revenue))} additional bookings expected
              </div>
              {data.monthly.missed && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-md border border-rose-500/30 bg-rose-500/[0.09] px-2 py-1.5 text-[11px] text-rose-200">
                  <span className="font-bold text-rose-300">
                    {data.monthly.missed.failed_security_checks_count} failed verification
                  </span>
                  <span className="font-semibold text-rose-200">
                    {fmtGbpFull(data.monthly.missed.expected_rent_lost_gbp)} {data.monthly.missed.unvalued_count > 0 ? "known value lost" : "booking value lost"}
                    {data.monthly.missed.unvalued_count > 0 && <span className="block text-[9px] font-normal">{data.monthly.missed.unvalued_count} price unavailable</span>}
                  </span>
                </div>
              )}
            </div>
          }
        >
          <MonthlyDrawer data={data.monthly} />
        </ExpandableStatCard>
      ),
      confirmed: (
        <ExpandableStatCard
          id="confirmed"
          label="Month Confirmed"
          value={fmtGbpFull(data.confirmed.month_revenue)}
          valueColor="green"
          accentColor="purple"
          valueSuffix={
            data.confirmed.pending_value_gbp > 0 ? (
              <span className="text-pink-400">+{fmtGbpFull(data.confirmed.pending_value_gbp)}</span>
            ) : undefined
          }
          subtitle={(
            <span className="block">
              {data.confirmed.pending_count > 0 && (
                <span className="block text-pink-400 text-[11px] font-medium leading-tight">pending</span>
              )}
              <span className="block text-slate-400 text-[11px] leading-tight mt-0.5">
                {data.confirmed.done_count} done, {data.confirmed.active_count} active, {data.confirmed.upcoming_count} upcoming · {data.confirmed.total_rentals} rentals
              </span>
              <span className="block text-slate-400 text-[11px] leading-tight mt-1">
                Rentals {fmtGbpExact(data.confirmed.month_revenue - (data.confirmed.claims_value_gbp ?? 0))} · compensation {fmtGbpExact(data.confirmed.claims_value_gbp ?? 0)}
              </span>
            </span>
          )}
          isExpanded={expandedId === "confirmed"}
          onToggle={() => toggle("confirmed")}
          headerExtra={
            <div className="space-y-1.5">
              <ConfirmedBar
                done={data.confirmed.done_count}
                active={data.confirmed.active_count}
                upcoming={data.confirmed.upcoming_count}
                pending={data.confirmed.pending_count}
                claims={(data.confirmed as any).claims_count ?? 0}
              />
              <div className="flex flex-wrap gap-x-2 gap-y-1 text-[10px]">
                {data.confirmed.done_count > 0 && (
                  <span className="inline-flex items-center gap-1 text-emerald-300"><Dot color="#22c55e" />{data.confirmed.done_count} done</span>
                )}
                {data.confirmed.active_count > 0 && (
                  <span className="inline-flex items-center gap-1 text-amber-300"><Dot color="#f59e0b" />{data.confirmed.active_count} active</span>
                )}
                {data.confirmed.upcoming_count > 0 && (
                  <span className="inline-flex items-center gap-1 text-violet-300"><Dot color="#a78bfa" />{data.confirmed.upcoming_count} upcoming</span>
                )}
                {data.confirmed.pending_count > 0 && (
                  <span className="inline-flex items-center gap-1 text-pink-300"><Dot color="#ec4899" />{data.confirmed.pending_count} pending</span>
                )}
                {((data.confirmed as any).claims_count ?? 0) > 0 && (
                  <span className="inline-flex items-center gap-1 text-slate-100"><Dot color="#ffffff" />{(data.confirmed as any).claims_count} claims</span>
                )}
              </div>
            </div>
          }
        >
          <ConfirmedDrawer data={data.confirmed as any} />
        </ExpandableStatCard>
      ),
      scanner: (() => {
        // Prefer the live getScannerFreshness result (real seconds-ago); the
        // MV snapshot's scanner block is only the fallback for the first render.
        const scanner = (scannerLive ?? data.scanner) as ScannerFreshness;
        return (
          <ExpandableStatCard
            id="scanner"
            label="Scanner"
            value={scanner.last_run_succeeded ? "Active" : "Idle"}
            valueColor="blue"
            subtitle={
              scanner.last_scan_at
                ? `Last: ${new Date(scanner.last_scan_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`
                : "No scan yet"
            }
            isExpanded={expandedId === "scanner"}
            onToggle={() => toggle("scanner")}
          >
            <ScannerDrawer data={scanner} />
          </ExpandableStatCard>
        );
      })(),
      insurance: (
        <ExpandableStatCard
          id="insurance"
          label="Insurance Claims"
          value={data.insurance.open_count}
          valueColor={data.insurance.open_count > 0 ? "amber" : "green"}
          accentColor={data.insurance.open_count > 0 ? "amber" : "green"}
          subtitle={
            data.insurance.open_count > 0
              ? `£${Math.round(data.insurance.open_amount_gbp).toLocaleString("en-GB")} at risk · ${data.insurance.settled_count_ytd} settled YTD`
              : data.insurance.total_count > 0
                ? `All clear · ${data.insurance.settled_count_ytd} settled YTD`
                : "No claims yet"
          }
          isExpanded={false}
          onToggle={() => setInsuranceModalOpen(true)}
        />
      ),
      ongoing: (
        <ExpandableStatCard
          id="ongoing"
          label="Ongoing"
          value={data.ongoing.count}
          valueColor="amber"
          hero
          isExpanded={expandedId === "ongoing"}
          onToggle={() => toggle("ongoing")}
        >
          <OngoingDrawer data={data.ongoing as any} />
        </ExpandableStatCard>
      ),
      upcoming: (
        <ExpandableStatCard
          id="upcoming"
          label="Upcoming"
          value={data.upcoming.count}
          valueColor="purple"
          hero
          isExpanded={expandedId === "upcoming"}
          onToggle={() => toggle("upcoming")}
        >
          <UpcomingDrawer data={data.upcoming as any} />
        </ExpandableStatCard>
      ),
      ai_boost: (() => {
        const aiBoost = (data.ai_boost ?? {}) as {
          current_month?: {
            hard_gbp?: number; soft_gbp?: number; soft_credit_gbp?: number;
            assisted_gbp?: number; baseline_gbp?: number;
            hard_count?: number; soft_count?: number; assisted_count?: number; baseline_count?: number;
            total_credit_gbp?: number;
          };
          prior_3mo_median_gbp?: number;
          delta_vs_p3m_gbp?: number;
          delta_vs_p3m_pct?: number;
          confidence?: "low" | "med" | "high";
          sample_count?: number;
          drilldown_reservation_ids?: string[];
          total_uplift_gbp?: number;
          breakdown?: Array<{ label?: string; count?: number; gbp?: number; weight?: number }>;
        };
        const cm = aiBoost.current_month ?? {};
        const totalCredit = cm.total_credit_gbp ?? aiBoost.total_uplift_gbp ?? 0;
        const sampleCount = aiBoost.sample_count ?? 0;
        const hardCount = cm.hard_count ?? 0;
        const softCount = cm.soft_count ?? 0;
        const dGbp = aiBoost.delta_vs_p3m_gbp ?? 0;
        const dPct = aiBoost.delta_vs_p3m_pct ?? 0;
        const conf = aiBoost.confidence ?? "low";
        const confColor =
          conf === "high" ? "text-emerald-300 bg-emerald-500/20 border-emerald-500/40" :
          conf === "med" ? "text-blue-300 bg-blue-500/20 border-blue-500/40" :
          "text-amber-300 bg-amber-500/20 border-amber-500/40";

        const noData = sampleCount === 0 && totalCredit === 0;
        const value = noData ? "—" : fmtGbp(totalCredit);
        const arrow = dGbp >= 0 ? "▲" : "▼";
        const deltaColor = dGbp >= 0 ? "text-emerald-400" : "text-rose-400";
        const subtitleNode = noData ? (
          <span className="text-[10px] text-slate-500 italic">No AI decisions yet this month</span>
        ) : (
          <span className="flex flex-col gap-0.5 text-[10px] leading-tight">
            <span className="text-slate-400">Hard {hardCount} · Soft {softCount}</span>
            <span className="flex items-center gap-1">
              <span className={deltaColor}>
                {arrow} {dGbp >= 0 ? "+" : ""}£{Math.abs(Math.round(dGbp)).toLocaleString("en-GB")}
                <span className="ml-0.5 text-slate-500">({dPct >= 0 ? "+" : ""}{Math.round(dPct)}%)</span>
              </span>
              <span className={`ml-1 px-1 py-[1px] rounded-full text-[9px] uppercase border ${confColor}`}>{conf}</span>
            </span>
          </span>
        );

        return (
          <ExpandableStatCard
            id="ai_boost"
            label="AI Boost"
            value={value}
            valueColor="green"
            subtitle={subtitleNode}
            isExpanded={expandedId === "ai_boost"}
            onToggle={() => toggle("ai_boost")}
          >
            <AiBoostDrawer data={aiBoost} />
          </ExpandableStatCard>
        );
      })(),
      out_of_stock: (
        <ExpandableStatCard
          id="out_of_stock"
          label="Out of Stock"
          value={data.out_of_stock.count}
          valueColor={data.out_of_stock.count > 0 ? "red" : "green"}
          accentColor={data.out_of_stock.count > 0 ? "red" : undefined}
          subtitle="next 30 days"
          isExpanded={expandedId === "out_of_stock"}
          onToggle={() => toggle("out_of_stock")}
        >
          <OutOfStockDrawer data={data.out_of_stock} />
        </ExpandableStatCard>
      ),
      denied_revenue: (
        <ExpandableStatCard
          id="denied_revenue"
          label="Denied Revenue"
          value={fmtGbp(data.denied_revenue.total_gbp)}
          valueColor={data.denied_revenue.total_gbp > 0 ? "amber" : "blue"}
          accentColor="amber"
          subtitle="all-time declined demand (imported)"
          isExpanded={expandedId === "denied_revenue"}
          onToggle={() => toggle("denied_revenue")}
        >
          <DeniedRevenueDrawer data={data.denied_revenue as any} />
        </ExpandableStatCard>
      ),
      missed_revenue: (
        <ExpandableStatCard
          id="missed_revenue"
          label="Missed Revenue"
          value={fmtGbp(data.missed_revenue.total_gbp)}
          valueColor="red"
          accentColor="red"
          subtitle={(() => {
            const losses = data.missed_revenue.operational_losses;
            const parts = [
              losses?.renter_cancelled_pending_count
                ? `${losses.renter_cancelled_pending_count} renter cancellation${losses.renter_cancelled_pending_count === 1 ? "" : "s"}`
                : null,
              losses?.failed_security_checks_count
                ? `${losses.failed_security_checks_count} failed security check${losses.failed_security_checks_count === 1 ? "" : "s"}`
                : null,
            ].filter((part): part is string => part !== null);
            return parts.length > 0 ? (
              <span className="text-rose-300/70">{parts.join(" · ")} · excluded from £</span>
            ) : "30-day demand estimate";
          })()}
          isExpanded={expandedId === "missed_revenue"}
          onToggle={() => toggle("missed_revenue")}
        >
          <MissedRevenueDrawer data={data.missed_revenue as any} />
        </ExpandableStatCard>
      ),
      vacation: (
        <ExpandableStatCard
          id="vacation"
          label="Vacation Mode"
          value={data.vacation.active_blocks.length > 0 ? "On" : "Off"}
          valueColor={data.vacation.active_blocks.length > 0 ? "amber" : "green"}
          accentColor={data.vacation.active_blocks.length > 0 ? "amber" : undefined}
          subtitle={`${data.vacation.active_blocks.length} block(s)`}
          isExpanded={expandedId === "vacation"}
          onToggle={() => toggle("vacation")}
        >
          <VacationDrawer data={data.vacation as any} />
        </ExpandableStatCard>
      ),
      sell_reco: (
        <ExpandableStatCard
          id="sell_reco"
          label="Sell Recommender"
          value={data.sell_reco.recommendations.length > 0 ? data.sell_reco.recommendations.length : "—"}
          valueColor="amber"
          accentColor="amber"
          subtitle="items to consider"
          isExpanded={expandedId === "sell_reco"}
          onToggle={() => toggle("sell_reco")}
        >
          <SellRecoDrawer data={data.sell_reco as any} />
        </ExpandableStatCard>
      ),
      inventory_worth: (
        <ExpandableStatCard
          id="inventory_worth"
          label="Inventory Worth"
          value={fmtGbp(data.inventory_worth.total_gbp)}
          valueColor="blue"
          accentColor="blue"
          subtitle="acquisition cost"
          isExpanded={expandedId === "inventory_worth"}
          onToggle={() => toggle("inventory_worth")}
        >
          <InventoryWorthDrawer data={data.inventory_worth} />
        </ExpandableStatCard>
      ),
      tax: (
        <ExpandableStatCard
          id="tax"
          label="UK Tax"
          value={data.tax.years.length > 0 ? fmtGbp(data.tax.years[0].estimated_tax) : "—"}
          valueColor="red"
          accentColor="red"
          subtitle="Tax summary & invoice archive"
          isExpanded={false}
          onToggle={() => setTaxModalOpen(true)}
        >
          {null}
        </ExpandableStatCard>
      ),
      business_intel: (
        <ExpandableStatCard
          id="business_intel"
          label="Business Intel"
          value={data.business_intel.kpis.length > 0 ? `${data.business_intel.kpis.length} signals` : "—"}
          valueColor="purple"
          accentColor="purple"
          hero
          isExpanded={expandedId === "business_intel"}
          onToggle={() => toggle("business_intel")}
        >
          <BusinessIntelDrawer data={data.business_intel} />
        </ExpandableStatCard>
      ),
      category_volume: (
        <div
          className="stat-card"
          style={{
            background: "rgba(14,17,28,0.35)",
            backdropFilter: "blur(24px) saturate(1.5)",
            borderRadius: 16,
            padding: 16,
            borderLeft: "3px solid #a78bfa",
          }}
        >
          <CategoryVolumePieBody
            accountSlug={activeAccountSlug}
            expanded={catVolExpanded}
            onToggle={() => setCatVolExpanded((v) => !v)}
          />
        </div>
      ),
      // ── Compact weekly-calendar launcher → opens the CalendarGantt overlay ──
      weekly_calendar: <WeeklyCalendarCard />,
      // ── Phase 7: weekly_metrics insight widgets ──
      voluntary_deny:    <VoluntaryDenyHotList    accountSlug={activeAccountSlug} />,
      capacity_gap:      <CapacityGapAlert        accountSlug={activeAccountSlug} />,
      utilization:       <ItemUtilizationRanking  accountSlug={activeAccountSlug} />,
      below_minimum:     <BelowMinimumCounter     accountSlug={activeAccountSlug} />,
      revenue_sparkline: <WeeklyRevenueSparkline  accountSlug={activeAccountSlug} />,
      // ── Phase 8 — WallE 2x2 hero card (HERO_SPANS.walle) ──
      walle: <WallE accountSlug={activeAccountSlug} />,
      todos: <TodoWidget />,
    };
  }, [rawData, rentalsRow, cachedActiveRows, liveVerificationStates, scannerLive, verificationLosses, rentalHeadlines, rentalPendingReview, expandedId, activeAccountSlug, catVolExpanded]);

  if (!cards) {
    return <StatsGridSkeleton />;
  }

  const visibleIds = layout.statOrder.filter(
    (id) => cards[id] && !isStatHidden(id),
  );

  const handleDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIndex = layout.statOrder.indexOf(String(active.id));
    const newIndex = layout.statOrder.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    reorderStats(arrayMove(layout.statOrder, oldIndex, newIndex));
  };

  return (
    <>
      {stockReviews && <StockReviewNotice rows={stockReviews.rows} hasMore={stockReviews.hasMore} />}
      {!stockReviews && rentalHeadlines?.website_stock_review && <StockReviewCountNotice {...rentalHeadlines.website_stock_review} />}
      <CriticalAlerts
        conflicts={(rawData as any)?.conflicts ?? []}
        blacklist_alerts={(rawData as any)?.blacklist_alerts ?? []}
      />
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={visibleIds} strategy={rectSortingStrategy}>
          <UtilityBar items={[
            { id: "vacation", label: "Vacation Mode", mobileLabel: "Vacation", summary: (rawData as any)?.vacation?.active_blocks?.length ? "On" : "Off", content: <VacationDrawer data={(rawData as any).vacation} /> },
            { id: "todos", label: "To-Do", content: cards.todos },
            { id: "insurance", label: "Insurance Claims", mobileLabel: "Claims", summary: (rawData as any)?.insurance?.open_count ?? 0, content: cards.insurance },
          ].filter((item) => visibleIds.includes(item.id))} renderButton={(id, button) => <EditableWidget id={id} kind="stat" label={STAT_WIDGETS.find((widget) => widget.id === id)?.label ?? id}>{button}</EditableWidget>} />
          <StatPackingGrid>
          {visibleIds.filter((id) => !["vacation", "todos", "insurance"].includes(id)).map((id) => {
            const label = STAT_WIDGETS.find((w) => w.id === id)?.label ?? id;
            const span = HERO_SPANS[id];
            let spanClass = "";
            if (span) {
              // Width is intentional; height follows the measured content.
              spanClass = span.col === 2 ? "col-span-2" : "col-span-1";
            } else if (HERO_IDS.has(id)) {
              // Legacy hero treatment: 2 cols, 1 row (default row height).
              spanClass = "col-span-2";
            }
            if (["conversation_funnel", "channel_response_rates"].includes(id)) {
              spanClass = "col-span-2 min-[380px]:col-span-1";
            }
            return (
              <EditableWidget
                key={id}
                id={id}
                kind="stat"
                label={label}
                className={spanClass}
              >
                <div data-packing-content className="flow-root">{
                  ["active", "monthly", "pending_review"].includes(id) && !hasLiveRentalHeadlines
                    ? <ExpandableStatCard id={id} label={label} value="…" isExpanded={false} onToggle={() => undefined} subtitle="Loading live rental data" />
                    : cards[id]
                }</div>
              </EditableWidget>
            );
          })}
          </StatPackingGrid>
        </SortableContext>
      </DndContext>

      {/* Insurance Claims full-screen modal board — opened from the insurance
          stat card. Rendered at grid level so it overlays the whole dashboard.
          Uses rawData.insurance directly (insurance needs no rentals merge). */}
      {taxModalOpen && <TaxToolsOverlay onClose={() => setTaxModalOpen(false)} />}
      {insuranceModalOpen && (rawData as any)?.insurance && (
        <InsuranceClaimsModal
          data={(rawData as any).insurance}
          onClose={() => setInsuranceModalOpen(false)}
        />
      )}
    </>
  );
}

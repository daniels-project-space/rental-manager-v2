import type { Id } from "../_generated/dataModel";
import { startDateWindow, type PricingAnalyticsInputs } from "./analytics_source_order";

export type PriceRecoRow = {
  pricingRowId: Id<"pricing_catalog">;
  itemId: string | undefined;
  accountSlug: string;
  name: string;
  currentRate: number;
  suggestedRate: number;
  pctChange: number;
  demandSignal: string;
  demandCount: number;
  demandSignature: string;
};

function readResolverItems(r: {
  expanded_items?: Array<{ item_id: string; item_name_canonical: string; qty: number }>;
  resolved_items?: Array<{ item_id: string; item_name_canonical: string; qty?: number }>;
}): Array<{ item_id: string; item_name_canonical: string; qty: number }> {
  if (r.expanded_items && r.expanded_items.length > 0) {
    return r.expanded_items.map((x) => ({
      item_id: x.item_id,
      item_name_canonical: x.item_name_canonical,
      qty: x.qty,
    }));
  }
  return (r.resolved_items ?? []).map((x) => ({
    item_id: x.item_id,
    item_name_canonical: x.item_name_canonical,
    qty: x.qty ?? 1,
  }));
}

export function computePriceRecommendations(
  input: PricingAnalyticsInputs & { accountSlugById?: ReadonlyMap<string, string> },
  accountSlug: string | null,
  now = Date.now(),
) {
  const LOOKBACK_DAYS = 30;
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - LOOKBACK_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  if (!input.accountSlugById) {
    let rows = startDateWindow(input.reservations, cutoffStr);
    if (accountSlug) rows = rows.filter((r) => r.account_slug === accountSlug);
    const counts = new Map<string, number>();
    for (const r of rows) {
      const seen = new Set<string>();
      for (const x of readResolverItems(r)) {
        if (seen.has(x.item_name_canonical)) continue;
        seen.add(x.item_name_canonical);
        counts.set(x.item_name_canonical, (counts.get(x.item_name_canonical) ?? 0) + 1);
      }
    }
    const bestByName = new Map<string, typeof input.pricing[number]>();
    for (const p of input.pricing) {
      if (p.is_bundle || p.marketing_only) continue;
      const old = bestByName.get(p.item_name_canonical);
      if (!old || p.created_at > old.created_at) bestByName.set(p.item_name_canonical, p);
    }
    return Array.from(bestByName.values()).map((p) => {
      const bookings = counts.get(p.item_name_canonical) ?? 0;
      const currentRate = p.daily_price_min;
      if (bookings >= 3) return { itemId: p.item_id, name: p.item_name_canonical, currentRate, suggestedRate: parseFloat((currentRate * 1.15).toFixed(2)), pctChange: 15, demandSignal: bookings + " bookings this month" };
      if (bookings <= 1) return { itemId: p.item_id, name: p.item_name_canonical, currentRate, suggestedRate: parseFloat((currentRate * 0.9).toFixed(2)), pctChange: -10, demandSignal: bookings === 0 ? "No bookings this month" : "Low demand" };
      return null;
    }).filter((r): r is NonNullable<typeof r> => r !== null);
  }

  const todayStr = new Date(now).toISOString().slice(0, 10);
  let reservations = startDateWindow(input.reservations, cutoffStr)
    .filter((r) => (r.start_date ?? "") <= todayStr && ["confirmed", "completed", "active"].includes(r.status));
  if (accountSlug) {
    reservations = reservations.filter((r) => r.account_slug === accountSlug);
  }

  const freqMap = new Map<string, { count: number; ids: string[] }>();
  for (const r of reservations) {
    const seen = new Set<string>();
    for (const x of readResolverItems(r)) {
      if (seen.has(x.item_name_canonical)) continue;
      seen.add(x.item_name_canonical);
      const slug = r.account_slug ?? "";
      const key = `${slug}\u0000${x.item_name_canonical}`;
      const entry = freqMap.get(key) ?? { count: 0, ids: [] };
      entry.count += 1;
      entry.ids.push(String(r._id));
      freqMap.set(key, entry);
    }
  }

  const eligibleRows = input.pricing.filter((p) =>
    !p.is_bundle && !p.marketing_only && p.account_id !== undefined && input.accountSlugById!.has(String(p.account_id)),
  );
  const scopedRows = accountSlug
    ? eligibleRows.filter((p) => input.accountSlugById?.get(String(p.account_id)) === accountSlug)
    : eligibleRows;

  return scopedRows.map((p) => {
    const rowAccountSlug = input.accountSlugById?.get(String(p.account_id));
    const demand = freqMap.get(`${rowAccountSlug ?? ""}\u0000${p.item_name_canonical}`) ?? { count: 0, ids: [] };
    const bookings = demand.count;
    const currentRate = p.daily_price_min;
    const common = {
      pricingRowId: p._id, itemId: p.item_id, accountSlug: rowAccountSlug!,
      name: p.item_name_canonical, currentRate, demandCount: bookings,
      demandSignature: demand.ids.sort().join(","),
    };
    if (bookings >= 3) {
      return {
        ...common,
        suggestedRate: parseFloat((currentRate * 1.15).toFixed(2)),
        pctChange: 15,
        demandSignal: bookings + " bookings this month",
      };
    } else if (bookings <= 1) {
      return {
        ...common,
        suggestedRate: parseFloat((currentRate * 0.9).toFixed(2)),
        pctChange: -10,
        demandSignal: bookings === 0 ? "No bookings this month" : "Low demand",
      };
    }
    return null;
  }).filter((r): r is NonNullable<typeof r> => r !== null);
}

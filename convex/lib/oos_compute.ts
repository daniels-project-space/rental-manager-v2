import type { Doc } from "../_generated/dataModel";

/** The lookAheadDays the dashboard panel always passes (OutOfStockPanel.tsx). */
export const OOS_CANONICAL_LOOKAHEAD_DAYS = 14;

export type OosPanelRow = {
  itemId: string;
  name: string;
  image: string | null;
  nextAvailableDate: string | null;
  activeReservationCount: number;
};

export type OosPoolComponents = Map<string, Array<{ item_id: string; qty: number }>>;

/**
 * Pool bundle-components per `${slug}#${product_id}` — extracted verbatim from
 * the live handler so the mv/widgets refresher shares one build across slugs.
 */
export function buildOosPoolComponents(
  poolRows: Array<Doc<"listing_info_pool">>,
  poolEnabledAccounts: Set<string>,
): OosPoolComponents {
  const poolComponentsByProduct: OosPoolComponents = new Map();
  for (const pr of poolRows) {
    if (!poolEnabledAccounts.has(pr.account_slug)) continue;
    const mo = pr.manual_override;
    const moComps = mo?.bundle_components;
    const comps: Array<{ item_id: string; qty: number }> = [];
    if (moComps && moComps.length > 0) {
      for (const c of moComps) comps.push({ item_id: String(c.item_id), qty: c.qty });
    } else {
      for (const c of pr.bundle_components) {
        if (!c.item_id) continue;
        if (c.source_kind === "comparison_reference") continue;
        if (c.source_kind === "standard_included") continue;
        comps.push({ item_id: String(c.item_id), qty: c.qty });
      }
    }
    if (comps.length > 0) poolComponentsByProduct.set(`${pr.account_slug}#${pr.product_id}`, comps);
  }
  return poolComponentsByProduct;
}

/**
 * Pure per-slug OOS counting — the exact hold-count loop from the live
 * handler, taking pre-collected inputs so the hourly mv/widgets refresher
 * computes all 5 slugs from ONE reservation read. `reservations` must
 * already be filtered to confirmed-with-dates ∩ start<=endStr ∩ end>=today
 * (cross-account); the slug filter happens here to mirror the live order.
 */
export function computeOosForSlug(opts: {
  reservations: Array<Doc<"reservations">>;
  activeItems: Array<Doc<"items">>;
  poolEnabledAccounts: Set<string>;
  poolComponentsByProduct: OosPoolComponents;
  accountSlug: string | null;
  endStr: string;
}): {
  oos: Array<Doc<"items">>;
  holdCounts: Map<string, number>;
  nextAvailMap: Map<string, string>;
} {
  const { activeItems, poolEnabledAccounts, poolComponentsByProduct, accountSlug, endStr } = opts;
  const reservations = accountSlug
    ? opts.reservations.filter((r) => r.account_slug === accountSlug)
    : opts.reservations;

  const itemIdToCanonical = new Map<string, string>();
  for (const i of activeItems) itemIdToCanonical.set(String(i._id), i.name_canonical);
  const canonSet = new Set<string>(activeItems.map((i) => i.name_canonical));

  const holdCounts = new Map<string, number>();
  const nextAvailMap = new Map<string, string>();
  for (const r of reservations) {
    const hItems = (r as { hygglo_items?: Array<{ product_id?: number; qty?: number }> }).hygglo_items ?? [];
    const slug = r.account_slug ?? "";
    let usedPool = false;
    if (hItems.length > 0 && poolEnabledAccounts.has(slug)) {
      for (const h of hItems) {
        if (typeof h.product_id !== "number") continue;
        const comps = poolComponentsByProduct.get(`${slug}#${h.product_id}`);
        if (!comps || comps.length === 0) continue;
        const lineQty = typeof h.qty === "number" && h.qty > 0 ? h.qty : 1;
        for (const c of comps) {
          const canon = itemIdToCanonical.get(c.item_id);
          if (!canon || !canonSet.has(canon)) continue;
          holdCounts.set(canon, (holdCounts.get(canon) ?? 0) + c.qty * lineQty);
          const existing = nextAvailMap.get(canon);
          if (!existing || (r.end_date && r.end_date > existing)) {
            nextAvailMap.set(canon, r.end_date ?? endStr);
          }
          usedPool = true;
        }
      }
    }
    if (usedPool) continue;
    const resolved = (r as { resolved_items?: Array<{ item_name_canonical: string }> }).resolved_items ?? [];
    for (const x of resolved) {
      if (!canonSet.has(x.item_name_canonical)) continue;
      holdCounts.set(x.item_name_canonical, (holdCounts.get(x.item_name_canonical) ?? 0) + 1);
      const existing = nextAvailMap.get(x.item_name_canonical);
      if (!existing || (r.end_date && r.end_date > existing)) {
        nextAvailMap.set(x.item_name_canonical, r.end_date ?? endStr);
      }
    }
  }

  const oos = activeItems.filter(
    (i) =>
      holdCounts.has(i.name_canonical) &&
      (holdCounts.get(i.name_canonical) ?? 0) >= i.qty,
  );
  return { oos, holdCounts, nextAvailMap };
}

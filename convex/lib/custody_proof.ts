/** Internal proof model. The caller must load every endpoint of each supplied
 * owner-attested edge, including endpoints outside the requested date window. */
export type CustodyEndpoint = {
  reservationId: string;
  account: string;
  orderId: string;
  renterId: string;
  status: string;
  orderStep: string | null;
  obsolete: boolean;
  /** Monotonic source lifecycle revision; must advance on revocation or relevant source changes. */
  sourceEpoch: number;
  start: number;
  end: number;
  items: Array<{ itemId: string; quantity: number }>;
};

export type CustodyEdge = { from: CustodyEndpoint; to: CustodyEndpoint };

const MAX_ENDPOINTS = 64;

function normalized(value: CustodyEndpoint): string | null {
  if (!value || [value.reservationId, value.account, value.orderId, value.renterId].some((id) => typeof id !== "string" || !id.trim()) ||
      typeof value.status !== "string" || !(value.orderStep === null || typeof value.orderStep === "string") || typeof value.obsolete !== "boolean" ||
      !Number.isSafeInteger(value.sourceEpoch) || value.sourceEpoch < 0 ||
      !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end) || value.end <= value.start ||
      !Array.isArray(value.items) || value.items.length === 0 || value.items.length > 200) return null;
  if (value.items.some((item) => !item || typeof item.itemId !== "string" || !item.itemId.trim() ||
      !Number.isSafeInteger(item.quantity) || item.quantity < 1)) return null;
  const items = value.items.map(({ itemId, quantity }) => ({ itemId, quantity })).sort((a, b) => a.itemId.localeCompare(b.itemId));
  if (items.some((item, index) => index > 0 && items[index - 1].itemId === item.itemId)) return null;
  return JSON.stringify([value.reservationId, value.account, value.orderId, value.renterId, value.sourceEpoch, value.start, value.end, items]);
}

function eligible(value: CustodyEndpoint): boolean {
  return !value.obsolete && value.orderStep !== "REVIEWED" &&
    (value.status === "confirmed" || value.status === "ongoing" ||
      value.status === "pending_review" && value.account === "dbcinema_web" && value.orderStep === "VERIFIED");
}

function sameKit(a: CustodyEndpoint, b: CustodyEndpoint): boolean {
  const key = (v: CustodyEndpoint) => JSON.stringify(v.items.map(({ itemId, quantity }) => [itemId, quantity]).sort(([x], [y]) => String(x).localeCompare(String(y))));
  return key(a) === key(b);
}

/** Returns a shared key only for components of current, unambiguous edges.
 * An invalid/missing endpoint or a branch is never treated as proof. */
export function verifiedCustodyGroups(current: readonly CustodyEndpoint[], edges: readonly CustodyEdge[]): Map<string, string> {
  if (current.length > MAX_ENDPOINTS || edges.length > MAX_ENDPOINTS) throw new Error("Custody proof exceeds its bounded read limit");
  const rows = new Map<string, CustodyEndpoint>();
  for (const row of current) {
    if (!normalized(row) || rows.has(row.reservationId)) throw new Error("Invalid or duplicate custody endpoint");
    rows.set(row.reservationId, row);
  }
  const candidates = edges.filter((edge) => {
    if (!edge || !edge.from || !edge.to || typeof edge.from.reservationId !== "string" || typeof edge.to.reservationId !== "string") return false;
    const { from, to } = edge;
    const left = rows.get(from.reservationId), right = rows.get(to.reservationId);
    return !!left && !!right && eligible(from) && eligible(to) && eligible(left) && eligible(right) && from.reservationId !== to.reservationId &&
      normalized(from) === normalized(left) && normalized(to) === normalized(right) &&
      left.account === right.account && left.renterId === right.renterId && left.orderId !== right.orderId &&
      (left.start < right.start || left.start === right.start && left.reservationId < right.reservationId) && sameKit(left, right);
  });
  const incoming = new Map<string, number>(), outgoing = new Map<string, number>();
  for (const edge of candidates) {
    outgoing.set(edge.from.reservationId, (outgoing.get(edge.from.reservationId) ?? 0) + 1);
    incoming.set(edge.to.reservationId, (incoming.get(edge.to.reservationId) ?? 0) + 1);
  }
  const adjacent = new Map<string, Set<string>>();
  for (const edge of candidates) {
    const from = edge.from.reservationId, to = edge.to.reservationId;
    if (outgoing.get(from)! !== 1 || incoming.get(to)! !== 1 || (incoming.get(from) ?? 0) > 1 || (outgoing.get(to) ?? 0) > 1) continue;
    if (!adjacent.has(from)) adjacent.set(from, new Set());
    if (!adjacent.has(to)) adjacent.set(to, new Set());
    adjacent.get(from)!.add(to); adjacent.get(to)!.add(from);
  }
  const groups = new Map<string, string>();
  for (const id of adjacent.keys()) {
    if (groups.has(id)) continue;
    const seen = new Set([id]), stack = [id];
    while (stack.length) for (const neighbour of adjacent.get(stack.pop()!) ?? []) if (!seen.has(neighbour)) { seen.add(neighbour); stack.push(neighbour); }
    const orders = [...seen].map((member) => rows.get(member)!.orderId);
    if (new Set(orders).size !== orders.length) continue;
    const group = `custody:${JSON.stringify([...seen].sort())}`;
    for (const member of seen) groups.set(member, group);
  }
  return groups;
}
